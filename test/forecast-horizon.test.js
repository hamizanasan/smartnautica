'use strict';
// The 7-day forecast grid: request length, the map's frame steps, and the sampler's horizon. No network:
// the sampler is checked on a synthetic grid whose every value is its own forecast hour.
//   npm test
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fg = require('../src/services/forecastGrid');

describe('forecast horizon', () => {
  test('covers seven days, of which the first three are the confident part', () => {
    assert.equal(fg.HOURS, 168);
    assert.equal(fg.CONFIDENT_HOURS, 72);
  });

  test('asks Open-Meteo for enough whole days, and under the two-week mark that costs extra calls', () => {
    // The grid starts at the current hour, up to 23 h into a GMT day, and needs HOURS more after it
    assert.ok(fg.FORECAST_DAYS * 24 >= 23 + fg.HOURS, `${fg.FORECAST_DAYS} days cannot cover hour 23 + ${fg.HOURS} h`);
    assert.ok(fg.FORECAST_DAYS <= 14);
  });
});

describe('map frames', () => {
  test('every 3 h for three days, then every 6 h to the end of the week', () => {
    const h = fg.clientFrameHours(0);
    assert.equal(h[0], 0);
    assert.equal(h[h.length - 1], 168);
    for (let i = 1; i < h.length; i++) assert.equal(h[i] - h[i - 1], h[i - 1] < 72 ? 3 : 6, `step after +${h[i - 1]} h`);
    assert.ok(h.includes(72), 'a frame falls exactly on the end of the confident part');
    assert.equal(h.length, 25 + 16);
  });

  test('a grid fetched earlier never offers frames past its last hour', () => {
    for (const offset of [1, 2, 5]) {
      const h = fg.clientFrameHours(offset);
      assert.ok(offset + h[h.length - 1] <= fg.HOURS, `offset ${offset}`);
      assert.ok(fg.HOURS - (offset + h[h.length - 1]) < 6, `offset ${offset} drops at most one far step`);
    }
  });
});

describe('sampler', () => {
  // Every cell holds its frame's hour, so sampling returns the lead time actually used
  const N = fg.ROWS * fg.COLS, FRAMES = fg.HOURS + 1;
  const wind = new Float32Array(FRAMES * N);
  for (let h = 0; h < FRAMES; h++) wind.fill(h, h * N, (h + 1) * N);
  const g = { source: 'live', start: Math.floor(Date.now() / 3600000) * 3600000, fetched: Date.now(), fields: { wind } };
  const at = fg.sampler(g);
  const lead = Date.now() / 3600000 - g.start / 3600000;   // minutes past the hour, in hours

  test('uses the forecast for the hour asked, well past the old 72-hour limit', () => {
    for (const h of [24, 72, 100, 150, 167]) {
      assert.ok(Math.abs(at('wind', 5, 110, h) - (h + lead)) < 1e-3, `+${h} h`);
    }
    assert.ok(at('wind', 5, 110, 120) > at('wind', 5, 110, 73), 'weather after hour 72 is no longer frozen');
  });

  test('holds the final forecast hour beyond the seven days', () => {
    assert.equal(at('wind', 5, 110, 200), fg.HOURS);
    assert.equal(at('wind', 5, 110, 500), fg.HOURS);
  });
});
