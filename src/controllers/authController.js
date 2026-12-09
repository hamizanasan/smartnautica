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

const renderLogin = (res, error, status = 200, email = '', notice = null) =>
  res.status(status).render('auth/login', { title: 'Login — SmartNautica', error, email, notice, layout: false });

// Forgot password: step 1 asks for the account email, step 2 asks for the username on that account (a second
// thing only the owner should know) and the new password. Step 2 is open for 15 min after step 1, and wrong
// usernames count towards the same 5-tries-then-15-min lock as sign-in.
const RESET_WINDOW_MS = 15 * 60 * 1000;
const resetKey = (req, email) => `reset:${failKey(req, email)}`;
const renderForgot = (res, view, status = 200) =>
  res.status(status).render('auth/forgot', Object.assign({ title: 'Reset password — SmartNautica', layout: false, error: null, errorField: null, email: '' }, view));
function pendingReset(req) {
  const r = req.session.reset;
  if (!r || !r.email || Date.now() - r.at > RESET_WINDOW_MS) return null;
  return r;
}

// errorField names the input at fault so the page can mark and focus it
const renderRegister = (res, error, formData, errorField = null, status = 422) =>
  res.status(status).render('auth/register', { title: 'Register — SmartNautica', error, errorField, layout: false, formData });

const authController = {
  showLogin(req, res) {
    if (req.session.userId) return res.redirect('/dashboard');
    const reset = req.query.reset === '1';
    renderLogin(res, null, 200, reset ? String(req.query.email || '').slice(0, 254) : '',
      reset ? 'Your password has been changed. Sign in with your new password.' : null);
  },

  // ── Forgot password ──
  showForgot(req, res) {
    if (req.session.userId) return res.redirect('/dashboard');
    req.session.reset = null;
    renderForgot(res, { step: 'email' });
  },

  // Step 1: the email must belong to an account
  forgot(req, res) {
    const email = String(req.body.email || '').trim();
    if (!EMAIL_RE.test(email)) return renderForgot(res, { step: 'email', email, error: 'Enter the email address you registered with, such as captain@vessel.com.', errorField: 'email' }, 422);
    const wait = lockedFor(resetKey(req, email));
    if (wait) return renderForgot(res, { step: 'email', email, error: `Too many tries. Password reset for this account is locked for ${Math.ceil(wait / 60000)} more min.` }, 429);
    const user = db.prepare('SELECT email FROM users WHERE email = ? COLLATE NOCASE').get(email);
    if (!user) return renderForgot(res, { step: 'email', email, error: 'We could not find an account with that email. Check the spelling, or create a new account.', errorField: 'email' }, 404);
    req.session.reset = { email: user.email, at: Date.now() };
    res.redirect('/reset-password');
  },

  showReset(req, res) {
    if (req.session.userId) return res.redirect('/dashboard');
    const r = pendingReset(req);
    if (!r) return res.redirect('/forgot-password');
    renderForgot(res, { step: 'reset', email: r.email });
  },

  // Step 2: confirm the username, then save the new password
  reset(req, res) {
    const r = pendingReset(req);
    if (!r) return renderForgot(res, { step: 'email', error: 'Your reset session has expired. Enter your email again to start over.' }, 410);
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const confirm = String(req.body.confirm_password || '');
    const view = { step: 'reset', email: r.email, username };
    const key = resetKey(req, r.email);

    const wait = lockedFor(key);
    if (wait) return renderForgot(res, Object.assign(view, { error: `Too many tries. Password reset for this account is locked for ${Math.ceil(wait / 60000)} more min.` }), 429);
    if (!username) return renderForgot(res, Object.assign(view, { error: 'Enter the username on your account.', errorField: 'username' }), 422);
    if (password.length < 8) return renderForgot(res, Object.assign(view, { error: 'New password must be at least 8 characters.', errorField: 'password' }), 422);
    if (password !== confirm) return renderForgot(res, Object.assign(view, { error: 'The two passwords do not match.', errorField: 'confirm_password' }), 422);

    const user = db.prepare('SELECT id, username, password FROM users WHERE email = ? COLLATE NOCASE').get(r.email);
    if (!user || user.username.toLowerCase() !== username.toLowerCase()) {
      const left = recordFail(key);
      const msg = left > 0
        ? `That username does not match this account.${left <= 2 ? ` ${left} tr${left > 1 ? 'ies' : 'y'} left before reset is locked for 15 min.` : ''}`
        : 'Too many tries. Password reset for this account is locked for 15 min.';
      return renderForgot(res, Object.assign(view, { error: msg, errorField: 'username' }), left > 0 ? 422 : 429);
    }
    if (bcrypt.compareSync(password, user.password)) {
      return renderForgot(res, Object.assign(view, { error: 'That is already your password. Choose a new one, or go back and sign in.', errorField: 'password' }), 422);
    }

    db.prepare('UPDATE users SET password = ? WHERE id = ?').run(bcrypt.hashSync(password, 10), user.id);
    _fails.delete(key);
    _fails.delete(failKey(req, r.email));   // a fresh password also lifts any sign-in lock from this address
    req.session.reset = null;
    res.redirect('/login?reset=1&email=' + encodeURIComponent(r.email));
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
    if (full_name.length < 2) return renderRegister(res, 'Enter your full name.', form, 'full_name');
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
    ).run(username, email.toLowerCase(), hash, role, full_name, company || null);

    req.session.userId = result.lastInsertRowid;
    req.session.username = username;
    req.session.userRole = role;
    req.session.email = email.toLowerCase();
    res.redirect('/dashboard');
  },

  logout(req, res) {
    // The session is the signed cookie: clearing it signs out
    req.session = null;
    res.redirect('/login');
  }
};

module.exports = authController;
module.exports.EMAIL_RE = EMAIL_RE;
module.exports.LANDINGS = LANDINGS;
