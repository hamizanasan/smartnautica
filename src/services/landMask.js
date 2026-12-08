'use strict';
const fs = require('fs');
const path = require('path');

const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '../../data/landmask.json'), 'utf8'));
const { bbox, res, rows, cols } = raw;
const N = rows * cols;

const bits = Buffer.from(raw.data, 'base64');
const land = new Uint8Array(N);
for (let i = 0; i < N; i++) land[i] = (bits[i >> 3] >> (i & 7)) & 1;

// Cells from land, capped; used to keep routes off the coastline
const COAST_CAP = 4;
const coastDist = new Uint8Array(N).fill(COAST_CAP);
(function buildCoastDistance() {
  let frontier = [];
  for (let i = 0; i < N; i++) if (land[i]) { coastDist[i] = 0; frontier.push(i); }
  for (let d = 1; d < COAST_CAP && frontier.length; d++) {
    const next = [];
    for (const i of frontier) {
      const r = (i / cols) | 0, c = i % cols;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
        const j = rr * cols + cc;
        if (coastDist[j] > d) { coastDist[j] = d; next.push(j); }
      }
    }
    frontier = next;
  }
})();

const inBounds = (lat, lng) => lat >= bbox.latMin && lat < bbox.latMax && lng >= bbox.lngMin && lng < bbox.lngMax;
const rowOf = lat => Math.floor((lat - bbox.latMin) / res);
const colOf = lng => Math.floor((lng - bbox.lngMin) / res);
const cellIndex = (lat, lng) => inBounds(lat, lng) ? rowOf(lat) * cols + colOf(lng) : -1;
const cellLat = r => bbox.latMin + (r + 0.5) * res;
const cellLng = c => bbox.lngMin + (c + 0.5) * res;
const isLandCell = i => land[i] === 1;

function isSea(lat, lng) {
  const i = cellIndex(lat, lng);
  return i >= 0 && !land[i];
}

// Nearest sea cell by expanding square rings; returns null if none within maxCells
function nearestSea(lat, lng, maxCells = 80) {
  if (!inBounds(lat, lng)) return null;
  const r0 = rowOf(lat), c0 = colOf(lng);
  if (!land[r0 * cols + c0]) return { index: r0 * cols + c0, lat, lng, snapped: false };
  for (let k = 1; k <= maxCells; k++) {
    let best = null, bestD = Infinity;
    for (let dr = -k; dr <= k; dr++) for (let dc = -k; dc <= k; dc++) {
      if (Math.max(Math.abs(dr), Math.abs(dc)) !== k) continue;
      const r = r0 + dr, c = c0 + dc;
      if (r < 0 || c < 0 || r >= rows || c >= cols || land[r * cols + c]) continue;
      const d = dr * dr + (dc * Math.cos(lat * Math.PI / 180)) ** 2;
      if (d < bestD) { bestD = d; best = { r, c }; }
    }
    if (best) {
      return { index: best.r * cols + best.c, lat: cellLat(best.r), lng: cellLng(best.c), snapped: true };
    }
  }
  return null;
}

module.exports = {
  bbox, res, rows, cols, N, land, coastDist, COAST_CAP,
  inBounds, cellIndex, cellLat, cellLng, isLandCell, isSea, nearestSea
};
