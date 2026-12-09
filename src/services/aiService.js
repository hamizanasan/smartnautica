'use strict';
const https = require('https');

// MarineAI runs on OpenRouter (https://openrouter.ai), one API for many model providers, using FREE models only.
//   OPENROUTER_API_KEY  required; without it MarineAI gives its rule-based advice
//   OPENROUTER_MODEL    optional; a free model id (ending in ":free", or "openrouter/free"); anything else is ignored
//
// No request may ever be charged. OpenRouter bills at the price of the model that finally answers, and falls back
// along the `models` list when one fails, so EVERY model in the list is free: a paid model is never named.
// openrouter/free is OpenRouter's own router, which picks only among free models.
// Free models are rate-limited (without purchased credits: 20 a minute, 50 a day). When the account's limit is
// reached (HTTP 429), MarineAI gives its rule-based advice and does not call again until the limit resets.
// Separately, a free model's provider can be busy for everyone ("rate-limited upstream"); only if every model is
// busy does MarineAI wait a minute before trying again.
//
// Two stages, both free (tested 2026-12-09):
//   1. fast: Nemotron 3.5 Super with reasoning switched off and the reply held to a JSON schema. ~3-5 s.
//      (With reasoning on, it spends its whole allowance thinking on the longer prompts and writes nothing.)
//      Reasoning-off goes to this one model only: a model whose reasoning is mandatory would fail the request.
//   2. backup, if stage 1 fails or is busy: Gemma 4 31B (its shared free pool at Google is often full), then
//      openrouter/free, which may pick a model that reasons first, so it gets a generous token allowance.
const DEFAULT_MODEL = 'nvidia/nemotron-3.5-super-vl:free';
const BACKUP_MODELS = ['google/gemma-4-31b-it:free', 'openrouter/free'];
const isFreeModel = id => /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+:free$/.test(id) || id === 'openrouter/free';
const FAST_TIMEOUT_MS = 30000;
const BACKUP_TIMEOUT_MS = 45000;
const RATE_LIMIT_PAUSE_MS = 15 * 60 * 1000;   // account limit, when OpenRouter gives no reset time
const BUSY_PAUSE_MS = 60 * 1000;              // every free model's provider busy
// The key as a host's settings page may hold it: spaces, surrounding quotes or a "Bearer " prefix are dropped
const KEY_ENV = 'OPENROUTER_API_KEY';
function readKey() {
  return String(process.env[KEY_ENV] || '').trim().replace(/^(['"])(.*)\1$/s, '$2').trim().replace(/^Bearer\s+/i, '').trim();
}
const hasKey = () => !!readKey();

let _pausedUntil = 0;
// For /api/ai/status: what happened last, without any secret
const _last = { ok: null, error: null };
function noteOk(model) { _last.ok = { at: new Date().toISOString(), model }; }
function noteError(type, err) {
  _last.error = { at: new Date().toISOString(), type, kind: err.kind || 'other', message: String(err.message).slice(0, 300) };
}
// Why the advice shown is rule-based, in a few words (shown on the Offline badge)
function offlineReason() {
  if (!hasKey()) return `no ${KEY_ENV} on the server`;
  if (Date.now() < _pausedUntil) return `paused until ${new Date(_pausedUntil).toISOString().slice(11, 16)} UTC (free-model limit or providers busy)`;
  if (_last.error) return /401|User not found|auth/i.test(_last.error.message) ? 'OpenRouter refused the key' : 'the AI models did not answer';
  return 'the AI models did not answer';
}
function chosenModel() {
  const want = (process.env.OPENROUTER_MODEL || '').trim();
  if (!want) return DEFAULT_MODEL;
  if (isFreeModel(want)) return want;
  if (!chosenModel.warned) { console.warn(`[ai] OPENROUTER_MODEL "${want}" is not a free model; using ${DEFAULT_MODEL} instead`); chosenModel.warned = true; }
  return DEFAULT_MODEL;
}

// ── In-memory cache (1-hour TTL) ─────────────────────────────────────────────
const _cache = new Map();
const CACHE_TTL = 60 * 60 * 1000;

function cacheGet(k) { const e = _cache.get(k); return e && Date.now() - e.t < CACHE_TTL ? e.d : null; }
function cacheSet(k, d) { _cache.set(k, { d, t: Date.now() }); }

function simpleHash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h * 33) ^ s.charCodeAt(i);
  return (h >>> 0).toString(36);
}

// ── Call OpenRouter (OpenAI-compatible chat completions) ─────────────────────
// One request to the given free models. Resolves { text, model } with the model that actually answered; rejects
// with err.kind 'limit' (this account's free limit; err.resetAt), 'busy' (providers busy for everyone) or 'other'.
//   opts.schema       hold the reply to this JSON schema (structured output); otherwise any JSON object
//   opts.noReasoning  switch reasoning off (only for models that allow it)
function callOpenRouter(system, user, opts) {
  const key = readKey();
  const failed = (kind, msg, extra) => Object.assign(new Error(msg), { kind }, extra);
  if (!key) return Promise.reject(failed('other', 'NO_KEY'));

  const models = opts.models;
  if (!models.length || !models.every(isFreeModel)) return Promise.reject(failed('other', 'refusing to call a model that is not free'));
  const request = {
    models,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    max_tokens: opts.maxTokens,   // free models cost nothing per token
    temperature: opts.temp !== undefined ? opts.temp : 0.25,
    response_format: opts.schema
      ? { type: 'json_schema', json_schema: { name: 'marineai_analysis', strict: true, schema: opts.schema } }
      : { type: 'json_object' }
  };
  if (opts.noReasoning) request.reasoning = { enabled: false };
  const body = JSON.stringify(request);

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'openrouter.ai',
      path:     '/api/v1/chat/completions',
      method:   'POST',
      headers: {
        Authorization:    `Bearer ${key}`,
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body),
        'X-Title':        'SmartNautica'
      }
    }, res => {
      let raw = '';
      res.on('data', c => (raw += c));
      res.on('end', () => {
        if (res.statusCode === 429) {
          let meta = {};
          try { meta = (JSON.parse(raw).error || {}).metadata || {}; } catch { /* no details */ }
          if (/^upstream/.test(meta.limit_source || '')) {
            return reject(failed('busy', `OpenRouter 429: ${models.join(', ')} busy upstream`));
          }
          const reset = Number(res.headers && res.headers['x-ratelimit-reset']);
          return reject(failed('limit', 'OpenRouter 429: free-model limit reached', { resetAt: reset > Date.now() ? reset : null }));
        }
        try {
          const parsed = JSON.parse(raw);
          if (parsed.error) return reject(failed('other', `OpenRouter ${res.statusCode}: ${parsed.error.message || 'error'}`));
          // Free only: should a paid model ever answer, say so loudly (it cannot be in the list we send)
          if (parsed.model && !isFreeModel(parsed.model) && !/:free$/.test(parsed.model)) {
            console.warn(`[ai] OpenRouter answered with ${parsed.model}, which is not marked free`);
          }
          const choice = parsed.choices?.[0];
          if (!choice?.message?.content) return reject(failed('other', `OpenRouter returned no text (${choice?.finish_reason || res.statusCode})`));
          resolve({ text: choice.message.content, model: parsed.model || models[0] });
        } catch (e) { reject(failed('other', `OpenRouter ${res.statusCode}: unreadable reply`)); }
      });
    });
    req.setTimeout(opts.timeoutMs, () => req.destroy(failed('other', 'OpenRouter request timed out')));
    req.on('error', err => reject(err.kind ? err : failed('other', err.message)));
    req.write(body);
    req.end();
  });
}

