'use strict';
const bcrypt = require('bcryptjs');
const db = require('../models/database');
const access = require('../services/access');
const corridorMap = require('../services/corridorMap');
const { EMAIL_RE, LANDINGS } = require('./authController');

const PHONE_RE = /^\+?[0-9][0-9 ()-]{6,19}$/;
const LIMITS = { full_name: 80, job_title: 60, company: 100, country: 56, phone: 20, bio: 280 };
// Admin profile: the newest vessels, two full rows of four cards
const RECENT_VESSELS = 8;

function profileData(user) {
  const vf = access.vesselFilter('v.id', user.id, user.role);
  const vessels = db.prepare(`
    SELECT v.*, u.username AS owner_username, u.full_name AS owner_name,
      (SELECT s.id FROM sts_operations s WHERE (s.initiator_vessel_id = v.id OR s.partner_vessel_id = v.id)
         AND s.status IN ('pending','active','suspended') ORDER BY s.id DESC LIMIT 1) AS open_op,
      (SELECT COUNT(*) FROM users c WHERE c.role = 'crew' AND c.vessel_id = v.id) AS crew_count
    FROM vessels v JOIN users u ON u.id = v.owner_id WHERE ${vf.sql}
    ORDER BY ${user.role === 'admin' ? `v.created_at DESC LIMIT ${RECENT_VESSELS}` : 'v.name'}`).all(...vf.params);

  // Fleet positions: the vessels above that report a position, numbered as their cards
  const chart = corridorMap.fleetChart(vessels.map((v, i) => ({ n: i + 1, id: v.id, name: v.name, status: v.status,
      lat: v.current_lat, lng: v.current_lng, hdg: v.current_heading || 0, kn: v.current_speed_knots || 0 }))
    .filter(v => v.lat != null && v.lng != null));

  const a = access.vesselFilter('s.initiator_vessel_id', user.id, user.role);
  const b = access.vesselFilter('s.partner_vessel_id', user.id, user.role);
  const opStats = db.prepare(`SELECT
      SUM(s.status IN ('pending','active','suspended')) AS open,
      SUM(s.status = 'completed') AS completed, COUNT(*) AS total,
      SUM(CASE WHEN s.status = 'completed' THEN s.cargo_volume_mt ELSE 0 END) AS cargo
    FROM sts_operations s WHERE ${a.sql} OR ${b.sql}`).get(...a.params, ...b.params);

  const ef = access.vesselFilter('v.id', user.id, user.role);
  const em = db.prepare(`SELECT COUNT(*) AS records, SUM(em.adjusted_co2_kg) AS co2, SUM(em.co2_saved_kg) AS saved
    FROM emission_metrics em JOIN vessels v ON v.id = em.vessel_id WHERE ${ef.sql}`).get(...ef.params);

  // Activity: operations, emission records and alerts, newest first
  const acts = [];
  db.prepare(`SELECT s.id, s.status, s.created_at, s.end_time, v1.name AS a, v2.name AS b FROM sts_operations s
    JOIN vessels v1 ON v1.id = s.initiator_vessel_id LEFT JOIN vessels v2 ON v2.id = s.partner_vessel_id
    WHERE ${a.sql} OR ${b.sql} ORDER BY s.id DESC LIMIT 8`).all(...a.params, ...b.params).forEach(o => {
    acts.push({ at: o.created_at, icon: 'sts', title: `STS operation #${o.id} planned`, text: `${o.a} ↔ ${o.b || 'partner'}`, href: `/operations/${o.id}`, tone: 'accent' });
    if (o.end_time && ['completed', 'cancelled'].includes(o.status)) {
      acts.push({ at: o.end_time, icon: o.status === 'completed' ? 'check' : 'x', title: `STS operation #${o.id} ${o.status}`, text: `${o.a} ↔ ${o.b || 'partner'}`, href: `/operations/${o.id}`, tone: o.status === 'completed' ? 'ok' : 'muted' });
    }
  });
  db.prepare(`SELECT em.calculated_at, em.adjusted_co2_kg, v.name FROM emission_metrics em JOIN vessels v ON v.id = em.vessel_id
    WHERE ${ef.sql} ORDER BY em.id DESC LIMIT 5`).all(...ef.params).forEach(e => {
    acts.push({ at: e.calculated_at, icon: 'leaf', title: 'Emission record logged', text: `${e.name}: ${(e.adjusted_co2_kg / 1000).toFixed(2)} t CO₂`, href: '/emissions/history', tone: 'warn' });
  });
  if (user.role === 'admin') {
    db.prepare(`SELECT l.*, v.name FROM report_log l LEFT JOIN vessels v ON v.id = l.vessel_id WHERE l.user_id = ? ORDER BY l.id DESC LIMIT 5`).all(user.id).forEach(l => {
      acts.push({ at: l.created_at, icon: 'report', title: `${l.kind === 'fleet' ? 'Fleet' : 'Ship'} emission report issued`, text: `${l.name || 'All ships'} · ${l.report_no}`, href: '/reports', tone: 'accent' });
    });
  }
  const toTime = s => new Date(String(s).includes('T') ? s : String(s).replace(' ', 'T') + 'Z').getTime();
  acts.sort((x, y) => toTime(y.at) - toTime(x.at));

  const extra = {};
  if (user.role === 'admin') {
    extra.users = db.prepare('SELECT role, COUNT(*) AS n FROM users GROUP BY role').all().reduce((m, r) => ({ ...m, [r.role]: r.n }), {});
    extra.fleetCount = db.prepare('SELECT COUNT(*) AS n FROM vessels').get().n;
    extra.reports = db.prepare('SELECT COUNT(*) AS n FROM report_log').get().n;
  }
  if (user.role === 'crew' && user.vessel_id) {
    extra.master = db.prepare('SELECT u.username, u.full_name FROM vessels v JOIN users u ON u.id = v.owner_id WHERE v.id = ?').get(user.vessel_id);
  }
  return { vessels, chart, map: corridorMap, opStats, em, activity: acts.slice(0, 10), extra };
}

