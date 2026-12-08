'use strict';
// Builds the figures behind the per-vessel and fleet emission reports (IMO DCS style, MARPOL Annex VI Reg. 27/28)
const db = require('../models/database');

// Carbon factors Cf, t CO2 per t fuel (MEPC.364(79))
const CF = { HFO: 3.114, MDO: 3.206, MGO: 3.206 };
const CF_TABLE = [
  ['Heavy fuel oil (HFO, ISO 8217 RME–RMK)', 3.114],
  ['Light fuel oil (LFO, ISO 8217 RMA–RMD)', 3.151],
  ['Diesel / gas oil (MDO, MGO, ISO 8217 DMX–DMB)', 3.206],
  ['Liquefied natural gas (LNG)', 2.750],
];
const FUEL_LABEL = { HFO: 'Heavy fuel oil (HFO)', MDO: 'Marine diesel oil (MDO)', MGO: 'Marine gas oil (MGO)' };

// Indicative CII (MEPC.353(78) reference lines, MEPC.354(78) rating boundaries, MEPC.338(76) reduction factors)
const CII_TYPES = {
  tanker:    { label: 'Tanker', a: 5247, c: 0.610, dd: [0.82, 0.93, 1.08, 1.28] },
  bulk:      { label: 'Bulk carrier', a: 4745, c: 0.622, dd: [0.86, 0.94, 1.06, 1.18], cap: 279000 },
  container: { label: 'Container ship', a: 1984, c: 0.489, dd: [0.83, 0.94, 1.07, 1.19] },
};
const Z_BY_YEAR = { 2023: 5, 2024: 7, 2025: 9, 2026: 11 };
const ciiClass = type => {
  const t = String(type || '').toLowerCase();
  if (/tanker|vlcc|ulcc/.test(t)) return 'tanker';
  if (/bulk/.test(t)) return 'bulk';
  if (/container/.test(t)) return 'container';
  return null;
};

const TZ_OFFSET = '+08:00';   // reporting periods are Malaysia calendar days
const sqlUtc = d => d.toISOString().replace('T', ' ').slice(0, 19);
const ymd = d => new Date(d.getTime() + 8 * 3600e3).toISOString().slice(0, 10);

// Period from query strings; defaults to 1 January this year to today (MYT)
function parsePeriod(q = {}) {
  const today = ymd(new Date());
  const re = /^\d{4}-\d{2}-\d{2}$/;
  let from = re.test(q.from || '') ? q.from : `${today.slice(0, 4)}-01-01`;
  let to = re.test(q.to || '') ? q.to : today;
  const errors = [];
  if (q.from && !re.test(q.from)) errors.push('Start date must be a date.');
  if (q.to && !re.test(q.to)) errors.push('End date must be a date.');
  if (from > to) { errors.push('The start date was after the end date, so the two were swapped.'); [from, to] = [to, from]; }
  const start = new Date(`${from}T00:00:00${TZ_OFFSET}`);
  const end = new Date(`${to}T23:59:59.999${TZ_OFFSET}`);
  return { from, to, start, end, startSql: sqlUtc(start), endSql: sqlUtc(end), days: Math.round((end - start) / 86400e3), errors };
}

const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

function cii(vessel, co2Kg, distanceNm, year) {
  const kind = ciiClass(vessel.vessel_type);
  const base = { applicable: false, kind, year };
  if ((vessel.gross_tonnage || 0) < 5000) return { ...base, reason: 'Below 5,000 GT: the CII rating does not apply (MARPOL Annex VI Reg. 28).' };
  if (!kind) return { ...base, reason: `No indicative reference line for "${vessel.vessel_type}" in this build; the AER is reported for information.` };
  if (!vessel.deadweight_tonnage) return { ...base, reason: 'Deadweight is not registered, so the capacity for the CII cannot be set.' };
  if (!distanceNm || !co2Kg) return { ...base, reason: 'No logged voyage distance in this period, so the carbon intensity cannot be calculated.' };
  const p = CII_TYPES[kind];
  const capacity = p.cap ? Math.min(vessel.deadweight_tonnage, p.cap) : vessel.deadweight_tonnage;
  const attained = (co2Kg * 1000) / (capacity * distanceNm);       // g CO2 per dwt·nm (AER)
  const ref = p.a * Math.pow(capacity, -p.c);
  const zYear = Z_BY_YEAR[year] != null ? year : Math.max(...Object.keys(Z_BY_YEAR).map(Number));
  const required = ref * (1 - Z_BY_YEAR[zYear] / 100);
  const ratio = attained / required;
  const rating = 'ABCDE'[p.dd.findIndex(d => ratio < d) === -1 ? 4 : p.dd.findIndex(d => ratio < d)];
  return {
    applicable: true, kind, label: p.label, year, zYear, z: Z_BY_YEAR[zYear], capacity,
    attained: round(attained, 3), reference: round(ref, 3), required: round(required, 3), ratio: round(ratio, 3), rating,
    bounds: p.dd.map(d => round(d * required, 3)), dd: p.dd
  };
}

