'use strict';
// The Malaysian corridor map on the About page: an inline SVG drawn on the server.
// Coastlines: Natural Earth 1:10m (public domain), projected and simplified once into
// src/data/corridor-map.json (equirectangular, 60 px per degree, 99.0–119.6° E by 0.3–7.6° N).
// On top: the ports and landmarks below, one dashed corridor route, and the STS zones from the
// database as numbered pins. No depth soundings, buoys or other sea marks.
const geo = require('../data/corridor-map.json');

const V = geo.view;
const project = (lat, lng) => ({ x: +((lng - V.lngMin) * V.k).toFixed(1), y: +((V.latMax - lat) * V.k).toFixed(1) });
const inView = p => p.x >= 0 && p.x <= V.width && p.y >= 0 && p.y <= V.height;

// Point in any land ring (even–odd rule)
function isLand(x, y) {
  return geo.rings.some(r => {
    let inside = false;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i], [xj, yj] = r[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  });
}

// Ports and landmarks. pos: where the label sits relative to the marker (l, r, t, b, tl, tr, bl, br)
const PLACES = [
  { kind: 'port', name: 'Penang', lat: 5.414, lng: 100.329, pos: 'l' },
  { kind: 'port', name: 'Port Klang', lat: 3.0, lng: 101.392, pos: 'bl' },
  { kind: 'port', name: 'Melaka', lat: 2.19, lng: 102.25, pos: 'l' },
  { kind: 'port', name: 'Tanjung Pelepas', lat: 1.36, lng: 103.55, pos: 'l' },
  { kind: 'port', name: 'Kuantan', lat: 3.97, lng: 103.43, pos: 'r' },
  { kind: 'port', name: 'Kuching', lat: 1.56, lng: 110.35, pos: 'b' },
  { kind: 'port', name: 'Bintulu', lat: 3.17, lng: 113.03, pos: 'b' },
  { kind: 'port', name: 'Miri', lat: 4.40, lng: 113.99, pos: 'b' },
  { kind: 'port', name: 'Kota Kinabalu', lat: 5.98, lng: 116.07, pos: 'br' },
  { kind: 'port', name: 'Sandakan', lat: 5.84, lng: 118.12, pos: 'r' },
  { kind: 'port', name: 'Lahad Datu', lat: 5.03, lng: 118.33, pos: 'l' },
  { kind: 'landmark', name: 'Kuala Lumpur', lat: 3.139, lng: 101.687, pos: 'tr' },
  { kind: 'landmark', name: 'Mount Kinabalu', lat: 6.075, lng: 116.558, pos: 'tr' },
];
// Area names: Malaysia's three parts in the display face, neighbours in quiet small caps, three seas in italics
const AREAS = [
  { kind: 'region', name: 'Peninsular', lat: 4.78, lng: 101.75 }, { kind: 'region', name: 'Malaysia', lat: 4.46, lng: 101.75 },
  { kind: 'region', name: 'Sarawak', lat: 2.25, lng: 112.75 },
  { kind: 'region', name: 'Sabah', lat: 5.15, lng: 116.7 },
  { kind: 'country', name: 'THAILAND', lat: 7.0, lng: 100.95 },
  { kind: 'country', name: 'SUMATRA', lat: 1.25, lng: 100.95 },
  { kind: 'country', name: 'KALIMANTAN', lat: 0.75, lng: 113.6 },
  { kind: 'country', name: 'BRUNEI', lat: 4.52, lng: 114.73 },
  { kind: 'country', name: 'SINGAPORE', lat: 1.05, lng: 103.86 },
  { kind: 'sea', name: 'Strait of Malacca', lat: 3.75, lng: 99.7, rotate: -52 },
  { kind: 'sea', name: 'South China Sea', lat: 5.35, lng: 108.2 },
  { kind: 'sea', name: 'Sulu Sea', lat: 7.05, lng: 118.95 },
];
// The corridor: Strait of Malacca, round Johor, across the South China Sea and along Borneo to Darvel Bay
const ROUTE = [
  [5.95, 99.55], [4.35, 100.3], [2.95, 101.05], [1.95, 102.2], [1.18, 103.4], [1.3, 104.1], [1.6, 104.75],
  [2.35, 105.9], [2.85, 108.2], [2.75, 110.4], [3.55, 112.3], [4.85, 113.85], [5.35, 114.95], [6.05, 115.55],
  [6.6, 115.95], [7.22, 116.5], [7.28, 117.5], [6.4, 118.65], [5.45, 119.4], [4.7, 119.05], [4.85, 118.5],
];

