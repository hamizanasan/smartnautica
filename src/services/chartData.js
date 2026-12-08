// Chart series for the bar charts (public/js/charts.js). The page render and the live-refresh API
// both call these, so a reload and a 60-second refresh always show the same numbers.
// Shape: { keys, values, labels, tips } — keys identify each bar so a refresh can tell new bars from old.
const db = require('../models/database');
const access = require('./access');
const { fmt } = require('../middleware/auth');

const dayFmt = (iso, opts) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts });

// Fleet CO₂ per day, last 7 calendar days in Malaysia time (UTC+8), in tonnes; empty days are 0
function emissionTrend() {
  const byDay = Object.fromEntries(db.prepare(`
    SELECT DATE(calculated_at, '+8 hours') AS day, SUM(adjusted_co2_kg) AS co2
    FROM emission_metrics WHERE calculated_at >= datetime('now', '-8 days')
    GROUP BY day
  `).all().map(r => [r.day, r.co2]));
  const days = Array.from({ length: 7 }, (_, i) =>
    new Date(Date.now() + 8 * 3600e3 - (6 - i) * 86400e3).toISOString().slice(0, 10));
  return {
    keys: days,
    values: days.map(d => +((byDay[d] || 0) / 1000).toFixed(1)),
    labels: days.map(d => dayFmt(d, { day: 'numeric', month: 'short' })),
    tips: days.map(d => dayFmt(d, { weekday: 'long', day: 'numeric', month: 'long' }))
  };
}

// The latest 20 records on the vessels this user may see, oldest to newest, in kilograms
function emissionHistory(userId, role) {
  const scope = access.vesselFilter('v.id', userId, role);
  const rows = db.prepare(`
    SELECT em.id, em.adjusted_co2_kg, em.calculated_at, v.name AS vessel_name
    FROM emission_metrics em JOIN vessels v ON v.id = em.vessel_id
    WHERE ${scope.sql}
    ORDER BY em.calculated_at DESC, em.id DESC LIMIT 20
  `).all(...scope.params).reverse();
  return {
    keys: rows.map(r => String(r.id)),
    values: rows.map(r => +(r.adjusted_co2_kg || 0).toFixed(1)),
    labels: rows.map(r => fmt.date(r.calculated_at).replace(/ \d{4}$/, '')),
    tips: rows.map(r => `${r.vessel_name || 'Vessel'} · ${fmt.dateTime(r.calculated_at)}`)
  };
}

module.exports = { emissionTrend, emissionHistory };
