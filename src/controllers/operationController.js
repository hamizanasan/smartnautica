const db = require('../models/database');
const { planRoute } = require('../services/routingService');
const { TIME_SCALE, releaseVessels, stopStatus, STOP_REASON_MIN, STOP_REASON_MAX } = require('../services/voyageService');
const landMask = require('../services/landMask');
const access = require('../services/access');
const { PHASES } = require('../services/rendezvousService');
const storm = require('../services/stormAvoidance');
const typhoons = require('../services/typhoonService');
const typhoonMargin = require('../services/typhoonMargin');
const stageGate = require('../services/stageGate');
const forecastGrid = require('../services/forecastGrid');

const MAX_CARGO_MT = 600000;   // largest ULCC deadweight
const MAX_SNAP_CELLS = 2;      // a named zone may sit within about 3 NM of the coastline grid

const notifyStmt = db.prepare('INSERT INTO notifications (user_id, type, title, message) VALUES (?,?,?,?)');

function validateOperation(form, userId) {
  const errors = {};
  const initiator = form.initiator_vessel_id
    ? db.prepare('SELECT * FROM vessels WHERE id = ? AND owner_id = ?').get(form.initiator_vessel_id, userId) : null;
  if (!initiator) errors.initiator_vessel_id = 'Choose one of your own vessels.';

  const partner = form.partner_vessel_id
    ? db.prepare('SELECT v.*, u.username AS owner FROM vessels v JOIN users u ON u.id = v.owner_id WHERE v.id = ?').get(form.partner_vessel_id) : null;
  if (!form.partner_vessel_id) errors.partner_vessel_id = 'Choose the partner vessel. A ship-to-ship transfer needs two ships.';
  else if (!partner) errors.partner_vessel_id = 'That partner vessel is not registered.';
  else if (initiator && partner.id === initiator.id) errors.partner_vessel_id = 'The partner must be a different ship from the initiating vessel.';

  for (const [field, v] of [['initiator_vessel_id', initiator], ['partner_vessel_id', partner]]) {
    if (errors[field] || !v) continue;
    const busy = access.openOperationOf(v.id);
    if (busy) errors[field] = `${v.name} is already in STS operation #${busy.id} (${busy.status}). One ship can only be in one operation at a time.`;
  }

  if (form.location_id && !db.prepare('SELECT id FROM sts_locations WHERE id = ? AND is_active = 1').get(form.location_id)) {
    errors.location_id = 'Choose a location from the list.';
  }

  const hasLat = form.rendezvous_lat !== '', hasLng = form.rendezvous_lng !== '';
  if (hasLat !== hasLng) {
    errors[hasLat ? 'rendezvous_lng' : 'rendezvous_lat'] = 'Enter both latitude and longitude, or leave both empty to meet halfway.';
  } else if (hasLat) {
    const lat = Number(form.rendezvous_lat), lng = Number(form.rendezvous_lng);
    const { bbox } = landMask;
    if (!Number.isFinite(lat) || lat < bbox.latMin || lat >= bbox.latMax) {
      errors.rendezvous_lat = `Latitude must be between ${bbox.latMin}° and ${bbox.latMax}° N (Malaysian waters).`;
    }
    if (!Number.isFinite(lng) || lng < bbox.lngMin || lng >= bbox.lngMax) {
      errors.rendezvous_lng = `Longitude must be between ${bbox.lngMin}° and ${bbox.lngMax}° E (Malaysian waters).`;
    }
    if (!errors.rendezvous_lat && !errors.rendezvous_lng && !landMask.isSea(lat, lng)) {
      const s = landMask.nearestSea(lat, lng, MAX_SNAP_CELLS);
      if (!s) errors.rendezvous_lat = `${lat.toFixed(4)}°, ${lng.toFixed(4)}° is on land. Pick the meeting point at sea.`;
    }
  }

  if (form.cargo_volume_mt !== '') {
    const mt = Number(form.cargo_volume_mt);
    if (!Number.isFinite(mt) || mt <= 0 || mt > MAX_CARGO_MT) {
      errors.cargo_volume_mt = `Cargo volume must be more than 0 and at most ${MAX_CARGO_MT.toLocaleString('en-US')} MT.`;
    }
  }
  if (form.cargo_type.length > 60) errors.cargo_type = 'Cargo type can be at most 60 characters.';
  if (form.notes.length > 1000) errors.notes = 'Notes can be at most 1,000 characters.';
  return { errors, initiator, partner };
}

