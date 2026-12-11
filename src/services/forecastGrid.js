'use strict';
// Hourly forecast lattice over the South-East Asia maritime corridor (Open-Meteo).
// The weather map and the router read the same grid, so both see the same weather at the same hour.
const fs = require('fs');
const path = require('path');

const BBOX = { latMin: -1.5, latMax: 12, lngMin: 98, lngMax: 122 };
const STEP = 1.5;
const ROWS = Math.round((BBOX.latMax - BBOX.latMin) / STEP) + 1;
const COLS = Math.round((BBOX.lngMax - BBOX.lngMin) / STEP) + 1;
const N = ROWS * COLS;
// Seven days ahead (Open-Meteo's default length). The first three days are the high-confidence part used for
// STS decisions; days 4 to 7 serve voyage routing and planning, and the map marks them as lower confidence.
const HOURS = 168;
const CONFIDENT_HOURS = 72;
const FRAMES = HOURS + 1;
// Whole days covering the current hour plus HOURS (Open-Meteo days start at 00:00 GMT)
const FORECAST_DAYS = Math.ceil(HOURS / 24) + 1;
// 170 points × 2 APIs = 340 Open-Meteo calls per refresh (free tier: 600/min, 5 000/h, 10 000/day). Eight days
// stays under the 2-week mark past which Open-Meteo counts one location as more than one call.
const LIVE_TTL = 60 * 60 * 1000;
const FALLBACK_TTL = 5 * 60 * 1000;
const CACHE_FILE = path.join(__dirname, '../../data/forecast-cache.json');

const FIELDS = ['wind', 'dir', 'gust', 'precip', 'pressure', 'temp', 'humidity', 'wave', 'wave_dir', 'wave_period'];
const ATMOS = {
  wind_speed_10m: 'wind', wind_direction_10m: 'dir', wind_gusts_10m: 'gust', precipitation: 'precip',
  pressure_msl: 'pressure', temperature_2m: 'temp', relative_humidity_2m: 'humidity'
};
const MARINE = { wave_height: 'wave', wave_direction: 'wave_dir', wave_period: 'wave_period' };

let _grid = null;
let _pending = null;

const latOf = i => BBOX.latMin + i * STEP;
const lngOf = j => BBOX.lngMin + j * STEP;

async function getJSON(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  return Array.isArray(j) ? j : [j];
}

function emptyFields() {
  return Object.fromEntries(FIELDS.map(f => [f, new Float32Array(FRAMES * N).fill(NaN)]));
}

async function fetchLive() {
  const lats = [], lngs = [];
  for (let i = 0; i < ROWS; i++) for (let j = 0; j < COLS; j++) { lats.push(latOf(i)); lngs.push(lngOf(j)); }
  const q = `latitude=${lats.join(',')}&longitude=${lngs.join(',')}&forecast_days=${FORECAST_DAYS}&timeformat=unixtime&timezone=GMT`;
  const [wx, mx] = await Promise.all([
    getJSON(`https://api.open-meteo.com/v1/forecast?${q}&hourly=${Object.keys(ATMOS).join(',')}&wind_speed_unit=kn`),
    getJSON(`https://marine-api.open-meteo.com/v1/marine?${q}&hourly=${Object.keys(MARINE).join(',')}`)
  ]);
  if (wx.length !== N || mx.length !== N) throw new Error(`expected ${N} points, got ${wx.length}/${mx.length}`);

  const start = Math.floor(Date.now() / 3600000) * 3600000;
  const fields = emptyFields();
  const copy = (resp, map) => resp.forEach((p, cell) => {
    const t0 = p.hourly.time.indexOf(start / 1000);
    if (t0 < 0) throw new Error('forecast does not cover the current hour');
    for (const [api, f] of Object.entries(map)) {
      const src = p.hourly[api];
      for (let h = 0; h < FRAMES; h++) {
        const v = src[t0 + h];
        if (v != null) fields[f][h * N + cell] = v;
      }
    }
  });
  copy(wx, ATMOS);
  copy(mx, MARINE);
  return { source: 'live', start, fetched: Date.now(), fields };
}

