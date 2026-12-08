'use strict';
// Rasterises Natural Earth land polygons into the sea/land grid used by the router.
// Usage: node scripts/build-landmask.js <ne_10m_land.geojson> [ne_10m_minor_islands.geojson ...]
// Source data: https://github.com/nvkelso/natural-earth-vector (public domain)
const fs = require('fs');
const path = require('path');

// Malaysian coverage: Peninsular Malaysia, Sarawak, Labuan and Sabah waters (a rectangle, so it
// also takes in neighbouring waters such as Singapore, Brunei and Natuna)
const BBOX = { latMin: 0.5, latMax: 8, lngMin: 99, lngMax: 120 };
const RES = 0.025;
const ROWS = Math.round((BBOX.latMax - BBOX.latMin) / RES);
const COLS = Math.round((BBOX.lngMax - BBOX.lngMin) / RES);

const inputs = process.argv.slice(2);
if (!inputs.length) {
  console.error('Usage: node scripts/build-landmask.js <land.geojson> [more.geojson ...]');
  process.exit(1);
}

const land = new Uint8Array(ROWS * COLS);
let polygons = 0;

function ringsOf(geometry) {
  if (geometry.type === 'Polygon') return [geometry.coordinates];
  if (geometry.type === 'MultiPolygon') return geometry.coordinates;
  return [];
}

function overlapsBbox(rings) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of rings[0]) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return maxX >= BBOX.lngMin && minX <= BBOX.lngMax && maxY >= BBOX.latMin && minY <= BBOX.latMax;
}

// Even-odd scanline fill at cell centres, so holes such as lakes stay water
function fillPolygon(rings) {
  const crossings = Array.from({ length: ROWS }, () => []);
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [x1, y1] = ring[j], [x2, y2] = ring[i];
      if (y1 === y2) continue;
      const lo = Math.min(y1, y2), hi = Math.max(y1, y2);
      const rStart = Math.max(0, Math.ceil((lo - BBOX.latMin) / RES - 0.5));
      const rEnd = Math.min(ROWS - 1, Math.floor((hi - BBOX.latMin) / RES - 0.5));
      for (let r = rStart; r <= rEnd; r++) {
        const y = BBOX.latMin + (r + 0.5) * RES;
        if (y < lo || y >= hi) continue;
        crossings[r].push(x1 + (y - y1) * (x2 - x1) / (y2 - y1));
      }
    }
  }
  for (let r = 0; r < ROWS; r++) {
    const xs = crossings[r];
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const cStart = Math.max(0, Math.ceil((xs[k] - BBOX.lngMin) / RES - 0.5));
      const cEnd = Math.min(COLS - 1, Math.floor((xs[k + 1] - BBOX.lngMin) / RES - 0.5));
      for (let c = cStart; c <= cEnd; c++) land[r * COLS + c] = 1;
    }
  }
}

for (const file of inputs) {
  const geo = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const f of geo.features) {
    for (const rings of ringsOf(f.geometry)) {
      if (!overlapsBbox(rings)) continue;
      fillPolygon(rings);
      polygons++;
    }
  }
}

const bits = Buffer.alloc(Math.ceil(land.length / 8));
let landCells = 0;
for (let i = 0; i < land.length; i++) {
  if (land[i]) { bits[i >> 3] |= 1 << (i & 7); landCells++; }
}

const out = {
  source: 'Natural Earth 1:10m land and minor islands (public domain)',
  generated: new Date().toISOString().slice(0, 10),
  bbox: BBOX, res: RES, rows: ROWS, cols: COLS,
  encoding: 'bit-packed, row-major from latMin/lngMin, LSB first, 1 = land, base64',
  data: bits.toString('base64')
};

const outPath = path.join(__dirname, '../data/landmask.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(out));
console.log(`${polygons} polygons → ${ROWS}×${COLS} grid, ${(100 * landCells / land.length).toFixed(1)}% land → ${outPath}`);
