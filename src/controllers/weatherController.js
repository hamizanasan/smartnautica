'use strict';
const https = require('https');
const db = require('../models/database');
const forecastGrid = require('../services/forecastGrid');

// ── HTTP fetch helper ────────────────────────────────────────────────────────
function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let body = '';
      res.on('data', c => (body += c));
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error(`JSON parse: ${e.message}`)); }
      });
    }).on('error', reject);
  });
}

// ── In-memory cache (10-min TTL) ─────────────────────────────────────────────
const _cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

function cacheGet(key) {
  const e = _cache.get(key);
  return e && Date.now() - e.t < CACHE_TTL ? e.d : null;
}
function cacheSet(key, data) { _cache.set(key, { d: data, t: Date.now() }); }

// ── Derive maritime safety metrics from raw values ───────────────────────────
function deriveMetrics(windSpeed, waveHeight, visibilityM, weatherCode) {
  const visibility = +Math.min(visibilityM / 1852, 20).toFixed(1);
  const seaState =
    waveHeight < 0.1 ? 0 : waveHeight < 0.5 ? 1 : waveHeight < 1.25 ? 2 :
    waveHeight < 2.5 ? 3 : waveHeight < 4 ? 5 : waveHeight < 6 ? 7 : 9;
  const stormAlert = windSpeed > 28 || waveHeight > 3.5;
  const safeForSTS = windSpeed < 20 && waveHeight < 2.0 && visibility >= 3;
  const conditions =
    weatherCode >= 95 ? 'Thunderstorm' :
    weatherCode >= 80 ? 'Rain Showers' :
    weatherCode >= 61 ? 'Rain' :
    weatherCode >= 45 ? 'Fog / Mist' :
    windSpeed > 30 ? 'Storm' :
    windSpeed > 22 ? 'Rough Seas' :
    windSpeed > 15 ? 'Moderate Breeze' :
    windSpeed > 8  ? 'Light Breeze' : 'Calm';
  const wcfRecommended =
    waveHeight < 0.5 ? 0.00 : waveHeight < 1.25 ? 0.01 :
    waveHeight < 2.5 ? 0.03 : waveHeight < 4 ? 0.06 : 0.10;
  return { visibility, seaState, stormAlert, safeForSTS, conditions, wcfRecommended };
}

// ── OCIMF STS go / no-go from point weather ─────────────────────────────────
// No-go: wave above 2.0 m, wind above 30 kn or visibility under 0.5 NM. Caution: wind above 20 kn.
const STS_LIMITS = { waveNoGo: 2.0, windNoGo: 30, windCaution: 20, visNoGo: 0.5 };
function stsVerdict(w) {
  const noGo = [], caution = [];
  if (w.waveHeight > STS_LIMITS.waveNoGo) noGo.push(`wave ${w.waveHeight} m is over the ${STS_LIMITS.waveNoGo} m limit`);
  if (w.windSpeed > STS_LIMITS.windNoGo) noGo.push(`wind ${w.windSpeed} kn is over the ${STS_LIMITS.windNoGo} kn abort limit`);
  else if (w.windSpeed > STS_LIMITS.windCaution) caution.push(`wind ${w.windSpeed} kn is over the ${STS_LIMITS.windCaution} kn caution level`);
  if (w.visibility != null && w.visibility < STS_LIMITS.visNoGo) noGo.push(`visibility ${w.visibility} NM is under ${STS_LIMITS.visNoGo} NM`);
  return noGo.length ? { level: 'no-go', reasons: noGo } : caution.length ? { level: 'caution', reasons: caution } : { level: 'go', reasons: [] };
}

// ── Live fetch from Open-Meteo (weather + marine APIs) ───────────────────────
async function fetchLiveWeather(lat, lng) {
  const [weather, marine] = await Promise.all([
    fetchJSON(
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}` +
      `&current=windspeed_10m,winddirection_10m,visibility,weathercode,precipitation` +
      `&wind_speed_unit=kn&timezone=auto`
    ),
    fetchJSON(
      `https://marine-api.open-meteo.com/v1/marine?latitude=${lat}&longitude=${lng}` +
      `&current=wave_height,wave_direction,wave_period,swell_wave_height`
    )
  ]);

  const c = weather.current;
  const m = marine.current;

  const windSpeed    = +(c.windspeed_10m    ?? 0).toFixed(1);
  const windDir      = Math.round(c.winddirection_10m ?? 0);
  const waveHeight   = +(m.wave_height      ?? 0).toFixed(2);
  const swellHeight  = +(m.swell_wave_height ?? 0).toFixed(2);
  const wavePeriod   = +(m.wave_period      ?? 0).toFixed(1);
  const waveDir      = Math.round(m.wave_direction ?? 0);
  const visibilityM  = c.visibility ?? 10000;
  const weatherCode  = c.weathercode ?? 0;
  const precipitation = +(c.precipitation ?? 0).toFixed(1);

  const metrics = deriveMetrics(windSpeed, waveHeight, visibilityM, weatherCode);

  return {
    lat: +lat, lng: +lng,
    windSpeed, windDirection: windDir,
    waveHeight, swellHeight, wavePeriod, waveDirection: waveDir,
    precipitation, weatherCode,
    stormProximity: null,
    timestamp: c.time ?? new Date().toISOString(),
    source: 'live',
    ...metrics
  };
}

