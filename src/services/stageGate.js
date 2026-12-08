'use strict';
// STS stage gate: whether an in-progress operation may advance to its next stage, and if not, why.
//
// One evaluation serves three places, so they can never disagree:
//   - the Advance button (enabled state, the reason shown on it, and the progress inside it),
//   - the advance API, which refuses whenever the gate is closed,
//   - the stage record written when a stage completes (its outputs).
// The database adds a last line of defence: a trigger refuses any stage change that skips a stage or
// leaves one without a recorded completion (see models/database.js, sts_stage_gate).
const db = require('../models/database');
const { PHASES } = require('./rendezvousService');

const MAX_CARGO_MT = 600000;

// Required inputs per stage: what the masters must record before the stage can be completed.
// Each validator returns an error message, or null when the value is acceptable.
const num = v => (v === '' || v == null ? NaN : Number(v));
const STAGE_INPUTS = {
  pre_approach: [],
  approach: [
    { field: 'fender_side', label: 'Fendered side (initiating vessel)', short: 'fendered side', type: 'select', options: ['Port', 'Starboard'],
      validate: v => (['Port', 'Starboard'].includes(v) ? null : 'Choose Port or Starboard.') },
    { field: 'approach_speed_kn', label: 'Approach speed (kn)', short: 'approach speed', type: 'number', min: 0, max: 4, step: 0.1,
      validate: v => { const n = num(v); return !Number.isFinite(n) || n < 0 ? 'Enter the speed in knots.' : n >= 4 ? 'Approach speed must be below 4 kn before mooring.' : null; } },
  ],
  mooring: [
    { field: 'mooring_lines', label: 'Mooring lines secured', short: 'mooring lines secured', type: 'number', min: 6, max: 24, step: 1,
      validate: v => { const n = num(v); return !Number.isInteger(n) ? 'Enter a whole number of lines.' : n < 6 ? 'At least 6 lines: 2 head, 2 stern and 2 spring.' : n > 24 ? 'More than 24 lines is not plausible; check the count.' : null; } },
  ],
  transfer: [
    { field: 'transferred_mt', label: 'Cargo transferred (MT)', short: 'cargo transferred', type: 'number', min: 0, step: 1,
      validate: (v, op) => {
        const n = num(v), cap = op.cargo_volume_mt ? op.cargo_volume_mt * 1.05 : MAX_CARGO_MT;
        if (!Number.isFinite(n) || n <= 0) return 'Enter the quantity transferred, more than 0 MT.';
        if (n > cap) return op.cargo_volume_mt ? `More than 5% over the planned ${Number(op.cargo_volume_mt).toLocaleString('en-US')} MT; check the figure.` : `At most ${MAX_CARGO_MT.toLocaleString('en-US')} MT.`;
        return null;
      } },
  ],
  departure: [
    { field: 'separation_nm', label: 'Separation distance (NM)', short: 'separation distance', type: 'number', min: 0, max: 20, step: 0.1,
      validate: v => { const n = num(v); return !Number.isFinite(n) || n < 0 ? 'Enter the distance in NM.' : n <= 0.5 ? 'Safe separation is more than 0.5 NM.' : n > 20 ? 'Over 20 NM: record the separation when it was achieved.' : null; } },
  ],
};
// Entering these stages needs the live sea at the rendezvous inside the OCIMF limits (the weather sign-off)
const WEATHER_GATED = new Set(['mooring', 'transfer']);

const IDS = PHASES.map(p => p.id);
const phaseOf = id => PHASES.find(p => p.id === id);
const labelOf = id => (phaseOf(id) || { label: id }).label;

