'use strict';
// Dot-matrix artwork for the About page cards: maritime silhouettes drawn as a halftone grid of dots.
// Each piece is a field function over its own box: for a grid point it returns null (no dot) or a size 0–1.
// Solid parts size their dots by distance from the shape's edge, so they swell toward the middle and thin out
// at the rim; beams, rings and swirls set their own sizes. Worked out once at start-up; every piece is a
// few hundred dots. Dots are grouped by column (--c), so the card can run a sweep across them on hover.

// ── Geometry helpers ──
function inPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const inRect = (x, y, x1, y1, x2, y2) => x >= x1 && x <= x2 && y >= y1 && y <= y2;
const clamp01 = v => Math.max(0, Math.min(1, v));

// Solid shapes: rows × cols mask, then each dot's distance (in grid steps) to the nearest empty point
function edgeDepth(mask, rows, cols) {
  const depth = new Map();
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    if (!mask[r * cols + c]) continue;
    let d = 4;
    for (let dr = -3; dr <= 3; dr++) for (let dc = -3; dc <= 3; dc++) {
      const rr = r + dr, cc = c + dc;
      const out = rr < 0 || cc < 0 || rr >= rows || cc >= cols || !mask[rr * cols + cc];
      if (out) d = Math.min(d, Math.hypot(dr, dc));
    }
    depth.set(r * cols + c, d);
  }
  return depth;
}
// Edge depth to dot size: rim dots small, the core full
const bySolid = d => 0.5 + 0.44 * clamp01((d - 1) / 2);

// Build one piece. spec: { w, h, step, solid(x, y) → truthy, extra(x, y, size) → size or null, light: [dx, dy] }
function build({ w, h, step, solid = () => false, field = null, light = [0, 0] }) {
  const cols = Math.floor(w / step), rows = Math.floor(h / step);
  const ox = (w - (cols - 1) * step) / 2, oy = (h - (rows - 1) * step) / 2;
  const at = (r, c) => [ox + c * step, oy + r * step];
  const mask = new Uint8Array(rows * cols);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) { const [x, y] = at(r, c); mask[r * cols + c] = solid(x, y) ? 1 : 0; }
  const depth = edgeDepth(mask, rows, cols);
  const columns = [];
  let count = 0;
  for (let c = 0; c < cols; c++) {
    const dots = [];
    for (let r = 0; r < rows; r++) {
      const [x, y] = at(r, c);
      let s = mask[r * cols + c] ? bySolid(depth.get(r * cols + c)) : null;
      if (field) s = field(x, y, s);
      if (s == null || s < 0.2) continue;
      // A soft light from one side, so the piece reads as having volume
      const lit = 1 + 0.08 * (((x / w) - 0.5) * light[0] + ((y / h) - 0.5) * light[1]);
      const rad = Math.min(step * 0.47, (step / 2) * clamp01(s) * lit);
      dots.push(`<circle cx="${+x.toFixed(1)}" cy="${+y.toFixed(1)}" r="${+rad.toFixed(2)}"/>`);
    }
    if (dots.length) { columns.push(`<g style="--c:${c}">${dots.join('')}</g>`); count += dots.length; }
  }
  return { svg: `<svg class="ab-dots" viewBox="0 0 ${w} ${h}" aria-hidden="true" focusable="false">${columns.join('')}</svg>`, dots: count, cols };
}

