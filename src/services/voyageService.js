'use strict';
// Rendezvous voyages: plans both legs with A*, moves vessels on a simulated clock,
// starts the STS operation when both reach the goal. Typhoon zones are defined in typhoonService;
// stage advancement is gated by stageGate.
const db = require('../models/database');
const R = require('./routingService');
const { PHASES } = require('./rendezvousService');
const gate = require('./stageGate');
const margin = require('./typhoonMargin');

// 120 means one real minute is two hours at sea
const TIME_SCALE = Math.max(1, Number(process.env.SIM_TIME_SCALE) || 120);
const TICK_MS = 3000;
const round = (n, dp = 1) => +(+n).toFixed(dp);
const realMs = simHours => simHours * 3600000 / TIME_SCALE;

class VoyageError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const q = {
  op: db.prepare('SELECT * FROM sts_operations WHERE id = ?'),
  vessel: db.prepare('SELECT * FROM vessels WHERE id = ?'),
  activeLegs: db.prepare(`SELECT * FROM route_optimizations
    WHERE operation_id = ? AND is_active = 1 AND route_kind IN ('planned','alternative') ORDER BY id`),
  previousLeg: db.prepare(`SELECT * FROM route_optimizations
    WHERE operation_id = ? AND vessel_id = ? AND is_active = 0 AND route_kind IN ('planned','alternative') AND id < ?
    ORDER BY id DESC LIMIT 1`),
  hazards: db.prepare('SELECT * FROM weather_hazards WHERE operation_id = ? AND active = 1 ORDER BY id'),
  insertLeg: db.prepare(`INSERT INTO route_optimizations
    (operation_id, vessel_id, origin_lat, origin_lng, destination_lat, destination_lng,
     original_distance_nm, optimized_distance_nm, estimated_travel_hours, eta_datetime,
     weather_conditions, route_waypoints, route_kind, is_active, speed_kn, max_risk,
     depart_ms, arrive_ms, jit_fuel_saved_kg, hazard_note)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)`),
  deactivateLegs: db.prepare('UPDATE route_optimizations SET is_active = 0 WHERE operation_id = ? AND is_active = 1'),
  moveVessel: db.prepare(`UPDATE vessels SET current_lat = ?, current_lng = ?, current_heading = ?,
    current_speed_knots = ?, status = ? WHERE id = ?`),
  notify: db.prepare('INSERT INTO notifications (user_id, type, title, message) VALUES (?,?,?,?)')
};

function notify(userIds, type, title, message) {
  [...new Set(userIds.filter(Boolean))].forEach(u => q.notify.run(u, type, title, message));
}

function loadOp(opId, userId, role) {
  const op = q.op.get(opId);
  if (!op) throw new VoyageError('Operation not found', 404);
  const a = q.vessel.get(op.initiator_vessel_id);
  const b = op.partner_vessel_id ? q.vessel.get(op.partner_vessel_id) : null;
  if (role && role !== 'admin' && a.owner_id !== userId && (!b || b.owner_id !== userId)) {
    throw new VoyageError('Only the captain of one of these vessels, or an admin, can do this', 403);
  }
  return { op, a, b };
}

function legState(leg, now) {
  const wps = JSON.parse(leg.route_waypoints);
  const total = R.pathLength(wps);
  const span = leg.arrive_ms - leg.depart_ms;
  const frac = span > 0 ? Math.min(1, Math.max(0, (now - leg.depart_ms) / span)) : 1;
  const p = R.pointAtDistance(wps, total * frac);
  return {
    waypoints: wps, frac, arrived: frac >= 1,
    position: { lat: p.lat, lng: p.lng }, heading: p.heading,
    remaining_nm: total * (1 - frac),
    remaining_hours: Math.max(0, leg.arrive_ms - now) * TIME_SCALE / 3600000,
    remaining_waypoints: R.remainingPath(wps, total * frac)
  };
}

