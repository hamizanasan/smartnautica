const db = require('../models/database');
const bcrypt = require('bcryptjs');

// Self-service roles; admin accounts are created by an existing admin, never by public sign-up
const PUBLIC_ROLES = ['captain', 'crew'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_RE = /^[A-Za-z0-9_.]{3,30}$/;

// Sign-in throttle: 5 wrong passwords for one email from one address locks it for 15 minutes
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const _fails = new Map();   // key -> { count, first, lockedUntil }

const failKey = (req, email) => `${String(email || '').trim().toLowerCase()}|${req.ip}`;
function lockedFor(key) {
  const f = _fails.get(key);
  if (!f) return 0;
  if (f.lockedUntil && f.lockedUntil > Date.now()) return f.lockedUntil - Date.now();
  if (Date.now() - f.first > LOCK_MS) _fails.delete(key);
  return 0;
}
function recordFail(key) {
  const now = Date.now();
  const f = _fails.get(key);
  const entry = !f || now - f.first > LOCK_MS ? { count: 0, first: now, lockedUntil: 0 } : f;
  entry.count++;
  if (entry.count >= MAX_FAILS) entry.lockedUntil = now + LOCK_MS;
  _fails.set(key, entry);
  return MAX_FAILS - entry.count;
}

// Page shown after sign-in, chosen in Settings
const LANDINGS = { dashboard: '/dashboard', map: '/map', vessels: '/vessels', operations: '/operations', reports: '/reports' };
const landingPath = u => (u.pref_landing === 'reports' && u.role !== 'admin') ? '/dashboard' : (LANDINGS[u.pref_landing] || '/dashboard');

const renderLogin = (res, error, status = 200, email = '') =>
  res.status(status).render('auth/login', { title: 'Login — SmartNautica', error, email, layout: false });

// errorField names the input at fault so the page can mark and focus it
const renderRegister = (res, error, formData, errorField = null, status = 422) =>
  res.status(status).render('auth/register', { title: 'Register — SmartNautica', error, errorField, layout: false, formData });

const authController = {
  showLogin(req, res) {
    if (req.session.userId) return res.redirect('/dashboard');
    renderLogin(res, null);
  },

  async login(req, res) {
    const email = String(req.body.email || '').trim();
    const password = String(req.body.password || '');
    const key = failKey(req, email);
    const wait = lockedFor(key);
    if (wait) {
      return renderLogin(res, `Too many wrong passwords. Sign-in for this account is locked for ${Math.ceil(wait / 60000)} more min.`, 429, email);
    }
    const user = db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email);
    if (!user || !bcrypt.compareSync(password, user.password)) {
      const left = recordFail(key);
      const msg = left > 0
        ? `Invalid email or password.${left <= 2 ? ` ${left} attempt${left > 1 ? 's' : ''} left before sign-in is locked for 15 min.` : ''}`
        : 'Too many wrong passwords. Sign-in for this account is locked for 15 min.';
      return renderLogin(res, msg, left > 0 ? 200 : 429, email);
    }
    _fails.delete(key);
    req.session.userId = user.id;
    req.session.username = user.username;
    req.session.userRole = user.role;
    req.session.email = user.email;
    db.prepare('UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
    res.redirect(landingPath(user));
  },

  showRegister(req, res) {
    if (req.session.userId) return res.redirect('/dashboard');
    res.render('auth/register', { title: 'Register — SmartNautica', error: null, errorField: null, layout: false, formData: {} });
  },

  async register(req, res) {
    const form = {};
    ['username', 'email', 'role', 'full_name', 'company'].forEach(k => { form[k] = String(req.body[k] || '').trim(); });
    const password = String(req.body.password || '');
    const { username, email, role, full_name, company } = form;

    if (!PUBLIC_ROLES.includes(role)) return renderRegister(res, 'Choose Captain or Crew. Admin accounts are set up by an existing administrator.', form, 'role');
    if (full_name.length > 80) return renderRegister(res, 'Full name can be at most 80 characters.', form, 'full_name');
    if (!USERNAME_RE.test(username)) return renderRegister(res, 'Username must be 3 to 30 letters, digits, dots or underscores.', form, 'username');
    if (!EMAIL_RE.test(email)) return renderRegister(res, 'Enter a valid email address, such as captain@vessel.com.', form, 'email');
    if (company.length > 100) return renderRegister(res, 'Company can be at most 100 characters.', form, 'company');
    if (password.length < 8) return renderRegister(res, 'Password must be at least 8 characters.', form, 'password');

    const taken = db.prepare('SELECT email, username FROM users WHERE email = ? COLLATE NOCASE OR username = ? COLLATE NOCASE').get(email, username);
    if (taken) {
      const emailTaken = taken.email.toLowerCase() === email.toLowerCase();
      return renderRegister(res, emailTaken ? 'That email is already registered. Sign in instead, or use another email.'
        : 'That username is taken. Try another one.', form, emailTaken ? 'email' : 'username');
    }

    const hash = bcrypt.hashSync(password, 10);
    const result = db.prepare(
      'INSERT INTO users (username, email, password, role, full_name, company) VALUES (?,?,?,?,?,?)'
    ).run(username, email.toLowerCase(), hash, role, full_name || null, company || null);

    req.session.userId = result.lastInsertRowid;
    req.session.username = username;
    req.session.userRole = role;
    req.session.email = email.toLowerCase();
    res.redirect('/dashboard');
  },

  logout(req, res) {
    // Cookie sessions end by clearing the cookie; in-memory ones are destroyed on the server
    if (typeof req.session.destroy !== 'function') { req.session = null; return res.redirect('/login'); }
    req.session.destroy(() => res.redirect('/login'));
  }
};

module.exports = authController;
module.exports.EMAIL_RE = EMAIL_RE;
module.exports.LANDINGS = LANDINGS;
