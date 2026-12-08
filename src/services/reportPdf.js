'use strict';
// Print-ready PDF emission reports (A4) for flag State submission
const PDFDocument = require('pdfkit');
const path = require('path');
const crypto = require('crypto');
const { CF_TABLE, CII_TYPES, Z_BY_YEAR } = require('./emissionReport');
const labels = require('./labels');

const LOGO = path.join(__dirname, '../../public/images/smartnautica.png');
const C = {
  navy: '#0B2545', ink: '#111827', body: '#1F2937', muted: '#5B6472', faint: '#8A93A0',
  line: '#D9DEE5', soft: '#F3F5F8', head: '#E8EDF3', accent: '#0369A1', accentSoft: '#E0F2FE',
  green: '#15803D', amber: '#B45309', red: '#B91C1C', bar1: '#0369A1', bar2: '#94A3B8'
};
const RATING_COLOR = { A: '#15803D', B: '#65A30D', C: '#CA8A04', D: '#EA580C', E: '#B91C1C' };
const M = { top: 64, bottom: 64, left: 48, right: 48 };

const nf = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const t = kg => nf((kg || 0) / 1000, 2);
const myt = (d, withTime = true) => {
  const x = d instanceof Date ? d : new Date(String(d).replace(' ', 'T') + (/[zZ]|[+-]\d\d:\d\d$/.test(String(d)) ? '' : 'Z'));
  if (isNaN(x)) return '—';
  return x.toLocaleString('en-GB', { timeZone: 'Asia/Kuala_Lumpur', day: '2-digit', month: 'short', year: 'numeric', ...(withTime ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}) });
};
const ymdHuman = s => new Date(`${s}T00:00:00+08:00`).toLocaleDateString('en-GB', { timeZone: 'Asia/Kuala_Lumpur', day: '2-digit', month: 'long', year: 'numeric' });

function createDoc(meta) {
  const doc = new PDFDocument({
    size: 'A4', margins: M, bufferPages: true,
    info: { Title: meta.title, Author: 'SmartNautica', Subject: meta.subject, Keywords: 'IMO DCS, MARPOL Annex VI, CO2, CII, emission report', Creator: 'SmartNautica emission reporting' }
  });
  doc.W = doc.page.width - M.left - M.right;
  doc.bottomY = () => doc.page.height - M.bottom;
  // Running header on every page after the first
  doc.on('pageAdded', () => {
    doc.save();
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(C.navy).text('SMARTNAUTICA', M.left, 30, { lineBreak: false });
    doc.font('Helvetica').fillColor(C.muted).text(meta.running, M.left + 72, 30, { width: doc.W - 72, align: 'right', lineBreak: false });
    doc.moveTo(M.left, 44).lineTo(M.left + doc.W, 44).lineWidth(0.5).strokeColor(C.line).stroke();
    doc.restore();
    doc.x = M.left; doc.y = M.top;
  });
  return doc;
}

function ensure(doc, h) { if (doc.y + h > doc.bottomY()) doc.addPage(); }

