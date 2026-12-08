// SmartNautica — responsive bar chart (SVG) for every element with [data-sn-chart]
//  · Responsive: redrawn at the card's real width whenever it changes; height follows width;
//    axis labels thin out on narrow screens so nothing overlaps.
//  · Animated: bars grow in, staggered, the first time the chart scrolls into view; the total counts up.
//  · Interactive: pointer, touch or arrow keys pick a bar; the others dim and the header reads its value
//    and how it compares with the average. Screen readers get a data table.
//  · Live: with data-src and data-refresh (seconds) it re-reads the series while the tab is visible.
//    Bars are matched by key, so existing bars glide to their new height and new bars grow in.
// Data attributes: keys, values, labels, tips, unit, decimals, summary ({n} = bar count), name, empty, src, refresh.
(function () {
  'use strict';

  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const measure = document.createElement('canvas').getContext('2d');
  let uid = 0;

  const textW = (t, weight = 500) => {
    measure.font = `${weight} 12px "Open Sans", system-ui, sans-serif`;
    return measure.measureText(String(t)).width;
  };
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const parse = (s, fallback) => { try { return JSON.parse(s); } catch (e) { return fallback; } };
  const easeOut = t => 1 - Math.pow(1 - t, 3);
  const easeInOut = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  // On the dashboards a card may still be behind its shimmer skeleton (skeleton.js): animate once it shows
  const whenShown = (el, fn) => (window.snSkeleton ? window.snSkeleton.whenShown(el, fn) : fn());
  const clock = d => d.toLocaleTimeString('en-MY', { hour: 'numeric', minute: '2-digit' });

  // A round step for the y-axis: 1, 2, 2.5 or 5 × 10^n
  function niceStep(maxV, ticks) {
    if (!(maxV > 0)) return 1;
    const s0 = maxV / ticks;
    const mag = Math.pow(10, Math.floor(Math.log10(s0)));
    return [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= s0);
  }
  const short = (v, d = 2) => Math.abs(v) >= 1e6 ? +(v / 1e6).toFixed(2) + 'M'
    : Math.abs(v) >= 1000 ? +(v / 1000).toFixed(1) + 'k'
    : (+v.toFixed(d)).toLocaleString('en-US');
  const full = (v, d) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

  // The header shows large kilogram figures in tonnes: 2,671,302.9 kg reads better as 2,671.3 t
  function readout(v, unit, d) {
    if (/^kg\b/.test(unit) && Math.abs(v) >= 10000) return { num: full(v / 1000, d), unit: unit.replace(/^kg/, 't') };
    return { num: full(v, d), unit };
  }

  // Bar with rounded top corners only
  function barPath(x, y, w, h, r) {
    r = Math.min(r, w / 2, h);
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  }

  class BarChart {
    constructor(root) {
      this.root = root;
      const d = root.dataset;
      this.unit = d.unit || '';
      this.decimals = Number(d.decimals || 1);
      this.summaryTpl = d.summary || 'Total';
      this.name = d.name || 'Bar chart';
      this.emptyText = d.empty || '';
      this.src = d.src || '';
      this.refreshMs = Math.max(15, Number(d.refresh || 0)) * 1000;
      this.active = -1;
      this.width = 0;
      this.top = 0;
      this.gid = `snChartGrad${++uid}`;
      this.build();
      this.setSeries(this.readSeries(d), false);
      this.bind();
      if (this.src && d.refresh) this.startPolling();
    }

    readSeries(d) {
      const values = parse(d.values, []).map(Number).map(v => (isFinite(v) ? v : 0));
      const labels = parse(d.labels, values.map((_, i) => `#${i + 1}`));
      return { values, labels, tips: parse(d.tips, labels), keys: parse(d.keys, values.map((_, i) => String(i))) };
    }

    build() {
      const r = this.root;
      r.classList.add('sn-chart');
      r.setAttribute('role', 'group');
      r.setAttribute('tabindex', '0');
      r.setAttribute('aria-label', `${this.name}. Use the left and right arrow keys to read each bar.`);
      r.innerHTML = `
        <div class="sn-chart-head">
          <div class="sn-chart-readout" aria-live="polite">
            <div class="sn-chart-big"><span data-num></span><small data-unit></small><span class="sn-chart-delta" data-delta hidden></span></div>
            <div class="sn-chart-cap" data-cap></div>
          </div>
          <div class="sn-chart-side">
            <dl class="sn-chart-meta" data-meta></dl>
            ${this.src ? '<span class="sn-chart-live" data-live hidden><i aria-hidden="true"></i><span data-live-text>Live</span></span>' : ''}
          </div>
        </div>
        <div class="sn-chart-plot"><svg class="sn-chart-svg" aria-hidden="true" focusable="false"></svg></div>
        <div class="sn-chart-empty" data-empty-note hidden>
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 20A7 7 0 0 1 4 13c0-5 4-9 16-9 0 12-4 16-9 16z"/><path d="M4 20c4-4 7-7 11-10"/></svg>
          <span>${esc(this.emptyText)}</span>
          <small>${this.src ? 'This chart checks for new records every minute.' : ''}</small>
        </div>
        <div class="sn-sr" data-table></div>
        <div class="sn-sr" aria-live="polite" data-announce></div>`;
      this.svg = r.querySelector('svg.sn-chart-svg');
      this.plot = r.querySelector('.sn-chart-plot');
      this.head = r.querySelector('.sn-chart-head');
      this.num = r.querySelector('[data-num]');
      this.unitEl = r.querySelector('[data-unit]');
      this.cap = r.querySelector('[data-cap]');
      this.delta = r.querySelector('[data-delta]');
      this.meta = r.querySelector('[data-meta]');
      this.emptyEl = r.querySelector('[data-empty-note]');
      this.tableEl = r.querySelector('[data-table]');
      this.announceEl = r.querySelector('[data-announce]');
      this.liveEl = r.querySelector('[data-live]');
      this.liveText = r.querySelector('[data-live-text]');
    }

    // Load a series; with animate, existing bars glide to their new heights and new bars grow from zero
    setSeries(s, animate) {
      const before = new Map((this.keys || []).map((k, i) => [k, this.values[i]]));
      const oldTotal = this.total || 0, oldTop = this.top, wasEmpty = this.isEmpty;
      Object.assign(this, { values: s.values, labels: s.labels, tips: s.tips, keys: s.keys });
      this.n = this.values.length;
      this.total = this.values.reduce((a, v) => a + v, 0);
      this.avg = this.n ? this.total / this.n : 0;
      this.peak = this.values.indexOf(Math.max(...this.values));
      this.isEmpty = !this.n || (this.total === 0 && !!this.emptyText);
      this.summary = this.summaryTpl.replace('{n}', this.n);
      if (this.active >= this.n) this.active = -1;

      // Header facts and the screen-reader table
      const avg = readout(this.avg, this.unit, this.decimals);
      this.meta.innerHTML = `<div><dt>Average</dt><dd>${avg.num} ${esc(avg.unit)}</dd></div>` +
        (this.n && this.values[this.peak] > 0 ? `<div><dt>Peak</dt><dd>${esc(this.labels[this.peak])}</dd></div>` : '');
      this.tableEl.innerHTML = `<table><caption>${esc(this.name)}</caption><tbody>${this.values.map((v, i) =>
        `<tr><th scope="row">${esc(this.tips[i])}</th><td>${full(v, this.decimals)} ${esc(this.unit)}</td></tr>`).join('')}</tbody></table>`;

      // Empty: a quiet note instead of an axis with nothing on it
      this.emptyEl.hidden = !this.isEmpty;
      this.plot.hidden = this.isEmpty;
      this.head.classList.toggle('is-empty', this.isEmpty);
      if (this.isEmpty) return;

      if (!animate || reduceMotion || !this.width) {
        if (this.active < 0) {
          this.show(this.played || reduceMotion ? this.total : 0, this.total);
          this.cap.textContent = this.summary;
        }
        if (this.width) this.render();
        return;
      }
      if (wasEmpty) {                         // first data after an empty chart: the full grow-in
        this.root.classList.remove('is-in');
        this.played = false;
        this.width = Math.round(this.plot.clientWidth);   // measure now, so the resize observer does not draw it first
        this.cap.textContent = this.summary;
        this.show(0, this.total);
        this.render();
        requestAnimationFrame(() => requestAnimationFrame(() => this.play()));
        return;
      }

      // Tween every bar from its old value (0 for a new key) to the new one, and the scale with it
      const from = this.keys.map(k => (before.has(k) ? before.get(k) : 0));
      const changed = this.keys.map((k, i) => !before.has(k) || before.get(k) !== this.values[i]);
      const toTop = this.scaleFor(this.values).top;
      const start = performance.now(), dur = 900;
      cancelAnimationFrame(this.tweenRaf);
      this.root.classList.add('is-static');
      this.tweening = true;
      const finish = () => {
        if (!this.tweening) return;
        this.tweening = false;
        cancelAnimationFrame(this.tweenRaf);
        this.render();
        this.root.classList.remove('is-static');
        if (this.active < 0) { this.show(this.total); this.cap.textContent = this.summary; }
        this.flash(changed);
      };
      const frame = now => {
        if (!this.tweening) return;
        const t = Math.min(1, (now - start) / dur), k = easeOut(t);
        if (t >= 1) { finish(); return; }
        const vals = this.values.map((v, i) => from[i] + (v - from[i]) * k);
        this.render(vals, oldTop + (toTop - oldTop) * k);
        if (this.active < 0) { this.show(oldTotal + (this.total - oldTotal) * k, this.total); this.cap.textContent = this.summary; }
        this.tweenRaf = requestAnimationFrame(frame);
      };
      this.tweenRaf = requestAnimationFrame(frame);
      // Frames can be skipped (busy or background tab): always land on the final state
      clearTimeout(this.tweenEnd);
      this.tweenEnd = setTimeout(finish, dur + 120);
    }

    // A short pulse on the bars whose value changed
    flash(changed) {
      this.svg.querySelectorAll('.sn-chart-col').forEach(c => { if (changed[Number(c.dataset.i)]) c.classList.add('is-new'); });
      clearTimeout(this.flashT);
      this.flashT = setTimeout(() => this.svg.querySelectorAll('.is-new').forEach(c => c.classList.remove('is-new')), 1800);
    }

    // Write a value into the header; `scaleBy` picks kg or t so a count keeps one unit throughout
    show(v, scaleBy = v) {
      const u = readout(scaleBy, this.unit, this.decimals).unit;
      this.num.textContent = u === this.unit ? full(v, this.decimals) : full(v / 1000, this.decimals);
      this.unitEl.textContent = u;
    }

    bind() {
      // Redraw at the real width; skip the grow animation for these redraws
      const ro = new ResizeObserver(() => {
        const w = Math.round(this.plot.clientWidth);
        if (w && w !== this.width) { this.width = w; this.render(); }
      });
      ro.observe(this.plot);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (this.width) this.render(); });

      // Grow in the first time at least a quarter of the chart is on screen
      if (reduceMotion || !('IntersectionObserver' in window)) { this.root.classList.add('is-in'); this.played = true; this.show(this.total); }
      else {
        const io = new IntersectionObserver(entries => {
          if (entries.some(e => e.isIntersecting)) { io.disconnect(); whenShown(this.root, () => this.play()); }
        }, { threshold: 0.25 });
        io.observe(this.root);
      }

      // Pointer and touch: the whole column is the target, not just the bar
      this.svg.addEventListener('pointermove', e => this.setActive(this.indexAt(e)));
      this.svg.addEventListener('pointerdown', e => this.setActive(this.indexAt(e)));
      this.svg.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') this.setActive(-1); });
      document.addEventListener('pointerdown', e => { if (!this.root.contains(e.target)) this.setActive(-1); });

      // Keyboard
      this.root.addEventListener('keydown', e => {
        if (this.isEmpty) return;
        const last = this.n - 1;
        const map = { ArrowRight: Math.min(last, this.active + 1), ArrowLeft: this.active < 0 ? last : Math.max(0, this.active - 1), Home: 0, End: last };
        if (e.key in map) { e.preventDefault(); this.setActive(map[e.key]); }
        else if (e.key === 'Escape') this.setActive(-1);
      });
      this.root.addEventListener('blur', () => this.setActive(-1));
    }

    indexAt(e) {
      const g = this.geo;
      if (!g || this.isEmpty) return -1;
      const box = this.svg.getBoundingClientRect();
      const x = (e.clientX - box.left) * (g.W / (box.width || g.W));
      if (x < g.padL || x > g.W - g.padR) return -1;
      return Math.max(0, Math.min(this.n - 1, Math.floor((x - g.padL) / g.slot)));
    }

    play() {
      this.root.classList.add('is-in');
      this.played = true;
      if (this.isEmpty) return;
      // Count the total up while the bars grow
      const start = performance.now(), dur = 900 + this.n * 30, total = this.total;
      const tick = now => {
        if (this.active >= 0 || this.total !== total) return;   // the user or fresh data took over
        const t = Math.min(1, (now - start) / dur);
        this.show(total * easeOut(t), total);
        if (t < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      setTimeout(() => { if (this.active < 0) this.show(this.total); }, dur + 80);
    }

    setActive(i) {
      if (this.isEmpty) i = -1;
      if (i === this.active) return;
      this.active = i;
      this.root.classList.toggle('has-active', i >= 0);
      this.svg.querySelectorAll('.sn-chart-col').forEach(c => c.classList.toggle('is-active', Number(c.dataset.i) === i));
      if (i >= 0) {
        const v = this.values[i];
        this.show(v);
        this.cap.textContent = this.tips[i];
        if (this.avg > 0) {
          const pct = Math.round((v - this.avg) / this.avg * 100);
          this.delta.textContent = pct === 0 ? 'at average' : `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}% vs avg`;
          this.delta.hidden = false;
        }
      } else {
        this.show(this.total);
        this.cap.textContent = this.summary;
        this.delta.hidden = true;
      }
      // Restart the small swap animation on the readout
      const big = this.num.parentNode;
      big.classList.remove('is-swap'); void big.offsetWidth; big.classList.add('is-swap');
    }

    scaleFor(vals) {
      const ticks = this.width < 520 ? 3 : 4;
      const step = niceStep(Math.max(0, ...vals), ticks);
      return { ticks, step, top: step * ticks };
    }

    // vals and top are given while a refresh tweens; otherwise the current series and its round scale
    render(vals = this.values, topOverride) {
      const W = this.width;
      if (!W || !this.n || this.isEmpty) return;
      const H = Math.round(Math.min(280, Math.max(190, W * 0.3)));
      const sc = this.scaleFor(this.values);
      const top = topOverride || sc.top;
      if (!topOverride) this.top = top;
      const yTicks = Array.from({ length: sc.ticks + 1 }, (_, i) => top / sc.ticks * i);
      const padL = Math.ceil(Math.max(...yTicks.map(v => textW(short(v))))) + 12;
      const padR = 4, padT = 26, padB = 30;
      const plotW = W - padL - padR, plotH = H - padT - padB;
      const slot = plotW / this.n;
      const barW = Math.max(4, Math.min(44, slot * (this.n > 12 ? 0.62 : 0.5)));
      const base = padT + plotH;
      const yAt = v => base - (v / top) * plotH;
      const showValues = slot >= 46;
      const labelW = Math.max(...this.labels.map(l => textW(l))) + 14;
      const every = Math.max(1, Math.ceil(labelW / slot));
      this.geo = { W, padL, padR, slot };

      let s = `<defs><linearGradient id="${this.gid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" style="stop-color:var(--chart-bar)"/><stop offset="1" style="stop-color:var(--chart-bar);stop-opacity:0.55"/></linearGradient></defs>`;

      // Grid, faint, with values on the left
      yTicks.forEach((v, i) => {
        const y = Math.round(yAt(v)) + 0.5;
        s += `<line class="sn-chart-grid${i === 0 ? ' is-base' : ''}" x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}"/>`;
        s += `<text class="sn-chart-axis" x="${padL - 10}" y="${y}" text-anchor="end" dominant-baseline="middle">${short(v)}</text>`;
      });

      // Columns: hover band, bar, value, day label (--ci, not --i: experience.css animates every inline --i)
      vals.forEach((v, i) => {
        const cx = padL + slot * (i + 0.5);
        const x = +(cx - barW / 2).toFixed(2);
        const yv = Math.min(yAt(v), base - 2);
        const h = base - yv;
        const thin = (this.n - 1 - i) % every !== 0;   // keep the latest label, thin out the rest
        s += `<g class="sn-chart-col${i === this.active ? ' is-active' : ''}" data-i="${i}" style="--ci:${i}">`;
        s += `<rect class="sn-chart-band" x="${(padL + slot * i + 2).toFixed(2)}" y="${padT - 10}" width="${Math.max(0, slot - 4).toFixed(2)}" height="${plotH + 10}" rx="8"/>`;
        s += v > 0.0001
          ? `<path class="sn-chart-bar" d="${barPath(x, +yv.toFixed(2), +barW.toFixed(2), +h.toFixed(2), 6)}" fill="url(#${this.gid})"/>`
          : `<rect class="sn-chart-zero" x="${x}" y="${base - 2}" width="${barW.toFixed(2)}" height="2" rx="1"/>`;
        // Zero days stay quiet: their value shows only when picked
        s += `<text class="sn-chart-val${showValues && this.values[i] > 0 ? ' is-persist' : ''}" x="${cx.toFixed(2)}" y="${(yv - 8).toFixed(2)}" text-anchor="middle">${short(v, this.decimals)}</text>`;
        s += `<text class="sn-chart-x${thin ? ' is-thin' : ''}" x="${cx.toFixed(2)}" y="${H - 9}" text-anchor="middle">${esc(this.labels[i])}</text>`;
        s += `</g>`;
      });

      // Average, dashed, labelled at the right end
      if (this.n >= 3 && this.avg > 0) {
        const ya = Math.round(yAt(this.avg)) + 0.5;
        s += `<line class="sn-chart-avg" x1="${padL}" x2="${W - padR}" y1="${ya}" y2="${ya}"/>`;
        s += `<text class="sn-chart-avg-label" x="${W - padR}" y="${ya - 6}" text-anchor="end">avg ${short(this.avg, this.decimals)}</text>`;
      }

      // Redraws after the first paint must not replay the grow-in (a tween manages is-static itself)
      const resizeOnly = this.played && !topOverride && !this.root.classList.contains('is-static');
      if (resizeOnly) this.root.classList.add('is-static');
      this.svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
      this.svg.setAttribute('width', W);
      this.svg.setAttribute('height', H);
      this.svg.innerHTML = s;
      if (resizeOnly) {
        void this.svg.getBoundingClientRect();   // apply the new marks with transitions off
        clearTimeout(this.staticTimer);
        this.staticTimer = setTimeout(() => this.root.classList.remove('is-static'), 60);
      }
    }

    // ---------- Live refresh ----------
    startPolling() {
      this.lastCheck = Date.now();
      this.liveEl.hidden = false;
      const mins = Math.round(this.refreshMs / 60000);
      this.setLive(`Live · checks every ${mins <= 1 ? 'minute' : `${mins} min`}`);
      const schedule = () => { clearTimeout(this.pollT); this.pollT = setTimeout(tick, this.refreshMs); };
      const tick = () => {
        if (document.visibilityState !== 'visible') { schedule(); return; }   // no requests from hidden tabs
        this.refresh().finally(schedule);
      };
      schedule();
      // Back on the tab after a while: check straight away
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && Date.now() - this.lastCheck >= this.refreshMs && !this.stopped) {
          this.refresh().finally(schedule);
        }
      });
    }

    async refresh() {
      if (this.stopped || this.busy) return;
      this.busy = true;
      this.lastCheck = Date.now();
      try {
        const res = await fetch(this.src, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
        const isJson = (res.headers.get('content-type') || '').includes('application/json');
        if (res.redirected || res.status === 401 || res.status === 403 || !isJson) {
          // Signed out or not allowed any more: stop asking
          this.stopped = true; clearTimeout(this.pollT);
          this.setLive('Live updates paused', 'is-off');
          return;
        }
        if (!res.ok) throw new Error(res.status);
        const s = await res.json();
        const next = { keys: s.keys || [], values: (s.values || []).map(Number), labels: s.labels || [], tips: s.tips || s.labels || [] };
        const same = JSON.stringify([next.keys, next.values, next.labels, next.tips]) ===
                     JSON.stringify([this.keys, this.values, this.labels, this.tips]);
        const at = clock(new Date(s.checkedAt || Date.now()));
        if (same) { this.setLive(`Live · checked ${at}`); return; }
        const added = next.keys.filter(k => !this.keys.includes(k)).length;
        this.setSeries(next, true);
        this.setLive(`Updated ${at}`, 'is-new');
        this.announceEl.textContent = added > 0 && next.keys.length > 0 && !/^\d{4}-/.test(next.keys[0])
          ? `Chart updated: ${added} new record${added > 1 ? 's' : ''}.`
          : 'Chart updated with new emission data.';
      } catch (e) {
        this.setLive('Offline · retrying', 'is-off');
      } finally {
        this.busy = false;
      }
    }

    setLive(text, tone) {
      if (!this.liveEl) return;
      this.liveText.textContent = text;
      this.liveEl.classList.remove('is-new', 'is-off');
      if (tone) { void this.liveEl.offsetWidth; this.liveEl.classList.add(tone); }
    }
  }

  // Donut for [data-sn-donut] (admin dashboard, Fleet composition). The page renders the finished donut and
  // legend, so it reads correctly without script; this sweeps the slices in clockwise, one after another,
  // while each legend row counts up with its own slice and the total counts up in the hole.
  // Pointing at a slice or a legend row picks that type: its slice steps out and the hole shows its count.
  class Donut {
    constructor(root) {
      this.root = root;
      this.total = Number(root.dataset.total || 0);
      this.totalEl = root.querySelector('.sn-donut-total');
      this.capEl = root.querySelector('.sn-donut-cap');
      this.cap = this.capEl ? this.capEl.textContent : '';
      this.active = -1;
      this.playing = false;
      this.items = [...root.querySelectorAll('.sn-donut-item')].map(li => {
        const i = li.dataset.i;
        return {
          li, n: Number(li.dataset.n), pct: Number(li.dataset.pct),
          start: Number(li.dataset.start), len: Number(li.dataset.len),
          name: li.querySelector('.sn-donut-name').firstChild.textContent.trim(),
          nEl: li.querySelector('.sn-donut-n'), pctEl: li.querySelector('.sn-donut-pct'),
          parts: root.querySelectorAll(`.sn-donut-slice[data-i="${i}"]`),
          arcs: root.querySelectorAll(`.sn-donut-slice[data-i="${i}"] circle`),
        };
      });
      this.bind();
      if (reduceMotion || document.body.dataset.motion === 'reduced' || !('IntersectionObserver' in window)) return;
      this.draw(0);
      const io = new IntersectionObserver(entries => {
        if (entries.some(e => e.isIntersecting)) { io.disconnect(); whenShown(root, () => this.play()); }
      }, { threshold: 0.3 });
      io.observe(root);
    }

    // p: 0 → 1 around the ring. Each slice fills its own stretch; its legend row counts with it.
    draw(p) {
      const at = p * 100;
      this.items.forEach(it => {
        const shown = Math.max(0, Math.min(it.len, at - it.start));
        it.arcs.forEach(c => c.setAttribute('stroke-dasharray', `${shown.toFixed(3)} 100`));
        const f = it.len ? shown / it.len : 1;
        it.nEl.textContent = Math.round(f * it.n);
        it.pctEl.textContent = Math.round(f * it.pct) + '%';
      });
      if (this.active < 0 && this.totalEl) this.totalEl.textContent = Math.round(p * this.total);
    }

    play() {
      this.playing = true;
      const start = performance.now(), dur = 1100 + this.items.length * 120;
      const tick = now => {
        const t = Math.min(1, (now - start) / dur);
        this.draw(easeInOut(t));
        if (t < 1) requestAnimationFrame(tick);
        else { this.playing = false; this.draw(1); this.setActive(this.active); }
      };
      requestAnimationFrame(tick);
    }

    setActive(i) {
      this.active = i;
      this.root.classList.toggle('has-active', i >= 0);
      this.items.forEach((it, k) => {
        it.li.classList.toggle('is-active', k === i);
        it.parts.forEach(g => g.classList.toggle('is-active', k === i));
      });
      if (!this.totalEl) return;
      const it = this.items[i];
      if (it) { this.totalEl.textContent = it.n; this.capEl.textContent = it.name; }
      else { if (!this.playing) this.totalEl.textContent = this.total; this.capEl.textContent = this.cap; }
    }

    bind() {
      this.items.forEach((it, k) => {
        it.li.addEventListener('pointerenter', () => this.setActive(k));
        it.li.addEventListener('pointerleave', () => this.setActive(-1));
        // The top face is the target; the side wall below it just follows
        it.parts.forEach(g => {
          if (!g.closest('.sn-donut-top')) return;
          g.style.pointerEvents = 'visibleStroke';
          g.addEventListener('pointerenter', () => this.setActive(k));
          g.addEventListener('pointerleave', () => this.setActive(-1));
        });
      });
    }
  }

  function init() {
    document.querySelectorAll('[data-sn-donut]').forEach(el => { if (!el._snDonut) el._snDonut = new Donut(el); });
    if (!('ResizeObserver' in window)) return;
    document.querySelectorAll('[data-sn-chart]').forEach(el => { if (!el._snChart) el._snChart = new BarChart(el); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
