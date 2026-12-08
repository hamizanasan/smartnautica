const db = require('../models/database');
const access = require('../services/access');
const chartData = require('../services/chartData');
const { execSync } = require('child_process');
const path = require('path');

// IMO carbon factors Cf (t CO2 / t fuel), MEPC.364(79): MDO and MGO are both distillates (ISO 8217 DMX–DMB)
const EF = { HFO: 3.114, MDO: 3.206, MGO: 3.206 };
const SFOC = 0.18;

function runPythonCalc(params) {
  try {
    const pyPath = path.join(__dirname, '../../python/co2_calculator.py');
    const arg = JSON.stringify(params).replace(/"/g, '\\"');
    const output = execSync(`python "${pyPath}" "${arg}"`, { timeout: 10000 }).toString();
    return JSON.parse(output);
  } catch {
    // JS fallback if Python unavailable
    const ef = EF[params.fuel_type] || EF.HFO;
    const baseFuel = params.engine_power_kw * SFOC * params.operating_hours;
    const adjFuel = baseFuel * (1 + params.scf + params.wcf);
    const baseCo2 = baseFuel * ef;
    const adjCo2 = adjFuel * ef;
    const idlePower = params.engine_power_kw * 0.30;
    const idleFuel = idlePower * SFOC * params.idling_hours;
    const idleCo2 = idleFuel * ef;
    return {
      fuel_type: params.fuel_type,
      emission_factor: ef,
      engine_power_kw: params.engine_power_kw,
      operating_hours: params.operating_hours,
      sfoc: SFOC,
      scf: params.scf,
      wcf: params.wcf,
      base_fuel_kg: +baseFuel.toFixed(2),
      adjusted_fuel_kg: +adjFuel.toFixed(2),
      base_co2_kg: +baseCo2.toFixed(2),
      adjusted_co2_kg: +adjCo2.toFixed(2),
      idling_hours: params.idling_hours,
      idling_co2_kg: +idleCo2.toFixed(2),
      co2_saved_kg: +idleCo2.toFixed(2),
      co2_saved_tonnes: +(idleCo2 / 1000).toFixed(4),
      fuel_penalty_kg: +(adjFuel - baseFuel).toFixed(2),
      correction_multiplier: +(1 + params.scf + params.wcf).toFixed(4)
    };
  }
}

// Speed correction by operation type, weather correction by Douglas sea state 0–9
const SCF_MAP = { open_sea: 0.02, sts_passing: 0.03, port_vicinity: 0.05, narrow_channel: 0.07 };
const WCF_BY_SEA_STATE = [0, 0, 0.01, 0.01, 0.02, 0.03, 0.06, 0.10, 0.10, 0.10];
const MAX_HOURS = 720;   // one 30-day record

// Vessels the user may log for: a captain's own, or the vessel a crew member serves on
function scopedVessels(req) {
  const f = access.vesselFilter('id', req.session.userId, req.session.userRole);
  return db.prepare(`SELECT * FROM vessels WHERE ${f.sql} ORDER BY name`).all(...f.params);
}
function scopedOperations(req) {
  const a = access.vesselFilter('s.initiator_vessel_id', req.session.userId, req.session.userRole);
  const b = access.vesselFilter('s.partner_vessel_id', req.session.userId, req.session.userRole);
  return db.prepare(`
    SELECT s.id, s.status, s.initiator_vessel_id, s.partner_vessel_id, v.name as vessel_name, v2.name as partner_name, s.created_at
    FROM sts_operations s JOIN vessels v ON v.id = s.initiator_vessel_id LEFT JOIN vessels v2 ON v2.id = s.partner_vessel_id
    WHERE ${a.sql} OR ${b.sql} ORDER BY s.created_at DESC LIMIT 20
  `).all(...a.params, ...b.params);
}

function validateCalc(f, vessels, operations) {
  const errors = {};
  const vessel = vessels.find(v => String(v.id) === f.vessel_id);
  if (!vessel) errors.vessel_id = 'Choose one of your vessels.';
  const hours = Number(f.operating_hours);
  if (f.operating_hours === '') errors.operating_hours = 'Enter the operating hours.';
  else if (!Number.isFinite(hours) || hours < 0.1 || hours > MAX_HOURS) errors.operating_hours = `Operating hours must be 0.1 to ${MAX_HOURS} h (one record covers at most 30 days).`;
  const idle = f.idling_hours === '' ? 0 : Number(f.idling_hours);
  if (!Number.isFinite(idle) || idle < 0) errors.idling_hours = 'Idling hours must be 0 or more.';
  else if (!errors.operating_hours && idle > hours) errors.idling_hours = `Idling hours cannot be more than the ${hours} operating hours.`;
  if (!(f.operation_type in SCF_MAP)) errors.operation_type = 'Choose an operation type from the list.';
  const ss = Number(f.sea_state);
  if (!Number.isInteger(ss) || ss < 0 || ss > 9) errors.sea_state = 'Sea state must be 0 to 9.';
  if (f.operation_id) {
    const op = operations.find(o => String(o.id) === f.operation_id);
    if (!op) errors.operation_id = 'Choose one of your operations.';
    else if (vessel && op.initiator_vessel_id !== vessel.id && op.partner_vessel_id !== vessel.id) {
      errors.operation_id = `${vessel.name} is not part of operation #${op.id}.`;
    }
  }
  return { errors, vessel, hours, idle, ss };
}

function renderCalc(req, res, extra = {}, status = 200) {
  const errors = extra.errors || {};
  const count = Object.keys(errors).length;
  res.status(status).render('emissions/calculator', {
    title: 'CO₂ Emission Calculator — SmartNautica',
    vessels: scopedVessels(req), operations: scopedOperations(req),
    result: null, formData: null, errors,
    error: count ? `${count} field${count > 1 ? 's need' : ' needs'} fixing before the emissions can be calculated.` : null,
    ...extra,
    user: res.locals.user
  });
}

const emissionController = {
  showCalculator(req, res) {
    renderCalc(req, res, req.query.operation ? { formData: { operation_id: String(req.query.operation) } } : {});
  },

  calculate(req, res) {
    const f = {};
    ['vessel_id', 'operating_hours', 'idling_hours', 'operation_type', 'sea_state', 'operation_id']
      .forEach(k => { f[k] = req.body[k] == null ? '' : String(req.body[k]).trim(); });
    const { errors, vessel, hours, idle, ss } = validateCalc(f, scopedVessels(req), scopedOperations(req));
    if (Object.keys(errors).length) return renderCalc(req, res, { errors, formData: f }, 422);
    const { operation_id } = f;

    const scf = SCF_MAP[f.operation_type];
    const wcf = WCF_BY_SEA_STATE[ss];

    const params = {
      engine_power_kw: vessel.engine_power_kw,
      operating_hours: hours,
      fuel_type: vessel.fuel_type,
      sfoc: vessel.sfoc || SFOC,
      scf,
      wcf,
      idling_hours: idle
    };

    const result = runPythonCalc(params);

    // Persist to DB
    const saved = db.prepare(`
      INSERT INTO emission_metrics
        (vessel_id, operation_id, engine_power_kw, operating_hours, fuel_consumed_kg,
         emission_factor, scf, wcf, base_co2_kg, adjusted_co2_kg, co2_saved_kg,
         idling_hours, idling_co2_kg)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      vessel.id, operation_id || null,
      result.engine_power_kw, result.operating_hours,
      result.adjusted_fuel_kg, result.emission_factor,
      result.scf, result.wcf,
      result.base_co2_kg, result.adjusted_co2_kg, result.co2_saved_kg,
      result.idling_hours, result.idling_co2_kg
    );

    const vessels = scopedVessels(req);
    const operations = scopedOperations(req);

    const vesselTotals = db.prepare(
      'SELECT SUM(adjusted_co2_kg) as total_co2, COUNT(*) as ops FROM emission_metrics WHERE vessel_id = ?'
    ).get(vessel.id);

    res.render('emissions/calculator', {
      title: 'CO₂ Emission Calculator — SmartNautica',
      vessels, operations,
      result: {
        ...result, vessel, metricId: saved.lastInsertRowid,
        vessel_total_co2: vesselTotals?.total_co2 || 0,
        vessel_ops_count: vesselTotals?.ops || 0
      },
      formData: f, errors: {}, error: null,
      user: res.locals.user
    });
  },

  history(req, res) {
    const scope = access.vesselFilter('v.id', req.session.userId, req.session.userRole);
    const metrics = db.prepare(`
      SELECT em.*, v.name as vessel_name, v.fuel_type, v.vessel_type
      FROM emission_metrics em
      JOIN vessels v ON v.id = em.vessel_id
      WHERE ${scope.sql}
      ORDER BY em.calculated_at DESC
    `).all(...scope.params);

    const totals = db.prepare(`
      SELECT
        COUNT(*) as calc_count,
        SUM(em.adjusted_co2_kg) as total_co2_kg,
        SUM(em.co2_saved_kg) as total_saved_kg,
        AVG(em.adjusted_co2_kg) as avg_co2_kg,
        SUM(em.operating_hours) as total_hours
      FROM emission_metrics em
      JOIN vessels v ON v.id = em.vessel_id
      WHERE ${scope.sql}
    `).get(...scope.params);

    res.render('emissions/history', {
      title: 'Emission History — SmartNautica',
      metrics, totals,
      historyChart: chartData.emissionHistory(req.session.userId, req.session.userRole),
      user: res.locals.user
    });
  },

  apiCalc(req, res) {
    const { engine_power_kw, operating_hours, fuel_type, scf, wcf, idling_hours } = req.body;
    // A value of 0 is valid (calm sea, no idling), so only missing or non-numeric input falls back
    const num = (v, dflt, lo, hi) => { const n = parseFloat(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : dflt; };
    const result = runPythonCalc({
      engine_power_kw: num(engine_power_kw, 5000, 100, 100000),
      operating_hours: num(operating_hours, 10, 0.1, MAX_HOURS),
      fuel_type: EF[fuel_type] ? fuel_type : 'HFO',
      sfoc: SFOC,
      scf: num(scf, 0.02, 0, 0.2),
      wcf: num(wcf, 0.01, 0, 0.2),
      idling_hours: num(idling_hours, 0, 0, MAX_HOURS)
    });
    res.json(result);
  }
};

module.exports = emissionController;