function routeNote(legs, hazards) {
  const parts = legs.map(l =>
    `${l.vessel_name} ${(+l.optimized_distance_nm).toFixed(1)} NM sea route (straight line ${(+l.original_distance_nm).toFixed(1)} NM), max weather risk ${Math.round((l.max_risk || 0) * 100)}%` +
    (l.hazard_note ? ` (${l.hazard_note})` : ''));
  if (hazards.length) {
    parts.push(`ACTIVE TYPHOON EXCLUSION ZONES (routes must stay outside): ${hazards.map(h => {
      const at = `${h.name}, centre ${(+h.center_lat).toFixed(2)}°N ${(+h.center_lng).toFixed(2)}°E, winds to ${h.max_wind_kn} kn`;
      if (!typhoonMargin.isAdvisory(h)) return `${at}, exclusion radius ${storm.exclusionNm(h)} NM`;
      const s = typhoonMargin.summary(h);
      return `${at}, 34-kn radius ${s.r34} NM, ${s.moving ? `moving ${Math.round(s.dir)}° at ${s.kn} kn` : 'stationary'}; ` +
        `keep ${s.fixed} NM from the centre (fixed radius)${s.switch_h != null ? `, widening with the forecast swath after +${s.switch_h} h to ${s.end.r} NM by +${s.horizon} h` : ` for the ${s.horizon} h forecast`}`;
    }).join('; ')}`);
  }
  return parts.join('; ');
}

function renderCreate(req, res, formData, errors, status = 200) {
  const count = Object.keys(errors).length;
  res.status(status).render('operations/create', {
    title: 'Initiate STS Operation — SmartNautica',
    vessels: db.prepare('SELECT * FROM vessels WHERE owner_id = ?').all(req.session.userId),
    locations: db.prepare('SELECT * FROM sts_locations WHERE is_active = 1').all(),
    allVessels: db.prepare(`SELECT v.*, u.username as owner FROM vessels v JOIN users u ON v.owner_id = u.id
      ORDER BY v.owner_id = ? DESC, v.name`).all(req.session.userId),
    formData, errors, bbox: landMask.bbox,
    error: count ? `${count} field${count > 1 ? 's need' : ' needs'} fixing before the operation can be created.` : null,
    user: res.locals.user
  });
}

// Each advisory typhoon against the operation: the margin rule's figures, and where both vessels and the
// meeting point stand (distance, semicircle, clearance from the forecast exclusion area, swell watch)
function typhoonView(op, hazards) {
  const vessels = db.prepare('SELECT id, name, current_lat, current_lng FROM vessels WHERE id IN (?, ?)')
    .all(op.initiator_vessel_id, op.partner_vessel_id || -1).filter(v => v.current_lat != null);
  const meet = op.rdv_calc_lat != null ? [op.rdv_calc_lat, op.rdv_calc_lng] : op.rendezvous_lat != null ? [op.rendezvous_lat, op.rendezvous_lng] : null;
  const out = {};
  hazards.filter(typhoonMargin.isAdvisory).forEach(h => {
    out[h.id] = {
      summary: typhoonMargin.summary(h),
      vessels: vessels.map(v => ({ name: v.name, role: v.id === op.initiator_vessel_id ? 'A' : 'B', ...typhoonMargin.relate(h, v.current_lat, v.current_lng) })),
      meet: meet ? typhoonMargin.relate(h, meet[0], meet[1]) : null,
    };
  });
  return out;
}

