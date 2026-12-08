'use strict';
// Typhoon exclusion zones for an STS operation: define, resize and remove them, then re-plan both vessels.
//
// A master (or an admin) enters a typhoon from its advisory: centre, motion, 34-knot wind radius, maximum wind
// and the forecast period to keep clear of. The exclusion area follows from the real-world margin rule
// (typhoonMargin.js): the larger of a fixed radius and the forecast swath, along the forecast track. The centre
// goes ON a planned path, to force a re-route, BESIDE it, or at a typed position; a later advisory for the same
// typhoon replaces its data in place. Routing treats the area as a hard constraint (stormAvoidance.js), so:
//   - while planning (before the rendezvous sails), the zone is saved and both routes are previewed around it;
//     if no route keeps both ships outside, the STS plan is marked blocked and cannot start;
//   - while the vessels are under way, a change that leaves no safe route is refused and nothing changes,
//     so the routes being sailed are always outside every active zone.
const db = require('../models/database');
const R = require('./routingService');
const storm = require('./stormAvoidance');
const margin = require('./typhoonMargin');
const landMask = require('./landMask');
const voyage = require('./voyageService');
const { VoyageError } = voyage;

const PLACEMENTS = ['on_path', 'near_path', 'custom'];
const NEAR_GAP_NM = 6;          // a zone placed "near" the path starts this far from the route, on its clearer side
const FRACTION = { MIN: 0.15, MAX: 0.85, DEFAULT: 0.5 };
const MAX_ZONES = 6;
// Assumed time alongside for the transfer itself (a lightering commonly takes about a day): the forecast
// period should cover the passage to the meeting point plus this
const TRANSFER_ALLOWANCE_H = 24;
const round = (n, dp = 1) => +(+n).toFixed(dp);

const q = {
  active: db.prepare('SELECT * FROM weather_hazards WHERE operation_id = ? AND active = 1 ORDER BY id'),
  one: db.prepare('SELECT * FROM weather_hazards WHERE id = ? AND operation_id = ?'),
  insert: db.prepare(`INSERT INTO weather_hazards
    (operation_id, kind, name, center_lat, center_lng, core_radius_nm, gale_radius_nm, exclusion_radius_nm,
     max_wind_kn, max_wave_m, simulated, active, placement, target_role, created_by, r34_nm, motion_deg, motion_kn, horizon_h)
    VALUES (?, 'typhoon', ?, ?, ?, ?, ?, ?, ?, 8, 1, 0, ?, ?, ?, ?, ?, ?, ?)`),
  advisory: db.prepare(`UPDATE weather_hazards SET center_lat = ?, center_lng = ?, core_radius_nm = ?, gale_radius_nm = ?,
    exclusion_radius_nm = ?, max_wind_kn = ?, r34_nm = ?, motion_deg = ?, motion_kn = ?, horizon_h = ?, placement = 'custom' WHERE id = ?`),
  rename: db.prepare('UPDATE weather_hazards SET name = ? WHERE id = ?'),
  activate: db.prepare('UPDATE weather_hazards SET active = 1 WHERE id = ?'),
  drop: db.prepare('DELETE FROM weather_hazards WHERE id = ? AND active = 0'),
  resize: db.prepare('UPDATE weather_hazards SET exclusion_radius_nm = ?, gale_radius_nm = ?, core_radius_nm = ? WHERE id = ?'),
  deactivate: db.prepare('UPDATE weather_hazards SET active = 0 WHERE id = ?'),
  deactivateAll: db.prepare('UPDATE weather_hazards SET active = 0 WHERE operation_id = ? AND active = 1'),
  activeLegs: db.prepare(`SELECT * FROM route_optimizations
    WHERE operation_id = ? AND is_active = 1 AND route_kind IN ('planned','alternative') ORDER BY id`),
  dropLegs: db.prepare('UPDATE route_optimizations SET is_active = 0 WHERE operation_id = ? AND is_active = 1'),
  insertPreview: db.prepare(`INSERT INTO route_optimizations
    (operation_id, vessel_id, origin_lat, origin_lng, destination_lat, destination_lng,
     original_distance_nm, optimized_distance_nm, estimated_travel_hours, eta_datetime,
     weather_conditions, route_waypoints, route_kind, is_active, speed_kn, max_risk, hazard_note)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'preview',1,?,?,?)`),
};