// ── Simulation fallback (monsoon-aware, used when API unreachable) ────────────
function simulateWeather(lat, lng) {
  const season = new Date().getMonth();
  const isNE = season >= 10 || season <= 2;
  const isSW = season >= 5 && season <= 8;
  const baseWind = isNE ? 18 : isSW ? 15 : 8;
  const baseWave = isNE ? 2.5 : isSW ? 2.0 : 0.8;
  const ws = Math.max(2, baseWind + (Math.random() - 0.5) * 6);
  const wh = Math.max(0.3, baseWave + (Math.random() - 0.5) * 0.8);
  const visM = ws > 25 ? 3 * 1852 : ws > 18 ? 6 * 1852 : 12 * 1852;
  const metrics = deriveMetrics(ws, wh, visM, 0);
  return {
    lat: +lat, lng: +lng,
    windSpeed: +ws.toFixed(1), windDirection: 45,
    waveHeight: +wh.toFixed(2), swellHeight: 0, wavePeriod: 0, waveDirection: 0,
    precipitation: 0, weatherCode: 0,
    stormProximity: metrics.stormAlert ? Math.round(Math.random() * 150 + 50) : null,
    timestamp: new Date().toISOString(),
    source: 'simulated',
    ...metrics
  };
}

// ── Public getter: cache → live → fallback ───────────────────────────────────
async function getWeather(lat, lng) {
  const key = `${(+lat).toFixed(3)},${(+lng).toFixed(3)}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  try {
    const data = await fetchLiveWeather(lat, lng);
    cacheSet(key, data);
    return data;
  } catch (err) {
    console.warn(`[weather] Open-Meteo failed (${key}): ${err.message} — using simulation`);
    const data = simulateWeather(lat, lng);
    cacheSet(key, data);
    return data;
  }
}

// ── Controllers ───────────────────────────────────────────────────────────────
const weatherController = {

  async showDashboard(req, res) {
    const locations = db.prepare('SELECT * FROM sts_locations WHERE is_active = 1').all();
    const weatherData = await Promise.all(
      locations.map(async l => ({
        ...l,
        weather: await getWeather(l.coordinates_lat, l.coordinates_lng)
      }))
    );
    res.render('weather/index', {
      title: 'Weather Routing — SmartNautica',
      weatherData,
      user: res.locals.user,
      activePage: 'weather'
    });
  },

  async apiWeather(req, res) {
    const lat = parseFloat(req.query.lat) || 5.28;
    const lng = parseFloat(req.query.lng) || 115.24;
    const weather = await getWeather(lat, lng);

    if (req.query.operation_id) {
      try {
        db.prepare(`
          INSERT INTO weather_logs
            (operation_id, latitude, longitude, wind_speed_knots, wave_height_m,
             visibility_nm, storm_alert, storm_proximity_nm, weather_condition, sea_state)
          VALUES (?,?,?,?,?,?,?,?,?,?)
        `).run(
          req.query.operation_id, weather.lat, weather.lng,
          weather.windSpeed, weather.waveHeight, weather.visibility,
          weather.stormAlert ? 1 : 0, weather.stormProximity || null,
          weather.conditions, weather.seaState
        );
      } catch (_) {}
    }
    res.json(weather);
  },

  // Fleet movement over the forecast map (the Map page for every role)
  showForecastMap(req, res) {
    res.render('weather/forecast', {
      title: 'Weather Forecast — SmartNautica',
      user: res.locals.user,
      activePage: 'map'
    });
  },

  // Gridded 72-hour forecast for the interactive weather map
  async apiForecastGrid(req, res) {
    try {
      res.set('Cache-Control', 'private, max-age=300');
      res.json(await forecastGrid.clientGrid());
    } catch (err) {
      console.error('[forecast grid]', err);
      res.status(500).json({ error: err.message });
    }
  },

  async apiForecast(req, res) {
    const lat = parseFloat(req.query.lat) || 5.28;
    const lng = parseFloat(req.query.lng) || 115.24;

    try {
      const [weatherFc, marineFc] = await Promise.all([
        fetchJSON(
          `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}` +
          `&hourly=windspeed_10m,winddirection_10m,visibility,weathercode` +
          `&wind_speed_unit=kn&forecast_days=3&timezone=auto`
        ),
        fetchJSON(
          `https://marine-api.open-meteo.com/v1/marine?latitude=${lat}&longitude=${lng}` +
          `&hourly=wave_height,swell_wave_height&forecast_days=3`
        )
      ]);

      const times = weatherFc.hourly.time;
      const forecast = [];
      for (let i = 0; i < times.length; i += 6) {
        const ws = +(weatherFc.hourly.windspeed_10m[i] ?? 0).toFixed(1);
        const wh = +(marineFc.hourly.wave_height[i] ?? 0).toFixed(2);
        const visM = weatherFc.hourly.visibility[i] ?? 10000;
        const wcode = weatherFc.hourly.weathercode[i] ?? 0;
        const metrics = deriveMetrics(ws, wh, visM, wcode);
        forecast.push({
          hour: i,
          timestamp: times[i],
          windSpeed: ws,
          waveHeight: wh,
          ...metrics
        });
      }
      res.json(forecast);
    } catch (_) {
      // Fallback: synthetic 6-hour steps
      const fallback = [];
      for (let h = 0; h < 72; h += 6) {
        const s = simulateWeather(lat, lng);
        fallback.push({ hour: h, timestamp: new Date(Date.now() + h * 3600000).toISOString(), ...s });
      }
      res.json(fallback);
    }
  }
};

module.exports = weatherController;
module.exports.getWeather = getWeather;
module.exports.stsVerdict = stsVerdict;
module.exports.STS_LIMITS = STS_LIMITS;
