'use strict';
// Typhoon exclusion zones: a HARD constraint on every sea route.
//
// A zone is a circle (centre + radius in NM) around an active typhoon or storm. No point of a route may lie
// inside it, at any stage, for either vessel. This module only does the geometry, so it can be reviewed and
// tested on its own; routingService uses it to block grid cells and to verify each finished route, and
// typhoonService uses it to place zones for testing.
//
// Conventions match the routing engine: positions in decimal degrees, distances in nautical miles on a sphere
// (haversine, R = 3440.065 NM), routes made of straight segments in latitude/longitude.

const margin = require('./typhoonMargin');

const R_NM = 3440.065;
const toRad = d => d * Math.PI / 180;

// The radius a user may set for an exclusion zone
const RADIUS = { MIN_NM: 5, MAX_NM: 150, DEFAULT_NM: 30 };
// Extra sea room on top of the grid margin, so rounding never puts a route on the line itself
const SAFETY_NM = 0.4;
// Outside the zone, a soft band adds routing cost so routes keep some sea room instead of hugging the edge.
// It is a preference only; the hard limit is the zone itself.
const CAUTION_FACTOR = 1.25;
// Route verification samples each segment at most this far apart; the true closest approach can be at most
// half a step closer than the nearest sample, which the check allows for
const CHECK_STEP_NM = 0.25;

function haversineNM(lat1, lng1, lat2, lng2) {
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lng2 - lng1) / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.sqrt(a));
}

// The radius that must never be entered. Zones made before exclusion radii existed fall back to their gale radius.
const exclusionNm = h => +(h.exclusion_radius_nm != null ? h.exclusion_radius_nm : h.gale_radius_nm);

// Active hazard rows -> zones the router works with. A zone is either a circle { lat, lng, r } or, for a typhoon
// entered from an advisory (r34_nm set), one stretch of its forecast exclusion area { seg } (typhoonMargin.
// segments): a centre moving in a straight line with a linearly changing radius. All stretches of a typhoon
// share its id and its name as `base`; r is the stretch's largest radius and rMin its smallest.
function zonesOf(hazards = []) {
  return hazards
    .filter(h => h && h.active !== 0 && Number.isFinite(+h.center_lat) && Number.isFinite(+h.center_lng) && exclusionNm(h) > 0)
    .flatMap(h => {
      const base = h.name || 'Typhoon';
      if (!margin.isAdvisory(h)) return [{ id: h.id, name: base, base, kind: h.kind, lat: +h.center_lat, lng: +h.center_lng, r: exclusionNm(h) }];
      return margin.segments(h).map(s => ({
        id: h.id, name: `${base} (forecast +${round1(s.ta)} to +${round1(s.tb)} h)`, base, kind: h.kind, seg: s,
        lat: s.a.lat, lng: s.a.lng, r: Math.max(s.ra, s.rb), rMin: Math.min(s.ra, s.rb), t: s.ta,
      }));
    });
}

// How far inside a grid cell a route can stray from the cell centre: half the cell diagonal.
// A cell is blocked when its centre is within r + this margin, so any point of a route that only passes
// through open cells is more than r from every zone centre.
const cellMarginNm = resDeg => resDeg * 60 * Math.SQRT1_2 + SAFETY_NM;

// How far a point is outside a zone (negative: inside), with the radius that applies where it is closest and,
// for a typhoon stretch, the forecast hour. cutoff: the caller only needs to know whether the gap is below it.
function gapTo(z, lat, lng, cutoff = Infinity) {
  if (z.seg) return margin.segmentGap(z.seg, lat, lng, cutoff);
  return { excess: haversineNM(lat, lng, z.lat, z.lng) - z.r, r: z.r, t: null };
}

// First zone containing the point (with an optional sea-room allowance), or null
function zoneAt(zones, lat, lng, allowance = 0) {
  for (const z of zones) if (gapTo(z, lat, lng, allowance).excess <= allowance) return z;
  return null;
}

// Soft band outside a zone: k = 1 at the zone edge, falling to 0 a quarter of the radius further out
// (CAUTION_FACTOR x r for a circle)
function cautionAt(zones, lat, lng) {
  let best = { k: 0, zone: null };
  for (const z of zones) {
    const band = z.r * (CAUTION_FACTOR - 1), g = gapTo(z, lat, lng, band);
    if (g.excess > 0 && g.excess < band) {
      const k = 1 - g.excess / band;
      if (k > best.k) best = { k, zone: z };
    }
  }
  return best;
}

