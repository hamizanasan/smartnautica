'use strict';
// Saves an OpenRouter API key for MarineAI in .env, replacing the old Google (Gemini) key.
//
//   npm run set-ai-key                                          paste the key when asked (it is not shown)
//   npm run set-ai-key -- --model google/gemma-4-26b-a4b-it:free  also choose the model: FREE models only
//
// The key is checked with OpenRouter before anything is written; an invalid key is not saved. Then one small test
// request goes to the free models (it costs nothing) to show MarineAI will work. Other lines in .env are kept as
// they are. The key is never printed: only its last four characters, to tell keys apart.
const fs = require('fs');
const path = require('path');
const https = require('https');
const { isFreeModel, DEFAULT_MODEL, BACKUP_MODELS } = require('../src/services/aiService');

const ENV_FILE = path.join(__dirname, '..', '.env');
const KEY_RE = /^sk-or-[A-Za-z0-9_-]{20,}$/;
const MODEL_RE = { test: isFreeModel };   // only free models may be chosen

const args = process.argv.slice(2);
const modelArg = (() => { const i = args.indexOf('--model'); return i >= 0 ? String(args[i + 1] || '') : null; })();

const fail = msg => { console.error(`\n✖ ${msg}`); process.exit(1); };
const masked = k => `sk-or-…${k.slice(-4)}`;

// Read the key without echoing it; also accepts a piped key (echo %KEY% | npm run set-ai-key)
function askHidden(prompt) {
  return new Promise(resolve => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let all = '';
      stdin.setEncoding('utf8');
      stdin.on('data', c => { all += c; });
      stdin.on('end', () => resolve(all));
      return;
    }
    process.stdout.write(prompt);
    let value = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const done = () => { stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData); process.stdout.write('\n'); resolve(value); };
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }   // Ctrl+C
        if (ch === '\u007f' || ch === '\b') { value = value.slice(0, -1); continue; }
        if (ch >= ' ') value += ch;
      }
      process.stdout.write(`\r${prompt}${value ? `(${value.length} characters, hidden)` : ''}\x1b[K`);
    };
    stdin.on('data', onData);
  });
}

// Ask OpenRouter about the key: { ok, status, label, remaining } — costs nothing
function checkKey(key) {
  return new Promise(resolve => {
    const req = https.request({ hostname: 'openrouter.ai', path: '/api/v1/key', method: 'GET',
      headers: { Authorization: `Bearer ${key}`, 'X-Title': 'SmartNautica' } }, res => {
      let raw = '';
      res.on('data', c => (raw += c));
      res.on('end', () => {
        let d = null;
        try { d = JSON.parse(raw).data; } catch { /* not JSON */ }
        resolve({ ok: res.statusCode === 200 && !!d, status: res.statusCode,
          label: d && d.label, remaining: d && d.limit_remaining != null ? d.limit_remaining : null });
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error('timed out')));
    req.on('error', err => resolve({ ok: false, status: 0, error: err.message }));
    req.end();
  });
}

// One tiny request to the free models MarineAI will use: { ok, status, model, message }. Free: nothing is charged.
function testFreeModels(key, model) {
  const body = JSON.stringify({
    models: [model, ...BACKUP_MODELS.filter(m => m !== model)],
    messages: [{ role: 'user', content: 'Reply with the JSON {"ok":true} and nothing else.' }],
    max_tokens: 1500, temperature: 0, response_format: { type: 'json_object' },
  });
  return new Promise(resolve => {
    const req = https.request({ hostname: 'openrouter.ai', path: '/api/v1/chat/completions', method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Title': 'SmartNautica' } }, res => {
      let raw = '';
      res.on('data', c => (raw += c));
      res.on('end', () => {
        let d = {};
        try { d = JSON.parse(raw); } catch { /* not JSON */ }
        const text = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
        resolve({ ok: res.statusCode === 200 && !!text, status: res.statusCode, model: d.model,
          message: (d.error && d.error.message) || (text ? '' : 'empty reply') });
      });
    });
    req.setTimeout(30000, () => req.destroy(new Error('timed out')));
    req.on('error', err => resolve({ ok: false, status: 0, message: err.message }));
    req.write(body);
    req.end();
  });
}

// Set NAME=value in the env file (replacing any existing line), and drop the lines for names in `remove`
function writeEnv(set, remove, file = ENV_FILE) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const nameOf = line => (line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/) || [])[1];
  const lines = text ? text.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const done = new Set();
  const out = [];
  for (const line of lines) {
    const name = nameOf(line);
    if (name && remove.includes(name)) continue;
    if (name && name in set) { if (!done.has(name)) out.push(`${name}=${set[name]}`); done.add(name); continue; }
    out.push(line);
  }
  for (const [name, value] of Object.entries(set)) if (!done.has(name)) out.push(`${name}=${value}`);
  fs.writeFileSync(file, out.join(eol) + eol, { mode: 0o600 });
}