const q = {
  op: db.prepare('SELECT * FROM sts_operations WHERE id = ?'),
  checklist: db.prepare(`SELECT c.item, c.checked_at, u.username AS checked_by, u.role
    FROM sts_checklist c JOIN users u ON u.id = c.checked_by WHERE c.operation_id = ? AND c.phase = ? ORDER BY c.item`),
  inputs: db.prepare(`SELECT i.field, i.value, i.entered_at, u.username AS entered_by
    FROM sts_stage_inputs i JOIN users u ON u.id = i.entered_by WHERE i.operation_id = ? AND i.phase = ?`),
  setInput: db.prepare(`INSERT INTO sts_stage_inputs (operation_id, phase, field, value, entered_by) VALUES (?,?,?,?,?)
    ON CONFLICT(operation_id, phase, field) DO UPDATE SET value = excluded.value, entered_by = excluded.entered_by, entered_at = CURRENT_TIMESTAMP`),
  clearInput: db.prepare('DELETE FROM sts_stage_inputs WHERE operation_id = ? AND phase = ? AND field = ?'),
  logged: db.prepare('SELECT phase FROM sts_stage_log WHERE operation_id = ?'),
  log: db.prepare('INSERT OR IGNORE INTO sts_stage_log (operation_id, phase, outputs, completed_by) VALUES (?,?,?,?)'),
  legs: db.prepare(`SELECT depart_ms, arrive_ms FROM route_optimizations
    WHERE operation_id = ? AND is_active = 1 AND route_kind IN ('planned','alternative')`),
};

class GateError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}

// Validate and store one required input for the current stage; '' clears it
function setInput(op, phase, field, rawValue, userId) {
  if (phase !== op.rdv_phase) throw new GateError('The stage has changed. Reload the page.');
  const def = (STAGE_INPUTS[phase] || []).find(d => d.field === field);
  if (!def) throw new GateError('Unknown input for this stage', 400);
  const value = String(rawValue == null ? '' : rawValue).trim().slice(0, 40);
  if (!value) { q.clearInput.run(op.id, phase, field); return null; }
  const error = def.validate(value, op);
  if (error) throw new GateError(`${def.label}: ${error}`, 422);
  q.setInput.run(op.id, phase, field, value, userId);
  return value;
}

// The weather sign-off: live weather at the rendezvous against the OCIMF limits.
// Only measured conditions can block, as before; the seasonal simulation is a guess.
async function weatherCheck(op, getWeather, stsVerdict) {
  const lat = op.rdv_calc_lat ?? op.rendezvous_lat, lng = op.rdv_calc_lng ?? op.rendezvous_lng;
  if (lat == null || lng == null || !getWeather) return { checked: false, ok: true, text: 'No rendezvous position to check the weather at.' };
  const w = await getWeather(lat, lng);
  const v = stsVerdict(w);
  return {
    checked: true, ok: !(v.level === 'no-go' && w.source === 'live'),
    level: v.level, source: w.source, reasons: v.reasons, lat, lng,
    wind_kn: w.windSpeed, wave_m: w.waveHeight, visibility_nm: w.visibility, raw: w,
    text: v.level === 'go' ? 'Within OCIMF limits' : `${v.level === 'no-go' ? 'Over' : 'Near'} OCIMF limits: ${v.reasons.join('; ')}`
      + (w.source === 'live' ? '' : ' (seasonal estimate, not measured)'),
  };
}

