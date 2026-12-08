'use strict';
const db = require('../src/models/database');
const bcrypt = require('bcryptjs');

console.log('Seeding SmartNautica demo data...');

// ── Users ────────────────────────────────────────────────────────────────────
const users = [
  { username: 'admin',      email: 'admin@smartnautica.com',   password: 'admin123',   role: 'admin',   full_name: 'System Administrator' },
  { username: 'capt_ali',   email: 'captain@smartnautica.com', password: 'captain123', role: 'captain', full_name: 'Captain Ali bin Hassan' },
  { username: 'crew_faiz',  email: 'crew@smartnautica.com',    password: 'crew123',    role: 'crew',    full_name: 'Faizal bin Othman' },
  { username: 'capt_siti',  email: 'siti@smartnautica.com',    password: 'captain123', role: 'captain', full_name: 'Captain Siti Aminah' },
  { username: 'capt_ungku', email: 'ungku@smartnautica.com',   password: 'captain123', role: 'captain', full_name: 'Captain Ungku' },
];

const insertUser = db.prepare(`
  INSERT OR IGNORE INTO users (username, email, password, role, full_name)
  VALUES (?, ?, ?, ?, ?)
`);

users.forEach(u => {
  const hash = bcrypt.hashSync(u.password, 10);
  const info = insertUser.run(u.username, u.email, hash, u.role, u.full_name);
  if (info.changes > 0) console.log(`  + User: ${u.username} (${u.role})`);
  else console.log(`  = Exists: ${u.username}`);
});

const captAli  = db.prepare('SELECT id FROM users WHERE email = ?').get('captain@smartnautica.com');
const captSiti = db.prepare('SELECT id FROM users WHERE email = ?').get('siti@smartnautica.com');
const captUngku = db.prepare('SELECT id FROM users WHERE email = ?').get('ungku@smartnautica.com');

// IMO number check digit: first six digits weighted 7..2, last digit of the sum
const imo = six => {
  const sum = [...six].reduce((s, d, i) => s + Number(d) * (7 - i), 0);
  return `IMO${six}${sum % 10}`;
};