// Zone sizes for a plain zone: the exclusion radius is the hard limit; the gale band and core describe the storm
// for the weather map
const sizes = r => ({ exclusion: round(r), gale: round(r), core: round(r * 0.45) });
// For an advisory: the gale band is R34 itself, and exclusion_radius_nm keeps the fixed radius for display
const advisorySizes = adv => ({ exclusion: round(margin.fixedRadius(adv.r34)), gale: round(adv.r34), core: round(adv.r34 * 0.4) });

// ── Where the operation is, and the paths a zone can be placed on ────────────

function context(opId, userId, role) {
  const { op, a, b } = voyage.loadOp(opId, userId, role);
  if (role === 'crew') throw new VoyageError('Only the masters or an admin can define typhoon zones', 403);
  if (!b) throw new VoyageError('Assign a partner vessel first: zones are tested against both vessels\' routes', 409);
  voyage.assertRunning(op);
  if (['completed', 'cancelled'].includes(op.status)) throw new VoyageError(`Operation is ${op.status}`, 409);
  const legs = q.activeLegs.all(op.id);
  let stage;
  if (!op.rdv_phase || op.rdv_phase === 'idle') stage = 'planning';
  else if (op.rdv_phase === 'pre_approach' && legs.length >= 2) stage = 'transit';
  else throw new VoyageError('Typhoon zones can be set while planning, or while the vessels are under way to the rendezvous. Both vessels are already at the meeting point.', 409);
  for (const v of [a, b]) {
    if (v.current_lat == null || v.current_lng == null) throw new VoyageError(`${v.name} has no recorded position`, 409);
  }
  return { op, a, b, legs, stage, now: Date.now() };
}

// Vessels with their positions now (under way: where the simulated clock has them)
function positions(ctx) {
  if (ctx.stage !== 'transit') return { a: ctx.a, b: ctx.b, goal: designatedGoal(ctx.op) };
  const at = v => {
    const st = voyage.legState(ctx.legs.find(l => l.vessel_id === v.id), ctx.now);
    return { ...v, current_lat: st.position.lat, current_lng: st.position.lng };
  };
  return { a: at(ctx.a), b: at(ctx.b), goal: { lat: ctx.op.rdv_calc_lat, lng: ctx.op.rdv_calc_lng } };
}
const designatedGoal = op => (op.rendezvous_lat != null && op.rendezvous_lng != null ? { lat: op.rendezvous_lat, lng: op.rendezvous_lng } : null);

// The path a zone is placed on: the vessel's remaining route under way, or its route in a fresh plan while planning
async function basePath(ctx, roleKey) {
  const vessel = roleKey === 'B' ? ctx.b : ctx.a;
  if (ctx.stage === 'transit') {
    return voyage.legState(ctx.legs.find(l => l.vessel_id === vessel.id), ctx.now).remaining_waypoints;
  }
  const p = positions(ctx);
  try {
    const plan = await R.planRendezvous({ a: p.a, b: p.b, goal: p.goal, hazards: q.active.all(ctx.op.id) });
    return plan.legs[roleKey === 'B' ? 1 : 0].route.waypoints;
  } catch (err) {
    if (err instanceof R.RoutingError) {
      throw new VoyageError(`There is no current plan to place the zone on (${err.message}). Use a typed position, or remove a zone first.`, 409);
    }
    throw err;
  }
}