const q = {
  vessel: db.prepare(`SELECT v.*, u.username AS owner_username, u.full_name AS owner_name, u.email AS owner_email,
    u.company AS owner_user_company FROM vessels v JOIN users u ON u.id = v.owner_id WHERE v.id = ?`),
  vessels: db.prepare('SELECT id FROM vessels ORDER BY name'),
  records: db.prepare(`SELECT * FROM emission_metrics WHERE vessel_id = ? AND calculated_at BETWEEN ? AND ? ORDER BY calculated_at`),
  legs: db.prepare(`SELECT r.*, s.status AS op_status, s.initiator_vessel_id, s.partner_vessel_id
    FROM route_optimizations r JOIN sts_operations s ON s.id = r.operation_id
    WHERE r.vessel_id = ? AND r.route_kind IN ('planned', 'alternative') AND r.is_active = 1
      AND s.status IN ('active', 'completed') AND r.depart_ms BETWEEN ? AND ? ORDER BY r.depart_ms`),
  ops: db.prepare(`SELECT s.*, l.name AS location_name, vi.name AS initiator_name, vp.name AS partner_name
    FROM sts_operations s LEFT JOIN sts_locations l ON l.id = s.location_id
    JOIN vessels vi ON vi.id = s.initiator_vessel_id LEFT JOIN vessels vp ON vp.id = s.partner_vessel_id
    WHERE (s.initiator_vessel_id = ? OR s.partner_vessel_id = ?) AND s.created_at BETWEEN ? AND ? ORDER BY s.created_at`),
  crew: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'crew' AND vessel_id = ?"),
};

// Main-engine fuel on a logged leg: load follows the propeller law, (v / v_max)^3, of the installed MCR
function legFuel(vessel, leg) {
  const vmax = vessel.max_speed_knots || 14;
  const speed = leg.speed_kn || (leg.optimized_distance_nm / Math.max(leg.estimated_travel_hours, 0.1));
  const load = Math.min(1, Math.max(0.1, Math.pow(speed / vmax, 3)));
  const sfoc = vessel.sfoc || 0.18;
  const fuelKg = vessel.engine_power_kw * load * sfoc * leg.estimated_travel_hours;
  return { speed, load, fuelKg };
}

function monthKey(d) { return ymd(d).slice(0, 7); }
function monthsBetween(start, end) {
  const out = []; const d = new Date(`${ymd(start).slice(0, 7)}-01T00:00:00${TZ_OFFSET}`);
  while (d <= end && out.length < 36) { out.push(monthKey(d)); d.setMonth(d.getMonth() + 1); }
  return out;
}
const sqlDate = s => new Date(String(s).replace(' ', 'T') + (/[zZ]|[+-]\d\d:\d\d$/.test(s) ? '' : 'Z'));