// ── Vessels ──────────────────────────────────────────────────────────────────
const vessels = [
  {
    name: 'MV Labuan Pioneer',  imo_number: 'IMO9234567', mmsi: '533001001',
    call_sign: '9MLA', vessel_type: 'Tanker', flag_state: 'Malaysia',
    owner_company: 'MISC Berhad', year_built: 2015,
    gross_tonnage: 85000, deadweight_tonnage: 158000,
    engine_power_kw: 18000, max_speed_knots: 15.5, fuel_type: 'HFO', sfoc: 0.18,
    status: 'idle', current_lat: 5.2200, current_lng: 115.1300,
    current_speed_knots: 0, current_heading: 90, owner_id: captAli.id
  },
  {
    name: 'MT Kinabalu Star', imo_number: 'IMO9345678', mmsi: '533001002',
    call_sign: '9MKS', vessel_type: 'Tanker', flag_state: 'Malaysia',
    owner_company: 'Petronas Carigali', year_built: 2018,
    gross_tonnage: 155000, deadweight_tonnage: 320000,
    engine_power_kw: 26000, max_speed_knots: 16.0, fuel_type: 'HFO', sfoc: 0.18,
    status: 'underway', current_lat: 3.3000, current_lng: 112.9500,
    current_speed_knots: 12.5, current_heading: 185, owner_id: captAli.id
  },
  {
    name: 'MV Strait Navigator', imo_number: 'IMO9456789', mmsi: '563001001',
    call_sign: '9VSN', vessel_type: 'Bulk Carrier', flag_state: 'Singapore',
    owner_company: 'Pacific Carriers Ltd', year_built: 2012,
    gross_tonnage: 92000, deadweight_tonnage: 180000,
    engine_power_kw: 20000, max_speed_knots: 14.0, fuel_type: 'MDO', sfoc: 0.185,
    status: 'idle', current_lat: 1.4800, current_lng: 104.4500,
    current_speed_knots: 0, current_heading: 270, owner_id: captSiti.id
  },
  {
    name: 'MT Makassar Tide', imo_number: 'IMO9567890', mmsi: '525001001',
    call_sign: 'YBMT', vessel_type: 'Tanker', flag_state: 'Indonesia',
    owner_company: 'Pertamina Shipping', year_built: 2016,
    gross_tonnage: 78000, deadweight_tonnage: 145000,
    engine_power_kw: 16500, max_speed_knots: 15.0, fuel_type: 'HFO', sfoc: 0.18,
    status: 'active', current_lat: 4.7000, current_lng: 118.7500,
    current_speed_knots: 11.0, current_heading: 0, owner_id: captSiti.id
  },
  {
    name: 'MV Sulu Spirit', imo_number: 'IMO9678901', mmsi: '533001003',
    call_sign: '9MSS', vessel_type: 'LNG Carrier', flag_state: 'Malaysia',
    owner_company: 'Malaysia LNG Sdn Bhd', year_built: 2020,
    gross_tonnage: 72000, deadweight_tonnage: 85000,
    engine_power_kw: 22000, max_speed_knots: 19.5, fuel_type: 'MGO', sfoc: 0.175,
    status: 'sts_operation', current_lat: 6.1200, current_lng: 117.8900,
    current_speed_knots: 2.0, current_heading: 45, owner_id: captAli.id
  },

  // Simulation fleet: three vessels per corridor, every position checked against the land mask
  // Sarawak corridor (Captain Ungku)
  {
    name: 'MT Rajang Venture', imo_number: imo('978101'), mmsi: '533120101',
    call_sign: '9MRV2', vessel_type: 'Tanker', flag_state: 'Malaysia',
    owner_company: 'Rajang Tankers Sdn Bhd', year_built: 2014,
    gross_tonnage: 62000, deadweight_tonnage: 115000,
    engine_power_kw: 13560, max_speed_knots: 15.0, fuel_type: 'HFO', sfoc: 0.175,
    status: 'anchored', current_lat: 3.4500, current_lng: 112.8500,
    current_speed_knots: 0, current_heading: 30, owner_id: captUngku.id
  },
  {
    name: 'MT Santubong Hope', imo_number: imo('978102'), mmsi: '533120102',
    call_sign: '9MSH4', vessel_type: 'Chemical Tanker', flag_state: 'Malaysia',
    owner_company: 'Borneo Chem Shipping Sdn Bhd', year_built: 2019,
    gross_tonnage: 29000, deadweight_tonnage: 49000,
    engine_power_kw: 9480, max_speed_knots: 14.5, fuel_type: 'MGO', sfoc: 0.17,
    status: 'underway', current_lat: 1.9500, current_lng: 110.4500,
    current_speed_knots: 11.5, current_heading: 45, owner_id: captUngku.id
  },
  {
    name: 'MT Baram Crest', imo_number: imo('978103'), mmsi: '533120103',
    call_sign: '9MBC7', vessel_type: 'Tanker', flag_state: 'Malaysia',
    owner_company: 'Rajang Tankers Sdn Bhd', year_built: 2017,
    gross_tonnage: 61000, deadweight_tonnage: 113000,
    engine_power_kw: 13560, max_speed_knots: 15.0, fuel_type: 'HFO', sfoc: 0.175,
    status: 'idle', current_lat: 4.6000, current_lng: 113.7500,
    current_speed_knots: 0, current_heading: 60, owner_id: captUngku.id
  },
  // Sabah corridor (Captain Ali)
  {
    name: 'MT Gaya Horizon', imo_number: imo('978104'), mmsi: '533120104',
    call_sign: '9MGH3', vessel_type: 'Tanker', flag_state: 'Malaysia',
    owner_company: 'Kinabalu Marine Sdn Bhd', year_built: 2016,
    gross_tonnage: 58000, deadweight_tonnage: 105000,
    engine_power_kw: 12900, max_speed_knots: 14.8, fuel_type: 'HFO', sfoc: 0.178,
    status: 'idle', current_lat: 6.1000, current_lng: 115.8500,
    current_speed_knots: 0, current_heading: 240, owner_id: captAli.id
  },
  {
    name: 'MV Simpang Mengayau', imo_number: imo('978105'), mmsi: '533120105',
    call_sign: '9MSM5', vessel_type: 'Offshore Supply', flag_state: 'Malaysia',
    owner_company: 'Kudat Offshore Services Sdn Bhd', year_built: 2021,
    gross_tonnage: 3600, deadweight_tonnage: 4500,
    engine_power_kw: 6000, max_speed_knots: 13.0, fuel_type: 'MGO', sfoc: 0.19,
    status: 'underway', current_lat: 7.1500, current_lng: 116.6500,
    current_speed_knots: 10.0, current_heading: 210, owner_id: captAli.id
  },
  {
    name: 'MT Sandakan Pearl', imo_number: imo('978106'), mmsi: '533120106',
    call_sign: '9MSP8', vessel_type: 'Chemical Tanker', flag_state: 'Malaysia',
    owner_company: 'Sulu Sea Tankers Sdn Bhd', year_built: 2013,
    gross_tonnage: 11500, deadweight_tonnage: 19800,
    engine_power_kw: 6800, max_speed_knots: 14.0, fuel_type: 'MDO', sfoc: 0.185,
    status: 'anchored', current_lat: 6.0000, current_lng: 118.3500,
    current_speed_knots: 0, current_heading: 90, owner_id: captAli.id
  },
  // Labuan corridor (Captain Siti)
  {
    name: 'MT Labuan Sovereign', imo_number: imo('978107'), mmsi: '533120107',
    call_sign: '9MLS6', vessel_type: 'VLCC', flag_state: 'Malaysia',
    owner_company: 'Labuan Crude Carriers Ltd', year_built: 2015,
    gross_tonnage: 160000, deadweight_tonnage: 300000,
    engine_power_kw: 25000, max_speed_knots: 15.5, fuel_type: 'HFO', sfoc: 0.17,
    status: 'anchored', current_lat: 5.3000, current_lng: 115.0800,
    current_speed_knots: 0, current_heading: 180, owner_id: captSiti.id
  },
  {
    name: 'MV Layang Supply', imo_number: imo('978108'), mmsi: '533120108',
    call_sign: '9MLY2', vessel_type: 'Offshore Supply', flag_state: 'Malaysia',
    owner_company: 'Layang Offshore Sdn Bhd', year_built: 2020,
    gross_tonnage: 3200, deadweight_tonnage: 4000,
    engine_power_kw: 5200, max_speed_knots: 12.5, fuel_type: 'MGO', sfoc: 0.19,
    status: 'underway', current_lat: 5.4800, current_lng: 115.1800,
    current_speed_knots: 9.0, current_heading: 330, owner_id: captSiti.id
  },
  {
    name: 'MT Kiamsam Star', imo_number: imo('978109'), mmsi: '533120109',
    call_sign: '9MKS9', vessel_type: 'Tanker', flag_state: 'Malaysia',
    owner_company: 'Victoria Bay Shipping Sdn Bhd', year_built: 2018,
    gross_tonnage: 30000, deadweight_tonnage: 51000,
    engine_power_kw: 9960, max_speed_knots: 14.5, fuel_type: 'MDO', sfoc: 0.178,
    status: 'idle', current_lat: 5.1000, current_lng: 115.1500,
    current_speed_knots: 0, current_heading: 270, owner_id: captSiti.id
  },
];

