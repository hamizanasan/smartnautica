/* SmartNautica — app.js */
'use strict';

// ── Vessel marker icons — MarineTraffic-style directional triangles ──────────
const VESSEL_ICON = (status, heading, color) => {
  const colors = {
    idle:          '#64748b',
    active:        '#22c55e',
    sts_operation: '#0ea5e9',
    underway:      '#2dd4bf',
    maintenance:   '#f59e0b',
    anchored:      '#94a3b8'
  };
  const c = color || colors[status] || '#64748b';
  const rot = (heading != null && heading !== '') ? parseFloat(heading) : 0;
  return L.divIcon({
    className: '',
    html: `<div style="transform:rotate(${rot}deg);line-height:0;display:flex;align-items:center;justify-content:center">
      <svg width="14" height="18" viewBox="0 0 14 18" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M7 0L14 18H7H0L7 0Z" fill="${c}" stroke="rgba(255,255,255,0.75)" stroke-width="1.5" stroke-linejoin="round"/>
      </svg>
    </div>`,
    iconSize: [14, 18], iconAnchor: [7, 9], popupAnchor: [0, -12]
  });
};

// ── Voyage routes and storm zones ────────────────────────────────────────────
// Solid, dark-toned colours that hold contrast on the light ocean basemap
const VOYAGE_COLORS = { A: '#1d4ed8', B: '#c2410c', previous: '#334155', goal: '#15803d' };
const HAZARD_STYLE = {
  typhoon: { core: '#b91c1c', coreStroke: '#7f1d1d', band: '#dc2626', bandStroke: '#991b1b' },
  storm:   { core: '#a16207', coreStroke: '#713f12', band: '#ca8a04', bandStroke: '#854d0e' }
};
const escHTML = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const labelIcon = (cls, text) => L.divIcon({ className: '', iconSize: [0, 0], html: `<div class="sn-map-label ${cls}">${escHTML(text)}</div>` });

// Exclusion radius of a zone: the hard limit routes stay outside (older zones fall back to the gale radius)
const exclusionNm = h => +(h.exclusion_radius_nm != null ? h.exclusion_radius_nm : h.gale_radius_nm);
const SEA_ROOM_FACTOR = 1.25; // matches stormAvoidance.CAUTION_FACTOR: routes keep this margin where they can

// A typhoon entered from an advisory: its exclusion area is a union of circles along the forecast track
// (typhoonMargin.envelope on the server). Drawn in a pane whose opacity is set once, with opaque shapes inside,
// so overlaps do not darken: outlines below, fills above them, which hides the outlines' inner arcs and leaves
// only the outer edge of the whole area.
function typhoonPanes(map) {
  if (!map.getPane('snTyArea')) {
    const area = map.createPane('snTyArea');
    area.style.zIndex = 390; area.style.opacity = 0.32; area.style.pointerEvents = 'none';
    map.createPane('snTyEdge', area);
    map.createPane('snTyFill', area);
  }
}
const fmtH = t => (t ? `+${t} h` : 'now');
function drawAdvisoryTyphoon(layer, h, st) {
  const map = layer._map, m = h.margin;
  if (map) {
    typhoonPanes(map);
    h.envelope.forEach(([la, ln, r]) => L.circle([la, ln], { pane: 'snTyEdge', radius: r * 1852, color: st.coreStroke, weight: 5, fillColor: st.core, fillOpacity: 1, interactive: false }).addTo(layer));
    h.envelope.forEach(([la, ln, r]) => L.circle([la, ln], { pane: 'snTyFill', radius: r * 1852, stroke: false, fillColor: st.core, fillOpacity: 1, interactive: false }).addTo(layer));
  }
  // Forecast track, with the governing radius at each 6-hour point in the tooltips
  const pts = m.track.map(p => [p.lat, p.lng]);
  if (m.moving) L.polyline(pts, { color: st.coreStroke, weight: 2, dashArray: '6 5', interactive: false }).addTo(layer);
  m.track.forEach(p => {
    if (!p.t || (p.t !== m.horizon && p.t % 24)) return;   // markers at +24, +48, +72 h and the end of the period
    L.circleMarker([p.lat, p.lng], { radius: 3, color: st.coreStroke, weight: 1.5, fillColor: '#fff', fillOpacity: 1 })
      .bindTooltip(`${escHTML(h.name)} ${fmtH(p.t)}: keep ${p.r} NM from the centre (${p.controls === 'fixed' ? 'fixed radius' : 'forecast swath'} governs)`).addTo(layer);
  });
  // Wind field now: the 34-knot radius (gale band), dashed, and the centre
  L.circle([h.center_lat, h.center_lng], { radius: h.r34_nm * 1852, color: st.bandStroke, weight: 1.2, dashArray: '4 6', fill: false, interactive: false }).addTo(layer);
  const motion = m.moving ? `moving ${String(Math.round(m.dir)).padStart(3, '0')}° at ${m.kn} kn` : 'stationary';
  const rule = m.switch_h != null
    ? `fixed ${m.fixed} NM radius governs to +${m.switch_h} h, then the forecast swath, ${m.end.r} NM by +${m.horizon} h`
    : `fixed ${m.fixed} NM radius governs for the whole ${m.horizon} h forecast`;
  L.circleMarker([h.center_lat, h.center_lng], { radius: 7, color: '#fff', weight: 2, fillColor: st.coreStroke, fillOpacity: 1 })
    .bindTooltip(`${escHTML(h.name)}: winds to ${h.max_wind_kn} kn, 34-kn radius ${h.r34_nm} NM, ${motion}. No entry for either vessel: ${rule}.`).addTo(layer);
  L.marker([h.center_lat + m.fixed / 60, h.center_lng], { icon: labelIcon(`sn-map-label-${h.kind}`, `${h.name} · ${m.fixed} NM`), interactive: false }).addTo(layer);
}

