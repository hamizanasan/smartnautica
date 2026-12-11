'use strict';
// Weather-aware A* over the sea grid in landMask: land and typhoon exclusion zones are impassable,
// weather risk adds cost. Exclusion zones are a hard constraint (see stormAvoidance.js): no fallback relaxes them,
// and every finished route is verified clear of them before it is returned.
const M = require('./landMask');
const { getWeatherField } = require('./weatherField');
const { HOURS: FORECAST_HOURS } = require('./forecastGrid');
const storm = require('./stormAvoidance');

const R_NM = 3440.065;
const toRad = d => d * Math.PI / 180;

const RISK_WEIGHT = 2;           // a gale-force cell costs 3× its distance
const BAND_WEIGHT = 4;           // extra cost just outside an exclusion zone (soft sea-room band)
const SEVERE_FALLBACK_COST = 20; // forecast storm-force cells, only when no route avoids them; never exclusion zones
const COAST_PENALTY = [0, 0.3, 0.12, 0.04]; // by cells from land, keeps routes off the coastline
const SPEED_LOSS_AT_GALE = 0.3;  // involuntary speed loss in heavy weather
const MAX_EXPANSIONS = 3e6;
const SERVICE_SPEED_RATIO = 0.85;
const JIT_MIN_KN = 6;
const IDLE_POWER_RATIO = 0.30;   // same assumption as the emission calculator
const EF = { HFO: 3.114, MDO: 3.206, MGO: 3.206 };

class RoutingError extends Error {}

function haversineNM(lat1, lng1, lat2, lng2) {
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lng2 - lng1) / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.sqrt(a));
}

function bearing(lat1, lng1, lat2, lng2) {
  const y = Math.sin(toRad(lng2 - lng1)) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) - Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lng2 - lng1));
  return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}

const nmFast = (lat1, lng1, lat2, lng2) =>
  Math.hypot((lat2 - lat1) * 60, (lng2 - lng1) * 60 * Math.cos(toRad((lat1 + lat2) / 2)));

class MinHeap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.v.length; }
  push(val, key) {
    const k = this.k, v = this.v;
    let i = v.length;
    k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v, top = v[0];
    const lk = k.pop(), lv = v.pop(), n = v.length;
    if (n) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= n) break;
        const m = l + 1 < n && k[l + 1] < k[l] ? l + 1 : l;
        if (k[m] >= lk) break;
        k[i] = k[m]; v[i] = v[m]; i = m;
      }
      k[i] = lk; v[i] = lv;
    }
    return top;
  }
}

// Per-cell cost multiplier (≥ 1), or -1 where impassable; computed lazily.
// With an origin and speed, each cell is costed with the forecast for the hour the vessel should reach it
// (straight-line distance from departure ÷ speed, a slight underestimate on detours).
// allowSevere only relaxes forecast storm-force weather; exclusion zones stay blocked in every model.
function makeCostModel(field, hazards, { allowSevere = false, origin = null, speedKn = 0 } = {}) {
  const mult = new Float32Array(M.N);
  const zones = storm.zonesOf(hazards);
  const margin = storm.cellMarginNm(M.res);
  const etaHours = (lat, lng) => origin && speedKn ? nmFast(lat, lng, origin.lat, origin.lng) / speedKn : 0;

  function cellInfo(lat, lng, hoursAhead = etaHours(lat, lng)) {
    const w = field.sample(lat, lng, hoursAhead);
    const zone = storm.zoneAt(zones, lat, lng);
    const caution = storm.cautionAt(zones, lat, lng);
    const risk = zone ? 1 : Math.max(w.risk, caution.k ? 0.6 + 0.4 * caution.k : 0);
    return { risk, wind: w.wind, wave: w.wave, severe: w.severe, zone, band: caution.k, bandZone: caution.zone };
  }

  // Hard block: the cell centre is within the zone radius plus the cell margin, so no point of the cell is inside
  const zoneBlocked = new Uint8Array(M.N); // 0 unknown, 1 open, 2 blocked
  function isZoneBlocked(i) {
    if (!zones.length) return false;
    if (!zoneBlocked[i]) zoneBlocked[i] = storm.zoneAt(zones, M.cellLat((i / M.cols) | 0), M.cellLng(i % M.cols), margin) ? 2 : 1;
    return zoneBlocked[i] === 2;
  }

  function multAt(i) {
    const cached = mult[i];
    if (cached !== 0) return cached;
    let m;
    if (M.land[i] || isZoneBlocked(i)) m = -1;
    else {
      const info = cellInfo(M.cellLat((i / M.cols) | 0), M.cellLng(i % M.cols));
      m = info.severe && !allowSevere ? -1
        : 1 + RISK_WEIGHT * info.risk + BAND_WEIGHT * info.band
          + (info.severe ? SEVERE_FALLBACK_COST : 0) + (COAST_PENALTY[M.coastDist[i]] || 0);
    }
    mult[i] = m;
    return m;
  }

  return { cellInfo, multAt, isZoneBlocked, zones, margin, speedKn };
}

const DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [-1, 1], [1, -1], [1, 1]];

// Start and goal cells stay passable in severe forecast weather, so a vessel can still leave it;
// they are never passable inside an exclusion zone (route() refuses such ends before searching)
function astar(startIdx, goalIdx, model) {
  const { cols, rows, N, res } = M;
  const g = new Float64Array(N).fill(Infinity);
  const came = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const heap = new MinHeap();
  const goalLat = M.cellLat((goalIdx / cols) | 0), goalLng = M.cellLng(goalIdx % cols);
  const h = i => nmFast(M.cellLat((i / cols) | 0), M.cellLng(i % cols), goalLat, goalLng);
  const dLatNM = res * 60;
  const passable = i => {
    const m = model.multAt(i);
    if (m > 0) return m;
    return (i === startIdx || i === goalIdx) && !M.land[i] && !model.isZoneBlocked(i) ? SEVERE_FALLBACK_COST : -1;
  };

  g[startIdx] = 0;
  heap.push(startIdx, h(startIdx));
  let expanded = 0;
  while (heap.size) {
    const u = heap.pop();
    if (closed[u]) continue;
    if (u === goalIdx) break;
    closed[u] = 1;
    if (++expanded > MAX_EXPANSIONS) return null;
    const ur = (u / cols) | 0, uc = u % cols, mu = passable(u);
    for (const [dr, dc] of DIRS) {
      const vr = ur + dr, vc = uc + dc;
      if (vr < 0 || vc < 0 || vr >= rows || vc >= cols) continue;
      const v = vr * cols + vc;
      if (closed[v]) continue;
      const mv = passable(v);
      if (mv < 0) continue;
      // No squeezing diagonally between two land cells
      if (dr && dc && (M.land[ur * cols + vc] || M.land[vr * cols + uc])) continue;
      const dLngNM = res * 60 * Math.cos(toRad(M.cellLat(ur) + dr * res / 2));
      const step = dr && dc ? Math.hypot(dLatNM, dLngNM) : dr ? dLatNM : dLngNM;
      const ng = g[u] + step * (mu + mv) / 2;
      if (ng < g[v]) {
        g[v] = ng;
        came[v] = u;
        heap.push(v, ng + h(v) * (1 + 1e-6));
      }
    }
  }
  if (!Number.isFinite(g[goalIdx])) return null;

  const cells = [];
  for (let i = goalIdx; i !== -1; i = came[i]) cells.push(i);
  cells.reverse();
  return { cells, cost: cells.map(i => g[i]), expanded };
}