const insertVessel = db.prepare(`
  INSERT OR IGNORE INTO vessels
    (name, imo_number, mmsi, call_sign, vessel_type, flag_state, owner_company,
     year_built, gross_tonnage, deadweight_tonnage, engine_power_kw, max_speed_knots,
     fuel_type, sfoc, status, current_lat, current_lng, current_speed_knots, current_heading, owner_id)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
`);

vessels.forEach(v => {
  const info = insertVessel.run(
    v.name, v.imo_number, v.mmsi, v.call_sign, v.vessel_type,
    v.flag_state, v.owner_company, v.year_built, v.gross_tonnage,
    v.deadweight_tonnage, v.engine_power_kw, v.max_speed_knots,
    v.fuel_type, v.sfoc, v.status, v.current_lat, v.current_lng,
    v.current_speed_knots, v.current_heading, v.owner_id
  );
  if (info.changes > 0) console.log(`  + Vessel: ${v.name}`);
  else console.log(`  = Exists: ${v.name}`);
});

// ── STS Operations ───────────────────────────────────────────────────────────
const vA = db.prepare("SELECT id FROM vessels WHERE imo_number = 'IMO9234567'").get();
const vB = db.prepare("SELECT id FROM vessels WHERE imo_number = 'IMO9678901'").get();

