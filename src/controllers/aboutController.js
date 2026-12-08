'use strict';
const fs = require('fs');
const path = require('path');
const db = require('../models/database');
const corridorMap = require('../services/corridorMap');
const dotArt = require('../services/dotArt');
const { EMAIL_RE } = require('./authController');

// Feature cards on the About page. Each has an image slot: put a screenshot at
// public/images/about/<slug>.(webp|png|jpg|jpeg), 2:1 such as 1600 × 800, and it replaces the placeholder.
// alt describes the photo in that slot; change it if the image is replaced.
// art: the dot-matrix piece drawn in the card (src/services/dotArt.js)
const FEATURES = [
  { slug: 'vessel-monitoring', icon: 'ship',  art: 'tanker',  name: 'Vessel monitoring',
    text: 'Live position, speed and heading for every vessel on one chart.',
    alt: 'Tankers, bulk carriers and supply vessels at anchor off the coast' },
  { slug: 'sts-pre-planning',  icon: 'sts',   art: 'sts',     name: 'STS pre-planning',
    text: 'Plan the rendezvous, both routes and each phase checklist before the transfer begins.',
    alt: 'Two tankers moored side by side for a ship-to-ship transfer, fenders between them' },
  { slug: 'weather-forecast',  icon: 'storm', art: 'typhoon', name: 'Weather forecast',
    text: 'Wind and wave forecasts along the route, with alerts when typhoon conditions threaten a vessel or STS operation.',
    alt: 'A rain squall moving in over the coast under dark storm clouds' },
  { slug: 'co2-emission',      icon: 'leaf',  art: 'leaf',    name: 'CO₂ emission calculation',
    text: 'Work out each voyage\'s CO₂ output and keep the record for emission reports.',
    alt: 'A small boat crossing a clear blue bay, seen from above' },
];
// Feature rows link to the page that does the job (signed-in visitors only)
const FEATURE_LINKS = { 'vessel-monitoring': '/vessels', 'sts-pre-planning': '/operations', 'weather-forecast': '/map', 'co2-emission': '/emissions' };

const IMAGE_DIR = path.join(__dirname, '..', '..', 'public', 'images', 'about');
const IMAGE_EXTS = ['webp', 'png', 'jpg', 'jpeg'];
// The URL of public/images/about/<slug>.<ext> if one exists. Checked per request, so a newly added
// image shows without a restart; a handful of stat calls per page view is cheap.
function slotImage(slug) {
  const ext = IMAGE_EXTS.find(e => fs.existsSync(path.join(IMAGE_DIR, `${slug}.${e}`)));
  return ext ? `/images/about/${slug}.${ext}` : null;
}
const featuresWithImages = () => FEATURES.map(f => ({ ...f, image: slotImage(f.slug), href: FEATURE_LINKS[f.slug] }));
// Hero photos hero-1 … hero-4 in the same folder, each shown once (see views/about/index.ejs):
// 4 (landscape) fills the wide mosaic tile, 1 and 2 (portrait) the two narrow ones, 3 sits behind the enquiry block.
const heroImages = () => [1, 2, 3, 4].map(n => slotImage(`hero-${n}`));

// Fleet-wide totals for "In numbers": aggregates only, no vessel or user is named
const statStmts = {
  vessels: db.prepare('SELECT COUNT(*) AS n FROM vessels'),
  transfers: db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(cargo_volume_mt), 0) AS cargo FROM sts_operations WHERE status = 'completed'"),
  co2: db.prepare('SELECT COALESCE(SUM(adjusted_co2_kg), 0) AS kg, COALESCE(SUM(co2_saved_kg), 0) AS saved FROM emission_metrics'),
};
function aboutStats() {
  const t = statStmts.transfers.get(), c = statStmts.co2.get();
  return { vessels: statStmts.vessels.get().n, transfers: t.n, cargoMt: t.cargo, co2t: c.kg / 1000, savedT: c.saved / 1000 };
}
const zonesStmt = db.prepare('SELECT name, region, zone_type, depth_m, coordinates_lat AS lat, coordinates_lng AS lng FROM sts_locations ORDER BY coordinates_lng');

const MESSAGE_MIN = 10;
const MESSAGE_MAX = 1000;
const EMAIL_MAX = 254;
const INBOX_LIMIT = 200;

