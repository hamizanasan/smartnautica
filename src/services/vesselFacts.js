'use strict';
const db = require('../models/database');

const EF = { HFO: 3.114, MDO: 3.206, MGO: 3.206 };
const IDLE_POWER_RATIO = 0.30; // same assumption as the emission calculator
const MOVING_KN = 0.5;

// SmartNautica operating thresholds, not IMO or OCIMF limits
const IDLE_WATCH_H = 6;
const IDLE_ACT_H = 24;
const IDLE_ESCALATE_H = 72;

// MEPC.353(78) reference lines, for ship types whose capacity is DWT
const CII_REF = {
  'Tanker':          { a: 5247, c: 0.610 },
  'VLCC':            { a: 5247, c: 0.610 },
  'Chemical Tanker': { a: 5247, c: 0.610 },
  'Bulk Carrier':    { a: 4745, c: 0.622, maxCapacity: 279000 }
};
// MEPC.400(83) reduction factors relative to 2019
const CII_Z = { 2026: 11, 2027: 13.625, 2028: 16.25, 2029: 18.875, 2030: 21.5 };
const CII_MIN_GT = 5000;

const round = (n, dp = 0) => +n.toFixed(dp);
const fmt = (n, dp = 0) => n.toLocaleString('en-US', { maximumFractionDigits: dp });

function idleLevel(hours) {
  if (hours >= IDLE_ESCALATE_H) return 'escalate';
  if (hours >= IDLE_ACT_H) return 'act';
  if (hours >= IDLE_WATCH_H) return 'watch';
  return 'normal';
}

// Sailing-only estimate: assumes full engine power at max speed and the cube law
function ciiEstimate(v, ef) {
  const ref = CII_REF[v.vessel_type];
  const year = new Date().getUTCFullYear();
  const z = CII_Z[year];
  if (!ref) return { available: false, reason: `No DWT-based CII reference line configured for ${v.vessel_type}` };
  if (!v.deadweight_tonnage) return { available: false, reason: 'Deadweight tonnage is not recorded for this vessel' };
  if (v.gross_tonnage && v.gross_tonnage < CII_MIN_GT) return { available: false, reason: 'CII applies only to ships of 5,000 GT and above' };
  if (z === undefined) return { available: false, reason: `No CII reduction factor is set for ${year}` };

  const capacity = Math.min(v.deadweight_tonnage, ref.maxCapacity || Infinity);
  const required = ref.a * Math.pow(capacity, -ref.c) * (1 - z / 100);
  const allowedKgPerNm = required * v.deadweight_tonnage / 1000;
  const maxSpeed = Math.sqrt(allowedKgPerNm * Math.pow(v.max_speed_knots, 3) / (v.engine_power_kw * v.sfoc * ef));
  return {
    available: true,
    year,
    reduction_factor_pct: z,
    required_gco2_per_dwt_nm: round(required, 2),
    allowed_co2_kg_per_nm: round(allowedKgPerNm),
    indicative_max_speed_kn: round(Math.min(maxSpeed, v.max_speed_knots), 1)
  };
}