// Cost of a straight segment, walking every grid cell it crosses; Infinity if it touches land or an exclusion zone
function segmentCost(a, b, model, endsPassable) {
  const { res, cols, rows, bbox } = M;
  const x0 = (a[1] - bbox.lngMin) / res, y0 = (a[0] - bbox.latMin) / res;
  const x1 = (b[1] - bbox.lngMin) / res, y1 = (b[0] - bbox.latMin) / res;
  const dx = x1 - x0, dy = y1 - y0;
  let cx = Math.floor(x0), cy = Math.floor(y0);
  const ex = Math.floor(x1), ey = Math.floor(y1);
  const sx = Math.sign(dx), sy = Math.sign(dy);
  const tdx = dx ? Math.abs(1 / dx) : Infinity, tdy = dy ? Math.abs(1 / dy) : Infinity;
  let tx = dx > 0 ? (cx + 1 - x0) / dx : dx < 0 ? (x0 - cx) / -dx : Infinity;
  let ty = dy > 0 ? (cy + 1 - y0) / dy : dy < 0 ? (y0 - cy) / -dy : Infinity;
  const dist = nmFast(a[0], a[1], b[0], b[1]);
  const cellMult = (r, c) => {
    if (r < 0 || c < 0 || r >= rows || c >= cols) return -1;
    const i = r * cols + c, m = model.multAt(i);
    if (m > 0) return m;
    return !M.land[i] && !model.isZoneBlocked(i) && endsPassable(i) ? SEVERE_FALLBACK_COST : -1;
  };

  let t = 0, cost = 0;
  for (let guard = 0; guard < 100000; guard++) {
    const m = cellMult(cy, cx);
    if (m < 0) return Infinity;
    const tNext = Math.min(tx, ty, 1);
    cost += (tNext - t) * dist * m;
    t = tNext;
    if (t >= 1 || (cx === ex && cy === ey)) break;
    if (Math.abs(tx - ty) < 1e-12) {
      // Passing exactly through a corner: both side cells must be clear
      if (cellMult(cy, cx + sx) < 0 || cellMult(cy + sy, cx) < 0) return Infinity;
      cx += sx; cy += sy; tx += tdx; ty += tdy;
    } else if (tx < ty) { cx += sx; tx += tdx; }
    else { cy += sy; ty += tdy; }
  }
  return cost;
}

// Greedy line-of-sight smoothing; a shortcut is kept only if it costs no more than the grid path
// (0.5% tolerance absorbs rounding on exact diagonals, where both cost the same)
function smooth(path, model) {
  const pts = path.cells.map(i => [M.cellLat((i / M.cols) | 0), M.cellLng(i % M.cols)]);
  const first = path.cells[0], last = path.cells[path.cells.length - 1];
  const endsPassable = i => i === first || i === last;
  const keep = [0];
  let i = 0;
  while (i < pts.length - 1) {
    let best = i + 1, misses = 0;
    for (let k = i + 2; k < pts.length; k++) {
      if (segmentCost(pts[i], pts[k], model, endsPassable) <= (path.cost[k] - path.cost[i]) * 1.005) { best = k; misses = 0; }
      else if (++misses > 12) break;
    }
    keep.push(best);
    i = best;
  }
  return keep.map(k => pts[k]);
}

function measure(waypoints, model) {
  let distance = 0, riskNm = 0, maxRisk = 0, timeAt1kn = 0, bandNm = 0, zoneNm = 0, maxWind = 0, maxWave = 0;
  const near = new Map();
  for (let s = 1; s < waypoints.length; s++) {
    const [lat1, lng1] = waypoints[s - 1], [lat2, lng2] = waypoints[s];
    const d = haversineNM(lat1, lng1, lat2, lng2);
    const n = Math.max(1, Math.ceil(d / 2));
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      // Along-track distance gives a better arrival hour than the cost model's straight-line estimate
      const hours = model.speedKn ? (distance + d * t) / model.speedKn : undefined;
      const info = model.cellInfo(lat1 + (lat2 - lat1) * t, lng1 + (lng2 - lng1) * t, hours);
      const ds = d / n;
      riskNm += info.risk * ds;
      maxRisk = Math.max(maxRisk, info.risk);
      maxWind = Math.max(maxWind, info.wind);
      maxWave = Math.max(maxWave, info.wave);
      timeAt1kn += ds / (1 - SPEED_LOSS_AT_GALE * info.risk);
      // zone_nm stays 0 on every returned route; it is measured so a regression would show in the stored leg
      if (info.zone) { zoneNm += ds; near.set(info.zone.id, info.zone.name); }
      else if (info.band > 0) { bandNm += ds; near.set(info.bandZone.id, info.bandZone.name); }
    }
    distance += d;
  }
  return {
    distance_nm: distance,
    max_risk: maxRisk,
    mean_risk: distance ? riskNm / distance : 0,
    max_wind_kn: maxWind,
    max_wave_m: maxWave,
    caution_band_nm: bandNm,
    zone_nm: zoneNm,
    zones_near: [...near.values()],
    hoursAt: kn => timeAt1kn / kn
  };
}