function coverBand(doc, title, subtitle, sideLines) {
  const h = 118;
  doc.rect(0, 0, doc.page.width, h).fill(C.navy);
  doc.rect(0, h, doc.page.width, 4).fill(C.accent);
  try { doc.image(LOGO, M.left, 26, { width: 40, height: 40 }); } catch { /* logo optional */ }
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#9EC5E8').text('SMARTNAUTICA  |  MARITIME EMISSION REPORTING', M.left + 52, 30, { lineBreak: false });
  const sideW = 150, textW = doc.W - 52 - sideW - 16;
  doc.font('Helvetica-Bold').fontSize(16).fillColor('#FFFFFF').text(title, M.left + 52, 44, { width: textW });
  doc.font('Helvetica').fontSize(8).fillColor('#C9D7E6').text(subtitle, M.left + 52, 84, { width: textW, lineGap: 1 });
  // Label / value pairs down the right edge
  sideLines.forEach(([label, value], i) => {
    const y = 28 + i * 25, x = M.left + doc.W - sideW;
    doc.font('Helvetica').fontSize(6.5).fillColor('#9EC5E8').text(label.toUpperCase(), x, y, { width: sideW, align: 'right', characterSpacing: 0.4, lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(7.8).fillColor('#FFFFFF').text(value, x, y + 9, { width: sideW, align: 'right', lineBreak: false });
  });
  doc.x = M.left; doc.y = h + 22;
}

function metaTable(doc, rows) {
  const colW = doc.W / 2, rowH = 26;
  const y0 = doc.y;
  rows.forEach((r, i) => {
    const x = M.left + (i % 2) * colW, y = y0 + Math.floor(i / 2) * rowH;
    doc.font('Helvetica').fontSize(7).fillColor(C.muted).text(r[0].toUpperCase(), x, y, { width: colW - 12, characterSpacing: 0.4, lineBreak: false });
    doc.font(r[2] ? 'Courier' : 'Helvetica-Bold').fontSize(r[2] ? 7.5 : 9.5).fillColor(C.ink).text(r[1], x, y + 10, { width: colW - 12, lineBreak: false, ellipsis: true });
  });
  doc.y = y0 + Math.ceil(rows.length / 2) * rowH + 4;
  doc.moveTo(M.left, doc.y).lineTo(M.left + doc.W, doc.y).lineWidth(0.5).strokeColor(C.line).stroke();
  doc.y += 8;
}

let _sec = 0;
function section(doc, title, intro) {
  ensure(doc, 90);
  _sec++;
  doc.y += 10;
  const y = doc.y;
  doc.rect(M.left, y, 20, 20).fill(C.navy);
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#FFFFFF').text(String(_sec), M.left, y + 5.5, { width: 20, align: 'center' });
  doc.font('Helvetica-Bold').fontSize(12.5).fillColor(C.navy).text(title, M.left + 30, y + 3.5, { width: doc.W - 30 });
  doc.y = y + 26;
  doc.moveTo(M.left, doc.y).lineTo(M.left + doc.W, doc.y).lineWidth(1).strokeColor(C.navy).stroke();
  doc.y += 8;
  if (intro) para(doc, intro, { color: C.muted, size: 8.5 });
}

function para(doc, text, o = {}) {
  doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.size || 9).fillColor(o.color || C.body);
  const h = doc.heightOfString(text, { width: o.width || doc.W, lineGap: 1.5 });
  ensure(doc, h + 4);
  // Body text is justified for a formal, even reading edge; pdfkit leaves each paragraph's last line ragged
  doc.text(text, o.x || M.left, doc.y, { width: o.width || doc.W, lineGap: 1.5, align: o.align || 'justify' });
  doc.y += o.after != null ? o.after : 6;
}

function kvGrid(doc, rows, cols = 3) {
  const colW = doc.W / cols, rowH = 27;
  ensure(doc, Math.ceil(rows.length / cols) * rowH + 6);
  const y0 = doc.y;
  rows.forEach((r, i) => {
    const x = M.left + (i % cols) * colW, y = y0 + Math.floor(i / cols) * rowH;
    doc.font('Helvetica').fontSize(6.8).fillColor(C.muted).text(r[0].toUpperCase(), x, y, { width: colW - 10, characterSpacing: 0.3, lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(9).fillColor(C.ink).text(r[1] == null || r[1] === '' ? '—' : String(r[1]), x, y + 10, { width: colW - 10, lineBreak: false, ellipsis: true });
  });
  doc.y = y0 + Math.ceil(rows.length / cols) * rowH + 2;
}

function statBoxes(doc, boxes) {
  const gap = 8, n = boxes.length, w = (doc.W - gap * (n - 1)) / n, h = 58;
  ensure(doc, h + 10);
  const y = doc.y;
  boxes.forEach((b, i) => {
    const x = M.left + i * (w + gap);
    doc.roundedRect(x, y, w, h, 3).lineWidth(0.8).strokeColor(C.line).fillAndStroke(C.soft, C.line);
    doc.rect(x, y, 3, h).fill(b.color || C.accent);
    doc.font('Helvetica').fontSize(6.6).fillColor(C.muted).text(b.label.toUpperCase(), x + 10, y + 8, { width: w - 16, characterSpacing: 0.3 });
    doc.font('Helvetica-Bold').fontSize(15).fillColor(C.ink).text(b.value, x + 10, y + 22, { width: w - 16, lineBreak: false, ellipsis: true });
    doc.font('Helvetica').fontSize(6.8).fillColor(C.muted).text(b.unit || '', x + 10, y + 42, { width: w - 16, lineBreak: false, ellipsis: true });
  });
  doc.y = y + h + 10;
}

// Columns: { label, w (relative), align, get(row) }
function table(doc, cols, rows, o = {}) {
  const total = cols.reduce((s, c) => s + c.w, 0);
  const widths = cols.map(c => (c.w / total) * doc.W);
  const pad = 4, size = o.size || 7.8;
  const drawHead = () => {
    doc.font('Helvetica-Bold').fontSize(6.6);
    const h = Math.max(...cols.map((c, i) => doc.heightOfString(c.label.toUpperCase(), { width: widths[i] - pad * 2 }))) + pad * 2;
    const y = doc.y;
    doc.rect(M.left, y, doc.W, h).fill(C.head);
    let x = M.left;
    cols.forEach((c, i) => {
      doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(6.6).text(c.label.toUpperCase(), x + pad, y + pad, { width: widths[i] - pad * 2, align: c.align || 'left', characterSpacing: 0.2 });
      x += widths[i];
    });
    doc.y = y + h;
  };
  if (!rows.length) {
    ensure(doc, 40);
    drawHead();
    doc.rect(M.left, doc.y, doc.W, 22).fill('#FFFFFF');
    doc.font('Helvetica-Oblique').fontSize(8).fillColor(C.muted).text(o.empty || 'No entries in this period.', M.left + pad, doc.y + 7, { width: doc.W - pad * 2 });
    doc.y += 26;
    return;
  }
  ensure(doc, 44);
  drawHead();
  rows.forEach((r, ri) => {
    const cells = cols.map(c => { const v = c.get(r); return v == null ? '—' : String(v); });
    const bold = r.__total;
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
    const h = Math.max(...cells.map((s, i) => doc.heightOfString(s, { width: widths[i] - pad * 2 }))) + pad * 2;
    if (doc.y + h > doc.bottomY()) { doc.addPage(); drawHead(); }
    const y = doc.y;
    if (bold) doc.rect(M.left, y, doc.W, h).fill(C.accentSoft);
    else if (ri % 2) doc.rect(M.left, y, doc.W, h).fill(C.soft);
    let x = M.left;
    cells.forEach((s, i) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(cols[i].color ? cols[i].color(r) || C.body : C.body)
        .text(s, x + pad, y + pad, { width: widths[i] - pad * 2, align: cols[i].align || 'left' });
      x += widths[i];
    });
    doc.moveTo(M.left, y + h).lineTo(M.left + doc.W, y + h).lineWidth(0.4).strokeColor(C.line).stroke();
    doc.y = y + h;
  });
  doc.y += 6;
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  return [1, 2, 2.5, 5, 10].map(m => m * p).find(m => m >= v);
}

// Grouped monthly bars: declared vs voyage-derived CO2 (t)
function monthlyChart(doc, monthly) {
  const h = 150, axisW = 40, y0 = (ensure(doc, h + 40), doc.y + 6);
  const max = niceMax(Math.max(...monthly.map(m => Math.max(m.declaredKg, m.voyageKg) / 1000), 0));
  const plotX = M.left + axisW, plotW = doc.W - axisW, plotH = h - 24;
  doc.font('Helvetica').fontSize(6.8);
  for (let i = 0; i <= 4; i++) {
    const v = max * i / 4, y = y0 + plotH - plotH * i / 4;
    doc.moveTo(plotX, y).lineTo(plotX + plotW, y).lineWidth(0.4).strokeColor(i ? C.line : C.faint).stroke();
    doc.fillColor(C.muted).text(nf(v, v < 10 ? 1 : 0), M.left, y - 3.5, { width: axisW - 6, align: 'right' });
  }
  const n = monthly.length, slot = plotW / n, bw = Math.min(14, slot * 0.32);
  monthly.forEach((m, i) => {
    const cx = plotX + slot * i + slot / 2;
    [[m.declaredKg, C.bar1, -bw - 1], [m.voyageKg, C.bar2, 1]].forEach(([kg, col, off]) => {
      const bh = plotH * (kg / 1000) / max;
      if (bh > 0) doc.rect(cx + off, y0 + plotH - bh, bw, bh).fill(col);
    });
    const label = new Date(`${m.month}-01T00:00:00+08:00`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'Asia/Kuala_Lumpur' });
    doc.fillColor(C.muted).fontSize(6.8).text(label, cx - slot / 2, y0 + plotH + 4, { width: slot, align: 'center' });
  });
  doc.fillColor(C.muted).fontSize(6.8).text('t CO2', M.left, y0 - 10, { width: axisW - 6, align: 'right' });
  const ly = y0 + plotH + 16;
  doc.rect(plotX, ly, 8, 8).fill(C.bar1); doc.fillColor(C.body).fontSize(7.5).text('Declared records', plotX + 12, ly, { lineBreak: false });
  doc.rect(plotX + 110, ly, 8, 8).fill(C.bar2); doc.fillColor(C.body).text('Voyage-derived estimate', plotX + 122, ly, { lineBreak: false });
  doc.y = ly + 18;
}

function hBars(doc, items, unit) {
  const rowH = 16, labelW = 150, valW = 60, barW = doc.W - labelW - valW;
  ensure(doc, items.length * rowH + 10);
  const max = niceMax(Math.max(...items.map(i => i.value), 0));
  const y0 = doc.y;
  items.forEach((it, k) => {
    const y = y0 + k * rowH;
    doc.font('Helvetica').fontSize(7.8).fillColor(C.body).text(it.label, M.left, y + 3, { width: labelW - 8, lineBreak: false, ellipsis: true });
    doc.rect(M.left + labelW, y + 2, barW, rowH - 6).fill(C.soft);
    const w = barW * it.value / max;
    if (w > 0) doc.rect(M.left + labelW, y + 2, w, rowH - 6).fill(it.color || C.bar1);
    doc.font('Helvetica-Bold').fontSize(7.8).fillColor(C.ink).text(`${nf(it.value, Number.isInteger(it.value) || it.value >= 100 ? 0 : 1)} ${unit}`, M.left + labelW + barW + 6, y + 3, { width: valW - 6, align: 'left', lineBreak: false });
  });
  doc.x = M.left;
  doc.y = y0 + items.length * rowH + 8;
}

function ciiScale(doc, ci) {
  const h = 18, w = doc.W, y = (ensure(doc, 80), doc.y + 24);
  const seg = w / 5;
  'ABCDE'.split('').forEach((r, i) => {
    doc.rect(M.left + i * seg, y, seg, h).fill(RATING_COLOR[r]);
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#FFFFFF').text(r, M.left + i * seg, y + 5, { width: seg, align: 'center' });
  });
  // Boundary labels (g CO2 / dwt·nm)
  ci.bounds.forEach((b, i) => {
    doc.font('Helvetica').fontSize(6.6).fillColor(C.muted).text(nf(b, 2), M.left + (i + 1) * seg - 30, y + h + 3, { width: 60, align: 'center' });
  });
  const b = [ci.dd[0] - 0.25, ...ci.dd, ci.dd[3] + 0.25];
  let pos = 5;
  for (let k = 0; k < 5; k++) if (ci.ratio < b[k + 1]) { pos = k + Math.max(0, (ci.ratio - b[k]) / (b[k + 1] - b[k])); break; }
  const mx = M.left + Math.min(Math.max(pos, 0.02), 4.98) * seg;
  doc.polygon([mx - 5, y - 8], [mx + 5, y - 8], [mx, y - 1]).fill(C.ink);
  doc.font('Helvetica-Bold').fontSize(7).fillColor(C.ink).text(`Attained ${nf(ci.attained, 2)}`, mx - 50, y - 18, { width: 100, align: 'center' });
  doc.y = y + h + 16;
}

function signatureBlock(doc, left, right) {
  ensure(doc, 150);
  doc.y += 6;
  const colW = (doc.W - 24) / 2, y0 = doc.y;
  [[left, M.left], [right, M.left + colW + 24]].forEach(([title, x]) => {
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor(C.navy).text(title, x, y0, { width: colW });
    ['Name', 'Designation', 'Signature', 'Date'].forEach((f, i) => {
      const y = y0 + 22 + i * 24;
      doc.font('Helvetica').fontSize(7).fillColor(C.muted).text(f.toUpperCase(), x, y + 6, { width: 70, lineBreak: false });
      doc.moveTo(x + 70, y + 14).lineTo(x + colW - 70, y + 14).lineWidth(0.5).strokeColor(C.faint).stroke();
    });
    doc.rect(x + colW - 60, y0 + 22, 60, 60).dash(2, { space: 2 }).lineWidth(0.6).strokeColor(C.faint).stroke().undash();
    doc.font('Helvetica').fontSize(6).fillColor(C.faint).text('OFFICIAL STAMP', x + colW - 60, y0 + 48, { width: 60, align: 'center' });
  });
  doc.y = y0 + 22 + 4 * 24 + 6;
}

function footers(doc, meta) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - 40;
    doc.moveTo(M.left, y - 6).lineTo(M.left + doc.W, y - 6).lineWidth(0.5).strokeColor(C.line).stroke();
    doc.font('Helvetica').fontSize(6.8).fillColor(C.muted)
      .text(`${meta.id}  |  Generated ${meta.generated} MYT  |  Indicative figures; verify before statutory submission`, M.left, y, { width: doc.W - 70, lineBreak: false })
      .text(`Page ${i + 1} of ${range.count}`, M.left + doc.W - 70, y, { width: 70, align: 'right', lineBreak: false });
    doc.page.margins.bottom = keep;
  }
}

