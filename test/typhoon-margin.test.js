'use strict';
// Typhoon safety margin (src/services/typhoonMargin.js) and how routing and the typhoon service use it:
// the fixed radius against the forecast swath (the larger governs), the exclusion area along the forecast track
// covering every point the rule forbids, semicircles, advisory input checks, and the notes after a re-plan.
//   npm test
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DB_FILE = path.join(os.tmpdir(), `sn-typhoon-margin-${crypto.randomBytes(6).toString('hex')}.db`);
process.env.SN_DB_PATH = DB_FILE;

const margin = require('../src/services/typhoonMargin');
const storm = require('../src/services/stormAvoidance');
const typhoons = require('../src/services/typhoonService');
const db = require('../src/models/database');

after(() => {
  db.close();
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) fs.rmSync(f, { force: true });
});

// A westward-moving typhoon in the scenario's size: R34 160 NM, 12 kn
const row = (o = {}) => ({ id: 7, name: 'Typhoon Test', kind: 'typhoon', active: 1, center_lat: 5, center_lng: 115,
  exclusion_radius_nm: 260, r34_nm: 160, motion_deg: 270, motion_kn: 12, horizon_h: 48, ...o });

describe('the margin rule', () => {
  test('fixed radius is R34 + 100 NM, never under 250 NM', () => {
    assert.equal(margin.fixedRadius(160), 260);
    assert.equal(margin.fixedRadius(100), 250);
    assert.equal(margin.fixedRadius(300), 400);
  });
  test('the fixed radius governs first; the 1-2-3 swath governs once it is wider', () => {
    assert.deepEqual([0, 24, 48, 72].map(t => margin.radiusAt(160, t).r), [260, 260, 360, 460]);
    assert.equal(margin.radiusAt(160, 12).controls, 'fixed');
    assert.equal(margin.radiusAt(160, 24).controls, 'fixed');   // equal: the fixed radius is named
    assert.equal(margin.radiusAt(160, 30).controls, 'forecast');
    assert.equal(margin.switchHours(160), 24);
    assert.equal(margin.switchHours(100), 36);                   // floor 250 = 100 + 150 NM of error
  });
  test('the summary says which boundary governs over the period', () => {
    assert.equal(margin.summary(row({ horizon_h: 24 })).switch_h, null);
    const s = margin.summary(row({ horizon_h: 48 }));
    assert.equal(s.switch_h, 24);
    assert.equal(s.end.r, 360);
    assert.equal(s.end.controls, 'forecast');
  });
});