// Draws one operation's snapshot (from /api/rendezvous/:id) into a layer group
function drawVoyage(layer, snap, { vessels = true } = {}) {
  snap.hazards.forEach(h => {
    const st = HAZARD_STYLE[h.kind] || HAZARD_STYLE.storm;
    if (h.envelope && h.margin) { drawAdvisoryTyphoon(layer, h, st); return; }
    const c = [h.center_lat, h.center_lng], r = exclusionNm(h);
    L.circle(c, { radius: r * SEA_ROOM_FACTOR * 1852, color: st.bandStroke, weight: 1.2, dashArray: '4 6', fill: false, interactive: false }).addTo(layer);
    L.circle(c, { radius: r * 1852, color: st.coreStroke, weight: 2.5, fillColor: st.core, fillOpacity: 0.3 })
      .bindTooltip(`${escHTML(h.name)}: exclusion zone, ${r} NM radius. No entry for either vessel. Winds to ${h.max_wind_kn} kn.`).addTo(layer);
    L.circle(c, { radius: Math.max(1, (h.core_radius_nm || r * 0.45)) * 1852, color: st.coreStroke, weight: 0, fillColor: st.core, fillOpacity: 0.28, interactive: false }).addTo(layer);
    // Label on the zone's north edge, so neighbouring zones' labels do not stack on their centres
    L.marker([h.center_lat + r / 60, h.center_lng], { icon: labelIcon(`sn-map-label-${h.kind}`, `${h.name} · ${r} NM`), interactive: false }).addTo(layer);
  });

  snap.previous.forEach(p => {
    L.polyline(p.waypoints, { color: VOYAGE_COLORS.previous, weight: 2.5, dashArray: '8 6', opacity: 0.9 })
      .bindTooltip(`${escHTML(p.vessel_name)}: original route, ${(+p.distance_nm).toFixed(1)} NM (replaced)`).addTo(layer);
  });
  (snap.preview || []).forEach(p => {
    L.polyline(p.waypoints, { color: VOYAGE_COLORS[p.role], weight: 3, dashArray: '2 6', opacity: 0.9 })
      .bindTooltip(`${escHTML(p.vessel_name)}: route preview, ${(+p.distance_nm).toFixed(1)} NM`).addTo(layer);
  });
  snap.legs.forEach(l => {
    const label = l.kind === 'alternative' ? 'alternative route' : 'planned route';
    L.polyline(l.waypoints, { color: '#ffffff', weight: 8, opacity: 0.85, interactive: false }).addTo(layer);
    L.polyline(l.waypoints, { color: VOYAGE_COLORS[l.role], weight: 4 })
      .bindTooltip(`${escHTML(l.vessel_name)}: ${label}, ${(+l.distance_nm).toFixed(1)} NM at ${l.speed_kn} kn`).addTo(layer);
  });

  const goal = snap.goal || snap.designated;
  if (goal) {
    L.marker(goal, {
      icon: L.divIcon({ className: '', iconSize: [16, 16], iconAnchor: [8, 8],
        html: `<div style="width:16px;height:16px;background:${VOYAGE_COLORS.goal};transform:rotate(45deg);border:2px solid #fff"></div>` }),
      zIndexOffset: 500
    }).bindTooltip(`Rendezvous point (STS operation #${snap.id})`).addTo(layer);
  }

  if (vessels) {
    snap.vessels.forEach(v => {
      if (v.current_lat == null) return;
      L.marker([v.current_lat, v.current_lng], { icon: VESSEL_ICON(v.status, v.current_heading, VOYAGE_COLORS[v.role]), zIndexOffset: 1000 })
        .bindTooltip(`${escHTML(v.name)} · ${v.current_speed_knots || 0} kn`).addTo(layer);
    });
  }
}