const insertEnquiry = db.prepare('INSERT INTO enquiries (email, message, user_id) VALUES (?, ?, ?)');
const adminIds = db.prepare("SELECT id FROM users WHERE role = 'admin'");
const notifyStmt = db.prepare('INSERT INTO notifications (user_id, type, title, message) VALUES (?,?,?,?)');
const listEnquiries = db.prepare(`
  SELECT e.id, e.email, e.message, e.created_at, e.read_at, u.username, u.full_name, u.role
  FROM enquiries e LEFT JOIN users u ON u.id = e.user_id
  ORDER BY e.id DESC LIMIT ${INBOX_LIMIT}`);
const countEnquiries = db.prepare('SELECT COUNT(*) AS n, SUM(read_at IS NULL) AS unread FROM enquiries');
const markAllRead = db.prepare('UPDATE enquiries SET read_at = CURRENT_TIMESTAMP WHERE read_at IS NULL');

// Save the enquiry and tell every admin through the bell, in one transaction
const saveEnquiry = db.transaction((email, message, userId) => {
  insertEnquiry.run(email, message, userId);
  const preview = message.length > 120 ? message.slice(0, 117) + '…' : message;
  adminIds.all().forEach(a => notifyStmt.run(a.id, 'enquiry', `New enquiry from ${email}`, preview));
});

function render(res, { form = {}, errors = {}, sent = false } = {}, status = 200) {
  const user = res.locals.user;
  res.status(status).render('about/index', {
    title: 'About Us — SmartNautica',
    activePage: 'about',
    extraHead: '<link rel="stylesheet" href="/css/about.css">',
    features: featuresWithImages(),
    hero: heroImages(),
    stats: aboutStats(),
    // Zones west to east, numbered in that order on the corridor map and in the list under it,
    // each with its nearest ports by sea for the sailing-time panel
    zones: corridorMap.layout(zonesStmt.all()).map(z => ({ ...z, sail: corridorMap.sailing(z) })),
    map: corridorMap,
    dots: dotArt.piece,
    // A signed-in user's email is filled in for them; they can still change it
    form: { email: form.email != null ? form.email : (user ? user.email : ''), message: form.message || '' },
    errors,
    sent,
    limits: { messageMin: MESSAGE_MIN, messageMax: MESSAGE_MAX, emailMax: EMAIL_MAX },
  });
}

module.exports = {
  show(req, res) {
    render(res, { sent: req.query.sent === '1' });
  },

  submitEnquiry(req, res) {
    const body = req.body || {};
    // Honeypot: people never see this field, simple bots fill it in. Pretend it worked.
    if (body.website) return res.redirect(303, '/about?sent=1#enquiry');

    const email = String(body.email || '').trim();
    const message = String(body.message || '').trim();
    const errors = {};

    if (!email) errors.email = 'Enter your email address so we can reply.';
    else if (email.length > EMAIL_MAX || !EMAIL_RE.test(email)) errors.email = 'Enter a valid email address, such as name@company.com.';

    if (!message) errors.message = 'Write your question or feedback.';
    else if (message.length < MESSAGE_MIN) errors.message = `Add a little more detail (at least ${MESSAGE_MIN} characters).`;
    else if (message.length > MESSAGE_MAX) errors.message = `Keep it under ${MESSAGE_MAX} characters.`;

    if (Object.keys(errors).length) return render(res, { form: { email, message }, errors }, 422);

    saveEnquiry(email, message, res.locals.user ? res.locals.user.id : null);
    // Post/Redirect/Get, so a refresh does not send the enquiry twice
    res.redirect(303, '/about?sent=1#enquiry');
  },

  // Admin inbox: newest first; enquiries unread until now are flagged "New" on this visit, then marked read
  inbox(req, res) {
    const enquiries = listEnquiries.all();
    const counts = countEnquiries.get();
    markAllRead.run();
    res.render('enquiries/index', {
      title: 'Enquiries — SmartNautica',
      activePage: 'enquiries',
      extraHead: '<link rel="stylesheet" href="/css/about.css">',
      enquiries,
      total: counts.n,
      unread: counts.unread || 0,
      limit: INBOX_LIMIT,
    });
  },
};