function methodology(doc, extra) {
  section(doc, 'Methodology and emission factors', null);
  para(doc, 'Fuel and CO2 follow the IMO Fourth Greenhouse Gas Study bottom-up method and the IMO Data Collection System (MARPOL Annex VI, Regulation 27): CO2 = fuel consumed × carbon factor Cf.', { size: 8.5 });
  para(doc, 'Declared records: fuel = installed power × SFOC × operating hours × (1 + speed correction + weather correction), entered by the master in the SmartNautica CO2 calculator. Idling CO2 at 30% load is reported as avoidable emissions.', { size: 8.5 });
  para(doc, 'Voyage-derived estimate: for each completed sea-route leg planned by the A* router, main-engine load = (speed ÷ maximum speed)³ of the installed MCR (propeller law), fuel = power × load × SFOC × sea hours. Auxiliary engines and boilers are not included. Just-in-time savings are the fuel the earlier ship saves by slowing down to arrive together instead of waiting.', { size: 8.5 });
  para(doc, `Indicative carbon intensity: Annual Efficiency Ratio AER = CO2 (g) ÷ (deadweight × distance), compared with the reference lines of MEPC.353(78) and rating boundaries of MEPC.354(78), reduced by ${Object.entries(Z_BY_YEAR).map(([y, z]) => `${z}% in ${y}`).join(', ')} (MEPC.338(76)). The reporting period may be shorter than a calendar year, so the rating is indicative only and is not a statement of compliance.`, { size: 8.5 });
  if (extra) para(doc, extra, { size: 8.5 });
  table(doc, [
    { label: 'Fuel type', w: 4, get: r => r[0] },
    { label: 'Cf (t CO2 / t fuel)', w: 1.4, align: 'right', get: r => nf(r[1], 3) },
  ], CF_TABLE, { size: 8 });
  table(doc, [
    { label: 'Ship type (indicative CII)', w: 2.2, get: r => r.label },
    { label: 'a', w: 0.8, align: 'right', get: r => r.a.toLocaleString('en-US') },
    { label: 'c', w: 0.8, align: 'right', get: r => r.c },
    { label: 'Capacity', w: 1.6, get: r => r.cap ? `DWT (max ${r.cap.toLocaleString('en-US')})` : 'DWT' },
    { label: 'Rating boundaries d1-d4', w: 2, get: r => r.dd.join(' / ') },
  ], Object.values(CII_TYPES), { size: 8 });
}