// Every stored route is outside every zone (routingService refuses anything else); this says by how much
function hazardNote(route) {
  const c = (route.zone_clearance || []).slice().sort((x, y) => x.clearance_nm - y.clearance_nm);
  if (!c.length) return null;
  return 'Outside ' + c.map(z => `${z.name} (${round(z.radius_nm)} NM zone) by ${round(z.clearance_nm)} NM at closest`).join('; ');
}

function applyPlan(op, plan, kind, now, hazards) {
  db.transaction(() => {
    q.deactivateLegs.run(op.id);
    for (const leg of plan.legs) {
      const r = leg.route;
      const first = r.waypoints[0], last = r.waypoints[r.waypoints.length - 1];
      const arrive = now + realMs(leg.sail_hours);
      q.insertLeg.run(
        op.id, leg.vessel.id, first[0], first[1], last[0], last[1],
        round(r.great_circle_nm, 2), round(r.distance_nm, 2), round(leg.sail_hours, 2), new Date(arrive).toISOString(),
        JSON.stringify({
          source: plan.weather.source, max_wind_kn: round(r.max_wind_kn), max_wave_m: round(r.max_wave_m),
          caution_band_nm: round(r.caution_band_nm), zone_nm: round(r.zone_nm), zone_clearance: r.zone_clearance,
          start_snap_nm: round(r.start_snap_nm), goal_snap_nm: round(r.goal_snap_nm),
          service_kn: round(leg.service_kn), wait_hours: round(leg.wait_hours, 2), co2_saved_kg: round(leg.co2_saved_kg, 0)
        }),
        JSON.stringify(r.waypoints), kind, round(leg.speed_kn), round(r.max_risk, 2),
        now, arrive, round(leg.fuel_saved_kg, 0), hazardNote(r)
      );
    }
    const [la, lb] = plan.legs.map(l => l.route.waypoints);
    db.prepare(`UPDATE sts_operations SET rdv_calc_lat = ?, rdv_calc_lng = ?, rdv_eta_min = ?,
      rdv_heading_a = ?, rdv_heading_b = ?, rdv_dist_nm = ?, plan_blocked_reason = NULL, plan_blocked_at = NULL WHERE id = ?`).run(
      plan.goal.lat, plan.goal.lng, Math.round(plan.arrival_hours * 60),
      Math.round(R.bearing(...la[0], ...la[1])), Math.round(R.bearing(...lb[0], ...lb[1])),
      round(plan.legs[0].route.distance_nm + plan.legs[1].route.distance_nm, 2), op.id);
  })();
}

async function startRendezvous(opId, userId, role) {
  const { op, a, b } = loadOp(opId, userId, role);
  if (!b) throw new VoyageError('Assign a partner vessel before starting the rendezvous');
  if (op.partner_accepted_at == null) {
    throw new VoyageError(`${b.name}'s master has not accepted this operation yet. The rendezvous can sail once they accept.`, 409);
  }
  if (op.rdv_phase && op.rdv_phase !== 'idle') throw new VoyageError('The rendezvous has already started', 409);
  if (!['pending', 'active'].includes(op.status)) throw new VoyageError(`Operation is ${op.status}`, 409);
  for (const v of [a, b]) {
    if (v.current_lat == null || v.current_lng == null) throw new VoyageError(`${v.name} has no recorded position`);
  }

  const goal = op.rendezvous_lat != null && op.rendezvous_lng != null ? { lat: op.rendezvous_lat, lng: op.rendezvous_lng } : null;
  const hazards = q.hazards.all(op.id);
  let plan;
  try {
    plan = await R.planRendezvous({ a, b, goal, hazards });
  } catch (err) {
    // No route keeps both ships outside the exclusion zones: the STS plan is blocked, nothing sails
    if (err instanceof R.RoutingError) {
      markPlanBlocked(op.id, err.message);
      throw new VoyageError(`STS plan blocked: ${err.message}`, 422);
    }
    throw err;
  }
  const now = Date.now();
  applyPlan(op, plan, 'planned', now, hazards);
  db.prepare(`UPDATE sts_operations SET rdv_phase = 'pre_approach', rdv_phase_started = datetime('now'),
    rdv_a_start_lat = ?, rdv_a_start_lng = ?, rdv_b_start_lat = ?, rdv_b_start_lng = ? WHERE id = ?`)
    .run(a.current_lat, a.current_lng, b.current_lat, b.current_lng, op.id);
  tick();
  return plan;
}

