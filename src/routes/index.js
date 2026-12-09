const express = require('express');
const router = express.Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const authController = require('../controllers/authController');
const dashboardController = require('../controllers/dashboardController');
const vesselController = require('../controllers/vesselController');
const operationController = require('../controllers/operationController');
const emissionController = require('../controllers/emissionController');
const weatherController = require('../controllers/weatherController');
const reportController = require('../controllers/reportController');
const userController = require('../controllers/userController');
const { generateInsights } = require('../services/aiService');
const { buildVesselFacts } = require('../services/vesselFacts');
const { PHASES } = require('../services/rendezvousService');
const voyage = require('../services/voyageService');
const { VoyageError } = voyage;
const { RoutingError } = require('../services/routingService');
const typhoons = require('../services/typhoonService');
const stageGate = require('../services/stageGate');
const { GateError } = stageGate;
const db = require('../models/database');
const access = require('../services/access');
const vesselEdit = require('../services/vesselEdit');

// Public
router.get('/', (req, res) => res.redirect(req.session.userId ? '/dashboard' : '/login'));
router.get('/login', authController.showLogin);
router.post('/login', authController.login);
router.get('/register', authController.showRegister);
router.post('/register', authController.register);
router.get('/logout', authController.logout);
router.get('/forgot-password', authController.showForgot);
router.post('/forgot-password', authController.forgot);
router.get('/reset-password', authController.showReset);
router.post('/reset-password', authController.reset);
// About Us: open to everyone, signed in or not, with an enquiry form for questions and feedback
const aboutController = require('../controllers/aboutController');
router.get('/about', aboutController.show);
router.post('/about/enquiry', aboutController.submitEnquiry);
router.get('/enquiries', requireAuth, requireRole('admin'), aboutController.inbox);

// Dashboard
router.get('/dashboard', requireAuth, dashboardController.index);

// Vessels
router.get('/vessels', requireAuth, vesselController.index);
// Captains register and position their own vessels; admins oversee operations instead
router.get('/vessels/create', requireAuth, requireRole('captain'), vesselController.showCreate);
router.post('/vessels', requireAuth, requireRole('captain'), vesselController.create);
router.get('/vessels/:id', requireAuth, vesselController.show);
// The vessel's own captain edits its details: form, review (nothing saved), confirm (saves, notifies the admins).
// The controller checks ownership on every step; the old unchecked POST /vessels/:id is gone.
router.get('/vessels/:id/edit', requireAuth, requireRole('captain'), vesselController.showEdit);
router.post('/vessels/:id/edit', requireAuth, requireRole('captain'), vesselController.reviewEdit);
router.post('/vessels/:id/edit/confirm', requireAuth, requireRole('captain'), vesselController.confirmEdit);
router.post('/vessels/:id/position', requireAuth, requireRole('captain'), vesselController.updatePosition);
// The vessel's captain assigns crew, who then see the vessel and its operations
router.post('/vessels/:id/crew', requireAuth, requireRole('captain'), vesselController.assignCrew);
router.post('/vessels/:id/crew/:userId/remove', requireAuth, requireRole('captain'), vesselController.removeCrew);

// STS Operations
router.get('/operations', requireAuth, operationController.index);
// A master plans the operation for their own ship; admins own no ships, so they oversee instead
router.get('/operations/create', requireAuth, requireRole('captain'), operationController.showCreate);
router.post('/operations', requireAuth, requireRole('captain'), operationController.create);
router.get('/operations/:id', requireAuth, operationController.show);
router.post('/operations/:id/status', requireAuth, requireRole('captain', 'admin'), operationController.updateStatus);

// Emissions
router.get('/emissions', requireAuth, emissionController.showCalculator);
router.post('/emissions/calculate', requireAuth, emissionController.calculate);
router.get('/emissions/history', requireAuth, emissionController.history);

// Emission reports for the flag State (PDF), admin only
router.get('/reports', requireAuth, requireRole('admin'), reportController.index);
router.get('/reports/fleet.pdf', requireAuth, requireRole('admin'), reportController.fleet);
router.get('/reports/vessel/:id.pdf', requireAuth, requireRole('admin'), reportController.vessel);

