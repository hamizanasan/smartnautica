'use strict';
// Crew roster: the simulation data (one vessel per crew member, watches that man the ship every hour within
// rest-hour limits), the seed script (all or nothing, safe to re-run, keeps existing accounts' sign-in), and
// the vessel page (roster shown, roster cleared when the captain removes someone).
//   npm test
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DB_FILE = path.join(os.tmpdir(), `sn-crew-roster-${crypto.randomBytes(6).toString('hex')}.db`);
process.env.SN_DB_PATH = DB_FILE;
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-secret';

const bcrypt = require('bcryptjs');
const app = require('../server');
const db = require('../src/models/database');
const crewRoster = require('../src/services/crewRoster');
const DATA = require('../scripts/crew-roster.data');
const seedCrew = require('../scripts/seed-crew');

const PASSWORD = 'Passw0rd!';
let server, base;
const ids = {};

function fixtures() {
  const hash = bcrypt.hashSync(PASSWORD, 4);
  const addUser = db.prepare('INSERT INTO users (username, email, password, role, full_name) VALUES (?, ?, ?, ?, ?)');
  for (const c of ['capt_siti', 'capt_ungku', 'capt_ali']) ids[c] = addUser.run(c, `${c}@test.sn`, hash, 'captain', c).lastInsertRowid;
  const addVessel = db.prepare(`INSERT INTO vessels (owner_id, imo_number, name, vessel_type, owner_company, status)
    VALUES (?, ?, ?, ?, ?, 'sts_operation')`);
  for (const v of DATA.vessels) ids[v.imo] = addVessel.run(ids[v.captain], v.imo, v.name, 'Tanker', v.company).lastInsertRowid;
  ids.elsewhere = addVessel.run(ids.capt_ali, 'IMO9234567', 'MV Labuan Pioneer', 'Tanker', null).lastInsertRowid;
  // The existing demo crew account, on another ship, with its own password
  ids.faiz = addUser.run('crew_faiz', 'crew@smartnautica.com', hash, 'crew', 'Faizal bin Othman').lastInsertRowid;
  db.prepare('UPDATE users SET vessel_id = ? WHERE id = ?').run(ids.elsewhere, ids.faiz);
}

async function signIn(email) {
  const res = await fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email, password: PASSWORD }).toString(),
  });
  // The signed session cookie and its signature
  const cookie = res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  assert.match(cookie, /(^|; )sn_session=/, `sign-in failed for ${email}`);
  return {
    get: url => fetch(base + url, { redirect: 'manual', headers: { cookie } }),
    post: (url, body = {}) => fetch(base + url, { method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() }),
  };
}