// A label's box in map units, for the collision checks (11 px text, about 6.2 px per character)
const OFF = 9;
function labelAt(p, text, pos, size = 11) {
  const w = text.length * size * 0.56, h = size;
  const dx = pos.includes('l') ? -OFF : pos.includes('r') ? OFF : 0;
  const dy = pos.includes('t') ? -OFF : pos.includes('b') ? OFF + h * 0.8 : h * 0.35;
  const anchor = pos.includes('l') ? 'end' : pos.includes('r') ? 'start' : 'middle';
  const x = +(p.x + dx).toFixed(1), y = +(p.y + dy).toFixed(1);
  const left = anchor === 'end' ? x - w : anchor === 'middle' ? x - w / 2 : x;
  return { x, y, anchor, box: { x1: left - 2, x2: left + w + 2, y1: y - h, y2: y + 3 } };
}
const hitBox = (b, x, y, r) => x + r > b.x1 && x - r < b.x2 && y + r > b.y1 && y - r < b.y2;

// Catmull–Rom through the waypoints, as smooth cubic Béziers. Also returns points along the curve,
// so the route can be checked to stay at sea.
function smooth(pts) {
  let d = `M${pts[0].x},${pts[0].y}`;
  const samples = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    const c1 = { x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6 }, c2 = { x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6 };
    d += `C${c1.x.toFixed(1)},${c1.y.toFixed(1)} ${c2.x.toFixed(1)},${c2.y.toFixed(1)} ${p2.x},${p2.y}`;
    for (let t = 0.1; t < 1; t += 0.1) {
      const u = 1 - t;
      samples.push({ x: u * u * u * p1.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p2.x,
                     y: u * u * u * p1.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p2.y });
    }
  }
  return { d, samples };
}
// Distance from point p to segment ab
function segDist(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
// Do segments ab and cd cross?
function crosses(a, b, c, d) {
  const o = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b);
}

// Static layer, worked out once
const places = PLACES.map(p => { const at = project(p.lat, p.lng); return { ...p, ...at, label: labelAt(at, p.name, p.pos, p.kind === 'landmark' ? 11.5 : 11) }; });
const areas = AREAS.map(a => ({ ...a, ...project(a.lat, a.lng) }));
const routeCurve = smooth(ROUTE.map(([lat, lng]) => project(lat, lng)));
const route = routeCurve.d;
const routeOnLand = routeCurve.samples.filter(p => isLand(p.x, p.y));

// STS zones: a pin at the true position and a numbered badge in clear water beside it, joined by a short leader.
// Candidate spots run round the pin at three distances, starting from the direction that points away from any
// nearby pins (so a cluster fans out); the first that is at sea, inside the frame, clear of other badges, pins,
// port markers and labels, and whose leader crosses no other leader, wins. Zones arrive in list order, so
// badge n is list item n.
const DISTS = [26, 40, 56];
const R = 10.5;
function layout(zones) {
  const pins = zones.map(z => project(z.lat, z.lng));
  const placed = [];   // { badge, pin }
  const clear = (pin, x, y) =>
    x > R + 2 && x < V.width - R - 2 && y > R + 2 && y < V.height - R - 2 &&
    !isLand(x, y) && [[0, 0], [R, 0], [-R, 0], [0, R], [0, -R]].every(([ox, oy]) => !isLand(x + ox, y + oy)) &&
    placed.every(o => Math.hypot(o.badge.x - x, o.badge.y - y) > 2 * R + 3 && !crosses(pin, { x, y }, o.pin, o.badge)) &&
    pins.every(p => p === pin || (Math.hypot(p.x - x, p.y - y) > R + 6 && segDist(p, pin, { x, y }) > 7)) &&
    places.every(p => Math.hypot(p.x - x, p.y - y) > R + 6 && !hitBox(p.label.box, x, y, R));
  return zones.map((z, i) => {
    const pin = pins[i];
    // Away from the pins within 90 px; straight up when the pin stands alone
    const near = pins.filter(p => p !== pin && Math.hypot(p.x - pin.x, p.y - pin.y) < 90);
    const away = near.length
      ? Math.atan2(pin.y - near.reduce((s, p) => s + p.y, 0) / near.length, pin.x - near.reduce((s, p) => s + p.x, 0) / near.length) * 180 / Math.PI
      : -90;
    const angles = [0, -25, 25, -50, 50, -75, 75, -100, 100, -130, 130, 180].map(a => away + a);
    let badge = null;
    for (const dist of DISTS) {
      for (const a of angles) {
        const x = +(pin.x + Math.cos(a * Math.PI / 180) * dist).toFixed(1), y = +(pin.y + Math.sin(a * Math.PI / 180) * dist).toFixed(1);
        if (clear(pin, x, y)) { badge = { x, y }; break; }
      }
      if (badge) break;
    }
    badge = badge || { x: pin.x, y: pin.y - DISTS[0] };
    placed.push({ badge, pin });
    // The leader stops at the badge's rim
    const len = Math.hypot(badge.x - pin.x, badge.y - pin.y) || 1;
    const end = { x: +(badge.x - (badge.x - pin.x) / len * R).toFixed(1), y: +(badge.y - (badge.y - pin.y) / len * R).toFixed(1) };
    return { ...z, n: i + 1, pin, badge, end, inView: inView(pin) };
  });
}