// North-east monsoon flow with two westward-drifting squall lines; used only when Open-Meteo is unreachable
function simulated() {
  const start = Math.floor(Date.now() / 3600000) * 3600000;
  const m = new Date().getMonth();
  const ne = m >= 10 || m <= 2, sw = m >= 5 && m <= 8;
  const fields = emptyFields();
  for (let h = 0; h < FRAMES; h++) {
    for (let i = 0; i < ROWS; i++) for (let j = 0; j < COLS; j++) {
      const lat = latOf(i), lng = lngOf(j), k = h * N + i * COLS + j;
      const open = Math.min(1, Math.max(0.35, (lng - 100) / 8)); // sheltered in the Strait of Malacca
      const cell1 = Math.exp(-(((lng - (118 - h * 0.18)) / 2.2) ** 2 + ((lat - 6.5) / 1.6) ** 2));
      const cell2 = Math.exp(-(((lng - (111 - h * 0.12)) / 1.8) ** 2 + ((lat - 3 + h * 0.02) / 1.4) ** 2));
      const base = (ne ? 16 : sw ? 13 : 8) * open + 3 * Math.sin(lat * 0.9 + lng * 0.5 + h / 6);
      const wind = Math.max(2, base + 14 * cell1 + 9 * cell2);
      fields.wind[k] = wind;
      fields.dir[k] = (ne ? 45 : sw ? 225 : 120) + 25 * Math.sin(lng * 0.4 + h / 12);
      fields.gust[k] = wind * 1.4;
      fields.precip[k] = Math.max(0, 12 * cell1 + 8 * cell2 + 0.6 * Math.sin(lat * 2.1 + lng * 1.3 + h / 3) - 0.3);
      fields.pressure[k] = 1010 - 6 * cell1 - 3 * cell2 + 1.2 * Math.sin((h + lng / 15) * Math.PI / 12);
      fields.temp[k] = 28 + 1.6 * Math.sin((h + lng / 15 - 8) * Math.PI / 12) - 2 * cell1;
      fields.humidity[k] = Math.min(100, 76 + 18 * (cell1 + cell2) + 5 * Math.sin(h / 4));
      fields.wave[k] = Math.max(0.3, wind * 0.09 * open);
      fields.wave_dir[k] = fields.dir[k];
      fields.wave_period[k] = 4 + fields.wave[k] * 1.5;
    }
  }
  return { source: 'simulated', start, fetched: Date.now(), fields };
}

function saveCache(g) {
  try {
    const fields = Object.fromEntries(FIELDS.map(f => [f, Array.from(g.fields[f], v => Number.isNaN(v) ? null : +v.toFixed(2))]));
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ source: g.source, start: g.start, fetched: g.fetched, fields }));
  } catch (err) { console.warn('[forecast] could not write cache:', err.message); }
}

function loadCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (Date.now() - raw.fetched > LIVE_TTL) return null;
    // A cache from a different horizon or grid (the old 72-hour one) is fetched again
    if (FIELDS.some(f => !raw.fields[f] || raw.fields[f].length !== FRAMES * N)) return null;
    const fields = Object.fromEntries(FIELDS.map(f => [f, Float32Array.from(raw.fields[f], v => v == null ? NaN : v)]));
    return { ...raw, fields };
  } catch { return null; }
}

function fresh(g) {
  return g && Date.now() - g.fetched < (g.source === 'live' ? LIVE_TTL : FALLBACK_TTL);
}

async function getGrid() {
  if (fresh(_grid)) return _grid;
  if (!_grid) {
    const cached = loadCache();
    if (fresh(cached)) return (_grid = cached);
  }
  if (_pending) return _pending;
  _pending = fetchLive()
    .then(g => { saveCache(g); return g; })
    .catch(err => {
      console.warn(`[forecast] Open-Meteo unavailable (${err.message}), using seasonal simulation`);
      return simulated();
    })
    .then(g => (_grid = g))
    .finally(() => { _pending = null; });
  return _pending;
}