if (vA && vB) {
  const existingOp = db.prepare('SELECT id FROM sts_operations WHERE initiator_vessel_id = ? AND partner_vessel_id = ?').get(vA.id, vB.id);
  if (!existingOp) {
    const opInfo = db.prepare(`
      INSERT INTO sts_operations
        (initiator_vessel_id, partner_vessel_id, location_id,
         rendezvous_lat, rendezvous_lng, status, cargo_type, cargo_volume_mt, notes)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(vA.id, vB.id, 1, 5.2200, 115.1300, 'active', 'Crude Oil', 85000,
           'Demo STS operation — Labuan Zone A');
    console.log(`  + STS Operation: #${opInfo.lastInsertRowid}`);

    // Route optimization record
    db.prepare(`
      INSERT INTO route_optimizations
        (operation_id, vessel_id, origin_lat, origin_lng, destination_lat, destination_lng,
         original_distance_nm, optimized_distance_nm, estimated_travel_hours, eta_datetime)
      VALUES (?,?,?,?,?,?,?,?,?,datetime('now','+2 days'))
    `).run(opInfo.lastInsertRowid, vA.id, 5.2200, 115.1300, 6.1200, 117.8900,
           124.5, 116.7, 10.8);

    // Sample emission record
    const ef = 3.114; // HFO
    const baseFuel = 18000 * 0.18 * 48; // P * SFOC * h
    const adjFuel  = baseFuel * (1 + 0.03 + 0.01);
    const baseCO2  = baseFuel * ef;
    const adjCO2   = adjFuel * ef;
    const idleFuel = 18000 * 0.30 * 0.18 * 6;
    const idleCO2  = idleFuel * ef;

    db.prepare(`
      INSERT INTO emission_metrics
        (vessel_id, operation_id, engine_power_kw, operating_hours, fuel_consumed_kg,
         emission_factor, scf, wcf, base_co2_kg, adjusted_co2_kg, co2_saved_kg,
         idling_hours, idling_co2_kg)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(vA.id, opInfo.lastInsertRowid, 18000, 48,
           +adjFuel.toFixed(2), ef, 0.03, 0.01,
           +baseCO2.toFixed(2), +adjCO2.toFixed(2), +idleCO2.toFixed(2),
           6, +idleCO2.toFixed(2));
    console.log('  + Sample emission record added');
  }
}

// ── Typhoon simulation demo: Miri tanker meets Kota Kinabalu tanker north-west of Labuan ──
const baram = db.prepare('SELECT id FROM vessels WHERE imo_number = ?').get(imo('978103'));
const gaya  = db.prepare('SELECT id FROM vessels WHERE imo_number = ?').get(imo('978104'));
if (baram && gaya &&
    !db.prepare('SELECT id FROM sts_operations WHERE initiator_vessel_id = ? AND partner_vessel_id = ?').get(baram.id, gaya.id)) {
  const info = db.prepare(`
    INSERT INTO sts_operations
      (initiator_vessel_id, partner_vessel_id, rendezvous_lat, rendezvous_lng,
       status, cargo_type, cargo_volume_mt, notes)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(baram.id, gaya.id, 5.55, 114.95, 'pending', 'Crude Oil', 80000,
         'Simulation demo: Miri and Kota Kinabalu tankers meet north-west of Labuan');
  console.log(`  + STS Operation: #${info.lastInsertRowid} (typhoon simulation demo)`);
}

console.log('\nSeed complete!');
console.log('Start server: npm start');
console.log('Visit: http://localhost:3000');
console.log('\nLogin credentials:');
console.log('  admin@smartnautica.com / admin123');
console.log('  captain@smartnautica.com / captain123');
console.log('  crew@smartnautica.com / crew123');
console.log('  ungku@smartnautica.com / captain123');