// Sailing time to a zone: the three nearest ports by sea, on the same A* sea grid the planner uses, in calm
// weather at a typical tanker passage speed. Candidates are the five nearest by straight line (the sea way
// round a coast can be much longer); a port within 3 NM is the zone's own port and is left out.
// About 3 ms a route; worked out once per zone position and kept.
const SAIL_KN = 12;
const SAIL_PORTS = 3;
let calmModel = null;
const sailCache = new Map();
function sailing(z) {
  const key = `${z.lat},${z.lng}`;
  if (sailCache.has(key)) return sailCache.get(key);
  const routing = require('./routingService');
  calmModel = calmModel || routing.makeCostModel({ sample: () => ({ wind: 0, wave: 0, risk: 0, severe: false }) }, []);
  const legs = places.filter(p => p.kind === 'port')
    .map(p => ({ p, gc: routing.haversineNM(p.lat, p.lng, z.lat, z.lng) }))
    .filter(c => c.gc >= 3)
    .sort((a, b) => a.gc - b.gc).slice(0, 5)
    .map(({ p }) => {
      try {
        const r = routing.route({ lat: p.lat, lng: p.lng, label: p.name }, { lat: z.lat, lng: z.lng, label: z.name }, calmModel);
        const pts = r.waypoints.map(([la, ln]) => project(la, ln));
        return { port: p.name, nm: r.distance_nm, hours: r.distance_nm / SAIL_KN, d: 'M' + pts.map(q => `${q.x},${q.y}`).join('L'), mid: midpoint(pts) };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => a.nm - b.nm).slice(0, SAIL_PORTS);
  sailCache.set(key, legs);
  return legs;
}
// Halfway along a polyline, in map units
function midpoint(pts) {
  const seg = pts.slice(1).map((q, i) => Math.hypot(q.x - pts[i].x, q.y - pts[i].y));
  let left = seg.reduce((s, l) => s + l, 0) / 2;
  for (let i = 0; i < seg.length; i++) {
    if (left <= seg[i]) { const t = seg[i] ? left / seg[i] : 0; return { x: +(pts[i].x + (pts[i + 1].x - pts[i].x) * t).toFixed(1), y: +(pts[i].y + (pts[i + 1].y - pts[i].y) * t).toFixed(1) }; }
    left -= seg[i];
  }
  return pts[pts.length - 1];
}
// "1 h 25 min", "40 min"
function duration(hours) {
  const m = Math.max(1, Math.round(hours * 60));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

// Fleet chart (profile page): the same coastline, framed on a set of vessels, with numbered markers.
// Returns the view box, a unit u (map units per screen pixel at the panel's width, so markers and text keep
// one size whatever the zoom), the markers (fanned out round their true position when several share a spot,
// with a short leader back to it), the names that fit, and the area names inside the frame.
// vessels: [{ n, lat, lng, name, ... }] in card order; n is the number shown on the card.
const FLEET_PANEL_PX = 330;
function fleetChart(vessels, { aspect = 1.5 } = {}) {
  const pts = vessels.map(v => ({ ...v, at: project(v.lat, v.lng) }));
  if (!pts.length) return null;
  const xs = pts.map(p => p.at.x), ys = pts.map(p => p.at.y);
  const bx1 = Math.min(...xs), bx2 = Math.max(...xs), by1 = Math.min(...ys), by2 = Math.max(...ys);
  // At least about 5° across; a small margin round the fleet plus room for markers and names
  let w = Math.max(300, (bx2 - bx1) * 1.12 + 110), h = Math.max(w / aspect, (by2 - by1) * 1.3 + 110);
  w = Math.max(w, h * aspect);
  // A fleet spread along the whole corridor gets a wide strip rather than a frame far past the coastline
  // data. The strip may reach up to 1.5° north of the data, where the chart is open sea.
  const NORTH = 90;
  h = Math.min(h, Math.max(V.height + NORTH, (by2 - by1) * 1.3 + 110));
  let x = (bx1 + bx2) / 2 - w / 2, y = (by1 + by2) / 2 - h / 2;
  // Across, the frame stays centred on the fleet, so markers at either end keep their margin (past the data's
  // east and west edges is open sea or faded land). Down, it stays on the data where it fits; a taller frame
  // keeps its south edge on the data and grows north.
  y = h <= V.height ? Math.min(Math.max(y, 0), V.height - h) : V.height - h;
  const u = w / FLEET_PANEL_PX, r = 8.5 * u;

  // Markers: true position first; if taken, the first free spot on a ring round it
  const placed = [];
  const free = (cx, cy) => placed.every(m => Math.hypot(m.x - cx, m.y - cy) > 2.25 * r);
  const markers = pts.map(p => {
    let mx = p.at.x, my = p.at.y;
    if (!free(mx, my)) {
      for (const dist of [2.5 * r, 4.6 * r]) {
        const spot = [-90, -30, 30, 90, 150, -150, 180, 0].map(a => a * Math.PI / 180)
          .map(a => ({ x: p.at.x + Math.cos(a) * dist, y: p.at.y + Math.sin(a) * dist })).find(s => free(s.x, s.y));
        if (spot) { mx = spot.x; my = spot.y; break; }
      }
    }
    const m = { ...p, x: +mx.toFixed(1), y: +my.toFixed(1), moved: mx !== p.at.x || my !== p.at.y };
    placed.push(m);
    return m;
  });

  // Names: above the marker, else right, left or below; left out where none is clear (the card has it)
  const font = 9.5 * u, boxes = markers.map(m => ({ x1: m.x - r, x2: m.x + r, y1: m.y - r, y2: m.y + r }));
  const clash = b => boxes.some(o => b.x1 < o.x2 && b.x2 > o.x1 && b.y1 < o.y2 && b.y2 > o.y1);
  const inside = b => b.x1 > x + 4 * u && b.x2 < x + w - 4 * u && b.y1 > y + 4 * u && b.y2 < y + h - 4 * u;
  markers.forEach(m => {
    const tw = m.name.length * font * 0.56, gap = r + 4 * u;
    const tries = [
      { x: m.x, y: m.y - gap, anchor: 'middle', b: { x1: m.x - tw / 2, x2: m.x + tw / 2, y1: m.y - gap - font, y2: m.y - gap + 2 * u } },
      { x: m.x + gap, y: m.y + font * 0.35, anchor: 'start', b: { x1: m.x + gap, x2: m.x + gap + tw, y1: m.y - font * 0.7, y2: m.y + font * 0.5 } },
      { x: m.x - gap, y: m.y + font * 0.35, anchor: 'end', b: { x1: m.x - gap - tw, x2: m.x - gap, y1: m.y - font * 0.7, y2: m.y + font * 0.5 } },
      { x: m.x, y: m.y + gap + font * 0.8, anchor: 'middle', b: { x1: m.x - tw / 2, x2: m.x + tw / 2, y1: m.y + gap, y2: m.y + gap + font } },
    ];
    const t = tries.find(c => inside(c.b) && !clash(c.b));
    if (t) { m.label = { x: +t.x.toFixed(1), y: +t.y.toFixed(1), anchor: t.anchor }; boxes.push(t.b); }
  });

  // Region and sea names inside the frame and clear of everything above
  const areaNames = areas.filter(a => a.kind !== 'country').map(a => {
    const size = (a.kind === 'region' ? 12.5 : 9) * u, tw = a.name.length * size * 0.55;
    return { ...a, size: +size.toFixed(2), b: { x1: a.x - tw / 2, x2: a.x + tw / 2, y1: a.y - size, y2: a.y + 2 * u } };
  }).filter(a => !a.rotate && inside(a.b) && !clash(a.b));

  // Soft edges: land fades out where the chart data or the frame ends
  const cx1 = Math.max(x, 0), cy1 = Math.max(y, 0), cx2 = Math.min(x + w, V.width), cy2 = Math.min(y + h, V.height);
  const blur = Math.min(w, h) * 0.05;
  const fade = { x: +(cx1 + blur * 1.6).toFixed(1), y: +(cy1 + blur * 1.6).toFixed(1), w: +Math.max(0, cx2 - cx1 - blur * 3.2).toFixed(1), h: +Math.max(0, cy2 - cy1 - blur * 3.2).toFixed(1), blur: +blur.toFixed(1) };

  const f1 = n => +n.toFixed(1);
  return { vb: { x: f1(x), y: f1(y), w: f1(w), h: f1(h) }, u: +u.toFixed(3), r: f1(r), font: +font.toFixed(2), markers, areas: areaNames, fade };
}

module.exports = {
  fleetChart,
  view: V,
  source: geo.source,
  land: geo.path,
  places,
  areas,
  route,
  routeOnLand,
  layout,
  isLand,
  project,
  sailing,
  duration,
  SAIL_KN,
};