function markPlanBlocked(opId, reason) {
  db.prepare('UPDATE sts_operations SET plan_blocked_reason = ?, plan_blocked_at = ? WHERE id = ?').run(reason, Date.now(), opId);
}

function assertRunning(op) {
  if (op.paused_at != null) throw new VoyageError(`STS operation #${op.id} is stopped by an admin. It must be resumed first.`, 409);
}

const phaseName = id => (PHASES.find(p => p.id === id) || { label: id }).label;

const STOP_REASON_MIN = 10;
const STOP_REASON_MAX = 200;

// Admin hold: vessels keep their current positions and the simulated clock stops for this operation
// Stopping is critical, so the admin must state why; both masters then acknowledge that reason
function stopOperation(opId, reason, adminId) {
  const op = q.op.get(opId);
  if (!op) throw new VoyageError('Operation not found', 404);
  assertRunning(op);
  if (!op.rdv_phase || op.rdv_phase === 'idle') throw new VoyageError('Only an operation whose sea routes have been planned can be stopped', 409);
  if (op.rdv_phase === 'complete' || !['pending', 'active'].includes(op.status)) throw new VoyageError(`Operation is ${op.status}`, 409);

  const note = String(reason || '').replace(/\s+/g, ' ').trim();
  if (!note) throw new VoyageError('A reason is required to stop an STS operation. Both masters will read it.', 400);
  if (note.length < STOP_REASON_MIN) throw new VoyageError(`Give a clearer reason: at least ${STOP_REASON_MIN} characters.`, 400);
  if (note.length > STOP_REASON_MAX) throw new VoyageError(`Keep the reason to ${STOP_REASON_MAX} characters or fewer.`, 400);

  const now = Date.now();
  const legs = q.activeLegs.all(op.id);
  db.transaction(() => {
    if (op.rdv_phase === 'pre_approach' && legs.length >= 2) {
      for (const leg of legs) {
        const st = legState(leg, now);
        q.moveVessel.run(round(st.position.lat, 5), round(st.position.lng, 5), Math.round(st.heading), 0,
          st.arrived ? 'anchored' : 'idle', leg.vessel_id);
      }
    }
    db.prepare(`UPDATE sts_operations SET status = 'suspended', paused_at = ?, paused_status = ?, pause_reason = ? WHERE id = ?`)
      .run(now, op.status, note, op.id);
    db.prepare('INSERT INTO op_stops (operation_id, reason, phase, stopped_by, stopped_at) VALUES (?,?,?,?,?)')
      .run(op.id, note, op.rdv_phase, adminId || null, now);
  })();

  // The masters get a pop-up they must acknowledge (op_hold); this entry keeps it in the bell history
  const { a, b } = loadOp(op.id);
  notify([a.owner_id, b && b.owner_id], 'op_hold', `STS operation #${op.id} stopped by admin`,
    `${a.name} ↔ ${b ? b.name : 'partner'} is on hold during the ${phaseName(op.rdv_phase)} phase. ` +
    `Reason: ${note.replace(/[.\s]+$/, '')}. Hold position until the admin resumes it.`);
  return { paused_at: now };
}

// The open stop order of an operation, with each master's acknowledgement (null when not stopped)
function stopStatus(opId) {
  const stop = db.prepare(`SELECT s.*, u.full_name AS stopped_by_name FROM op_stops s
    LEFT JOIN users u ON u.id = s.stopped_by WHERE s.operation_id = ? AND s.resumed_at IS NULL
    ORDER BY s.id DESC LIMIT 1`).get(opId);
  if (!stop) return null;
  const op = q.op.get(opId);
  const masters = db.prepare(`SELECT u.id, u.full_name, u.username, v.name AS vessel_name, k.acknowledged_at
    FROM vessels v JOIN users u ON u.id = v.owner_id
    LEFT JOIN op_stop_acks k ON k.stop_id = ? AND k.user_id = u.id
    WHERE v.id IN (?, ?) ORDER BY v.id = ? DESC`).all(stop.id, op.initiator_vessel_id, op.partner_vessel_id || -1, op.initiator_vessel_id);
  return { ...stop, masters, allAcknowledged: masters.length > 0 && masters.every(m => m.acknowledged_at) };
}

