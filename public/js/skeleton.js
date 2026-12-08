// SmartNautica — shimmer skeletons for the admin, captain and crew dashboards (styles in public/css/skeleton.css).
//  · Every [data-skel] card first shows grey bones exactly where its text, numbers, badges and charts sit,
//    with one light glint sweeping across them.
//  · Then the real content fades in: card by card from the top of the page down, and inside each card
//    from its top edge down.
//  · The data is already in the page; this only stages its arrival, in about 1.5 s for a full dashboard.
//  · Off when motion is reduced: the inline switch at the top of each dashboard then never sets html.sn-skel.
//  · snSkeleton.whenShown(el, fn) runs fn once el's card is showing, so charts.js plays its animations
//    where they can be seen instead of behind a bone.
(function () {
  'use strict';

  const root = document.documentElement;
  const HOLD = 600;        // ms the bones shimmer before the first card shows
  const STAGGER = 70;      // ms between cards, top to bottom
  const CASCADE = 0.28;    // s, top-to-bottom spread inside one card
  const FADE = 650;        // ms until a card's fade has finished and its bones can go
  const MAX_BONES = 90;    // per card; a long table does not need a bone for every cell
  const GLINT_TILE = 720;  // px, matches background-size in skeleton.css
  const GLINT_MS = 1500;   // matches the sn-skel-glint duration

  const waiting = new Map();   // card -> callbacks for whenShown
  const isOn = () => root.classList.contains('sn-skel');

  window.snSkeleton = {
    whenShown(el, fn) {
      const card = el && el.closest('[data-skel]');
      if (!card || !isOn() || card.classList.contains('is-shown')) return void fn();
      if (!waiting.has(card)) waiting.set(card, []);
      waiting.get(card).push(fn);
    },
  };
  if (!isOn()) return;

  const BOX = 'img, svg, canvas, video, input, select, textarea, button, .sn-badge, .sn-btn, .sn-chart-plot, .sn-avatar';
  const SKIP = 'script, style, template, .sn-sr, .sn-skel-bones';

  const hasOwnText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim());
  // Computed colours arrive as rgb(), rgba() or, for color-mix(), color(srgb r g b / a)
  const alpha = c => {
    if (!c || c === 'transparent') return 0;
    const m = /rgba\([^)]*,\s*([\d.]+)\s*\)$/.exec(c) || /\/\s*([\d.]+%?)\s*\)$/.exec(c);
    return !m ? 1 : m[1].endsWith('%') ? parseFloat(m[1]) / 100 : parseFloat(m[1]);
  };
  const isLightInk = c => {
    let m = /rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)/.exec(c), k = 255;
    if (!m) { m = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(c); k = 1; }
    return !!m && (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / k > 0.6;
  };
  // A small filled or outlined element (badge, round button, step dot, bar segment) reads as one block
  const isChip = (cs, r, cardW) => r.height <= 60 && r.width < cardW * 0.9 &&
    (alpha(cs.backgroundColor) > 0.05 || cs.backgroundImage !== 'none' ||
     (parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none' && parseFloat(cs.borderBottomWidth) > 0));
  const radiusOf = (cs, r) => {
    const v = cs.borderTopLeftRadius;
    if (/%/.test(v)) return v;
    const px = parseFloat(v) || 0;
    return Math.round(px ? Math.min(px, r.height / 2) : Math.min(8, r.height / 4)) + 'px';
  };

  // Where the bones go: one per line of text, one per block-like element, in the card's padding box
  function measure(card) {
    const cr = card.getBoundingClientRect();
    const ox = cr.left + card.clientLeft, oy = cr.top + card.clientTop;
    const W = card.clientWidth, H = card.clientHeight;
    const bones = [];

    const add = (left, top, width, height, radius, ring) => {
      let x = left - ox, y = top - oy;
      const x2 = Math.min(W, x + width), y2 = Math.min(H, y + height);
      x = Math.max(0, x); y = Math.max(0, y);
      if (x2 - x >= 4 && y2 - y >= 3 && bones.length < MAX_BONES) bones.push({ x, y, w: x2 - x, h: y2 - y, radius, ring });
    };

    // Text: the line boxes of the element's content, merged per line, drawn a little shorter than the line
    const lines = el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const rows = [];
      for (const r of range.getClientRects()) {
        if (r.width < 2 || r.height < 2) continue;
        const mid = (r.top + r.bottom) / 2;
        const row = rows.find(o => Math.abs((o.top + o.bottom) / 2 - mid) < Math.max(o.bottom - o.top, r.height) / 2);
        if (row) { row.left = Math.min(row.left, r.left); row.right = Math.max(row.right, r.right); row.top = Math.min(row.top, r.top); row.bottom = Math.max(row.bottom, r.bottom); }
        else rows.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      }
      range.detach && range.detach();
      rows.forEach(o => {
        const h = o.bottom - o.top, bh = Math.max(6, Math.round(h * 0.62));
        add(o.left, o.top + (h - bh) / 2, o.right - o.left, bh, Math.min(8, Math.round(bh / 2)) + 'px');
      });
    };

    const visit = el => {
      for (const c of el.children) {
        if (bones.length >= MAX_BONES) return;
        if (c.matches(SKIP)) continue;
        const cs = getComputedStyle(c);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = c.getBoundingClientRect();
        if (cs.display !== 'contents' && (r.width < 2 || r.height < 2)) continue;
        if (c.matches(BOX) || isChip(cs, r, W)) add(r.left, r.top, r.width, r.height, radiusOf(cs, r), c.hasAttribute('data-skel-ring'));
        else if (hasOwnText(c)) lines(c);
        else visit(c);
      }
    };
    visit(card);
    return { bones, H, dark: isLightInk(getComputedStyle(card).color) };
  }

  function dress(card) {
    const { bones, H, dark } = measure(card);
    const layer = document.createElement('div');
    layer.className = 'sn-skel-bones' + (dark ? ' is-dark' : '');
    layer.setAttribute('aria-hidden', 'true');
    bones.forEach(b => {
      const i = document.createElement('i');
      i.className = 'sn-skel-bone' + (b.ring ? ' is-ring' : '');
      // A negative delay by x keeps every bone on the same glint, so one band crosses the whole card
      const phase = ((GLINT_TILE - (b.x % GLINT_TILE)) % GLINT_TILE) / GLINT_TILE;
      i.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;border-radius:${b.radius};` +
        `animation-delay:${-(phase * GLINT_MS).toFixed(0)}ms;transition-delay:${(b.y / (H || 1) * CASCADE).toFixed(3)}s`;
      layer.appendChild(i);
    });
    card.appendChild(layer);
    // Each direct child fades in a beat after the one above it
    const top = card.getBoundingClientRect().top;
    [...card.children].forEach(c => {
      if (c === layer) return;
      const d = (c.getBoundingClientRect().top - top) / (H || 1) * CASCADE;
      c.style.setProperty('--skel-d', Math.max(0, d).toFixed(3) + 's');
    });
    return layer;
  }

  function show(card, layer) {
    card.classList.add('is-shown');
    if (layer) layer.classList.add('is-out');
    const fns = waiting.get(card) || [];
    waiting.delete(card);
    setTimeout(() => fns.forEach(fn => { try { fn(); } catch (e) { console.error(e); } }), 160);
    setTimeout(() => {
      if (layer) layer.remove();
      [...card.children].forEach(c => c.style && c.style.removeProperty('--skel-d'));
      card.removeAttribute('data-skel');
      card.classList.remove('is-shown');
    }, FADE + CASCADE * 1000);
  }

  // Anything left over (an error, the page's 6 s safety switch) shows at once
  function finish() {
    document.querySelectorAll('[data-skel]').forEach(card => { if (!card.classList.contains('is-shown')) show(card, card.querySelector(':scope > .sn-skel-bones')); });
    setTimeout(() => root.classList.remove('sn-skel'), FADE + CASCADE * 1000 + 50);
  }

  function run() {
    if (!isOn()) return finish();
    // Without skeleton.css the bones would have no shape: show the cards as they are
    if (!getComputedStyle(root).getPropertyValue('--sn-skel-ready').trim()) {
      document.querySelectorAll('[data-skel]').forEach(card => show(card, null));
      root.classList.remove('sn-skel');
      return;
    }
    try {
      const cards = [...document.querySelectorAll('[data-skel]')]
        .map(card => ({ card, r: card.getBoundingClientRect() }))
        .sort((a, b) => (Math.round(a.r.top / 8) - Math.round(b.r.top / 8)) || (a.r.left - b.r.left))
        .map(({ card }) => ({ card, layer: dress(card) }));
      cards.forEach(({ card, layer }, k) => setTimeout(() => show(card, layer), HOLD + k * STAGGER));
      setTimeout(finish, HOLD + cards.length * STAGGER + 20);
    } catch (e) {
      console.error(e);
      finish();
    }
  }

  // Measure once fonts are in (they change every text width) and charts have drawn (two frames)
  const fontsReady = document.fonts && document.fonts.ready
    ? Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 350))]) : Promise.resolve();
  const domReady = document.readyState === 'loading'
    ? new Promise(r => document.addEventListener('DOMContentLoaded', r, { once: true })) : Promise.resolve();
  Promise.all([fontsReady, domReady]).then(() => requestAnimationFrame(() => requestAnimationFrame(run)));
})();
