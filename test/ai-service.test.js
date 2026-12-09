'use strict';
// MarineAI on OpenRouter, free models only: the two stages (fast: Nemotron with reasoning off and a JSON schema;
// backup: Gemma, then OpenRouter's free router), tidying and checking the reply, the model named in the result,
// the free-model limits, falling back to rule-based advice, the set-ai-key script's .env writing and the badge.
// OpenRouter is replaced by a stub of https.request; nothing goes over the network.
//   npm test
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const https = require('https');
const { EventEmitter } = require('events');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const realRequest = https.request;
let calls, replies;

// A fake https.request: records what was sent; answers the n-th request with replies[n] (the last one repeats).
// A reply is { status, headers, body } or { error } (no connection).
function stub() {
  https.request = (opts, onResponse) => {
    const req = new EventEmitter();
    let sent = '';
    req.setTimeout = () => req;
    req.write = chunk => { sent += chunk; };
    req.destroy = err => req.emit('error', err);
    req.end = () => {
      calls.push({ opts, body: sent ? JSON.parse(sent) : null });
      const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
      setImmediate(() => {
        if (reply.error) return req.emit('error', new Error(reply.error));
        const res = new EventEmitter();
        res.statusCode = reply.status || 200;
        res.headers = reply.headers || {};
        onResponse(res);
        res.emit('data', typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
        res.emit('end');
      });
    };
    return req;
  };
}
const FAST = 'nvidia/nemotron-3.5-super-vl:free';
const BACKUPS = ['google/gemma-4-31b-it:free', 'openrouter/free'];
const chat = (content, model = FAST) => ({ status: 200, body: { model, choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }] } });
const GOOD = { insight: 'Seas are within OCIMF limits for the approach.', foresight: '1. Continue the checklist. 2. Re-check weather. 3. Stop above 30 kn.', hindsight: 'OCIMF STS guide: agreed weather limits apply.' };
const GOOD_VESSEL = { ...GOOD, actions: ['Confirm the reason for waiting before 12:00.', 'Reduce to 11.7 kn after the transfer to save 9,831 kg CO2 per 100 NM.', 'Log each voyage distance for the CII.'] };
const busy = { status: 429, body: { error: { code: 429, message: 'Provider returned error', metadata: { limit_source: 'upstream_provider_shared_pool' } } } };
const limit = reset => ({ status: 429, headers: reset ? { 'x-ratelimit-reset': String(reset) } : {}, body: { error: { code: 429, message: 'Rate limit exceeded' } } });

// The service caches by input, so every test sends different data
let n = 0;
const op = () => ({ op_id: ++n, status: 'planned', initiator_name: 'MT A', partner_name: 'MT B', wind_speed: 12, wave_height: 0.8, visibility: 8, safe_for_sts: true });
const vesselFacts = () => ({
  vessel: { name: `MT Test ${++n}` }, movement: { status: 'anchored', speed_kn: 0, hours_in_status: 5 },
  idling: { is_idle: true, level: 'watch', fuel_kg_per_hour: 100, co2_kg_per_hour: 311, fuel_kg_this_period: 500, co2_kg_this_period: 1557, fuel_kg_per_24h: 2400, co2_kg_per_24h: 7474 },
  speed_reduction: { reference_speed_kn: 13, reduced_speed_kn: 11.7, saving_pct: 19, co2_kg_saved_per_100nm: 9831 },
  record: { emission_records: 0 }, cii: { available: false, reason: 'no reference line' },
});
const ai = () => require('../src/services/aiService');

beforeEach(() => {
  calls = []; replies = [chat(GOOD)];
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-test';
  delete process.env.OPENROUTER_MODEL;
  ai()._resetPause();
  stub();
});
afterEach(() => { https.request = realRequest; });