function vesselReport(vesselId, period) {
  const v = q.vessel.get(vesselId);
  if (!v) return null;
  const cf = CF[v.fuel_type] || CF.HFO;

  // A. Declared records (the master's calculator submissions)
  const records = q.records.all(v.id, period.startSql, period.endSql);
  const dec = records.reduce((t, r) => {
    t.fuelKg += r.fuel_consumed_kg || 0; t.co2Kg += r.adjusted_co2_kg || 0; t.baseCo2Kg += r.base_co2_kg || 0;
    t.savedKg += r.co2_saved_kg || 0; t.hours += r.operating_hours || 0; t.idleHours += r.idling_hours || 0;
    t.weatherRecords += (r.wcf || 0) >= 0.03 ? 1 : 0;
    return t;
  }, { fuelKg: 0, co2Kg: 0, baseCo2Kg: 0, savedKg: 0, hours: 0, idleHours: 0, weatherRecords: 0 });
  dec.count = records.length;
  dec.correctionKg = dec.co2Kg - dec.baseCo2Kg;

  // B. Voyage-derived estimate from the system's sea-route log
  const legs = q.legs.all(v.id, period.start.getTime(), period.end.getTime()).map(l => {
    const f = legFuel(v, l);
    return {
      op: l.operation_id, kind: l.route_kind, depart: new Date(l.depart_ms), distanceNm: l.optimized_distance_nm,
      straightNm: l.original_distance_nm, hours: l.estimated_travel_hours, speed: f.speed, load: f.load,
      fuelKg: f.fuelKg, co2Kg: f.fuelKg * cf, jitFuelKg: l.jit_fuel_saved_kg || 0, jitCo2Kg: (l.jit_fuel_saved_kg || 0) * cf,
      maxRisk: l.max_risk
    };
  });
  const voy = legs.reduce((t, l) => {
    t.distanceNm += l.distanceNm || 0; t.hours += l.hours || 0; t.fuelKg += l.fuelKg; t.co2Kg += l.co2Kg;
    t.jitFuelKg += l.jitFuelKg; t.jitCo2Kg += l.jitCo2Kg; t.speedSum += (l.speed || 0) * (l.hours || 0);
    return t;
  }, { distanceNm: 0, hours: 0, fuelKg: 0, co2Kg: 0, jitFuelKg: 0, jitCo2Kg: 0, speedSum: 0 });
  voy.count = legs.length;
  voy.avgSpeed = voy.hours ? voy.speedSum / voy.hours : null;
  voy.co2PerNm = voy.distanceNm ? voy.co2Kg / voy.distanceNm : null;

  // C. STS operations (as initiator or partner)
  const ops = q.ops.all(v.id, v.id, period.startSql, period.endSql).map(o => ({
    ...o, role: o.initiator_vessel_id === v.id ? 'Initiator' : 'Partner',
    counterpart: o.initiator_vessel_id === v.id ? o.partner_name : o.initiator_name
  }));
  const cargoMt = ops.filter(o => o.status === 'completed').reduce((s, o) => s + (o.cargo_volume_mt || 0), 0);

  // Monthly series for the chart
  const months = monthsBetween(period.start, period.end);
  const monthly = months.map(m => ({ month: m, declaredKg: 0, voyageKg: 0 }));
  const idx = Object.fromEntries(months.map((m, i) => [m, i]));
  records.forEach(r => { const k = monthKey(sqlDate(r.calculated_at)); if (k in idx) monthly[idx[k]].declaredKg += r.adjusted_co2_kg || 0; });
  legs.forEach(l => { const k = monthKey(l.depart); if (k in idx) monthly[idx[k]].voyageKg += l.co2Kg; });

  const year = Number(period.to.slice(0, 4));
  const intensity = cii(v, voy.co2Kg, voy.distanceNm, year);
  const report = { vessel: v, cf, fuelLabel: FUEL_LABEL[v.fuel_type] || v.fuel_type, period, records, dec, legs, voy, ops, cargoMt, monthly, intensity, crew: q.crew.get(v.id).n };
  report.totalCo2Kg = dec.co2Kg + voy.co2Kg;
  report.avoidedKg = dec.savedKg + voy.jitCo2Kg;
  report.flags = dataFlags(report);
  report.recommendations = recommend(report);
  return report;
}

function dataFlags(r) {
  const f = [];
  if (!r.dec.count) f.push('No fuel records were declared by the master in this period. The totals rely on the voyage-derived estimate.');
  if (!r.voy.count) f.push('No completed sea-route legs were logged in this period, so distance and carbon intensity are not available.');
  if (!r.vessel.deadweight_tonnage) f.push('Deadweight tonnage is missing from the ship particulars.');
  if (!r.vessel.mmsi) f.push('MMSI is missing from the ship particulars.');
  if (r.dec.count && r.voy.count) f.push('Declared records and voyage estimates are kept separate and may overlap for the same voyage; do not add them for a compliance total.');
  return f;
}