// Centre of a new zone from the request
function placeCentre(path, placement, adv, fraction) {
  const total = R.pathLength(path);
  if (total < 2) throw new VoyageError('This vessel is too close to the rendezvous to place a zone on its path. Use the other vessel or a typed position.', 409);
  const p = R.pointAtDistance(path, total * fraction);
  if (placement === 'on_path') return { lat: p.lat, lng: p.lng };
  // Beside the path: the fixed radius clears the route by NEAR_GAP_NM now; of the two sides, keep the one whose
  // whole forecast area stays further from the route (its forecast track may still reach it: that is the test)
  const fixed = margin.fixedRadius(adv.r34);
  const areaAt = c => storm.zonesOf([{ id: 0, name: 'zone', active: 1, center_lat: c.lat, center_lng: c.lng, exclusion_radius_nm: fixed,
    r34_nm: adv.r34, motion_deg: adv.dir, motion_kn: adv.kn, horizon_h: adv.horizon }]);
  const options = [-90, 90]
    .map(turn => storm.offset(p.lat, p.lng, (p.heading + turn + 360) % 360, fixed + NEAR_GAP_NM))
    .filter(c => landMask.inBounds(c.lat, c.lng))
    .map(c => ({ c, clearance: Math.min(...storm.checkRoute(path, areaAt(c)).closest.map(k => k.min_nm - k.r)) }))
    .sort((x, y) => y.clearance - x.clearance);
  if (!options.length) throw new VoyageError('There is no room beside the path inside the coverage area. Place it on the path or at the advisory position instead.', 409);
  return options[0].c;
}

// ── Validation of the request ────────────────────────────────────────────────

function readRadius(v) {
  const r = Number(v);
  if (!Number.isFinite(r)) throw new VoyageError('Enter the exclusion radius in NM.', 400);
  if (r < storm.RADIUS.MIN_NM || r > storm.RADIUS.MAX_NM) {
    throw new VoyageError(`The exclusion radius must be between ${storm.RADIUS.MIN_NM} and ${storm.RADIUS.MAX_NM} NM.`, 400);
  }
  return round(r);
}

// The advisory: 34-knot wind radius, maximum sustained wind, motion and the forecast period to keep clear of
function readAdvisory(body) {
  const I = margin.INPUT;
  const num = (v, label, { min, max, int = false }) => {
    const n = v === '' || v == null ? NaN : Number(v);
    if (!Number.isFinite(n)) throw new VoyageError(`Enter the ${label}.`, 400);
    if (n < min || n > max || (int && !Number.isInteger(n))) throw new VoyageError(`The ${label} must be ${int ? 'a whole number ' : ''}from ${min} to ${max}.`, 400);
    return n;
  };
  const r34 = num(body.r34_nm, '34-knot wind radius (NM)', { min: I.R34.MIN, max: I.R34.MAX });
  const wind = num(body.max_wind_kn, 'maximum sustained wind (kn)', { min: I.WIND.MIN, max: I.WIND.MAX });
  const kn = num(body.motion_kn, 'storm speed (kn)', { min: I.SPEED.MIN, max: I.SPEED.MAX });
  const dir = kn > 0 ? num(body.motion_deg, 'storm direction of movement (degrees true)', { min: 0, max: 359, int: true }) : 0;
  const horizon = num(body.horizon_h, 'forecast period (hours)', { min: I.HORIZON.MIN, max: I.HORIZON.MAX, int: true });
  if (horizon % I.HORIZON.STEP) throw new VoyageError(`The forecast period must be in steps of ${I.HORIZON.STEP} hours.`, 400);
  return { r34: round(r34), wind: round(wind), kn: round(kn), dir, horizon };
}

function readCentre(body) {
  const lat = Number(body.center_lat), lng = Number(body.center_lng), bb = landMask.bbox;
  if (body.center_lat === '' || !Number.isFinite(lat) || lat < bb.latMin || lat >= bb.latMax) throw new VoyageError(`Centre latitude must be between ${bb.latMin}° and ${bb.latMax}° N.`, 400);
  if (body.center_lng === '' || !Number.isFinite(lng) || lng < bb.lngMin || lng >= bb.lngMax) throw new VoyageError(`Centre longitude must be between ${bb.lngMin}° and ${bb.lngMax}° E.`, 400);
  return { lat, lng };
}