// Stop orders this master has not acknowledged yet, newest first
function pendingStopAcks(userId) {
  return db.prepare(`
    SELECT s.id AS stop_id, s.operation_id, s.reason, s.phase, s.stopped_at, u.full_name AS stopped_by_name,
           v1.name AS a_name, v2.name AS b_name
    FROM op_stops s
    JOIN sts_operations o ON o.id = s.operation_id AND o.paused_at IS NOT NULL
    JOIN vessels v1 ON v1.id = o.initiator_vessel_id
    LEFT JOIN vessels v2 ON v2.id = o.partner_vessel_id
    LEFT JOIN users u ON u.id = s.stopped_by
    WHERE s.resumed_at IS NULL AND (v1.owner_id = ? OR v2.owner_id = ?)
      AND NOT EXISTS (SELECT 1 FROM op_stop_acks k WHERE k.stop_id = s.id AND k.user_id = ?)
    ORDER BY s.id DESC`).all(userId, userId, userId)
    .map(r => ({ ...r, phase_label: phaseName(r.phase) }));
}

function acknowledgeStop(stopId, userId) {
  const stop = db.prepare('SELECT * FROM op_stops WHERE id = ?').get(stopId);
  if (!stop) throw new VoyageError('Stop order not found', 404);
  const op = q.op.get(stop.operation_id);
  const { a, b } = loadOp(op.id);
  if (![a.owner_id, b && b.owner_id].includes(userId)) throw new VoyageError('Only the masters of the two vessels acknowledge a stop order', 403);
  if (stop.resumed_at != null) throw new VoyageError(`STS operation #${op.id} has already been resumed`, 409);

  const now = Date.now();
  const added = db.prepare('INSERT OR IGNORE INTO op_stop_acks (stop_id, user_id, acknowledged_at) VALUES (?,?,?)').run(stop.id, userId, now).changes;
  if (added) {
    // The bell entry for this stop counts as read once acknowledged
    db.prepare(`UPDATE notifications SET is_read = 1 WHERE user_id = ? AND type = 'op_hold' AND title = ? AND is_read = 0`)
      .run(userId, `STS operation #${op.id} stopped by admin`);
    const master = db.prepare('SELECT full_name, username FROM users WHERE id = ?').get(userId);
    const ship = [a, b].find(v => v && v.owner_id === userId);
    const st = stopStatus(op.id);
    notify([stop.stopped_by], 'op_ack', `Stop on #${op.id} acknowledged`,
      `${master.full_name || master.username} (${ship.name}) has read the reason and is holding position.` +
      (st && st.allAcknowledged ? ' Both masters have now acknowledged.' : ' Waiting for the other master.'));
  }
  return { acknowledged_at: now };
}

