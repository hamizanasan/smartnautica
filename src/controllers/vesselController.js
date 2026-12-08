const db = require('../models/database');
const landMask = require('../services/landMask');
const access = require('../services/access');
const vesselEdit = require('../services/vesselEdit');
const crewRoster = require('../services/crewRoster');
const { validateVessel, normalizeImo } = require('../../public/js/vessel-validate');

// Statuses a captain may set by hand; 'sts_operation' is set by the system while an operation is open
const MANUAL_STATUSES = ['idle', 'underway', 'anchored', 'active', 'maintenance'];
const MAX_REPORTED_KN = 40;
const SEARCH_STATUSES = ['idle', 'underway', 'anchored', 'active', 'sts_operation', 'maintenance'];

function validatePosition(f) {
  const errors = {};
  const { bbox } = landMask;
  if (!MANUAL_STATUSES.includes(f.status)) errors.status = 'Choose a status from the list.';
  const hasLat = f.current_lat !== '', hasLng = f.current_lng !== '';
  if (!hasLat || !hasLng) {
    errors[!hasLat ? 'current_lat' : 'current_lng'] = 'Enter both latitude and longitude.';
  } else {
    const lat = Number(f.current_lat), lng = Number(f.current_lng);
    if (!Number.isFinite(lat) || lat < bbox.latMin || lat >= bbox.latMax) errors.current_lat = `Latitude must be between ${bbox.latMin}° and ${bbox.latMax}° N (Malaysian waters).`;
    if (!Number.isFinite(lng) || lng < bbox.lngMin || lng >= bbox.lngMax) errors.current_lng = `Longitude must be between ${bbox.lngMin}° and ${bbox.lngMax}° E (Malaysian waters).`;
    if (!errors.current_lat && !errors.current_lng && !landMask.isSea(lat, lng)) {
      errors.current_lat = `${lat.toFixed(4)}°, ${lng.toFixed(4)}° is on land. Enter the ship's position at sea.`;
    }
  }
  const kn = f.current_speed_knots === '' ? 0 : Number(f.current_speed_knots);
  if (!Number.isFinite(kn) || kn < 0 || kn > MAX_REPORTED_KN) errors.current_speed_knots = `Speed must be 0 to ${MAX_REPORTED_KN} kn.`;
  else if (kn > 0 && ['idle', 'anchored', 'maintenance'].includes(f.status)) errors.current_speed_knots = `A ship that is ${f.status} has speed 0 kn.`;
  const hdg = f.current_heading === '' ? 0 : Number(f.current_heading);
  if (!Number.isInteger(hdg) || hdg < 0 || hdg > 359) errors.current_heading = 'Heading must be a whole number from 0 to 359°.';
  return errors;
}

function renderShow(req, res, vessel, extra = {}, status = 200) {
  const ops = db.prepare(`
    SELECT s.*, v.name as partner_name FROM sts_operations s
    LEFT JOIN vessels v ON v.id = s.partner_vessel_id
    WHERE s.initiator_vessel_id = ? OR s.partner_vessel_id = ?
    ORDER BY s.created_at DESC LIMIT 10
  `).all(vessel.id, vessel.id);
  const emissions = db.prepare('SELECT * FROM emission_metrics WHERE vessel_id = ? ORDER BY calculated_at DESC LIMIT 5').all(vessel.id);
  const crew = db.prepare("SELECT id, username, full_name FROM users WHERE role = 'crew' AND vessel_id = ? ORDER BY username").all(vessel.id);
  res.status(status).render('vessels/show', {
    title: `${vessel.name} — SmartNautica`,
    vessel, ops, emissions, crew, roster: crewRoster.forVessel(vessel),
    posErrors: {}, posForm: null, crewError: null, crewNotice: null,
    ...extra,
    user: res.locals.user
  });
}

const ownVessel = (req) => db.prepare('SELECT v.*, u.username as owner_name FROM vessels v JOIN users u ON v.owner_id = u.id WHERE v.id = ? AND v.owner_id = ?')
  .get(req.params.id, req.session.userId);

const FORM_FIELDS = ['name', 'imo_number', 'mmsi', 'call_sign', 'vessel_type', 'flag_state', 'owner_company',
  'year_built', 'gross_tonnage', 'deadweight_tonnage', 'engine_power_kw', 'max_speed_knots', 'fuel_type',
  'current_lat', 'current_lng', 'current_heading'];

