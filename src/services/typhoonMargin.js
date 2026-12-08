'use strict';
// Typhoon safety margin, from an advisory: where a ship must not be, now and over the forecast period.
//
// Two boundaries; at every forecast hour the one further from the storm centre governs:
//   fixed     a set distance from the centre: the 34-knot wind radius (R34) plus a 100 NM buffer, never under
//             250 NM. It applies around the centre wherever the forecast puts it.
//   forecast  the forecast track widened by the mariner's 1-2-3 rule (100 / 200 / 300 NM of track error at
//             24 / 48 / 72 h) plus R34, so the wind field is covered wherever the centre may actually be.
// With a 100 NM buffer the fixed radius governs for the first 24 h; after that the forecast swath is wider.
// These are real-world values and are not adjustable in the simulation.
//
// The exclusion area is every point within the governing radius of the centre at some hour of the forecast
// period. Between knots (every 6 h, the hour the swath takes over, the end) the centre moves in a straight line
// and the radius changes linearly, so each stretch is one moving circle, tested exactly (segmentGap); routing
// treats them as a hard limit (stormAvoidance.zonesOf expands a typhoon into its stretches).
// Northern hemisphere throughout (the corridor is 0.5-8 N): the right-hand side of the track is the
// dangerous semicircle.
//
// Positions in decimal degrees, distances in NM, times in hours from the advisory.

const RULE = Object.freeze({
  BUFFER_NM: 100,           // added to R34 for the fixed radius
  FLOOR_NM: 250,            // the fixed radius is never smaller
  ERROR_NM_PER_24H: 100,    // 1-2-3 rule: forecast track error grows 100 NM per 24 h
  SWELL_WATCH_NM: 500,      // long-period swell commonly runs this far ahead; STS alongside is at risk within it
});

// What an advisory may say, as entered
const INPUT = Object.freeze({
  R34: { MIN: 20, MAX: 400 },          // NM; a small tropical storm to a very large typhoon
  WIND: { MIN: 34, MAX: 185 },         // kn sustained; 34 kn is tropical-storm strength
  SPEED: { MIN: 0, MAX: 40 },          // kn of storm motion; 0 = stationary
  HORIZON: { MIN: 6, MAX: 72, STEP: 6, DEFAULT: 24 },   // h of forecast to keep clear of
});

// Circles drawn on the map, one every SAMPLE_H hours along the track (display only; routing uses the stretches)
const SAMPLE_H = 1;

const toRad = d => d * Math.PI / 180;
const round1 = n => Math.round(n * 10) / 10;

// Same flat-earth step as stormAvoidance.offset and the routing grid
function offset(lat, lng, bearingDeg, d) {
  const b = toRad(bearingDeg);
  return { lat: lat + d * Math.cos(b) / 60, lng: lng + d * Math.sin(b) / (60 * Math.cos(toRad(lat))) };
}
function distanceNm(lat1, lng1, lat2, lng2) {
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lng2 - lng1) / 2) ** 2;
  return 2 * 3440.065 * Math.asin(Math.sqrt(a));
}
function bearingDeg(lat1, lng1, lat2, lng2) {
  const dN = (lat2 - lat1) * 60, dE = (lng2 - lng1) * 60 * Math.cos(toRad((lat1 + lat2) / 2));
  return (Math.atan2(dE, dN) * 180 / Math.PI + 360) % 360;
}

const fixedRadius = r34 => Math.max(RULE.FLOOR_NM, r34 + RULE.BUFFER_NM);
const forecastError = t => RULE.ERROR_NM_PER_24H * t / 24;

// The radius that governs t hours after the advisory, and which boundary sets it
function radiusAt(r34, t) {
  const fixed = fixedRadius(r34), swath = r34 + forecastError(t);
  return { r: Math.max(fixed, swath), fixed, swath, controls: swath > fixed ? 'forecast' : 'fixed' };
}
// Hours after which the forecast swath is wider than the fixed radius
const switchHours = r34 => (fixedRadius(r34) - r34) / RULE.ERROR_NM_PER_24H * 24;

// An advisory as stored on a weather_hazards row
const advisoryOf = h => ({
  lat: +h.center_lat, lng: +h.center_lng, r34: +h.r34_nm,
  dir: +(h.motion_deg || 0), kn: +(h.motion_kn || 0), horizon: +(h.horizon_h || INPUT.HORIZON.DEFAULT),
});
const isAdvisory = h => h && h.r34_nm != null && Number.isFinite(+h.r34_nm);

function centreAt(a, t) { return a.kn > 0 ? offset(a.lat, a.lng, a.dir, a.kn * t) : { lat: a.lat, lng: a.lng }; }

// Knot hours: every 6 h, the hour the forecast swath takes over, and the end of the period
function knots(a) {
  const ts = new Set([0, a.horizon]);
  for (let t = 6; t < a.horizon; t += 6) ts.add(t);
  const sw = switchHours(a.r34);
  if (sw > 0 && sw < a.horizon) ts.add(sw);
  return [...ts].sort((x, y) => x - y);
}

// The stretches of the exclusion area: [{ ta, tb, a: centre at ta, b: centre at tb, ra, rb }]
function segments(h) {
  const a = advisoryOf(h), ks = knots(a), out = [];
  for (let i = 1; i < ks.length; i++) {
    const ta = ks[i - 1], tb = ks[i];
    out.push({ ta, tb, a: centreAt(a, ta), b: centreAt(a, tb), ra: radiusAt(a.r34, ta).r, rb: radiusAt(a.r34, tb).r });
  }
  return out;
}