const fingerprint = obj => crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');

// ── Per-vessel report ─────────────────────────────────────────────────────────
function vesselPdf(r, out, by) {
  _sec = 0;
  const v = r.vessel, p = r.period;
  const imoDigits = String(v.imo_number).replace(/\D/g, '');
  const id = `SN-ER-${imoDigits}-${p.from.replace(/-/g, '')}-${p.to.replace(/-/g, '')}`;
  const generated = myt(new Date());
  const doc = createDoc({ title: `Emission report ${v.name} (IMO ${imoDigits})`, subject: `CO2 emission report ${p.from} to ${p.to}`, running: `Ship emission report  |  ${v.name}  |  IMO ${imoDigits}  |  ${p.from} to ${p.to}` });
  doc.pipe(out);

  coverBand(doc, 'Ship Fuel Oil Consumption and CO2 Emission Report',
    'For submission to the flag State Administration under the IMO Data Collection System (MARPOL Annex VI, Regulation 27) and to support national greenhouse gas reduction planning.',
    [['Report no.', id], ['Reporting period', `${p.from} to ${p.to}`], ['Generated', `${generated} MYT`]]);

  metaTable(doc, [
    ['Ship', `${v.name} (IMO ${imoDigits})`],
    ['Reporting period', `${ymdHuman(p.from)} to ${ymdHuman(p.to)} (${p.days} days)`],
    ['Prepared by', `${by.full_name || by.username} (SmartNautica administrator)`],
    ['Company / registered owner', v.owner_company || v.owner_user_company || '—'],
    ['Data fingerprint (SHA-256)', fingerprint({ id, dec: r.dec, voy: r.voy, ops: r.ops.map(o => o.id) }).slice(0, 48), true],
    ['Master / account holder', `${v.owner_name || v.owner_username} (@${v.owner_username})`],
  ]);

  section(doc, 'Ship particulars');
  kvGrid(doc, [
    ['Ship name', v.name], ['IMO number', imoDigits], ['MMSI', v.mmsi],
    ['Call sign', v.call_sign], ['Flag State', v.flag_state], ['Ship type', v.vessel_type],
    ['Year built', v.year_built], ['Gross tonnage', v.gross_tonnage ? `${nf(v.gross_tonnage, 0)} GT` : null], ['Deadweight', v.deadweight_tonnage ? `${nf(v.deadweight_tonnage, 0)} t` : null],
    ['Main engine (MCR)', `${nf(v.engine_power_kw, 0)} kW`], ['Maximum speed', `${nf(v.max_speed_knots, 1)} kn`], ['SFOC', `${nf((v.sfoc || 0.18) * 1000, 0)} g/kWh`],
    ['Fuel type', r.fuelLabel], ['Carbon factor Cf', `${nf(r.cf, 3)} t CO2 / t fuel`], ['Home port', v.home_port],
    ['Status at issue', labels.vessel(v.status)], ['Last position', v.current_lat != null ? `${nf(v.current_lat, 4)}° N, ${nf(v.current_lng, 4)}° E` : null], ['Crew on board (system)', r.crew],
  ]);

  section(doc, 'Emission summary', 'Declared records come from the master. The voyage-derived estimate comes from the sea routes logged by the system. They are shown separately because they can cover the same voyage.');
  statBoxes(doc, [
    { label: 'Declared CO2', value: t(r.dec.co2Kg), unit: `t from ${r.dec.count} record${r.dec.count === 1 ? '' : 's'}`, color: C.accent },
    { label: 'Voyage-derived CO2', value: t(r.voy.co2Kg), unit: `t over ${nf(r.voy.distanceNm, 0)} nm`, color: C.bar2 },
    { label: 'CO2 avoided', value: t(r.avoidedKg), unit: 't (idling + just-in-time)', color: C.green },
    { label: 'Indicative CII', value: r.intensity.applicable ? r.intensity.rating : 'n/a', unit: r.intensity.applicable ? `AER ${nf(r.intensity.attained, 2)} g/dwt·nm` : 'see section 8', color: r.intensity.applicable ? RATING_COLOR[r.intensity.rating] : C.faint },
  ]);
  statBoxes(doc, [
    { label: 'Fuel declared', value: t(r.dec.fuelKg), unit: 't fuel oil' },
    { label: 'Fuel, voyage estimate', value: t(r.voy.fuelKg), unit: 't fuel oil' },
    { label: 'Hours at sea (logged)', value: nf(r.voy.hours, 1), unit: `h, average ${r.voy.avgSpeed ? nf(r.voy.avgSpeed, 1) : '—'} kn` },
    { label: 'STS operations', value: String(r.ops.length), unit: `${nf(r.cargoMt, 0)} MT cargo completed` },
  ]);

  section(doc, 'Fuel oil consumption and CO2 by fuel type', 'IMO DCS format. Tonnes of fuel oil and CO2 for each fuel used in the period.');
  table(doc, [
    { label: 'Fuel type', w: 2.6, get: x => x.fuel },
    { label: 'Cf', w: 0.8, align: 'right', get: x => nf(x.cf, 3) },
    { label: 'Declared fuel (t)', w: 1.2, align: 'right', get: x => t(x.df) },
    { label: 'Declared CO2 (t)', w: 1.2, align: 'right', get: x => t(x.dc) },
    { label: 'Voyage fuel (t)', w: 1.2, align: 'right', get: x => t(x.vf) },
    { label: 'Voyage CO2 (t)', w: 1.2, align: 'right', get: x => t(x.vc) },
  ], [{ fuel: r.fuelLabel, cf: r.cf, df: r.dec.fuelKg, dc: r.dec.co2Kg, vf: r.voy.fuelKg, vc: r.voy.co2Kg }]);

  section(doc, 'Monthly CO2 profile');
  monthlyChart(doc, r.monthly);

  section(doc, 'Declared emission records', 'Each record as submitted through the CO2 calculator. SCF = speed correction factor, WCF = weather correction factor.');
  table(doc, [
    { label: 'Date (MYT)', w: 1.5, get: x => x.__total ? 'Total' : myt(x.calculated_at) },
    { label: 'STS op', w: 0.7, get: x => x.__total ? '' : x.operation_id ? `#${x.operation_id}` : '—' },
    { label: 'Hours', w: 0.7, align: 'right', get: x => nf(x.operating_hours, 1) },
    { label: 'Idle h', w: 0.7, align: 'right', get: x => nf(x.idling_hours || 0, 1) },
    { label: 'SCF / WCF', w: 0.9, align: 'right', get: x => x.__total ? '' : `${nf(x.scf, 2)} / ${nf(x.wcf, 2)}` },
    { label: 'Fuel (t)', w: 0.9, align: 'right', get: x => t(x.fuel_consumed_kg) },
    { label: 'CO2 (t)', w: 0.9, align: 'right', get: x => t(x.adjusted_co2_kg) },
    { label: 'Avoidable (t)', w: 0.9, align: 'right', get: x => t(x.co2_saved_kg) },
  ], r.records.concat(r.records.length ? [{ __total: true, operating_hours: r.dec.hours, idling_hours: r.dec.idleHours, fuel_consumed_kg: r.dec.fuelKg, adjusted_co2_kg: r.dec.co2Kg, co2_saved_kg: r.dec.savedKg }] : []),
  { empty: 'No fuel records were declared in this period.' });

  section(doc, 'Voyage log (system-recorded sea routes)', 'Completed or current legs sailed on A* weather-routed tracks for STS rendezvous.');
  table(doc, [
    { label: 'Departed (MYT)', w: 1.5, get: x => x.__total ? 'Total' : myt(x.depart) },
    { label: 'STS op', w: 0.6, get: x => x.__total ? '' : `#${x.op}` },
    { label: 'Distance (nm)', w: 0.9, align: 'right', get: x => nf(x.distanceNm, 1) },
    { label: 'Sea hours', w: 0.8, align: 'right', get: x => nf(x.hours, 1) },
    { label: 'Speed (kn)', w: 0.7, align: 'right', get: x => x.__total ? (r.voy.avgSpeed ? nf(r.voy.avgSpeed, 1) : '—') : nf(x.speed, 1) },
    { label: 'ME load', w: 0.7, align: 'right', get: x => x.__total ? '' : `${Math.round(x.load * 100)}%` },
    { label: 'Fuel (t)', w: 0.8, align: 'right', get: x => t(x.fuelKg) },
    { label: 'CO2 (t)', w: 0.8, align: 'right', get: x => t(x.co2Kg) },
    { label: 'JIT avoided CO2 (t)', w: 1, align: 'right', get: x => t(x.jitCo2Kg) },
  ], r.legs.concat(r.legs.length ? [{ __total: true, distanceNm: r.voy.distanceNm, hours: r.voy.hours, fuelKg: r.voy.fuelKg, co2Kg: r.voy.co2Kg, jitCo2Kg: r.voy.jitCo2Kg }] : []), { empty: 'No sea-route legs were logged in this period.' });

  section(doc, 'Ship-to-ship transfer operations');
  table(doc, [
    { label: 'Op', w: 0.5, get: o => `#${o.id}` },
    { label: 'Role', w: 0.8, get: o => o.role },
    { label: 'Counterpart ship', w: 1.7, get: o => o.counterpart },
    { label: 'Location', w: 1.7, get: o => o.location_name || (o.rendezvous_lat != null ? `${nf(o.rendezvous_lat, 3)}° N, ${nf(o.rendezvous_lng, 3)}° E` : 'Midpoint') },
    { label: 'Cargo', w: 1.4, get: o => [o.cargo_type, o.cargo_volume_mt ? `${nf(o.cargo_volume_mt, 0)} MT` : ''].filter(Boolean).join(', ') },
    { label: 'Status', w: 0.9, get: o => o.status },
    { label: 'Created (MYT)', w: 1.3, get: o => myt(o.created_at, false) },
  ], r.ops, { empty: 'No STS operations in this period.' });

  const ci = r.intensity;
  ensure(doc, ci.applicable ? 230 : 120);   // keep the figures and the A–E scale together
  section(doc, 'Carbon intensity (indicative CII)');
  if (ci.applicable) {
    kvGrid(doc, [
      ['Ship type line', ci.label], ['Capacity (DWT)', nf(ci.capacity, 0)], ['Rating year', `${ci.year} (Z = ${ci.z}%${ci.zYear !== ci.year ? `, ${ci.zYear} factor` : ''})`],
      ['Attained AER', `${nf(ci.attained, 3)} g CO2/dwt·nm`], ['Reference CII', `${nf(ci.reference, 3)}`], ['Required CII', `${nf(ci.required, 3)}`],
      ['Attained / required', nf(ci.ratio, 3)], ['Indicative rating', ci.rating], ['Basis', 'Voyage-derived CO2 and distance'],
    ]);
    ciiScale(doc, ci);
  } else {
    para(doc, ci.reason, { size: 9 });
    if (r.voy.distanceNm && r.vessel.deadweight_tonnage) para(doc, `For information: AER = ${nf(r.voy.co2Kg * 1000 / (r.vessel.deadweight_tonnage * r.voy.distanceNm), 3)} g CO2/dwt·nm and ${nf(r.voy.co2PerNm, 1)} kg CO2 per nautical mile on logged voyages.`, { size: 8.5, color: C.muted });
  }

  section(doc, 'Recommendations to reduce greenhouse gas emissions', 'Measures derived from this ship\'s own figures for the period.');
  if (!r.recommendations.length) para(doc, 'No specific measures identified from the data in this period.', { size: 9 });
  r.recommendations.forEach((rec, i) => {
    doc.font('Helvetica').fontSize(8.8);
    const h = doc.heightOfString(rec.body, { width: doc.W - 24, lineGap: 1.5 }) + 16;
    ensure(doc, h + 6);
    const y = doc.y;
    doc.rect(M.left, y, 3, h - 4).fill(C.accent);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(C.navy).text(`${i + 1}. ${rec.title}`, M.left + 12, y, { width: doc.W - 24 });
    doc.font('Helvetica').fontSize(8.8).fillColor(C.body).text(rec.body, M.left + 12, y + 12, { width: doc.W - 24, lineGap: 1.5, align: 'justify' });
    doc.y = y + h + 2;
  });

  section(doc, 'Data quality notes');
  r.flags.forEach(f => para(doc, `•  ${f}`, { size: 8.5, after: 3 }));
  if (!r.flags.length) para(doc, 'No gaps found in the ship particulars or activity data for this period.', { size: 8.5 });

  methodology(doc);

  section(doc, 'Declaration', 'We confirm that the data in this report was recorded in SmartNautica for the period stated and, to the best of our knowledge, is complete and accurate.');
  signatureBlock(doc, 'Prepared by: Company / DOC holder', 'Verified by: Flag State Administration / RO');

  footers(doc, { id, generated });
  doc.end();
  return id;
}

