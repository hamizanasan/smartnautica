'use strict';
const db = require('../models/database');
const report = require('../services/emissionReport');
const pdf = require('../services/reportPdf');

const logStmt = db.prepare('INSERT INTO report_log (report_no, kind, vessel_id, period_from, period_to, user_id) VALUES (?,?,?,?,?,?)');
const slug = s => String(s).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');

function sendPdf(res, filename, inline) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
}

const reportController = {
  index(req, res) {
    const period = report.parsePeriod(req.query);
    const fleet = report.fleetReport(period);
    const log = db.prepare(`SELECT l.*, u.username, v.name AS vessel_name FROM report_log l
      JOIN users u ON u.id = l.user_id LEFT JOIN vessels v ON v.id = l.vessel_id ORDER BY l.id DESC LIMIT 8`).all();
    res.render('reports/index', {
      title: 'Emission Reports — SmartNautica',
      activePage: 'reports',
      fleet, period, log,
      query: String(req.query.q || '').trim(),
      user: res.locals.user
    });
  },

  vessel(req, res) {
    const period = report.parsePeriod(req.query);
    const r = report.vesselReport(Number(req.params.id), period);
    if (!r) return res.status(404).render('error', { title: 'Not found — SmartNautica', statusCode: 404, message: 'That vessel is not registered.', user: res.locals.user });
    sendPdf(res, `SmartNautica_Emission_Report_${slug(r.vessel.name)}_${period.from}_${period.to}.pdf`, req.query.inline === '1');
    const no = pdf.vesselPdf(r, res, res.locals.user);
    logStmt.run(no, 'vessel', r.vessel.id, period.from, period.to, res.locals.user.id);
  },

  fleet(req, res) {
    const period = report.parsePeriod(req.query);
    const f = report.fleetReport(period);
    sendPdf(res, `SmartNautica_Fleet_Emission_Report_${period.from}_${period.to}.pdf`, req.query.inline === '1');
    const no = pdf.fleetPdf(f, res, res.locals.user);
    logStmt.run(no, 'fleet', null, period.from, period.to, res.locals.user.id);
  }
};

module.exports = reportController;
