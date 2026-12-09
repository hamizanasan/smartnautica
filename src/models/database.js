'use strict';
const Database = require('better-sqlite3');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BUNDLED_DB = path.join(__dirname, '../../smartnautica.db');

// Where the database is opened. SN_DB_PATH lets the test suite run against its own throwaway database.
// On Railway with a volume attached (Railway sets RAILWAY_VOLUME_MOUNT_PATH), the database lives on the volume,
// so it survives restarts and redeploys; the committed database is copied there the first time only.
// On Vercel the deployed code is read-only and only /tmp is writable, so the committed database is copied
// there when an instance starts. Changes last only as long as that instance: a demo, not lasting storage.
function dbPath() {
  if (process.env.SN_DB_PATH) return process.env.SN_DB_PATH;
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
    const onVolume = path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'smartnautica.db');
    if (!fs.existsSync(onVolume)) {
      fs.copyFileSync(BUNDLED_DB, onVolume);
      console.log(`[db] first start on this volume: copied the committed database to ${onVolume}`);
    }
    return onVolume;
  }
  if (!process.env.VERCEL) return BUNDLED_DB;
  const tmp = path.join(os.tmpdir(), 'smartnautica.db');   // /tmp on Vercel
  if (!fs.existsSync(tmp)) fs.copyFileSync(BUNDLED_DB, tmp);
  return tmp;
}

