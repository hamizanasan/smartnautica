'use strict';
// One set of human-readable names for stored status codes, used by every page, the PDFs and the map script
const { PHASES } = require('./rendezvousService');

const VESSEL = {
  idle: 'Idle', underway: 'Under way', active: 'Active', anchored: 'Anchored',
  sts_operation: 'In STS operation', maintenance: 'Maintenance',
};
// Sprite icon for each vessel status (views/partials/icons.ejs); public/js/app.js keeps the same map
const VESSEL_ICON = {
  idle: 'vs-idle', underway: 'vs-underway', active: 'vs-active', anchored: 'vs-anchored',
  sts_operation: 'vs-sts', maintenance: 'vs-maintenance',
};
const OPERATION = {
  pending: 'Pending', active: 'Active', suspended: 'On hold', completed: 'Completed', cancelled: 'Cancelled',
};

const tidy = s => String(s || '').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());

const vessel = s => VESSEL[s] || tidy(s);
// An operation an admin has stopped reads "Stopped"; one suspended without a stop order reads "On hold"
const operation = (status, pausedAt) => (pausedAt != null ? 'Stopped' : OPERATION[status] || tidy(status));
const phase = id => {
  if (!id || id === 'idle') return 'Not planned';
  if (id === 'complete') return 'Complete';
  const p = PHASES.find(x => x.id === id);
  return p ? p.label : tidy(id);
};

module.exports = { VESSEL, VESSEL_ICON, OPERATION, vessel, operation, phase };
