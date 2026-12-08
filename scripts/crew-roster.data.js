'use strict';
// Simulation crew for three STS vessels, one per captain. Read by scripts/seed-crew.js and the tests.
//
// The three ships play different parts in a ship-to-ship transfer:
//   MT Labuan Sovereign  VLCC, 300 000 dwt    the discharging ship in crude lightering; steam cargo pumps, manned engine room
//   MT Baram Crest       Aframax, 113 000 dwt the receiving ship; loads, deballasts and settles; unmanned (UMS) engine room
//   MT Sandakan Pearl    chemical tanker      segregated parcels, deepwell pumps, closed transfer with a vapour return line
//
// Watches are ship's time, 24 h. Sea watches follow the three-watch system (4 on, 8 off: chief officer 04-08,
// second officer 00-04, third officer 08-12, each with a rating); day workers keep 08-12 and 13-17. During an STS
// transfer the cargo officers and manifold watch go 6 on, 6 off so the cargo control room and the manifold are
// manned every hour. No one is rostered for more than 14 hours in 24 (MLC 2006: 10 hours' rest).
//
// Vessels are found by IMO number (stable across databases); each keeps the captain it already has.
// Existing accounts (crew_faiz) keep their name, email and password; only the posting and roster change.

const DEFAULT_PASSWORD = 'crew123';   // same as the seeded crew_faiz demo account
const email = username => `${username.replace(/^crew_/, 'crew.')}@smartnautica.com`;

const W = {   // watch patterns
  co: '04-08,16-20', so: '00-04,12-16', to: '08-12,20-24', day: '08-12,13-17',
  cargoA: '06-12,18-24', cargoB: '00-06,12-18', deckDay: '06-12,13-18', pumpDay: '06-18',
};