// One leg from `from` to `to`. Throws RoutingError rather than return a route that enters an exclusion zone.
function route(from, to, model, fallbackModel) {
  const s = M.nearestSea(from.lat, from.lng);
  const t = M.nearestSea(to.lat, to.lng);
  if (!s) throw new RoutingError(`${from.label || 'Start'} is outside the Malaysian coverage area or too far from navigable water`);
  if (!t) throw new RoutingError(`${to.label || 'Goal'} is outside the Malaysian coverage area or too far from navigable water`);

  // Neither end may sit in an exclusion zone, or so close to one that no open cell can be reached
  for (const [p, label] of [[from, from.label || 'The start'], [s, from.label || 'The start'], [to, to.label || 'The goal'], [t, to.label || 'The goal']]) {
    const problem = storm.endpointProblem(model.zones, p, label, model.margin);
    if (problem) throw new RoutingError(problem);
  }

  let grid = s.index === t.index ? { cells: [s.index], cost: [0] } : astar(s.index, t.index, model);
  let used = model;
  if (!grid && fallbackModel) { grid = astar(s.index, t.index, fallbackModel); used = fallbackModel; }
  if (!grid) {
    // Say whether the exclusion zones are what closed the way, so the master knows what to change
    if (model.zones.length && s.index !== t.index) {
      const open = makeCostModel({ sample: () => ({ wind: 0, wave: 0, risk: 0, severe: false }) }, []);
      if (astar(s.index, t.index, open)) {
        throw new RoutingError(`No route from ${from.label || 'start'} to ${to.label || 'goal'} stays outside ${storm.describeZones(model.zones)}. ` +
          'Every way round passes through an exclusion zone, so no route was planned.');
      }
    }
    throw new RoutingError(`No sea route found from ${from.label || 'start'} to ${to.label || 'goal'}`);
  }

  const waypoints = grid.cells.length > 1 ? smooth(grid, used) : [[s.lat, s.lng], [t.lat, t.lng]];
  if (!s.snapped) waypoints[0] = [from.lat, from.lng];
  if (!t.snapped) waypoints[waypoints.length - 1] = [to.lat, to.lng];
  const rounded = waypoints.map(([la, ln]) => [+la.toFixed(5), +ln.toFixed(5)]);

  // Final check on the exact path the vessel will sail: refuse it if any point is inside a zone
  const check = storm.checkRoute(rounded, model.zones);
  if (!check.clear) {
    const v = check.violations[0];
    throw new RoutingError(`The route for ${from.label || 'this vessel'} would come within ${v.distance_nm.toFixed(1)} NM of the centre of ` +
      `${storm.describeZone(v.zone)}, so it was refused. No safe route was found.`);
  }

  return {
    waypoints: rounded,
    great_circle_nm: haversineNM(from.lat, from.lng, to.lat, to.lng),
    start_snap_nm: s.snapped ? haversineNM(from.lat, from.lng, s.lat, s.lng) : 0,
    goal_snap_nm: t.snapped ? haversineNM(to.lat, to.lng, t.lat, t.lng) : 0,
    through_severe_weather: used !== model,
    // Closest approach to each exclusion zone, measured outside its edge; a typhoon's forecast circles count
    // as one zone, reported at the circle the route comes closest to
    zone_clearance: Object.values(check.closest.reduce((by, c) => {
      // c.r is the radius that applies where the route comes closest (for a typhoon, at that forecast hour)
      const r = c.r;
      const z = { id: c.id, name: c.base || c.name, radius_nm: r, clearance_nm: +(c.min_nm - r).toFixed(2) };
      const k = c.id != null ? c.id : c.name;
      if (!by[k] || z.clearance_nm < by[k].clearance_nm) by[k] = z;
      return by;
    }, {})),
    expanded: grid.expanded || 0,
    ...measure(rounded, used)
  };
}

