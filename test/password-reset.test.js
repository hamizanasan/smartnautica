'use strict';
// Forgot password (email first, then the account's username and a new password) and the required full name
// at registration. Runs the real app over HTTP against a throwaway database.
//   npm test
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DB_FILE = path.join(os.tmpdir(), `sn-reset-${crypto.randomBytes(6).toString('hex')}.db`);
process.env.SN_DB_PATH = DB_FILE;
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-secret';

const bcrypt = require('bcryptjs');
const app = require('../server');
const db = require('../src/models/database');

const OLD = 'OldPassw0rd';
let server, base;

const form = obj => new URLSearchParams(obj).toString();
const cookieOf = res => res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');

// A visitor with a cookie jar that keeps the latest session cookie
function visitor() {
  let cookie = '';
  const keep = res => { const c = cookieOf(res); if (c) cookie = c; return res; };
  return {
    get: url => fetch(base + url, { redirect: 'manual', headers: { cookie } }).then(keep),
    post: (url, body) => fetch(base + url, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: form(body),
    }).then(keep),
  };
}
const signIn = (email, password) => fetch(`${base}/login`, {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ email, password }),
});

before(async () => {
  const add = db.prepare('INSERT INTO users (username, email, password, role, full_name) VALUES (?, ?, ?, ?, ?)');
  add.run('capt_reset', 'reset@test.sn', bcrypt.hashSync(OLD, 4), 'captain', 'Reset Captain');
  add.run('capt_lock', 'lock@test.sn', bcrypt.hashSync(OLD, 4), 'captain', 'Lock Captain');
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) fs.rmSync(f, { force: true });
});

describe('sign-in page', () => {
  test('links to Forgot password', async () => {
    const html = await (await fetch(`${base}/login`)).text();
    assert.match(html, /href="\/forgot-password"[^>]*>Forgot password\?</);
  });
  test('shows a notice after a reset and fills in the email', async () => {
    const html = await (await fetch(`${base}/login?reset=1&email=reset%40test.sn`)).text();
    assert.match(html, /Your password has been changed/);
    assert.match(html, /value="reset@test\.sn"/);
  });
});

describe('forgot password', () => {
  test('step 1 asks for the email', async () => {
    const res = await fetch(`${base}/forgot-password`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /action="\/forgot-password"/);
    assert.match(html, /name="email"/);
  });

  test('an unknown or malformed email stays on step 1', async () => {
    const v = visitor();
    const bad = await v.post('/forgot-password', { email: 'not-an-email' });
    assert.equal(bad.status, 422);
    const missing = await v.post('/forgot-password', { email: 'nobody@test.sn' });
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /could not find an account/);
  });

  test('step 2 cannot be opened or posted without step 1', async () => {
    const v = visitor();
    const page = await v.get('/reset-password');
    assert.equal(page.status, 302);
    assert.equal(page.headers.get('location'), '/forgot-password');
    const post = await v.post('/reset-password', { username: 'capt_reset', password: 'NewPassw0rd', confirm_password: 'NewPassw0rd' });
    assert.equal(post.status, 410);
    assert.ok(bcrypt.compareSync(OLD, db.prepare("SELECT password FROM users WHERE email = 'reset@test.sn'").get().password));
  });

  test('validates username, length and the confirmation', async () => {
    const v = visitor();
    const s1 = await v.post('/forgot-password', { email: 'RESET@test.sn' });
    assert.equal(s1.status, 302);
    assert.equal(s1.headers.get('location'), '/reset-password');
    const page = await (await v.get('/reset-password')).text();
    assert.match(page, /Resetting <b>reset@test\.sn<\/b>/);

    assert.equal((await v.post('/reset-password', { username: '', password: 'NewPassw0rd', confirm_password: 'NewPassw0rd' })).status, 422);
    assert.equal((await v.post('/reset-password', { username: 'capt_reset', password: 'short', confirm_password: 'short' })).status, 422);
    const mismatch = await v.post('/reset-password', { username: 'capt_reset', password: 'NewPassw0rd', confirm_password: 'NewPassw0rX' });
    assert.equal(mismatch.status, 422);
    assert.match(await mismatch.text(), /do not match/);
    const same = await v.post('/reset-password', { username: 'capt_reset', password: OLD, confirm_password: OLD });
    assert.match(await same.text(), /already your password/);
  });

  test('a matching username saves the new password', async () => {
    const v = visitor();
    await v.post('/forgot-password', { email: 'reset@test.sn' });
    const wrong = await v.post('/reset-password', { username: 'capt_other', password: 'NewPassw0rd', confirm_password: 'NewPassw0rd' });
    assert.equal(wrong.status, 422);
    assert.match(await wrong.text(), /does not match this account/);

    const ok = await v.post('/reset-password', { username: 'CAPT_RESET', password: 'NewPassw0rd', confirm_password: 'NewPassw0rd' });
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get('location'), '/login?reset=1&email=reset%40test.sn');

    assert.equal((await signIn('reset@test.sn', OLD)).status, 200, 'old password no longer works');
    const fresh = await signIn('reset@test.sn', 'NewPassw0rd');
    assert.equal(fresh.status, 302);
    assert.equal(fresh.headers.get('location'), '/dashboard');

    // The reset step is used up
    assert.equal((await v.get('/reset-password')).headers.get('location'), '/forgot-password');
  });

  test('five wrong usernames lock the reset for that account', async () => {
    const v = visitor();
    await v.post('/forgot-password', { email: 'lock@test.sn' });
    let last;
    for (let i = 0; i < 5; i++) last = await v.post('/reset-password', { username: 'guess' + i, password: 'NewPassw0rd', confirm_password: 'NewPassw0rd' });
    assert.equal(last.status, 429);
    const right = await v.post('/reset-password', { username: 'capt_lock', password: 'NewPassw0rd', confirm_password: 'NewPassw0rd' });
    assert.equal(right.status, 429, 'even the right username is refused while locked');
    assert.equal((await v.post('/forgot-password', { email: 'lock@test.sn' })).status, 429);
    assert.ok(bcrypt.compareSync(OLD, db.prepare("SELECT password FROM users WHERE email = 'lock@test.sn'").get().password));
  });
});

describe('registration', () => {
  const base_ = { role: 'crew', username: 'crew_named', email: 'named@test.sn', password: 'Passw0rd99', company: '' };
  test('full name is required', async () => {
    const res = await visitor().post('/register', Object.assign({}, base_, { full_name: '  ' }));
    assert.equal(res.status, 422);
    assert.match(await res.text(), /Enter your full name/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM users WHERE email = 'named@test.sn'").get().n, 0);
  });
  test('the form marks full name as required', async () => {
    const html = await (await fetch(`${base}/register`)).text();
    assert.match(html, /id="full_name"[^>]*required/);
    assert.doesNotMatch(html, /Full name <small>Optional/);
  });
  test('registers with a full name', async () => {
    const res = await visitor().post('/register', Object.assign({}, base_, { full_name: 'Nur Aina' }));
    assert.equal(res.status, 302);
    assert.equal(db.prepare("SELECT full_name FROM users WHERE email = 'named@test.sn'").get().full_name, 'Nur Aina');
  });
});