describe('stage 1: the fast free model', () => {
  test('one request to Nemotron, reasoning off, reply held to a JSON schema', async () => {
    const r = await ai().generateInsights('operation', op());
    assert.equal(calls.length, 1);
    const { opts, body } = calls[0];
    assert.equal(opts.hostname, 'openrouter.ai');
    assert.equal(opts.path, '/api/v1/chat/completions');
    assert.equal(opts.headers.Authorization, 'Bearer sk-or-v1-test');
    assert.deepEqual(body.models, [FAST]);
    assert.equal(body.model, undefined, 'only the models list, so no paid default can slip in');
    assert.deepEqual(body.reasoning, { enabled: false });
    assert.equal(body.response_format.type, 'json_schema');
    assert.equal(body.response_format.json_schema.strict, true);
    assert.deepEqual(body.response_format.json_schema.schema.required, ['insight', 'foresight', 'hindsight']);
    assert.match(body.messages[0].content, /MarineAI/);
    assert.doesNotMatch(body.messages[0].content, /Return ONLY this/, 'the JSON template is replaced by field descriptions');
    assert.match(body.messages[0].content, /- foresight: three immediate actions/);
    assert.equal(r.source, 'openrouter');
    assert.equal(r.model, FAST);
    assert.equal(r.insight, GOOD.insight);
  });

  test('a vessel analysis asks for its actions too', async () => {
    replies = [chat(GOOD_VESSEL)];
    const r = await ai().generateInsights('vessel', vesselFacts());
    assert.deepEqual(calls[0].body.response_format.json_schema.schema.required, ['insight', 'foresight', 'hindsight', 'actions']);
    assert.equal(r.actions.length, 3);
  });
});

describe('stage 2: the free backups', () => {
  for (const [what, first] of [
    ['busy upstream', busy],
    ['an error', { status: 400, body: { error: { message: 'Reasoning is mandatory for this endpoint and cannot be disabled.' } } }],
    ['an empty reply (all thinking)', { status: 200, body: { choices: [{ message: { content: '' }, finish_reason: 'length' }] } }],
    ['labels and no real content', chat({ insight: 'insight:', foresight: 'x', hindsight: 'y' })],
  ]) {
    test(`when the fast model gives ${what}, Gemma then OpenRouter's free router are asked`, async () => {
      replies = [first, chat(GOOD, 'google/gemma-4-31b-it:free')];
      const r = await ai().generateInsights('operation', op());
      assert.equal(calls.length, 2);
      const b = calls[1].body;
      assert.deepEqual(b.models, BACKUPS);
      assert.equal(b.reasoning, undefined, 'backups may need to reason; it is not switched off');
      assert.deepEqual(b.response_format, { type: 'json_object' });
      assert.match(b.messages[0].content, /Return ONLY this exact JSON/);
      assert.equal(r.source, 'openrouter');
      assert.equal(r.model, 'google/gemma-4-31b-it:free');
    });
  }

  test('both stages fail: rule-based advice, marked offline', async () => {
    replies = [busy, { error: 'getaddrinfo ENOTFOUND openrouter.ai' }];
    const r = await ai().generateInsights('operation', op());
    assert.equal(calls.length, 2);
    assert.equal(r.source, 'offline');
    assert.match(r.insight, /^GO for MT A/);
  });
});