// ── The pieces ──
const PIECES = {
  // Weather-gated safety: a lighthouse, its beam fanning out both ways from the lantern
  lighthouse: () => build({
    w: 200, h: 150, step: 7, light: [-1, -1],
    solid: (x, y) =>
      inPoly(x, y, [[66, 134], [134, 134], [118, 64], [82, 64]]) ||      // tower
      inRect(x, y, 70, 54, 130, 64) ||                                   // gallery
      inRect(x, y, 82, 32, 118, 53) ||                                   // lantern
      inPoly(x, y, [[78, 33], [122, 33], [100, 12]]) ||                  // roof
      inPoly(x, y, [[40, 146], [160, 146], [146, 132], [54, 132]]),      // rock
    field: (x, y, s) => {
      // One band round the tower: a size step, not a gap, so the silhouette stays whole
      if (s != null && y > 88 && y < 106 && x > 70 && x < 130) return s * 0.6;
      if (s != null) return s;
      // Beam: two wedges from the lantern, dots shrinking with distance
      const dx = x - 100, dy = y - 42, dist = Math.abs(dx);
      if (dist < 26 || dist > 98) return null;
      const spread = 3 + dist * 0.12;
      return Math.abs(dy) < spread ? 0.7 - 0.45 * ((dist - 26) / 72) : null;
    },
  }),

  // One shared picture: a radar scope, a bright sweep with its fading trail, range rings and three contacts
  radar: () => build({
    w: 200, h: 150, step: 7.5, light: [-1, -1],
    field: (x, y) => {
      const dx = x - 100, dy = y - 75, rho = Math.hypot(dx, dy);
      if (rho > 66) return null;
      if (rho < 4) return 0.95;
      const blips = [[128, 52], [72, 100], [118, 104]];
      if (blips.some(([bx, by]) => Math.hypot(x - bx, y - by) < 6)) return 1;
      const sweep = -50 * Math.PI / 180;                                   // the sweep line's bearing
      let behind = (sweep - Math.atan2(dy, dx)) % (2 * Math.PI); if (behind < 0) behind += 2 * Math.PI;
      const trail = behind < 2.1 ? 1 - behind / 2.1 : 0;                   // 120° trail behind the sweep
      const ring = [22, 44, 66].some(r => Math.abs(rho - r) < 3.6) ? 0.22 : 0;
      return 0.26 + 0.66 * trail + ring;
    },
  }),

  // Report-ready records: a page with its corner turned, lines of text and a small bar chart
  report: () => build({
    w: 200, h: 150, step: 7.5, light: [-1, -1],
    solid: (x, y) => inPoly(x, y, [[56, 10], [124, 10], [146, 32], [146, 142], [56, 142]]),
    field: (x, y, s) => {
      if (inPoly(x, y, [[124, 10], [146, 32], [124, 32]])) return 0.5;   // the turned corner
      if (s == null) return null;
      if (s < 0.6) return s;                                             // the page edge
      // Text lines (varied lengths) and the chart's bars stand out from the paper
      const lines = [[34, 112], [50, 132], [65, 100], [80, 126]];
      if (lines.some(([ly, end]) => Math.abs(y - ly) < 3.8 && x > 66 && x < end)) return 0.95;
      const bars = [[70, 118], [86, 104], [102, 110], [118, 96], [134, 108]];
      if (y < 134 && bars.some(([bx, top]) => Math.abs(x - bx) < 4.5 && y > top)) return 1;
      return 0.3;
    },
  }),

  // Vessel monitoring: a tanker in profile, her accommodation aft, riding a short swell
  tanker: () => build({
    w: 240, h: 120, step: 6.5, light: [-1, -1],
    solid: (x, y) =>
      inPoly(x, y, [[12, 56], [206, 56], [230, 44], [212, 98], [30, 98], [12, 76]]) ||   // hull, raked bow
      inRect(x, y, 26, 22, 70, 56) ||                                                    // accommodation
      inRect(x, y, 18, 20, 76, 27) ||                                                    // bridge wings
      inPoly(x, y, [[36, 20], [54, 20], [52, 4], [40, 4]]) ||                            // funnel
      inRect(x, y, 118, 46, 134, 56),                                                    // cargo manifold
    field: (x, y, s) => {
      if (s != null) return s;
      // Swell: a wavy band under the hull, smaller dots
      const crest = 108 + 4 * Math.sin(x / 14);
      return Math.abs(y - crest) < 4 ? 0.45 : null;
    },
  }),

  // STS pre-planning: two tankers alongside, seen from above, with the fenders between them
  sts: () => build({
    w: 240, h: 120, step: 7, light: [-1, -1],
    solid: (x, y) =>
      inPoly(x, y, [[16, 18], [176, 18], [214, 37], [176, 56], [16, 56], [10, 37]]) ||
      inPoly(x, y, [[30, 66], [186, 66], [226, 85], [186, 104], [30, 104], [24, 85]]),
    field: (x, y, s) => {
      if (s != null) {
        // Accommodation blocks aft stand out; the deck has a quieter centre line
        if (inRect(x, y, 16, 22, 46, 52) || inRect(x, y, 30, 70, 60, 100)) return 1;
        return s;
      }
      return y > 56 && y < 66 && [70, 110, 150].some(fx => Math.abs(x - fx) < 5) ? 0.9 : null;   // fenders
    },
  }),

  // Weather forecast: a typhoon from above, two arms spiralling into a clear eye
  typhoon: () => build({
    w: 200, h: 120, step: 6, light: [-1, -1],
    field: (x, y) => {
      const dx = x - 100, dy = y - 60, rho = Math.hypot(dx, dy);
      if (rho > 60 || rho < 6) return null;
      const a = 6, b = 0.36;
      const arm = Math.log(rho / a) / b;                                 // the arm's angle at this radius
      let d = (Math.atan2(dy, dx) + arm) % Math.PI; if (d < 0) d += Math.PI;
      const near = 1 - Math.min(d, Math.PI - d) / (Math.PI / 2);         // 1 on an arm, 0 between arms
      const fade = rho < 16 ? 1 : 1 - 0.75 * (rho - 16) / 44;
      const v = near * fade;
      return v > 0.2 ? 0.34 + 0.66 * v : null;
    },
  }),

  // CO2 emission calculation: a leaf with its midrib and veins left open
  leaf: () => build({
    w: 240, h: 120, step: 7, light: [-1, -1],
    solid: (x, y) => {
      // Leaf frame: u along the axis from the stem (40, 100) toward the tip (214, 18)
      const ax = 174, ay = -82, L = Math.hypot(ax, ay);
      const u = ((x - 40) * ax + (y - 100) * ay) / L, v = ((x - 40) * -ay + (y - 100) * ax) / L;
      if (u >= 0 && u <= L) return Math.abs(v) < 40 * Math.pow(Math.sin(Math.PI * u / L), 0.75);
      return u < 0 && u > -26 && Math.abs(v) < 3.6;                    // the stem
    },
    field: (x, y, s) => {
      if (s == null) return null;
      const ax = 174, ay = -82, L = Math.hypot(ax, ay);
      const u = ((x - 40) * ax + (y - 100) * ay) / L, v = ((x - 40) * -ay + (y - 100) * ax) / L;
      if (u < 0) return 0.62;
      if (Math.abs(v) < 3.2 && u < L - 14) return null;                  // the midrib, left open
      return s;
    },
  }),
};

const cache = {};
function piece(name) {
  if (!PIECES[name]) return '';
  if (!cache[name]) cache[name] = PIECES[name]().svg;
  return cache[name];
}
// For checks: dot counts per piece
const stats = () => Object.fromEntries(Object.keys(PIECES).map(k => [k, PIECES[k]().dots]));

module.exports = { piece, stats, names: Object.keys(PIECES) };
