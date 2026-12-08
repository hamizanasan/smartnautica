'use strict';
// Crew roster: who serves on a vessel, their rank, which watch they keep and what they answer for.
// Rows live in crew_roster (src/models/database.js); the vessel a crew member serves on is users.vessel_id.
//
// Two watch plans per person, because an STS transfer changes the ship's routine:
//   sea  the usual three-watch system on passage or at anchor (4 on, 8 off; day workers 08-12, 13-17)
//   sts  while cargo is moving between the ships: cargo watches 6 on, 6 off, with the deck party on station
// The plan shown follows the vessel: status 'sts_operation' shows the STS plan, anything else the sea plan.
const db = require('../models/database');

const DEPARTMENTS = [
  { key: 'deck', label: 'Deck' },
  { key: 'engine', label: 'Engine' },
  { key: 'catering', label: 'Catering' },
];
// Every vessel in the corridor keeps Malaysian time (UTC+8, no daylight saving)
const SHIP_UTC_OFFSET_H = 8;
// MLC 2006: at least 10 hours' rest in any 24, so no one is rostered for more than 14
const MAX_HOURS_ON = 14;

class RosterError extends Error {}

// "04-08,16-20" -> [[4, 8], [16, 20]]; whole hours, 0-24, each span start < end, no overlaps
function parseHours(text) {
  const spans = String(text || '').split(',').map(s => s.trim()).filter(Boolean).map(part => {
    const m = /^(\d{1,2})-(\d{1,2})$/.exec(part);
    if (!m) throw new RosterError(`"${part}" is not an hour span like 04-08`);
    const a = Number(m[1]), b = Number(m[2]);
    if (a < 0 || b > 24 || a >= b) throw new RosterError(`"${part}" must run forwards within 00-24`);
    return [a, b];
  });
  if (!spans.length) throw new RosterError('A watch needs at least one hour span');
  spans.sort((x, y) => x[0] - y[0]);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i][0] < spans[i - 1][1]) throw new RosterError(`"${text}" has overlapping spans`);
  }
  return spans;
}

const hoursOn = spans => spans.reduce((n, [a, b]) => n + (b - a), 0);
const isOn = (spans, hour) => spans.some(([a, b]) => hour >= a && hour < b);
const pad = h => String(h).padStart(2, '0');
const label = spans => spans.map(([a, b]) => `${pad(a)}–${pad(b)}`).join(' · ');

// Ship's time as a fractional hour, 0 to 24
function shipHour(now = new Date()) {
  const h = now.getUTCHours() + SHIP_UTC_OFFSET_H + now.getUTCMinutes() / 60;
  return ((h % 24) + 24) % 24;
}

// Checks one roster entry the way the seed and the tests need: known department, both watches parse,
// rest hours respected, a station and at least one duty. Returns a list of problems (empty when sound).
function problems(e) {
  const out = [];
  if (!DEPARTMENTS.some(d => d.key === e.department)) out.push(`unknown department "${e.department}"`);
  if (!e.rank) out.push('no rank');
  if (!e.sts_station) out.push('no STS station');
  if (!Array.isArray(e.duties) || !e.duties.length) out.push('no duties');
  for (const k of ['sea_watch', 'sts_watch']) {
    try {
      const n = hoursOn(parseHours(e[k]));
      if (n > MAX_HOURS_ON) out.push(`${k} is ${n} h on; the limit is ${MAX_HOURS_ON} h (10 h rest in 24)`);
    } catch (err) { out.push(`${k}: ${err.message}`); }
  }
  return out;
}

const listStmt = db.prepare(`
  SELECT u.id, u.username, u.full_name, r.department, r.rank, r.sea_watch, r.sts_watch, r.sts_station, r.duties
  FROM users u LEFT JOIN crew_roster r ON r.user_id = u.id
  WHERE u.role = 'crew' AND u.vessel_id = ?
  ORDER BY CASE r.department WHEN 'deck' THEN 0 WHEN 'engine' THEN 1 WHEN 'catering' THEN 2 ELSE 3 END,
           r.sort_order, u.username`);

function parseOr(text, fallback) { try { return parseHours(text); } catch { return fallback; } }

// The roster for a vessel's page: members grouped by department, each with both plans and an on-watch flag
// for the plan in force. Crew assigned without a roster row are listed under "Not yet rostered".
function forVessel(vessel, now = new Date()) {
  const mode = vessel.status === 'sts_operation' ? 'sts' : 'sea';
  const hour = shipHour(now);
  const rows = listStmt.all(vessel.id).map(r => {
    if (!r.department) return { ...r, rostered: false };
    const sea = parseOr(r.sea_watch, []), sts = parseOr(r.sts_watch, []);
    let duties = [];
    try { duties = JSON.parse(r.duties); } catch { /* shown without duties */ }
    return {
      id: r.id, username: r.username, full_name: r.full_name, rostered: true,
      department: r.department, rank: r.rank, station: r.sts_station, duties,
      sea, sts, seaLabel: label(sea), stsLabel: label(sts),
      onSea: isOn(sea, hour), onSts: isOn(sts, hour),
      on: isOn(mode === 'sts' ? sts : sea, hour),
    };
  });
  const rostered = rows.filter(r => r.rostered);
  return {
    mode, hour,
    time: `${pad(Math.floor(hour))}:${pad(Math.floor((hour % 1) * 60))}`,
    total: rows.length,
    onNow: rostered.filter(r => r.on).length,
    departments: DEPARTMENTS.map(d => ({ ...d, members: rostered.filter(r => r.department === d.key) })).filter(d => d.members.length),
    unrostered: rows.filter(r => !r.rostered),
  };
}

// A crew member leaving a ship leaves its roster too, so a later posting starts clean
const clearStmt = db.prepare('DELETE FROM crew_roster WHERE user_id = ?');
const clearFor = userId => clearStmt.run(userId);

module.exports = { DEPARTMENTS, MAX_HOURS_ON, SHIP_UTC_OFFSET_H, RosterError, parseHours, hoursOn, isOn, label, shipHour, problems, forVessel, clearFor };