function resumeOperation(opId, adminId) {
  const op = q.op.get(opId);
  if (!op) throw new VoyageError('Operation not found', 404);
  if (op.paused_at == null) throw new VoyageError('This operation is not stopped', 409);

  const now = Date.now();
  const held = Math.max(0, now - op.paused_at);
  db.transaction(() => {
    // Shift the schedule by the hold so each vessel continues from where it stopped
    for (const leg of q.activeLegs.all(op.id)) {
      db.prepare('UPDATE route_optimizations SET depart_ms = ?, arrive_ms = ?, eta_datetime = ? WHERE id = ?')
        .run(leg.depart_ms + held, leg.arrive_ms + held, new Date(leg.arrive_ms + held).toISOString(), leg.id);
    }
    db.prepare(`UPDATE sts_operations SET status = ?, paused_at = NULL, paused_status = NULL, pause_reason = NULL,
      rdv_phase_started = CASE WHEN rdv_phase_started IS NULL THEN NULL
        ELSE datetime(rdv_phase_started, '+' || ? || ' seconds') END
      WHERE id = ?`).run(op.paused_status || 'active', Math.round(held / 1000), op.id);
    db.prepare('UPDATE op_stops SET resumed_at = ?, resumed_by = ? WHERE operation_id = ? AND resumed_at IS NULL')
      .run(now, adminId || null, op.id);
  })();
  tick();

  const { a, b } = loadOp(op.id);
  const mins = Math.round(held / 60000);
  notify([a.owner_id, b && b.owner_id], 'op_resumed', `STS operation #${op.id} resumed`,
    `The admin resumed ${a.name} ↔ ${b ? b.name : 'partner'} after a ${mins < 1 ? 'hold of under a minute' : `${mins} min hold`}. ` +
    `Continue the ${phaseName(op.rdv_phase)} phase.`);
  return { held_ms: held };
}

// Both vessels go back to idle when the operation ends, unless one is already committed to another open operation
// Its simulated storms end with it, so they no longer show on the weather map
function releaseVessels(op) {
  db.prepare('UPDATE weather_hazards SET active = 0 WHERE operation_id = ? AND active = 1').run(op.id);
  const busy = db.prepare(`SELECT 1 FROM sts_operations WHERE id != ? AND status IN ('pending','active','suspended')
    AND (initiator_vessel_id = ? OR partner_vessel_id = ?)`);
  for (const id of [op.initiator_vessel_id, op.partner_vessel_id].filter(Boolean)) {
    if (!busy.get(op.id, id, id)) {
      db.prepare(`UPDATE vessels SET status = 'idle', current_speed_knots = 0 WHERE id = ? AND status IN ('sts_operation','underway','anchored')`).run(id);
    }
  }
}

// Partner master's answer to an operation request
function respondToRequest(opId, userId, accept) {
  const op = q.op.get(opId);
  if (!op) throw new VoyageError('Operation not found', 404);
  const a = q.vessel.get(op.initiator_vessel_id);
  const b = op.partner_vessel_id ? q.vessel.get(op.partner_vessel_id) : null;
  if (!b || b.owner_id !== userId) throw new VoyageError(`Only the master of the partner vessel can answer this request`, 403);
  if (op.partner_accepted_at != null) throw new VoyageError('This request has already been accepted', 409);
  if (op.status !== 'pending') throw new VoyageError(`Operation is ${op.status}`, 409);

  if (accept) {
    db.prepare('UPDATE sts_operations SET partner_accepted_at = ? WHERE id = ?').run(Date.now(), op.id);
    notify([a.owner_id], 'op_accepted', `${b.name} accepted STS operation #${op.id}`,
      `${b.name}'s master agreed to meet ${a.name}. You can now plan the sea routes and start the rendezvous.`);
  } else {
    db.transaction(() => {
      db.prepare(`UPDATE sts_operations SET status = 'cancelled', end_time = ? WHERE id = ?`).run(new Date().toISOString(), op.id);
      releaseVessels(op);
    })();
    notify([a.owner_id], 'op_declined', `${b.name} declined STS operation #${op.id}`,
      `${b.name}'s master declined to meet ${a.name}. The operation is cancelled.`);
  }
  return { accepted: !!accept };
}