describe('free models only', () => {
  test('every model that can answer is free: ":free" ids, or OpenRouter\'s free-only router', () => {
    const { isFreeModel, DEFAULT_MODEL, BACKUP_MODELS } = ai();
    for (const m of [DEFAULT_MODEL, ...BACKUP_MODELS]) assert.ok(isFreeModel(m), m);
    for (const paid of ['anthropic/claude-haiku-5.5', 'google/gemini-3.1-flash-lite', 'openai/gpt-5-mini', 'openrouter/auto', 'google/gemma-4-31b-it', 'x/y:free:extended'])
      assert.ok(!isFreeModel(paid), paid);
  });

  test('every request names only free models', async () => {
    replies = [busy, busy];
    await ai().generateInsights('operation', op());
    for (const c of calls) assert.ok(c.body.models.every(ai().isFreeModel), c.body.models.join());
  });

  test('OPENROUTER_MODEL may choose another free model for stage 1', async () => {
    process.env.OPENROUTER_MODEL = 'google/gemma-4-31b-it:free';
    replies = [busy, chat(GOOD, 'openrouter/free')];
    await ai().generateInsights('operation', op());
    assert.deepEqual(calls[0].body.models, ['google/gemma-4-31b-it:free']);
    assert.deepEqual(calls[1].body.models, ['openrouter/free'], 'not asked twice');
  });

  test('a paid OPENROUTER_MODEL is ignored: the free default is used, nothing paid is sent', async () => {
    process.env.OPENROUTER_MODEL = 'anthropic/claude-haiku-5.5';
    await ai().generateInsights('operation', op());
    assert.deepEqual(calls[0].body.models, [FAST]);
  });
});

describe('the reply', () => {
  test('labels and other fields\' text left inside a field are removed (seen from Nemotron)', async () => {
    replies = [chat({
      insight: 'MT KUDRAT is in an STS operation. Its record shows 13,349 kg of fuel.\\n\\nforesight: ',
      foresight: 'foresight: Continuing at zero speed adds no movement fuel.\\n\\nhindsight: One record is logged.',
      hindsight: 'One emission record is logged, covering 6 operating hours.\\n\\nactions:["Do this"]',
    })];
    const r = await ai().generateInsights('operation', op());
    assert.equal(r.insight, 'MT KUDRAT is in an STS operation. Its record shows 13,349 kg of fuel.');
    assert.equal(r.foresight, 'Continuing at zero speed adds no movement fuel.');
    assert.equal(r.hindsight, 'One emission record is logged, covering 6 operating hours.');
  });

  test('an ordinary "actions:" inside a sentence is kept', () => {
    assert.equal(ai().cleanField('Brief both crews on these actions: 1. Check fenders. 2. Re-check weather.'),
      'Brief both crews on these actions: 1. Check fenders. 2. Re-check weather.');
  });

  test('JSON inside a code fence or a sentence is still read', async () => {
    replies = [chat('Here you go:\n```json\n' + JSON.stringify(GOOD) + '\n```')];
    assert.equal((await ai().generateInsights('operation', op())).hindsight, GOOD.hindsight);
  });

  test('extra keys from the model are not passed on', async () => {
    replies = [chat({ ...GOOD, secret: 'x', html: '<b>' })];
    const r = await ai().generateInsights('operation', op());
    assert.deepEqual(Object.keys(r).sort(), ['foresight', 'hindsight', 'insight', 'model', 'source']);
  });

  test('a vessel analysis without usable actions goes to the backups', async () => {
    replies = [chat({ ...GOOD, actions: ['', 'ok'] }), chat(GOOD_VESSEL, 'openrouter/free')];
    const r = await ai().generateInsights('vessel', vesselFacts());
    assert.equal(calls.length, 2);
    assert.equal(r.model, 'openrouter/free');
  });

  test('without a key nothing is sent and the advice is rule-based', async () => {
    delete process.env.OPENROUTER_API_KEY;
    const out = await ai().generateInsights('operation', op());
    assert.equal(calls.length, 0);
    assert.equal(out.source, 'offline');
  });
});