// Profile and settings, every role
router.get('/profile', requireAuth, userController.profile);
router.get('/settings', requireAuth, userController.settings);
router.post('/settings/profile', requireAuth, userController.saveProfile);
router.post('/settings/account', requireAuth, userController.saveAccount);
router.post('/settings/password', requireAuth, userController.savePassword);
router.post('/settings/preferences', requireAuth, userController.savePreferences);

// Weather
router.get('/weather', requireAuth, weatherController.showDashboard);
router.get('/weather/forecast', requireAuth, (req, res) => res.redirect('/map'));

// Map page: the weather forecast map with live vessel movement, for every role
router.get('/map', requireAuth, weatherController.showForecastMap);

// API endpoints
router.get('/api/vessels', requireAuth, vesselController.allForMap);
router.get('/api/vessels/:id', requireAuth, vesselController.apiSingle);
router.get('/api/locations', requireAuth, operationController.apiLocations);
router.get('/api/weather', requireAuth, weatherController.apiWeather);
router.get('/api/forecast', requireAuth, weatherController.apiForecast);
router.get('/api/weather/grid', requireAuth, weatherController.apiForecastGrid);
router.post('/api/emissions/calculate', requireAuth, emissionController.apiCalc);

// Chart series for the live refresh (every 60 s); same queries and scoping as the page render
const chartData = require('../services/chartData');
const sendChart = (res, data) => res.set('Cache-Control', 'no-store').json({ ...data, checkedAt: new Date().toISOString() });
router.get('/api/charts/emission-trend', requireAuth, (req, res) => {
  if (req.session.userRole !== 'admin') return res.status(403).json({ error: 'Admins only' });
  sendChart(res, chartData.emissionTrend());
});
router.get('/api/charts/emission-history', requireAuth, (req, res) =>
  sendChart(res, chartData.emissionHistory(req.session.userId, req.session.userRole)));

// ── Rendezvous Orchestration API ──────────────────────────────────────────────

const voyageAction = action => async (req, res) => {
  try {
    const result = await action(Number(req.params.opId), req.session.userId, req.session.userRole, req.body || {});
    res.json({ ok: true, ...(result || {}) });
  } catch (err) {
    if (!(err instanceof VoyageError) && !(err instanceof RoutingError) && !(err instanceof GateError)) console.error('[voyage]', err);
    res.status(err.status || (err instanceof RoutingError ? 422 : 500)).json({ error: err.message });
  }
};

// Plan both legs with A* to the rendezvous goal and set the vessels under way
router.post('/api/rendezvous/:opId/start', requireAuth, requireRole('captain', 'admin'),
  voyageAction(async (...args) => {
    const plan = await voyage.startRendezvous(...args);
    return { goal: plan.goal, arrival_hours: plan.arrival_hours, weather: plan.weather };
  }));
// Typhoon exclusion zones (hard routing constraint): define on or beside a planned path or at a typed centre,
// change the radius, remove one, or clear them all. Each change re-plans both vessels around the zones.
router.post('/api/rendezvous/:opId/typhoons', requireAuth, requireRole('captain', 'admin'),
  voyageAction(typhoons.addTyphoon));
router.post('/api/rendezvous/:opId/typhoons/:hazardId/radius', requireAuth, requireRole('captain', 'admin'),
  (req, res) => voyageAction((opId, userId, role, body) => typhoons.setRadius(opId, Number(req.params.hazardId), userId, role, body))(req, res));
router.post('/api/rendezvous/:opId/typhoons/:hazardId/advisory', requireAuth, requireRole('captain', 'admin'),
  (req, res) => voyageAction((opId, userId, role, body) => typhoons.updateAdvisory(opId, Number(req.params.hazardId), userId, role, body))(req, res));
router.post('/api/rendezvous/:opId/typhoons/:hazardId/remove', requireAuth, requireRole('captain', 'admin'),
  (req, res) => voyageAction((opId, userId, role) => typhoons.removeTyphoon(opId, Number(req.params.hazardId), userId, role))(req, res));
router.post('/api/rendezvous/:opId/clear-weather', requireAuth, requireRole('captain', 'admin'),
  voyageAction(typhoons.clearAll));
router.post('/api/rendezvous/:opId/recheck-plan', requireAuth, requireRole('captain', 'admin'),
  voyageAction(typhoons.recheckPlan));