const operationController = {
  // Operations where one of the user's vessels is the initiator or the partner
  index(req, res) {
    const asA = access.vesselFilter('s.initiator_vessel_id', req.session.userId, req.session.userRole);
    const asB = access.vesselFilter('s.partner_vessel_id', req.session.userId, req.session.userRole);
    const ops = db.prepare(`
      SELECT s.*, v1.name as initiator_name, v2.name as partner_name,
             l.name as location_name
      FROM sts_operations s
      JOIN vessels v1 ON v1.id = s.initiator_vessel_id
      LEFT JOIN vessels v2 ON v2.id = s.partner_vessel_id
      LEFT JOIN sts_locations l ON l.id = s.location_id
      WHERE ${asA.sql} OR ${asB.sql}
      ORDER BY s.created_at DESC
    `).all(...asA.params, ...asB.params);
    // Open operations first (on hold, active, pending), then the rest newest first
    const RANK = { suspended: 0, active: 1, pending: 2 };
    const isAdmin = req.session.userRole === 'admin';
    ops.sort((a, b) => ((a.paused_at != null ? 0 : RANK[a.status] ?? 9) - (b.paused_at != null ? 0 : RANK[b.status] ?? 9)) || b.id - a.id);
    // Captain and crew see which side of each transfer their ship is on
    if (!isAdmin) {
      const mine = new Set(access.vesselIdsFor(req.session.userId, req.session.userRole));
      ops.forEach(o => {
        o.myRole = mine.has(o.initiator_vessel_id) && mine.has(o.partner_vessel_id) ? 'Both ships'
          : mine.has(o.initiator_vessel_id) ? 'Initiator' : 'Partner';
      });
    }
    const counts = ops.reduce((c, o) => { const k = o.paused_at != null || o.status === 'suspended' ? 'hold' : o.status; c[k] = (c[k] || 0) + 1; return c; }, {});
    res.render('operations/index', {
      title: 'STS Operations — SmartNautica',
      ops, isAdmin, counts, phases: PHASES.map(p => ({ id: p.id, label: p.label })),
      filterStatus: ['active', 'pending', 'hold', 'completed', 'cancelled'].includes(req.query.status) ? req.query.status : '',
      query: String(req.query.q || '').trim().slice(0, 80),
      user: res.locals.user
    });
  },

  showCreate(req, res) {
    renderCreate(req, res, {}, {});
  },

  async create(req, res) {
    const form = {};
    ['initiator_vessel_id', 'partner_vessel_id', 'location_id', 'rendezvous_lat', 'rendezvous_lng', 'cargo_type', 'cargo_volume_mt', 'notes']
      .forEach(f => { form[f] = req.body[f] == null ? '' : String(req.body[f]).trim(); });
    const { errors, initiator: vessel, partner } = validateOperation(form, req.session.userId);
    if (Object.keys(errors).length) return renderCreate(req, res, form, errors, 422);
    const { location_id, rendezvous_lat, rendezvous_lng, cargo_type, cargo_volume_mt, notes } = form;

    // Ships of one fleet need no consent; another master accepts first
    const ownFleet = partner.owner_id === vessel.owner_id;
    const result = db.prepare(`
      INSERT INTO sts_operations
        (initiator_vessel_id, partner_vessel_id, location_id, rendezvous_lat, rendezvous_lng,
         cargo_type, cargo_volume_mt, notes, status, partner_accepted_at)
      VALUES (?,?,?,?,?,?,?,?,'pending',?)
    `).run(
      vessel.id,
      partner.id,
      location_id || null,
      rendezvous_lat ? parseFloat(rendezvous_lat) : null,
      rendezvous_lng ? parseFloat(rendezvous_lng) : null,
      cargo_type || null,
      cargo_volume_mt ? parseFloat(cargo_volume_mt) : null,
      notes || null,
      ownFleet ? Date.now() : null
    );
    if (!ownFleet) {
      const cargo = [cargo_type, cargo_volume_mt ? `${Number(cargo_volume_mt).toLocaleString('en-US')} MT` : ''].filter(Boolean).join(', ');
      notifyStmt.run(partner.owner_id, 'op_request', `STS request #${result.lastInsertRowid}: ${vessel.name} wants to meet ${partner.name}`,
        `${vessel.name}'s master has asked ${partner.name} to join a ship-to-ship transfer${cargo ? ` (${cargo})` : ''}. ` +
        'Open the operation to accept or decline. The rendezvous cannot sail until you accept.');
    }

    // Preview of the initiator's sea route; replaced by both vessels' legs when the rendezvous starts
    if (rendezvous_lat && rendezvous_lng && vessel.current_lat != null) {
      try {
        const goal = { lat: parseFloat(rendezvous_lat), lng: parseFloat(rendezvous_lng) };
        const p = await planRoute(vessel, goal);
        const wps = p.route.waypoints, last = wps[wps.length - 1];
        db.prepare(`
          INSERT INTO route_optimizations
            (operation_id, vessel_id, origin_lat, origin_lng, destination_lat, destination_lng,
             original_distance_nm, optimized_distance_nm, estimated_travel_hours, eta_datetime,
             weather_conditions, route_waypoints, route_kind, is_active, speed_kn, max_risk)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'preview',1,?,?)
        `).run(
          result.lastInsertRowid, vessel.id, wps[0][0], wps[0][1], last[0], last[1],
          +p.route.great_circle_nm.toFixed(2), +p.route.distance_nm.toFixed(2), +p.hours.toFixed(2),
          new Date(Date.now() + p.hours * 3600000).toISOString(),
          JSON.stringify({ source: p.weather_source, max_wind_kn: +p.route.max_wind_kn.toFixed(1), max_wave_m: +p.route.max_wave_m.toFixed(1) }),
          JSON.stringify(wps), +p.speed_kn.toFixed(1), +p.route.max_risk.toFixed(2)
        );
      } catch (err) {
        console.warn(`[operations] route preview for #${result.lastInsertRowid} failed: ${err.message}`);
      }
    }

    db.prepare('UPDATE vessels SET status = ? WHERE id = ?').run('sts_operation', vessel.id);
    // Confirmation for the master who planned it; the toast shows on the operation page
    notifyStmt.run(req.session.userId, 'op_created', `STS operation #${result.lastInsertRowid} created`,
      ownFleet
        ? `${vessel.name} and ${partner.name} are both in your fleet. You can plan the sea routes and start the rendezvous.`
        : `Request sent to ${partner.name}'s master. The rendezvous can sail once they accept.`);
    res.redirect('/operations/' + result.lastInsertRowid);
  },

  show(req, res) {
    const op = db.prepare(`
      SELECT s.*,
             v1.name as initiator_name, v1.fuel_type as initiator_fuel, v1.vessel_type as initiator_type,
             v1.current_lat as initiator_lat, v1.current_lng as initiator_lng,
             v1.max_speed_knots as initiator_speed, v1.engine_power_kw as initiator_power,
             v2.name as partner_name, v2.vessel_type as partner_type,
             v2.current_lat as partner_lat, v2.current_lng as partner_lng,
             l.name as location_name
      FROM sts_operations s
      JOIN vessels v1 ON v1.id = s.initiator_vessel_id
      LEFT JOIN vessels v2 ON v2.id = s.partner_vessel_id
      LEFT JOIN sts_locations l ON l.id = s.location_id
      WHERE s.id = ?
    `).get(req.params.id);
    if (!op) return res.redirect('/operations');
    const opRole = access.opRole(op, req.session.userId, req.session.userRole);
    if (!access.canView(opRole)) {
      return res.status(403).render('error', {
        title: 'Access Denied', user: res.locals.user,
        message: 'Only the masters and crew of the two vessels, or an admin, can open this STS operation.'
      });
    }
    const partnerOwner = op.partner_vessel_id ? db.prepare('SELECT owner_id FROM vessels WHERE id = ?').get(op.partner_vessel_id) : null;
    const isPartnerMaster = req.session.userRole === 'captain' && partnerOwner && partnerOwner.owner_id === req.session.userId;

    const legs = db.prepare(`
      SELECT r.*, v.name AS vessel_name FROM route_optimizations r
      JOIN vessels v ON v.id = r.vessel_id
      WHERE r.operation_id = ? AND r.is_active = 1 AND r.route_kind IS NOT NULL
      ORDER BY r.id
    `).all(op.id);
    const hazards = db.prepare('SELECT * FROM weather_hazards WHERE operation_id = ? AND active = 1 ORDER BY id').all(op.id);
    const weather = db.prepare('SELECT * FROM weather_logs WHERE operation_id = ? ORDER BY logged_at DESC LIMIT 5').all(op.id);
    const emission = db.prepare('SELECT * FROM emission_metrics WHERE operation_id = ? ORDER BY calculated_at DESC LIMIT 1').get(op.id);

    res.render('operations/show', {
      title: `STS Operation #${op.id} — SmartNautica`,
      extraHead: '<link rel="stylesheet" href="/css/sts.css">',
      op, legs, hazards, routeNote: routeNote(legs, hazards), timeScale: TIME_SCALE, weather, emission,
      exclusionNm: storm.exclusionNm,
      forecastHours: forecastGrid.HOURS,
      typhoonLimits: { ...storm.RADIUS, fraction: typhoons.FRACTION, maxZones: typhoons.MAX_ZONES, nearGap: typhoons.NEAR_GAP_NM,
        rule: typhoonMargin.RULE, input: typhoonMargin.INPUT, transferH: typhoons.TRANSFER_ALLOWANCE_H },
      typhoonView: typhoonView(op, hazards),
      stageInputs: Object.fromEntries(Object.entries(stageGate.STAGE_INPUTS).map(([k, list]) =>
        [k, list.map(({ validate, ...d }) => d)])),
      stageLog: stageGate.stageLog(op.id),
      opRole, canCommand: access.canCommand(opRole), isPartnerMaster,
      awaitingPartner: op.partner_vessel_id != null && op.partner_accepted_at == null && op.status === 'pending',
      stop: op.paused_at != null ? stopStatus(op.id) : null,
      stopReasonMin: STOP_REASON_MIN, stopReasonMax: STOP_REASON_MAX,
      user: res.locals.user
    });
  },

  updateStatus(req, res) {
    const { status } = req.body;
    const op = db.prepare('SELECT * FROM sts_operations WHERE id = ?').get(req.params.id);
    if (!op) return res.redirect('/operations');
    if (!access.canCommand(access.opRole(op, req.session.userId, req.session.userRole))) {
      return res.status(403).render('error', {
        title: 'Access Denied', user: res.locals.user,
        message: 'Only the masters of the two vessels, or an admin, can change this operation.'
      });
    }
    // Holds go through the admin stop / resume, which keeps the voyage clock consistent
    if (!['active', 'completed', 'cancelled'].includes(status) || op.paused_at != null
        || ['completed', 'cancelled'].includes(op.status)
        || (status === 'active' && op.partner_accepted_at == null)) {
      return res.redirect('/operations/' + req.params.id);
    }
    // A rendezvous in progress completes through its stage gate (Departure), never by marking it complete here
    if (status === 'completed' && PHASES.some(p => p.id === op.rdv_phase)) {
      return res.status(409).render('error', {
        title: 'Stage gate — SmartNautica', user: res.locals.user,
        message: `STS operation #${op.id} is in the ${PHASES.find(p => p.id === op.rdv_phase).label} stage. It completes when the Departure stage is signed off, so every stage keeps its record.`
      });
    }

    const updates = { status };
    if (status === 'active') updates.start_time = new Date().toISOString();
    if (status === 'completed' || status === 'suspended') updates.end_time = new Date().toISOString();

    db.prepare(`
      UPDATE sts_operations SET status = ?,
        start_time = COALESCE(?, start_time),
        end_time = COALESCE(?, end_time)
      WHERE id = ?
    `).run(updates.status, updates.start_time || null, updates.end_time || null, req.params.id);

    if (status === 'completed' || status === 'cancelled') {
      releaseVessels(op);
      // The other side hears about it at once
      const parties = db.prepare('SELECT id, name, owner_id FROM vessels WHERE id IN (?, ?)').all(op.initiator_vessel_id, op.partner_vessel_id);
      const names = parties.map(v => v.name).join(' ↔ ');
      const others = [...new Set(parties.map(v => v.owner_id))].filter(id => id !== req.session.userId);
      others.forEach(uid => notifyStmt.run(uid, status === 'cancelled' ? 'op_stopped' : 'op_resumed',
        `STS operation #${op.id} ${status}`, `${req.session.username} marked ${names} as ${status}. Both vessels are released.`));
    }
    res.redirect('/operations/' + req.params.id);
  },

  apiLocations(req, res) {
    const locs = db.prepare('SELECT * FROM sts_locations WHERE is_active = 1').all();
    res.json(locs);
  }
};

module.exports = operationController;
