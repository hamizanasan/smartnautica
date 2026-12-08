'use strict';
// Notification centre: "Mark all read" and reading one notification, and that what was read stays read on the
// next page even when the server answering has its own copy of the database (as each Vercel instance does):
// the read state also travels in the signed session cookie.
//   npm test
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DB_FILE = path.join(os.tmpdir(), `sn-notifications-${crypto.randomBytes(6).toString('hex')}.db`);
process.env.SN_DB_PATH = DB_FILE;
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-secret';

const bcrypt = require('bcryptjs');
const app = require('../server');
const db = require('../src/models/database');

const PASSWORD = 'Passw0rd!';
let server, base;
const ids = {};
const addNote = db.prepare("INSERT INTO notifications (user_id, type, title, message) VALUES (?, 'info', ?, 'Test message')");

before(async () => {
  const hash = bcrypt.hashSync(PASSWORD, 4);
  const addUser = db.prepare('INSERT INTO users (username, email, password, role, full_name) VALUES (?, ?, ?, ?, ?)');
  ids.capt = addUser.run('capt_nora', 'nora@test.sn', hash, 'captain', 'Nora Hashim').lastInsertRowid;
  ids.other = addUser.run('capt_other', 'other@test.sn', hash, 'captain', 'Other Captain').lastInsertRowid;
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) fs.rmSync(f, { force: true });
});

// A browser: keeps the cookies the server sets, as a real one does between pages
async function browser(email) {
  const jar = new Map();
  const keep = res => res.headers.getSetCookie().forEach(c => { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); });
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email, password: PASSWORD }).toString() });
  keep(login);
  assert.ok(jar.has('sn_session'), `sign-in failed for ${email}`);
  const req = async (url, opts = {}) => { const r = await fetch(base + url, { redirect: 'manual', ...opts, headers: { cookie: cookie(), ...(opts.headers || {}) } }); keep(r); return r; };
  return {
    bell: async () => (await req('/api/notifications/recent')).json(),
    post: (url, body) => req(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }),
  };
}

// What another server instance would have: its own copy where nothing was marked read
const otherInstanceCopy = userId => db.prepare('UPDATE notifications SET is_read = 0 WHERE user_id = ?').run(userId);

describe('mark all read', () => {
  test('clears the bell, and it stays clear on the next page', async () => {
    for (let i = 1; i <= 4; i++) addNote.run(ids.capt, `Note ${i}`);
    const b = await browser('nora@test.sn');
    assert.equal((await b.bell()).unread, 4);
    const r = await b.post('/api/notifications/read-all');
    assert.equal(r.status, 200);
    const bell = await b.bell();
    assert.equal(bell.unread, 0);
    assert.ok(bell.list.every(n => n.is_read === 1));
  });

  test('stays read when the next page comes from a server with its own copy of the database (Vercel)', async () => {
    const b = await browser('nora@test.sn');
    await b.post('/api/notifications/read-all');
    otherInstanceCopy(ids.capt);
    const bell = await b.bell();
    assert.equal(bell.unread, 0, 'the read state comes with the session cookie');
    assert.ok(bell.list.every(n => n.is_read === 1));
    const toasts = await (await b.post('/api/notifications/read', { ids: [] })).status;   // bad request, nothing changes
    assert.equal(toasts, 400);
  });

  test('a notification that arrives afterwards is unread', async () => {
    const b = await browser('nora@test.sn');
    await b.post('/api/notifications/read-all');
    const id = addNote.run(ids.capt, 'Arrived later').lastInsertRowid;
    const bell = await b.bell();
    assert.equal(bell.unread, 1);
    assert.equal(bell.list.find(n => n.id === id).is_read, 0);
  });

  test('only the signed-in user\'s notifications change', async () => {
    addNote.run(ids.other, 'For someone else');
    const b = await browser('nora@test.sn');
    await b.post('/api/notifications/read-all');
    const left = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0').get(ids.other).n;
    assert.equal(left, 1);
  });
});

describe('reading some', () => {
  test('toasts closed together are marked read in one request, and stay read on another server', async () => {
    const b = await browser('nora@test.sn');
    await b.post('/api/notifications/read-all');
    const a = addNote.run(ids.capt, 'A').lastInsertRowid, c = addNote.run(ids.capt, 'C').lastInsertRowid;
    const d = addNote.run(ids.capt, 'D').lastInsertRowid;
    assert.equal((await b.post('/api/notifications/read', { ids: [a, c] })).status, 200);
    otherInstanceCopy(ids.capt);
    const bell = await b.bell();
    assert.equal(bell.unread, 1);
    assert.deepEqual(bell.list.filter(n => !n.is_read).map(n => n.id), [d]);
  });

  test('one clicked in the bell stays read', async () => {
    const b = await browser('nora@test.sn');
    const id = addNote.run(ids.capt, 'Clicked').lastInsertRowid;
    assert.equal((await b.post(`/api/notifications/${id}/read`)).status, 200);
    otherInstanceCopy(ids.capt);
    assert.equal((await b.bell()).list.find(n => n.id === id).is_read, 1);
  });

  test('refuses ids that are not notification ids', async () => {
    const b = await browser('nora@test.sn');
    assert.equal((await b.post('/api/notifications/read', { ids: ['x'] })).status, 400);
    assert.equal((await b.post('/api/notifications/read', { ids: Array.from({ length: 51 }, (_, i) => i + 1) })).status, 400);
    assert.equal((await b.post('/api/notifications/abc/read')).status, 400);
  });

  test('signed out: JSON 401, nothing changes', async () => {
    const id = addNote.run(ids.capt, 'Untouched').lastInsertRowid;
    const r = await fetch(`${base}/api/notifications/read-all`, { method: 'POST', redirect: 'manual' });
    assert.equal(r.status, 401);
    assert.equal(db.prepare('SELECT is_read FROM notifications WHERE id = ?').get(id).is_read, 0);
  });
});
