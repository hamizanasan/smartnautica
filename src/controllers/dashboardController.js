'use strict';
const db = require('../models/database');
const access = require('../services/access');
const { PHASES } = require('../services/rendezvousService');
const voyage = require('../services/voyageService');

// The dashboards' cards open with shimmer skeletons (public/js/skeleton.js); the styles load in the head so they apply before first paint
const SKELETON_CSS = '<link rel="stylesheet" href="/css/skeleton.css">';
const chartData = require('../services/chartData');

const dashboardController = {
  index(req, res) {
    const userId = req.session.userId;
    const role   = req.session.userRole;

    if (role === 'admin') {
      const vessels = db.prepare('SELECT COUNT(*) as count FROM vessels').get();
      const ops     = db.prepare("SELECT COUNT(*) as count FROM sts_operations WHERE status IN ('active','pending')").get();

      const emissionSummary = db.prepare(`
        SELECT SUM(adjusted_co2_kg) as total_co2, SUM(co2_saved_kg) as total_saved,
               COUNT(*) as calc_count
        FROM emission_metrics
      `).get();

      const recentOps = db.prepare(`
        SELECT s.id, s.status, s.created_at, s.cargo_type, s.rdv_phase, s.paused_at,
               v1.name as initiator_name, v2.name as partner_name
        FROM sts_operations s
        JOIN vessels v1 ON v1.id = s.initiator_vessel_id
        LEFT JOIN vessels v2 ON v2.id = s.partner_vessel_id
        ORDER BY s.id DESC LIMIT 8
      `).all();

      const vesselStats = db.prepare(`
        SELECT vessel_type, COUNT(*) as count FROM vessels GROUP BY vessel_type
      `).all();

      // The last 7 calendar days in Malaysia time (same series the chart refreshes from every minute)
      const emissionTrend = chartData.emissionTrend();

      // Fleet status in four chunks (Miller): STS, under way, anchored, idle (+ maintenance when any)
      const byStatus = Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM vessels GROUP BY status').all().map(r => [r.status, r.n]));
      const fleetStatus = [
        { key: 'sts', label: 'In STS operation', n: byStatus.sts_operation || 0 },
        { key: 'way', label: 'Under way', n: byStatus.underway || 0 },
        { key: 'act', label: 'Active', n: byStatus.active || 0 },
        { key: 'anchor', label: 'Anchored', n: byStatus.anchored || 0 },
        { key: 'idle', label: 'Idle', n: byStatus.idle || 0 },
        { key: 'maint', label: 'Maintenance', n: byStatus.maintenance || 0 },
      ].filter(s => s.n > 0);

      // Live operations with their phase, for the phase progress bars
      const liveOps = db.prepare(`
        SELECT s.id, s.status, s.rdv_phase, s.cargo_type, s.paused_at, v1.name AS initiator_name, v2.name AS partner_name
        FROM sts_operations s JOIN vessels v1 ON v1.id = s.initiator_vessel_id LEFT JOIN vessels v2 ON v2.id = s.partner_vessel_id
        WHERE s.status IN ('active','pending') AND s.paused_at IS NULL ORDER BY s.id DESC LIMIT 3
      `).all();

      // What needs the admin: operations on hold, stop orders not yet acknowledged, requests not yet accepted
      const onHold = db.prepare(`
        SELECT s.id, s.status, s.paused_at, s.pause_reason, v1.name AS initiator_name, v2.name AS partner_name
        FROM sts_operations s JOIN vessels v1 ON v1.id = s.initiator_vessel_id LEFT JOIN vessels v2 ON v2.id = s.partner_vessel_id
        WHERE s.paused_at IS NOT NULL OR s.status = 'suspended' ORDER BY s.id DESC
      `).all();
      const unackedStops = db.prepare(`
        SELECT COUNT(*) n FROM op_stops st JOIN sts_operations o ON o.id = st.operation_id
        WHERE st.resumed_at IS NULL AND o.paused_at IS NOT NULL
          AND (SELECT COUNT(*) FROM op_stop_acks k WHERE k.stop_id = st.id)
            < (SELECT COUNT(DISTINCT v.owner_id) FROM vessels v WHERE v.id IN (o.initiator_vessel_id, o.partner_vessel_id))
      `).get().n;
      const awaitingPartner = db.prepare(`SELECT COUNT(*) n FROM sts_operations
        WHERE status = 'pending' AND partner_vessel_id IS NOT NULL AND partner_accepted_at IS NULL`).get().n;
      const opCount = db.prepare('SELECT COUNT(*) n FROM sts_operations').get().n;
      const openOps = db.prepare("SELECT COUNT(*) n FROM sts_operations WHERE status IN ('active','pending','suspended')").get().n;

      const hour = Number(new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kuala_Lumpur', hour: '2-digit', hour12: false }));
      const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

      return res.render('dashboard/admin', {
        title: 'Admin Dashboard — SmartNautica',
        vessels, ops, emissionSummary, recentOps: recentOps.slice(0, 5), vesselStats, emissionTrend,
        fleetStatus, liveOps, onHold, unackedStops, awaitingPartner, opCount, openOps, greeting,
        phases: PHASES.map(p => ({ id: p.id, label: p.label })),
        user: res.locals.user,
        activePage: 'dashboard',
        extraHead: SKELETON_CSS
      });
    }

    // Captain / Crew: their own (or assigned) vessels, and operations where one of them is either party
    const vf = access.vesselFilter('id', userId, role);
    const vessels  = db.prepare(`SELECT * FROM vessels WHERE ${vf.sql}`).all(...vf.params);

    const asA = access.vesselFilter('s.initiator_vessel_id', userId, role);
    const asB = access.vesselFilter('s.partner_vessel_id', userId, role);
    const myIds = new Set(vessels.map(v => v.id));
    // Every operation with one of the user's ships, newest first; the count used to stop at the 8 shown
    const allOps = db.prepare(`
      SELECT s.id, s.status, s.created_at, s.start_time, s.end_time, s.rdv_phase, s.paused_at, s.cargo_type, s.cargo_volume_mt,
             s.initiator_vessel_id, s.partner_vessel_id, s.partner_accepted_at,
             v1.name as initiator_name, v2.name as partner_name, u1.full_name AS initiator_master, u2.full_name AS partner_master
      FROM sts_operations s
      JOIN vessels v1 ON v1.id = s.initiator_vessel_id
      LEFT JOIN vessels v2 ON v2.id = s.partner_vessel_id
      LEFT JOIN users u1 ON u1.id = v1.owner_id
      LEFT JOIN users u2 ON u2.id = v2.owner_id
      WHERE ${asA.sql} OR ${asB.sql}
      ORDER BY s.id DESC
    `).all(...asA.params, ...asB.params).map(op => ({
      ...op,
      myRole: myIds.has(op.initiator_vessel_id) && myIds.has(op.partner_vessel_id) ? 'Both ships'
        : myIds.has(op.initiator_vessel_id) ? 'Initiator' : 'Partner'
    }));
    const recentOps = allOps.slice(0, 5);
    const isOpen = op => ['active', 'pending', 'suspended'].includes(op.status);
    const openOps = allOps.filter(isOpen);
    const liveOps = openOps.filter(op => op.paused_at == null && op.status !== 'suspended').slice(0, 3);

    const ef = access.vesselFilter('v.id', userId, role);
    const emissionSummary = db.prepare(`
      SELECT SUM(em.adjusted_co2_kg) as total_co2_kg,
             SUM(em.co2_saved_kg) as total_saved_kg,
             COUNT(*) as calc_count
      FROM emission_metrics em
      JOIN vessels v ON v.id = em.vessel_id
      WHERE ${ef.sql}
    `).get(...ef.params);

    // Fleet status of the user's own ships, in at most four chunks
    const count = s => vessels.filter(v => s.includes(v.status)).length;
    const fleetStatus = [
      { key: 'sts', status: 'sts_operation', label: 'In STS operation', n: count(['sts_operation']) },
      { key: 'way', status: 'underway', label: 'Under way', n: count(['underway']) },
      { key: 'act', status: 'active', label: 'Active', n: count(['active']) },
      { key: 'anchor', status: 'anchored', label: 'Anchored', n: count(['anchored']) },
      { key: 'idle', status: 'idle', label: 'Idle', n: count(['idle']) },
      { key: 'maint', status: 'maintenance', label: 'Maintenance', n: count(['maintenance']) },
    ].filter(s => s.n > 0);

    const phaseOf = id => PHASES.find(p => p.id === id);
    const ticked = op => db.prepare('SELECT COUNT(*) n FROM sts_checklist WHERE operation_id = ? AND phase = ?').get(op.id, op.rdv_phase).n;

    // Captain: the one thing to do next, most urgent first (Hick, Von Restorff)
    let nextAction = null;
    const waiting = [];
    if (role === 'captain') {
      const stopToAck = voyage.pendingStopAcks(userId)[0];
      const request = openOps.find(op => op.status === 'pending' && op.partner_accepted_at == null && myIds.has(op.partner_vessel_id) && !myIds.has(op.initiator_vessel_id));
      const toTick = liveOps.map(op => ({ op, ph: phaseOf(op.rdv_phase) })).filter(x => x.ph).map(x => ({ ...x, done: ticked(x.op) }))
        .find(x => x.done < x.ph.checklist.length);
      const held = openOps.find(op => op.paused_at != null || op.status === 'suspended');
      const otherMaster = op => myIds.has(op.initiator_vessel_id) ? op.partner_master : op.initiator_master;
      const cands = [
        stopToAck && { title: `Read and acknowledge the stop on STS #${stopToAck.operation_id}`, body: `Reason: ${stopToAck.reason}`, href: `/operations/${stopToAck.operation_id}`, cta: 'Open the operation' },
        request && { title: `Answer the STS request #${request.id}`, body: `${request.initiator_name} asks ${request.partner_name} for a ship-to-ship transfer${request.cargo_type ? ` of ${request.cargo_type}` : ''}. Accept or decline it.`, href: `/operations/${request.id}`, cta: 'Review the request' },
        toTick && { title: `Work through the ${toTick.ph.label} checklist on STS #${toTick.op.id}`, body: `${toTick.op.initiator_name} ↔ ${toTick.op.partner_name || 'partner'}. ${toTick.done} of ${toTick.ph.checklist.length} items ticked${otherMaster(toTick.op) ? `; ${otherMaster(toTick.op)} ticks the same list` : ''}.`, href: `/operations/${toTick.op.id}`, cta: 'Open the checklist', op: toTick.op },
        held && { title: `STS #${held.id} is on hold`, body: `${held.initiator_name} ↔ ${held.partner_name || 'partner'}. Wait for the admin to resume it.`, href: `/operations/${held.id}`, cta: 'Open the operation' },
      ].filter(Boolean);
      nextAction = cands[0] || null;
      cands.slice(1).forEach(c => waiting.push(c.title));
    }

    // Crew: their ship, its open operation and the latest events on it
    let crew = null;
    if (role === 'crew' && vessels[0]) {
      const v = vessels[0];
      const master = db.prepare('SELECT full_name, username FROM users WHERE id = ?').get(v.owner_id);
      const op = openOps[0] || null;
      const ms = s => s == null ? null : typeof s === 'number' ? s : Date.parse(String(s).includes('T') ? s : String(s).replace(' ', 'T') + 'Z');
      const events = [];
      allOps.slice(0, 6).forEach(o => {
        events.push({ at: ms(o.created_at), kind: 'info', text: `STS #${o.id} created with ${o.initiator_vessel_id === v.id ? o.partner_name : o.initiator_name}` });
        if (o.start_time) events.push({ at: ms(o.start_time), kind: 'ok', text: `Rendezvous reached: STS #${o.id} started` });
        if (o.end_time && ['completed', 'cancelled'].includes(o.status)) events.push({ at: ms(o.end_time), kind: o.status === 'completed' ? 'ok' : 'bad', text: `STS #${o.id} ${o.status}` });
      });
      const opIds = allOps.slice(0, 6).map(o => o.id);
      if (opIds.length) {
        const ph = opIds.map(() => '?').join(',');
        db.prepare(`SELECT operation_id, reason, stopped_at, resumed_at FROM op_stops WHERE operation_id IN (${ph})`).all(...opIds).forEach(s => {
          events.push({ at: s.stopped_at, kind: 'bad', text: `STS #${s.operation_id} stopped by admin: ${s.reason}` });
          if (s.resumed_at) events.push({ at: s.resumed_at, kind: 'ok', text: `STS #${s.operation_id} resumed` });
        });
        db.prepare(`SELECT c.operation_id, c.phase, c.item, c.checked_at, u.full_name, u.username FROM sts_checklist c JOIN users u ON u.id = c.checked_by
          WHERE c.operation_id IN (${ph}) ORDER BY c.checked_at DESC LIMIT 5`).all(...opIds).forEach(c => {
          const item = (phaseOf(c.phase) || { checklist: [] }).checklist[c.item];
          events.push({ at: ms(c.checked_at), kind: 'ok', text: `${c.full_name || c.username} ticked: ${item || 'checklist item'}` });
        });
        const like = opIds.map(() => "(n.title LIKE ? OR n.message LIKE ?)").join(' OR ');
        const args = opIds.flatMap(id => [`%#${id} %`, `%#${id} %`]);
        db.prepare(`SELECT n.title, n.created_at FROM notifications n WHERE n.user_id = ? AND n.type = 'weather_alert'
          AND (${like} OR n.message LIKE ?) ORDER BY n.id DESC LIMIT 5`).all(v.owner_id, ...args, `%${v.name}%`)
          .forEach(n => events.push({ at: ms(n.created_at), kind: 'bad', text: n.title }));
      }
      crew = {
        vessel: v, master,
        op: op && { ...op, partner: op.initiator_vessel_id === v.id ? op.partner_name : op.initiator_name, phase: phaseOf(op.rdv_phase),
          phaseIdx: PHASES.findIndex(p => p.id === op.rdv_phase), done: phaseOf(op.rdv_phase) ? ticked(op) : 0 },
        events: events.filter(e => e.at).sort((a, b) => b.at - a.at).slice(0, 5)
      };
    }

    const hour = Number(new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kuala_Lumpur', hour: '2-digit', hour12: false }));
    return res.render('dashboard/index', {
      title: 'Dashboard — SmartNautica',
      vessels, recentOps, liveOps, emissionSummary, fleetStatus, nextAction, waiting, crew,
      opCount: allOps.length, openCount: openOps.length,
      phases: PHASES.map(p => ({ id: p.id, label: p.label })),
      greeting: hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening',
      user: res.locals.user,
      activePage: 'dashboard',
      extraHead: SKELETON_CSS
    });
  }
};

module.exports = dashboardController;
