"""
SmartNautica CO2 Emission Calculator Module
Based on IMO Fourth Greenhouse Gas Study (2020)
Formula: E_CO2 = F x EF_CO2
"""

import json
import sys

EMISSION_FACTORS = {
    'HFO': 3.114,  # Heavy Fuel Oil (kg CO2/kg fuel)
    'MDO': 3.206,  # Marine Diesel Oil: a distillate (ISO 8217 DMB), same Cf as gas oil per MEPC.364(79)
    'MGO': 3.206   # Marine Gas Oil
}

SFOC_DEFAULT = 0.18  # kg/kWh (MAN Energy Solutions standard)


def calculate_fuel_consumption(engine_power_kw, operating_hours, sfoc=SFOC_DEFAULT):
    """F = P x SFOC x t"""
    return engine_power_kw * sfoc * operating_hours


def apply_speed_correction(fuel_kg, scf):
    """F' = F x (1 + SCF)
    SCF open sea: 0.01-0.03, narrow channel: 0.05-0.10
    """
    return fuel_kg * (1 + scf)


def apply_weather_correction(fuel_kg, scf, wcf):
    """F' = F x (1 + SCF + WCF)"""
    return fuel_kg * (1 + scf + wcf)


def calculate_base_emission(fuel_kg, fuel_type):
    """E_CO2 = F x EF_CO2"""
    ef = EMISSION_FACTORS.get(fuel_type, EMISSION_FACTORS['HFO'])
    return fuel_kg * ef


def calculate_idling_emission(engine_power_kw, idling_hours, fuel_type, sfoc=SFOC_DEFAULT):
    """CO2 from unnecessary idling at 30% engine load"""
    idle_power = engine_power_kw * 0.30
    fuel = idle_power * sfoc * idling_hours
    return calculate_base_emission(fuel, fuel_type)


def calculate_full_emission(
    engine_power_kw,
    operating_hours,
    fuel_type,
    sfoc=SFOC_DEFAULT,
    scf=0.02,
    wcf=0.01,
    idling_hours=0
):
    """Full emission calculation with STS correction factors."""
    fuel_type = fuel_type.upper()

    # Base fuel consumption
    base_fuel = calculate_fuel_consumption(engine_power_kw, operating_hours, sfoc)

    # Apply STS hydrodynamic + weather corrections
    adjusted_fuel = apply_weather_correction(base_fuel, scf, wcf)

    # Emission calculations
    base_co2 = calculate_base_emission(base_fuel, fuel_type)
    adjusted_co2 = calculate_base_emission(adjusted_fuel, fuel_type)

    # Idling emissions (what we save with JIT synchronization)
    idling_co2 = calculate_idling_emission(engine_power_kw, idling_hours, fuel_type, sfoc)

    # CO2 saved = idling emissions avoided via JIT arrival
    co2_saved = idling_co2

    return {
        'fuel_type': fuel_type,
        'emission_factor': EMISSION_FACTORS[fuel_type],
        'engine_power_kw': engine_power_kw,
        'operating_hours': operating_hours,
        'sfoc': sfoc,
        'scf': scf,
        'wcf': wcf,
        'base_fuel_kg': round(base_fuel, 2),
        'adjusted_fuel_kg': round(adjusted_fuel, 2),
        'base_co2_kg': round(base_co2, 2),
        'adjusted_co2_kg': round(adjusted_co2, 2),
        'idling_hours': idling_hours,
        'idling_co2_kg': round(idling_co2, 2),
        'co2_saved_kg': round(co2_saved, 2),
        'co2_saved_tonnes': round(co2_saved / 1000, 4),
        'fuel_penalty_kg': round(adjusted_fuel - base_fuel, 2),
        'correction_multiplier': round(1 + scf + wcf, 4)
    }


def get_scf_for_conditions(operation_type):
    """Return SCF based on operational context."""
    scf_map = {
        'open_sea': 0.02,
        'narrow_channel': 0.07,
        'port_vicinity': 0.05,
        'sts_passing': 0.03
    }
    return scf_map.get(operation_type, 0.02)


def get_wcf_for_sea_state(sea_state):
    """Return WCF based on Beaufort sea state (0-12)."""
    if sea_state <= 2:
        return 0.00
    elif sea_state <= 4:
        return 0.01
    elif sea_state <= 6:
        return 0.03
    elif sea_state <= 8:
        return 0.06
    else:
        return 0.10


if __name__ == '__main__':
    if len(sys.argv) > 1:
        params = json.loads(sys.argv[1])
        result = calculate_full_emission(
            engine_power_kw=params.get('engine_power_kw', 5000),
            operating_hours=params.get('operating_hours', 10),
            fuel_type=params.get('fuel_type', 'HFO'),
            sfoc=params.get('sfoc', SFOC_DEFAULT),
            scf=params.get('scf', 0.02),
            wcf=params.get('wcf', 0.01),
            idling_hours=params.get('idling_hours', 0)
        )
        print(json.dumps(result))
    else:
        # Demo calculation
        result = calculate_full_emission(
            engine_power_kw=15000,
            operating_hours=24,
            fuel_type='HFO',
            scf=0.03,
            wcf=0.02,
            idling_hours=4
        )
        print(json.dumps(result, indent=2))