// Next stage, by hand. The stage gate (stageGate.js) decides: the checklist, the required inputs, the prior
// stage records and, for Mooring and Transfer, the live weather at the rendezvous must all pass. The page shows
// the same gate on the button; this re-evaluates it on the server, so the button cannot be bypassed.
async function advancePhase(opId, userId, role, getWeather, stsVerdict) {
  const { op } = loadOp(opId, userId, role);
  if (role === 'crew') throw new VoyageError('Only the masters or an admin can change the stage', 403);
  if (!PHASES.some(p => p.id === op.rdv_phase)) throw new VoyageError('Start the rendezvous first', 409);

  const g = await gate.evaluate(op.id, { role, weather: { getWeather, stsVerdict } });
  // The weather sign-off is logged whenever it was taken, pass or fail
  if (g.weather.checked && g._weatherRaw) {
    const w = g._weatherRaw;
    db.prepare(`INSERT INTO weather_logs (operation_id, latitude, longitude, wind_speed_knots, wave_height_m,
      visibility_nm, storm_alert, weather_condition, sea_state) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(op.id, g.weather.lat, g.weather.lng, w.windSpeed, w.waveHeight, w.visibility, w.stormAlert ? 1 : 0, w.conditions, w.seaState);
  }
  if (!g.can_advance) throw new VoyageError(g.reasons[0].text, 409);

  const outputs = gate.completeStage(g, userId, releaseVessels);
  return { phase: g.next, done: g.next === 'complete', recorded: { phase: g.phase, outputs } };
}

function arrive(op, now) {
  db.transaction(() => {
    // The pre-approach stage completes on arrival; its record must exist before the stage can change
    const pos = db.prepare('SELECT id, current_lat AS lat, current_lng AS lng FROM vessels WHERE id IN (?, ?)')
      .all(op.initiator_vessel_id, op.partner_vessel_id);
    gate.recordArrival(op, pos);
    const r = db.prepare(`UPDATE sts_operations SET rdv_phase = 'approach', rdv_phase_started = datetime('now'),
      status = CASE WHEN status = 'pending' THEN 'active' ELSE status END,
      start_time = COALESCE(start_time, ?) WHERE id = ? AND rdv_phase = 'pre_approach'`)
      .run(new Date(now).toISOString(), op.id);
    if (!r.changes) return;
    db.prepare(`UPDATE vessels SET status = 'sts_operation', current_speed_knots = 0 WHERE id IN (?, ?)`)
      .run(op.initiator_vessel_id, op.partner_vessel_id);
    const owners = db.prepare('SELECT owner_id FROM vessels WHERE id IN (?, ?)')
      .all(op.initiator_vessel_id, op.partner_vessel_id).map(v => v.owner_id);
    notify(owners, 'rendezvous', `Rendezvous reached: STS operation #${op.id} started`,
      `Both vessels are at the rendezvous point (${round(op.rdv_calc_lat, 4)}°, ${round(op.rdv_calc_lng, 4)}°). The approach phase has begun.`);
  })();
}

function tick() {
  const now = Date.now();
  const ops = db.prepare(`SELECT * FROM sts_operations
    WHERE rdv_phase = 'pre_approach' AND status IN ('pending', 'active')`).all();
  for (const op of ops) {
    const legs = q.activeLegs.all(op.id);
    if (legs.length < 2) continue;
    let allArrived = true;
    for (const leg of legs) {
      const st = legState(leg, now);
      if (!st.arrived) allArrived = false;
      q.moveVessel.run(round(st.position.lat, 5), round(st.position.lng, 5), Math.round(st.heading),
        st.arrived ? 0 : leg.speed_kn, st.arrived ? 'anchored' : 'underway', leg.vessel_id);
    }
    if (allArrived) arrive(op, now);
  }
}

function legView(leg, op, now) {
  const st = legState(leg, now);
  return {
    id: leg.id,
    vessel_id: leg.vessel_id,
    role: leg.vessel_id === op.initiator_vessel_id ? 'A' : 'B',
    kind: leg.route_kind,
    waypoints: st.waypoints,
    distance_nm: leg.optimized_distance_nm,
    great_circle_nm: leg.original_distance_nm,
    speed_kn: leg.speed_kn,
    sail_hours: leg.estimated_travel_hours,
    depart_ms: leg.depart_ms,
    arrive_ms: leg.arrive_ms,
    max_risk: leg.max_risk,
    jit_fuel_saved_kg: leg.jit_fuel_saved_kg,
    hazard_note: leg.hazard_note,
    weather: leg.weather_conditions ? JSON.parse(leg.weather_conditions) : null,
    progress: st.frac,
    position: st.position,
    heading: Math.round(st.heading),
    remaining_nm: round(st.remaining_nm)
  };
}

