'use strict';
// Captain vessel edits: authorisation, the confirmation step, validation, the admin notification and its
// audit record, and all-or-nothing saving. Runs the real app over HTTP against a throwaway database.
//   npm test
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DB_FILE = path.join(os.tmpdir(), `sn-vessel-edit-${crypto.randomBytes(6).toString('hex')}.db`);
process.env.SN_DB_PATH = DB_FILE;
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-secret';

const bcrypt = require('bcryptjs');
const app = require('../server');
const db = require('../src/models/database');
const vesselEdit = require('../src/services/vesselEdit');

const PASSWORD = 'Passw0rd!';
let server, base;
const ids = {};

// ── Fixtures ──
function seed() {
  const hash = bcrypt.hashSync(PASSWORD, 4);
  const addUser = db.prepare(`INSERT INTO users (username, email, password, role, full_name, company, phone, job_title)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  ids.admin1 = addUser.run('admin_one', 'admin1@test.sn', hash, 'admin', 'Admin One', null, null, null).lastInsertRowid;
  ids.admin2 = addUser.run('admin_two', 'admin2@test.sn', hash, 'admin', 'Admin Two', null, null, null).lastInsertRowid;
  ids.captA = addUser.run('capt_aisyah', 'aisyah@test.sn', hash, 'captain', 'Aisyah Rahman', 'Borneo Tankers', '+60 12-345 6789', 'Master').lastInsertRowid;
  ids.captB = addUser.run('capt_bala', 'bala@test.sn', hash, 'captain', 'Bala Krishnan', null, null, null).lastInsertRowid;
  ids.crew = addUser.run('crew_chen', 'chen@test.sn', hash, 'crew', 'Chen Wei', null, null, null).lastInsertRowid;

  const addVessel = db.prepare(`INSERT INTO vessels (owner_id, imo_number, name, mmsi, call_sign, vessel_type, flag_state,
    owner_company, year_built, gross_tonnage, deadweight_tonnage, engine_power_kw, max_speed_knots, fuel_type, home_port)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // Vessel A keeps a seeded IMO number with a wrong check digit (9345678; the digit should be 3), as some
  // vessels in the live data do; IMO 9781011 (vessel B) is valid
  ids.vesselA = addVessel.run(ids.captA, 'IMO9345678', 'MT Kinabalu Star', '533120101', '9MAB2', 'Tanker', 'Malaysia',
    'Borneo Tankers', 2015, 1000, 2000, 12000, 14.5, 'HFO', 'Labuan').lastInsertRowid;
  ids.vesselB = addVessel.run(ids.captB, 'IMO9781011', 'MV Sulu Spirit', '533120202', '9MCD3', 'Bulk Carrier', 'Malaysia',
    null, 2010, 5000, 8000, 9000, 13, 'MDO', null).lastInsertRowid;
  db.prepare('UPDATE users SET vessel_id = ? WHERE id = ?').run(ids.vesselA, ids.crew);
}

// ── HTTP helpers: a signed-in agent with its own cookie ──
async function signIn(email) {
  const res = await fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email, password: PASSWORD }).toString(),
  });
  // The signed session cookie and its signature
  const cookie = res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  assert.match(cookie, /(^|; )sn_session=/, `sign-in failed for ${email} (status ${res.status})`);
  const get = (url) => fetch(base + url, { redirect: 'manual', headers: { cookie } });
  const post = (url, body) => fetch(base + url, {
    method: 'POST', redirect: 'manual',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  return { get, post, cookie };
}

const vessel = id => db.prepare('SELECT * FROM vessels WHERE id = ?').get(id);
const counts = () => ({
  logs: db.prepare('SELECT COUNT(*) AS n FROM vessel_change_log').get().n,
  notes: db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE type = 'vessel_update'").get().n,
});
// Every editable field of vessel A as the form would send it, with overrides
function formFor(id, overrides = {}) {
  return { ...vesselEdit.formFromVessel(vessel(id)), ...overrides };
}
const tokenIn = html => (html.match(/name="token" value="([^"]+)"/) || [])[1];

before(async () => {
  seed();
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) fs.rmSync(f, { force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('authorisation', () => {
  test('signed-out visitors are sent to sign in', async () => {
    const res = await fetch(`${base}/vessels/${ids.vesselA}/edit`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/login');
  });

  test('a page script calling the API while signed out gets JSON 401, not the sign-in page', async () => {
    // Regression: the sign-in page read as JSON showed "Analysis unavailable: Unexpected token '<'"
    const res = await fetch(`${base}/api/ai/insights`, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'vessel', data: { vessel_id: ids.vesselA } }) });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('content-type'), /application\/json/);
    const body = await res.json();
    assert.equal(body.signedOut, true);
    assert.match(body.error, /session has ended/);
  });

  test('the session cookie is signed: one edited to claim another user is refused', async () => {
    const a = await signIn('aisyah@test.sn');
    const data = a.cookie.match(/sn_session=([^;]+)/)[1];
    const session = JSON.parse(Buffer.from(data, 'base64').toString());
    const forged = Buffer.from(JSON.stringify({ ...session, userId: ids.admin1, userRole: 'admin' })).toString('base64');
    const res = await fetch(`${base}/dashboard`, { redirect: 'manual', headers: { cookie: a.cookie.replace(data, forged) } });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/login');
  });

  test('the vessel\'s own captain gets the edit form, filled in', async () => {
    const a = await signIn('aisyah@test.sn');
    const res = await a.get(`/vessels/${ids.vesselA}/edit`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /value="MT Kinabalu Star"/);
    assert.match(html, /value="IMO 9345678"/);
  });

  test('another captain cannot open, review or confirm an edit of a vessel they do not command', async () => {
    const before = vessel(ids.vesselA), was = counts();
    const b = await signIn('bala@test.sn');
    assert.equal((await b.get(`/vessels/${ids.vesselA}/edit`)).status, 403);
    assert.equal((await b.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { name: 'MT Hijacked' }))).status, 403);
    assert.equal((await b.post(`/vessels/${ids.vesselA}/edit/confirm`, { token: 'x', confirm: 'yes' })).status, 403);
    assert.deepEqual(vessel(ids.vesselA), before);
    assert.deepEqual(counts(), was);
  });

  test('a captain cannot confirm with a token reviewed for their own vessel against someone else\'s', async () => {
    const b = await signIn('bala@test.sn');
    const html = await (await b.post(`/vessels/${ids.vesselB}/edit`, formFor(ids.vesselB, { call_sign: '9MCD4' }))).text();
    const token = tokenIn(html);
    assert.ok(token);
    const before = vessel(ids.vesselA);
    assert.equal((await b.post(`/vessels/${ids.vesselA}/edit/confirm`, { token, confirm: 'yes' })).status, 403);
    assert.deepEqual(vessel(ids.vesselA), before);
  });

  test('admins and crew cannot edit; admins keep their view of the vessel page', async () => {
    const admin = await signIn('admin1@test.sn');
    assert.equal((await admin.get(`/vessels/${ids.vesselA}/edit`)).status, 403);
    assert.equal((await admin.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { name: 'MT Admin' }))).status, 403);
    assert.equal((await admin.get(`/vessels/${ids.vesselA}`)).status, 200);
    const crew = await signIn('chen@test.sn');
    assert.equal((await crew.get(`/vessels/${ids.vesselA}/edit`)).status, 403);
    assert.equal(vessel(ids.vesselA).name, 'MT Kinabalu Star');
  });

  test('the old unchecked update route is gone', async () => {
    const a = await signIn('aisyah@test.sn');
    const res = await a.post(`/vessels/${ids.vesselA}`, { name: 'MT Bypass', vessel_type: 'Tanker', fuel_type: 'HFO', engine_power_kw: '1', max_speed_knots: '1', status: 'idle' });
    assert.equal(res.status, 404);
    assert.equal(vessel(ids.vesselA).name, 'MT Kinabalu Star');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('confirmation step', () => {
  test('reviewing shows each change before and after, and saves nothing', async () => {
    const was = counts(), before = vessel(ids.vesselA);
    const a = await signIn('aisyah@test.sn');
    const res = await a.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { gross_tonnage: '1200', call_sign: '9mab3' }));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Gross tonnage[\s\S]*1,000 GT[\s\S]*1,200 GT/);
    assert.match(html, /Call sign[\s\S]*9MAB2[\s\S]*9MAB3/);
    assert.ok(tokenIn(html));
    assert.deepEqual(vessel(ids.vesselA), before);
    assert.deepEqual(counts(), was);
  });

  test('confirming without the tick saves nothing and shows the review again', async () => {
    const a = await signIn('aisyah@test.sn');
    const token = tokenIn(await (await a.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { gross_tonnage: '1200' }))).text());
    const was = counts();
    const res = await a.post(`/vessels/${ids.vesselA}/edit/confirm`, { token });
    assert.equal(res.status, 422);
    assert.match(await res.text(), /Tick the box to confirm/);
    assert.equal(vessel(ids.vesselA).gross_tonnage, 1000);
    assert.deepEqual(counts(), was);
  });

  test('a wrong token is refused and saves nothing', async () => {
    const a = await signIn('aisyah@test.sn');
    await a.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { gross_tonnage: '1200' }));
    const was = counts();
    const res = await a.post(`/vessels/${ids.vesselA}/edit/confirm`, { token: 'not-the-token', confirm: 'yes' });
    assert.equal(res.status, 409);
    assert.equal(vessel(ids.vesselA).gross_tonnage, 1000);
    assert.deepEqual(counts(), was);
  });

  test('submitting no changes stages nothing', async () => {
    const a = await signIn('aisyah@test.sn');
    const res = await a.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Nothing has changed/);
    assert.equal(tokenIn(html), undefined);
  });

  test('a review goes stale if the vessel changes before confirmation', async () => {
    const a = await signIn('aisyah@test.sn');
    const token = tokenIn(await (await a.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { deadweight_tonnage: '2500' }))).text());
    db.prepare('UPDATE vessels SET deadweight_tonnage = 2100 WHERE id = ?').run(ids.vesselA);   // changed meanwhile
    const was = counts();
    const res = await a.post(`/vessels/${ids.vesselA}/edit/confirm`, { token, confirm: 'yes' });
    assert.equal(res.status, 409);
    assert.match(await res.text(), /Deadweight changed since you reviewed/);
    assert.equal(vessel(ids.vesselA).deadweight_tonnage, 2100);
    assert.deepEqual(counts(), was);
    db.prepare('UPDATE vessels SET deadweight_tonnage = 2000 WHERE id = ?').run(ids.vesselA);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('validation', () => {
  const cases = [
    ['an IMO number with a wrong check digit', { imo_number: 'IMO 9345679' }, 'imo_number', /Check digit does not match/],
    ['an MMSI that is not 9 digits', { mmsi: '53312' }, 'mmsi', /MMSI must be exactly 9 digits/],
    ['engine power out of range', { engine_power_kw: '50' }, 'engine_power_kw', /Engine power must be between 100 and 100,000 kW/],
    ['a missing vessel name', { name: '' }, 'name', /Enter the vessel name/],
    ['an unknown fuel type', { fuel_type: 'LNG' }, 'fuel_type', /Select HFO, MDO or MGO/],
    ['a home port with digits', { home_port: 'Port 42' }, 'home_port', /Home port is a place name/],
    ['an IMO number held by another vessel', { imo_number: 'IMO 9781011' }, 'imo_number', /already registered to another vessel/],
    ['an MMSI held by another vessel', { mmsi: '533120202' }, 'mmsi', /already registered to another vessel/],
  ];
  for (const [what, overrides, field, message] of cases) {
    test(`${what} is refused with a clear message and nothing is saved`, async () => {
      const a = await signIn('aisyah@test.sn');
      const before = vessel(ids.vesselA), was = counts();
      // Mixed with a valid change, to show no part of the form is saved
      const res = await a.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { gross_tonnage: '1300', ...overrides }));
      assert.equal(res.status, 422);
      const html = await res.text();
      assert.match(html, new RegExp(`id="err-${field}">[^<]*`));
      assert.match(html, message);
      assert.match(html, /Nothing has been saved/);
      assert.equal(tokenIn(html), undefined);
      assert.deepEqual(vessel(ids.vesselA), before);
      assert.deepEqual(counts(), was);
    });
  }

  test('a stored value that predates the rules does not block other edits, but cannot be changed to another invalid one', async () => {
    const a = await signIn('aisyah@test.sn');
    const ok = await a.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { deadweight_tonnage: '2200' }));
    assert.equal(ok.status, 200);
    assert.ok(tokenIn(await ok.text()), 'the review opens although the stored IMO number has a wrong check digit');
    const bad = await a.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { imo_number: 'IMO 9345670' }));
    assert.equal(bad.status, 422);
    assert.match(await bad.text(), /Check digit does not match/);
  });

  test('a field sent twice is refused', async () => {
    const a = await signIn('aisyah@test.sn');
    const body = new URLSearchParams(formFor(ids.vesselA));
    body.append('name', 'MT Second Name');
    const res = await a.post(`/vessels/${ids.vesselA}/edit`, body);
    assert.equal(res.status, 422);
    assert.match(await res.text(), /Vessel name was sent in an unexpected format/);
    assert.equal(vessel(ids.vesselA).name, 'MT Kinabalu Star');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('saving and the admin notification', () => {
  let changeId;

  test('confirming saves exactly the reviewed changes, whatever else is posted', async () => {
    const a = await signIn('aisyah@test.sn');
    const html = await (await a.post(`/vessels/${ids.vesselA}/edit`,
      formFor(ids.vesselA, { gross_tonnage: '1200', call_sign: '9mab3', home_port: '' }))).text();
    const token = tokenIn(html);
    // Fields posted with the confirmation are ignored: only the reviewed changes are applied
    const res = await a.post(`/vessels/${ids.vesselA}/edit/confirm`, { token, confirm: 'yes', name: 'MT Tampered', engine_power_kw: '99999' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `/vessels/${ids.vesselA}?done=details`);
    const v = vessel(ids.vesselA);
    assert.equal(v.gross_tonnage, 1200);
    assert.equal(v.call_sign, '9MAB3');
    assert.equal(v.home_port, null);
    assert.equal(v.name, 'MT Kinabalu Star');
    assert.equal(v.engine_power_kw, 12000);
    changeId = db.prepare('SELECT MAX(id) AS id FROM vessel_change_log').get().id;
    assert.ok(changeId);
  });

  test('the confirmation token works once', async () => {
    const a = await signIn('aisyah@test.sn');
    const token = tokenIn(await (await a.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { year_built: '2016' }))).text());
    assert.equal((await a.post(`/vessels/${ids.vesselA}/edit/confirm`, { token, confirm: 'yes' })).status, 302);
    const was = counts();
    assert.equal((await a.post(`/vessels/${ids.vesselA}/edit/confirm`, { token, confirm: 'yes' })).status, 409);
    assert.deepEqual(counts(), was);
  });

  test('the audit log records who changed what, before and after, and cannot be altered', () => {
    const row = db.prepare('SELECT * FROM vessel_change_log WHERE id = ?').get(changeId);
    assert.equal(row.vessel_id, ids.vesselA);
    assert.equal(row.changed_by, ids.captA);
    assert.equal(row.vessel_name, 'MT Kinabalu Star');
    assert.ok(row.ip);
    const changes = JSON.parse(row.changes);
    assert.deepEqual(changes.map(c => [c.field, c.from, c.to]), [
      ['call_sign', '9MAB2', '9MAB3'],
      ['home_port', 'Labuan', null],
      ['gross_tonnage', 1000, 1200],
    ]);
    const actor = JSON.parse(row.actor);
    assert.deepEqual(actor, { id: ids.captA, username: 'capt_aisyah', full_name: 'Aisyah Rahman', email: 'aisyah@test.sn',
      phone: '+60 12-345 6789', company: 'Borneo Tankers', job_title: 'Master' });
    assert.throws(() => db.prepare('UPDATE vessel_change_log SET vessel_name = ? WHERE id = ?').run('x', changeId), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM vessel_change_log WHERE id = ?').run(changeId), /append-only/);
  });

  test('every admin gets one notification linked to the change, naming the captain, contact, vessel and changes', () => {
    const notes = db.prepare('SELECT * FROM notifications WHERE vessel_change_id = ? ORDER BY user_id').all(changeId);
    assert.deepEqual(notes.map(n => n.user_id), [ids.admin1, ids.admin2]);
    for (const n of notes) {
      assert.equal(n.type, 'vessel_update');
      assert.equal(n.title, 'Vessel details updated: MT Kinabalu Star');
      assert.match(n.message, /Capt\. Aisyah Rahman \(@capt_aisyah, user #\d+, aisyah@test\.sn · \+60 12-345 6789\)/);
      assert.match(n.message, /changed 3 details of MT Kinabalu Star \(IMO 9345678\)/);
      assert.match(n.message, /Call sign: 9MAB2 → 9MAB3/);
      assert.match(n.message, /Home port: Labuan → —/);
      assert.match(n.message, /Gross tonnage: 1,000 GT → 1,200 GT/);
    }
    // Nobody else is notified
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE vessel_change_id = ? AND user_id NOT IN (?, ?)').get(changeId, ids.admin1, ids.admin2).n, 0);
  });

  test('a name that already carries the title is not given a second one; missing contact details are left out', () => {
    const { message } = vesselEdit.notificationText(
      { id: 7, username: 'capt_ali', full_name: 'Captain Ali bin Ghazali', email: 'ali@test.sn', phone: null },
      { name: 'MV Labuan Pioneer', imo_number: 'IMO9234567' },
      [{ field: 'year_built', label: 'Year built', from: 2010, to: 2011 }]);
    assert.match(message, /^Captain Ali bin Ghazali \(@capt_ali, user #7, ali@test\.sn\) changed 1 detail of MV Labuan Pioneer \(IMO 9234567\): Year built: 2010 → 2011\.$/);
  });

  test('the admin bell shows the captain\'s details and each change; the captain\'s bell does not', async () => {
    const admin = await signIn('admin2@test.sn');
    const data = await (await admin.get('/api/notifications/recent')).json();
    const n = data.list.find(x => x.change && x.change.id === changeId);
    assert.ok(n, 'the change notification is in the admin\'s bell');
    assert.deepEqual(n.change.captain, { id: ids.captA, name: 'Aisyah Rahman', label: 'Capt. Aisyah Rahman', username: 'capt_aisyah',
      email: 'aisyah@test.sn', phone: '+60 12-345 6789', company: 'Borneo Tankers' });
    assert.equal(n.change.vessel_id, ids.vesselA);
    assert.equal(n.change.vessel_imo, 'IMO 9345678');
    assert.deepEqual(n.change.changes.map(c => [c.label, c.from_text, c.to_text]), [
      ['Call sign', '9MAB2', '9MAB3'], ['Home port', 'Labuan', '—'], ['Gross tonnage', '1,000 GT', '1,200 GT'],
    ]);
    const capt = await signIn('aisyah@test.sn');
    const mine = await (await capt.get('/api/notifications/recent')).json();
    assert.equal(mine.list.filter(x => x.type === 'vessel_update').length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('all or nothing', () => {
  test('if the notification cannot be written, the vessel is not changed and no audit row is left', async () => {
    db.exec("CREATE TRIGGER test_fail_notify BEFORE INSERT ON notifications WHEN NEW.type = 'vessel_update' BEGIN SELECT RAISE(ABORT, 'notify down'); END;");
    try {
      const a = await signIn('aisyah@test.sn');
      const token = tokenIn(await (await a.post(`/vessels/${ids.vesselA}/edit`, formFor(ids.vesselA, { max_speed_knots: '15' }))).text());
      const was = counts(), before = vessel(ids.vesselA);
      const res = await a.post(`/vessels/${ids.vesselA}/edit/confirm`, { token, confirm: 'yes' });
      assert.equal(res.status, 500);
      assert.match(await res.text(), /Nothing was changed/);
      assert.deepEqual(vessel(ids.vesselA), before);
      assert.deepEqual(counts(), was);
    } finally {
      db.exec('DROP TRIGGER test_fail_notify');
    }
  });

  test('with no admin to notify, the change is refused and nothing is saved', () => {
    db.prepare("UPDATE users SET role = 'captain' WHERE role = 'admin'").run();
    try {
      const before = vessel(ids.vesselA), was = counts();
      assert.throws(
        () => vesselEdit.commit({ vesselId: ids.vesselA, userId: ids.captA,
          changes: [{ field: 'max_speed_knots', label: 'Max speed', from: before.max_speed_knots, to: 15 }] }),
        e => e instanceof vesselEdit.EditError && e.status === 503);
      assert.deepEqual(vessel(ids.vesselA), before);
      assert.deepEqual(counts(), was);
    } finally {
      db.prepare('UPDATE users SET role = ? WHERE id IN (?, ?)').run('admin', ids.admin1, ids.admin2);
    }
  });
});