// Admin hold on a planned operation: the reason is mandatory, and both captains must acknowledge it
router.post('/api/rendezvous/:opId/stop', requireAuth, requireRole('admin'),
  voyageAction((opId, userId, role, body) => voyage.stopOperation(opId, body.reason, userId)));
router.post('/api/rendezvous/:opId/resume', requireAuth, requireRole('admin'),
  voyageAction((opId, userId) => voyage.resumeOperation(opId, userId)));
router.post('/api/stops/:stopId/acknowledge', requireAuth, requireRole('captain'), async (req, res) => {
  try {
    res.json({ ok: true, ...voyage.acknowledgeStop(Number(req.params.stopId), req.session.userId) });
  } catch (err) {
    if (!(err instanceof VoyageError)) console.error('[stop-ack]', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Partner master accepts or declines an operation that names their vessel
router.post('/api/rendezvous/:opId/accept', requireAuth, requireRole('captain'),
  voyageAction((opId, userId) => voyage.respondToRequest(opId, userId, true)));
router.post('/api/rendezvous/:opId/decline', requireAuth, requireRole('captain'),
  voyageAction((opId, userId) => voyage.respondToRequest(opId, userId, false)));

// Advance to next phase (or mark complete): the two masters or an admin, behind the OCIMF weather gate
router.post('/api/rendezvous/:opId/advance', requireAuth, requireRole('captain', 'admin'),
  voyageAction((opId, userId, role) => voyage.advancePhase(opId, userId, role, weatherController.getWeather, weatherController.stsVerdict)));

// Shared phase checklist: everyone on the operation sees it, the masters and admins tick it
const opFor = (req, res) => {
  const op = db.prepare('SELECT * FROM sts_operations WHERE id = ?').get(req.params.opId);
  const r = access.opRole(op, req.session.userId, req.session.userRole);
  if (!op) { res.status(404).json({ error: 'Not found' }); return null; }
  if (!access.canView(r)) { res.status(403).json({ error: 'You are not part of this operation' }); return null; }
  return { op, r };
};
const checklistRows = (opId, phase) => db.prepare(`SELECT c.item, c.checked_at, u.username AS checked_by, u.role
  FROM sts_checklist c JOIN users u ON u.id = c.checked_by WHERE c.operation_id = ? AND c.phase = ? ORDER BY c.item`).all(opId, phase);
router.get('/api/rendezvous/:opId/checklist', requireAuth, (req, res) => {
  const found = opFor(req, res); if (!found) return;
  res.json(checklistRows(found.op.id, String(req.query.phase || found.op.rdv_phase)));
});
router.post('/api/rendezvous/:opId/checklist', requireAuth, (req, res) => {
  const found = opFor(req, res); if (!found) return;
  const { op, r } = found;
  if (!access.canCommand(r)) return res.status(403).json({ error: 'Only the masters or an admin can tick the checklist' });
  const phase = PHASES.find(p => p.id === op.rdv_phase);
  const item = Number(req.body.item);
  if (!phase || req.body.phase !== op.rdv_phase) return res.status(409).json({ error: 'The phase has changed. Reload the page.' });
  if (!Number.isInteger(item) || item < 0 || item >= phase.checklist.length) return res.status(400).json({ error: 'Unknown checklist item' });
  if (op.paused_at != null) return res.status(409).json({ error: 'The operation is stopped by an admin' });
  if (req.body.checked) {
    db.prepare('INSERT OR IGNORE INTO sts_checklist (operation_id, phase, item, checked_by) VALUES (?,?,?,?)').run(op.id, phase.id, item, req.session.userId);
  } else {
    db.prepare('DELETE FROM sts_checklist WHERE operation_id = ? AND phase = ? AND item = ?').run(op.id, phase.id, item);
  }
  res.json(checklistRows(op.id, phase.id));
});

// Stage gate: whether the Advance button is enabled, why not, and the operation's progress (polled by the page)
const gateWeather = { getWeather: weatherController.getWeather, stsVerdict: weatherController.stsVerdict };
const sendGate = async (res, opId, role) => {
  const g = await stageGate.evaluate(opId, { role, weather: gateWeather });
  res.set('Cache-Control', 'no-store').json(stageGate.publicGate(g));
};
router.get('/api/rendezvous/:opId/gate', requireAuth, async (req, res) => {
  const found = opFor(req, res); if (!found) return;
  try { await sendGate(res, found.op.id, found.r === 'crew' ? 'crew' : req.session.userRole); }
  catch (err) { console.error('[gate]', err); res.status(err.status || 500).json({ error: err.message }); }
});
// A required input for the current stage, validated on the server; answers with the new gate state
router.post('/api/rendezvous/:opId/stage-input', requireAuth, async (req, res) => {
  const found = opFor(req, res); if (!found) return;
  const { op, r } = found;
  if (!access.canCommand(r)) return res.status(403).json({ error: 'Only the masters or an admin can record stage inputs' });
  if (op.paused_at != null) return res.status(409).json({ error: 'The operation is stopped by an admin' });
  try {
    stageGate.setInput(op, String(req.body.phase || ''), String(req.body.field || ''), req.body.value, req.session.userId);
    await sendGate(res, op.id, req.session.userRole);
  } catch (err) {
    if (!(err instanceof GateError)) console.error('[stage-input]', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Live voyage state: routes, vessel positions and storm zones (for polling)
router.get('/api/rendezvous/:opId', requireAuth, (req, res) => {
  const found = opFor(req, res); if (!found) return;
  res.json(voyage.snapshot(found.op.id));
});
router.get('/api/voyages/active', requireAuth, (req, res) => {
  const role = req.session.userRole;
  res.json(voyage.activeSnapshots().filter(s => role === 'admin' ||
    access.canView(access.opRole(db.prepare('SELECT * FROM sts_operations WHERE id = ?').get(s.id), req.session.userId, role))));
});

// Notifications (shown as slide-up toasts and in the bell menu)
//
// What the user has read is stored in the database and also in their signed session cookie: "read up to" the
// newest notification when they marked all read, plus the ids read one at a time since then. On Vercel every
// server instance works on its own copy of the database, so a change made on one is not seen by the others;
// the cookie comes with every request, so a notification marked read stays read whichever instance answers.
const NOTIF_IDS_KEPT = 100;
function seenBy(req) {
  const upTo = Number(req.session.notifUpTo) || 0;
  const ids = new Set(Array.isArray(req.session.notifIds) ? req.session.notifIds : []);
  return n => !!n.is_read || n.id <= upTo || ids.has(n.id);
}
function rememberRead(req, id) {
  const upTo = Number(req.session.notifUpTo) || 0;
  if (!(id > upTo)) return;
  const ids = (Array.isArray(req.session.notifIds) ? req.session.notifIds : []).filter(x => x > upTo && x !== id);
  req.session.notifIds = [...ids, id].slice(-NOTIF_IDS_KEPT);
}
const unreadOf = (req, rows) => { const seen = seenBy(req); return rows.filter(n => !seen(n)); };

router.get('/api/notifications', requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT id, type, title, message, created_at, is_read FROM notifications
    WHERE user_id = ? AND is_read = 0 ORDER BY id DESC`).all(req.session.userId);
  res.json(unreadOf(req, rows).slice(0, 5).map(({ is_read, ...n }) => n));
});
// Bell menu: the latest notifications, read or not
// A captain's vessel edit carries its audit record: the captain's details and every field, before and after
router.get('/api/notifications/recent', requireAuth, (req, res) => {
  const list = db.prepare(`SELECT n.id, n.type, n.title, n.message, n.is_read, n.created_at, n.vessel_change_id,
      c.vessel_id AS change_vessel_id, c.vessel_name AS change_vessel_name, c.vessel_imo AS change_vessel_imo,
      c.changes AS change_fields, c.actor AS change_actor, c.created_at AS change_at
    FROM notifications n LEFT JOIN vessel_change_log c ON c.id = n.vessel_change_id
    WHERE n.user_id = ? ORDER BY n.id DESC LIMIT 12`).all(req.session.userId)
    .map(({ vessel_change_id, change_vessel_id, change_vessel_name, change_vessel_imo, change_fields, change_actor, change_at, ...n }) => {
      const change = vesselEdit.changeDetail({ vessel_change_id, change_vessel_id, change_vessel_name, change_vessel_imo, change_fields, change_actor, change_at });
      return change ? { ...n, change } : n;
    });
  const seen = seenBy(req);
  list.forEach(n => { n.is_read = seen(n) ? 1 : 0; });
  const unread = unreadOf(req, db.prepare('SELECT id, is_read FROM notifications WHERE user_id = ? AND is_read = 0').all(req.session.userId)).length;
  // Stop orders the captain still has to acknowledge, shown as a pop-up that cannot be dismissed
  const holds = req.session.userRole === 'captain' ? voyage.pendingStopAcks(req.session.userId) : [];
  res.json({ unread, list, holds });
});
router.post('/api/notifications/read-all', requireAuth, (req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0').run(req.session.userId);
  const newest = db.prepare('SELECT MAX(id) AS id FROM notifications WHERE user_id = ?').get(req.session.userId).id || 0;
  req.session.notifUpTo = Math.max(Number(req.session.notifUpTo) || 0, newest);
  req.session.notifIds = [];
  res.json({ ok: true, unread: 0 });
});
// Mark some read: { ids: [..] }. The page sends the ids closed together in one request, so replies cannot
// overwrite each other's cookie. Only the user's own rows change; remembered ids only affect what this user sees.
function markRead(req, ids) {
  const upd = db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?');
  db.transaction(() => ids.forEach(id => upd.run(id, req.session.userId)))();
  ids.forEach(id => rememberRead(req, id));
}
router.post('/api/notifications/read', requireAuth, (req, res) => {
  const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number))];
  if (!ids.length || ids.length > 50 || !ids.every(id => Number.isInteger(id) && id > 0)) {
    return res.status(400).json({ error: 'Give the ids of up to 50 notifications.' });
  }
  markRead(req, ids);
  res.json({ ok: true });
});
router.post('/api/notifications/:id/read', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Unknown notification' });
  markRead(req, [id]);
  res.json({ ok: true });
});

// Where this server keeps its data, for admins: is the database on the host's volume (kept across redeploys),
// where the session key comes from, and which commit is running. No secrets.
router.get('/api/system/status', requireAuth, requireRole('admin'), (req, res) => {
  const path = require('path');
  const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH || null;
  const dbFile = db.name;
  const host = process.env.RAILWAY_ENVIRONMENT ? 'railway' : process.env.VERCEL ? 'vercel' : 'local';
  const onVolume = !!volume && path.resolve(dbFile).startsWith(path.resolve(volume));
  res.json({
    host,
    commit: (process.env.RAILWAY_GIT_COMMIT_SHA || process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || null,
    database: {
      file: path.basename(dbFile),
      on_volume: onVolume,
      volume_mount: volume,
      kept_across_redeploys: onVolume || host === 'local',
      counts: {
        users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
        vessels: db.prepare('SELECT COUNT(*) AS n FROM vessels').get().n,
        operations: db.prepare('SELECT COUNT(*) AS n FROM sts_operations').get().n,
      },
    },
    session_key: req.app.locals.sessionKeySource,   // env | file | memory
    uptime_s: Math.round(process.uptime()),
  });
});

// MarineAI connection status for admins: whether the key reached the server and is well-formed (never the key
// itself), the last success and error. ?test=1 also sends one small free request.
router.get('/api/ai/status', requireAuth, requireRole('admin'), async (req, res) => {
  const { status, liveTest } = require('../services/aiService');
  const test = req.query.test === '1' ? await liveTest() : undefined;
  res.json({ ...status(), ...(test ? { live_test: test } : {}) });
});

// MarineAI insights
router.post('/api/ai/insights', requireAuth, async (req, res) => {
  try {
    const { type, data } = req.body;
    if (!type || !data) return res.status(400).json({ error: 'type and data required' });
    if (type === 'vessel') {
      const built = buildVesselFacts(data.vessel_id);
      if (!built) return res.status(404).json({ error: 'Vessel not found' });
      const insights = await generateInsights(type, built.facts);
      return res.json({ ...insights, metrics: built.metrics });
    }
    const insights = await generateInsights(type, data);
    res.json(insights);
  } catch (err) {
    console.error('[ai/insights]', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
