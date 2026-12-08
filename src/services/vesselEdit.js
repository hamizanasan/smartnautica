'use strict';
// A captain edits the details of a vessel they command, in two steps:
//   1. review(): the submitted form is validated on the server and compared with the vessel as stored.
//      The resulting changes (field, before, after) are kept on the server (vessel_edit_pending) under a
//      one-time token.
//   2. commit(): after the captain confirms, exactly those kept changes are applied, never anything the
//      browser sends at that point. In one transaction: the vessel is updated, the change is written to the
//      append-only audit log, and every admin gets a notification pointing at that audit row. If any part
//      fails, nothing is saved.
// Position and status are not edited here; they have their own report form.
const crypto = require('crypto');
const db = require('../models/database');
const { validateVessel, normalizeImo, FUEL_TYPES } = require('../../public/js/vessel-validate');

// The details a captain may edit, in form order. kind decides how a value is stored and shown.
const FIELDS = [
  { key: 'name',               label: 'Vessel name',     kind: 'text' },
  { key: 'imo_number',         label: 'IMO number',      kind: 'imo' },
  { key: 'mmsi',               label: 'MMSI',            kind: 'optional' },
  { key: 'call_sign',          label: 'Call sign',       kind: 'upper' },
  { key: 'vessel_type',        label: 'Vessel type',     kind: 'text' },
  { key: 'flag_state',         label: 'Flag state',      kind: 'optional' },
  { key: 'owner_company',      label: 'Owner / company', kind: 'optional' },
  { key: 'home_port',          label: 'Home port',       kind: 'optional' },
  { key: 'year_built',         label: 'Year built',      kind: 'int' },
  { key: 'gross_tonnage',      label: 'Gross tonnage',   kind: 'number', unit: 'GT' },
  { key: 'deadweight_tonnage', label: 'Deadweight',      kind: 'number', unit: 'DWT' },
  { key: 'engine_power_kw',    label: 'Engine power',    kind: 'number', unit: 'kW' },
  { key: 'max_speed_knots',    label: 'Max speed',       kind: 'number', unit: 'kn' },
  { key: 'fuel_type',          label: 'Fuel type',       kind: 'text' },
];
const BY_KEY = Object.fromEntries(FIELDS.map(f => [f.key, f]));
const MAX_INPUT = 200;                 // longer than any valid value; guards the validators against huge input
const PENDING_TTL_MS = 15 * 60 * 1000; // a review must be confirmed within 15 minutes
const MESSAGE_CHANGES = 6;             // changes spelled out in the notification text (the detail lists all)

class EditError extends Error {
  constructor(status, message, errors) { super(message); this.status = status; this.errors = errors || null; }
}

// ── Reading and checking the form ────────────────────────────────────────────

// Plain strings only: a repeated or nested field (an array or object from the body parser) is an error
function readForm(body) {
  const form = {}, errors = {};
  FIELDS.forEach(({ key, label }) => {
    const raw = body ? body[key] : undefined;
    if (raw == null) form[key] = '';
    else if (typeof raw === 'string' || typeof raw === 'number') form[key] = String(raw).trim();
    else { form[key] = ''; errors[key] = `${label} was sent in an unexpected format. Enter it once, as text.`; }
    if (form[key].length > MAX_INPUT) { errors[key] = `${label} is too long.`; form[key] = form[key].slice(0, MAX_INPUT); }
  });
  return { form, errors };
}