module.exports = { DEFAULT_PASSWORD, email, vessels: [
  {
    imo: 'IMO9781073', name: 'MT Labuan Sovereign', captain: 'capt_siti', company: 'Labuan Crude Carriers Ltd',
    part: 'VLCC · discharging ship',
    crew: [
      { username: 'crew_rahman', full_name: 'Abdul Rahman bin Yusof', country: 'Malaysia', department: 'deck', rank: 'Chief Officer',
        sea_watch: W.co, sts_watch: W.cargoA, sts_station: 'Cargo control room', duties: [
          'Runs the discharge plan and sets the transfer rate with the receiving ship',
          'Checks hull stress and trim on the loading computer every hour',
          'Completes the pre-transfer checklist with the receiving ship\'s chief officer',
          'Signs off the hose connection before the first valve opens'] },
      { username: 'crew_meiling', full_name: 'Tan Mei Ling', country: 'Malaysia', department: 'deck', rank: 'Second Officer',
        sea_watch: W.so, sts_watch: W.cargoB, sts_station: 'Cargo control room', duties: [
          'Keeps the cargo watch while the chief officer is off',
          'Compares quantities hourly with the receiving ship and logs any difference',
          'Keeps inert gas pressure in the tanks within limits as they empty'] },
      { username: 'crew_arjun', full_name: 'Arjun a/l Selvam', country: 'Malaysia', department: 'deck', rank: 'Third Officer',
        sea_watch: W.to, sts_watch: W.to, sts_station: 'Bridge', duties: [
          'Keeps the anchor watch and checks the ship stays inside its swinging circle',
          'Logs wind, swell and visibility each hour against the operation\'s limits',
          'Holds the VHF working channel with the receiving ship\'s bridge'] },
      { username: 'crew_dolah', full_name: 'Abdullah bin Kassim', country: 'Malaysia', department: 'deck', rank: 'Bosun',
        sea_watch: W.day, sts_watch: W.deckDay, sts_station: 'Mooring stations, fore and aft', duties: [
          'Leads the mooring party when the receiving ship comes alongside and casts off',
          'Lifts the cargo hoses aboard with the ship\'s crane',
          'Tends the mooring lines as the ship rises while discharging'] },
      { username: 'crew_ramos', full_name: 'Eduardo Ramos', country: 'Philippines', department: 'deck', rank: 'Pumpman',
        sea_watch: W.day, sts_watch: W.pumpDay, sts_station: 'Pump room', duties: [
          'Starts, runs and stops the cargo pumps on the chief officer\'s order',
          'Takes pump-room gas readings and checks the bilges each round',
          'Strips the tanks at the end of the discharge'] },
      { username: 'crew_hafiz', full_name: 'Hafiz bin Rosli', country: 'Malaysia', department: 'deck', rank: 'Able Seaman',
        sea_watch: W.co, sts_watch: W.cargoA, sts_station: 'Manifold', duties: [
          'Watches the manifold and hoses for leaks, chafe and strain',
          'Keeps the scuppers plugged and the drip trays empty',
          'Stands by the emergency stop and the spill kit'] },
      { username: 'crew_jomar', full_name: 'Jomar Dela Cruz', country: 'Philippines', department: 'deck', rank: 'Able Seaman',
        sea_watch: W.so, sts_watch: W.cargoB, sts_station: 'Manifold', duties: [
          'Relieves the manifold watch and reports hose condition to the cargo control room',
          'Checks mooring line tension on each deck round',
          'Keeps the fire hoses and foam monitor ready at the manifold'] },
      { username: 'crew_kumar', full_name: 'Ravi Kumar a/l Muthu', country: 'Malaysia', department: 'engine', rank: 'Second Engineer',
        sea_watch: W.co, sts_watch: W.co, sts_station: 'Engine control room', duties: [
          'Keeps the boilers supplying steam to the cargo pump turbines',
          'Runs the inert gas plant from the boiler uptake',
          'Keeps the main engine ready to manoeuvre at short notice'] },
      { username: 'crew_weikang', full_name: 'Lim Wei Kang', country: 'Malaysia', department: 'engine', rank: 'Third Engineer',
        sea_watch: W.so, sts_watch: W.so, sts_station: 'Engine control room', duties: [
          'Keeps the generators sharing load while the cargo pumps run',
          'Runs the fuel and lube-oil purifiers',
          'Writes up the engine log each watch'] },
      { username: 'crew_azlan', full_name: 'Azlan bin Ismail', country: 'Malaysia', department: 'engine', rank: 'Fourth Engineer',
        sea_watch: W.to, sts_watch: W.to, sts_station: 'Engine control room', duties: [
          'Keeps the boiler feed water and its treatment in order',
          'Tests the fire pumps and emergency generator before the transfer starts',
          'Makes rounds of the steering gear and engine-room bilges'] },
      { username: 'crew_nadia', full_name: 'Nurul Nadia binti Hamid', country: 'Malaysia', department: 'engine', rank: 'Electro-Technical Officer',
        sea_watch: W.day, sts_watch: W.deckDay, sts_station: 'Cargo control room, ESD panel', duties: [
          'Tests the emergency shutdown link with the receiving ship before transfer',
          'Keeps the tank gauges, cargo alarms and control console working',
          'Looks after the radios and the deck lighting for night work'] },
      { username: 'crew_ahseng', full_name: 'Wong Ah Seng', country: 'Malaysia', department: 'catering', rank: 'Chief Cook',
        sea_watch: '06-14,16-19', sts_watch: '05-13,16-20', sts_station: 'Galley', duties: [
          'Cooks for a crew working round the clock, with night meals for the cargo watches',
          'Sends drinks and meals to the manifold and mooring parties',
          'Checks provisions and fresh water for the length of the operation'] },
    ],
  },
  {
    imo: 'IMO9781035', name: 'MT Baram Crest', captain: 'capt_ungku', company: 'Rajang Tankers Sdn Bhd',
    part: 'Aframax tanker · receiving ship',
    crew: [
      { username: 'crew_jeffrey', full_name: 'Jeffrey anak Nyandang', country: 'Malaysia', department: 'deck', rank: 'Chief Officer',
        sea_watch: W.co, sts_watch: W.cargoA, sts_station: 'Cargo control room', duties: [
          'Runs the loading plan and agrees the receiving rate with the discharging ship',
          'Watches tank ullages and high-level alarms so no tank overfills',
          'Keeps tank pressure within the vent settings while loading',
          'Completes the pre-transfer checklist with the discharging ship\'s chief officer'] },
      { username: 'crew_aisyah', full_name: 'Siti Aisyah binti Mahmud', country: 'Malaysia', department: 'deck', rank: 'Second Officer',
        sea_watch: W.so, sts_watch: W.cargoB, sts_station: 'Cargo control room', duties: [
          'Keeps the cargo watch while the chief officer is off',
          'Compares received quantities hourly with the discharging ship',
          'Takes ullages, temperatures and cargo samples'] },
      { username: 'crew_kelvin', full_name: 'Kelvin Chong Kah Wai', country: 'Malaysia', department: 'deck', rank: 'Third Officer',
        sea_watch: W.to, sts_watch: W.to, sts_station: 'Bridge', duties: [
          'Keeps the bridge watch while the ships are moored together',
          'Logs wind, swell and the moored pair\'s heading every hour',
          'Reports any weather change to the master at once'] },
      { username: 'crew_jalil', full_name: 'Jalil bin Bujang', country: 'Malaysia', department: 'deck', rank: 'Bosun',
        sea_watch: W.day, sts_watch: W.deckDay, sts_station: 'Mooring stations, fore and aft', duties: [
          'Leads the mooring party for the approach and for casting off',
          'Sends the messenger lines across and makes the mooring ropes fast',
          'Adjusts the mooring lines as the ship settles deeper while loading'] },
      { username: 'crew_reyes', full_name: 'Mark Anthony Reyes', country: 'Philippines', department: 'deck', rank: 'Pumpman',
        sea_watch: W.day, sts_watch: W.pumpDay, sts_station: 'Cargo valves and ballast system', duties: [
          'Lines up the cargo valves for loading on the chief officer\'s order',
          'Deballasts as the cargo comes aboard to keep the ship in trim',
          'Reads the manifold pressure gauges each round'] },
      { username: 'crew_dennis', full_name: 'Dennis anak Ugak', country: 'Malaysia', department: 'deck', rank: 'Able Seaman',
        sea_watch: W.co, sts_watch: W.cargoA, sts_station: 'Manifold', duties: [
          'Watches the manifold and hoses for leaks, chafe and strain',
          'Reports the manifold pressure to the cargo control room each hour',
          'Keeps the spill kit and fire hoses ready by the manifold'] },
      { username: 'crew_amir', full_name: 'Amirul bin Zainal', country: 'Malaysia', department: 'deck', rank: 'Ordinary Seaman',
        sea_watch: W.so, sts_watch: W.cargoB, sts_station: 'Manifold', duties: [
          'Relieves the manifold watch and reports to the officer on cargo watch',
          'Walks the deck each hour checking mooring lines and fenders',
          'Checks the scuppers stay plugged and the drip trays dry'] },
      { username: 'crew_suresh', full_name: 'Suresh a/l Rajan', country: 'Malaysia', department: 'engine', rank: 'Second Engineer',
        sea_watch: W.day, sts_watch: W.cargoA, sts_station: 'Engine control room', duties: [
          'Keeps the main engine on standby while the ships are alongside',
          'Runs the ballast pumps as the pumpman calls for them',
          'Answers engine-room alarms as duty engineer (unmanned engine room at sea)'] },
      { username: 'crew_budi', full_name: 'Budi Santoso', country: 'Indonesia', department: 'engine', rank: 'Oiler',
        sea_watch: W.day, sts_watch: W.cargoB, sts_station: 'Engine control room', duties: [
          'Keeps the engine room manned while the second engineer is off',
          'Makes rounds of the generators, purifiers and steering gear',
          'Calls the duty engineer at the first alarm'] },
    ],
  },
  {
    imo: 'IMO9781061', name: 'MT Sandakan Pearl', captain: 'capt_ali', company: 'Sulu Sea Tankers Sdn Bhd',
    part: 'Chemical tanker · closed transfer',
    crew: [
      { username: 'crew_farah', full_name: 'Farah Hanim binti Aziz', country: 'Malaysia', department: 'deck', rank: 'Chief Officer',
        sea_watch: W.co, sts_watch: W.cargoA, sts_station: 'Cargo control room', duties: [
          'Runs the transfer tank by tank, keeping incompatible cargoes apart',
          'Exchanges cargo data sheets with the partner ship and sets the PPE for each grade',
          'Runs the deepwell cargo pumps from the control room',
          'Signs off the hose and vapour return connections before transfer'] },
      { username: 'crew_joshua', full_name: 'Joshua Majinbon', country: 'Malaysia', department: 'deck', rank: 'Second Officer',
        sea_watch: W.so, sts_watch: W.cargoB, sts_station: 'Cargo control room', duties: [
          'Keeps the cargo watch while the chief officer is off',
          'Watches tank pressure and the vapour return line in the closed transfer',
          'Logs quantities each hour and agrees them with the partner ship'] },
      { username: 'crew_faiz', full_name: 'Faizal bin Othman', country: 'Malaysia', department: 'deck', rank: 'Third Officer',
        sea_watch: W.to, sts_watch: W.to, sts_station: 'Bridge and deck gas checks', duties: [
          'Keeps the bridge watch and the VHF working channel with the partner ship',
          'Takes toxic and flammable gas readings on deck each hour',
          'Logs weather against the operation\'s limits and reports changes to the master'] },
      { username: 'crew_sabri', full_name: 'Sabri bin Lajim', country: 'Malaysia', department: 'deck', rank: 'Bosun',
        sea_watch: W.day, sts_watch: W.deckDay, sts_station: 'Mooring stations, fore and aft', duties: [
          'Leads the mooring party for berthing alongside and casting off',
          'Lifts the cargo hoses aboard with the hose crane',
          'Checks everyone on deck wears the PPE set for the cargo grade'] },
      { username: 'crew_rizal', full_name: 'Mohd Rizal bin Ahmad', country: 'Malaysia', department: 'deck', rank: 'Able Seaman',
        sea_watch: W.co, sts_watch: W.cargoA, sts_station: 'Manifold', duties: [
          'Watches the manifold, hoses and vapour line for leaks',
          'Keeps the manifold safety shower and eye-wash ready',
          'Stands by the emergency stop for the deepwell pumps'] },
      { username: 'crew_angelo', full_name: 'Angelo Villanueva', country: 'Philippines', department: 'deck', rank: 'Able Seaman',
        sea_watch: W.so, sts_watch: W.cargoB, sts_station: 'Manifold', duties: [
          'Relieves the manifold watch and reports to the cargo control room',
          'Checks mooring lines and fenders on each deck round',
          'Keeps the spill kit and drip trays ready'] },
      { username: 'crew_hock', full_name: 'Chin Kok Hock', country: 'Malaysia', department: 'engine', rank: 'Second Engineer',
        sea_watch: W.day, sts_watch: W.deckDay, sts_station: 'Engine room, hydraulic power pack', duties: [
          'Runs the hydraulic power pack that drives the deepwell cargo pumps',
          'Keeps the main engine on standby while the ships are alongside',
          'Answers engine-room alarms as duty engineer'] },
      { username: 'crew_saripah', full_name: 'Saripah binti Kalong', country: 'Malaysia', department: 'catering', rank: 'Cook',
        sea_watch: '06-14,16-19', sts_watch: '05-13,16-20', sts_station: 'Galley', duties: [
          'Cooks for a crew working round the clock, with night meals for the cargo watches',
          'Sends drinks and meals to the manifold and mooring parties',
          'Checks provisions and drinking water for the length of the operation'] },
    ],
  },
] };