// ── Fleet report ──────────────────────────────────────────────────────────────
function fleetPdf(f, out, by) {
  _sec = 0;
  const p = f.period, T = f.totals;
  const id = `SN-FER-${p.from.replace(/-/g, '')}-${p.to.replace(/-/g, '')}`;
  const generated = myt(new Date());
  const doc = createDoc({ title: `Fleet emission report ${p.from} to ${p.to}`, subject: 'Fleet CO2 emission report', running: `Fleet emission report  |  ${T.vessels} ships  |  ${p.from} to ${p.to}` });
  doc.pipe(out);

  coverBand(doc, 'Fleet Fuel Oil Consumption and CO2 Emission Report',
    'Fleet-wide summary for the flag State Administration and national greenhouse gas planning: emissions by ship and fuel, carbon intensity and reduction measures.',
    [['Report no.', id], ['Reporting period', `${p.from} to ${p.to}`], ['Generated', `${generated} MYT`]]);

  metaTable(doc, [
    ['Reporting period', `${ymdHuman(p.from)} to ${ymdHuman(p.to)} (${p.days} days)`],
    ['Ships covered', `${T.vessels} registered ships, ${T.reporting} with declared records`],
    ['Prepared by', `${by.full_name || by.username} (SmartNautica administrator)`],
    ['Data fingerprint (SHA-256)', fingerprint({ id, T, ids: f.vessels.map(r => [r.vessel.id, r.dec.count, r.voy.count]) }).slice(0, 48), true],
  ]);

  section(doc, 'Fleet summary');
  statBoxes(doc, [
    { label: 'Declared CO2', value: t(T.declaredCo2Kg), unit: `t from ${T.records} records`, color: C.accent },
    { label: 'Voyage-derived CO2', value: t(T.voyageCo2Kg), unit: `t over ${nf(T.distanceNm, 0)} nm`, color: C.bar2 },
    { label: 'CO2 avoided', value: t(T.avoidedKg), unit: 't (idling + just-in-time)', color: C.green },
    { label: 'STS operations', value: String(T.ops), unit: 'in the period' },
  ]);
  statBoxes(doc, [
    { label: 'Fuel declared', value: t(T.declaredFuelKg), unit: 't fuel oil' },
    { label: 'Fuel, voyage estimate', value: t(T.voyageFuelKg), unit: 't fuel oil' },
    { label: 'Ships reporting', value: `${T.reporting} / ${T.vessels}`, unit: 'with declared records', color: T.reporting < T.vessels ? C.amber : C.green },
    { label: 'CII rated D or E', value: String(f.ratings.D + f.ratings.E), unit: `of ${T.vessels - f.ratings.na} rated ships`, color: f.ratings.D + f.ratings.E ? C.red : C.green },
  ]);

  section(doc, 'Emissions by ship', 'Every registered ship, sorted by the larger of its declared or voyage-derived CO2.');
  const sorted = f.vessels.slice().sort((a, b) => Math.max(b.dec.co2Kg, b.voy.co2Kg) - Math.max(a.dec.co2Kg, a.voy.co2Kg));
  table(doc, [
    { label: 'Ship', w: 1.9, get: r => r.vessel.name },
    { label: 'IMO', w: 1, get: r => String(r.vessel.imo_number).replace(/\D/g, '') },
    { label: 'Type', w: 1.2, get: r => r.vessel.vessel_type },
    { label: 'Fuel', w: 0.6, get: r => r.vessel.fuel_type },
    { label: 'Declared CO2 (t)', w: 1, align: 'right', get: r => t(r.dec.co2Kg) },
    { label: 'Voyage CO2 (t)', w: 1, align: 'right', get: r => t(r.voy.co2Kg) },
    { label: 'Distance (nm)', w: 0.9, align: 'right', get: r => nf(r.voy.distanceNm, 0) },
    { label: 'Avoided (t)', w: 0.9, align: 'right', get: r => t(r.avoidedKg) },
    { label: 'CII', w: 0.5, align: 'center', get: r => r.__total ? '' : r.intensity.applicable ? r.intensity.rating : 'n/a', color: r => r.intensity.applicable ? RATING_COLOR[r.intensity.rating] : C.faint },
  ], sorted.concat([{ __total: true, vessel: { name: 'Fleet total', imo_number: '', vessel_type: '', fuel_type: '' }, dec: { co2Kg: T.declaredCo2Kg }, voy: { co2Kg: T.voyageCo2Kg, distanceNm: T.distanceNm }, avoidedKg: T.avoidedKg, intensity: { applicable: false } }]), { size: 7.4 });

  section(doc, 'Emissions by fuel type');
  table(doc, [
    { label: 'Fuel type', w: 2.4, get: x => x.label },
    { label: 'Cf', w: 0.7, align: 'right', get: x => nf(x.cf, 3) },
    { label: 'Ships', w: 0.6, align: 'right', get: x => x.vessels },
    { label: 'Fuel, all sources (t)', w: 1.3, align: 'right', get: x => t(x.fuelKg) },
    { label: 'CO2, all sources (t)', w: 1.3, align: 'right', get: x => t(x.co2Kg) },
  ], f.byFuel);
  para(doc, 'All sources = declared records plus voyage-derived estimates; use as a planning indicator, not a compliance total.', { size: 7.8, color: C.muted });

  section(doc, 'Largest emitters');
  hBars(doc, sorted.filter(r => r.dec.co2Kg + r.voy.co2Kg > 0).slice(0, 10).map(r => ({ label: r.vessel.name, value: Math.max(r.dec.co2Kg, r.voy.co2Kg) / 1000 })), 't');

  section(doc, 'Indicative CII rating distribution');
  hBars(doc, ['A', 'B', 'C', 'D', 'E'].map(k => ({ label: `Rating ${k}`, value: f.ratings[k], color: RATING_COLOR[k] })).concat([{ label: 'Not rated (n/a)', value: f.ratings.na, color: C.bar2 }]), 'ships');

  section(doc, 'Fleet recommendations');
  const silent = f.vessels.filter(r => !r.dec.count).map(r => r.vessel.name);
  const de = f.vessels.filter(r => r.intensity.applicable && 'DE'.includes(r.intensity.rating)).map(r => `${r.vessel.name} (${r.intensity.rating})`);
  const hfo = f.vessels.filter(r => r.vessel.fuel_type === 'HFO').length;
  const fast = f.vessels.filter(r => r.voy.avgSpeed && r.voy.avgSpeed / (r.vessel.max_speed_knots || 14) > 0.75);
  const fastSave = fast.reduce((s, r) => s + r.voy.co2Kg * 0.19, 0);
  const recs = [];
  if (silent.length) recs.push(['Close the reporting gap', `${silent.length} of ${T.vessels} ships declared no fuel records in the period: ${silent.join(', ')}. Require monthly declarations so statutory totals do not rely on estimates.`]);
  if (de.length) recs.push(['Corrective action plans', `Indicatively rated D or E: ${de.join(', ')}. Under MARPOL Annex VI Reg. 28 these ships may need a corrective action plan in SEEMP Part III.`]);
  if (fast.length) recs.push(['Slow steaming', `${fast.length} ship${fast.length > 1 ? 's' : ''} averaged above 75% of maximum speed. A 10% speed reduction would have avoided about ${t(fastSave)} t CO2 on the logged voyages.`]);
  recs.push(['Just-in-time STS rendezvous', `Speed-matched arrivals avoided ${t(f.vessels.reduce((s, r) => s + r.voy.jitCo2Kg, 0))} t CO2 in the period. Extend the practice to all STS meetings to remove waiting at anchor.`]);
  if (hfo) recs.push(['Fuel transition', `${hfo} ship${hfo > 1 ? 's burn' : ' burns'} HFO. Trial drop-in biofuel blends and record each fuel separately so reductions can be verified against the Cf values in section 7.`]);
  recs.forEach(([title, body], i) => {
    doc.font('Helvetica').fontSize(8.8);
    const h = doc.heightOfString(body, { width: doc.W - 24, lineGap: 1.5 }) + 16;
    ensure(doc, h + 6);
    const y = doc.y;
    doc.rect(M.left, y, 3, h - 4).fill(C.accent);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(C.navy).text(`${i + 1}. ${title}`, M.left + 12, y, { width: doc.W - 24 });
    doc.font('Helvetica').fontSize(8.8).fillColor(C.body).text(body, M.left + 12, y + 12, { width: doc.W - 24, lineGap: 1.5, align: 'justify' });
    doc.y = y + h + 2;
  });

  methodology(doc, 'Per-ship detail, including declared records, voyage logs and STS operations, is in the individual ship reports (reference SN-ER-<IMO>-<period>).');

  section(doc, 'Declaration', 'We confirm that the data in this report was recorded in SmartNautica for the period stated and, to the best of our knowledge, is complete and accurate.');
  signatureBlock(doc, 'Prepared by: Company / fleet manager', 'Received by: Flag State Administration');

  footers(doc, { id, generated });
  doc.end();
  return id;
}

module.exports = { vesselPdf, fleetPdf };