function renderSettings(req, res, extra = {}, status = 200) {
  const u = res.locals.user;
  res.status(status).render('users/settings', {
    title: 'Settings — SmartNautica',
    activePage: 'settings',
    tab: extra.tab || req.query.tab || 'profile',
    form: extra.form || u,
    errors: extra.errors || {},
    notice: extra.notice || { profile: 'Profile saved.', account: 'Email address updated.', password: 'Password changed. Use the new password next time you sign in.', preferences: 'Preferences saved.' }[req.query.saved] || null,
    landings: Object.keys(LANDINGS).filter(k => k !== 'reports' || u.role === 'admin'),
    user: u
  });
}

const str = (req, k) => String(req.body[k] == null ? '' : req.body[k]).trim();

const userController = {
  profile(req, res) {
    const user = res.locals.user;
    res.render('users/profile', {
      title: `${user.displayName} — SmartNautica`,
      activePage: 'profile',
      ...profileData(user),
      user
    });
  },

  settings(req, res) { renderSettings(req, res); },

  saveProfile(req, res) {
    const f = {}; const errors = {};
    Object.keys(LIMITS).forEach(k => { f[k] = str(req, k); if (f[k].length > LIMITS[k]) errors[k] = `At most ${LIMITS[k]} characters.`; });
    if (!f.full_name) errors.full_name = 'Enter your full name as it appears on your certificate of competency.';
    if (f.phone && !errors.phone && !PHONE_RE.test(f.phone)) errors.phone = 'Use digits with an optional leading +, for example +60 12-345 6789.';
    if (Object.keys(errors).length) return renderSettings(req, res, { tab: 'profile', form: { ...res.locals.user, ...f }, errors }, 422);
    db.prepare('UPDATE users SET full_name = ?, job_title = ?, company = ?, country = ?, phone = ?, bio = ? WHERE id = ?')
      .run(f.full_name, f.job_title || null, f.company || null, f.country || null, f.phone || null, f.bio || null, res.locals.user.id);
    res.redirect('/settings?tab=profile&saved=profile');
  },

  saveAccount(req, res) {
    const email = str(req, 'email').toLowerCase();
    const current = String(req.body.current_password || '');
    const errors = {};
    const row = db.prepare('SELECT password FROM users WHERE id = ?').get(res.locals.user.id);
    if (!EMAIL_RE.test(email)) errors.email = 'Enter a valid email address, such as captain@vessel.com.';
    else if (email === res.locals.user.email) errors.email = 'This is already your email address.';
    else if (db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id != ?').get(email, res.locals.user.id)) errors.email = 'Another account already uses this email address.';
    if (!current) errors.current_password_email = 'Enter your current password to confirm the change.';
    else if (!bcrypt.compareSync(current, row.password)) errors.current_password_email = 'The current password is not correct.';
    if (Object.keys(errors).length) return renderSettings(req, res, { tab: 'account', form: { ...res.locals.user, email }, errors }, 422);
    db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, res.locals.user.id);
    req.session.email = email;
    res.redirect('/settings?tab=account&saved=account');
  },

  savePassword(req, res) {
    const current = String(req.body.current_password || '');
    const next = String(req.body.new_password || '');
    const confirm = String(req.body.confirm_password || '');
    const errors = {};
    const row = db.prepare('SELECT password FROM users WHERE id = ?').get(res.locals.user.id);
    if (!current) errors.current_password = 'Enter your current password.';
    else if (!bcrypt.compareSync(current, row.password)) errors.current_password = 'The current password is not correct.';
    if (next.length < 8) errors.new_password = 'The new password must be at least 8 characters.';
    else if (next === current) errors.new_password = 'Choose a password different from the current one.';
    if (!errors.new_password && confirm !== next) errors.confirm_password = 'The two new passwords do not match.';
    if (Object.keys(errors).length) return renderSettings(req, res, { tab: 'account', errors }, 422);
    db.prepare('UPDATE users SET password = ? WHERE id = ?').run(bcrypt.hashSync(next, 10), res.locals.user.id);
    res.redirect('/settings?tab=account&saved=password');
  },

  savePreferences(req, res) {
    const u = res.locals.user;
    const toasts = req.body.pref_toasts === 'on' || req.body.pref_toasts === '1' ? 1 : 0;
    const motion = req.body.pref_motion === 'reduced' ? 'reduced' : 'full';
    const landing = str(req, 'pref_landing');
    const allowed = Object.keys(LANDINGS).filter(k => k !== 'reports' || u.role === 'admin');
    if (!allowed.includes(landing)) {
      return renderSettings(req, res, { tab: 'preferences', form: { ...u, pref_toasts: toasts, pref_motion: motion }, errors: { pref_landing: 'Choose a page from the list.' } }, 422);
    }
    db.prepare('UPDATE users SET pref_toasts = ?, pref_motion = ?, pref_landing = ? WHERE id = ?').run(toasts, motion, landing, u.id);
    res.redirect('/settings?tab=preferences&saved=preferences');
  }
};

module.exports = userController;