const db = new Database(dbPath());
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    username   TEXT    NOT NULL UNIQUE,
    email      TEXT    NOT NULL UNIQUE,
    password   TEXT    NOT NULL,
    role       TEXT    NOT NULL CHECK(role IN ('captain','crew','admin')),
    full_name  TEXT,
    company    TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS vessels (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id            INTEGER NOT NULL REFERENCES users(id),
    imo_number          TEXT    NOT NULL UNIQUE,
    name                TEXT    NOT NULL,
    mmsi                TEXT,
    call_sign           TEXT,
    vessel_type         TEXT    NOT NULL,
    flag_state          TEXT,
    owner_company       TEXT,
    year_built          INTEGER,
    gross_tonnage       REAL,
    deadweight_tonnage  REAL,
    engine_power_kw     REAL    NOT NULL DEFAULT 10000,
    max_speed_knots     REAL    NOT NULL DEFAULT 14.0,
    fuel_type           TEXT    NOT NULL DEFAULT 'HFO' CHECK(fuel_type IN ('HFO','MDO','MGO')),
    sfoc                REAL    NOT NULL DEFAULT 0.18,
    home_port           TEXT,
    status              TEXT    NOT NULL DEFAULT 'idle'
                        CHECK(status IN ('idle','underway','sts_operation','anchored','active','maintenance')),
    current_lat         REAL,
    current_lng         REAL,
    current_speed_knots REAL    DEFAULT 0,
    current_heading     REAL    DEFAULT 0,
    created_at          DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS sts_locations (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    name             TEXT    NOT NULL,
    coordinates_lat  REAL    NOT NULL,
    coordinates_lng  REAL    NOT NULL,
    region           TEXT,
    zone_type        TEXT    DEFAULT 'offshore',
    depth_m          REAL    DEFAULT 50,
    congestion_level TEXT    DEFAULT 'low' CHECK(congestion_level IN ('low','medium','high')),
    weather_index    REAL    DEFAULT 1.0,
    is_active        INTEGER DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS sts_operations (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    initiator_vessel_id INTEGER NOT NULL REFERENCES vessels(id),
    partner_vessel_id   INTEGER          REFERENCES vessels(id),
    location_id         INTEGER          REFERENCES sts_locations(id),
    rendezvous_lat      REAL,
    rendezvous_lng      REAL,
    cargo_type          TEXT,
    cargo_volume_mt     REAL,
    status              TEXT    NOT NULL DEFAULT 'pending'
                        CHECK(status IN ('pending','active','completed','suspended','cancelled')),
    start_time          DATETIME,
    end_time            DATETIME,
    notes               TEXT,
    created_at          DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS route_optimizations (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id          INTEGER NOT NULL REFERENCES sts_operations(id),
    vessel_id             INTEGER NOT NULL REFERENCES vessels(id),
    origin_lat            REAL,
    origin_lng            REAL,
    destination_lat       REAL,
    destination_lng       REAL,
    original_distance_nm  REAL,
    optimized_distance_nm REAL,
    estimated_travel_hours REAL,
    eta_datetime          DATETIME,
    weather_conditions    TEXT,
    fuel_efficiency_score REAL,
    route_waypoints       TEXT,
    created_at            DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS emission_metrics (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    vessel_id        INTEGER NOT NULL REFERENCES vessels(id),
    operation_id     INTEGER          REFERENCES sts_operations(id),
    engine_power_kw  REAL    NOT NULL,
    operating_hours  REAL    NOT NULL,
    fuel_consumed_kg REAL    NOT NULL,
    emission_factor  REAL    NOT NULL,
    scf              REAL    NOT NULL DEFAULT 0.02,
    wcf              REAL    NOT NULL DEFAULT 0.01,
    base_co2_kg      REAL    NOT NULL,
    adjusted_co2_kg  REAL    NOT NULL,
    co2_saved_kg     REAL    DEFAULT 0,
    idling_hours     REAL    DEFAULT 0,
    idling_co2_kg    REAL    DEFAULT 0,
    calculated_at    DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS weather_logs (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id       INTEGER REFERENCES sts_operations(id),
    latitude           REAL    NOT NULL,
    longitude          REAL    NOT NULL,
    wind_speed_knots   REAL,
    wave_height_m      REAL,
    visibility_nm      REAL,
    storm_alert        INTEGER DEFAULT 0,
    storm_proximity_nm REAL,
    weather_condition  TEXT,
    sea_state          INTEGER,
    logged_at          DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    type       TEXT    NOT NULL,
    title      TEXT    NOT NULL,
    message    TEXT    NOT NULL,
    is_read    INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  INSERT OR IGNORE INTO sts_locations (id, name, coordinates_lat, coordinates_lng, region, zone_type, depth_m, congestion_level)
  VALUES
    (1, 'Labuan Offshore Zone A',    5.2200,  115.1300, 'Labuan, Malaysia',          'offshore',      48, 'medium'),
    (2, 'Labuan Offshore Zone B',    5.4000,  115.1000, 'Labuan, Malaysia',          'offshore',      52, 'low'),
    (3, 'South China Sea Waypoint',  6.1500,  115.8000, 'Sabah, Malaysia',           'open_sea',      80, 'low'),
    (4, 'Brunei Bay STS Zone',       5.0500,  115.3000, 'Brunei Bay (Lawas side)',   'sheltered',     35, 'medium'),
    (5, 'Sabah Offshore Terminal',   5.9804,  116.0735, 'Kota Kinabalu, Sabah',      'port_vicinity', 40, 'high'),
    (6, 'Darvel Bay STS Zone',       4.8500,  118.4500, 'Lahad Datu, Sabah',         'sheltered',     45, 'low'),
    (7, 'Johor East OPL Anchorage',  1.4500,  104.5000, 'Johor, Malaysia',           'offshore',      30, 'high'),
    (8, 'Strait of Malacca Zone',    2.9500,  101.1000, 'Port Klang, Selangor',      'narrow_channel',30, 'medium');
`);

// ── Rendezvous orchestration columns migration ────────────────────────────────
const _cols = db.prepare('PRAGMA table_info(sts_operations)').all().map(c => c.name);
if (!_cols.includes('rdv_phase')) {
  [
    "ALTER TABLE sts_operations ADD COLUMN rdv_phase TEXT DEFAULT 'idle'",
    'ALTER TABLE sts_operations ADD COLUMN rdv_phase_started DATETIME',
    'ALTER TABLE sts_operations ADD COLUMN rdv_calc_lat REAL',
    'ALTER TABLE sts_operations ADD COLUMN rdv_calc_lng REAL',
    'ALTER TABLE sts_operations ADD COLUMN rdv_eta_min INTEGER',
    'ALTER TABLE sts_operations ADD COLUMN rdv_heading_a REAL',
    'ALTER TABLE sts_operations ADD COLUMN rdv_heading_b REAL',
    'ALTER TABLE sts_operations ADD COLUMN rdv_dist_nm REAL',
    'ALTER TABLE sts_operations ADD COLUMN rdv_a_start_lat REAL',
    'ALTER TABLE sts_operations ADD COLUMN rdv_a_start_lng REAL',
    'ALTER TABLE sts_operations ADD COLUMN rdv_b_start_lat REAL',
    'ALTER TABLE sts_operations ADD COLUMN rdv_b_start_lng REAL',
  ].forEach(sql => db.exec(sql));
}

// ── Admin stop / resume of a running rendezvous ───────────────────────────────
const _opCols = db.prepare('PRAGMA table_info(sts_operations)').all().map(c => c.name);
[
  ['paused_at', 'INTEGER'],          // epoch ms when an admin stopped it; NULL while running
  ['paused_status', 'TEXT'],         // status to restore on resume
  ['pause_reason', 'TEXT'],
].forEach(([name, type]) => {
  if (!_opCols.includes(name)) db.exec(`ALTER TABLE sts_operations ADD COLUMN ${name} ${type}`);
});

// ── Stop orders: every admin stop with its mandatory reason, and each master's acknowledgement
db.exec(`
  CREATE TABLE IF NOT EXISTS op_stops (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id INTEGER NOT NULL REFERENCES sts_operations(id),
    reason       TEXT    NOT NULL,
    phase        TEXT,
    stopped_by   INTEGER REFERENCES users(id),
    stopped_at   INTEGER NOT NULL,              -- epoch ms, equals sts_operations.paused_at
    resumed_by   INTEGER REFERENCES users(id),
    resumed_at   INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_op_stops_op ON op_stops(operation_id, resumed_at);
  CREATE TABLE IF NOT EXISTS op_stop_acks (
    stop_id         INTEGER NOT NULL REFERENCES op_stops(id),
    user_id         INTEGER NOT NULL REFERENCES users(id),
    acknowledged_at INTEGER NOT NULL,           -- epoch ms
    PRIMARY KEY (stop_id, user_id)
  );
`);
// A stop made before stop orders existed gets its record, so its masters are still asked to acknowledge
db.exec(`INSERT INTO op_stops (operation_id, reason, phase, stopped_at)
  SELECT id, COALESCE(NULLIF(TRIM(pause_reason), ''), 'No reason was recorded for this stop.'), rdv_phase, paused_at
  FROM sts_operations o WHERE paused_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM op_stops s WHERE s.operation_id = o.id AND s.resumed_at IS NULL)`);

// ── Partner consent: the partner master accepts before the rendezvous sails ───
if (!_opCols.includes('partner_accepted_at')) {
  db.exec('ALTER TABLE sts_operations ADD COLUMN partner_accepted_at INTEGER');
  // Operations created before consent existed count as accepted
  db.exec("UPDATE sts_operations SET partner_accepted_at = CAST(strftime('%s', created_at) AS INTEGER) * 1000 WHERE partner_vessel_id IS NOT NULL");
}

// ── Crew are assigned to the vessel they serve on ─────────────────────────────
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'vessel_id')) {
  db.exec('ALTER TABLE users ADD COLUMN vessel_id INTEGER REFERENCES vessels(id)');
}

// ── Profile details and per-user settings ─────────────────────────────────────
const _userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
[
  ['job_title', 'TEXT'],
  ['phone', 'TEXT'],
  ['country', 'TEXT'],
  ['bio', 'TEXT'],
  ['pref_toasts', 'INTEGER DEFAULT 1'],        // slide-up notification pop-ups
  ["pref_motion", "TEXT DEFAULT 'full'"],      // full | reduced page animations
  ["pref_landing", "TEXT DEFAULT 'dashboard'"],// page shown after sign-in
  ['last_login_at', 'DATETIME'],
].forEach(([name, type]) => {
  if (!_userCols.includes(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${type}`);
});

// ── Audit trail of generated emission reports ─────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS report_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    report_no   TEXT    NOT NULL,
    kind        TEXT    NOT NULL CHECK(kind IN ('vessel','fleet')),
    vessel_id   INTEGER REFERENCES vessels(id),
    period_from TEXT    NOT NULL,
    period_to   TEXT    NOT NULL,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// ── Enquiries from the About Us page: feedback and questions about the system ──
db.exec(`
  CREATE TABLE IF NOT EXISTS enquiries (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    email      TEXT    NOT NULL,
    message    TEXT    NOT NULL,
    user_id    INTEGER REFERENCES users(id),   -- NULL when sent by a signed-out visitor
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);
// Set when an admin first opens the enquiry inbox with this enquiry in it
if (!db.prepare('PRAGMA table_info(enquiries)').all().some(c => c.name === 'read_at')) {
  db.exec('ALTER TABLE enquiries ADD COLUMN read_at DATETIME');
}

// ── Phase checklists shared by both masters, one row per ticked item ─────────
db.exec(`
  CREATE TABLE IF NOT EXISTS sts_checklist (
    operation_id INTEGER NOT NULL REFERENCES sts_operations(id),
    phase        TEXT    NOT NULL,
    item         INTEGER NOT NULL,
    checked_by   INTEGER NOT NULL REFERENCES users(id),
    checked_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (operation_id, phase, item)
  );
`);

// ── Sea routing: per-vessel legs and simulated weather hazards ────────────────
const _routeCols = db.prepare('PRAGMA table_info(route_optimizations)').all().map(c => c.name);
[
  ['route_kind', 'TEXT'],            // preview | planned | alternative; NULL for legacy rows
  ['is_active', 'INTEGER DEFAULT 1'],
  ['speed_kn', 'REAL'],
  ['max_risk', 'REAL'],
  ['depart_ms', 'INTEGER'],
  ['arrive_ms', 'INTEGER'],
  ['jit_fuel_saved_kg', 'REAL'],
  ['hazard_note', 'TEXT'],
].forEach(([name, type]) => {
  if (!_routeCols.includes(name)) db.exec(`ALTER TABLE route_optimizations ADD COLUMN ${name} ${type}`);
});

db.exec(`
  CREATE TABLE IF NOT EXISTS weather_hazards (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id   INTEGER REFERENCES sts_operations(id),
    kind           TEXT    NOT NULL CHECK(kind IN ('typhoon','storm')),
    name           TEXT    NOT NULL,
    center_lat     REAL    NOT NULL,
    center_lng     REAL    NOT NULL,
    core_radius_nm REAL    NOT NULL,
    gale_radius_nm REAL    NOT NULL,
    max_wind_kn    REAL,
    max_wave_m     REAL,
    simulated      INTEGER DEFAULT 1,
    active         INTEGER DEFAULT 1,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// ── Vessel status duration tracking ───────────────────────────────────────────
const _vesselCols = db.prepare('PRAGMA table_info(vessels)').all().map(c => c.name);
if (!_vesselCols.includes('status_since')) {
  db.exec('ALTER TABLE vessels ADD COLUMN status_since DATETIME');
  // Earlier status history was never recorded, so the clock starts at migration
  db.exec('UPDATE vessels SET status_since = CURRENT_TIMESTAMP');
}
db.exec(`
  CREATE TRIGGER IF NOT EXISTS vessels_status_since
  AFTER UPDATE OF status ON vessels
  WHEN OLD.status IS NOT NEW.status
  BEGIN
    UPDATE vessels SET status_since = CURRENT_TIMESTAMP WHERE id = NEW.id;
  END;
`);

// A vessel is only "in an STS operation" while one is open; release any left behind by older builds
db.exec(`
  UPDATE vessels SET status = 'idle', current_speed_knots = 0
  WHERE status = 'sts_operation' AND NOT EXISTS (
    SELECT 1 FROM sts_operations s
    WHERE (s.initiator_vessel_id = vessels.id OR s.partner_vessel_id = vessels.id)
      AND s.status IN ('pending', 'active', 'suspended'))
`);

// ── Typhoon exclusion zones (see services/stormAvoidance.js) ─────────────────
// exclusion_radius_nm is the hard limit no route may enter; placement and target_role record how a master
// defined the zone for testing (on the path, beside it, or at a typed position, relative to vessel A or B)
const _hazCols = db.prepare('PRAGMA table_info(weather_hazards)').all().map(c => c.name);
[
  ['exclusion_radius_nm', 'REAL'],
  ['placement', 'TEXT'],             // on_path | near_path | custom; NULL for the older automatic storms
  ['target_role', 'TEXT'],           // A | B
  ['created_by', 'INTEGER REFERENCES users(id)'],
  // A typhoon entered from an advisory (services/typhoonMargin.js). When r34_nm is set, the exclusion area is
  // the margin rule along the forecast track and exclusion_radius_nm holds its fixed radius, for display.
  ['r34_nm', 'REAL'],                // radius of 34-knot winds
  ['motion_deg', 'REAL'],            // storm moving towards, degrees true
  ['motion_kn', 'REAL'],             // storm speed of advance; 0 = stationary
  ['horizon_h', 'REAL'],             // forecast hours to keep clear of
].forEach(([name, type]) => {
  if (!_hazCols.includes(name)) db.exec(`ALTER TABLE weather_hazards ADD COLUMN ${name} ${type}`);
});
// Why the STS plan cannot be made (no route stays outside the zones); cleared when a plan succeeds
if (!db.prepare('PRAGMA table_info(sts_operations)').all().some(c => c.name === 'plan_blocked_reason')) {
  db.exec('ALTER TABLE sts_operations ADD COLUMN plan_blocked_reason TEXT');
  db.exec('ALTER TABLE sts_operations ADD COLUMN plan_blocked_at INTEGER');
}

// The older automatic storms belong to the session that created them; a restart starts with clear skies.
// Zones a master defined stay, because the planned routes were made around them.
db.exec('UPDATE weather_hazards SET active = 0 WHERE simulated = 1 AND active = 1 AND placement IS NULL');

// ── STS stage gate (see services/stageGate.js) ───────────────────────────────
// Required inputs typed for the current stage, shared by both masters; and the record of each completed stage
db.exec(`
  CREATE TABLE IF NOT EXISTS sts_stage_inputs (
    operation_id INTEGER NOT NULL REFERENCES sts_operations(id),
    phase        TEXT    NOT NULL,
    field        TEXT    NOT NULL,
    value        TEXT    NOT NULL,
    entered_by   INTEGER NOT NULL REFERENCES users(id),
    entered_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (operation_id, phase, field)
  );
  CREATE TABLE IF NOT EXISTS sts_stage_log (
    operation_id INTEGER NOT NULL REFERENCES sts_operations(id),
    phase        TEXT    NOT NULL,
    outputs      TEXT    NOT NULL,           -- JSON: inputs, checklist sign-offs, weather check, timings
    completed_by INTEGER REFERENCES users(id),
    completed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (operation_id, phase)
  );
`);
// Operations already past a stage when stage logging arrived: their earlier stages count as done
const STAGES = ['pre_approach', 'approach', 'mooring', 'transfer', 'departure'];
STAGES.forEach((phase, i) => {
  const later = STAGES.slice(i + 1).concat('complete').map(p => `'${p}'`).join(',');
  db.prepare(`INSERT OR IGNORE INTO sts_stage_log (operation_id, phase, outputs, completed_at)
    SELECT id, ?, '{"legacy":true}', COALESCE(rdv_phase_started, CURRENT_TIMESTAMP) FROM sts_operations WHERE rdv_phase IN (${later})`).run(phase);
});
// The database itself refuses a stage change that skips a stage, or leaves a stage with no recorded completion,
// so no page, script or hand-made request can move an operation past its gate
db.exec(`
  CREATE TRIGGER IF NOT EXISTS sts_stage_gate
  BEFORE UPDATE OF rdv_phase ON sts_operations
  WHEN OLD.rdv_phase IN ('pre_approach','approach','mooring','transfer','departure') AND NEW.rdv_phase IS NOT OLD.rdv_phase
  BEGIN
    SELECT RAISE(ABORT, 'STAGE_GATE: stages advance one at a time')
      WHERE NEW.rdv_phase IS NOT (CASE OLD.rdv_phase WHEN 'pre_approach' THEN 'approach' WHEN 'approach' THEN 'mooring'
        WHEN 'mooring' THEN 'transfer' WHEN 'transfer' THEN 'departure' WHEN 'departure' THEN 'complete' END);
    SELECT RAISE(ABORT, 'STAGE_GATE: the current stage has no recorded completion')
      WHERE NOT EXISTS (SELECT 1 FROM sts_stage_log WHERE operation_id = OLD.id AND phase = OLD.rdv_phase);
  END;
`);

// ── Captain edits to vessel details: audit log, linked to the admins' notifications ──
// One row per confirmed edit: the fields changed with their before and after values, and the captain's
// details as they were at that moment (so a later profile change does not rewrite history). Append-only:
// the triggers refuse any UPDATE or DELETE. Each admin notification about the edit points at its row.
db.exec(`
  CREATE TABLE IF NOT EXISTS vessel_change_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    vessel_id   INTEGER NOT NULL REFERENCES vessels(id),
    changed_by  INTEGER NOT NULL REFERENCES users(id),
    vessel_name TEXT    NOT NULL,                -- after the change
    vessel_imo  TEXT    NOT NULL,                -- after the change
    changes     TEXT    NOT NULL,                -- JSON [{ field, label, from, to }]
    actor       TEXT    NOT NULL,                -- JSON { id, username, full_name, email, phone, company, job_title }
    ip          TEXT,
    user_agent  TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_vessel_change_log_vessel ON vessel_change_log(vessel_id, id);
  CREATE TRIGGER IF NOT EXISTS vessel_change_log_no_update BEFORE UPDATE ON vessel_change_log
  BEGIN SELECT RAISE(ABORT, 'AUDIT: vessel_change_log is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS vessel_change_log_no_delete BEFORE DELETE ON vessel_change_log
  BEGIN SELECT RAISE(ABORT, 'AUDIT: vessel_change_log is append-only'); END;
`);
if (!db.prepare('PRAGMA table_info(notifications)').all().some(c => c.name === 'vessel_change_id')) {
  db.exec('ALTER TABLE notifications ADD COLUMN vessel_change_id INTEGER REFERENCES vessel_change_log(id)');
}
// A captain's reviewed vessel edit waiting for confirmation (vesselEdit.stage / take). Kept on the server, not in
// the session cookie, so the one-time token is spent when used and cannot be replayed with an older cookie.
db.exec(`
  CREATE TABLE IF NOT EXISTS vessel_edit_pending (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vessel_id  INTEGER NOT NULL REFERENCES vessels(id) ON DELETE CASCADE,
    token      TEXT    NOT NULL,
    changes    TEXT    NOT NULL,                 -- JSON [{ field, label, from, to }]
    created_ms INTEGER NOT NULL,                 -- Date.now() when staged
    PRIMARY KEY (user_id, vessel_id)
  );
`);

// ── Crew roster: each crew member's rank, watches and duties on the vessel they serve on ──
// The vessel itself is users.vessel_id (one vessel per crew member); this row adds the shipboard detail.
// Hours are ship's time, 24 h, as "HH-HH" spans joined by commas ("04-08,16-20"; "18-24" runs to midnight).
//   sea_watch: the watch kept on passage or at anchor
//   sts_watch: the watch kept while an STS transfer is under way (cargo watches run 6 on, 6 off)
db.exec(`
  CREATE TABLE IF NOT EXISTS crew_roster (
    user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    department  TEXT    NOT NULL CHECK(department IN ('deck','engine','catering')),
    rank        TEXT    NOT NULL,
    sea_watch   TEXT    NOT NULL,
    sts_watch   TEXT    NOT NULL,
    sts_station TEXT    NOT NULL,
    duties      TEXT    NOT NULL DEFAULT '[]',   -- JSON array of short duty lines
    sort_order  INTEGER NOT NULL DEFAULT 0,      -- order of rank within the department
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

module.exports = db;