function voyageBounds(snap) {
  const pts = [];
  snap.legs.concat(snap.previous, snap.preview || []).forEach(l => pts.push(...l.waypoints));
  snap.vessels.forEach(v => { if (v.current_lat != null) pts.push([v.current_lat, v.current_lng]); });
  if (snap.goal || snap.designated) pts.push(snap.goal || snap.designated);
  snap.hazards.forEach(h => {
    const circles = h.envelope || [[h.center_lat, h.center_lng, exclusionNm(h) * SEA_ROOM_FACTOR]];
    circles.forEach(([la, ln, r]) => { const d = r / 60; pts.push([la - d, ln - d / Math.cos(la * Math.PI / 180)], [la + d, ln + d / Math.cos(la * Math.PI / 180)]); });
  });
  return pts.length ? L.latLngBounds(pts) : null;
}

// Readable names for stored vessel statuses (same wording as src/services/labels.js)
const SN_VESSEL_STATUS = { idle: 'Idle', underway: 'Under way', active: 'Active', anchored: 'Anchored', sts_operation: 'In STS operation', maintenance: 'Maintenance' };
function snVesselStatus(s) { return SN_VESSEL_STATUS[s] || String(s || '').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()); }
// Status icons from the sprite (same map as VESSEL_ICON in src/services/labels.js)
const SN_VESSEL_ICON = { idle: 'vs-idle', underway: 'vs-underway', active: 'vs-active', anchored: 'vs-anchored', sts_operation: 'vs-sts', maintenance: 'vs-maintenance' };
function snVesselBadgeInner(status) {
  const s = String(status || '').replace(/[^a-z_]/g, '');
  return `<svg class="sn-icon sn-i-${SN_VESSEL_ICON[s] || 'info'} sn-vstatus-icon" width="14" height="14" aria-hidden="true" focusable="false"><use href="#i-${SN_VESSEL_ICON[s] || 'info'}"/></svg>` +
    `<span class="sn-vstatus-text">${escHTML(snVesselStatus(s))}</span>`;
}
function snVesselBadgeHTML(status) {
  const s = String(status || '').replace(/[^a-z_]/g, '');
  return `<span class="sn-badge sn-badge-${s} sn-vstatus" data-vstatus="${s}">${snVesselBadgeInner(s)}</span>`;
}
// Live pages swap the status in place, keeping the element (and its id)
function snSetVesselBadge(el, status) {
  const s = String(status || '').replace(/[^a-z_]/g, '');
  if (el.dataset.vstatus === s) return;
  el.className = `sn-badge sn-badge-${s} sn-vstatus`;
  el.dataset.vstatus = s;
  el.innerHTML = snVesselBadgeInner(s);
}

// ── Slide-up notifications ───────────────────────────────────────────────────
const TOAST_STYLE = {
  weather_alert: 'alert', op_stopped: 'alert', rendezvous: 'success', op_resumed: 'success', error: 'caution', info: 'info',
  op_request: 'alert', op_accepted: 'success', op_declined: 'caution', op_created: 'success',
  op_hold: 'alert', op_ack: 'success', vessel_update: 'info'
};

function snToast({ id, type = 'info', title, message }) {
  let stack = document.querySelector('.sn-toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'sn-toast-stack';
    stack.setAttribute('role', 'region');
    stack.setAttribute('aria-label', 'Notifications');
    document.body.appendChild(stack);
  }
  const style = TOAST_STYLE[type] || 'info';
  const el = document.createElement('div');
  el.className = `sn-toast sn-toast-${style}`;
  if (id) el.dataset.notifId = id;
  el.setAttribute('role', style === 'alert' ? 'alert' : 'status');
  el.innerHTML = `
    <svg class="sn-toast-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      ${style === 'success'
        ? '<path d="M20 6L9 17l-5-5"/>'
        : '<path d="M12 3l9.5 17h-19L12 3z"/><path d="M12 10v4"/><path d="M12 17.5v.01"/>'}
    </svg>
    <div><div class="sn-toast-title">${escHTML(title)}</div><div class="sn-toast-msg">${escHTML(message)}</div></div>
    <button class="sn-toast-close" type="button" aria-label="Dismiss">&times;</button>`;
  const dismiss = () => {
    if (el.classList.contains('leaving')) return;
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 240);
    if (id) snMarkRead(id);
  };
  el.querySelector('.sn-toast-close').addEventListener('click', dismiss);
  // Weather warnings stay until the captain dismisses them
  if (style !== 'alert') setTimeout(dismiss, 10000);
  stack.appendChild(el);
  return el;
}