function snapshot(opId) {
  const op = db.prepare(`SELECT s.*, v1.name AS a_name, v2.name AS b_name FROM sts_operations s
    JOIN vessels v1 ON v1.id = s.initiator_vessel_id
    LEFT JOIN vessels v2 ON v2.id = s.partner_vessel_id WHERE s.id = ?`).get(opId);
  if (!op) return null;
  // A stopped operation is frozen at the moment the admin stopped it
  const now = op.paused_at != null ? op.paused_at : Date.now();
  const legs = q.activeLegs.all(op.id);
  const names = { [op.initiator_vessel_id]: op.a_name, [op.partner_vessel_id]: op.b_name };
  const withName = v => ({ ...v, vessel_name: names[v.vessel_id] });
  const role = id => id === op.initiator_vessel_id ? 'A' : 'B';
  const shape = l => withName({ vessel_id: l.vessel_id, role: role(l.vessel_id), waypoints: JSON.parse(l.route_waypoints), distance_nm: l.optimized_distance_nm });
  const previous = legs.filter(l => l.route_kind === 'alternative')
    .map(l => q.previousLeg.get(op.id, l.vessel_id, l.id)).filter(Boolean).map(shape);
  const preview = legs.length ? [] : db.prepare(`SELECT * FROM route_optimizations
    WHERE operation_id = ? AND is_active = 1 AND route_kind = 'preview'`).all(op.id).map(shape);
  const vessels = db.prepare(`SELECT id, name, status, current_lat, current_lng, current_heading, current_speed_knots
    FROM vessels WHERE id IN (?, ?)`).all(op.initiator_vessel_id, op.partner_vessel_id)
    .map(v => ({ ...v, role: role(v.id) }));
  return {
    id: op.id,
    status: op.status,
    rdv_phase: op.rdv_phase,
    paused: op.paused_at != null ? { at: op.paused_at, reason: op.pause_reason } : null,
    time_scale: TIME_SCALE,
    now,
    goal: op.rdv_calc_lat != null ? [op.rdv_calc_lat, op.rdv_calc_lng] : null,
    eta_min: op.rdv_eta_min,
    arrival_ms: legs.length ? Math.max(...legs.map(l => l.arrive_ms)) : null,
    designated: op.rendezvous_lat != null ? [op.rendezvous_lat, op.rendezvous_lng] : null,
    legs: legs.map(l => withName(legView(l, op, now))),
    previous,
    preview,
    vessels,
    // A typhoon from an advisory also carries its forecast track and the circles of its exclusion area (exactly
    // what routing avoids), so maps draw the area rather than one circle
    hazards: q.hazards.all(op.id).map(h => (margin.isAdvisory(h) ? {
      ...h,
      margin: margin.summary(h),
      envelope: margin.envelope(h).map(e => [+e.lat.toFixed(4), +e.lng.toFixed(4), +e.r.toFixed(1)]),
    } : h)),
  };
}

function activeSnapshots() {
  return db.prepare(`SELECT DISTINCT s.id FROM sts_operations s
    LEFT JOIN weather_hazards h ON h.operation_id = s.id AND h.active = 1
    WHERE (s.rdv_phase = 'pre_approach' AND s.status IN ('pending', 'active')) OR h.id IS NOT NULL`)
    .all().map(r => snapshot(r.id));
}

function start() {
  tick();
  setInterval(() => {
    try { tick(); } catch (err) { console.error('[voyage] tick failed:', err.message); }
  }, TICK_MS).unref();
}

module.exports = {
  VoyageError, TIME_SCALE, startRendezvous,
  stopOperation, resumeOperation, stopStatus, pendingStopAcks, acknowledgeStop, STOP_REASON_MIN, STOP_REASON_MAX, snapshot, activeSnapshots, start, tick,
  releaseVessels, respondToRequest, advancePhase, loadOp,
  // used by typhoonService to re-plan around exclusion zones
  applyPlan, legState, hazardNote, markPlanBlocked, assertRunning, notify
};