// Least (distance to the moving centre - governing radius) over one stretch: zero or less = inside the rule.
// Returns { excess, t, r } with the hour and radius where it is least. The distance to a centre moving in a
// straight line, less a linearly changing radius, is convex in time, so a golden-section search finds it.
// cutoff: when a cheap lower bound is already above it, that bound is returned instead (callers that only ask
// "is the gap under cutoff?" get the same answer much faster).
const GOLD = (Math.sqrt(5) - 1) / 2;
function segmentGap(s, lat, lng, cutoff = Infinity) {
  const rMax = Math.max(s.ra, s.rb);
  if (cutoff !== Infinity) {
    const mid = { lat: (s.a.lat + s.b.lat) / 2, lng: (s.a.lng + s.b.lng) / 2 };
    const lb = distanceNm(lat, lng, mid.lat, mid.lng) - distanceNm(s.a.lat, s.a.lng, mid.lat, mid.lng) - rMax;
    if (lb > cutoff) return { excess: lb, t: null, r: rMax, bound: true };
  }
  const f = u => distanceNm(lat, lng, s.a.lat + (s.b.lat - s.a.lat) * u, s.a.lng + (s.b.lng - s.a.lng) * u) - (s.ra + (s.rb - s.ra) * u);
  let lo = 0, hi = 1, x1 = hi - GOLD, x2 = GOLD, f1 = f(x1), f2 = f(x2);
  for (let k = 0; k < 32; k++) {
    if (f1 < f2) { hi = x2; x2 = x1; f2 = f1; x1 = hi - GOLD * (hi - lo); f1 = f(x1); }
    else { lo = x1; x1 = x2; f1 = f2; x2 = lo + GOLD * (hi - lo); f2 = f(x2); }
  }
  let u = (lo + hi) / 2, v = f(u);
  for (const e of [0, 1]) { const fe = f(e); if (fe < v) { u = e; v = fe; } }
  return { excess: v, t: s.ta + (s.tb - s.ta) * u, r: s.ra + (s.rb - s.ra) * u };
}

// Circles along the track for the map: [{ t, lat, lng, r, controls }], r the rule's radius at that hour
function envelope(h) {
  const a = advisoryOf(h);
  const steps = Math.max(1, Math.ceil(a.horizon / SAMPLE_H));
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const t = a.horizon * i / steps, c = centreAt(a, t), g = radiusAt(a.r34, t);
    out.push({ t: round1(t), lat: c.lat, lng: c.lng, r: g.r, controls: g.controls });
  }
  return out;
}

// The forecast track for display: the centre and governing radius at 0, 6, 12 ... h and at the horizon
function track(h) {
  const a = advisoryOf(h);
  const ts = [];
  for (let t = 0; t < a.horizon; t += 6) ts.push(t);
  ts.push(a.horizon);
  return ts.map(t => { const c = centreAt(a, t), g = radiusAt(a.r34, t); return { t, lat: c.lat, lng: c.lng, r: round1(g.r), controls: g.controls }; });
}

// A position against the storm: distance now, which semicircle, and the least clearance over the forecast
// (negative = the forecast exclusion area reaches it). Swell watch: within SWELL_WATCH_NM of the track.
function relate(h, lat, lng) {
  const a = advisoryOf(h);
  const distance = distanceNm(lat, lng, a.lat, a.lng);
  let semicircle = 'stationary', ahead = null;
  if (a.kn > 0) {
    const rel = (bearingDeg(a.lat, a.lng, lat, lng) - a.dir + 360) % 360;
    semicircle = rel > 0 && rel < 180 ? 'dangerous' : 'navigable';   // right of track in the northern hemisphere
    ahead = rel < 90 || rel > 270;
  }
  let clearance = Infinity, nearest = Infinity, worstT = 0;
  for (const s of segments(h)) {
    const g = segmentGap(s, lat, lng);
    if (g.excess < clearance) { clearance = g.excess; worstT = round1(g.t); }
    nearest = Math.min(nearest, segmentGap({ ...s, ra: 0, rb: 0 }, lat, lng).excess);   // distance to the track itself
  }
  return {
    distance_nm: round1(distance), semicircle, ahead,
    clearance_nm: round1(clearance), worst_at_h: worstT, inside: clearance <= 0,
    swell_watch: nearest <= RULE.SWELL_WATCH_NM, nearest_track_nm: round1(nearest),
  };
}

// What the panel says about the rule for one advisory
function summary(h) {
  const a = advisoryOf(h);
  const sw = switchHours(a.r34);
  return {
    r34: a.r34, fixed: fixedRadius(a.r34), horizon: a.horizon, moving: a.kn > 0, dir: a.dir, kn: a.kn,
    end: radiusAt(a.r34, a.horizon),
    switch_h: sw < a.horizon ? round1(sw) : null,   // null: the fixed radius governs the whole period
    track: track(h),
  };
}

module.exports = { RULE, INPUT, SAMPLE_H, fixedRadius, forecastError, radiusAt, switchHours, isAdvisory, advisoryOf, centreAt,
  knots, segments, segmentGap, envelope, track, relate, summary, distanceNm, bearingDeg };