// Notifications feed both the slide-up toasts (unless turned off in Settings) and the bell menu
const _shownNotifications = new Set();
const NOTIF_ICON = { weather_alert: 'storm', op_stopped: 'alert', rendezvous: 'sts', op_resumed: 'check', error: 'alert', info: 'info',
  op_request: 'sts', op_accepted: 'check', op_declined: 'x', op_created: 'check', op_hold: 'alert', op_ack: 'check', enquiry: 'mail',
  vessel_update: 'ship' };
// A captain's vessel edit (admins only): who made it, how to reach them, and every change, before → after
function snChangeDetail(c) {
  const contact = [c.captain.email, c.captain.phone, c.captain.company].filter(Boolean).map(escHTML).join(' · ');
  return `<span class="sn-nc">
      <span class="sn-nc-who"><b>${escHTML(c.captain.label || c.captain.name)}</b> @${escHTML(c.captain.username)} · user #${c.captain.id}</span>
      ${contact ? `<span class="sn-nc-contact">${contact}</span>` : ''}
      <span class="sn-nc-vessel">${escHTML(c.vessel_name)} · ${escHTML(c.vessel_imo)}</span>
      <span class="sn-nc-diff">${c.changes.map(x => `<span class="sn-nc-row"><span class="sn-nc-field">${escHTML(x.label)}</span>`
        + `<del>${escHTML(x.from_text)}</del><span aria-hidden="true">→</span><ins>${escHTML(x.to_text)}</ins></span>`).join('')}</span>
    </span>`;
}
const snIcon = (name, size = 16) => `<svg class="sn-icon" width="${size}" height="${size}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
function snAgo(s) {
  const d = new Date(String(s).includes('T') ? s : String(s).replace(' ', 'T') + 'Z');
  const sec = Math.round((Date.now() - d) / 1000);
  if (sec < 60) return 'just now';
  if (sec < 3600) return Math.floor(sec / 60) + ' min ago';
  if (sec < 86400) return Math.floor(sec / 3600) + ' h ago';
  return Math.floor(sec / 86400) + ' d ago';
}
function snRenderBell({ unread, list }) {
  const count = document.querySelector('.sn-bell-count');
  const box = document.getElementById('snNotifList');
  if (count) {
    const was = count.textContent;
    count.hidden = !unread;
    count.textContent = unread > 9 ? '9+' : String(unread);
    if (unread && was !== count.textContent) { count.classList.remove('is-pop'); void count.offsetWidth; count.classList.add('is-pop'); }
  }
  const all = document.getElementById('snReadAll');
  if (all && !all.dataset.busy) all.disabled = !unread;
  if (!box) return;
  box.innerHTML = list.length ? list.map(n => `
    <button type="button" class="sn-notif ${n.is_read ? '' : 'is-unread'}" data-id="${n.id}">
      <span class="sn-notif-icon sn-notif-${TOAST_STYLE[n.type] || 'info'}">${snIcon(NOTIF_ICON[n.type] || 'bell')}</span>
      <span class="sn-notif-text"><strong>${escHTML(n.title)}</strong>${n.change ? snChangeDetail(n.change) : `<span>${escHTML(n.message)}</span>`}<small>${snAgo(n.created_at)}</small></span>
    </button>${n.change ? `<a class="sn-nc-open" href="/vessels/${Number(n.change.vessel_id)}">Open ${escHTML(n.change.vessel_name)}${snIcon('chevron-right', 14)}</a>` : ''}`).join('')
    : `<div class="sn-notif-empty">${snIcon('anchor', 28)}<span>All quiet on deck. No notifications yet.</span></div>`;
}
// ── Admin stop order: the master must read the reason and acknowledge it ─────
// Shown even when pop-ups are turned off in Settings, and it cannot be dismissed any other way
let _holdOpen = null;
function snHoldTime(ms) {
  return new Date(ms).toLocaleString('en-MY', { timeZone: 'Asia/Kuala_Lumpur', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
}
function snShowHold(h) {
  if (_holdOpen && _holdOpen.stop_id === h.stop_id) return;
  if (_holdOpen) return;   // one at a time; the next appears after this one is acknowledged
  _holdOpen = h;
  const returnFocus = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'sn-holdm';
  wrap.innerHTML = `
    <div class="sn-holdm-card" role="alertdialog" aria-modal="true" aria-labelledby="snHoldTitle" aria-describedby="snHoldReason">
      <div class="sn-holdm-head">
        <span class="sn-holdm-badge">${snIcon('alert', 28)}</span>
        <div>
          <small>Stop order from the admin</small>
          <h2 id="snHoldTitle">STS operation #${h.operation_id} is stopped</h2>
        </div>
      </div>
      <dl class="sn-holdm-meta">
        <div><dt>Vessels</dt><dd>${escHTML(h.a_name)} ↔ ${escHTML(h.b_name || 'partner')}</dd></div>
        <div><dt>Phase</dt><dd>${escHTML(h.phase_label || '')}</dd></div>
        <div><dt>Stopped</dt><dd>${snHoldTime(h.stopped_at)}${h.stopped_by_name ? ` by ${escHTML(h.stopped_by_name)}` : ''}</dd></div>
      </dl>
      <div class="sn-holdm-reason">
        <span>Reason given</span>
        <p id="snHoldReason">${escHTML(h.reason)}</p>
      </div>
      <ul class="sn-holdm-todo">
        <li>${snIcon('anchor')}Hold your position. Your vessel is held where it is.</li>
        <li>${snIcon('x')}Do not start mooring or cargo transfer.</li>
        <li>${snIcon('bell')}Wait for the admin's resume notice before you continue.</li>
      </ul>
      <label class="sn-holdm-confirm"><input type="checkbox" id="snHoldCheck"><span>I have read the reason and will hold position.</span></label>
      <p class="sn-holdm-err" id="snHoldErr" role="alert" hidden></p>
      <div class="sn-holdm-actions">
        <button type="button" class="sn-btn sn-btn-ghost" id="snHoldOpen" disabled>Acknowledge and open operation</button>
        <button type="button" class="sn-btn sn-btn-primary" id="snHoldAck" disabled>${snIcon('check')}Acknowledge</button>
      </div>
      <small class="sn-holdm-foot">The admin sees the time you acknowledge.</small>
    </div>`;
  document.body.appendChild(wrap);
  document.body.classList.add('sn-holdm-on');
  const check = wrap.querySelector('#snHoldCheck');
  const btns = [wrap.querySelector('#snHoldAck'), wrap.querySelector('#snHoldOpen')];
  check.addEventListener('change', () => btns.forEach(b => { b.disabled = !check.checked; }));
  // Keep keyboard focus inside the pop-up; Escape does not close it
  wrap.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); return; }
    if (e.key !== 'Tab') return;
    const f = [...wrap.querySelectorAll('input, button:not([disabled])')];
    const i = f.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
  });
  const ack = open => {
    btns.forEach(b => { b.disabled = true; });
    fetch(`/api/stops/${h.stop_id}/acknowledge`, { method: 'POST' })
      .then(r => r.json().then(d => { if (!r.ok) throw new Error(d.error || 'Could not acknowledge'); }))
      .catch(err => {
        // Already resumed: nothing left to acknowledge, so close it; anything else, let the master retry
        if (!/resumed/.test(err.message)) { const e = wrap.querySelector('#snHoldErr'); e.textContent = err.message; e.hidden = false; btns.forEach(b => { b.disabled = false; }); throw err; }
      })
      .then(() => {
        wrap.classList.add('leaving');
        setTimeout(() => {
          wrap.remove(); document.body.classList.remove('sn-holdm-on'); _holdOpen = null;
          const here = location.pathname === `/operations/${h.operation_id}`;
          if (open || here) location.href = `/operations/${h.operation_id}`;
          else { if (returnFocus && returnFocus.focus) returnFocus.focus(); snPollNotifications(); }
        }, 200);
      })
      .catch(() => {});
  };
  btns[0].addEventListener('click', () => ack(false));
  btns[1].addEventListener('click', () => ack(true));
  check.focus();
}

function snPollNotifications() {
  const toasts = document.body.dataset.toasts !== 'off';
  return fetch('/api/notifications/recent')
    .then(r => r.ok ? r.json() : { unread: 0, list: [] })
    .then(data => {
      snRenderBell(data);
      const holds = data.holds || [];
      // Resumed before the master acknowledged: the stop no longer applies, so the pop-up closes
      if (_holdOpen && !holds.some(h => h.stop_id === _holdOpen.stop_id)) {
        document.querySelectorAll('.sn-holdm').forEach(el => el.remove());
        document.body.classList.remove('sn-holdm-on'); _holdOpen = null;
      }
      if (holds.length) snShowHold(holds[0]);
      if (!toasts) return;
      // A stop order arrives as the pop-up above, not as a toast
      data.list.filter(n => !n.is_read && n.type !== 'op_hold').slice(0, 5).reverse().forEach(n => {
        if (_shownNotifications.has(n.id)) return;
        _shownNotifications.add(n.id);
        snToast(n);
      });
    })
    .catch(() => {});
}

window.addEventListener('DOMContentLoaded', () => {
  if (!document.querySelector('.sn-nav')) return;
  snPollNotifications();
  setInterval(snPollNotifications, 8000);

  const list = document.getElementById('snNotifList');
  if (list) list.addEventListener('click', e => {
    const b = e.target.closest('.sn-notif.is-unread');
    if (!b) return;
    b.classList.remove('is-unread');
    snMarkRead(b.dataset.id).then(snPollNotifications);
  });
  const all = document.getElementById('snReadAll');
  if (all) all.addEventListener('click', snMarkAllRead);
});

// Mark all read: the bell and the open toasts clear at once; if the server refuses, the bell is restored from it
function snMarkAllRead() {
  const all = document.getElementById('snReadAll');
  if (!all || all.dataset.busy) return;
  all.dataset.busy = '1';
  all.disabled = true;
  const count = document.querySelector('.sn-bell-count');
  if (count) { count.hidden = true; count.textContent = '0'; }
  document.querySelectorAll('#snNotifList .sn-notif.is-unread').forEach(b => b.classList.remove('is-unread'));
  document.querySelectorAll('.sn-toast[data-notif-id]').forEach(t => { t.classList.add('leaving'); setTimeout(() => t.remove(), 240); });
  snReadRequest('/api/notifications/read-all')
    .catch(err => snToast({ type: 'error', title: 'Could not mark notifications as read', message: err.message }))
    .finally(() => { delete all.dataset.busy; snPollNotifications(); });
}

// Read state is saved in the session cookie as well as on the server, so read requests go one at a time (each
// reply's cookie includes the one before) and ids closed together (toasts timing out at once) share a request
let _readChain = Promise.resolve(), _readIds = new Set(), _readBatch = null;
function snReadRequest(url, body) {
  const run = () => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
    .then(r => { if (!r.ok) throw new Error(r.status === 401 ? 'Your session has ended. Sign in again.' : `HTTP ${r.status}`); });
  const p = _readChain.then(run);
  _readChain = p.catch(() => {});
  return p;
}
function snMarkRead(id) {
  _readIds.add(Number(id));
  if (!_readBatch) {
    _readBatch = new Promise(resolve => setTimeout(resolve, 60)).then(() => {
      const ids = [..._readIds];
      _readIds = new Set();
      _readBatch = null;
      const sent = [];
      for (let i = 0; i < ids.length; i += 50) sent.push(snReadRequest('/api/notifications/read', { ids: ids.slice(i, i + 50) }));
      return Promise.all(sent);
    }).catch(() => {});
  }
  return _readBatch;
}

// ── Floating quick actions (captain and crew) ────────────────────────────────
window.addEventListener('DOMContentLoaded', () => {
  const box = document.querySelector('[data-qa]');
  if (!box) return;
  const btn = box.querySelector('.sn-qa-btn'), menu = box.querySelector('.sn-qa-menu');
  let closing;
  const open = () => {
    clearTimeout(closing);
    menu.hidden = false;
    // Next frame, so the items animate in from their start position
    requestAnimationFrame(() => requestAnimationFrame(() => box.classList.add('is-open')));
    btn.setAttribute('aria-expanded', 'true');
    btn.setAttribute('aria-label', 'Close quick actions');
  };
  const close = (focusBtn) => {
    if (!box.classList.contains('is-open')) return;
    box.classList.remove('is-open');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', 'Quick actions');
    closing = setTimeout(() => { menu.hidden = true; }, 320);
    if (focusBtn) btn.focus();
  };
  btn.addEventListener('click', () => (box.classList.contains('is-open') ? close() : open()));
  document.addEventListener('click', e => { if (!box.contains(e.target)) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(true); });
  window.addEventListener('pageshow', e => { if (e.persisted) { box.classList.remove('is-open'); menu.hidden = true; } });
});

// Bar charts live in charts.js (responsive SVG)

// ── CO₂ Calculator form ──────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', () => {
  const calcForm = document.getElementById('emissionCalcForm');
  if (!calcForm) return;

  // Real-time ETA estimate
  const powerInput = document.getElementById('engine_power_kw');
  const hoursInput = document.getElementById('operating_hours');
  const fuelSelect = document.getElementById('fuel_type');

  function updateEstimate() {
    const p = parseFloat(powerInput?.value) || 0;
    const h = parseFloat(hoursInput?.value) || 0;
    const ef = { HFO: 3.114, MDO: 3.206, MGO: 3.206 }[fuelSelect?.value] || 3.114;
    const fuel = p * 0.18 * h;
    const co2 = fuel * ef;
    const est = document.getElementById('liveEstimate');
    if (est) est.textContent = co2 > 0 ? `~${co2.toFixed(1)} kg CO₂` : '—';
  }

  [powerInput, hoursInput, fuelSelect].forEach(el => el?.addEventListener('input', updateEstimate));

  // Animate result bars after page load
  document.querySelectorAll('.sn-co2-fill').forEach(bar => {
    const pct = bar.dataset.pct || '0';
    bar.style.width = '0%';
    setTimeout(() => { bar.style.width = pct + '%'; }, 200);
  });
});

// ── Status update confirmation ───────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.status-form').forEach(form => {
    form.addEventListener('submit', e => {
      const next = form.dataset.next || 'unknown';
      if (!confirm(`Update operation status to "${next}"?`)) e.preventDefault();
    });
  });
});

// ── Flash message auto-dismiss ───────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', () => {
  const alerts = document.querySelectorAll('.sn-alert[data-auto-dismiss]');
  alerts.forEach(a => setTimeout(() => {
    a.style.transition = 'opacity 0.5s';
    a.style.opacity = '0';
    setTimeout(() => a.remove(), 500);
  }, 4000));
});

// ── MarineAI Insights ────────────────────────────────────────────────────────
function loadAIInsights(containerId, type, data) {
  const el = document.getElementById(containerId);
  if (!el) return;

  el.innerHTML = `
    <div class="sn-ai-loading" role="status">
      <span class="sn-ai-mark is-big" aria-hidden="true"></span>
      <span>MarineAI is analyzing...</span>
    </div>`;

  fetch('/api/ai/insights', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, data })
  })
  .then(readAIReply)
  .then(ai => {
    const isLive = ai.source === 'openrouter';
    const badge = isLive
      ? `<span class="sn-ai-badge sn-ai-badge-live" title="Live analysis via OpenRouter: ${escAI(ai.model)}">${escAI(snModelName(ai.model))} ●</span>`
      : `<span class="sn-ai-badge sn-ai-badge-offline" title="Rule-based advice: ${escAI(ai.offline_reason || 'the AI model is not connected')}">Offline</span>`;

    const panel = el.closest('.sn-ai-panel');
    if (panel) {
      const badgeEl = panel.querySelector('.sn-ai-badge');
      if (badgeEl) badgeEl.outerHTML = badge;
    }

    el.style.opacity = '0';
    const metricsHtml = (ai.metrics || []).map(m => `
      <div class="sn-ai-metric">
        <div class="sn-ai-metric-label">${escAI(m.label)}</div>
        <div class="sn-ai-metric-value">${escAI(m.value)}</div>
      </div>`).join('');
    const actionsHtml = (ai.actions || []).map(a => `<li>${escAI(a)}</li>`).join('');

    el.innerHTML = `
      ${metricsHtml ? `<div class="sn-ai-metrics">${metricsHtml}</div>` : ''}
      <div class="sn-ai-sections">
        <div class="sn-ai-section fade-in">
          <div class="sn-ai-section-label sn-ai-label-insight">
            <svg width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="currentColor"/></svg>
            Insight
          </div>
          <div class="sn-ai-text">${escAI(ai.insight)}</div>
        </div>
        <div class="sn-ai-section fade-in" style="animation-delay:0.08s">
          <div class="sn-ai-section-label sn-ai-label-foresight">
            <svg width="10" height="10" viewBox="0 0 10 10"><polygon points="2,2 8,5 2,8" fill="currentColor"/></svg>
            Foresight
          </div>
          <div class="sn-ai-text">${escAI(ai.foresight)}</div>
        </div>
        <div class="sn-ai-section fade-in" style="animation-delay:0.16s">
          <div class="sn-ai-section-label sn-ai-label-hindsight">
            <svg width="10" height="10" viewBox="0 0 10 10"><polygon points="8,2 2,5 8,8" fill="currentColor"/></svg>
            Hindsight
          </div>
          <div class="sn-ai-text">${escAI(ai.hindsight)}</div>
        </div>
      </div>
      ${actionsHtml ? `
      <div class="sn-ai-actions fade-in">
        <div class="sn-ai-section-label sn-ai-label-actions">Recommended actions</div>
        <ol class="sn-ai-text sn-ai-action-list">${actionsHtml}</ol>
      </div>` : ''}`;
    requestAnimationFrame(() => { el.style.transition = 'opacity 0.4s'; el.style.opacity = '1'; });
  })
  .catch(err => {
    const badgeEl = el.closest('.sn-ai-panel')?.querySelector('.sn-ai-badge');
    if (badgeEl) badgeEl.outerHTML = `<span class="sn-ai-badge sn-ai-badge-offline">Unavailable</span>`;
    el.innerHTML = err.signedOut
      ? `<div class="sn-ai-error">${escAI(err.message)} <a href="/login">Sign in</a></div>`
      : `<div class="sn-ai-error">Analysis unavailable: ${escAI(err.message)}</div>`;
  });
}

// The insights reply as an object, or an Error with a readable message. Anything that is not JSON (a sign-in
// page after a redirect, a hosting error page) is reported by status instead of failing to parse.
function readAIReply(r) {
  const signedOut = r.status === 401 || (r.redirected && new URL(r.url).pathname === '/login');
  const type = r.headers.get('content-type') || '';
  if (!type.includes('application/json')) {
    const e = new Error(signedOut ? 'Your session has ended. Sign in again to see the analysis.'
      : `the server sent an unexpected reply (HTTP ${r.status}). Try reloading the page.`);
    e.signedOut = signedOut;
    return Promise.reject(e);
  }
  return r.json().then(ai => {
    if (!r.ok || ai.error) {
      const e = new Error(ai.error || `HTTP ${r.status}`);
      e.signedOut = signedOut || !!ai.signedOut;
      throw e;
    }
    return ai;
  });
}

// "google/gemma-4-31b-it:free" -> "Gemma 4 31B"; "google/gemma-4-26b-a4b-it:free" -> "Gemma 4 26B A4B"
function snModelName(id) {
  const name = String(id || '').split('/').pop().split(':')[0].replace(/-(it|instruct|chat)$/i, '');
  if (!name) return 'AI';
  if (name === 'free') return 'Free AI';
  return name.split('-').map(w => /^(gpt|vl)$/i.test(w) ? w.toUpperCase() : /^[a-z]?\d+(\.\d+)?b$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function escAI(str) {
  return String(str || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\n/g, ' ');
}

// ── Notification badge ───────────────────────────────────────────────────────
// ── Nav menus (bell, account): click or keyboard to open, outside click or Escape to close ──
document.addEventListener('click', e => {
  const btn = e.target.closest('[data-menu-btn]');
  document.querySelectorAll('[data-menu].is-open').forEach(m => {
    if (!btn || !m.contains(btn)) { m.classList.remove('is-open'); m.querySelector('[data-menu-btn]').setAttribute('aria-expanded', 'false'); }
  });
  if (!btn) return;
  const menu = btn.closest('[data-menu]');
  const open = !menu.classList.contains('is-open');
  menu.classList.toggle('is-open', open);
  btn.setAttribute('aria-expanded', String(open));
  if (open && menu.querySelector('.sn-bell')) snPollNotifications();
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  document.querySelectorAll('[data-menu].is-open').forEach(m => {
    m.classList.remove('is-open');
    const b = m.querySelector('[data-menu-btn]'); b.setAttribute('aria-expanded', 'false'); b.focus();
  });
});

// ── Page transitions ─────────────────────────────────────────────────────────
// Content rises in on arrival (CSS); on an internal link the page fades down while a progress
// wake runs across the top, then the browser navigates. Off for reduced motion.
(function () {
  const reduced = () => document.body.dataset.motion === 'reduced' || matchMedia('(prefers-reduced-motion: reduce)').matches;
  let arrived = false;
  try { arrived = sessionStorage.getItem('sn-nav') === '1'; sessionStorage.removeItem('sn-nav'); } catch { /* storage blocked */ }
  if (arrived && document.body) document.body.classList.add('sn-arrived');

  function leave(href) {
    if (reduced()) { location.href = href; return; }
    try { sessionStorage.setItem('sn-nav', '1'); } catch { /* storage blocked */ }
    document.body.classList.add('sn-leaving');
    setTimeout(() => { location.href = href; }, 170);
  }
  document.addEventListener('click', e => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    // Read the attributes, not a.href / a.target: on a link inside an SVG (the Fleet positions chart markers)
    // those are SVGAnimatedString objects, and the page would navigate to "/[object SVGAnimatedString]"
    const a = e.target.closest('a[href]');
    if (!a || a.getAttribute('target') === '_blank' || a.hasAttribute('download') || a.hasAttribute('data-no-transition')) return;
    let url;
    try { url = new URL(a.getAttribute('href'), location.href); } catch { return; }   // let the browser handle odd links
    if (url.origin !== location.origin || /\.(pdf|csv|png|jpg)$/i.test(url.pathname)) return;
    if (url.pathname === location.pathname && url.search === location.search && url.hash) return;   // same-page anchor
    e.preventDefault();
    leave(url.href);
  });
  // Forms that navigate (GET filters, POST saves) get the same exit
  document.addEventListener('submit', e => {
    if (e.defaultPrevented || reduced() || e.target.target === '_blank') return;
    try { sessionStorage.setItem('sn-nav', '1'); } catch { /* storage blocked */ }
    document.body.classList.add('sn-leaving');
  });
  // Back/forward cache restores the page as it was left; undo the exit state
  window.addEventListener('pageshow', e => { if (e.persisted) document.body.classList.remove('sn-leaving'); });
})();

// ── Button ripple ────────────────────────────────────────────────────────────
document.addEventListener('pointerdown', e => {
  const b = e.target.closest('.sn-btn, .sn-nav-link, .sn-quick-link, .sn-settings-tab');
  if (!b || document.body.dataset.motion === 'reduced' || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const r = b.getBoundingClientRect(), s = Math.max(r.width, r.height) * 2;
  const dot = document.createElement('span');
  dot.className = 'sn-ripple';
  dot.style.cssText = `width:${s}px;height:${s}px;left:${e.clientX - r.left - s / 2}px;top:${e.clientY - r.top - s / 2}px`;
  b.appendChild(dot);
  setTimeout(() => dot.remove(), 600);
});
