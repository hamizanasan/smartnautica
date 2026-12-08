// Vessel registration rules, shared by the register form (live messages) and the server.
// validateVessel(values, { bbox, year }) returns { field: message } for every field that fails.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SNVesselRules = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VESSEL_TYPES = ['Tanker', 'Bulk Carrier', 'Container Ship', 'LNG Carrier', 'VLCC',
    'Chemical Tanker', 'Offshore Supply', 'General Cargo'];
  const FUEL_TYPES = ['HFO', 'MDO', 'MGO'];

  const str = v => (v == null ? '' : String(v)).trim();
  const isNum = s => /^-?\d+(\.\d+)?$/.test(s);

  // IMO numbers carry a check digit: the first six digits weighted 7..2, summed, last digit of the sum
  function imoCheckDigit(six) {
    let sum = 0;
    for (let i = 0; i < 6; i++) sum += Number(six[i]) * (7 - i);
    return sum % 10;
  }

  function normalizeImo(v) {
    const m = str(v).toUpperCase().replace(/\s+/g, '').match(/^(?:IMO)?(\d{7})$/);
    return m ? 'IMO' + m[1] : null;
  }

  // Optional number in [min, max]; label is used in the message
  function numberIn(s, min, max, label, unit, { integer = false } = {}) {
    if (!isNum(s)) return `${label} must be a number, with digits only.`;
    const n = Number(s);
    if (integer && !Number.isInteger(n)) return `${label} must be a whole number, with no decimals.`;
    // Group thousands only for tonnage-sized limits, so years read as 1950, not 1,950
    const fmt = x => (x >= 10000 ? x.toLocaleString('en-US') : String(x));
    const u = !unit ? '' : unit === '°' ? unit : ' ' + unit;
    if (n < min || n > max) return `${label} must be between ${fmt(min)} and ${fmt(max)}${u}.`;
    return null;
  }

  function validateVessel(values, opts = {}) {
    const v = {};
    Object.keys(values || {}).forEach(k => { v[k] = str(values[k]); });
    const e = {};
    const year = opts.year || new Date().getFullYear();

    // Identity
    if (!v.name) e.name = 'Enter the vessel name.';
    else if (v.name.length < 2 || v.name.length > 60) e.name = 'Vessel name must be 2 to 60 characters.';
    else if (!/^[A-Za-z0-9][A-Za-z0-9 .'&()\-\/]*$/.test(v.name)) e.name = 'Use letters, numbers, spaces and . \' - & ( ) / only.';

    if (!v.imo_number) e.imo_number = 'Enter the IMO number, e.g. IMO 9781011.';
    else {
      const imo = normalizeImo(v.imo_number);
      if (!imo) e.imo_number = 'IMO number is "IMO" followed by exactly 7 digits, e.g. IMO 9781011.';
      else {
        const d = imo.slice(3), check = imoCheckDigit(d);
        if (Number(d[6]) !== check) e.imo_number = `Check digit does not match: for ${d.slice(0, 6)}… the last digit should be ${check}.`;
      }
    }

    if (v.mmsi && !/^\d{9}$/.test(v.mmsi)) e.mmsi = 'MMSI must be exactly 9 digits, e.g. 533120101.';
    else if (v.mmsi && !/^[2-7]/.test(v.mmsi)) e.mmsi = 'A ship MMSI starts with its country code (2 to 7); Malaysia is 533.';

    if (v.call_sign && !/^[A-Za-z0-9]{3,7}$/.test(v.call_sign)) e.call_sign = 'Call sign is 3 to 7 letters or digits with no spaces, e.g. 9MRV2.';

    // Details
    if (!v.vessel_type) e.vessel_type = 'Select the vessel type.';
    else if (!VESSEL_TYPES.includes(v.vessel_type)) e.vessel_type = 'Select a vessel type from the list.';

    if (v.flag_state && !/^[A-Za-z][A-Za-z .'\-]{1,55}$/.test(v.flag_state)) e.flag_state = 'Flag state is a country name in letters, e.g. Malaysia.';
    if (v.owner_company && v.owner_company.length > 100) e.owner_company = 'Owner / company must be 100 characters or fewer.';

    if (v.year_built) e.year_built = numberIn(v.year_built, 1950, year, 'Year built', '', { integer: true });
    if (v.gross_tonnage) e.gross_tonnage = numberIn(v.gross_tonnage, 100, 500000, 'Gross tonnage', 'GT');
    if (v.deadweight_tonnage) e.deadweight_tonnage = numberIn(v.deadweight_tonnage, 100, 600000, 'Deadweight', 'DWT');

    // Engine
    if (!v.engine_power_kw) e.engine_power_kw = 'Enter the main engine power in kW, e.g. 15000.';
    else e.engine_power_kw = numberIn(v.engine_power_kw, 100, 100000, 'Engine power', 'kW');
    if (!v.max_speed_knots) e.max_speed_knots = 'Enter the maximum speed in knots, e.g. 14.5.';
    else e.max_speed_knots = numberIn(v.max_speed_knots, 1, 40, 'Max speed', 'kn');
    if (v.fuel_type && !FUEL_TYPES.includes(v.fuel_type)) e.fuel_type = 'Select HFO, MDO or MGO.';

    // Position: both coordinates or neither, inside the Malaysian coverage area
    const b = opts.bbox;
    if (v.current_lat || v.current_lng) {
      if (!v.current_lat) e.current_lat = 'Enter the latitude too, or clear the longitude.';
      else if (!isNum(v.current_lat)) e.current_lat = 'Latitude must be decimal degrees, e.g. 5.28.';
      else if (b && (+v.current_lat < b.latMin || +v.current_lat >= b.latMax)) e.current_lat = `Latitude must be between ${b.latMin}° and ${b.latMax}° (Malaysian waters).`;

      if (!v.current_lng) e.current_lng = 'Enter the longitude too, or clear the latitude.';
      else if (!isNum(v.current_lng)) e.current_lng = 'Longitude must be decimal degrees, e.g. 115.24.';
      else if (b && (+v.current_lng < b.lngMin || +v.current_lng >= b.lngMax)) e.current_lng = `Longitude must be between ${b.lngMin}° and ${b.lngMax}° (Malaysian waters).`;
    }
    if (v.current_heading) {
      if (!v.current_lat && !v.current_lng) e.current_heading = 'Enter a position before the heading.';
      else e.current_heading = numberIn(v.current_heading, 0, 359, 'Heading', '°', { integer: true });
    }

    Object.keys(e).forEach(k => { if (!e[k]) delete e[k]; });
    return e;
  }

  return { validateVessel, normalizeImo, imoCheckDigit, VESSEL_TYPES, FUEL_TYPES };
});
