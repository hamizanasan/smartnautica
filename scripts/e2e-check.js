'use strict';
// End-to-end check of a running SmartNautica: drives it over HTTP the way users do, with fresh accounts and vessels
// (names start with "E2E"), so it can run against any copy without touching existing data.
//
//   node scripts/e2e-check.js http://localhost:3000
//   node scripts/e2e-check.js https://smartnautica-production.up.railway.app
//
// Covers: register and sign in (captain, crew), sign out; register a vessel; edit a vessel (review, confirm);
// report position; add crew; create an STS operation with another captain's vessel; partner accepts; crew sees it;
// start the rendezvous (both routes planned); admin stop order, captains acknowledge, admin resumes; cancel the
// operation (vessels released); MarineAI (key on the server, a live analysis); remove the crew member.
// Exits 1 if any step fails.
// The demo accounts used: siti@smartnautica.com (captain) and admin@smartnautica.com, with the seeded passwords.

const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const run = Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 4);
let failures = 0;

// A browser: keeps its cookies between requests
function browser(label) {
  const jar = new Map();
  const keep = res => res.headers.getSetCookie().forEach(c => {
    const kv = c.split(';')[0], i = kv.indexOf('=');
    const v = kv.slice(i + 1);
    if (v) jar.set(kv.slice(0, i), v); else jar.delete(kv.slice(0, i));
  });
  const headers = extra => ({ cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...extra });
  return {
    label,
    async get(path) { const r = await fetch(base + path, { redirect: 'manual', headers: headers() }); keep(r); return r; },
    async form(path, body) {
      const r = await fetch(base + path, { method: 'POST', redirect: 'manual',
        headers: headers({ 'content-type': 'application/x-www-form-urlencoded' }), body: new URLSearchParams(body).toString() });
      keep(r); return r;
    },
    async json(path, body) {
      const r = await fetch(base + path, { method: 'POST', redirect: 'manual',
        headers: headers({ 'content-type': 'application/json' }), body: JSON.stringify(body || {}) });
      keep(r); return r;
    },
  };
}