// Full gate state for the operation. weather: { getWeather, stsVerdict } to run the weather sign-off.
async function evaluate(opId, { role = null, weather = null, now = Date.now() } = {}) {
  const op = q.op.get(opId);
  if (!op) throw new GateError('Operation not found', 404);
  const idx = IDS.indexOf(op.rdv_phase);
  const phase = idx >= 0 ? PHASES[idx] : null;
  const next = idx >= 0 ? (IDS[idx + 1] || 'complete') : null;
  const reasons = [];
  // target: what on the page the reason is about, so the page can take the master straight to it
  const add = (code, short, text, target = null) => reasons.push({ code, short, text, target });

  // Checklist and inputs of the current stage
  const rows = phase ? q.checklist.all(op.id, phase.id) : [];
  const ticked = new Set(rows.map(r => r.item));
  const missing = phase ? phase.checklist.filter((_, i) => !ticked.has(i)) : [];
  const stored = Object.fromEntries((phase ? q.inputs.all(op.id, phase.id) : []).map(r => [r.field, r]));
  const inputs = (phase ? STAGE_INPUTS[phase.id] || [] : []).map(d => {
    const s = stored[d.field];
    const error = s ? d.validate(s.value, op) : null;
    return { field: d.field, label: d.label, short: d.short, type: d.type, options: d.options, min: d.min, max: d.max, step: d.step,
      value: s ? s.value : '', entered_by: s ? s.entered_by : null, entered_at: s ? s.entered_at : null, valid: !!s && !error, error };
  });

  // Transit: the pre-approach stage completes when both vessels reach the rendezvous point
  const legs = q.legs.all(op.id);
  const transit = op.rdv_phase === 'pre_approach' && legs.length >= 2;
  const transitFrac = transit ? Math.min(...legs.map(l => {
    const span = l.arrive_ms - l.depart_ms;
    return span > 0 ? Math.min(1, Math.max(0, ((op.paused_at || now) - l.depart_ms) / span)) : 1;
  })) : 0;

  // Prior stages must each have a recorded completion
  const logged = new Set(q.logged.all(op.id).map(r => r.phase));
  const priorMissing = idx > 0 ? IDS.slice(0, idx).filter(p => !logged.has(p)) : [];

  // Blocking conditions, most fundamental first; the first one is what the button shows
  if (['cancelled', 'completed'].includes(op.status) || op.rdv_phase === 'complete') add('closed', 'Operation closed', `The operation is ${op.status}.`);
  else if (!phase) add('not_started', 'Rendezvous not started', 'Plan the sea routes and start the rendezvous first.');
  else if (op.paused_at != null) add('paused', 'Stopped by admin', 'An admin has stopped this operation. It must be resumed before any stage can advance.');
  else if (role === 'crew') add('role', 'Masters only', 'Only the masters of the two vessels or an admin can advance the stage.');
  // Crew are view-only, but still see what the stage is waiting for
  if (phase && !reasons.some(r => r.code !== 'role')) {
    if (transit) {
      add('in_transit', 'Vessels under way', `The vessels are still under way (${Math.round(transitFrac * 100)}% of the passage). This stage completes when both reach the rendezvous point.`);
    }
    if (priorMissing.length) {
      add('prior', `${labelOf(priorMissing[0])} not signed off`, `The ${priorMissing.map(labelOf).join(', ')} stage${priorMissing.length > 1 ? 's have' : ' has'} no recorded completion.`, { type: 'log' });
    }
    if (!transit && missing.length) {
      const firstOpen = phase.checklist.findIndex((_, i) => !ticked.has(i));
      add('checklist', `${missing.length} checklist item${missing.length > 1 ? 's' : ''} left`,
        `Tick every ${phase.label} checklist item first. Still open: ${missing[0]}${missing.length > 1 ? ` (and ${missing.length - 1} more)` : ''}.`,
        { type: 'checklist', item: firstOpen });
    }
    if (!transit) {
      inputs.filter(i => !i.valid).forEach(i => add('input', i.value ? `Fix ${i.short}` : `Enter ${i.short}`,
        i.value ? `${i.label}: ${i.error}` : `Required input missing: ${i.label}.`, { type: 'input', field: i.field }));
    }
  }

  // Weather sign-off for the next stage, once everything on board is ready (it needs a network call).
  // A crew member's view-only status does not hold it back, so everyone sees the same progress.
  let wx = { required: !!next && WEATHER_GATED.has(next), checked: false, ok: true, text: null };
  if (wx.required && !reasons.some(r => r.code !== 'role') && weather) {
    try {
      wx = { required: true, ...(await weatherCheck(op, weather.getWeather, weather.stsVerdict)) };
    } catch (err) {
      wx = { required: true, checked: false, ok: false, text: `Weather could not be checked: ${err.message}` };
    }
    if (!wx.ok) add('weather', 'Weather check failed', `Weather sign-off for ${labelOf(next)}: ${wx.text}. Hold in ${phase.label} and re-check later.`, { type: 'weather' });
  }

  // Progress: each stage is one fifth; inside a stage, the share of its gate already met
  const parts = phase ? phase.checklist.length + inputs.length + (wx.required ? 1 : 0) : 0;
  const met = phase ? phase.checklist.length - missing.length + inputs.filter(i => i.valid).length + (wx.required && wx.checked && wx.ok ? 1 : 0) : 0;
  const stageFrac = op.rdv_phase === 'complete' ? 1 : transit ? transitFrac : parts ? met / parts : 0;
  const overall = op.rdv_phase === 'complete' ? 1 : idx < 0 ? 0 : (idx + stageFrac) / IDS.length;

  const { raw, ...weatherOut } = wx;
  return {
    op_id: op.id, phase: op.rdv_phase, phase_label: phase ? phase.label : null, stage_index: idx, stages: IDS.length,
    next, next_label: next === 'complete' ? 'Complete' : next ? labelOf(next) : null,
    can_advance: reasons.length === 0, reasons,
    checklist: { done: phase ? phase.checklist.length - missing.length : 0, total: phase ? phase.checklist.length : 0, rows },
    inputs, weather: weatherOut, transit,
    progress: { overall: +overall.toFixed(4), stage: +stageFrac.toFixed(4) },
    _weatherRaw: raw || null,
  };
}

