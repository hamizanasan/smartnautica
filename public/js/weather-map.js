/* SmartNautica — interactive weather map: forecast layers, wind flow, map views, radar and vessel movement */
'use strict';

const SNWeather = (() => {
  const RAD = Math.PI / 180;
  const MYT = 'Asia/Kuala_Lumpur';
  const RASTER_SCALE = 4;          // one raster pixel per 4 screen pixels; the browser smooths the upscale
  const REFRESH_MS = 5000;         // vessels and voyages move every few seconds in the simulation
  const GRID_REFRESH_MS = 30 * 60 * 1000;
  const TRACK_POINTS = 120;
  const CORRIDOR = [[-1.5, 98], [12, 122]];
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ── Colour scales (value, colour); meteorological ramps without fluorescent tones ──
  const WIND_STOPS = [[0, '#3b4a9e'], [5, '#3d6fb6'], [10, '#3f9ab8'], [15, '#45b39b'], [20, '#6cbf5d'],
    [25, '#b5c84a'], [30, '#e0b33c'], [35, '#e08a33'], [45, '#d1513a'], [55, '#b02e5a'], [70, '#7e2a7e']];
  const LAYERS = {
    wind:     { label: 'Wind', unit: 'kn', stops: WIND_STOPS, fmt: v => Math.round(v), arrow: 'wind' },
    gust:     { label: 'Wind gusts', unit: 'kn', stops: WIND_STOPS, fmt: v => Math.round(v), arrow: 'wind' },
    wave:     { label: 'Waves', unit: 'm', fmt: v => v.toFixed(1), arrow: 'wave',
                stops: [[0, '#2c4a8a'], [0.5, '#2f6fa8'], [1, '#3497b5'], [1.5, '#43b09a'], [2, '#8bbd5a'],
                        [2.5, '#c9c24a'], [3, '#dfb13d'], [4, '#e07d33'], [6, '#c8433d'], [9, '#8e2a6e']] },
    precip:   { label: 'Precipitation', unit: 'mm/h', fmt: v => v < 0.1 ? '0' : v < 10 ? v.toFixed(1) : Math.round(v), min: 0.1,
                stops: [[0.1, '#7fa7cf'], [0.5, '#4f86c0'], [1, '#3a9a6b'], [2, '#6db34a'], [4, '#d9bf3c'],
                        [8, '#df8a33'], [16, '#c9463a'], [32, '#9c3478'], [64, '#d9c3e6']] },
    pressure: { label: 'Pressure', unit: 'hPa', fmt: v => Math.round(v),
                stops: [[960, '#5b2a86'], [990, '#6b3fa0'], [1000, '#3f5fb0'], [1004, '#3f93b8'], [1008, '#52b08f'],
                        [1010, '#9cc35a'], [1012, '#d9bf48'], [1016, '#df8a3a'], [1020, '#c8503a']] },
    temp:     { label: 'Temperature', unit: '°C', fmt: v => Math.round(v),
                stops: [[16, '#3b4a9e'], [20, '#3f6fb6'], [23, '#3f9ab8'], [25, '#52b08f'], [27, '#a6c35a'],
                        [29, '#dfbf48'], [31, '#df8a3a'], [33, '#c94a3a'], [36, '#9e2f5e']] },
    humidity: { label: 'Humidity', unit: '%', fmt: v => Math.round(v),
                stops: [[30, '#b8864a'], [50, '#c9b45a'], [65, '#8fb86a'], [75, '#4ea48a'], [85, '#3f87b0'], [95, '#3f5fb0'], [100, '#3b4a9e']] }
  };
  const ICONS = {
    wind: '<path d="M3 8h11a3 3 0 1 0-3-3"/><path d="M3 12h16a3 3 0 1 1-3 3"/><path d="M3 16h7"/>',
    gust: '<path d="M3 7h9a2.5 2.5 0 1 0-2.5-2.5"/><path d="M3 12h14a3 3 0 1 1-3 3"/><path d="M6 17h5"/><path d="M3 20h3"/>',
    wave: '<path d="M2 12c2.5-3 5-3 7.5 0s5 3 7.5 0 3.5-2 5-1"/><path d="M2 17c2.5-3 5-3 7.5 0s5 3 7.5 0 3.5-2 5-1"/><path d="M2 7c2.5-3 5-3 7.5 0s5 3 7.5 0"/>',
    precip: '<path d="M7 15a4 4 0 0 1 0-8 5 5 0 0 1 9.6-1.4A3.5 3.5 0 0 1 17 15"/><path d="M8 18l-1 3"/><path d="M12 18l-1 3"/><path d="M16 18l-1 3"/>',
    pressure: '<circle cx="12" cy="12" r="9"/><path d="M12 12l4-4"/><path d="M12 7v1"/><path d="M7 12h1"/><path d="M16 12h1"/>',
    temp: '<path d="M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0z"/><path d="M12 9v7"/>',
    humidity: '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z"/>',
    satellite: '<path d="M13 7l4 4"/><path d="M4 16l4 4"/><path d="M9 11l4 4-3 3-4-4z"/><path d="M14 6l3-3 4 4-3 3"/><path d="M16 15a5 5 0 0 1-1 3"/><path d="M19 15a8 8 0 0 1-2 5"/>',
    ocean: '<path d="M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2z"/><path d="M9 4v14"/><path d="M15 6v14"/>',
    light: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    dark: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
    radar: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><path d="M12 12l6-6"/>'
  };
  const svgIcon = (d, size = 20) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

  // Map views (base maps); radar is the full-screen view
  const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
  const VIEWS = {
    satellite: { label: 'Satellite', bright: false },
    ocean: { label: 'Ocean chart', bright: true },
    light: { label: 'Light', bright: true },
    dark: { label: 'Dark', bright: false }
  };

  // Maritime reference points across the corridor; tier 2 appears from zoom 6
  const PLACES = [
    ['Penang', 5.42, 100.2, 1], ['Port Klang', 3.0, 101.3, 1], ['Malacca Strait', 2.3, 101.9, 2], ['Singapore Strait', 1.2, 103.9, 1],
    ['Johor OPL', 1.45, 104.55, 2], ['Kuantan', 3.95, 103.45, 1], ['Kerteh', 4.55, 103.55, 2], ['Kota Bharu', 6.2, 102.3, 2],
    ['Gulf of Thailand', 9.0, 102.0, 1], ['Songkhla', 7.2, 100.65, 2], ['Vung Tau', 10.3, 107.1, 1], ['Natuna', 3.9, 108.2, 1],
    ['Kuching', 1.7, 110.4, 1], ['Bintulu', 3.25, 113.0, 1], ['Miri', 4.45, 113.95, 2], ['Labuan', 5.3, 115.2, 1],
    ['Kota Kinabalu', 6.0, 116.0, 2], ['Kudat', 6.9, 116.8, 2], ['Sandakan', 5.85, 118.15, 1], ['Tawau', 4.2, 117.95, 2],
    ['Layang-Layang', 7.37, 113.84, 2], ['Spratly Is.', 9.5, 114.5, 2], ['Palawan', 9.75, 118.5, 1], ['Pontianak', 0.0, 109.3, 2],
    ['Karimata Strait', -1.0, 108.8, 2], ['Celebes Sea', 4.5, 121.0, 2], ['Sulu Sea', 8.0, 120.0, 2]
  ];

  const VESSEL_STATUS_COLORS = { idle: '#64748b', active: '#22c55e', sts_operation: '#0ea5e9', underway: '#2dd4bf', maintenance: '#f59e0b', anchored: '#94a3b8' };

  // ── Small helpers ──
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const nm = (a, b) => Math.hypot((b[0] - a[0]) * 60, (b[1] - a[1]) * 60 * Math.cos((a[0] + b[0]) / 2 * RAD));
  const bearing = (a, b) => (Math.atan2((b[1] - a[1]) * Math.cos(a[0] * RAD), b[0] - a[0]) / RAD + 360) % 360;
  const compass = deg => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((deg % 360) + 360) % 360 / 45) % 8];
  const statusText = s => (typeof snVesselStatus === 'function' ? snVesselStatus(s) : String(s).replace(/_/g, ' '));
  const fmtTime = (ms, opts) => new Date(ms).toLocaleString('en-MY', { timeZone: MYT, ...opts });
  const clockMYT = ms => fmtTime(ms, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const dayMYT = ms => fmtTime(ms, { weekday: 'short', day: 'numeric', month: 'short' });
  const waveText = w => Number.isNaN(w.wave) ? '—' : `${w.wave.toFixed(1)} m`;
  const windFrom = w => compass(Math.atan2(w.u, w.v) / RAD + 180);
  const dms = (v, pos, neg) => {
    const a = Math.abs(v), d = Math.floor(a), m = Math.floor((a - d) * 60), s = Math.round(((a - d) * 60 - m) * 60);
    return `${d}° ${String(m).padStart(2, '0')}′ ${String(Math.min(s, 59)).padStart(2, '0')}″ ${v >= 0 ? pos : neg}`;
  };
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage blocked: keep the default */ } }
  };

  function colorOf(stops, v) {
    if (v <= stops[0][0]) return stops[0][2];
    for (let i = 1; i < stops.length; i++) {
      if (v <= stops[i][0]) {
        const [a, ca] = [stops[i - 1][0], stops[i - 1][2]], [b, cb] = [stops[i][0], stops[i][2]];
        const t = (v - a) / (b - a);
        return [ca[0] + (cb[0] - ca[0]) * t, ca[1] + (cb[1] - ca[1]) * t, ca[2] + (cb[2] - ca[2]) * t];
      }
    }
    return stops[stops.length - 1][2];
  }
  Object.values(LAYERS).forEach(l => l.stops.forEach(s => s.push(hexRgb(s[1]))));

  // Transit conditions for a vessel under way (same thresholds as the router's risk score)
  function transitClass(w) {
    const wave = Number.isNaN(w.wave) ? 0 : w.wave;
    if (w.wind >= 34 || wave >= 4) return { key: 'severe', label: 'Severe' };
    if (w.wind >= 20 || wave >= 2.5) return { key: 'rough', label: 'Rough' };
    return { key: 'fair', label: 'Fair' };
  }
  // OCIMF ship-to-ship transfer limits
  function stsClass(w) {
    const wave = Number.isNaN(w.wave) ? 0 : w.wave;
    if (w.wind > 20 || wave > 2) return { key: 'severe', label: 'Unsafe for STS' };
    if (w.wind >= 15 || wave >= 1) return { key: 'rough', label: 'Marginal for STS' };
    return { key: 'fair', label: 'Safe for STS' };
  }

  // ── Forecast grid ──
  const KEYS = ['u', 'v', 'wind', 'gust', 'precip', 'pressure', 'temp', 'humidity', 'wave', 'wave_dir', 'wave_period'];

  function parseGrid(j) {
    const N = j.rows * j.cols, F = j.times.length;
    const fields = {};
    for (const [k, arr] of Object.entries(j.fields)) fields[k] = Float32Array.from(arr, v => v == null ? NaN : v);
    // Interpolate wind as vector components (towards which it blows), so direction turns smoothly between frames
    fields.u = new Float32Array(F * N);
    fields.v = new Float32Array(F * N);
    for (let i = 0; i < F * N; i++) {
      const s = fields.wind[i], d = fields.dir[i] * RAD;
      fields.u[i] = -s * Math.sin(d);
      fields.v[i] = -s * Math.cos(d);
    }
    // Frame hours after the first frame: every 3 h for three days, then every 6 h (steps need not be even)
    const hours = j.times.map(t => Math.round((t - j.times[0]) / 3600000));
    const maxHour = hours[F - 1];
    return { ...j, N, F, fields, hours, maxHour, confident: Math.min(maxHour, j.confident_hours ?? maxHour) };
  }

  // The two frames around an hour and how far between them it falls
  function frameSpan(g, hour) {
    const h = clamp(hour, 0, g.maxHour);
    let i0 = 0;
    while (i0 < g.F - 2 && g.hours[i0 + 1] <= h) i0++;
    const i1 = Math.min(g.F - 1, i0 + 1), span = g.hours[i1] - g.hours[i0];
    return { i0, i1, a: span ? clamp((h - g.hours[i0]) / span, 0, 1) : 0 };
  }

  function frameAt(g, hour) {
    const { i0, i1, a } = frameSpan(g, hour);
    const out = { hour, time: g.times[0] + hour * 3600000 };
    for (const k of KEYS) {
      const src = g.fields[k], dst = new Float32Array(g.N);
      for (let c = 0; c < g.N; c++) {
        const x = src[i0 * g.N + c], y = src[i1 * g.N + c];
        dst[c] = Number.isNaN(x) ? y : Number.isNaN(y) ? x : x + (y - x) * a;
      }
      out[k] = dst;
    }
    return out;
  }

  // NaN-aware bilinear sample of one frame field; NaN outside the grid
  function bilinear(g, arr, lat, lng) {
    const y = (lat - g.bbox.latMin) / g.step, x = (lng - g.bbox.lngMin) / g.step;
    if (y < 0 || x < 0 || y > g.rows - 1 || x > g.cols - 1) return NaN;
    const i = Math.min(g.rows - 2, Math.floor(y)), j = Math.min(g.cols - 2, Math.floor(x)), fy = y - i, fx = x - j;
    const c = i * g.cols + j;
    const v00 = arr[c], v01 = arr[c + 1], v10 = arr[c + g.cols], v11 = arr[c + g.cols + 1];
    if (!Number.isNaN(v00) && !Number.isNaN(v01) && !Number.isNaN(v10) && !Number.isNaN(v11)) {
      return (v00 * (1 - fx) + v01 * fx) * (1 - fy) + (v10 * (1 - fx) + v11 * fx) * fy;
    }
    let s = 0, w = 0;
    [[v00, (1 - fx) * (1 - fy)], [v01, fx * (1 - fy)], [v10, (1 - fx) * fy], [v11, fx * fy]].forEach(([v, k]) => {
      if (!Number.isNaN(v)) { s += v * k; w += k; }
    });
    // Coastal pixels keep a value only when most of the cell is sea
    return w > 0.35 ? s / w : NaN;
  }

  // Simulated storms from STS operations bend the forecast: a counter-clockwise vortex (northern hemisphere)
  // with a rain ring, a pressure low and a wave field, fading out beyond twice the gale radius
  function applyHazards(hazards, lat, lng, w) {
    for (const h of hazards) {
      const dy = (lat - h.center_lat) * 60, dx = (lng - h.center_lng) * 60 * Math.cos(lat * RAD);
      const r = Math.hypot(dx, dy) || 0.01, gale = h.gale_radius_nm, reach = gale * 2.2;
      if (r >= reach) continue;
      const k = r <= gale ? 1 : 1 - ((r - gale) / (reach - gale)) ** 2;
      const rm = Math.max(3, h.core_radius_nm * 0.7);
      const vt = (r < rm ? h.max_wind_kn * r / rm : h.max_wind_kn * Math.pow(rm / r, 0.55)) * k;
      const tx = -dy / r, ty = dx / r, inflow = 0.34;
      const vx = vt * (0.94 * tx - inflow * dx / r), vy = vt * (0.94 * ty - inflow * dy / r);
      w.u = w.u * (1 - 0.85 * k) + vx;
      w.v = w.v * (1 - 0.85 * k) + vy;
      if (w.wind === undefined) continue; // wind-flow sampling only needs the vector
      w.wind = Math.hypot(w.u, w.v);
      w.gust = Math.max(w.gust, w.wind * 1.3);
      if (!Number.isNaN(w.wave)) w.wave = Math.max(w.wave, h.max_wave_m * (r < rm ? 1 : Math.pow(rm / r, 0.7)) * k);
      const ring = Math.exp(-(((r - rm) / (rm * 1.3)) ** 2)) * (r < rm * 0.3 ? 0.25 : 1);
      w.precip = Math.max(w.precip, (h.kind === 'typhoon' ? 36 : 22) * ring * k + (r < gale ? 3 * k : 0));
      w.pressure -= (h.kind === 'typhoon' ? 48 : 16) * Math.exp(-((r / (gale * 0.8)) ** 2));
      w.humidity = Math.max(w.humidity, 96 * k);
      if (k > 0.05) w.simulated = h.name;
    }
    return w;
  }

  // ── Canvas layer pinned to the map's top-left; redrawn after each pan or zoom ──
  const CanvasLayer = L.Layer.extend({
    initialize(draw, { pane, scale = 1, className = '' } = {}) {
      this._draw = draw; this._pane = pane; this._scale = scale; this._className = className;
    },
    onAdd(map) {
      this._map = map;
      this._canvas = L.DomUtil.create('canvas', `sn-wx-canvas ${this._className}`);
      map.getPane(this._pane).appendChild(this._canvas);
      map.on('moveend resize viewreset', this.reset, this);
      map.on('zoomstart', this._hide, this);
      this.reset();
    },
    onRemove(map) {
      map.off('moveend resize viewreset', this.reset, this);
      map.off('zoomstart', this._hide, this);
      this._canvas.remove();
    },
    _hide() { this._canvas.style.visibility = 'hidden'; },
    reset() {
      const map = this._map, size = map.getSize(), c = this._canvas;
      L.DomUtil.setPosition(c, map.containerPointToLayerPoint([0, 0]));
      c.width = Math.max(1, Math.ceil(size.x / this._scale));
      c.height = Math.max(1, Math.ceil(size.y / this._scale));
      c.style.width = `${size.x}px`;
      c.style.height = `${size.y}px`;
      c.style.visibility = '';
      this.redraw();
    },
    redraw() { if (this._map) this._draw(this._canvas, this._map, this._scale); }
  });

  // ── Wind flow particles ──
  class Flow {
    constructor(sampleUV) {
      this.sampleUV = sampleUV;
      this.running = false;
      this.color = 'rgba(255,255,255,0.78)';
      this.layer = new CanvasLayer((c, map) => this.reset(c, map), { pane: 'wxFlow', className: 'sn-wx-flow' });
      this.frame = this.frame.bind(this);
    }
    reset(canvas, map) {
      this.canvas = canvas; this.map = map;
      this.ctx = canvas.getContext('2d');
      const W = canvas.width, H = canvas.height;
      this.lats = new Float32Array(H);
      this.lngs = new Float32Array(W);
      for (let y = 0; y < H; y++) this.lats[y] = map.containerPointToLatLng([0, y]).lat;
      for (let x = 0; x < W; x++) this.lngs[x] = map.containerPointToLatLng([x, 0]).lng;
      const n = Math.min(3200, Math.round(W * H / 700));
      this.particles = Array.from({ length: n }, () => this.spawn({}, true));
      this.ctx.clearRect(0, 0, W, H);
      if (this.running) this.kick();
    }
    spawn(p, randomAge) {
      p.x = Math.random() * this.canvas.width;
      p.y = Math.random() * this.canvas.height;
      p.max = 50 + Math.random() * 70;
      p.age = randomAge ? Math.random() * p.max : 0;
      return p;
    }
    start() { this.running = true; this.kick(); }
    stop() {
      this.running = false;
      cancelAnimationFrame(this.raf);
      this.raf = null;
      if (this.ctx) this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    clear() { if (this.ctx) this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height); }
    kick() { if (!this.raf && this.canvas) this.raf = requestAnimationFrame(this.frame); }
    frame() {
      this.raf = null;
      if (!this.running || !this.canvas) return;
      if (document.hidden) { setTimeout(() => this.kick(), 500); return; }
      const { ctx, canvas } = this, W = canvas.width, H = canvas.height;
      ctx.globalCompositeOperation = 'destination-in';
      ctx.fillStyle = 'rgba(0,0,0,0.92)';
      ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = this.color;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      for (const p of this.particles) {
        const xi = p.x | 0, yi = p.y | 0;
        const uv = xi >= 0 && yi >= 0 && xi < W && yi < H ? this.sampleUV(this.lats[yi], this.lngs[xi]) : null;
        if (!uv || ++p.age > p.max) { this.spawn(p, false); continue; }
        const nx = p.x + uv[0] * 0.045, ny = p.y - uv[1] * 0.045;
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(nx, ny);
        p.x = nx; p.y = ny;
      }
      ctx.stroke();
      this.kick();
    }
  }

  // ── Route geometry (client copy of the server helpers) ──
  function pathLength(wps) { let d = 0; for (let i = 1; i < wps.length; i++) d += nm(wps[i - 1], wps[i]); return d; }
  function pointAt(wps, dist) {
    let left = Math.max(0, dist);
    for (let i = 1; i < wps.length; i++) {
      const d = nm(wps[i - 1], wps[i]);
      if (left <= d || i === wps.length - 1) {
        const t = d ? Math.min(1, left / d) : 1, a = wps[i - 1], b = wps[i];
        return { lat: a[0] + (b[0] - a[0]) * t, lng: a[1] + (b[1] - a[1]) * t, heading: bearing(a, b), segment: i };
      }
      left -= d;
    }
    const p = wps[wps.length - 1];
    return { lat: p[0], lng: p[1], heading: 0, segment: wps.length - 1 };
  }
  // The part of a route already sailed: start to the vessel's current distance along it
  function travelledPath(wps, dist) {
    const p = pointAt(wps, dist);
    return [...wps.slice(0, p.segment), [p.lat, p.lng]];
  }
  // Dead-reckoning point `nmAhead` along a heading
  function ahead(lat, lng, headingDeg, nmAhead) {
    return [lat + nmAhead / 60 * Math.cos(headingDeg * RAD), lng + nmAhead / 60 * Math.sin(headingDeg * RAD) / Math.cos(lat * RAD)];
  }

  // ── Mount ──
  // mode 'fleet': every vessel and voyage, optional side panel
  // mode 'op':    one STS operation; the page draws its own routes and vessels on the returned map
  // mode 'pick':  choose a meeting point; emits a 'wx:pick' event on the root element
  function mount(root, { panel = null, mode = 'fleet', opId = null, center = null, zoom = null } = {}) {
    const savedView = store.get('sn-wx-view');
    const st = {
      grid: null, frame: null, hour: 0, layer: 'wind', radar: false,
      view: VIEWS[savedView] ? savedView : 'satellite', base: null,
      overlays: { flow: !reducedMotion, fleet: true, tracks: true, zones: true, labels: true, seamarks: false, observed: true },
      vessels: [], voyages: [], locations: [], hazards: [], hazardKey: '',
      tracks: new Map(), byId: new Map(), follow: null, pick: null,
      playing: null, observedUrl: null
    };

    root.innerHTML = chromeHTML(mode);
    root.dataset.mode = mode;
    const $ = sel => root.querySelector(sel);
    const mapEl = $('.sn-wx-map');

    const map = L.map(mapEl, { center: center || [4.5, 110.5], zoom: zoom || 5, minZoom: 4, maxZoom: 12, zoomControl: false, attributionControl: false });
    [['wxRaster', 300], ['wxRef', 320], ['wxFlow', 330], ['wxSea', 340]].forEach(([name, z]) => {
      map.createPane(name).style.zIndex = z;
      map.getPane(name).style.pointerEvents = 'none';
    });

    // ── Map views ──
    const gibsDate = (() => {
      const d = new Date();
      if (d.getUTCHours() < 10) d.setUTCDate(d.getUTCDate() - 1); // the Borneo afternoon pass is processed by ~10:00 UTC
      return d.toISOString().slice(0, 10);
    })();
    function buildBase(name) {
      const t = (url, o = {}) => L.tileLayer(url, { maxZoom: 12, ...o });
      const ref = (path, o = {}) => t(`${ESRI}/${path}/MapServer/tile/{z}/{y}/{x}`, { pane: 'wxRef', ...o });
      if (name === 'satellite') {
        return L.layerGroup([
          t(`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`),
          t(`https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_NOAA20_CorrectedReflectance_TrueColor/default/${gibsDate}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg`,
            { maxNativeZoom: 9, opacity: 0.85 }),
          ref('Reference/World_Boundaries_and_Places', { opacity: 0.75 })
        ]);
      }
      if (name === 'ocean') {
        return L.layerGroup([t(`${ESRI}/Ocean/World_Ocean_Base/MapServer/tile/{z}/{y}/{x}`), ref('Ocean/World_Ocean_Reference', { opacity: 0.85 })]);
      }
      if (name === 'light') {
        return L.layerGroup([t(`${ESRI}/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`), ref('Canvas/World_Light_Gray_Reference')]);
      }
      return L.layerGroup([t(`${ESRI}/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`), ref('Canvas/World_Dark_Gray_Reference')]);
    }
    const bases = {};
    function applyBase() {
      const want = st.radar ? 'radar' : st.view;
      if (st.base === want) return;
      if (st.base) map.removeLayer(bases[st.base]);
      bases[want] = bases[want] || buildBase(want);
      bases[want].addTo(map);
      st.base = want;
      root.dataset.view = want;
      flow.color = flowColor();
    }
    // Light particles over colour fields and dark maps, dark ones over the bright chart views
    function flowColor() {
      if (st.radar) return 'rgba(226,232,240,0.5)';
      if (st.layer || !VIEWS[st.view].bright) return 'rgba(255,255,255,0.78)';
      return 'rgba(20,15,31,0.5)';
    }
    function setView(name) {
      st.view = name;
      store.set('sn-wx-view', name);
      if (st.radar) { setFull(false); return; }
      applyBase();
      renderMenu();
    }

    const seamarks = L.tileLayer('https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png', { pane: 'wxSea', maxZoom: 12, minZoom: 6 });
    let observedLayer = null;

    const coverage = L.rectangle(CORRIDOR, { color: '#94a3b8', weight: 1, dashArray: '4 6', fill: false, opacity: 0.6, interactive: false });
    const raster = new CanvasLayer(drawRaster, { pane: 'wxRaster', scale: RASTER_SCALE, className: 'sn-wx-raster' });
    const flow = new Flow((lat, lng) => {
      if (!st.frame) return null;
      const w = sampleAt(lat, lng, st.frame, true);
      return w ? [w.u, w.v] : null;
    });
    const zoneLayer = L.layerGroup().addTo(map);
    const voyageLayer = L.layerGroup().addTo(map);
    const trackLayer = L.layerGroup().addTo(map);
    const outlookLayer = L.layerGroup().addTo(map);
    const vesselLayer = L.layerGroup().addTo(map);
    const placeLayer = L.layerGroup().addTo(map);
    const pickLayer = L.layerGroup().addTo(map);
    const vesselMarkers = new Map();
    const placeMarkers = [];

    // Weather at a point for one frame, including simulated storms; null outside the forecast area
    function sampleAt(lat, lng, frame, uvOnly) {
      const g = st.grid;
      const u = bilinear(g, frame.u, lat, lng);
      if (Number.isNaN(u)) return null;
      const w = { u, v: bilinear(g, frame.v, lat, lng) };
      if (uvOnly) return st.hazards.length ? applyHazards(st.hazards, lat, lng, w) : w;
      w.wind = bilinear(g, frame.wind, lat, lng);
      w.gust = bilinear(g, frame.gust, lat, lng);
      w.precip = bilinear(g, frame.precip, lat, lng);
      w.pressure = bilinear(g, frame.pressure, lat, lng);
      w.temp = bilinear(g, frame.temp, lat, lng);
      w.humidity = bilinear(g, frame.humidity, lat, lng);
      w.wave = bilinear(g, frame.wave, lat, lng);
      w.wave_dir = bilinear(g, frame.wave_dir, lat, lng);
      w.wave_period = bilinear(g, frame.wave_period, lat, lng);
      return applyHazards(st.hazards, lat, lng, w);
    }
    const frameCache = new Map();
    function frameFor(hour) {
      const h = clamp(Math.round(hour), 0, st.grid.maxHour);
      if (!frameCache.has(h)) frameCache.set(h, frameAt(st.grid, h));
      return frameCache.get(h);
    }
    const nowWeather = (lat, lng) => st.grid ? sampleAt(lat, lng, frameFor(0)) : null;

    function drawRaster(canvas, m, scale) {
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const key = st.radar ? 'precip' : st.layer;
      if (!st.frame || !key) return;
      const def = LAYERS[key];
      const W = canvas.width, H = canvas.height, img = ctx.createImageData(W, H), px = img.data;
      const lats = new Float32Array(H), lngs = new Float32Array(W);
      for (let y = 0; y < H; y++) lats[y] = m.containerPointToLatLng([0, y * scale + scale / 2]).lat;
      for (let x = 0; x < W; x++) lngs[x] = m.containerPointToLatLng([x * scale + scale / 2, 0]).lng;
      const alpha = st.radar ? 235 : 190;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const w = sampleAt(lats[y], lngs[x], st.frame);
          if (!w) continue;
          const v = w[key];
          if (Number.isNaN(v) || (def.min != null && v < def.min)) continue;
          const c = colorOf(def.stops, v), o = (y * W + x) * 4;
          px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2];
          // Light rain fades in instead of stamping hard edges
          px[o + 3] = def.min != null ? alpha * clamp((v - def.min) / 0.6 + 0.35, 0, 1) : alpha;
        }
      }
      ctx.putImageData(img, 0, 0);
    }

    // ── Standard view or full-screen radar ──
    function setRadar(on) {
      st.radar = on;
      root.classList.toggle('is-radar', on);
      applyBase();
      syncObserved();
      renderMenu();
      renderLegend();
      raster.redraw();
      refreshPlaces();
    }

    function setFull(on) {
      root.classList.toggle('is-full', on);
      document.body.classList.toggle('sn-wx-lock', on);
      const btn = $('[data-act="full"]');
      btn.setAttribute('aria-pressed', String(on));
      btn.querySelector('span').textContent = on ? 'Exit full screen' : 'Full screen';
      btn.querySelector('svg').innerHTML = on
        ? '<path d="M9 4v5H4"/><path d="M15 4v5h5"/><path d="M9 20v-5H4"/><path d="M15 20v-5h5"/>'
        : '<path d="M4 9V4h5"/><path d="M20 9V4h-5"/><path d="M4 15v5h5"/><path d="M20 15v5h-5"/>';
      // Keep the same sea area framed as the map grows or shrinks; a view wider than the corridor snaps to it
      const corridor = L.latLngBounds(CORRIDOR);
      const view = map.getBounds().contains(corridor) ? corridor : map.getBounds();
      setRadar(on);
      map.invalidateSize({ pan: false });
      map.fitBounds(view, { animate: false });
      raster.reset();
      flow.layer.reset();
      if (on) btn.focus();
    }

    // Observed radar (RainViewer) is only meaningful for the current hour
    function syncObserved() {
      const want = st.radar && st.overlays.observed && st.hour === 0 && st.observedUrl;
      if (want && !observedLayer) {
        observedLayer = L.tileLayer(st.observedUrl, { pane: 'wxRaster', opacity: 0.85, maxNativeZoom: 7, maxZoom: 12, zIndex: 5 }).addTo(map);
      } else if (!want && observedLayer) {
        map.removeLayer(observedLayer);
        observedLayer = null;
      }
    }
    function loadObserved() {
      fetch('https://api.rainviewer.com/public/weather-maps.json')
        .then(r => r.ok ? r.json() : null)
        .then(j => {
          const last = j && j.radar && j.radar.past && j.radar.past[j.radar.past.length - 1];
          if (!last) return;
          const url = `${j.host}${last.path}/256/{z}/{x}/{y}/2/1_1.png`;
          if (url !== st.observedUrl) {
            st.observedUrl = url;
            st.observedTime = last.time * 1000;
            if (observedLayer) { map.removeLayer(observedLayer); observedLayer = null; }
            syncObserved();
            renderLegend();
          }
        })
        .catch(() => {});
    }

    // ── Time ──
    function setHour(h) {
      if (!st.grid) return;
      st.hour = clamp(Math.round(h), 0, st.grid.maxHour);
      st.frame = frameFor(st.hour);
      const slider = $('.sn-wx-slider');
      slider.value = st.hour;
      slider.setAttribute('aria-valuetext', `${dayMYT(st.frame.time)} ${clockMYT(st.frame.time)} MYT`);
      $('.sn-wx-when-day').textContent = dayMYT(st.frame.time);
      $('.sn-wx-when-clock').textContent = clockMYT(st.frame.time);
      $('.sn-wx-when-lead').textContent = st.hour === 0 ? 'Now' : `+${st.hour} h`;
      syncObserved();
      renderLegend();
      raster.redraw();
      refreshPlaces();
      refreshZones();
      drawOutlook();
      renderPanel();
    }

    function togglePlay() {
      const btn = $('[data-act="play"]');
      if (st.playing) {
        clearInterval(st.playing);
        st.playing = null;
      } else {
        if (st.hour >= st.grid.maxHour) setHour(0);
        // Hour by hour through the confident days, then 3 h at a time so the week plays in about 40 s
        st.playing = setInterval(() => {
          if (st.hour >= st.grid.maxHour) { togglePlay(); return; }
          setHour(st.hour + (st.hour < st.grid.confident ? 1 : 3));
        }, 450);
      }
      btn.setAttribute('aria-label', st.playing ? 'Pause forecast' : 'Play forecast');
      btn.innerHTML = st.playing
        ? svgIcon('<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>', 22)
        : svgIcon('<path d="M7 4.5v15l12-7.5z"/>', 22);
    }

    // ── Menu, legend ──
    function renderMenu() {
      root.querySelectorAll('[data-view]').forEach(b => {
        const on = b.dataset.view === (st.radar ? 'radar' : st.view);
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-pressed', String(on));
      });
      root.querySelectorAll('[data-layer]').forEach(b => {
        const on = !st.radar && b.dataset.layer === st.layer;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-pressed', String(on));
        b.disabled = st.radar;
      });
      root.querySelectorAll('[data-overlay]').forEach(i => { i.checked = st.overlays[i.dataset.overlay]; });
      $('.sn-wx-radar-note').hidden = !st.radar;
      $('[data-overlay="observed"]').closest('label').hidden = !st.radar;
    }

    function renderLegend() {
      const el = $('.sn-wx-legend');
      const key = st.radar ? 'precip' : st.layer;
      if (!key) { el.hidden = true; return; }
      el.hidden = false;
      const def = LAYERS[key];
      const n = def.stops.length;
      const grad = def.stops.map((s, i) => `${s[1]} ${(i / (n - 1) * 100).toFixed(1)}%`).join(', ');
      const ticks = def.stops.filter((_, i) => n <= 9 || i % 2 === 0 || i === n - 1)
        .map(s => `<span style="left:${(def.stops.indexOf(s) / (n - 1) * 100).toFixed(1)}%">${s[0]}</span>`).join('');
      const obs = st.radar && st.hour === 0 && st.observedUrl
        ? `<div class="sn-wx-legend-note">Now: observed radar (RainViewer, ${clockMYT(st.observedTime)} MYT) over model rain</div>` : '';
      el.innerHTML = `
        <div class="sn-wx-legend-head"><span>${st.radar ? 'Radar · precipitation' : def.label}</span><span>${def.unit}</span></div>
        <div class="sn-wx-legend-bar" style="background:linear-gradient(90deg, ${grad})"></div>
        <div class="sn-wx-legend-ticks">${ticks}</div>${obs}`;
    }

    function valueText(w, key) {
      const v = w[key];
      if (Number.isNaN(v)) return key === 'wave' ? 'land' : '—';
      return `${LAYERS[key].fmt(v)} ${LAYERS[key].unit}`;
    }

    // ── Place labels ──
    function arrowSVG(deg) {
      return `<svg class="sn-wx-arrow" width="12" height="12" viewBox="0 0 12 12" style="transform:rotate(${deg}deg)" aria-hidden="true"><path d="M6 1v9M2.5 6.5L6 10l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    function pinValue(w) {
      const key = st.radar ? 'wind' : st.layer;
      if (!key || Number.isNaN(w[key])) return '';
      const def = LAYERS[key];
      let arrow = '';
      // Arrows point the way the wind blows or the waves travel; the unrotated glyph points south.
      // Wave direction is where waves come from, which is exactly that rotation.
      if (def.arrow === 'wind') arrow = arrowSVG(Math.atan2(w.u, w.v) / RAD - 180);
      if (def.arrow === 'wave' && !Number.isNaN(w.wave_dir)) arrow = arrowSVG(w.wave_dir);
      return `${def.fmt(w[key])}${arrow}`;
    }
    function buildPlaces() {
      PLACES.forEach(([name, lat, lng, tier]) => {
        const m = L.marker([lat, lng], {
          icon: L.divIcon({ className: '', iconSize: [0, 0], html: `<div class="sn-wx-pin sn-wx-tier${tier}"><b>${escHTML(name)}</b><span class="sn-wx-pin-val"></span></div>` }),
          interactive: false, keyboard: false
        });
        m.addTo(placeLayer);
        placeMarkers.push({ m, lat, lng });
      });
    }
    function refreshPlaces() {
      if (!st.frame) return;
      placeMarkers.forEach(p => {
        const el = p.m.getElement();
        if (!el) return;
        const w = sampleAt(p.lat, p.lng, st.frame);
        el.querySelector('.sn-wx-pin-val').innerHTML = w ? pinValue(w) : '';
      });
    }
    function syncZoomClass() {
      const z = map.getZoom();
      root.dataset.zoom = z >= 6 ? 'near' : 'far';
      // Storm name labels collide at fleet-wide zoom; their tooltips still name them
      mapEl.classList.toggle('sn-map-far', z < 7);
    }

    // ── STS zones: details on hover, safety at the selected hour ──
    function zoneTip(l, w) {
      const cls = w ? stsClass(w) : null;
      return `<div class="sn-wx-vtip">
        <b>${escHTML(l.name)}</b>
        <span class="sn-wx-vtip-meta">${escHTML(l.region || '')}</span>
        <span>Depth ${escHTML(l.depth_m)} m · ${escHTML(String(l.zone_type || '').replace(/_/g, ' '))} · congestion ${escHTML(l.congestion_level || '—')}</span>
        ${w ? `<span><span class="sn-wx-vtip-tag sn-wx-${cls.key}">${cls.label}</span> wind ${Math.round(w.wind)} kn ${windFrom(w)}, waves ${waveText(w)}</span>` : ''}
        ${mode === 'pick' ? '<span class="sn-wx-vtip-meta">Click to use as the meeting point</span>' : ''}
      </div>`;
    }
    function refreshZones() {
      zoneLayer.clearLayers();
      if (!st.overlays.zones || !st.frame) return;
      st.locations.forEach(l => {
        const w = sampleAt(l.coordinates_lat, l.coordinates_lng, st.frame);
        const cls = w ? stsClass(w) : { key: 'fair' };
        L.marker([l.coordinates_lat, l.coordinates_lng], {
          icon: L.divIcon({ className: '', iconSize: [14, 14], iconAnchor: [7, 7], html: `<div class="sn-wx-zone sn-wx-${cls.key}"></div>` }),
          zIndexOffset: 200, title: l.name
        }).bindTooltip(zoneTip(l, w), { className: 'sn-wx-tip', direction: 'top', offset: [0, -8] })
          .on('click', e => {
            if (mode === 'pick') pick(l.coordinates_lat, l.coordinates_lng, l);
            openPointPopup(e.latlng, l);
          })
          .addTo(zoneLayer);
      });
    }

    // ── Vessels: details on hover, full card with links on click ──
    function vesselCard(v, links) {
      const w = nowWeather(v.current_lat, v.current_lng);
      const cls = w ? (v.status === 'sts_operation' ? stsClass(w) : transitClass(w)) : null;
      const leg = activeLegs().find(l => l.vessel_id === v.id);
      return `<div class="sn-wx-vtip">
        <b>${escHTML(v.name)}</b>
        <span class="sn-wx-vtip-meta">IMO ${escHTML(v.imo_number)} · ${escHTML(v.vessel_type)}${v.flag_state ? ` · ${escHTML(v.flag_state)}` : ''}</span>
        <span>${typeof snVesselBadgeHTML === 'function' ? snVesselBadgeHTML(v.status) : `<span class="sn-badge sn-badge-${escHTML(v.status)}">${statusText(v.status)}</span>`} ${v.current_speed_knots || 0} kn · heading ${Math.round(v.current_heading || 0)}°</span>
        ${leg ? `<span>To rendezvous #${leg.op}: ${leg.remaining.toFixed(0)} NM, about ${leg.hoursLeft.toFixed(1)} h</span>` : ''}
        ${w ? `<span><span class="sn-wx-vtip-tag sn-wx-${cls.key}">${cls.label}</span> now: wind ${Math.round(w.wind)} kn ${windFrom(w)}, waves ${waveText(w)}</span>`
            : '<span class="sn-wx-vtip-meta">Outside the forecast area</span>'}
        ${links ? `<span class="sn-wx-vtip-actions">${v.can_view === false ? '' : `<a href="/vessels/${v.id}">View details →</a>`}<button type="button" data-follow="${v.id}">${st.follow === v.id ? 'Stop following' : 'Follow'}</button></span>` : ''}
      </div>`;
    }

    // Markers glide between the 5-second position updates instead of jumping
    const tweens = new Map();
    let tweenRaf = null;
    function moveMarker(id, m, to) {
      const from = m.getLatLng();
      const dist = from.distanceTo(to);
      if (reducedMotion || dist < 2 || dist > 150000) { m.setLatLng(to); return; }
      tweens.set(id, { m, from, to: L.latLng(to), t0: performance.now(), dur: REFRESH_MS - 300 });
      if (!tweenRaf) tweenRaf = requestAnimationFrame(stepTweens);
    }
    function stepTweens(now) {
      tweenRaf = null;
      for (const [id, t] of tweens) {
        const k = Math.min(1, (now - t.t0) / t.dur);
        t.m.setLatLng([t.from.lat + (t.to.lat - t.from.lat) * k, t.from.lng + (t.to.lng - t.from.lng) * k]);
        if (k >= 1) tweens.delete(id);
      }
      if (tweens.size) tweenRaf = requestAnimationFrame(stepTweens);
    }

    function vesselColor(v) {
      const role = voyageRole(v.id);
      return role ? VOYAGE_COLORS[role] : null;
    }
    function refreshVessels() {
      if (mode === 'op') return;
      const seen = new Set();
      if (!st.overlays.fleet) { vesselLayer.clearLayers(); vesselMarkers.clear(); return; }
      st.vessels.forEach(v => {
        if (v.current_lat == null || v.current_lng == null) return;
        seen.add(v.id);
        const icon = VESSEL_ICON(v.status, v.current_heading, vesselColor(v));
        const to = [v.current_lat, v.current_lng];
        let m = vesselMarkers.get(v.id);
        if (!m) {
          m = L.marker(to, { icon, zIndexOffset: 1000, title: v.name, riseOnHover: true })
            .bindTooltip(() => vesselCard(st.byId.get(v.id) || v, false), { className: 'sn-wx-tip', direction: 'top', offset: [0, -10] })
            .bindPopup(() => vesselCard(st.byId.get(v.id) || v, true), { className: 'sn-wx-popup', minWidth: 260 })
            .addTo(vesselLayer);
          vesselMarkers.set(v.id, m);
        } else {
          m.setIcon(icon);
          moveMarker(v.id, m, to);
          if (m.isTooltipOpen()) m.getTooltip().update(); // re-runs the content function with fresh data
        }
      });
      for (const [id, m] of vesselMarkers) if (!seen.has(id)) { vesselLayer.removeLayer(m); vesselMarkers.delete(id); }
      if (st.follow) {
        const v = st.byId.get(st.follow);
        if (v) map.panTo([v.current_lat, v.current_lng], { animate: !reducedMotion, duration: 1.2 });
      }
    }
    function voyageRole(vesselId) {
      for (const s of st.voyages) {
        const v = s.vessels.find(x => x.id === vesselId);
        if (v && s.rdv_phase === 'pre_approach') return v.role;
      }
      return null;
    }

    // Tracks: the route already sailed for vessels on a rendezvous, otherwise the positions seen while
    // this page is open; a dashed course vector shows where each moving vessel will be in an hour
    function recordTracks() {
      const t = Date.now();
      st.vessels.forEach(v => {
        if (v.current_lat == null) return;
        const tr = st.tracks.get(v.id) || [];
        const last = tr[tr.length - 1];
        if (!last || nm(last, [v.current_lat, v.current_lng]) > 0.05) tr.push([v.current_lat, v.current_lng, t]);
        if (tr.length > TRACK_POINTS) tr.shift();
        st.tracks.set(v.id, tr);
      });
    }
    function drawTracks() {
      trackLayer.clearLayers();
      if (!st.overlays.fleet || !st.overlays.tracks) return;
      const legs = activeLegs();
      const drawn = new Set();
      legs.forEach(leg => {
        const path = travelledPath(leg.waypoints, leg.done);
        if (path.length < 2) return;
        drawn.add(leg.vessel_id);
        // White wake dots over the planned route mark the part already sailed
        L.polyline(path, { color: '#ffffff', weight: 3, opacity: 1, dashArray: '1 7', lineCap: 'round' })
          .bindTooltip(`${escHTML(leg.name)}: track sailed, ${leg.done.toFixed(0)} NM since departure`, { className: 'sn-wx-tip', sticky: true })
          .addTo(trackLayer);
      });
      st.vessels.forEach(v => {
        if (v.current_lat == null) return;
        const color = vesselColor(v) || VESSEL_STATUS_COLORS[v.status] || '#64748b';
        const tr = st.tracks.get(v.id) || [];
        if (!drawn.has(v.id) && tr.length > 1) {
          const mins = Math.round((tr[tr.length - 1][2] - tr[0][2]) / 60000);
          L.polyline(tr.map(p => [p[0], p[1]]), { color, weight: 3, opacity: 0.8 })
            .bindTooltip(`${escHTML(v.name)}: track over the last ${mins || 1} min`, { className: 'sn-wx-tip', sticky: true })
            .addTo(trackLayer);
        }
        const kn = +v.current_speed_knots || 0;
        if (kn > 0.5 && (v.status === 'underway' || v.status === 'active')) {
          const end = ahead(v.current_lat, v.current_lng, +v.current_heading || 0, kn);
          L.polyline([[v.current_lat, v.current_lng], end], { color, weight: 2, opacity: 0.95, dashArray: '6 4' })
            .bindTooltip(`${escHTML(v.name)}: course ${Math.round(v.current_heading || 0)}°, position in 1 h at ${kn} kn`, { className: 'sn-wx-tip', sticky: true })
            .addTo(trackLayer);
          L.circleMarker(end, { radius: 3, color, weight: 2, fillColor: '#ffffff', fillOpacity: 1, interactive: false }).addTo(trackLayer);
        }
      });
    }

    function setFollow(id) {
      st.follow = st.follow === id ? null : id;
      const chip = $('.sn-wx-follow');
      const v = st.follow && st.byId.get(st.follow);
      chip.hidden = !v;
      if (v) {
        chip.querySelector('b').textContent = v.name;
        map.flyTo([v.current_lat, v.current_lng], Math.max(map.getZoom(), 8), { duration: reducedMotion ? 0 : 0.8 });
      }
      map.closePopup();
    }

    // Legs still under way, with where each vessel will be `hours` from now
    function activeLegs() {
      const out = [];
      st.voyages.forEach(s => {
        if (s.rdv_phase !== 'pre_approach' || (mode === 'op' && s.id !== opId)) return;
        s.legs.forEach(l => {
          if (l.progress >= 1) return;
          const total = pathLength(l.waypoints);
          out.push({
            op: s.id, role: l.role, name: l.vessel_name, vessel_id: l.vessel_id, speed: l.speed_kn,
            done: total * l.progress, remaining: total * (1 - l.progress), waypoints: l.waypoints,
            hoursLeft: total * (1 - l.progress) / l.speed_kn,
            at(hours) { return pointAt(this.waypoints, this.done + Math.min(this.remaining, this.speed * hours)); }
          });
        });
      });
      return out;
    }

    // Forecast along each remaining route, every 3 h of sailing, plus a ghost vessel at the selected hour
    function drawOutlook() {
      outlookLayer.clearLayers();
      if (!st.overlays.fleet || !st.grid) return;
      activeLegs().forEach(leg => {
        const lastH = Math.min(st.grid.maxHour, Math.ceil(leg.hoursLeft));
        for (let h = 3; h < lastH; h += 3) {
          const p = leg.at(h), w = sampleAt(p.lat, p.lng, frameFor(h));
          if (!w) continue;
          const cls = transitClass(w), t = st.grid.times[0] + h * 3600000;
          L.marker([p.lat, p.lng], {
            icon: L.divIcon({ className: '', iconSize: [12, 12], iconAnchor: [6, 6], html: `<div class="sn-wx-chip sn-wx-${cls.key}${h === st.hour ? ' is-now' : ''}"></div>` }),
            zIndexOffset: 600
          }).bindTooltip(`<b>${escHTML(leg.name)} · +${h} h</b> (${dayMYT(t)} ${clockMYT(t)} MYT)<br>${cls.label}: wind ${Math.round(w.wind)} kn ${windFrom(w)}, gusts ${Math.round(w.gust)} kn<br>Waves ${waveText(w)} · rain ${LAYERS.precip.fmt(w.precip)} mm/h${w.simulated ? `<br>Inside simulated ${escHTML(w.simulated)}` : ''}`, { className: 'sn-wx-tip' })
            .addTo(outlookLayer);
        }
        if (st.hour > 0) {
          const p = leg.at(st.hour);
          const arrived = st.hour >= leg.hoursLeft;
          L.marker([p.lat, p.lng], {
            icon: L.divIcon({
              className: '', iconSize: [14, 18], iconAnchor: [7, 9],
              html: `<div class="sn-wx-ghost" style="transform:rotate(${p.heading}deg)"><svg width="14" height="18" viewBox="0 0 14 18"><path d="M7 1L13 17H1Z" fill="none" stroke="${VOYAGE_COLORS[leg.role]}" stroke-width="2" stroke-dasharray="3 2"/></svg></div>`
            }),
            zIndexOffset: 900
          }).bindTooltip(`${escHTML(leg.name)}: ${arrived ? 'at the rendezvous point' : 'projected position'} at +${st.hour} h`, { className: 'sn-wx-tip' })
            .addTo(outlookLayer);
        }
      });
    }

    // ── Meeting-point picking ──
    function pick(lat, lng, zone) {
      st.pick = [lat, lng];
      pickLayer.clearLayers();
      L.marker([lat, lng], {
        icon: L.divIcon({ className: '', iconSize: [18, 18], iconAnchor: [9, 9], html: `<div class="sn-wx-pickmark"></div>` }),
        zIndexOffset: 1200, interactive: false
      }).addTo(pickLayer);
      const w = nowWeather(lat, lng);
      root.dispatchEvent(new CustomEvent('wx:pick', { detail: { lat, lng, zone: zone || null, safety: w ? stsClass(w) : null, weather: w } }));
    }

    // ── Point forecast popup with a 7-day wind and wave trace ──
    function openPointPopup(latlng, zone) {
      if (!st.grid) return;
      const { lat, lng } = latlng;
      const w = sampleAt(lat, lng, st.frame);
      if (!w) {
        L.popup({ className: 'sn-wx-popup' }).setLatLng(latlng).setContent('<div class="sn-wx-pop">Outside the forecast area (1.5°S–12°N, 98°E–122°E).</div>').openOn(map);
        return;
      }
      const series = [];
      for (let h = 0; h <= st.grid.maxHour; h += 3) {
        const s = sampleAt(lat, lng, frameFor(h));
        series.push({ h, wind: s.wind, wave: s.wave });
      }
      const cls = stsClass(w);
      L.popup({ className: 'sn-wx-popup', maxWidth: 320, minWidth: 280 }).setLatLng(latlng).setContent(`
        <div class="sn-wx-pop">
          <div class="sn-wx-pop-head">
            ${zone ? `<b>${escHTML(zone.name)}</b>` : ''}
            <b>${dms(lat, 'N', 'S')} · ${dms(lng, 'E', 'W')}</b>
            <span>${dayMYT(st.frame.time)} ${clockMYT(st.frame.time)} MYT${st.hour ? ` (+${st.hour} h)` : ' (now)'}</span>
            ${mode === 'pick' ? '<span class="sn-wx-pop-picked">Set as the meeting point</span>' : ''}
          </div>
          <dl class="sn-wx-pop-grid">
            <div><dt>Wind</dt><dd>${Math.round(w.wind)} kn ${windFrom(w)}</dd></div>
            <div><dt>Gusts</dt><dd>${Math.round(w.gust)} kn</dd></div>
            <div><dt>Waves</dt><dd>${Number.isNaN(w.wave) ? 'land' : `${w.wave.toFixed(1)} m${Number.isNaN(w.wave_period) ? '' : ` · ${w.wave_period.toFixed(0)} s`}`}</dd></div>
            <div><dt>Rain</dt><dd>${LAYERS.precip.fmt(w.precip)} mm/h</dd></div>
            <div><dt>Pressure</dt><dd>${Math.round(w.pressure)} hPa</dd></div>
            <div><dt>Air</dt><dd>${Math.round(w.temp)} °C · ${Math.round(w.humidity)}%</dd></div>
          </dl>
          <div class="sn-wx-verdict sn-wx-${cls.key}">${cls.label} <small>OCIMF: wind under 15 kn, waves under 1 m</small></div>
          ${sparkline(series)}
          ${w.simulated ? `<div class="sn-wx-pop-note">Includes simulated ${escHTML(w.simulated)}</div>` : ''}
        </div>`).openOn(map);
    }

    function sparkline(series) {
      const W = 272, H = 84, padL = 4, padR = 4, top = 16, bottom = 18, plotH = H - top - bottom;
      const maxWind = Math.max(10, ...series.map(s => s.wind));
      const waves = series.filter(s => !Number.isNaN(s.wave));
      const maxWave = Math.max(1, ...waves.map(s => s.wave));
      const x = h => padL + h / st.grid.maxHour * (W - padL - padR);
      const yW = v => top + plotH - v / maxWind * plotH, yH = v => top + plotH - v / maxWave * plotH;
      const line = (pts, y, key) => pts.map((s, i) => `${i ? 'L' : 'M'}${x(s.h).toFixed(1)} ${y(s[key]).toFixed(1)}`).join(' ');
      const days = [];
      // Seven day ticks; labels on every other day so the short names never collide at this width
      let dayN = 0;
      for (let h = 0; h <= st.grid.maxHour; h++) {
        const t = st.grid.times[0] + h * 3600000;
        if (clockMYT(t) !== '00:00') continue;
        days.push(`<line x1="${x(h)}" x2="${x(h)}" y1="${top}" y2="${top + plotH}" class="sn-wx-spark-grid"/>`);
        if (dayN++ % 2 === 0 && x(h) < W - 22) days.push(`<text x="${x(h) + 3}" y="${H - 5}" class="sn-wx-spark-txt">${fmtTime(t, { weekday: 'short' })}</text>`);
      }
      const span = Math.round(st.grid.maxHour / 24);
      return `
        <svg class="sn-wx-spark" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${span}-day forecast: wind up to ${Math.round(maxWind)} knots, waves up to ${maxWave.toFixed(1)} metres">
          ${days.join('')}
          <path d="${line(series, yW, 'wind')}" class="sn-wx-spark-wind"/>
          ${waves.length > 1 ? `<path d="${line(waves, yH, 'wave')}" class="sn-wx-spark-wave"/>` : ''}
          <line x1="${x(st.hour)}" x2="${x(st.hour)}" y1="${top - 4}" y2="${top + plotH}" class="sn-wx-spark-now"/>
          <text x="${padL}" y="11" class="sn-wx-spark-txt"><tspan class="sn-wx-spark-k-wind">■</tspan> wind, peak ${Math.round(maxWind)} kn</text>
          ${waves.length > 1 ? `<text x="${W - padR}" y="11" text-anchor="end" class="sn-wx-spark-txt"><tspan class="sn-wx-spark-k-wave">■</tspan> waves, peak ${maxWave.toFixed(1)} m</text>` : ''}
        </svg>`;
    }

    // ── Fleet panel ──
    function focusVessel(id) {
      const v = st.byId.get(id);
      if (!v) return;
      const leg = activeLegs().find(l => l.vessel_id === id);
      const p = leg && st.hour > 0 ? leg.at(st.hour) : { lat: v.current_lat, lng: v.current_lng };
      map.flyTo([p.lat, p.lng], Math.max(map.getZoom(), 8), { duration: reducedMotion ? 0 : 0.8 });
      if (panel) panel.querySelectorAll('[data-vessel]').forEach(r => r.classList.toggle('is-focus', Number(r.dataset.vessel) === id));
    }

    function renderPanel() {
      if (!panel || !st.grid || !st.frame) return;
      const legs = activeLegs();
      const when = st.hour === 0 ? 'now' : `+${st.hour} h`;
      const set = (k, html) => { const el = panel.querySelector(`[data-wx="${k}"]`); if (el) el.innerHTML = html; };
      set('when', `${escHTML(dayMYT(st.frame.time))} ${clockMYT(st.frame.time)} MYT (${when})`);

      const underway = st.vessels.filter(v => v.status === 'underway').length;
      set('counts', `
        <div class="sn-wxp-count-item"><b>${st.vessels.length}</b><span>Vessels</span></div>
        <div class="sn-wxp-count-item"><b>${underway}</b><span>Under way</span></div>
        <div class="sn-wxp-count-item"><b>${st.locations.length}</b><span>STS zones</span></div>
        <div class="sn-wxp-count-item"><b>${st.hazards.length}</b><span>Storm zones</span></div>`);

      // Corridor extremes at the selected hour (sea only for waves)
      let maxW = { v: 0 }, maxH = { v: 0 }, maxR = { v: 0 };
      for (let lat = -1.5; lat <= 12; lat += 0.5) {
        for (let lng = 98; lng <= 122; lng += 0.5) {
          const w = sampleAt(lat, lng, st.frame);
          if (!w) continue;
          if (w.wind > maxW.v) maxW = { v: w.wind, lat, lng };
          if (!Number.isNaN(w.wave) && w.wave > maxH.v) maxH = { v: w.wave, lat, lng };
          if (w.precip > maxR.v) maxR = { v: w.precip, lat, lng };
        }
      }
      const where = p => p.lat == null ? '' : `<small>near ${Math.abs(p.lat).toFixed(1)}°${p.lat >= 0 ? 'N' : 'S'} ${p.lng.toFixed(1)}°E</small>`;
      set('extremes', `
        <div class="sn-wxp-stat"><span>Strongest wind</span><b>${Math.round(maxW.v)} kn</b>${where(maxW)}</div>
        <div class="sn-wxp-stat"><span>Highest waves</span><b>${maxH.v.toFixed(1)} m</b>${where(maxH)}</div>
        <div class="sn-wxp-stat"><span>Heaviest rain</span><b>${LAYERS.precip.fmt(maxR.v)} mm/h</b>${where(maxR)}</div>
        <div class="sn-wxp-stat"><span>Simulated storms</span><b>${st.hazards.length}</b><small>${st.hazards.map(h => escHTML(h.name)).join(', ') || 'none active'}</small></div>`);

      // Fleet at the selected hour: vessels on a rendezvous route are shown where they will be
      const rows = st.vessels.filter(v => v.current_lat != null).map(v => {
        const leg = legs.find(l => l.vessel_id === v.id);
        const p = leg && st.hour > 0 ? leg.at(st.hour) : { lat: v.current_lat, lng: v.current_lng };
        const w = sampleAt(p.lat, p.lng, st.frame);
        const cls = w ? (v.status === 'sts_operation' ? stsClass(w) : transitClass(w)) : null;
        return { v, w, cls, leg, rank: cls ? { severe: 0, rough: 1, fair: 2 }[cls.key] : 3 };
      }).sort((a, b) => a.rank - b.rank || a.v.name.localeCompare(b.v.name));
      set('fleet-count', rows.length);
      set('fleet', rows.map(({ v, w, cls, leg }) => `
        <li><button type="button" class="sn-wxp-vessel${st.follow === v.id ? ' is-focus' : ''}" data-vessel="${v.id}" title="IMO ${escHTML(v.imo_number)} · ${escHTML(v.vessel_type)}">
          <span class="sn-wxp-dot" style="background:${leg ? VOYAGE_COLORS[leg.role] : VESSEL_STATUS_COLORS[v.status] || '#64748b'}"></span>
          <span class="sn-wxp-vname"><b>${escHTML(v.name)}</b><small>${leg ? `Under way to rendezvous #${leg.op}${st.hour > 0 ? ` · projected +${st.hour} h` : ''}` : `${statusText(v.status)} · ${v.current_speed_knots || 0} kn`}</small></span>
          ${w ? `<span class="sn-wxp-vwx"><b>${Math.round(w.wind)} kn</b><small>${waveText(w)}</small></span>
                 <span class="sn-wxp-badge sn-wx-${cls.key}">${cls.key === 'fair' ? 'Fair' : cls.key === 'rough' ? 'Rough' : 'Severe'}</span>`
               : '<span class="sn-wxp-vwx"><small>no forecast</small></span>'}
        </button></li>`).join(''));

      // Route weather outlook: the worst conditions each vessel sails into before the rendezvous
      set('routes', legs.length ? legs.map(leg => {
        const steps = [];
        const lastH = Math.min(st.grid.maxHour, Math.ceil(leg.hoursLeft));
        for (let h = 0; h <= lastH; h += 3) {
          const p = leg.at(h), w = sampleAt(p.lat, p.lng, frameFor(h));
          if (w) steps.push({ h, w, cls: transitClass(w) });
        }
        if (!steps.length) return '';
        const score = s => s.w.wind / 34 + (Number.isNaN(s.w.wave) ? 0 : s.w.wave / 4);
        const worst = steps.reduce((a, b) => score(b) > score(a) ? b : a);
        return `
          <div class="sn-wxp-route">
            <div class="sn-wxp-route-head"><span class="sn-wxp-dot" style="background:${VOYAGE_COLORS[leg.role]}"></span><b>${escHTML(leg.name)}</b><small>Op #${leg.op} · ${leg.remaining.toFixed(0)} NM · ${leg.hoursLeft.toFixed(1)} h at ${leg.speed} kn</small></div>
            <div class="sn-wxp-strip" role="list">${steps.map(s => `<span role="listitem" class="sn-wx-${s.cls.key}${s.h === st.hour ? ' is-now' : ''}" title="+${s.h} h: ${Math.round(s.w.wind)} kn, ${waveText(s.w)}">+${s.h}</span>`).join('')}</div>
            <div class="sn-wxp-route-worst">Worst on route: <b>${Math.round(worst.w.wind)} kn, ${waveText(worst.w)}</b> at +${worst.h} h (${worst.cls.label.toLowerCase()})${leg.hoursLeft > st.grid.maxHour ? ' · forecast ends before arrival' : ''}</div>
          </div>`;
      }).join('') : '<p class="sn-wxp-empty">No vessel is under way to a rendezvous. Start one from an STS operation to see the forecast along its route.</p>');
    }

    // ── Data loading ──
    function loadGrid() {
      return fetch('/api/weather/grid')
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
        .then(j => {
          st.grid = parseGrid(j);
          frameCache.clear();
          $('.sn-wx-slider').max = st.grid.maxHour;
          renderDays();
          const src = $('.sn-wx-source');
          src.textContent = `${j.source === 'live' ? 'Open-Meteo' : 'Simulated'} · updated ${clockMYT(j.fetched)} MYT`;
          src.title = j.model;
          if (panel) {
            const el = panel.querySelector('[data-wx="source"]');
            if (el) el.innerHTML = j.source === 'live'
              ? `<span class="sn-wxp-live">Live forecast</span> ${escHTML(j.model)} · updated ${clockMYT(j.fetched)} MYT`
              : `<span class="sn-wxp-sim">Simulated</span> Open-Meteo could not be reached; showing a seasonal monsoon pattern`;
          }
          root.classList.remove('is-loading');
          setHour(Math.min(st.hour, st.grid.maxHour));
        })
        .catch(err => {
          $('.sn-wx-loading').textContent = `Forecast unavailable: ${err.message}`;
        });
    }

    function renderDays() {
      const g = st.grid, out = [];
      const el = $('.sn-wx-days');
      const firstMidnight = Array.from({ length: 25 }, (_, h) => h).find(h => clockMYT(g.times[0] + h * 3600000) === '00:00');
      // A week of labels: full dates when a day is wide enough, weekday names when narrower, every other day on phones
      const perDay = (el.clientWidth || 600) / (g.maxHour / 24);
      const label = t => perDay >= 84 ? dayMYT(t) : fmtTime(t, { weekday: 'short' });
      const every = perDay >= 36 ? 1 : 2;
      let n = 0;
      for (let h = 0; h <= g.maxHour; h++) {
        const t = g.times[0] + h * 3600000;
        // Today's label only when there is room before the next midnight
        if (!(h === 0 ? firstMidnight === 0 || firstMidnight > 12 : clockMYT(t) === '00:00')) continue;
        if (n++ % every === 0 && h / g.maxHour < 0.97) out.push(`<span style="left:${(h / g.maxHour * 100).toFixed(2)}%">${label(t)}</span>`);
      }
      el.innerHTML = out.join('');
    }
    let daysWidth = 0;
    window.addEventListener('resize', () => {
      const w = $('.sn-wx-days').clientWidth;
      if (st.grid && w !== daysWidth) { daysWidth = w; renderDays(); }
    });
    function loadFleet() {
      return Promise.all([
        mode === 'op' ? Promise.resolve([]) : fetch('/api/vessels').then(r => r.ok ? r.json() : []),
        fetch('/api/voyages/active').then(r => r.ok ? r.json() : [])
      ]).then(([vessels, voyages]) => {
        st.vessels = vessels;
        st.byId = new Map(vessels.map(v => [v.id, v]));
        st.voyages = voyages;
        voyageLayer.clearLayers();
        // On an operation page the page itself draws that operation's routes
        if (st.overlays.fleet && mode !== 'op') voyages.forEach(s => drawVoyage(voyageLayer, s, { vessels: false }));
        const hazards = voyages.flatMap(s => s.hazards);
        const key = hazards.map(h => h.id).sort().join(',');
        st.hazards = hazards;
        if (key !== st.hazardKey) {
          // Storms are applied when sampling, so the cached frames stay valid; only the drawing changes
          st.hazardKey = key;
          if (st.grid) { raster.redraw(); refreshPlaces(); refreshZones(); }
        }
        recordTracks();
        refreshVessels();
        drawTracks();
        drawOutlook();
        renderPanel();
      }).catch(() => {});
    }

    // ── Wiring ──
    root.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b || !root.contains(b)) return;
      if (b.dataset.follow) { setFollow(Number(b.dataset.follow)); return; }
      if (b.dataset.layer) {
        st.layer = st.layer === b.dataset.layer ? null : b.dataset.layer;
        flow.color = flowColor();
        renderMenu(); renderLegend(); raster.redraw(); refreshPlaces();
      } else if (b.dataset.view) {
        if (b.dataset.view === 'radar') setFull(true);
        else setView(b.dataset.view);
      } else if (b.dataset.act === 'full') {
        setFull(!root.classList.contains('is-full'));
      } else if (b.dataset.act === 'play') {
        togglePlay();
      } else if (b.dataset.act === 'prev') {
        setHour(st.hour - 1);
      } else if (b.dataset.act === 'next') {
        setHour(st.hour + 1);
      } else if (b.dataset.act === 'now') {
        setHour(0);
      } else if (b.dataset.act === 'zoom-in') {
        map.zoomIn();
      } else if (b.dataset.act === 'zoom-out') {
        map.zoomOut();
      } else if (b.dataset.act === 'fit') {
        map.fitBounds(CORRIDOR, { padding: [16, 16] });
      } else if (b.dataset.act === 'unfollow') {
        setFollow(st.follow);
      } else if (b.dataset.act === 'menu') {
        const open = root.classList.toggle('menu-open');
        b.setAttribute('aria-expanded', String(open));
      }
    });
    root.addEventListener('change', e => {
      const i = e.target.closest('[data-overlay]');
      if (!i) return;
      const k = i.dataset.overlay;
      st.overlays[k] = i.checked;
      if (k === 'flow') { if (i.checked) { map.addLayer(flow.layer); flow.start(); } else { flow.stop(); map.removeLayer(flow.layer); } }
      if (k === 'labels') { if (i.checked) map.addLayer(placeLayer); else map.removeLayer(placeLayer); refreshPlaces(); }
      if (k === 'seamarks') { if (i.checked) map.addLayer(seamarks); else map.removeLayer(seamarks); }
      if (k === 'zones') refreshZones();
      if (k === 'fleet' || k === 'tracks') loadFleet();
      if (k === 'observed') { syncObserved(); renderLegend(); }
    });
    $('.sn-wx-slider').addEventListener('input', e => setHour(Number(e.target.value)));
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && root.classList.contains('is-full')) setFull(false);
    });
    if (panel) {
      panel.addEventListener('click', e => {
        const b = e.target.closest('[data-vessel]');
        if (b) focusVessel(Number(b.dataset.vessel));
      });
    }

    map.on('click', e => {
      if (mode === 'pick') pick(e.latlng.lat, e.latlng.lng, null);
      openPointPopup(e.latlng);
    });
    map.on('zoomend', syncZoomClass);
    map.on('movestart', () => flow.clear());
    map.on('dragstart', () => { if (st.follow) setFollow(st.follow); });
    map.on('mousemove', e => {
      const { lat, lng } = e.latlng;
      let val = '';
      if (st.frame) {
        const w = sampleAt(lat, lng, st.frame);
        const key = st.radar ? 'precip' : st.layer;
        if (w && key) val = ` · ${LAYERS[key].label} ${valueText(w, key)}`;
      }
      $('.sn-wx-coords').textContent = `${dms(lat, 'N', 'S')}  ${dms(lng, 'E', 'W')}${val}`;
    });

    applyBase();
    coverage.addTo(map);
    raster.addTo(map);
    if (st.overlays.flow) { flow.layer.addTo(map); flow.start(); }
    buildPlaces();
    syncZoomClass();
    if (!center) map.fitBounds(CORRIDOR, { padding: [16, 16] });
    renderMenu();
    renderLegend();

    fetch('/api/locations').then(r => r.ok ? r.json() : []).then(l => { st.locations = l; refreshZones(); renderPanel(); }).catch(() => {});
    // A #radar link opens straight into the full-screen radar view
    if (location.hash === '#radar' && mode === 'fleet') setFull(true);
    loadGrid().then(loadFleet);
    loadObserved();
    setInterval(loadFleet, REFRESH_MS);
    setInterval(loadGrid, GRID_REFRESH_MS);
    setInterval(loadObserved, 10 * 60 * 1000);

    return {
      map, setFull, setHour,
      pickAt(lat, lng, zone) { pick(lat, lng, zone); map.panTo([lat, lng]); }
    };
  }

  function chromeHTML(mode) {
    const layerBtn = key => `<button type="button" class="sn-wx-item" data-layer="${key}" aria-pressed="false">${svgIcon(ICONS[key])}<span>${LAYERS[key].label}</span></button>`;
    const viewBtn = key => `<button type="button" class="sn-wx-item" data-view="${key}" aria-pressed="false">${svgIcon(ICONS[key])}<span>${VIEWS[key].label}</span></button>`;
    const overlay = (key, label) => `<label class="sn-wx-check"><input type="checkbox" data-overlay="${key}"><span>${label}</span></label>`;
    return `
      <div class="sn-wx-map" aria-label="Weather forecast map"></div>
      <div class="sn-wx-loading" role="status">Loading 7-day forecast…</div>

      <button type="button" class="sn-wx-menu-toggle" data-act="menu" aria-expanded="false">${svgIcon('<path d="M4 6h16M4 12h16M4 18h16"/>')}<span>Layers</span></button>
      <nav class="sn-wx-menu" aria-label="Map layers">
        <div class="sn-wx-menu-label">Map view</div>
        ${Object.keys(VIEWS).map(viewBtn).join('')}
        <button type="button" class="sn-wx-item" data-view="radar" aria-pressed="false">${svgIcon(ICONS.radar)}<span>Radar <small>full screen</small></span></button>
        <div class="sn-wx-menu-label">Forecast maps</div>
        <p class="sn-wx-radar-note" hidden>Radar view shows rain only. Exit full screen for wind, waves and other forecast maps.</p>
        ${['wind', 'gust', 'wave', 'precip', 'pressure', 'temp', 'humidity'].map(layerBtn).join('')}
        <div class="sn-wx-menu-label">Overlays</div>
        ${overlay('flow', 'Wind flow')}
        ${overlay('fleet', mode === 'op' ? 'Route forecast' : 'Vessels &amp; routes')}
        ${mode === 'op' ? '' : overlay('tracks', 'Vessel tracks &amp; course')}
        ${overlay('zones', 'STS zones')}${overlay('labels', 'Place labels')}${overlay('seamarks', 'Sea marks (OpenSeaMap)')}${overlay('observed', 'Observed radar (now)')}
      </nav>

      <div class="sn-wx-tools">
        <button type="button" class="sn-wx-full-btn" data-act="full" aria-pressed="false">${svgIcon('<path d="M4 9V4h5"/><path d="M20 9V4h-5"/><path d="M4 15v5h5"/><path d="M20 15v5h-5"/>', 18)}<span>Full screen</span></button>
        <div class="sn-wx-zoom">
          <button type="button" data-act="zoom-in" aria-label="Zoom in">${svgIcon('<path d="M12 5v14M5 12h14"/>', 18)}</button>
          <button type="button" data-act="zoom-out" aria-label="Zoom out">${svgIcon('<path d="M5 12h14"/>', 18)}</button>
          <button type="button" data-act="fit" aria-label="Show the whole corridor">${svgIcon('<path d="M3 7V3h4M21 7V3h-4M3 17v4h4M21 17v4h-4"/><circle cx="12" cy="12" r="3"/>', 18)}</button>
        </div>
      </div>

      <div class="sn-wx-follow" role="status" hidden>Following <b></b><button type="button" data-act="unfollow">Stop</button></div>

      <div class="sn-wx-time" role="group" aria-label="Forecast time">
        <div class="sn-wx-time-row">
          <button type="button" class="sn-wx-play" data-act="play" aria-label="Play forecast">${svgIcon('<path d="M7 4.5v15l12-7.5z"/>', 22)}</button>
          <button type="button" class="sn-wx-step" data-act="prev" aria-label="One hour earlier">${svgIcon('<path d="M15 6l-6 6 6 6"/>', 18)}</button>
          <div class="sn-wx-when" aria-live="polite"><b class="sn-wx-when-day">—</b><span class="sn-wx-when-clock">--:--</span><small>MYT · <span class="sn-wx-when-lead">Now</span></small></div>
          <button type="button" class="sn-wx-step" data-act="next" aria-label="One hour later">${svgIcon('<path d="M9 6l6 6-6 6"/>', 18)}</button>
          <button type="button" class="sn-wx-now" data-act="now">Now</button>
        </div>
        <input type="range" class="sn-wx-slider" min="0" max="168" step="1" value="0" aria-label="Forecast hour">        <div class="sn-wx-days" aria-hidden="true"></div>
      </div>

      <div class="sn-wx-legend" hidden></div>
      <div class="sn-wx-status"><span class="sn-wx-coords">Move over the map for coordinates</span><span class="sn-wx-source"></span></div>`;
  }

  return { mount };
})();

window.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.sn-wx[data-wx-mount]').forEach(el => {
    el.classList.add('is-loading');
    const d = el.dataset;
    const opts = {
      panel: d.panel ? document.getElementById(d.panel) : null,
      mode: d.wxMode || 'fleet',
      opId: d.wxOp ? Number(d.wxOp) : null,
      center: d.lat && d.lng ? [Number(d.lat), Number(d.lng)] : null,
      zoom: d.zoom ? Number(d.zoom) : null
    };
    el._wx = SNWeather.mount(el, opts);
    // The operation page draws its routes and vessels on this map
    if (opts.mode === 'op') window._opMap = el._wx.map;
  });
});
