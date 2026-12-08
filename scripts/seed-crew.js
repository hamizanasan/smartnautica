'use strict';
// Adds the simulation crew: three STS vessels, each with its own captain and a full crew roster
// (rank, sea watch, STS watch, STS station, duties). Data: scripts/crew-roster.data.js
//
//   npm run seed:crew            add or update the crew (safe to run again)
//   npm run seed:crew -- --check validate the data and show what would change, without writing
//
// All or nothing: the data is checked first, then every account, posting and roster row is written in one
// transaction. Existing accounts keep their name, email and password; only their posting and roster change.
const bcrypt = require('bcryptjs');
const db = require('../src/models/database');
const crewRoster = require('../src/services/crewRoster');
const DATA = require('./crew-roster.data');

function plan(data = DATA) {
  const errors = [];
  const seen = new Set();
  const vessels = data.vessels.map(v => {
    const row = db.prepare(`SELECT v.id, v.name, v.owner_company, u.username AS captain, u.role AS captain_role
      FROM vessels v JOIN users u ON u.id = v.owner_id WHERE v.imo_number = ?`).get(v.imo);
    if (!row) errors.push(`${v.name} (${v.imo}) is not in the database: run "npm run seed" first`);
    else if (row.captain_role !== 'captain') errors.push(`${v.name} is owned by ${row.captain}, who is not a captain`);
    const crew = v.crew.map(c => {
      if (seen.has(c.username)) errors.push(`${c.username} is listed on more than one vessel`);
      seen.add(c.username);
      crewRoster.problems(c).forEach(p => errors.push(`${c.username}: ${p}`));
      const existing = db.prepare('SELECT id, role, vessel_id, email FROM users WHERE username = ?').get(c.username);
      if (existing && existing.role !== 'crew') errors.push(`${c.username} exists as a ${existing.role} account`);
      if (!existing) {
        const clash = db.prepare('SELECT username FROM users WHERE email = ?').get(data.email(c.username));
        if (clash) errors.push(`${data.email(c.username)} is already used by ${clash.username}`);
      }
      return { ...c, existing };
    });
    return { ...v, row, crew };
  });
  return { vessels, errors };
}

function apply(p, data = DATA, log = console.log) {
  const hash = bcrypt.hashSync(data.DEFAULT_PASSWORD, 10);
  const addUser = db.prepare(`INSERT INTO users (username, email, password, role, full_name, job_title, company, country, vessel_id)
    VALUES (?, ?, ?, 'crew', ?, ?, ?, ?, ?)`);
  const postUser = db.prepare('UPDATE users SET vessel_id = ?, job_title = ?, company = COALESCE(company, ?), country = COALESCE(country, ?) WHERE id = ?');
  const upsert = db.prepare(`INSERT INTO crew_roster (user_id, department, rank, sea_watch, sts_watch, sts_station, duties, sort_order, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET department = excluded.department, rank = excluded.rank, sea_watch = excluded.sea_watch,
      sts_watch = excluded.sts_watch, sts_station = excluded.sts_station, duties = excluded.duties,
      sort_order = excluded.sort_order, updated_at = CURRENT_TIMESTAMP`);
  const counts = { added: 0, updated: 0 };
  db.transaction(() => {
    for (const v of p.vessels) {
      v.crew.forEach((c, i) => {
        let id;
        if (c.existing) {
          id = c.existing.id;
          postUser.run(v.row.id, c.rank, v.row.owner_company, c.country, id);
          counts.updated++;
        } else {
          id = addUser.run(c.username, data.email(c.username), hash, c.full_name, c.rank, v.row.owner_company, c.country, v.row.id).lastInsertRowid;
          counts.added++;
        }
        upsert.run(id, c.department, c.rank, c.sea_watch, c.sts_watch, c.sts_station, JSON.stringify(c.duties), i);
      });
    }
  })();
  return counts;
}

function report(p, log = console.log) {
  for (const v of p.vessels) {
    log(`\n${v.name} (${v.part}) · captain @${v.row ? v.row.captain : '?'}${v.row && v.captain !== v.row.captain ? ` (data expected @${v.captain})` : ''}`);
    for (const c of v.crew) {
      const what = !c.existing ? 'new' : c.existing.vessel_id === (v.row && v.row.id) ? 'kept' : 'moved';
      log(`  ${what.padEnd(5)} @${c.username.padEnd(14)} ${c.rank.padEnd(26)} sea ${c.sea_watch.padEnd(12)} STS ${c.sts_watch.padEnd(12)} ${c.sts_station}`);
    }
  }
}

if (require.main === module) {
  const check = process.argv.includes('--check');
  const p = plan();
  if (p.errors.length) {
    console.error('Crew roster not seeded. Fix these first:\n  ' + p.errors.join('\n  '));
    process.exit(1);
  }
  report(p);
  if (check) {
    console.log('\nCheck only: nothing written.');
  } else {
    const n = apply(p);
    const total = p.vessels.reduce((s, v) => s + v.crew.length, 0);
    console.log(`\nDone: ${n.added} crew accounts added, ${n.updated} updated, ${total} rostered on ${p.vessels.length} vessels.`);
    if (n.added) console.log(`New accounts sign in with their email (crew.<name>@smartnautica.com) and the password "${DATA.DEFAULT_PASSWORD}".`);
  }
}

module.exports = { plan, apply };
