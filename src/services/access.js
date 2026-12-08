'use strict';
// Who may see and who may command an STS operation or a vessel.
// Captains own vessels, crew are assigned to one vessel, admins oversee everything.
const db = require('../models/database');

const OPEN_STATUSES = ['pending', 'active', 'suspended'];

// Vessels the user acts for; null means every vessel (admin)
function vesselIdsFor(userId, role) {
  if (role === 'admin') return null;
  if (role === 'captain') return db.prepare('SELECT id FROM vessels WHERE owner_id = ?').all(userId).map(v => v.id);
  const u = db.prepare('SELECT vessel_id FROM users WHERE id = ?').get(userId);
  return u && u.vessel_id ? [u.vessel_id] : [];
}

// SQL fragment limiting `column` to the user's vessels, with its parameters
function vesselFilter(column, userId, role) {
  const ids = vesselIdsFor(userId, role);
  if (ids === null) return { sql: '1 = 1', params: [] };
  if (!ids.length) return { sql: '0 = 1', params: [] };
  return { sql: `${column} IN (${ids.map(() => '?').join(',')})`, params: ids };
}

// 'admin' | 'master' (captain of one of the two vessels) | 'crew' (assigned to one) | null
function opRole(op, userId, role) {
  if (!op) return null;
  if (role === 'admin') return 'admin';
  const ids = vesselIdsFor(userId, role);
  const mine = [op.initiator_vessel_id, op.partner_vessel_id].some(id => id != null && ids.includes(id));
  if (!mine) return null;
  return role === 'captain' ? 'master' : 'crew';
}

// Vessels whose detail page the user may open; null means every vessel (admin). Their own vessels, plus any
// vessel that has shared an STS operation with one of them (the partner, whatever the operation's status),
// so a master and their crew can look up the ship they transfer with.
function viewableVesselIds(userId, role) {
  const ids = vesselIdsFor(userId, role);
  if (ids === null) return null;
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  const partners = db.prepare(`
    SELECT partner_vessel_id AS id FROM sts_operations WHERE initiator_vessel_id IN (${marks}) AND partner_vessel_id IS NOT NULL
    UNION SELECT initiator_vessel_id FROM sts_operations WHERE partner_vessel_id IN (${marks})`).all(...ids, ...ids).map(r => r.id);
  return [...new Set([...ids, ...partners])];
}
function canViewVessel(vesselId, userId, role) {
  const ids = viewableVesselIds(userId, role);
  return ids === null || ids.includes(Number(vesselId));
}

const canView = r => r !== null;
const canCommand = r => r === 'admin' || r === 'master';

// First open operation (other than `exceptOpId`) that the vessel is part of
function openOperationOf(vesselId, exceptOpId = 0) {
  return db.prepare(`SELECT id, status FROM sts_operations
    WHERE (initiator_vessel_id = ? OR partner_vessel_id = ?) AND id != ?
      AND status IN (${OPEN_STATUSES.map(() => '?').join(',')})
    ORDER BY id LIMIT 1`).get(vesselId, vesselId, exceptOpId, ...OPEN_STATUSES);
}

module.exports = { OPEN_STATUSES, vesselIdsFor, vesselFilter, viewableVesselIds, canViewVessel, opRole, canView, canCommand, openOperationOf };