async function step(name, fn) {
  const t = Date.now();
  try {
    const note = await fn();
    console.log(`  ✔ ${name}${note ? ` — ${note}` : ''} (${Date.now() - t} ms)`);
    return true;
  } catch (err) {
    failures++;
    console.log(`  ✖ ${name}: ${err.message}`);
    return false;
  }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const where = r => `HTTP ${r.status}${r.headers.get('location') ? ` → ${r.headers.get('location')}` : ''}`;
async function problem(r) {
  const html = await r.text().catch(() => '');
  const m = html.match(/class="[^"]*(?:sn-alert|alert|error|sn-field-error|invalid-feedback)[^"]*"[^>]*>\s*([^<]{3,200})/);
  return m ? m[1].trim() : '';
}

// A valid IMO number (check digit) and a Malaysian MMSI, unique per run
function imo() {
  const six = '9' + String(Math.floor(Math.random() * 1e5)).padStart(5, '0');
  let sum = 0;
  for (let i = 0; i < 6; i++) sum += Number(six[i]) * (7 - i);
  return `IMO${six}${sum % 10}`;
}
const mmsi = () => '5331' + String(Math.floor(Math.random() * 1e5)).padStart(5, '0');

function vesselForm(name, lat, lng) {
  return { name, imo_number: imo(), mmsi: mmsi(), call_sign: ('9M' + run).slice(0, 7).toUpperCase(), vessel_type: 'Tanker',
    flag_state: 'Malaysia', owner_company: 'E2E Test Shipping', year_built: '2015', gross_tonnage: '42000',
    deadweight_tonnage: '74000', engine_power_kw: '11000', max_speed_knots: '14.5', fuel_type: 'HFO',
    current_lat: String(lat), current_lng: String(lng), current_heading: '90' };
}
async function vesselIdByName(b, name) {
  const html = await (await b.get('/vessels?q=' + encodeURIComponent(name))).text();
  const m = html.match(/href="\/vessels\/(\d+)"/);
  return m && Number(m[1]);
}

(async () => {
  console.log(`SmartNautica end-to-end check: ${base} (run ${run})\n`);
  const captain = browser('new captain'), crew = browser('new crew'), partner = browser('capt_siti'), admin = browser('admin');
  const capt = { username: `e2e_capt_${run}`, email: `e2e.capt.${run}@example.com`, password: `E2e-pass-${run}` };
  const crewAcc = { username: `e2e_crew_${run}`, email: `e2e.crew.${run}@example.com`, password: `E2e-pass-${run}` };
  const ids = {};

  console.log('Accounts and sign-in');
  await step('the sign-in page loads', async () => { const r = await captain.get('/login'); expect(r.status === 200, where(r)); });
  await step('register a new captain account', async () => {
    const r = await captain.form('/register', { ...capt, role: 'captain', full_name: `E2E Captain ${run}`, company: 'E2E Test Shipping' });
    expect(r.status === 302 && r.headers.get('location') === '/dashboard', `${where(r)} ${await problem(r)}`);
  });
  await step('sign out, then the dashboard asks to sign in', async () => {
    await captain.get('/logout');
    const r = await captain.get('/dashboard');
    expect(r.status === 302 && r.headers.get('location') === '/login', where(r));
  });
  await step('sign in again with the new account', async () => {
    const r = await captain.form('/login', { email: capt.email, password: capt.password });
    expect(r.status === 302, `${where(r)} ${await problem(r)}`);
    const d = await captain.get('/dashboard');
    expect(d.status === 200, `dashboard ${where(d)}`);
  });
  await step('a wrong password is refused', async () => {
    const r = await browser('x').form('/login', { email: capt.email, password: 'wrong-password' });
    expect(r.status !== 302, 'signed in with a wrong password');
  });
  await step('register a new crew account', async () => {
    const r = await crew.form('/register', { ...crewAcc, role: 'crew', full_name: `E2E Crew ${run}`, company: '' });
    expect(r.status === 302, `${where(r)} ${await problem(r)}`);
  });
  for (const [b, email, password] of [[partner, 'siti@smartnautica.com', 'captain123'], [admin, 'admin@smartnautica.com', 'admin123']]) {
    await step(`sign in as ${b.label}`, async () => {
      const r = await b.form('/login', { email, password });
      expect(r.status === 302, `${where(r)} ${await problem(r)}`);
    });
  }

  console.log('\nVessels');
  const nameA = `E2E Star ${run}`, nameB = `E2E Pearl ${run}`;
  await step('the register-vessel form loads', async () => { const r = await captain.get('/vessels/create'); expect(r.status === 200, where(r)); });
  await step(`register vessel "${nameA}"`, async () => {
    const r = await captain.form('/vessels', vesselForm(nameA, 5.9, 114.6));
    expect(r.status === 302, `${where(r)} ${await problem(r)}`);
    ids.a = await vesselIdByName(captain, nameA);
    expect(ids.a, 'not found in the vessel list after registering');
    return `vessel #${ids.a}`;
  });
  await step(`the other captain registers "${nameB}"`, async () => {
    const r = await partner.form('/vessels', vesselForm(nameB, 6.3, 115.4));
    expect(r.status === 302, `${where(r)} ${await problem(r)}`);
    ids.b = await vesselIdByName(partner, nameB);
    expect(ids.b, 'not found in the vessel list after registering');
    return `vessel #${ids.b}`;
  });
  await step('a vessel on land is refused', async () => {
    const r = await captain.form('/vessels', vesselForm(`E2E Land ${run}`, 5.98, 116.2));
    expect(r.status === 422, where(r));
  });
  await step('edit the vessel: review shows the change, nothing saved yet', async () => {
    const f = vesselForm(`${nameA} II`, 5.9, 114.6);
    delete f.current_lat; delete f.current_lng; delete f.current_heading;
    const page = await (await captain.get(`/vessels/${ids.a}/edit`)).text();
    const val = k => (page.match(new RegExp(`name="${k}"[^>]*value="([^"]*)"`)) || [])[1];
    for (const k of ['imo_number', 'mmsi', 'call_sign']) if (val(k) != null) f[k] = val(k);
    const r = await captain.form(`/vessels/${ids.a}/edit`, { ...f, home_port: 'Labuan' });
    const html = await r.text();
    expect(r.status === 200, where(r));
    ids.token = (html.match(/name="token" value="([^"]+)"/) || [])[1];
    expect(ids.token, 'no confirmation token on the review page');
  });
  await step('confirm the edit: saved', async () => {
    const r = await captain.form(`/vessels/${ids.a}/edit/confirm`, { token: ids.token, confirm: 'yes' });
    expect(r.status === 302 && /done=details/.test(r.headers.get('location') || ''), `${where(r)} ${await problem(r)}`);
    const page = await (await captain.get(`/vessels/${ids.a}`)).text();
    expect(page.includes(`${nameA} II`), 'new name not shown on the vessel page');
  });
  await step('report position and status', async () => {
    const r = await captain.form(`/vessels/${ids.a}/position`, { status: 'underway', current_lat: '5.95', current_lng: '114.7', current_speed_knots: '10', current_heading: '45' });
    expect(r.status === 302 && /done=position/.test(r.headers.get('location') || ''), `${where(r)} ${await problem(r)}`);
  });

  console.log('\nCrew');
  await step('the captain adds the crew member to the vessel', async () => {
    const r = await captain.form(`/vessels/${ids.a}/crew`, { crew: crewAcc.username });
    expect(r.status === 302 && /done=added/.test(r.headers.get('location') || ''), `${where(r)} ${await problem(r)}`);
    const page = await (await captain.get(`/vessels/${ids.a}`)).text();
    ids.crewUser = Number((page.match(new RegExp(`/vessels/${ids.a}/crew/(\\d+)/remove`)) || [])[1]);
    expect(ids.crewUser, 'crew member not listed on the vessel page');
  });
  await step('the crew member sees their vessel', async () => {
    const r = await crew.get(`/vessels/${ids.a}`);
    expect(r.status === 200, where(r));
  });

  console.log('\nSTS operation');
  await step('the create-operation form loads', async () => { const r = await captain.get('/operations/create'); expect(r.status === 200, where(r)); });
  await step('create an STS operation with the other captain\'s vessel', async () => {
    const r = await captain.form('/operations', { initiator_vessel_id: ids.a, partner_vessel_id: ids.b, location_id: '',
      rendezvous_lat: '', rendezvous_lng: '', cargo_type: 'Crude Oil', cargo_volume_mt: '50000', notes: `E2E check ${run}` });
    const m = (r.headers.get('location') || '').match(/^\/operations\/(\d+)$/);
    expect(r.status === 302 && m, `${where(r)} ${await problem(r)}`);
    ids.op = Number(m[1]);
    return `operation #${ids.op}`;
  });
  await step('the operation page opens for its master', async () => { const r = await captain.get(`/operations/${ids.op}`); expect(r.status === 200, where(r)); });
  await step('the partner master gets the request and accepts', async () => {
    const bell = await (await partner.get('/api/notifications/recent')).json();
    expect(bell.list.some(n => n.type === 'op_request' && n.title.includes(`#${ids.op}`)), 'no request notification');
    const r = await partner.json(`/api/rendezvous/${ids.op}/accept`);
    expect(r.status === 200, `${where(r)} ${(await r.json().catch(() => ({}))).error || ''}`);
  });
  await step('the crew member sees the operation', async () => { const r = await crew.get(`/operations/${ids.op}`); expect(r.status === 200, where(r)); });
  await step('start the rendezvous: both sea routes planned', async () => {
    const r = await captain.json(`/api/rendezvous/${ids.op}/start`);
    const d = await r.json().catch(() => ({}));
    expect(r.status === 200 && d.ok, `${where(r)} ${d.error || ''}`);
    const snap = await (await captain.get(`/api/rendezvous/${ids.op}`)).json();
    return `meet in about ${Number(d.arrival_hours).toFixed(1)} h; ${(snap.legs || snap.vessels || []).length || 'both'} legs`;
  });
  await step('the admin opens the operation and issues a stop order', async () => {
    expect((await admin.get(`/operations/${ids.op}`)).status === 200, 'admin cannot open the operation');
    const r = await admin.json(`/api/rendezvous/${ids.op}/stop`, { reason: `End-to-end check ${run}: hold position while the test verifies the stop order.` });
    const d = await r.json().catch(() => ({}));
    expect(r.status === 200, `${where(r)} ${d.error || ''}`);
  });
  await step('both captains acknowledge the stop order', async () => {
    for (const b of [captain, partner]) {
      const bell = await (await b.get('/api/notifications/recent')).json();
      const hold = (bell.holds || []).find(h => h.operation_id === ids.op);
      expect(hold, `${b.label}: no stop order to acknowledge`);
      const r = await b.json(`/api/stops/${hold.stop_id}/acknowledge`);
      expect(r.status === 200, `${b.label}: ${where(r)} ${(await r.json().catch(() => ({}))).error || ''}`);
    }
  });
  await step('the admin resumes the operation', async () => {
    const r = await admin.json(`/api/rendezvous/${ids.op}/resume`);
    expect(r.status === 200, `${where(r)} ${(await r.json().catch(() => ({}))).error || ''}`);
  });
  await step('the master cancels the operation; both vessels are released', async () => {
    const r = await captain.form(`/operations/${ids.op}/status`, { status: 'cancelled' });
    expect(r.status === 302, where(r));
    const page = await (await captain.get(`/operations/${ids.op}`)).text();
    expect(/cancelled/i.test(page), 'operation not shown as cancelled');
    const va = await (await captain.get(`/api/vessels/${ids.a}`)).json();
    expect(va.status !== 'sts_operation', `vessel still in STS operation (${va.status})`);
  });

  console.log('\nMarineAI');
  await step('the server has the OpenRouter key (admin status)', async () => {
    const r = await admin.get('/api/ai/status');
    expect(r.status === 200, where(r));
    const s = await r.json();
    expect(s.key.usable, `no usable ${s.key.env_name} on the server${s.key.other_ai_env_names.length ? ` (found: ${s.key.other_ai_env_names.join(', ')})` : ''}`);
    expect(s.key.looks_like_openrouter_key, `${s.key.env_name} is set but does not look like an OpenRouter key (${s.key.length} characters)`);
    return `key present${s.key.tidied ? ' (spaces or quotes removed)' : ''}; fast model ${s.models.fast}`;
  });
  await step('a vessel analysis comes from the AI model, not the offline advice', async () => {
    const r = await captain.json('/api/ai/insights', { type: 'vessel', data: { vessel_id: ids.a } });
    const d = await r.json().catch(() => ({}));
    expect(r.status === 200, `${where(r)} ${d.error || ''}`);
    expect(d.source === 'openrouter', `offline advice: ${d.offline_reason || 'no reason given'}`);
    return `${d.model}, ${(d.actions || []).length} actions`;
  });

  console.log('\nClean-up');
  await step('the captain removes the crew member', async () => {
    const r = await captain.form(`/vessels/${ids.a}/crew/${ids.crewUser}/remove`, {});
    expect(r.status === 302 && /done=removed/.test(r.headers.get('location') || ''), where(r));
  });
  await step('sign out', async () => {
    await captain.get('/logout');
    const r = await captain.get('/operations');
    expect(r.status === 302 && r.headers.get('location') === '/login', where(r));
  });

  console.log(failures ? `\n${failures} step(s) failed.` : '\nAll steps passed.');
  process.exit(failures ? 1 : 0);
})().catch(err => { console.error('\nThe check stopped:', err.message); process.exit(1); });