async function main() {
  if (modelArg !== null && !MODEL_RE.test(modelArg)) {
    fail(`"${modelArg}" is not a free model. MarineAI uses free models only: choose an id ending in ":free" `
      + `(see https://openrouter.ai/models?max_price=0), for example ${DEFAULT_MODEL}.`);
  }
  console.log('MarineAI: OpenRouter API key');
  console.log('Create one at https://openrouter.ai/keys, then paste it here. It will not be shown.\n');
  const key = (await askHidden('OpenRouter key: ')).trim().replace(/^["']|["']$/g, '');
  if (!key) fail('No key entered. Nothing was changed.');
  if (!KEY_RE.test(key)) fail('That does not look like an OpenRouter key (they start with "sk-or-"). Nothing was changed.');

  process.stdout.write(`Checking ${masked(key)} with OpenRouter… `);
  const check = await checkKey(key);
  if (check.status === 401 || check.status === 403) { console.log(''); fail('OpenRouter refused this key. Check that you copied all of it. Nothing was changed.'); }
  if (!check.ok) {
    console.log(`could not check it (${check.error || `HTTP ${check.status}`}). Saving it anyway; MarineAI will report if it fails.`);
  } else {
    const credit = check.remaining != null ? `, ${Number(check.remaining).toFixed(2)} credit left on its limit` : '';
    console.log(`valid${check.label ? ` (${check.label})` : ''}${credit}.`);
  }

  const set = { OPENROUTER_API_KEY: key };
  if (modelArg) set.OPENROUTER_MODEL = modelArg;
  const hadGoogle = fs.existsSync(ENV_FILE) && /^\s*GOOGLE_AI_KEY\s*=/m.test(fs.readFileSync(ENV_FILE, 'utf8'));
  writeEnv(set, ['GOOGLE_AI_KEY']);

  console.log(`\n✔ Saved OPENROUTER_API_KEY (${masked(key)}) in .env${modelArg ? ` and OPENROUTER_MODEL=${modelArg}` : ''}.`);
  if (hadGoogle) console.log('✔ Removed GOOGLE_AI_KEY from .env (it is no longer used). You can delete the key in Google AI Studio.');

  const model = modelArg || DEFAULT_MODEL;
  process.stdout.write(`\nTesting the free models (${model} first; free, nothing is charged)… `);
  const t = await testFreeModels(key, model);
  if (t.ok) {
    console.log(`working: ${t.model || model} answered.`);
  } else if (t.status === 429) {
    console.log('\n  The free-model limit is used up for now (without purchased credits: 50 requests a day).');
    console.log('  MarineAI gives its rule-based advice until the limit resets.');
  } else if (/data policy|privacy|training|No endpoints/i.test(t.message)) {
    console.log('\n  OpenRouter blocked the free models because of your privacy settings.');
    console.log('  Open https://openrouter.ai/settings/privacy and allow free models (the free-endpoint setting), then try again.');
  } else {
    console.log(`\n  The test request did not work (${t.status ? `HTTP ${t.status}` : 'no connection'}${t.message ? `: ${t.message}` : ''}).`);
    console.log('  The key is saved; until this works, MarineAI gives its rule-based advice.');
  }
  console.log('\nNext:');
  console.log('  • Restart the server (stop it, then npm start) so it reads the new key.');
  console.log('  • For the live site, add OPENROUTER_API_KEY in Vercel → Project → Settings → Environment Variables,');
  console.log('    remove GOOGLE_AI_KEY there, and redeploy.');
}

if (require.main === module) main();
module.exports = { writeEnv, KEY_RE, MODEL_RE };