function denyEdit(res) {
  return res.status(403).render('error', { title: 'Access Denied — SmartNautica', user: res.locals.user, statusCode: 403,
    message: 'You can edit only the vessels you command.' });
}
function renderEdit(res, vessel, form, extra = {}, status = 200) {
  res.status(status).render('vessels/edit', {
    title: `Edit ${vessel.name} — SmartNautica`,
    // stored: the values as saved, so the browser's live checks skip unchanged fields the way the server does
    vessel, form, stored: vesselEdit.formFromVessel(vessel), errors: {}, error: null, notice: null, ...extra,
    user: res.locals.user
  });
}
function renderReview(res, vessel, changes, token, confirmError = null, status = 200) {
  res.status(status).render('vessels/edit-review', {
    title: `Review changes to ${vessel.name} — SmartNautica`,
    vessel, token, confirmError,
    changes: changes.map(c => ({ ...c, from_text: vesselEdit.display(c.field, c.from), to_text: vesselEdit.display(c.field, c.to) })),
    user: res.locals.user
  });
}

function renderCreate(res, formData, errors, status = 200) {
  const count = Object.keys(errors).length;
  res.status(status).render('vessels/create', {
    title: 'Register Vessel — SmartNautica',
    formData, errors, bbox: landMask.bbox,
    error: count ? `${count} field${count > 1 ? 's need' : ' needs'} fixing before the vessel can be registered.` : null,
    user: res.locals.user
  });
}