function buildVesselFacts(vesselId) {
  const v = db.prepare(`
    SELECT *, (julianday('now') - julianday(COALESCE(status_since, created_at))) * 24 AS status_hours
    FROM vessels WHERE id = ?
  `).get(vesselId);
  if (!v) return null;

  const em = db.prepare(`
    SELECT COUNT(*) AS records,
           COALESCE(SUM(fuel_consumed_kg), 0) AS fuel_kg,
           COALESCE(SUM(adjusted_co2_kg), 0) AS co2_kg,
           COALESCE(SUM(co2_saved_kg), 0) AS co2_saved_kg,
           COALESCE(SUM(co2_saved_kg / emission_factor), 0) AS fuel_saved_kg,
           COALESCE(SUM(operating_hours), 0) AS operating_hours,
           COALESCE(SUM(idling_hours), 0) AS idling_avoided_hours
    FROM emission_metrics WHERE vessel_id = ?
  `).get(v.id);

  // Current rendezvous legs only; superseded legs would double count
  const route = db.prepare(`
    SELECT COUNT(*) AS routes, COALESCE(SUM(jit_fuel_saved_kg), 0) AS jit_fuel_saved_kg
    FROM route_optimizations
    WHERE vessel_id = ? AND is_active = 1 AND route_kind IN ('planned', 'alternative')
  `).get(v.id);

  const ef = EF[v.fuel_type] || EF.HFO;
  const speed = v.current_speed_knots || 0;
  const isIdle = v.status === 'idle' || v.status === 'anchored';
  const statusHours = Math.max(0, Math.floor(v.status_hours));

  const idleFuelPerHour = v.engine_power_kw * IDLE_POWER_RATIO * v.sfoc;
  const fuelPerHour = kn => v.engine_power_kw * Math.pow(kn / v.max_speed_knots, 3) * v.sfoc;
  const fuelPer100Nm = kn => fuelPerHour(kn) * 100 / kn;
  const refSpeed = !isIdle && speed > MOVING_KN ? speed : v.max_speed_knots;
  const ecoSpeed = refSpeed * 0.9;
  const routeFuelSaved = route.jit_fuel_saved_kg;
  const cii = ciiEstimate(v, ef);

  const facts = {
    vessel: { name: v.name, type: v.vessel_type, fuel: v.fuel_type, engine_kw: v.engine_power_kw, max_speed_kn: v.max_speed_knots },
    movement: {
      status: v.status,
      hours_in_status: statusHours,
      speed_kn: speed,
      estimated_fuel_kg_per_hour_at_speed: !isIdle && speed > MOVING_KN ? round(fuelPerHour(speed)) : null,
      estimated_co2_kg_per_hour_at_speed: !isIdle && speed > MOVING_KN ? round(fuelPerHour(speed) * ef) : null,
      data_warning: (isIdle && speed > MOVING_KN) || (v.status === 'underway' && speed <= MOVING_KN)
        ? `Logged status is ${v.status}, but logged speed is ${speed} kn`
        : null
    },
    idling: isIdle ? {
      is_idle: true,
      level: idleLevel(statusHours),
      thresholds_h: { watch: IDLE_WATCH_H, act: IDLE_ACT_H, escalate: IDLE_ESCALATE_H },
      fuel_kg_per_hour: round(idleFuelPerHour),
      co2_kg_per_hour: round(idleFuelPerHour * ef),
      fuel_kg_this_period: round(idleFuelPerHour * statusHours),
      co2_kg_this_period: round(idleFuelPerHour * ef * statusHours),
      fuel_kg_per_24h: round(idleFuelPerHour * 24),
      co2_kg_per_24h: round(idleFuelPerHour * ef * 24)
    } : { is_idle: false, level: 'not_idle' },
    speed_reduction: {
      reference_speed_kn: round(refSpeed, 1),
      reduced_speed_kn: round(ecoSpeed, 1),
      fuel_kg_per_100nm_reference: round(fuelPer100Nm(refSpeed)),
      fuel_kg_per_100nm_reduced: round(fuelPer100Nm(ecoSpeed)),
      saving_pct: 19,
      co2_kg_saved_per_100nm: round((fuelPer100Nm(refSpeed) - fuelPer100Nm(ecoSpeed)) * ef)
    },
    record: {
      emission_records: em.records,
      operating_hours: round(em.operating_hours, 1),
      fuel_kg: round(em.fuel_kg),
      co2_kg: round(em.co2_kg),
      idling_avoided_hours: round(em.idling_avoided_hours, 1),
      idling_fuel_avoided_kg: round(em.fuel_saved_kg),
      idling_co2_avoided_kg: round(em.co2_saved_kg),
      rendezvous_legs_planned: route.routes,
      jit_arrival_fuel_saved_kg_estimate: round(routeFuelSaved),
      jit_arrival_co2_saved_kg_estimate: round(routeFuelSaved * ef)
    },
    cii
  };

  const metrics = [
    isIdle
      ? { label: 'Idle time', value: `${fmt(statusHours)} h` }
      : { label: 'Speed', value: `${fmt(speed, 1)} kn` },
    { label: 'Idle fuel burn', value: `${fmt(idleFuelPerHour)} kg/h` },
    { label: 'Fuel saved (logged)', value: `${fmt(em.fuel_saved_kg + routeFuelSaved)} kg` },
    { label: 'CO₂ saved (logged)', value: `${fmt(em.co2_saved_kg + routeFuelSaved * ef)} kg` },
    { label: 'CII speed guide', value: cii.available ? `≤ ${fmt(cii.indicative_max_speed_kn, 1)} kn` : 'Not available' }
  ];

  return { facts, metrics };
}

module.exports = { buildVesselFacts };