before(async () => {
  fixtures();
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) fs.rmSync(f, { force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('watch hours', () => {
  test('parses spans and rejects malformed or overlapping ones', () => {
    assert.deepEqual(crewRoster.parseHours('16-20,04-08'), [[4, 8], [16, 20]]);
    assert.deepEqual(crewRoster.parseHours('18-24'), [[18, 24]]);
    for (const bad of ['', '4to8', '08-04', '20-25', '00-06,04-08']) {
      assert.throws(() => crewRoster.parseHours(bad), crewRoster.RosterError, bad);
    }
  });
  test('on watch includes the start hour and excludes the end hour', () => {
    const s = crewRoster.parseHours('04-08,16-20');
    assert.equal(crewRoster.isOn(s, 4), true);
    assert.equal(crewRoster.isOn(s, 7.99), true);
    assert.equal(crewRoster.isOn(s, 8), false);
    assert.equal(crewRoster.isOn(s, 3.5), false);
  });
  test('ship\'s time is UTC+8', () => {
    assert.equal(crewRoster.shipHour(new Date('2026-12-08T20:30:00Z')), 4.5);
  });
  test('more than 14 hours on in 24 breaks the rest-hour limit', () => {
    const e = { department: 'deck', rank: 'AB', sts_station: 'Manifold', duties: ['x'], sea_watch: '04-08', sts_watch: '00-15' };
    assert.match(crewRoster.problems(e).join(), /15 h on/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('simulation data', () => {
  const all = DATA.vessels.flatMap(v => v.crew.map(c => ({ ...c, vessel: v.name })));

  test('three distinct vessels, each with its own captain', () => {
    assert.equal(DATA.vessels.length, 3);
    assert.equal(new Set(DATA.vessels.map(v => v.imo)).size, 3);
    assert.equal(new Set(DATA.vessels.map(v => v.captain)).size, 3);
    assert.equal(new Set(DATA.vessels.map(v => v.part)).size, 3);
  });
  test('every crew user is on exactly one vessel', () => {
    const names = all.map(c => c.username);
    assert.equal(new Set(names).size, names.length);
  });
  test('every roster entry is sound', () => {
    for (const c of all) assert.deepEqual(crewRoster.problems(c), [], `${c.username} on ${c.vessel}`);
  });
  test('during a transfer the cargo control room and the manifold are manned every hour', () => {
    for (const v of DATA.vessels) {
      for (const station of ['Cargo control room', 'Manifold']) {
        const who = v.crew.filter(c => c.sts_station === station).map(c => crewRoster.parseHours(c.sts_watch));
        for (let h = 0; h < 24; h++) assert.ok(who.some(s => crewRoster.isOn(s, h)), `${v.name}: ${station} empty at ${h}:00`);
      }
    }
  });
  test('at sea the bridge watch is kept every hour by the three officers', () => {
    for (const v of DATA.vessels) {
      const officers = v.crew.filter(c => /^(Chief|Second|Third) Officer$/.test(c.rank)).map(c => crewRoster.parseHours(c.sea_watch));
      for (let h = 0; h < 24; h++) assert.ok(officers.some(s => crewRoster.isOn(s, h)), `${v.name}: no officer of the watch at ${h}:00`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('seed script', () => {
  test('adds every crew member, posts them and writes their roster in one go', () => {
    const p = seedCrew.plan();
    assert.deepEqual(p.errors, []);
    const n = seedCrew.apply(p);
    const total = DATA.vessels.reduce((s, v) => s + v.crew.length, 0);
    assert.equal(n.added + n.updated, total);
    assert.equal(n.updated, 1, 'crew_faiz already existed');
    for (const v of DATA.vessels) {
      const rows = db.prepare(`SELECT u.username, u.role, u.job_title, r.rank FROM users u JOIN crew_roster r ON r.user_id = u.id
        WHERE u.vessel_id = ?`).all(ids[v.imo]);
      assert.equal(rows.length, v.crew.length, v.name);
      for (const r of rows) { assert.equal(r.role, 'crew'); assert.equal(r.job_title, r.rank); }
    }
  });
  test('the existing account moves ship but keeps its sign-in', async () => {
    const f = db.prepare('SELECT * FROM users WHERE id = ?').get(ids.faiz);
    assert.equal(f.vessel_id, ids['IMO9781061']);
    assert.equal(f.email, 'crew@smartnautica.com');
    assert.ok(bcrypt.compareSync(PASSWORD, f.password));
    await signIn('crew@smartnautica.com');
  });
  test('new accounts sign in with the documented email and password', () => {
    const u = db.prepare("SELECT * FROM users WHERE username = 'crew_rahman'").get();
    assert.equal(u.email, 'crew.rahman@smartnautica.com');
    assert.ok(bcrypt.compareSync(DATA.DEFAULT_PASSWORD, u.password));
  });
  test('running it again changes nothing', () => {
    const before = db.prepare('SELECT COUNT(*) AS u, (SELECT COUNT(*) FROM crew_roster) AS r FROM users').get();
    const n = seedCrew.apply(seedCrew.plan());
    assert.equal(n.added, 0);
    assert.deepEqual(db.prepare('SELECT COUNT(*) AS u, (SELECT COUNT(*) FROM crew_roster) AS r FROM users').get(), before);
  });
  test('refuses, writing nothing, when a username belongs to another role', () => {
    const data = { ...DATA, vessels: [{ ...DATA.vessels[0], crew: [{ ...DATA.vessels[0].crew[0], username: 'capt_ali' }] }] };
    assert.match(seedCrew.plan(data).errors.join(), /capt_ali exists as a captain/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('vessel page', () => {
  test('shows the roster with ranks, watches and duties', async () => {
    const a = await signIn('capt_siti@test.sn');
    const html = await (await a.get(`/vessels/${ids['IMO9781073']}`)).text();
    assert.match(html, /class="sn-card mb-3 sn-roster" id="crew" data-plan="sts"/);
    assert.match(html, /Abdul Rahman bin Yusof/);
    assert.match(html, /Chief Officer · @crew_rahman/);
    assert.match(html, /06–12 · 18–24/);
    assert.match(html, /STS station: Pump room/);
    assert.match(html, /Starts, runs and stops the cargo pumps/);
    assert.equal((html.match(/class="sn-roster-row"/g) || []).length, DATA.vessels[0].crew.length);
  });
  test('removing a crew member clears their roster; reassigning starts them unrostered', async () => {
    const a = await signIn('capt_siti@test.sn');
    const v = ids['IMO9781073'];
    const id = db.prepare("SELECT id FROM users WHERE username = 'crew_hafiz'").get().id;
    assert.equal((await a.post(`/vessels/${v}/crew/${id}/remove`)).status, 302);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM crew_roster WHERE user_id = ?').get(id).n, 0);
    assert.equal((await a.post(`/vessels/${v}/crew`, { crew: 'crew_hafiz' })).status, 302);
    const html = await (await a.get(`/vessels/${v}`)).text();
    assert.match(html, /Not yet rostered <span>1<\/span>/);
  });
});