describe('the key as a host may hold it', () => {
  for (const [what, raw] of [['plain', 'sk-or-v1-abc123'], ['spaces and a line break', '  sk-or-v1-abc123 \n'],
    ['double quotes', '"sk-or-v1-abc123"'], ['single quotes', "'sk-or-v1-abc123'"], ['a Bearer prefix', 'Bearer sk-or-v1-abc123']]) {
    test(`${what}: the clean key is sent`, async () => {
      process.env.OPENROUTER_API_KEY = raw;
      assert.equal(ai().readKey(), 'sk-or-v1-abc123');
      await ai().generateInsights('operation', op());
      assert.equal(calls[0].opts.headers.Authorization, 'Bearer sk-or-v1-abc123');
    });
  }
  test('only spaces or quotes counts as no key', async () => {
    process.env.OPENROUTER_API_KEY = ' "" ';
    const r = await ai().generateInsights('operation', op());
    assert.equal(calls.length, 0);
    assert.match(r.offline_reason, /no OPENROUTER_API_KEY/);
  });
});

describe('why the advice is offline, and the status for admins', () => {
  test('offline advice says why: a refused key', async () => {
    replies = [{ status: 401, body: { error: { message: 'User not found.', code: 401 } } }];
    const r = await ai().generateInsights('operation', op());
    assert.equal(r.source, 'offline');
    assert.equal(r.offline_reason, 'OpenRouter refused the key');
  });

  test('the status shows whether the key arrived and the last error, never the key', async () => {
    process.env.OPENROUTER_API_KEY = ' "sk-or-v1-' + 'ab'.repeat(32) + '" ';
    replies = [busy, { error: 'getaddrinfo ENOTFOUND openrouter.ai' }];
    await ai().generateInsights('operation', op());
    const s = ai().status();
    assert.equal(s.key.set, true);
    assert.equal(s.key.usable, true);
    assert.equal(s.key.looks_like_openrouter_key, true);
    assert.equal(s.key.tidied, true);
    assert.match(s.last_error.message, /ENOTFOUND/);
    assert.ok(!JSON.stringify(s).includes('abab'), 'the key must never appear in the status');
  });

  test('a live test reports the model that answered', async () => {
    const t = await ai().liveTest();
    assert.equal(t.ok, true);
    assert.equal(t.model, FAST);
    assert.deepEqual(ai().status().last_ok.model, FAST);
  });
});

describe('free-model limits (HTTP 429)', () => {
  test('this account\'s limit: no backup request, rule-based advice, and no calls until it resets', async () => {
    replies = [limit(Date.now() + 60 * 60 * 1000), chat(GOOD)];
    assert.equal((await ai().generateInsights('operation', op())).source, 'offline');
    assert.equal(calls.length, 1, 'the limit is the account\'s, so the backups would be refused too');
    assert.equal((await ai().generateInsights('operation', op())).source, 'offline');
    assert.equal(calls.length, 1, 'no request while paused');
  });

  test('the account limit reached at stage 2 also pauses', async () => {
    replies = [busy, limit(Date.now() + 60 * 60 * 1000), chat(GOOD)];
    await ai().generateInsights('operation', op());
    await ai().generateInsights('operation', op());
    assert.equal(calls.length, 2);
  });

  test('every model busy for everyone ("upstream"): waits about a minute, not until the daily reset', async () => {
    replies = [busy, busy, chat(GOOD)];
    const before = Date.now();
    assert.equal((await ai().generateInsights('operation', op())).source, 'offline');
    const realNow = Date.now;
    try {
      Date.now = () => before + 30 * 1000;            // half a minute later: still waiting
      assert.equal((await ai().generateInsights('operation', op())).source, 'offline');
      assert.equal(calls.length, 2);
      Date.now = () => before + 2 * 60 * 1000;        // two minutes later: tries again
      assert.equal((await ai().generateInsights('operation', op())).source, 'openrouter');
      assert.equal(calls.length, 3);
    } finally { Date.now = realNow; }
  });

  test('only the fast model busy: no pause, the backups answer', async () => {
    replies = [busy, chat(GOOD, 'openrouter/free'), chat(GOOD)];
    assert.equal((await ai().generateInsights('operation', op())).source, 'openrouter');
    assert.equal((await ai().generateInsights('operation', op())).source, 'openrouter');
    assert.equal(calls.length, 3);
  });
});