// Record the stage's outputs and move to the next stage, in one transaction. Call only with an open gate.
function completeStage(gate, userId, onComplete) {
  const op = q.op.get(gate.op_id);
  if (op.rdv_phase !== gate.phase) throw new GateError('The stage changed while you were advancing. Reload the page.');
  const outputs = {
    inputs: Object.fromEntries(gate.inputs.map(i => [i.field, { value: i.value, by: i.entered_by, at: i.entered_at }])),
    checklist: gate.checklist.rows.map(r => ({ item: r.item, text: phaseOf(gate.phase).checklist[r.item], by: r.checked_by, at: r.checked_at })),
    weather: gate.weather.required ? { level: gate.weather.level, source: gate.weather.source, wind_kn: gate.weather.wind_kn, wave_m: gate.weather.wave_m, visibility_nm: gate.weather.visibility_nm } : null,
    stage_started: op.rdv_phase_started,
  };
  try {
    db.transaction(() => {
      q.log.run(op.id, gate.phase, JSON.stringify(outputs), userId || null);
      if (gate.next === 'complete') {
        db.prepare(`UPDATE sts_operations SET rdv_phase = 'complete', status = 'completed', end_time = datetime('now') WHERE id = ?`).run(op.id);
        if (onComplete) onComplete(op);
      } else {
        db.prepare(`UPDATE sts_operations SET rdv_phase = ?, rdv_phase_started = datetime('now') WHERE id = ?`).run(gate.next, op.id);
      }
    })();
  } catch (err) {
    // The database trigger refused the change (sts_stage_gate): report it like any other closed gate
    if (/STAGE_GATE/.test(err.message)) throw new GateError(err.message.replace(/^.*STAGE_GATE:\s*/, 'Stage gate: '));
    throw err;
  }
  return outputs;
}

// The pre-approach stage completes on arrival, not by hand; its record holds where and when both arrived
function recordArrival(op, positions) {
  q.log.run(op.id, 'pre_approach', JSON.stringify({ arrived: true, positions, rendezvous: [op.rdv_calc_lat, op.rdv_calc_lng] }), null);
}

// Stage records of an operation, oldest first, for the page and reports
const stageLog = opId => db.prepare(`SELECT l.phase, l.outputs, l.completed_at, u.username AS completed_by
  FROM sts_stage_log l LEFT JOIN users u ON u.id = l.completed_by WHERE l.operation_id = ?`).all(opId)
  .sort((a, b) => IDS.indexOf(a.phase) - IDS.indexOf(b.phase))
  .map(r => ({ ...r, label: labelOf(r.phase), outputs: JSON.parse(r.outputs) }));

// The public shape of a gate (drops the raw weather used for the weather log)
const publicGate = g => { const { _weatherRaw, ...rest } = g; return rest; };

module.exports = { STAGE_INPUTS, WEATHER_GATED, GateError, evaluate, setInput, completeStage, recordArrival, stageLog, publicGate };