function pathLength(waypoints) {
  let d = 0;
  for (let i = 1; i < waypoints.length; i++) d += haversineNM(...waypoints[i - 1], ...waypoints[i]);
  return d;
}

// Position and heading after travelling `dist` NM along the path
function pointAtDistance(waypoints, dist) {
  let left = Math.max(0, dist);
  for (let i = 1; i < waypoints.length; i++) {
    const [a, b] = [waypoints[i - 1], waypoints[i]];
    const d = haversineNM(a[0], a[1], b[0], b[1]);
    if (left <= d || i === waypoints.length - 1) {
      const t = d ? Math.min(1, left / d) : 1;
      return { lat: a[0] + (b[0] - a[0]) * t, lng: a[1] + (b[1] - a[1]) * t, heading: bearing(a[0], a[1], b[0], b[1]), segment: i };
    }
    left -= d;
  }
  const p = waypoints[waypoints.length - 1];
  return { lat: p[0], lng: p[1], heading: 0, segment: waypoints.length - 1 };
}

function remainingPath(waypoints, travelledNm) {
  const p = pointAtDistance(waypoints, travelledNm);
  return [[p.lat, p.lng], ...waypoints.slice(p.segment)];
}

function boundsOf(points, margin) {
  const lats = points.map(p => p[0]), lngs = points.map(p => p[1]);
  return {
    latMin: Math.max(M.bbox.latMin, Math.min(...lats) - margin),
    latMax: Math.min(M.bbox.latMax, Math.max(...lats) + margin),
    lngMin: Math.max(M.bbox.lngMin, Math.min(...lngs) - margin),
    lngMax: Math.min(M.bbox.lngMax, Math.max(...lngs) + margin)
  };
}

// Earlier vessel slows down to arrive with the later one instead of racing ahead and idling
function jitPlan(v, serviceKn, hoursAtService, arrivalHours) {
  const minKn = Math.min(serviceKn, JIT_MIN_KN);
  const kn = Math.max(minKn, serviceKn * (arrivalHours ? hoursAtService / arrivalHours : 1));
  const sail = hoursAtService * serviceKn / kn;
  const wait = Math.max(0, arrivalHours - sail);
  const rate = s => v.engine_power_kw * v.sfoc * Math.pow(s / v.max_speed_knots, 3);
  const idle = v.engine_power_kw * IDLE_POWER_RATIO * v.sfoc;
  const racing = rate(serviceKn) * hoursAtService + idle * (arrivalHours - hoursAtService);
  const planned = rate(kn) * sail + idle * wait;
  const saved = Math.max(0, racing - planned);
  return { speed_kn: kn, service_kn: serviceKn, sail_hours: sail, wait_hours: wait, fuel_saved_kg: saved, co2_saved_kg: saved * (EF[v.fuel_type] || EF.HFO) };
}

// Each vessel meets the forecast at its own pace, so every leg gets its own time-aware models.
// The fallback only accepts forecast storm-force weather; both models block every exclusion zone.
function legModels(field, hazards, origin, speedKn) {
  return [
    makeCostModel(field, hazards, { origin, speedKn }),
    makeCostModel(field, hazards, { allowSevere: true, origin, speedKn })
  ];
}

// Single leg for one vessel, at its service speed
async function planRoute(vessel, to, hazards = []) {
  const from = { lat: vessel.current_lat, lng: vessel.current_lng, label: vessel.name };
  for (const p of [from, to]) {
    if (!M.inBounds(p.lat, p.lng)) throw new RoutingError(`${p.label || `Position ${p.lat}, ${p.lng}`} is outside the Malaysian coverage area`);
  }
  const field = await getWeatherField(boundsOf([[from.lat, from.lng], [to.lat, to.lng]], 1.5));
  const kn = vessel.max_speed_knots * SERVICE_SPEED_RATIO;
  const r = route(from, { ...to, label: 'the rendezvous point' }, ...legModels(field, hazards, from, kn));
  const hours = r.hoursAt(kn);
  return { route: r, speed_kn: kn, hours, weather_source: field.source, beyond_forecast: hours > FORECAST_HOURS };
}