// Hours ahead of `now`, counted from the grid's first frame and clamped to the forecast horizon
function hourIndex(g, hoursAhead) {
  const h = (Date.now() - g.start) / 3600000 + (hoursAhead || 0);
  return Math.max(0, Math.min(HOURS, h));
}

// Bilinear in space, linear in time; NaN corners (land, for waves) are skipped
function sampler(g) {
  return function sample(field, lat, lng, hoursAhead) {
    const arr = g.fields[field];
    const th = hourIndex(g, hoursAhead), h0 = Math.floor(th), h1 = Math.min(HOURS, h0 + 1), ft = th - h0;
    const y = Math.max(0, Math.min(ROWS - 1, (lat - BBOX.latMin) / STEP));
    const x = Math.max(0, Math.min(COLS - 1, (lng - BBOX.lngMin) / STEP));
    const i = Math.min(ROWS - 2, Math.floor(y)), j = Math.min(COLS - 2, Math.floor(x)), fy = y - i, fx = x - j;
    let sum = 0, wsum = 0;
    for (const [di, dj, w] of [[0, 0, (1 - fy) * (1 - fx)], [0, 1, (1 - fy) * fx], [1, 0, fy * (1 - fx)], [1, 1, fy * fx]]) {
      const c = (i + di) * COLS + j + dj;
      const a = arr[h0 * N + c], b = arr[h1 * N + c];
      const v = Number.isNaN(a) ? b : Number.isNaN(b) ? a : a + (b - a) * ft;
      if (!Number.isNaN(v) && w > 0) { sum += v * w; wsum += w; }
    }
    return wsum ? sum / wsum : NaN;
  };
}

// Frames for the browser map, which interpolates the hours in between: every 3 h for the confident first three
// days, then every 6 h to the end of the week, which keeps the download small (about 1.6 × the old 3-day grid)
const NEAR_STEP = 3, FAR_STEP = 6;
function clientFrameHours(offset) {
  const out = [];
  for (let rel = 0; rel <= HOURS - offset; rel += rel < CONFIDENT_HOURS ? NEAR_STEP : FAR_STEP) out.push(rel);
  return out;
}

async function clientGrid() {
  const g = await getGrid();
  const offset = Math.min(HOURS, Math.floor((Date.now() - g.start) / 3600000));
  const hours = clientFrameHours(offset);   // hours after the first frame
  const frames = hours.map(rel => offset + rel);
  const fields = {};
  for (const f of FIELDS) {
    const out = [];
    const dp = f === 'wave' || f === 'precip' ? 2 : f === 'dir' || f === 'wave_dir' || f === 'humidity' ? 0 : 1;
    for (const h of frames) {
      for (let c = 0; c < N; c++) {
        const v = g.fields[f][h * N + c];
        out.push(Number.isNaN(v) ? null : +v.toFixed(dp));
      }
    }
    fields[f] = out;
  }
  return {
    source: g.source,
    model: g.source === 'live' ? 'Open-Meteo best match (ECMWF / GFS / ICON blend) + Open-Meteo Marine' : 'Seasonal simulation (Open-Meteo unreachable)',
    fetched: g.fetched,
    bbox: BBOX, step: STEP, rows: ROWS, cols: COLS,
    frame_hours: NEAR_STEP,                 // step of the first frames (older clients)
    hours,                                  // hour of every frame after the first; steps widen after day 3
    confident_hours: CONFIDENT_HOURS,       // beyond this the map marks the forecast as lower confidence
    times: frames.map(h => g.start + h * 3600000),
    fields
  };
}

module.exports = { BBOX, STEP, ROWS, COLS, HOURS, CONFIDENT_HOURS, FORECAST_DAYS, getGrid, sampler, clientGrid, clientFrameHours };