// The JSON object in a model's reply, even if it came wrapped in a code fence or a sentence
function readJson(text) {
  const s = String(text).trim();
  try { return JSON.parse(s); } catch { /* look for the object inside */ }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('No JSON object in the AI reply');
  return JSON.parse(s.slice(a, b + 1));
}

// ── The reply's fields, for the schema (stage 1) and for checking every reply ──
const FIELD_TEXT = {
  general: {
    insight: '2 sentences: the current status and the immediate risk level',
    foresight: '2 sentences: the next 2-3 specific actions the captain must take now, with exact thresholds',
    hindsight: '1-2 sentences: the OCIMF or IMO benchmark this situation maps to',
  },
  operation: {
    insight: 'GO or NO-GO, then one sentence on the most critical condition right now',
    foresight: 'three immediate actions numbered 1. 2. 3., using real thresholds and times',
    hindsight: 'one OCIMF or IMO rule this situation activates and what it requires',
  },
  vessel: {
    insight: '2 sentences: what the vessel is doing now and what it costs in fuel and CO2',
    foresight: '2 sentences: what happens to fuel, CO2 and CII if this continues',
    hindsight: "1-2 sentences: what the vessel's logged record shows, or that none exists",
    actions: '3 to 4 short imperative actions, most urgent first, each with its trigger and quantified benefit from FACTS',
  },
};
function schemaFor(kind) {
  const f = FIELD_TEXT[kind], properties = {};
  for (const [k, description] of Object.entries(f)) {
    properties[k] = k === 'actions' ? { type: 'array', description, items: { type: 'string' } } : { type: 'string', description };
  }
  return { type: 'object', additionalProperties: false, required: Object.keys(f), properties };
}
// The system prompt for a schema-held reply: the JSON template at the end is replaced by plain field descriptions
// (shown a template, the model copied its labels into the text)
function forSchema(system, kind) {
  const cut = system.indexOf('\nReturn ONLY this');
  const head = cut >= 0 ? system.slice(0, cut) : system;
  const lines = Object.entries(FIELD_TEXT[kind]).map(([k, d]) => `- ${k}: ${d}`).join('\n');
  return `${head}\nAnswer in these separate fields. Each field holds only its own text: never write a field's name or a label such as "foresight:" inside a field, and never put one field's text in another.\n${lines}`;
}
// Tidy one field: a leading label, another field's label and text after a line break (as models left them,
// e.g. "...41,568 kg of CO2.\n\nforesight: ..."), and line breaks, real or written as \n
const LABEL_AFTER_BREAK = /(?:\\n|\r?\n)\s*(insight|foresight|hindsight|actions)\s*:/i;
function cleanField(v) {
  let s = String(v == null ? '' : v).trim().replace(/^(insight|foresight|hindsight|actions)\s*:\s*/i, '');
  const m = s.match(LABEL_AFTER_BREAK);
  if (m) s = s.slice(0, m.index);
  return s.replace(/\\n|\r?\n/g, ' ').replace(/\s{2,}/g, ' ').replace(/[\s"',[\]]+$/, '').trim();
}
// The reply as the page shows it, or an error when a part is missing
function shapeReply(kind, parsed, model) {
  const out = {};
  for (const k of ['insight', 'foresight', 'hindsight']) {
    out[k] = cleanField(parsed[k]);
    if (out[k].length < 15) throw new Error(`Incomplete analysis from the AI model (${k})`);
  }
  if (kind === 'vessel') {
    out.actions = (Array.isArray(parsed.actions) ? parsed.actions : []).map(cleanField).filter(a => a.length >= 10).slice(0, 4);
    if (!out.actions.length) throw new Error('Incomplete analysis from the AI model (actions)');
  }
  return { ...out, source: 'openrouter', model };
}

// Ask, in two stages (see the top of this file). Resolves the shaped reply; rejects when neither stage works.
async function ask(kind, system, user, backupTokens) {
  if (Date.now() < _pausedUntil) throw new Error(`AI paused until ${new Date(_pausedUntil).toISOString()}`);
  const first = chosenModel();
  const stop = err => {
    if (err.kind === 'limit') _pausedUntil = Math.min(err.resetAt || Date.now() + RATE_LIMIT_PAUSE_MS, Date.now() + 24 * 3600e3);
    return err;
  };
  let firstErr;
  try {
    const { text, model } = await callOpenRouter(forSchema(system, kind), user,
      { models: [first], schema: schemaFor(kind), noReasoning: true, maxTokens: 1500, temp: 0.2, timeoutMs: FAST_TIMEOUT_MS });
    return shapeReply(kind, readJson(text), model);
  } catch (err) {
    if (err.kind === 'limit') throw stop(err);
    firstErr = err;
  }
  try {
    const { text, model } = await callOpenRouter(system, user,
      { models: BACKUP_MODELS.filter(m => m !== first), maxTokens: backupTokens, temp: 0.2, timeoutMs: BACKUP_TIMEOUT_MS });
    return shapeReply(kind, readJson(text), model);
  } catch (err) {
    if (err.kind === 'limit') stop(err);
    else if (err.kind === 'busy' && firstErr.kind === 'busy') _pausedUntil = Date.now() + BUSY_PAUSE_MS;
    throw new Error(`${firstErr.message}; then ${err.message}`);
  }
}

// ── System prompts ────────────────────────────────────────────────────────────
const SYSTEM = `You are MarineAI, a maritime decision-support analyst for SmartNautica — an STS (Ship-to-Ship) transfer system covering Malaysian waters only (Strait of Malacca, Johor, Sarawak, Labuan and Sabah, including the South China Sea, Sulu Sea and Celebes Sea off Sabah).

Rules:
- IMO CO₂: F=P×0.18×t kg, E=F×EF (HFO 3.114, MDO 3.206, MGO 3.206). CII ratings A–E.
- OCIMF STS limits: wave >2.0 m = suspend; wind >20 kn = caution; wind >30 kn = abort.
- SEA monsoons: NE (Nov–Mar rough), SW (Jun–Sep moderate), inter-monsoon (Apr–May, Oct calm).
- SOLAS/MARPOL Annex VI apply.

Return ONLY this JSON (no markdown, no extra keys):
{"insight":"<2 sentences: current status + immediate risk level>","foresight":"<2 sentences: next 2-3 specific actions the captain must take NOW with exact thresholds>","hindsight":"<1-2 sentences: OCIMF/IMO benchmark this situation maps to>"}`;

const SYSTEM_OP = `You are MarineAI, a real-time STS decision support tool. Give the captain clear, numbered, actionable guidance.

OCIMF hard limits: wave >2.0 m suspend; wind >20 kn caution; wind >30 kn abort; visibility <0.5 NM suspend.
SEA monsoons: NE (Nov–Mar), SW (Jun–Sep), inter-monsoon (Apr–May, Oct).

Return ONLY this exact JSON:
{"insight":"<GO or NO-GO signal + one sentence on the most critical condition right now>","foresight":"<Numbered list of 3 immediate actions: 1. ... 2. ... 3. ... — use real thresholds and times>","hindsight":"<One OCIMF or IMO rule this situation activates and what it requires>"}
No markdown. No explanation outside the JSON.`;

const SYSTEM_VESSEL = `You are MarineAI, a fuel-efficiency and emissions compliance advisor for a ship's captain. You receive FACTS calculated by SmartNautica.

Writing:
- Write plain, natural English that a captain would use. Never mention FACTS, JSON field names, status codes or words such as "escalate level" or "saving pct"; write "STS operation", not "sts_operation".
- Format large numbers with thousands separators, such as 23,328 kg.
- Do not repeat these rules back. Mention safety only where a specific recommendation depends on it.

Rules:
- Use only numbers that appear in FACTS. Never calculate, estimate or invent another figure. Always include units.
- Name the vessel's actual situation. Never give advice that would fit any ship, and do not list measures without saying when to use them.
- When the vessel is moving, describe its burn using movement.estimated_* only, and call those figures estimates.
- CII: never state or imply an A-E rating, because annual distance sailed is not recorded. If cii.available is true, cite indicative_max_speed_kn as a sailing-only guide under the MARPOL Annex VI required CII for cii.year. It excludes idle and port fuel, which worsen the real result. If false, give cii.reason and name the missing data.
- The idling thresholds are SmartNautica's operating thresholds, not IMO or OCIMF limits. Never attribute them to a regulator.
- record.idling_* is idling avoided through just-in-time arrival, not idling that happened.
- record.jit_arrival_* is the estimated saving from slowing down to reach a rendezvous together with the partner vessel, instead of arriving early and waiting.
- If movement.data_warning is present, the first action must be to check the logged status and speed, quoting both values, because the fuel figures depend on them.
- If status is sts_operation, do not advise changing speed or leaving position during the transfer: safety and OCIMF procedures come first. Focus on efficiency after completion.
- If status is maintenance, do not treat the vessel as wastefully idle.
- Safety, port instructions and the master's judgement always override fuel savings. If record.emission_records is 0, say that no emission history is logged yet.

Idle guidance by idling.level. Levels are cumulative, so a higher level includes the steps below it, and idle actions come first:
- normal: state the hourly burn and the point at which to review.
- watch: confirm the reason for waiting and request an updated berth or rendezvous time.
- act: anchor rather than drift where safe, stop the main engine if it is not needed for readiness, and reduce auxiliary load.
- escalate: raise with the operator, renegotiate the arrival or rendezvous time, and record the idle period in the SEEMP.

Other fuel-saving measures to choose from where relevant: reduced speed, just-in-time or virtual arrival, weather routing, trim optimisation, hull and propeller cleaning, and shore power in port where available.

Return ONLY this JSON:
{"insight":"<2 sentences: what the vessel is doing now and what it costs in fuel and CO2>","foresight":"<2 sentences: what happens to fuel, CO2 and CII if this continues>","hindsight":"<1-2 sentences: what the vessel's logged record shows, or that none exists>","actions":["<3 to 4 short imperative actions, most urgent first, each with its trigger and quantified benefit from FACTS>"]}`;

// ── Context builders ──────────────────────────────────────────────────────────
const prompts = {

  emission: d => `Analyze this STS operation CO₂ emission calculation:

Vessel: ${d.vessel_name} | Type: ${d.vessel_type} | Fuel: ${d.fuel_type}
Engine power: ${d.engine_power_kw} kW | Operating hours: ${d.operating_hours} h | Idling hours wasted: ${d.idling_hours || 0} h
Base CO₂: ${d.base_co2_kg} kg | Adjusted CO₂ (with SCF+WCF): ${d.adjusted_co2_kg} kg
CO₂ saved via anti-idling: ${d.co2_saved_kg} kg (${d.savings_pct}% reduction)
Fuel consumed: ${d.adjusted_fuel_kg} kg | SCF: ${d.scf} | WCF: ${d.wcf}
Vessel lifetime total: ${d.vessel_total_co2 || 0} kg CO₂ across all recorded operations

Provide insight, foresight, hindsight as JSON.`,

  operation: d => `STS Op #${d.op_id} — ${d.status.toUpperCase()}
${d.initiator_name} ↔ ${d.partner_name || 'TBD'} | ${d.vessel_type || 'Tanker'} | Cargo: ${d.cargo_type || 'Petroleum'}
Zone: ${d.location_name || 'Custom'} ${d.lat ? `(${parseFloat(d.lat).toFixed(3)}°N, ${parseFloat(d.lng).toFixed(3)}°E)` : ''}
${d.wind_speed != null ? `LIVE WEATHER → Wind: ${d.wind_speed} kn | Wave: ${d.wave_height} m | Vis: ${d.visibility} NM | SS${d.sea_state} | STS: ${d.safe_for_sts ? '✓ GO' : '✗ MARGINAL/NO-GO'}` : 'Weather: loading — assess based on zone and season'}
${d.route_note ? `Routing: ${d.route_note}` : ''}

Provide captain-level decision guidance as JSON.`,

  weather: d => `Analyze overall SEA maritime corridor weather for STS operations:

Date/season: ${d.date} — ${d.season_note}
Total active STS zones assessed: ${d.total_zones}
Zone breakdown: ${d.safe_count} Safe | ${d.caution_count} Caution | ${d.storm_count} Storm Alert

Worst zone: ${d.worst_zone} — Wind ${d.worst_wind} kn, Wave ${d.worst_wave} m, SS ${d.worst_ss}
Best zone: ${d.best_zone} — Wind ${d.best_wind} kn, Wave ${d.best_wave} m

Representative conditions (avg across active zones):
Wind: ${d.avg_wind} kn | Wave height: ${d.avg_wave} m | Visibility: ${d.avg_vis} NM

Provide insight, foresight, hindsight about fleet-wide STS operational safety as JSON.`,

  vessel: d => `FACTS:\n${JSON.stringify(d, null, 1)}`
};

function vesselFallback(d) {
  const n = x => x.toLocaleString('en-US');
  const { vessel, movement, idling, speed_reduction: sr, record, cii } = d;
  const ciiText = cii.available
    ? `Sailing at or below about ${cii.indicative_max_speed_kn} kn keeps CO2 per NM under the ${cii.year} required CII line; idle and port fuel are not included.`
    : `An indicative CII speed is not available: ${cii.reason}.`;

  const actions = [];
  if (movement.data_warning) {
    actions.push(`Check the logged status and speed, because the fuel figures depend on them: ${movement.data_warning}.`);
  }
  if (idling.is_idle && idling.level !== 'normal') {
    actions.push(`Confirm the reason for waiting and request an updated berth or rendezvous time: each hour avoided saves ${n(idling.fuel_kg_per_hour)} kg fuel and ${n(idling.co2_kg_per_hour)} kg CO2.`);
  }
  if (idling.level === 'act' || idling.level === 'escalate') {
    actions.push('Anchor rather than drift where safe, stop the main engine if it is not needed for readiness, and reduce auxiliary load.');
  }
  if (idling.level === 'escalate') {
    actions.push(`Raise the delay with the operator and record this ${n(movement.hours_in_status)} h idle period in the SEEMP.`);
  }
  if (movement.status !== 'sts_operation') {
    actions.push(`When passage allows, reduce from ${sr.reference_speed_kn} to ${sr.reduced_speed_kn} kn: fuel falls about ${sr.saving_pct}% per NM, saving ${n(sr.co2_kg_saved_per_100nm)} kg CO2 per 100 NM.`);
  }
  actions.push('Log each voyage distance so that an actual CII rating can be calculated.');

  return {
    insight: idling.is_idle
      ? `${vessel.name} has been ${movement.status} for ${n(movement.hours_in_status)} h, burning an estimated ${n(idling.fuel_kg_per_hour)} kg fuel and ${n(idling.co2_kg_per_hour)} kg CO2 per hour. Estimated total for this period: ${n(idling.fuel_kg_this_period)} kg fuel and ${n(idling.co2_kg_this_period)} kg CO2.`
      : `${vessel.name} is ${movement.status} at ${movement.speed_kn} kn and has held this status for ${n(movement.hours_in_status)} h.`,
    foresight: `${idling.is_idle ? `Another 24 h idle would add about ${n(idling.fuel_kg_per_24h)} kg fuel and ${n(idling.co2_kg_per_24h)} kg CO2. ` : ''}${ciiText}`,
    hindsight: record.emission_records
      ? `Across ${record.emission_records} logged records, the vessel used ${n(record.fuel_kg)} kg fuel and emitted ${n(record.co2_kg)} kg CO2. Avoided idling saved ${n(record.idling_fuel_avoided_kg)} kg fuel and ${n(record.idling_co2_avoided_kg)} kg CO2.`
      : 'No emission history is logged for this vessel yet.',
    actions: actions.slice(0, 4),
    source: 'offline'
  };
}

// OCIMF GO / CAUTION / NO-GO from the weather numbers the page already has
function operationFallback(d) {
  const vessels = `${d.initiator_name} ↔ ${d.partner_name || 'partner'}`;
  if (d.wind_speed == null || d.wave_height == null) {
    return {
      insight: `Weather for ${vessels} is still loading, so no GO / NO-GO can be given yet.`,
      foresight: '1. Refresh Zone Weather. 2. Confirm wind, wave and visibility on the bridge before approach. 3. Hold in the current phase until both masters agree the sea is within limits.',
      hindsight: 'OCIMF STS Transfer Guide: both masters confirm weather is within agreed limits before each phase.',
      source: 'offline'
    };
  }
  const { stsVerdict, STS_LIMITS: L } = require('../controllers/weatherController');
  const v = stsVerdict({ windSpeed: +d.wind_speed, waveHeight: +d.wave_height, visibility: d.visibility == null ? null : +d.visibility });
  const now = `wind ${d.wind_speed} kn, wave ${d.wave_height} m, visibility ${d.visibility ?? '—'} NM`;
  if (v.level === 'no-go') {
    return {
      insight: `NO-GO for ${vessels}: ${v.reasons.join('; ')}.`,
      foresight: `1. Do not start mooring or transfer; if alongside, stop cargo and prepare to unmoor. 2. Keep a safe separation and re-check the sea every hour. 3. Resume only when wave is ${L.waveNoGo} m or less and wind ${L.windNoGo} kn or less, agreed by both masters.`,
      hindsight: `OCIMF STS Transfer Guide: operations stop when agreed weather limits are exceeded. SmartNautica blocks Mooring and Transfer above ${L.waveNoGo} m wave or ${L.windNoGo} kn wind.`,
      source: 'offline'
    };
  }
  if (v.level === 'caution') {
    return {
      insight: `CAUTION for ${vessels}: ${v.reasons.join('; ')}. Now: ${now}.`,
      foresight: `1. Brief both crews on the abort criteria (wind above ${L.windNoGo} kn or wave above ${L.waveNoGo} m). 2. Double-check fenders and mooring lines for extra load. 3. Re-check weather every 30 min during approach and transfer.`,
      hindsight: `OCIMF STS Transfer Guide: wind above ${L.windCaution} kn calls for extra precautions agreed by both masters.`,
      source: 'offline'
    };
  }
  return {
    insight: `GO for ${vessels}: ${now}, all within OCIMF STS limits.`,
    foresight: `1. Continue the phase checklist with both masters. 2. Re-check weather before Mooring and Transfer. 3. Stop if wave passes ${L.waveNoGo} m or wind passes ${L.windNoGo} kn.`,
    hindsight: 'OCIMF STS Transfer Guide: weather limits are agreed before the operation and checked before each phase.',
    source: 'offline'
  };
}

// ── Rule-based fallback (no API key / offline) ────────────────────────────────
function fallback(type, d) {
  if (type === 'operation') return operationFallback(d);
  if (type === 'emission') {
    const tonnes = (d.adjusted_co2_kg / 1000).toFixed(3);
    return {
      insight: `This operation emitted ${tonnes} tonnes CO₂ using ${d.fuel_type} fuel at ${d.engine_power_kw} kW over ${d.operating_hours} hours. The applied SCF (${(d.scf*100).toFixed(0)}%) and WCF (${(d.wcf*100).toFixed(0)}%) corrections account for sea and weather conditions.`,
      foresight: `Reducing idling by 1 hour at ${d.engine_power_kw} kW would save approximately ${(d.engine_power_kw * 0.18 * 3.114).toFixed(0)} kg CO₂. Consider switching to MGO (EF=3.206) only when mandatory; HFO/MDO optimization via slow steaming yields greater savings.`,
      hindsight: `IMO's 2030 target requires a 40% CO₂ intensity reduction vs 2008 baseline. Anti-idling optimization has already prevented ${((d.co2_saved_kg / (d.adjusted_co2_kg + d.co2_saved_kg)) * 100).toFixed(0)}% of potential emissions in this calculation — a measurable SEEMP contribution.`,
      source: 'offline'
    };
  }
  if (type === 'weather') {
    return {
      insight: `${d.safe_count} of ${d.total_zones} STS zones currently show safe conditions. ${d.storm_count > 0 ? `${d.storm_count} storm alert(s) active — immediate STS suspension advised at affected zones.` : 'No storm alerts active across Malaysian waters.'}`,
      foresight: `${d.season_note}. Monitor the ${d.worst_zone} zone closely — wave heights of ${d.worst_wave} m approach OCIMF advisory limits. Pre-position vessels at sheltered anchorages if conditions deteriorate.`,
      hindsight: `OCIMF guidelines cap STS operations at wave heights > 2.0 m and wind speeds > 20 kn. Current average wave height of ${d.avg_wave} m places the corridor in the ${parseFloat(d.avg_wave) < 1 ? 'safe' : parseFloat(d.avg_wave) < 2 ? 'marginal' : 'adverse'} operational band for this season.`,
      source: 'offline'
    };
  }
  return {
    insight: 'AI analysis is available when OPENROUTER_API_KEY is configured (npm run set-ai-key).',
    foresight: 'MarineAI will provide IMO-grounded emission optimization, OCIMF operational guidance, and SEA monsoon forecasting once the OpenRouter key is set.',
    hindsight: 'Historical benchmarking against CII ratings (A–E), fleet averages, and seasonal baselines will be available with the API key configured.',
    source: 'offline'
  };
}

// ── Public API ────────────────────────────────────────────────────────────────
async function generateInsights(type, data) {
  const cacheKey = simpleHash(type + JSON.stringify(data));
  const cached = cacheGet(cacheKey);
  if (cached) return { ...cached, cached: true };

  const buildPrompt = prompts[type];
  if (!buildPrompt) throw new Error(`Unknown insight type: ${type}`);

  // Out of signal, over the free limit or no key: the rule-based advice still reaches the bridge, with the reason
  const offline = () => ({ ...(type === 'vessel' ? vesselFallback(data) : fallback(type, data)), offline_reason: offlineReason() });
  if (!hasKey()) return offline();
  const isOp = type === 'operation';
  const [kind, system, tokens] = type === 'vessel' ? ['vessel', SYSTEM_VESSEL, 3500]
    : isOp ? ['operation', SYSTEM_OP, 2500] : ['general', SYSTEM, 2500];
  try {
    const result = await ask(kind, system, buildPrompt(data), tokens);
    cacheSet(cacheKey, result);
    noteOk(result.model);
    return result;
  } catch (err) {
    noteError(type, err);
    console.error(`[ai/${type}]`, err.message);
    return offline();
  }
}

// For admins (GET /api/ai/status): is the key there and well-formed, what happened last. Never the key itself.
function status() {
  const raw = process.env[KEY_ENV];
  const key = readKey();
  return {
    key: {
      env_name: KEY_ENV,
      set: raw != null && raw !== '',
      usable: !!key,
      looks_like_openrouter_key: /^sk-or-[A-Za-z0-9_-]{20,}$/.test(key),
      length: key.length,
      tidied: raw != null && raw !== key,   // spaces, quotes or "Bearer " were removed
      other_ai_env_names: Object.keys(process.env).filter(n => /OPENROUTER|GOOGLE_AI|GEMINI/i.test(n) && n !== KEY_ENV),
    },
    models: { fast: chosenModel(), backups: BACKUP_MODELS.filter(m => m !== chosenModel()) },
    paused_until: Date.now() < _pausedUntil ? new Date(_pausedUntil).toISOString() : null,
    last_ok: _last.ok,
    last_error: _last.error,
    ready: hasKey() && Date.now() >= _pausedUntil,   // a request would be sent now
  };
}
// One small live request, for the status page's ?test=1 (a free request)
async function liveTest() {
  if (!hasKey()) return { ok: false, error: `no ${KEY_ENV} on the server` };
  const t = Date.now();
  try {
    const r = await ask('operation', SYSTEM_OP, 'STS Op #0 TEST — planned. MT A ↔ MT B. LIVE WEATHER → Wind: 12 kn | Wave: 0.8 m | Vis: 8 NM | STS: ✓ GO', 1200);
    noteOk(r.model);
    return { ok: true, model: r.model, ms: Date.now() - t };
  } catch (err) {
    noteError('test', err);
    return { ok: false, error: String(err.message).slice(0, 300), ms: Date.now() - t };
  }
}

module.exports = { generateInsights, isFreeModel, DEFAULT_MODEL, BACKUP_MODELS, cleanField, status, liveTest, readKey,
  _resetPause: () => { _pausedUntil = 0; _last.ok = null; _last.error = null; } };
