const db = require('../models/database');
const labels = require('../services/labels');

// API calls are made by page scripts that expect JSON, so they get a status and a message instead of the
// sign-in page (which a script would try to read as JSON: "Unexpected token '<'")
const isApi = req => req.originalUrl.startsWith('/api/');
const SIGNED_OUT = 'Your session has ended. Sign in again to continue.';

function requireAuth(req, res, next) {
  if (!req.session.userId) {
    return isApi(req) ? res.status(401).json({ error: SIGNED_OUT, signedOut: true }) : res.redirect('/login');
  }
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.session.userId) return isApi(req) ? res.status(401).json({ error: SIGNED_OUT, signedOut: true }) : res.redirect('/login');
    if (!roles.includes(req.session.userRole)) {
      if (isApi(req)) return res.status(403).json({ error: 'You do not have permission to do this.' });
      return res.status(403).render('error', {
        user: res.locals.user,
        title: 'Access Denied — SmartNautica',
        statusCode: 403,
        message: 'You do not have permission to access this page.'
      });
    }
    next();
  };
}

// SQLite CURRENT_TIMESTAMP is UTC without a zone ('2026-11-04 05:32:19'); show it in Malaysia time
const TZ = 'Asia/Kuala_Lumpur';
function toDate(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return new Date(v);
  const s = String(v);
  return new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s) ? s.replace(' ', 'T') + 'Z' : s);
}
const fmt = {
  toDate,
  dateTime: v => { const d = toDate(v); return d && !isNaN(d) ? d.toLocaleString('en-MY', { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' }) : '—'; },
  date: v => { const d = toDate(v); return d && !isNaN(d) ? d.toLocaleDateString('en-MY', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric' }) : '—'; },
  ago(v) {
    const d = toDate(v); if (!d || isNaN(d)) return '—';
    const s = Math.round((Date.now() - d) / 1000);
    if (s < 60) return 'just now';
    const [n, u] = s < 3600 ? [s / 60, 'min'] : s < 86400 ? [s / 3600, 'h'] : s < 2592000 ? [s / 86400, 'day'] : [s / 2592000, 'month'];
    const r = Math.floor(n);
    return `${r} ${u}${u !== 'min' && u !== 'h' && r > 1 ? 's' : ''} ago`;
  }
};

// Inline SVG from the sprite in views/partials/icons.ejs
function icon(name, opts = {}) {
  const size = opts.size || 18;
  const label = opts.label ? ` role="img" aria-label="${opts.label}"` : ' aria-hidden="true"';
  return `<svg class="sn-icon sn-i-${name}${opts.cls ? ' ' + opts.cls : ''}" width="${size}" height="${size}"${label} focusable="false"><use href="#i-${name}"/></svg>`;
}

// Vessel status badge: a distinct SVG icon per status, then its name. The icon is decorative; the text carries the status.
const escHTML = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function vesselBadge(status, opts = {}) {
  const s = String(status || '').replace(/[^a-z_]/g, '');
  const id = opts.id ? ` id="${escHTML(opts.id)}"` : '';
  return `<span class="sn-badge sn-badge-${s} sn-vstatus"${id} data-vstatus="${s}">` +
    icon(labels.VESSEL_ICON[s] || 'info', { size: opts.size || 14, cls: 'sn-vstatus-icon' }) +
    `<span class="sn-vstatus-text">${escHTML(labels.vessel(s))}</span></span>`;
}

// First and last name, skipping ranks and Malay patronymics: "Captain Ali bin Hassan" -> "AH"
function initialsOf(name) {
  const words = String(name || '').replace(/^(capt(ain)?|mr|ms|mrs|dr)\.?\s+/i, '').split(/\s+/)
    .filter(w => w && !/^(bin|binti|bt|b\.|a\/l|a\/p|@)$/i.test(w) && /^[A-Za-z]/.test(w));
  if (!words.length) return '';
  return (words[0][0] + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
}

const userStmt = db.prepare(`SELECT id, username, email, role, full_name, company, job_title, phone, country, bio,
  vessel_id, pref_toasts, pref_motion, pref_landing, last_login_at, created_at FROM users WHERE id = ?`);

// First name for friendly greetings: skips a leading title ("Captain Ali bin Hassan" -> "Ali"),
// tidies all-caps names ("MOHAMMAD HAMIZAN ..." -> "Mohammad"), and treats a role used as a name as that role
const TITLES = new Set(['captain', 'capt', 'capt.', 'cpt', 'cpt.', 'mr', 'mr.', 'mrs', 'mrs.', 'ms', 'ms.', 'dr', 'dr.',
  'prof', 'prof.', 'haji', 'hj', 'hj.', 'hajah', 'hjh', 'encik', 'en', 'en.', 'puan', 'pn', 'pn.', 'cik', 'tuan']);
function firstNameOf(fullName, username) {
  const name = String(fullName || '').trim();
  if (!name) return username;
  if (/\badmin(istrator)?\b/i.test(name)) return 'Administrator';
  const words = name.split(/\s+/);
  const first = words.find(w => !TITLES.has(w.toLowerCase())) || words[0];
  const rest = first === first.toUpperCase() ? first.slice(1).toLowerCase() : first.slice(1);
  return first.charAt(0).toUpperCase() + rest;
}

function attachUser(req, res, next) {
  res.locals.fmt = fmt;
  res.locals.icon = icon;
  res.locals.vesselBadge = vesselBadge;
  res.locals.label = labels;
  res.locals.path = req.path;
  let row = null;
  if (req.session.userId) {
    row = userStmt.get(req.session.userId);
    // The account was removed while signed in
    if (!row) { req.session.userId = null; }
  }
  res.locals.user = row ? {
    ...row,
    displayName: row.full_name || row.username,
    firstName: firstNameOf(row.full_name, row.username),
    initials: initialsOf(row.full_name) || row.username[0].toUpperCase()
  } : null;
  next();
}

module.exports = { requireAuth, requireRole, attachUser, fmt, icon };