describe('npm run set-ai-key: writing .env', () => {
  const { writeEnv, KEY_RE, MODEL_RE } = require('../scripts/set-ai-key');
  const tmp = () => path.join(os.tmpdir(), `sn-env-${crypto.randomBytes(4).toString('hex')}`);

  test('replaces the Google key with the OpenRouter key and keeps every other line', () => {
    const f = tmp();
    fs.writeFileSync(f, 'PORT=3000\r\nSESSION_SECRET=abc\r\nGOOGLE_AI_KEY=AIzaOld\r\n# a comment\r\nNODE_ENV=development\r\n');
    writeEnv({ OPENROUTER_API_KEY: 'sk-or-v1-new' }, ['GOOGLE_AI_KEY'], f);
    assert.equal(fs.readFileSync(f, 'utf8'), 'PORT=3000\r\nSESSION_SECRET=abc\r\n# a comment\r\nNODE_ENV=development\r\nOPENROUTER_API_KEY=sk-or-v1-new\r\n');
    fs.rmSync(f);
  });

  test('running it again replaces the key in place, once', () => {
    const f = tmp();
    fs.writeFileSync(f, 'OPENROUTER_API_KEY=sk-or-v1-old\nPORT=3000\nOPENROUTER_API_KEY=sk-or-v1-dup\n');
    writeEnv({ OPENROUTER_API_KEY: 'sk-or-v1-new', OPENROUTER_MODEL: 'google/gemma-4-31b-it:free' }, ['GOOGLE_AI_KEY'], f);
    assert.equal(fs.readFileSync(f, 'utf8'), 'OPENROUTER_API_KEY=sk-or-v1-new\nPORT=3000\nOPENROUTER_MODEL=google/gemma-4-31b-it:free\n');
    fs.rmSync(f);
  });

  test('creates .env when there is none', () => {
    const f = tmp();
    writeEnv({ OPENROUTER_API_KEY: 'sk-or-v1-new' }, ['GOOGLE_AI_KEY'], f);
    assert.equal(fs.readFileSync(f, 'utf8'), 'OPENROUTER_API_KEY=sk-or-v1-new\n');
    fs.rmSync(f);
  });

  test('accepts OpenRouter keys and free models only', () => {
    assert.ok(KEY_RE.test('sk-or-v1-' + 'a1'.repeat(32)));
    for (const bad of ['AIzaSyExample000000000000000', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'sk-or-v1-short', 'sk-or-v1-abc def ghi jkl mno pqr']) assert.ok(!KEY_RE.test(bad), bad);
    assert.ok(MODEL_RE.test('google/gemma-4-26b-a4b-it:free'));
    assert.ok(MODEL_RE.test('openrouter/free'));
    for (const bad of ['anthropic/claude-haiku-5.5', 'openai/gpt-5-mini:batch', 'claude-haiku', 'anthropic/', '/x', 'a b/c:free']) assert.ok(!MODEL_RE.test(bad), bad);
  });
});

describe('the badge on the MarineAI card', () => {
  // snModelName runs in the browser; load it from public/js/app.js without the rest of the page script
  const src = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
  const fn = src.slice(src.indexOf('function snModelName'), src.indexOf('function escAI'));
  const snModelName = new Function(`${fn}; return snModelName;`)();
  test('names free models readably', () => {
    assert.equal(snModelName('nvidia/nemotron-3.5-super-vl:free'), 'Nemotron 3.5 Super VL');
    assert.equal(snModelName('google/gemma-4-31b-it:free'), 'Gemma 4 31B');
    assert.equal(snModelName('google/gemma-4-26b-a4b-it:free'), 'Gemma 4 26B A4B');
    assert.equal(snModelName('meta/muse-ember-1.1:free'), 'Muse Ember 1.1');
    assert.equal(snModelName('openrouter/free'), 'Free AI');
    assert.equal(snModelName(''), 'AI');
  });
});