const vesselController = {
  // Admins see the whole fleet, captains their own vessels, crew the vessel they serve on
  // Search by name, IMO (with or without the "IMO" prefix), MMSI, call sign, type, flag, company or owner; filter by status
  index(req, res) {
    const scope = access.vesselFilter('v.id', req.session.userId, req.session.userRole);
    const query = String(req.query.q || '').trim().slice(0, 80);
    const filterStatus = SEARCH_STATUSES.includes(req.query.status) ? req.query.status : '';
    const where = [scope.sql], params = [...scope.params];
    if (query) {
      const like = `%${query.replace(/[\\%_]/g, c => '\\' + c)}%`;
      const digits = query.replace(/^imo\s*/i, '').replace(/\s+/g, '');
      where.push(`(v.name LIKE ? ESCAPE '\\' OR v.mmsi LIKE ? ESCAPE '\\' OR v.call_sign LIKE ? ESCAPE '\\'
        OR v.vessel_type LIKE ? ESCAPE '\\' OR v.flag_state LIKE ? ESCAPE '\\' OR v.owner_company LIKE ? ESCAPE '\\'
        OR u.username LIKE ? ESCAPE '\\' OR u.full_name LIKE ? ESCAPE '\\'
        OR REPLACE(UPPER(v.imo_number), 'IMO', '') LIKE ?)`);
      params.push(like, like, like, like, like, like, like, like, `%${digits.toUpperCase()}%`);
    }
    if (filterStatus) { where.push('v.status = ?'); params.push(filterStatus); }
    const vessels = db.prepare(`
      SELECT v.*, u.username as owner_name, u.full_name as owner_full_name, u.company
      FROM vessels v JOIN users u ON v.owner_id = u.id
      WHERE ${where.join(' AND ')}
      ORDER BY v.created_at DESC
    `).all(...params);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM vessels v WHERE ${scope.sql}`).get(...scope.params).n;
    res.render('vessels/index', {
      // The tab names the page as its heading does (views/vessels/index.ejs)
      title: `${req.session.userRole === 'admin' ? 'Fleet Registry' : 'Search Engine'} — SmartNautica`,
      vessels, query, filterStatus, total, statuses: SEARCH_STATUSES,
      user: res.locals.user
    });
  },

  showCreate(req, res) {
    renderCreate(res, {}, {});
  },

  create(req, res) {
    const form = {};
    FORM_FIELDS.forEach(f => { form[f] = req.body[f] == null ? '' : String(req.body[f]).trim(); });
    const errors = validateVessel(form, { bbox: landMask.bbox });

    const imo = normalizeImo(form.imo_number);
    if (!errors.imo_number && db.prepare('SELECT id FROM vessels WHERE UPPER(REPLACE(imo_number, \' \', \'\')) = ?').get(imo)) {
      errors.imo_number = `${imo.replace('IMO', 'IMO ')} is already registered to another vessel.`;
    }
    if (form.mmsi && !errors.mmsi && db.prepare('SELECT id FROM vessels WHERE mmsi = ?').get(form.mmsi)) {
      errors.mmsi = `MMSI ${form.mmsi} is already registered to another vessel.`;
    }
    if (form.current_lat && form.current_lng && !errors.current_lat && !errors.current_lng
        && !landMask.isSea(+form.current_lat, +form.current_lng)) {
      errors.current_lat = `${(+form.current_lat).toFixed(4)}°, ${(+form.current_lng).toFixed(4)}° is on land. Enter a position at sea.`;
    }
    if (Object.keys(errors).length) return renderCreate(res, form, errors, 422);

    const num = s => (s === '' ? null : Number(s));
    db.prepare(`
      INSERT INTO vessels (owner_id, imo_number, name, mmsi, call_sign, vessel_type, flag_state, owner_company,
        year_built, gross_tonnage, deadweight_tonnage, engine_power_kw, max_speed_knots, fuel_type,
        current_lat, current_lng, current_heading)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(req.session.userId, imo, form.name, form.mmsi || null, form.call_sign.toUpperCase() || null,
      form.vessel_type, form.flag_state || null, form.owner_company || null,
      num(form.year_built), num(form.gross_tonnage), num(form.deadweight_tonnage),
      Number(form.engine_power_kw), Number(form.max_speed_knots), form.fuel_type || 'HFO',
      num(form.current_lat), num(form.current_lng), num(form.current_heading) || 0);
    res.redirect('/vessels');
  },

  show(req, res) {
    const vessel = db.prepare(`
      SELECT v.*, u.username as owner_name FROM vessels v
      JOIN users u ON v.owner_id = u.id WHERE v.id = ?
    `).get(req.params.id);
    if (!vessel) return res.redirect('/vessels');
    // Admins see every vessel; captains and crew their own and the partners of their STS operations
    if (!access.canViewVessel(vessel.id, req.session.userId, req.session.userRole)) {
      return res.status(403).render('error', { title: 'Access Denied — SmartNautica', user: res.locals.user, statusCode: 403,
        message: 'You can view your own vessels and the vessels they work with in STS operations.' });
    }
    const notice ={ added: 'Crew member assigned to this vessel.', removed: 'Crew member removed from this vessel.', position: 'Position and status updated.' }[req.query.done];
    const pageNotice = req.query.done === 'details' ? 'Vessel details saved. The fleet administrators have been notified.' : null;
    renderShow(req, res, vessel, { crewNotice: notice || null, pageNotice });
  },

  assignCrew(req, res) {
    const vessel = ownVessel(req);
    if (!vessel) return res.status(403).render('error', { title: 'Access Denied', user: res.locals.user, message: 'Only the vessel\'s own captain can assign crew.' });
    const who = String(req.body.crew || '').trim();
    const crew = who ? db.prepare('SELECT id, role, vessel_id FROM users WHERE username = ? OR email = ?').get(who, who.toLowerCase()) : null;
    let error = null;
    if (!who) error = 'Enter the crew member\'s username or email.';
    else if (!crew) error = `No account found for "${who}".`;
    else if (crew.role !== 'crew') error = `"${who}" is a ${crew.role} account. Only crew accounts can be assigned to a vessel.`;
    else if (crew.vessel_id === vessel.id) error = `"${who}" is already on this vessel.`;
    if (error) return renderShow(req, res, vessel, { crewError: error, crewValue: who }, 422);
    db.transaction(() => {
      crewRoster.clearFor(crew.id);   // a roster from a previous ship does not follow them
      db.prepare('UPDATE users SET vessel_id = ? WHERE id = ?').run(vessel.id, crew.id);
    })();
    res.redirect(`/vessels/${vessel.id}?done=added`);
  },

  removeCrew(req, res) {
    const vessel = ownVessel(req);
    if (!vessel) return res.status(403).render('error', { title: 'Access Denied', user: res.locals.user, message: 'Only the vessel\'s own captain can remove crew.' });
    db.transaction(() => {
      const r = db.prepare("UPDATE users SET vessel_id = NULL WHERE id = ? AND vessel_id = ? AND role = 'crew'").run(req.params.userId, vessel.id);
      if (r.changes) crewRoster.clearFor(req.params.userId);
    })();
    res.redirect(`/vessels/${vessel.id}?done=removed`);
  },

  // ── Captain edits the vessel's details: form → review → confirm (src/services/vesselEdit.js) ──
  // Each step checks on the server that the vessel is the captain's own; routes allow captains only.

  showEdit(req, res) {
    const vessel = ownVessel(req);
    if (!vessel) return denyEdit(res);
    // "Change something" from the review page returns to the edit with the reviewed values still in place
    const pending = req.query.resume ? vesselEdit.peek(req.session, vessel.id) : null;
    const after = { ...vessel };
    if (pending) pending.changes.forEach(c => { after[c.field] = c.to; });
    renderEdit(res, vessel, vesselEdit.formFromVessel(after));
  },

  reviewEdit(req, res) {
    const vessel = ownVessel(req);
    if (!vessel) return denyEdit(res);
    const { form, errors, changes } = vesselEdit.review(vessel, req.body);
    const count = Object.keys(errors).length;
    if (count) {
      return renderEdit(res, vessel, form, { errors,
        error: `${count} field${count > 1 ? 's need' : ' needs'} fixing. Nothing has been saved.` }, 422);
    }
    if (!changes.length) return renderEdit(res, vessel, form, { notice: 'Nothing has changed, so there is nothing to save.' });
    const token = vesselEdit.stage(req.session, { vesselId: vessel.id, userId: req.session.userId, changes });
    renderReview(res, vessel, changes, token);
  },

  confirmEdit(req, res) {
    const vessel = ownVessel(req);
    if (!vessel) return denyEdit(res);
    // Explicit confirmation: without the tick, show the same review again, nothing saved
    if (req.body.confirm !== 'yes') {
      const pending = vesselEdit.peek(req.session, vessel.id);
      if (!pending) return renderEdit(res, vessel, vesselEdit.formFromVessel(vessel), { error: 'Your review has expired. Make the changes again.' }, 409);
      return renderReview(res, vessel, pending.changes, pending.token, 'Tick the box to confirm the changes before saving. Nothing has been saved.', 422);
    }
    try {
      const pending = vesselEdit.take(req.session, { vesselId: vessel.id, userId: req.session.userId, token: req.body.token });
      vesselEdit.commit({ vesselId: vessel.id, userId: req.session.userId, changes: pending.changes,
        ip: req.ip, userAgent: req.get('user-agent') });
      res.redirect(`/vessels/${vessel.id}?done=details`);
    } catch (err) {
      if (!(err instanceof vesselEdit.EditError)) {
        console.error('[vessel.update] failed', err);
        return res.status(500).render('error', { title: 'Not Saved — SmartNautica', user: res.locals.user, statusCode: 500,
          message: 'The changes could not be saved because of a server error. Nothing was changed; please try again.' });
      }
      if (err.status === 403) return denyEdit(res);
      if (err.status === 503) {
        return res.status(503).render('error', { title: 'Not Saved — SmartNautica', user: res.locals.user, statusCode: 503, message: err.message });
      }
      // Stale or invalid by now: start again from the vessel as it is stored
      const fresh = ownVessel(req);
      return renderEdit(res, fresh, vesselEdit.formFromVessel(fresh), { error: `${err.message} Nothing has been saved.`, errors: err.errors || {} }, err.status);
    }
  },

  // Dedicated position/status quick-update — does NOT touch vessel config fields
  updatePosition(req, res) {
    const vessel = ownVessel(req);
    if (!vessel) return res.status(403).render('error', { title: 'Access Denied', user: res.locals.user, message: 'Only the vessel\'s own captain can report its position.' });
    const f = {};
    ['status', 'current_lat', 'current_lng', 'current_speed_knots', 'current_heading']
      .forEach(k => { f[k] = req.body[k] == null ? '' : String(req.body[k]).trim(); });

    // While an operation is open the voyage simulation owns the position
    const open = access.openOperationOf(vessel.id);
    const errors = open && vessel.status === 'sts_operation'
      ? { status: `${vessel.name} is in STS operation #${open.id}. Its position is reported by the operation until it ends.` }
      : validatePosition(f);
    if (Object.keys(errors).length) return renderShow(req, res, vessel, { posErrors: errors, posForm: f }, 422);

    db.prepare(`UPDATE vessels SET status = ?, current_lat = ?, current_lng = ?, current_speed_knots = ?, current_heading = ?
      WHERE id = ? AND owner_id = ?`).run(f.status, Number(f.current_lat), Number(f.current_lng),
      f.current_speed_knots === '' ? 0 : Number(f.current_speed_knots), f.current_heading === '' ? 0 : Number(f.current_heading),
      vessel.id, req.session.userId);
    res.redirect(`/vessels/${vessel.id}?done=position`);
  },

  allForMap(req, res) {
    const vessels = db.prepare(`
      SELECT v.id, v.name, v.imo_number, v.vessel_type, v.status,
             v.current_lat, v.current_lng, v.current_speed_knots, v.current_heading,
             v.fuel_type, v.max_speed_knots, u.username as owner
      FROM vessels v JOIN users u ON v.owner_id = u.id
      WHERE v.current_lat IS NOT NULL
    `).all();
    // The map shows the whole fleet; can_view says whether the vessel's detail page will open for this user
    const viewable = access.viewableVesselIds(req.session.userId, req.session.userRole);
    res.json(vessels.map(v => ({ ...v, can_view: viewable === null || viewable.includes(v.id) })));
  },

  apiSingle(req, res) {
    const v = db.prepare(`
      SELECT id, name, status, current_lat, current_lng,
             current_speed_knots, current_heading
      FROM vessels WHERE id = ?
    `).get(req.params.id);
    if (!v) return res.status(404).json({ error: 'Not found' });
    res.json(v);
  }
};

module.exports = vesselController;