describe('the exclusion area along the forecast track', () => {
  const zones = storm.zonesOf([row()]);
  test('every point the continuous rule forbids is inside the area', () => {
    const a = margin.advisoryOf(row());
    for (let t = 0; t <= a.horizon; t += 0.25) {
      const c = margin.centreAt(a, t), r = margin.radiusAt(a.r34, t).r;
      for (let b = 0; b < 360; b += 15) {
        for (const d of [r - 0.5, r - 5, r / 2]) {
          const p = storm.offset(c.lat, c.lng, b, d);
          if (margin.distanceNm(p.lat, p.lng, c.lat, c.lng) > r) continue;   // only points the rule really forbids
          assert.ok(storm.zoneAt(zones, p.lat, p.lng), `not covered: +${t} h, bearing ${b}°, ${d} NM`);
        }
      }
    }
  });
  test('it does not reach beyond the rule: just outside, behind the storm and beside its track', () => {
    for (const [b, d] of [[90, 261], [0, 261], [180, 261]]) {
      const p = storm.offset(5, 115, b, d);
      assert.equal(storm.zoneAt(zones, p.lat, p.lng), null, `bearing ${b}°, ${d} NM`);
    }
  });
  test('a ship just outside the fixed radius of a storm moving away is not inside (regression)', () => {
    // Seen in testing: 251.7 NM from a typhoon with R34 100 NM moving 280°, with the ship to its east
    const h = row({ center_lat: 6, center_lng: 111, r34_nm: 100, motion_deg: 280, motion_kn: 10, horizon_h: 48 });
    const z = storm.zonesOf([h]);
    const p = storm.offset(6, 111, 100, 252);
    assert.equal(storm.zoneAt(z, p.lat, p.lng), null);
    const q = storm.offset(6, 111, 100, 249);
    assert.ok(storm.zoneAt(z, q.lat, q.lng));
  });
  test('a route\'s clearance is measured to the rule exactly', () => {
    const p = storm.offset(5, 115, 180, 300), q = storm.offset(5, 115, 180, 320);
    const c = storm.checkRoute([[p.lat, p.lng], [q.lat, q.lng]], zones);
    const gap = Math.min(...c.closest.map(k => k.min_nm - k.r));
    assert.ok(Math.abs(gap - 40) < 0.6, `gap ${gap}`);
    assert.equal(c.clear, true);
  });
  test('a stationary typhoon is one circle that widens with the forecast', () => {
    const z = storm.zonesOf([row({ motion_kn: 0 })]);
    assert.ok(z.every(c => c.lat === 5 && c.lng === 115));
    assert.equal(Math.max(...z.map(c => c.r)), 360);
  });
  test('older zones stay one circle; messages name a typhoon once', () => {
    const plain = storm.zonesOf([{ id: 1, name: 'Old', active: 1, center_lat: 4, center_lng: 112, exclusion_radius_nm: 30 }]);
    assert.equal(plain.length, 1);
    assert.equal(plain[0].r, 30);
    assert.equal(zones.length, 8);   // 48 h in 6-hour stretches (the swath takes over at a knot, +24 h)
    assert.ok(zones.every(z => z.id === 7 && z.base === 'Typhoon Test' && z.seg));
    const text = storm.describeZones(zones);
    assert.equal(text.match(/Typhoon Test/g).length, 1);
    assert.match(text, /Typhoon Test's forecast exclusion area \(260–360 NM from the forecast centre\)/);
  });
});

describe('a position against the storm', () => {
  test('northern hemisphere: right of the track is the dangerous semicircle', () => {
    assert.equal(margin.relate(row(), 7, 115).semicircle, 'dangerous');    // north of a westward storm
    assert.equal(margin.relate(row(), 3, 115).semicircle, 'navigable');    // south of it
    assert.equal(margin.relate(row(), 5, 110).ahead, true);
    assert.equal(margin.relate(row(), 5, 119).ahead, false);
    assert.equal(margin.relate(row({ motion_kn: 0 }), 7, 115).semicircle, 'stationary');
  });
  test('clearance is the least over the forecast, and inside is flagged', () => {
    const p = storm.offset(5, 115, 180, 300);
    const r = margin.relate(row(), p.lat, p.lng);
    assert.ok(Math.abs(r.clearance_nm - 40) <= 1, `clearance ${r.clearance_nm}`);
    assert.equal(r.inside, false);
    const ahead = storm.offset(5, 115, 270, 400);   // the storm comes to it
    assert.equal(margin.relate(row(), ahead.lat, ahead.lng).inside, true);
  });
  test('swell watch: within 500 NM of the forecast track', () => {
    const near = storm.offset(5, 115, 180, 400), far = storm.offset(5, 115, 90, 600);
    assert.equal(margin.relate(row(), near.lat, near.lng).swell_watch, true);
    assert.equal(margin.relate(row({ motion_kn: 0 }), far.lat, far.lng).swell_watch, false);
  });
});

describe('advisory input', () => {
  const ok = { r34_nm: 160, max_wind_kn: 85, motion_deg: 270, motion_kn: 12, horizon_h: 24 };
  test('accepts a complete advisory', () => {
    assert.deepEqual(typhoons.readAdvisory(ok), { r34: 160, wind: 85, kn: 12, dir: 270, horizon: 24 });
  });
  test('a stationary storm needs no direction', () => {
    assert.equal(typhoons.readAdvisory({ ...ok, motion_kn: 0, motion_deg: '' }).dir, 0);
  });
  for (const [what, body, msg] of [
    ['missing R34', { ...ok, r34_nm: '' }, /34-knot wind radius/],
    ['R34 too small', { ...ok, r34_nm: 5 }, /from 20 to 400/],
    ['wind below storm strength', { ...ok, max_wind_kn: 20 }, /from 34 to 185/],
    ['a moving storm without direction', { ...ok, motion_deg: '' }, /direction of movement/],
    ['a direction of 360', { ...ok, motion_deg: 360 }, /from 0 to 359/],
    ['a period off the 6-hour steps', { ...ok, horizon_h: 27 }, /steps of 6 hours/],
    ['a period beyond 72 h', { ...ok, horizon_h: 96 }, /from 6 to 72/],
  ]) {
    test(`refuses ${what}`, () => assert.throws(() => typhoons.readAdvisory(body), msg));
  }
});

describe('after a re-plan', () => {
  const plan = meet => ({ legs: [{ sail_hours: 10, route: { waypoints: [[1, 110], meet] } }, { sail_hours: 14, route: { waypoints: [[2, 111], meet] } }] });
  test('says when the forecast period ends before the transfer would be done', () => {
    const far = storm.offset(5, 115, 90, 900);
    const notes = typhoons.marginNotes([row({ horizon_h: 24, motion_kn: 0 })], plan([far.lat, far.lng]));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /forecast period \(24 h\) ends before the transfer would be finished, about 38 h/);
    assert.deepEqual(typhoons.marginNotes([row({ horizon_h: 48, motion_kn: 0 })], plan([far.lat, far.lng])), []);
  });
  test('warns that swell threatens the transfer near the forecast track', () => {
    const near = storm.offset(5, 115, 180, 420);
    const notes = typhoons.marginNotes([row({ horizon_h: 48 })], plan([near.lat, near.lng]));
    assert.ok(notes.some(n => /STS caution: the meeting point is 420(\.\d)? NM from Typhoon Test's forecast track/.test(n)), notes.join(' | '));
  });
  test('older zones add no notes', () => {
    assert.deepEqual(typhoons.marginNotes([{ id: 1, name: 'Old', center_lat: 5, center_lng: 115, exclusion_radius_nm: 30 }], plan([5, 116])), []);
  });
});