// The registration rules (shared with the browser), plus the two fields registration does not have
function validate(form) {
  const errors = validateVessel(form);
  if (!FUEL_TYPES.includes(form.fuel_type)) errors.fuel_type = 'Select HFO, MDO or MGO.';
  if (form.home_port && (form.home_port.length > 60 || !/^[A-Za-z][A-Za-z .'(),\-]*$/.test(form.home_port))) {
    errors.home_port = 'Home port is a place name of up to 60 letters, e.g. Labuan.';
  }
  return errors;
}

// Another vessel already holding the IMO number or MMSI
function uniquenessErrors(form, vesselId) {
  const errors = {};
  const imo = normalizeImo(form.imo_number);
  if (imo && db.prepare("SELECT id FROM vessels WHERE UPPER(REPLACE(imo_number, ' ', '')) = ? AND id != ?").get(imo, vesselId)) {
    errors.imo_number = `${imo.replace('IMO', 'IMO ')} is already registered to another vessel.`;
  }
  if (form.mmsi && db.prepare('SELECT id FROM vessels WHERE mmsi = ? AND id != ?').get(form.mmsi, vesselId)) {
    errors.mmsi = `MMSI ${form.mmsi} is already registered to another vessel.`;
  }
  return errors;
}

// Form text to the value stored in the vessels table
function toStored(key, s) {
  const { kind } = BY_KEY[key];
  if (kind === 'imo') return normalizeImo(s);
  if (kind === 'upper') return s ? s.toUpperCase() : null;
  if (kind === 'optional') return s || null;
  if (kind === 'int') return s ? parseInt(s, 10) : null;
  if (kind === 'number') return s === '' ? null : Number(s);
  return s;
}
// Stored value back to form text, for prefilling the form
function toForm(key, v) {
  if (v == null) return '';
  if (BY_KEY[key].kind === 'imo') return String(v).replace(/^IMO/, 'IMO ');
  return String(v);
}
const formFromVessel = vessel => Object.fromEntries(FIELDS.map(f => [f.key, toForm(f.key, vessel[f.key])]));

function same(key, a, b) {
  if (a == null || a === '') return b == null || b === '';
  if (b == null || b === '') return false;
  const { kind } = BY_KEY[key];
  if (kind === 'number' || kind === 'int') return Number(a) === Number(b);
  if (kind === 'imo') return normalizeImo(a) === normalizeImo(b);
  return String(a) === String(b);
}

// A value as people read it: "1,200 GT", "IMO 9345678", "—" for empty
function display(key, v) {
  if (v == null || v === '') return '—';
  const f = BY_KEY[key];
  if (f.kind === 'imo') return String(v).replace(/^IMO/, 'IMO ');
  if (f.kind === 'number') return `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}${f.unit ? ' ' + f.unit : ''}`;
  return String(v);
}

// ── Step 1: review ───────────────────────────────────────────────────────────

// Rule errors for the fields that change only. A value the captain leaves as stored is accepted as it is,
// so a record that predates today's rules (such as a seeded IMO number with a wrong check digit) does not
// block edits to other fields. Anything changed or cleared must pass the rules.
function changedFieldErrors(form, vessel) {
  const errors = { ...validate(form), ...uniquenessErrors(form, vessel.id) };
  Object.keys(errors).forEach(k => { if (BY_KEY[k] && same(k, vessel[k], toStored(k, form[k]))) delete errors[k]; });
  return errors;
}

// Returns { form, errors } when the form needs fixing, else { form, changes } (changes may be empty)
function review(vessel, body) {
  const { form, errors } = readForm(body);
  if (!Object.keys(errors).length) Object.assign(errors, changedFieldErrors(form, vessel));
  if (Object.keys(errors).length) return { form, errors };
  const changes = FIELDS
    .map(f => ({ field: f.key, label: f.label, from: vessel[f.key] == null ? null : vessel[f.key], to: toStored(f.key, form[f.key]) }))
    .filter(c => !same(c.field, c.from, c.to));
  return { form, errors: {}, changes };
}

// Pending reviews live in vessel_edit_pending, one per captain and vessel (the newest wins)
const pendingGet = db.prepare('SELECT * FROM vessel_edit_pending WHERE user_id = ? AND vessel_id = ?');
const pendingPut = db.prepare(`INSERT INTO vessel_edit_pending (user_id, vessel_id, token, changes, created_ms) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(user_id, vessel_id) DO UPDATE SET token = excluded.token, changes = excluded.changes, created_ms = excluded.created_ms`);
const pendingDel = db.prepare('DELETE FROM vessel_edit_pending WHERE user_id = ? AND vessel_id = ? AND token = ?');
const pendingPurge = db.prepare('DELETE FROM vessel_edit_pending WHERE created_ms < ?');
const pendingOf = row => row && { token: row.token, vesselId: row.vessel_id, userId: row.user_id, changes: JSON.parse(row.changes), at: row.created_ms };

// Keep the reviewed changes until the captain confirms; returns the one-time token
function stage(userId, { vesselId, changes }) {
  const token = crypto.randomBytes(24).toString('base64url');
  pendingPurge.run(Date.now() - PENDING_TTL_MS);
  pendingPut.run(userId, vesselId, token, JSON.stringify(changes), Date.now());
  return token;
}

// The pending review for this vessel, if the token matches and it has not expired; used once
function take(userId, { vesselId, token }) {
  const p = pendingOf(pendingGet.get(userId, vesselId));
  const tokenOk = p && typeof token === 'string' && token.length === p.token.length
    && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(p.token));
  // Spent here: only the request that deletes the row may use it
  if (!p || !tokenOk || pendingDel.run(userId, vesselId, p.token).changes !== 1) {
    throw new EditError(409, 'This confirmation is no longer valid. Review your changes again before saving.');
  }
  if (Date.now() - p.at > PENDING_TTL_MS) {
    throw new EditError(409, 'This review expired after 15 minutes. Review your changes again before saving.');
  }
  return p;
}
function peek(userId, vesselId) {
  const p = pendingOf(pendingGet.get(userId, vesselId));
  return p && Date.now() - p.at <= PENDING_TTL_MS ? p : null;
}

// ── Step 2: commit, all or nothing ───────────────────────────────────────────

const actorStmt = db.prepare('SELECT id, username, full_name, email, phone, company, job_title FROM users WHERE id = ?');
const adminsStmt = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id");
const logStmt = db.prepare(`INSERT INTO vessel_change_log (vessel_id, changed_by, vessel_name, vessel_imo, changes, actor, ip, user_agent)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
const notifyStmt = db.prepare(`INSERT INTO notifications (user_id, type, title, message, vessel_change_id)
  VALUES (?, 'vessel_update', ?, ?, ?)`);

function captainName(a) { return a.full_name || a.username; }
// "Capt. Aisyah Rahman", but a name already carrying the title ("Captain Ali …") is left as it is
function captainLabel(a) {
  const name = captainName(a);
  return /^capt(ain)?\b\.?/i.test(name) ? name : `Capt. ${name}`;
}

// The notification text: who (name, username, user number, contact), which vessel, and what changed
function notificationText(actor, vessel, changes) {
  const contact = [actor.email, actor.phone].filter(Boolean).join(' · ');
  const listed = changes.slice(0, MESSAGE_CHANGES).map(c => `${c.label}: ${display(c.field, c.from)} → ${display(c.field, c.to)}`);
  const more = changes.length > MESSAGE_CHANGES ? ` and ${changes.length - MESSAGE_CHANGES} more` : '';
  return {
    title: `Vessel details updated: ${vessel.name}`,
    message: `${captainLabel(actor)} (@${actor.username}, user #${actor.id}${contact ? `, ${contact}` : ''}) changed `
      + `${changes.length} detail${changes.length === 1 ? '' : 's'} of ${vessel.name} (${display('imo_number', vessel.imo_number)}): `
      + `${listed.join('; ')}${more}.`,
  };
}

const commitTx = db.transaction(({ vesselId, userId, changes, ip, userAgent }) => {
  // Authorisation again, inside the transaction: still this captain's vessel
  const vessel = db.prepare('SELECT * FROM vessels WHERE id = ? AND owner_id = ?').get(vesselId, userId);
  if (!vessel) throw new EditError(403, 'You can edit only the vessels you command.');

  // The vessel must still read as it did at review, field by field
  const moved = changes.filter(c => !same(c.field, vessel[c.field], c.from));
  if (moved.length) {
    throw new EditError(409, `${moved.map(c => c.label).join(', ')} changed since you reviewed this edit. Review your changes again before saving.`);
  }
  // The changed values must still pass the rules, and be unique where they must be (another vessel may have
  // taken the IMO number or MMSI since the review)
  const after = { ...vessel };
  changes.forEach(c => { after[c.field] = c.to; });
  const errors = changedFieldErrors(formFromVessel(after), vessel);
  if (Object.keys(errors).length) throw new EditError(422, 'These changes can no longer be saved. Review them again.', errors);

  const admins = adminsStmt.all();
  if (!admins.length) throw new EditError(503, 'No administrator account exists to be notified, so the change was not saved.');

  const fields = changes.map(c => c.field);
  if (fields.some(f => !BY_KEY[f])) throw new EditError(400, 'The change includes a field that cannot be edited.');
  const res = db.prepare(`UPDATE vessels SET ${fields.map(f => `${f} = ?`).join(', ')} WHERE id = ? AND owner_id = ?`)
    .run(...changes.map(c => c.to), vesselId, userId);
  if (res.changes !== 1) throw new EditError(409, 'The vessel could not be updated. Review your changes again.');

  const actor = actorStmt.get(userId);
  const audit = changes.map(({ field, label, from, to }) => ({ field, label, from, to }));
  const changeId = logStmt.run(vesselId, userId, after.name, after.imo_number, JSON.stringify(audit), JSON.stringify(actor),
    ip || null, userAgent ? String(userAgent).slice(0, 300) : null).lastInsertRowid;

  const { title, message } = notificationText(actor, after, audit);
  admins.forEach(a => notifyStmt.run(a.id, title, message, changeId));
  return { changeId: Number(changeId), notified: admins.length, vessel: after, changes: audit };
});

function commit(args) {
  if (!Array.isArray(args.changes) || !args.changes.length) throw new EditError(422, 'There are no changes to save.');
  const result = commitTx(args);
  if (process.env.NODE_ENV !== 'test') {
    console.info('[audit] vessel.update', JSON.stringify({ change_id: result.changeId, vessel_id: args.vesselId, by: args.userId,
      fields: result.changes.map(c => c.field), notified: result.notified }));
  }
  return result;
}

// The change behind a notification, for the bell's detail view
function changeDetail(row) {
  if (!row || !row.vessel_change_id || !row.change_actor) return null;
  const actor = JSON.parse(row.change_actor);
  const changes = JSON.parse(row.change_fields).map(c => ({ ...c, from_text: display(c.field, c.from), to_text: display(c.field, c.to) }));
  return {
    id: row.vessel_change_id, vessel_id: row.change_vessel_id, vessel_name: row.change_vessel_name,
    vessel_imo: display('imo_number', row.change_vessel_imo), at: row.change_at,
    captain: { id: actor.id, name: captainName(actor), label: captainLabel(actor), username: actor.username, email: actor.email,
      phone: actor.phone || null, company: actor.company || null },
    changes,
  };
}

module.exports = { FIELDS, EditError, review, stage, take, peek, commit, display, formFromVessel, notificationText, changeDetail, PENDING_TTL_MS };