function recommend(r) {
  const out = [];
  const t = kg => `${(kg / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} t`;
  const vmax = r.vessel.max_speed_knots || 14;
  if (r.voy.count && r.voy.avgSpeed && r.voy.avgSpeed / vmax > 0.75) {
    const save = r.voy.co2Kg * (1 - 0.9 * 0.9);
    out.push({ title: 'Slow steaming', body: `Average logged speed was ${r.voy.avgSpeed.toFixed(1)} kn (${Math.round(r.voy.avgSpeed / vmax * 100)}% of the ${vmax} kn maximum). Sailing 10% slower cuts fuel per nautical mile by about 19% (propeller law), which would have avoided about ${t(save)} CO2 on these voyages.` });
  }
  if (r.voy.jitCo2Kg > 0) {
    out.push({ title: 'Just-in-time arrival', body: `Speed-matched rendezvous already avoided ${t(r.voy.jitCo2Kg)} CO2 (${t(r.voy.jitFuelKg)} fuel) in this period. Keep planning STS meetings with a shared arrival time instead of waiting at anchor.` });
  }
  if (r.dec.count && r.dec.hours && r.dec.idleHours / r.dec.hours > 0.1) {
    out.push({ title: 'Idling', body: `${r.dec.idleHours.toFixed(1)} h of the ${r.dec.hours.toFixed(1)} declared operating hours were idling (${Math.round(r.dec.idleHours / r.dec.hours * 100)}%). Cutting idle time at the STS position avoids about ${t(r.dec.savedKg)} CO2.` });
  }
  if (r.dec.correctionKg > 0 && r.dec.co2Kg) {
    out.push({ title: 'Weather and route penalty', body: `Speed and weather corrections added ${t(r.dec.correctionKg)} CO2 (${(r.dec.correctionKg / r.dec.co2Kg * 100).toFixed(1)}% of declared emissions). Weather routing around rough seas lowers this share.` });
  }
  if (r.intensity.applicable && 'DE'.includes(r.intensity.rating)) {
    out.push({ title: 'Corrective action plan', body: `Indicative rating ${r.intensity.rating}. Under MARPOL Annex VI Reg. 28 a ship rated D for three consecutive years, or E in one year, must submit a corrective action plan in its SEEMP Part III.` });
  }
  if (r.vessel.fuel_type === 'HFO') {
    out.push({ title: 'Fuel pathway', body: 'The ship burns HFO. Drop-in biofuel blends (for example B24) reduce tank-to-wake CO2 roughly in proportion to the bio share; record each fuel type separately so the saving can be verified.' });
  }
  if (!r.dec.count) {
    out.push({ title: 'Reporting discipline', body: 'Ask the master to submit fuel records at least monthly through the CO2 calculator, so the declared figures can be checked against the voyage log.' });
  }
  return out;
}

function fleetReport(period) {
  const vessels = q.vessels.all().map(v => vesselReport(v.id, period));
  const sum = (k) => vessels.reduce((s, r) => s + k(r), 0);
  const totals = {
    vessels: vessels.length,
    declaredCo2Kg: sum(r => r.dec.co2Kg), declaredFuelKg: sum(r => r.dec.fuelKg), records: sum(r => r.dec.count),
    voyageCo2Kg: sum(r => r.voy.co2Kg), voyageFuelKg: sum(r => r.voy.fuelKg), distanceNm: sum(r => r.voy.distanceNm),
    avoidedKg: sum(r => r.avoidedKg), ops: new Set(vessels.flatMap(r => r.ops.map(o => o.id))).size,
    reporting: vessels.filter(r => r.dec.count).length
  };
  const byFuel = {};
  vessels.forEach(r => {
    const k = r.vessel.fuel_type;
    byFuel[k] = byFuel[k] || { fuel: k, label: r.fuelLabel, cf: r.cf, vessels: 0, fuelKg: 0, co2Kg: 0 };
    byFuel[k].vessels++; byFuel[k].fuelKg += r.dec.fuelKg + r.voy.fuelKg; byFuel[k].co2Kg += r.dec.co2Kg + r.voy.co2Kg;
  });
  const ratings = { A: 0, B: 0, C: 0, D: 0, E: 0, na: 0 };
  vessels.forEach(r => { if (r.intensity.applicable) ratings[r.intensity.rating]++; else ratings.na++; });
  return { period, vessels, totals, byFuel: Object.values(byFuel), ratings };
}

module.exports = { parsePeriod, vesselReport, fleetReport, CF, CF_TABLE, CII_TYPES, Z_BY_YEAR };
