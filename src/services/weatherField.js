'use strict';
// Wind/wave risk for routing, read from the shared hourly forecast grid so a route is costed
// with the weather expected when the vessel gets there, not the weather at departure
const forecast = require('./forecastGrid');

const clamp01 = x => Math.max(0, Math.min(1, x));

// 0 below 15 kn / 1.5 m, 1 at gale force (34 kn) or 4 m waves
function riskOf(windKn, waveM) {
  return Math.max(clamp01((windKn - 15) / (34 - 15)), clamp01((waveM - 1.5) / (4 - 1.5)));
}
// Storm force or very high seas: not navigable for STS-class tankers
const isSevere = (windKn, waveM) => windKn >= 48 || waveM >= 6;

async function getWeatherField(bounds) {
  const g = await forecast.getGrid();
  const at = forecast.sampler(g);

  // hoursAhead: forecast lead time; coastal cells with no wave model value fall back to a wind-driven sea
  function sample(lat, lng, hoursAhead = 0) {
    const wind = at('wind', lat, lng, hoursAhead) || 0;
    let wave = at('wave', lat, lng, hoursAhead);
    if (Number.isNaN(wave)) wave = wind * 0.08;
    return { wind, wave, risk: riskOf(wind, wave), severe: isSevere(wind, wave), hours: hoursAhead };
  }

  // Worst conditions inside the bounds over the next day, for the plan summary
  let maxWind = 0, maxWave = 0, points = 0;
  for (let lat = bounds.latMin; lat <= bounds.latMax; lat += forecast.STEP / 2) {
    for (let lng = bounds.lngMin; lng <= bounds.lngMax; lng += forecast.STEP / 2) {
      for (let h = 0; h <= 24; h += 6) {
        const s = sample(lat, lng, h);
        maxWind = Math.max(maxWind, s.wind);
        maxWave = Math.max(maxWave, s.wave);
      }
      points++;
    }
  }

  return { source: g.source, sample, maxWind, maxWave, points };
}

module.exports = { getWeatherField, riskOf };