// Closest approach of a route to each zone, measured along every segment as the vessel will sail it
// (straight in latitude/longitude, as pointAtDistance interpolates). Returns
// { clear, violations: [{ zone, at:[lat,lng], distance_nm }], closest: [{ id, name, base, r, min_nm, at, t }] }
// where min_nm - r is the gap outside the zone and r the radius that applies at that point.
function checkRoute(waypoints, zones) {
  const closest = zones.map(z => ({ id: z.id, name: z.name, base: z.base || z.name, r: z.r, gap: Infinity, min_nm: Infinity, at: null, t: null }));
  if (!zones.length || !waypoints || !waypoints.length) return { clear: true, violations: [], closest };
  const visit = (lat, lng) => zones.forEach((z, k) => {
    const g = gapTo(z, lat, lng);
    if (g.excess < closest[k].gap) Object.assign(closest[k], { gap: g.excess, r: g.r, min_nm: g.excess + g.r, at: [lat, lng], t: g.t });
  });
  visit(waypoints[0][0], waypoints[0][1]);
  for (let s = 1; s < waypoints.length; s++) {
    const [lat1, lng1] = waypoints[s - 1], [lat2, lng2] = waypoints[s];
    const n = Math.max(1, Math.ceil(haversineNM(lat1, lng1, lat2, lng2) / CHECK_STEP_NM));
    for (let k = 1; k <= n; k++) visit(lat1 + (lat2 - lat1) * k / n, lng1 + (lng2 - lng1) * k / n);
  }
  // A sample within half a step of the edge could hide a dip across it, so it counts as a violation
  const violations = closest
    .map((c, k) => ({ c, z: zones[k] }))
    .filter(({ c }) => c.gap <= CHECK_STEP_NM / 2)
    .map(({ c, z }) => ({ zone: z, at: c.at, distance_nm: c.min_nm }));
  return { clear: violations.length === 0, violations, closest };
}

// Readable names, for error messages and notes
function describeZone(z) {
  if (!z.seg) return `${z.name} (${round1(z.r)} NM exclusion zone)`;
  const s = z.seg, r = s.ra === s.rb ? `${round1(s.ra)} NM` : `${round1(s.ra)}–${round1(s.rb)} NM`;
  return `${z.base}'s forecast exclusion area (${r} from the centre, +${round1(s.ta)} to +${round1(s.tb)} h)`;
}
// One phrase per hazard: a typhoon's stretches are named once, as its exclusion area
function describeZones(zs) {
  const groups = new Map();
  zs.forEach(z => { const k = z.id != null ? z.id : z.name; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(z); });
  return [...groups.values()].map(g => {
    if (g.length === 1) return describeZone(g[0]);
    const lo = Math.min(...g.map(z => z.rMin != null ? z.rMin : z.r)), hi = Math.max(...g.map(z => z.r));
    return `${g[0].base || g[0].name}'s forecast exclusion area (${lo === hi ? round1(lo) : `${round1(lo)}–${round1(hi)}`} NM from the forecast centre)`;
  }).join(' and ');
}
function round1(n) { return Math.round(n * 10) / 10; }

// Why a point cannot be used as a route end: inside, or too close to the edge for a route to leave it
function endpointProblem(zones, p, label, allowance) {
  const z = zoneAt(zones, p.lat, p.lng, allowance);
  if (!z) return null;
  const g = gapTo(z, p.lat, p.lng);
  const from = z.seg ? `the centre forecast for +${round1(g.t)} h` : 'its centre';
  return g.excess <= 0
    ? `${label} is inside ${describeZone(z)}, ${round1(g.excess + g.r)} NM from ${from}`
    : `${label} is only ${round1(g.excess)} NM outside ${describeZone(z)}; a route needs at least ${round1(allowance)} NM of sea room from the edge`;
}
// ── Placement helpers, used to define test typhoons on or beside a planned path ──

// Point d NM from (lat, lng) on the given true bearing, with the same flat-earth step the grid uses
function offset(lat, lng, bearingDeg, d) {
  const b = toRad(bearingDeg);
  return { lat: lat + d * Math.cos(b) / 60, lng: lng + d * Math.sin(b) / (60 * Math.cos(toRad(lat))) };
}

module.exports = {
  RADIUS, SAFETY_NM, CAUTION_FACTOR,
  exclusionNm, zonesOf, cellMarginNm, gapTo, zoneAt, cautionAt, checkRoute, endpointProblem,
  describeZone, describeZones, offset, haversineNM
};