function readRequest(body) {
  const placement = PLACEMENTS.includes(body.placement) ? body.placement : null;
  if (!placement) throw new VoyageError('Choose where to place the typhoon: on the path, beside it, or at a typed position.', 400);
  const role = body.vessel === 'B' ? 'B' : 'A';
  const adv = readAdvisory(body);
  let fraction = body.fraction == null || body.fraction === '' ? FRACTION.DEFAULT : Number(body.fraction);
  if (!Number.isFinite(fraction) || fraction < FRACTION.MIN || fraction > FRACTION.MAX) {
    throw new VoyageError(`The position along the path must be between ${FRACTION.MIN * 100}% and ${FRACTION.MAX * 100}%.`, 400);
  }
  const centre = placement === 'custom' ? readCentre(body) : null;
  const name = String(body.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return { placement, role, adv, fraction, centre, name };
}

// ── Re-planning with a candidate set of zones ────────────────────────────────

function storePreview(op, plan) {
  db.transaction(() => {
    q.dropLegs.run(op.id);
    for (const leg of plan.legs) {
      const r = leg.route, first = r.waypoints[0], last = r.waypoints[r.waypoints.length - 1];
      q.insertPreview.run(op.id, leg.vessel.id, first[0], first[1], last[0], last[1],
        round(r.great_circle_nm, 2), round(r.distance_nm, 2), round(leg.sail_hours, 2),
        new Date(Date.now() + leg.sail_hours * 3600000).toISOString(),
        JSON.stringify({ source: plan.weather.source, max_wind_kn: round(r.max_wind_kn), max_wave_m: round(r.max_wave_m), zone_clearance: r.zone_clearance }),
        JSON.stringify(r.waypoints), round(leg.speed_kn), round(r.max_risk, 2), voyage.hazardNote(r));
    }
    db.prepare('UPDATE sts_operations SET plan_blocked_reason = NULL, plan_blocked_at = NULL WHERE id = ?').run(op.id);
  })();
}

// Plans both vessels around `zones`. Returns { plan } or { error } (a RoutingError message); other errors throw.
async function tryPlan(ctx, zones) {
  const p = positions(ctx);
  try {
    return { plan: await R.planRendezvous({ a: p.a, b: p.b, goal: p.goal, hazards: zones }) };
  } catch (err) {
    if (err instanceof R.RoutingError) return { error: err.message };
    throw err;
  }
}

// What the margin rule says about a workable plan, beyond "the routes stay outside":
//   - the forecast period should last until the transfer is done (passage + TRANSFER_ALLOWANCE_H);
//   - an STS transfer alongside is at risk from swell well before the wind arrives (RULE.SWELL_WATCH_NM).
function marginNotes(zones, plan) {
  const notes = [];
  const typhoons = zones.filter(margin.isAdvisory);
  if (!plan || !typhoons.length) return notes;
  const passage = Math.max(...plan.legs.map(l => l.sail_hours));
  const needed = passage + TRANSFER_ALLOWANCE_H;
  const last = plan.legs[0].route.waypoints[plan.legs[0].route.waypoints.length - 1];
  for (const h of typhoons) {
    const a = margin.advisoryOf(h);
    if (a.horizon < needed) {
      notes.push(`${h.name}: the forecast period (${a.horizon} h) ends before the transfer would be finished, about ${Math.ceil(needed)} h from now `
        + `(${round(passage)} h passage + ${TRANSFER_ALLOWANCE_H} h alongside). Enter a longer forecast period so the exclusion area covers it`);
    }
    const rel = margin.relate(h, last[0], last[1]);
    if (rel.swell_watch) {
      notes.push(`STS caution: the meeting point is ${rel.nearest_track_nm} NM from ${h.name}'s forecast track. Swell can exceed the STS wave limit `
        + `there before the wind does, so plan to finish or disconnect and unmoor while conditions are still inside the limits`);
    }
  }
  return notes;
}

// Apply a zone change: `commit` writes it, `rollback` undoes a pending insert. Under way, an infeasible
// change is refused (rollback, nothing else changes); while planning it is kept and the plan is marked blocked.
async function applyChange(ctx, zones, opts) {
  const result = await applyPlanChange(ctx, zones, opts);
  return { ...result, notes: result.blocked ? [] : marginNotes(zones, result.plan), plan: undefined };
}
async function applyPlanChange(ctx, zones, { commit, rollback, what }) {
  const before = ctx.stage === 'transit' ? ctx.legs.map(l => ({ vessel_id: l.vessel_id, ...voyage.legState(l, ctx.now) })) : null;
  const { plan, error } = await tryPlan(ctx, zones);

  if (ctx.stage === 'transit') {
    if (error) {
      if (rollback) rollback();
      throw new VoyageError(`Refused: ${error.replace(/\.?\s*$/, '.')} ${what} was not applied. Both vessels keep their current routes, which stay outside every active zone.`, 422);
    }
    db.transaction(() => {
      commit();
      voyage.applyPlan(ctx.op, plan, zones.length ? 'alternative' : 'planned', ctx.now, zones);
    })();
    voyage.tick();
    const changes = plan.legs.map(l => {
      const b = before.find(x => x.vessel_id === l.vessel.id);
      return { vessel: l.vessel.name, added_nm: round(l.route.distance_nm - b.remaining_nm), added_hours: round(l.sail_hours - b.remaining_hours), note: voyage.hazardNote(l.route) };
    });
    return { stage: 'transit', blocked: null, changes, plan };
  }

  // Planning: keep the change, preview the routes or record why the plan is blocked
  commit();
  if (error) {
    voyage.markPlanBlocked(ctx.op.id, error);
    q.dropLegs.run(ctx.op.id);
    return { stage: 'planning', blocked: error, changes: [], plan: null };
  }
  storePreview(ctx.op, plan);
  return { stage: 'planning', blocked: null, plan, changes: plan.legs.map(l => ({ vessel: l.vessel.name, distance_nm: round(l.route.distance_nm), note: voyage.hazardNote(l.route) })) };
}

function tellMasters(ctx, userId, title, result) {
  const lines = result.blocked
    ? [`STS plan blocked: ${result.blocked}`]
    : result.changes.map(c => c.added_nm != null
      ? `${c.vessel}: ${c.added_nm >= 0 ? '+' : ''}${c.added_nm} NM, ETA ${c.added_hours >= 0 ? '+' : ''}${c.added_hours} h${c.note ? `. ${c.note}` : ''}`
      : `${c.vessel}: ${c.distance_nm} NM route preview${c.note ? `. ${c.note}` : ''}`);
  lines.push(...(result.notes || []));
  voyage.notify([ctx.a.owner_id, ctx.b.owner_id, userId], result.blocked ? 'op_stopped' : 'weather_alert', title, lines.map(l => l.replace(/\.$/, '')).join('. ') + '.');
}

// ── Public actions ───────────────────────────────────────────────────────────

async function addTyphoon(opId, userId, role, body = {}) {
  const ctx = context(opId, userId, role);
  const req = readRequest(body);
  const current = q.active.all(ctx.op.id);
  if (current.length >= MAX_ZONES) throw new VoyageError(`At most ${MAX_ZONES} zones per operation. Remove one first.`, 409);

  const centre = req.centre || placeCentre(await basePath(ctx, req.role), req.placement, req.adv, req.fraction);
  const s = advisorySizes(req.adv), a = req.adv;
  // Saved inactive first so the zone has its name in every message; activated only when the change is accepted
  const id = Number(q.insert.run(ctx.op.id, req.name || 'Typhoon', round(centre.lat, 4), round(centre.lng, 4),
    s.core, s.gale, s.exclusion, a.wind, req.placement, req.role, userId, a.r34, a.dir, a.kn, a.horizon).lastInsertRowid);
  const name = req.name || `Typhoon SN-${String(id).padStart(2, '0')}`;
  q.rename.run(name, id);
  const zone = q.one.get(id, ctx.op.id);

  const result = await applyChange(ctx, [...current, { ...zone, active: 1 }], {
    commit: () => q.activate.run(id),
    rollback: () => q.drop.run(id),
    what: `${name} (exclusion area from its advisory)`,
  });
  tellMasters(ctx, userId, result.blocked ? `${name}: STS plan blocked` : `${name}: routes ${ctx.stage === 'transit' ? 'changed' : 'previewed'}`, result);
  return { hazard: { id, name, center_lat: zone.center_lat, center_lng: zone.center_lng, margin: margin.summary(zone), placement: req.placement, vessel: req.role }, ...result };
}

// A new advisory for a typhoon already entered: its centre, motion, wind radius and period replace the old ones,
// and both routes are planned again against the new exclusion area
async function updateAdvisory(opId, hazardId, userId, role, body = {}) {
  const ctx = context(opId, userId, role);
  const zone = q.one.get(hazardId, ctx.op.id);
  if (!zone || !zone.active) throw new VoyageError('That typhoon is not active on this operation', 404);
  const c = readCentre(body), a = readAdvisory(body), s = advisorySizes(a);
  const row = { ...zone, center_lat: round(c.lat, 4), center_lng: round(c.lng, 4), core_radius_nm: s.core, gale_radius_nm: s.gale,
    exclusion_radius_nm: s.exclusion, max_wind_kn: a.wind, r34_nm: a.r34, motion_deg: a.dir, motion_kn: a.kn, horizon_h: a.horizon };
  const zones = q.active.all(ctx.op.id).map(h => (h.id === zone.id ? row : h));
  const result = await applyChange(ctx, zones, {
    commit: () => q.advisory.run(row.center_lat, row.center_lng, s.core, s.gale, s.exclusion, a.wind, a.r34, a.dir, a.kn, a.horizon, zone.id),
    what: `The new advisory for ${zone.name}`,
  });
  tellMasters(ctx, userId, result.blocked ? `${zone.name}, new advisory: STS plan blocked` : `${zone.name}, new advisory: routes re-planned`, result);
  return { hazard: { id: zone.id, name: zone.name, margin: margin.summary(row) }, ...result };
}

// Older plain zones only: an advisory typhoon's exclusion area comes from the margin rule, not a typed radius
async function setRadius(opId, hazardId, userId, role, body = {}) {
  const ctx = context(opId, userId, role);
  const zone = q.one.get(hazardId, ctx.op.id);
  if (!zone || !zone.active) throw new VoyageError('That zone is not active on this operation', 404);
  if (margin.isAdvisory(zone)) throw new VoyageError(`${zone.name}'s exclusion area is set by the safety-margin rule from its advisory. Enter a new advisory to change it.`, 409);
  const radius = readRadius(body.radius_nm);
  const s = sizes(radius);
  const zones = q.active.all(ctx.op.id).map(h => (h.id === zone.id ? { ...h, exclusion_radius_nm: s.exclusion, gale_radius_nm: s.gale, core_radius_nm: s.core } : h));
  const result = await applyChange(ctx, zones, {
    commit: () => q.resize.run(s.exclusion, s.gale, s.core, zone.id),
    what: `Changing ${zone.name} to ${s.exclusion} NM`,
  });
  tellMasters(ctx, userId, result.blocked ? `${zone.name} now ${s.exclusion} NM: STS plan blocked` : `${zone.name} now ${s.exclusion} NM: routes re-planned`, result);
  return { hazard: { id: zone.id, name: zone.name, exclusion_radius_nm: s.exclusion }, ...result };
}

async function removeTyphoon(opId, hazardId, userId, role) {
  const ctx = context(opId, userId, role);
  const zone = q.one.get(hazardId, ctx.op.id);
  if (!zone || !zone.active) throw new VoyageError('That zone is not active on this operation', 404);
  const zones = q.active.all(ctx.op.id).filter(h => h.id !== zone.id);
  const result = await applyChange(ctx, zones, { commit: () => q.deactivate.run(zone.id), what: `Removing ${zone.name}` });
  tellMasters(ctx, userId, `${zone.name} removed`, result);
  return result;
}

async function clearAll(opId, userId, role) {
  const ctx = context(opId, userId, role);
  if (!q.active.all(ctx.op.id).length) throw new VoyageError('No typhoon zones are active for this operation', 409);
  const result = await applyChange(ctx, [], { commit: () => q.deactivateAll.run(ctx.op.id), what: 'Clearing the zones' });
  tellMasters(ctx, userId, 'Typhoon zones cleared', result);
  return result;
}

// Planning only: plan both routes again with the zones as they are (after a vessel moved, say), without sailing
async function recheckPlan(opId, userId, role) {
  const ctx = context(opId, userId, role);
  if (ctx.stage !== 'planning') throw new VoyageError('The rendezvous is already under way; its routes are kept clear as zones change.', 409);
  return applyChange(ctx, q.active.all(ctx.op.id), { commit: () => {}, what: 'The re-check' });
}

module.exports = { addTyphoon, updateAdvisory, setRadius, removeTyphoon, clearAll, recheckPlan, readAdvisory, marginNotes,
  PLACEMENTS, FRACTION, NEAR_GAP_NM, MAX_ZONES, TRANSFER_ALLOWANCE_H };