// a, b: vessel rows (current_lat/lng); goal: {lat, lng} or null to place it on the sea path between them
async function planRendezvous({ a, b, goal, hazards = [] }) {
  const pa = { lat: a.current_lat, lng: a.current_lng, label: a.name };
  const pb = { lat: b.current_lat, lng: b.current_lng, label: b.name };
  const pts = [[pa.lat, pa.lng], [pb.lat, pb.lng]];
  if (goal) pts.push([goal.lat, goal.lng]);
  for (const [lat, lng] of pts) {
    if (!M.inBounds(lat, lng)) throw new RoutingError(`Position ${lat.toFixed(3)}, ${lng.toFixed(3)} is outside the Malaysian coverage area`);
  }

  const field = await getWeatherField(boundsOf(pts, 1.5));
  const sA = a.max_speed_knots * SERVICE_SPEED_RATIO;
  const sB = b.max_speed_knots * SERVICE_SPEED_RATIO;
  const modelsA = legModels(field, hazards, pa, sA);

  let goalPt = goal ? { lat: goal.lat, lng: goal.lng, source: 'designated' } : null;
  if (!goalPt) {
    const between = route(pa, pb, ...modelsA);
    const p = pointAtDistance(between.waypoints, between.distance_nm * sA / (sA + sB));
    goalPt = { lat: p.lat, lng: p.lng, source: 'computed' };
  }
  const snap = M.nearestSea(goalPt.lat, goalPt.lng);
  if (!snap) throw new RoutingError('The rendezvous point is too far from navigable water');
  const goalSea = { lat: snap.lat, lng: snap.lng, label: 'the rendezvous point' };
  if (!snap.snapped) { goalSea.lat = goalPt.lat; goalSea.lng = goalPt.lng; }
  // Both ships must be able to wait at the meeting point, so it must be outside every exclusion zone too
  const goalProblem = storm.endpointProblem(modelsA[0].zones, goalSea, 'The rendezvous point', modelsA[0].margin);
  if (goalProblem) {
    throw new RoutingError(`${goalProblem}. ${goalPt.source === 'designated' ? 'Choose another meeting point, or' : 'Set a meeting point by hand, or'} move or shrink the zone (a typhoon from an advisory changes only with a new advisory).`);
  }

  const legA = route(pa, goalSea, ...modelsA);
  const legB = route(pb, goalSea, ...legModels(field, hazards, pb, sB));
  const tA = legA.hoursAt(sA), tB = legB.hoursAt(sB), arrival = Math.max(tA, tB);

  return {
    goal: {
      lat: +goalSea.lat.toFixed(5), lng: +goalSea.lng.toFixed(5),
      source: goalPt.source,
      snapped_nm: snap.snapped ? haversineNM(goalPt.lat, goalPt.lng, snap.lat, snap.lng) : 0
    },
    // Past forecast_hours a leg is costed with the final forecast hour; beyond_forecast says when that happened
    weather: { source: field.source, max_wind_kn: field.maxWind, max_wave_m: field.maxWave,
      forecast_hours: FORECAST_HOURS, beyond_forecast: Math.max(tA, tB) > FORECAST_HOURS },
    arrival_hours: arrival,
    legs: [
      { vessel: a, route: legA, ...jitPlan(a, sA, tA, arrival) },
      { vessel: b, route: legB, ...jitPlan(b, sB, tB, arrival) }
    ]
  };
}

module.exports = {
  RoutingError, planRendezvous, planRoute, route, makeCostModel,
  haversineNM, bearing, pathLength, pointAtDistance, remainingPath, boundsOf, inBounds: M.inBounds
};
