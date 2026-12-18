#!/usr/bin/env node
'use strict';

/**
 * Regenerates lib/template/units-table.js from NF's Units enum.
 *
 *   node lib/template/tools/gen-units.js [path/to/unit.proto]
 *
 * The default proto path is ../gobac/src/proto/normalgw/hpl/v1/unit.proto
 * (gobac checked out next to this repo).
 *
 * - NF name and proto number come from the proto, so the table is exhaustive.
 * - UDMI names use the same transform as gobac src/udmi/units.go
 *   (unitEnumToUDMI): lowercase, '_' -> '-', capitalize the first letter,
 *   restore proper nouns (Celsius, Fahrenheit, Kelvin, Rankine).
 * - BACnet engineering-units numbers equal the proto numbers, except that
 *   proto3 needs 0 for UNITS_UNKNOWN, so NF moved SQUARE_METERS (BACnet 0) to
 *   255. UNITS_UNKNOWN has no BACnet number.
 * - DBO names and display symbols are curated below. A unit without a
 *   curated entry has no DBO name / symbol, and $units returns undefined.
 */

const fs = require('fs');
const path = require('path');

const PROPER_NOUNS = { celsius: 'Celsius', fahrenheit: 'Fahrenheit', kelvin: 'Kelvin', rankine: 'Rankine' };

function udmiName(enumName) {
  const s = enumName.toLowerCase().replace(/_/g, '-');
  if (!s) return '';
  const joined = s.split('-').map((p) => PROPER_NOUNS[p] || p).join('-');
  return joined[0].toUpperCase() + joined.slice(1);
}

// Google Digital Buildings Ontology unit names (ontology/yaml/resources/units).
// Only units that DBO defines are listed.
const DBO = {
  SQUARE_METERS: 'square_meters', SQUARE_FEET: 'square_feet', SQUARE_INCHES: 'square_inches', SQUARE_CENTIMETERS: 'square_centimeters',
  MILLIAMPERES: 'milliamperes', AMPERES: 'amperes',
  OHMS: 'ohms', KILOOHMS: 'kiloohms', MEGAOHMS: 'megaohms', MILLIOHMS: 'milliohms',
  VOLTS: 'volts', KILOVOLTS: 'kilovolts', MEGAVOLTS: 'megavolts', MILLIVOLTS: 'millivolts',
  VOLT_AMPERES: 'volt_amperes', KILOVOLT_AMPERES: 'kilovolt_amperes', MEGAVOLT_AMPERES: 'megavolt_amperes',
  VOLT_AMPERES_REACTIVE: 'volt_amperes_reactive', KILOVOLT_AMPERES_REACTIVE: 'kilovolt_amperes_reactive', MEGAVOLT_AMPERES_REACTIVE: 'megavolt_amperes_reactive',
  DEGREES_PHASE: 'degrees_angle', DEGREES_ANGULAR: 'degrees_angle', RADIANS: 'radians',
  POWER_FACTOR: 'no_units',
  JOULES: 'joules', KILOJOULES: 'kilojoules', MEGAJOULES: 'megajoules',
  WATT_HOURS: 'watt_hours', KILOWATT_HOURS: 'kilowatt_hours', MEGAWATT_HOURS: 'megawatt_hours',
  WATT_HOURS_REACTIVE: 'volt_ampere_reactive_hours', KILOWATT_HOURS_REACTIVE: 'kilovolt_ampere_reactive_hours', MEGAWATT_HOURS_REACTIVE: 'megavolt_ampere_reactive_hours',
  VOLT_AMPERE_HOURS: 'volt_ampere_hours', KILOVOLT_AMPERE_HOURS: 'kilovolt_ampere_hours', MEGAVOLT_AMPERE_HOURS: 'megavolt_ampere_hours',
  VOLT_AMPERE_HOURS_REACTIVE: 'volt_ampere_reactive_hours', KILOVOLT_AMPERE_HOURS_REACTIVE: 'kilovolt_ampere_reactive_hours', MEGAVOLT_AMPERE_HOURS_REACTIVE: 'megavolt_ampere_reactive_hours',
  BTUS: 'british_thermal_units', KILO_BTUS: 'kilo_british_thermal_units', MEGA_BTUS: 'mega_british_thermal_units',
  THERMS: 'therms', TON_HOURS: 'ton_hours',
  JOULES_PER_KILOGRAM_DRY_AIR: 'joules_per_kilogram', KILOJOULES_PER_KILOGRAM_DRY_AIR: 'kilojoules_per_kilogram', KILOJOULES_PER_KILOGRAM: 'kilojoules_per_kilogram',
  BTUS_PER_POUND_DRY_AIR: 'british_thermal_units_per_pound', BTUS_PER_POUND: 'british_thermal_units_per_pound',
  CYCLES_PER_HOUR: 'cycles_per_hour', CYCLES_PER_MINUTE: 'cycles_per_minute',
  HERTZ: 'hertz', KILOHERTZ: 'kilohertz', MEGAHERTZ: 'megahertz',
  GRAMS_OF_WATER_PER_KILOGRAM_DRY_AIR: 'grams_per_kilogram', GRAMS_PER_KILOGRAM: 'grams_per_kilogram',
  PERCENT_RELATIVE_HUMIDITY: 'percent_relative_humidity',
  MILLIMETERS: 'millimeters', CENTIMETERS: 'centimeters', METERS: 'meters', KILOMETERS: 'kilometers', MICROMETERS: 'micrometers',
  INCHES: 'inches', FEET: 'feet',
  WATTS_PER_SQUARE_FOOT: 'watts_per_square_foot', WATTS_PER_SQUARE_METER: 'watts_per_square_meter',
  LUMENS: 'lumens', LUXES: 'lux', FOOT_CANDLES: 'foot_candles', CANDELAS: 'candelas', CANDELAS_PER_SQUARE_METER: 'candelas_per_square_meter',
  KILOGRAMS: 'kilograms', GRAMS: 'grams', MILLIGRAMS: 'milligrams', POUNDS_MASS: 'pounds_mass', TONS: 'tons',
  KILOGRAMS_PER_SECOND: 'kilograms_per_second', KILOGRAMS_PER_MINUTE: 'kilograms_per_minute', KILOGRAMS_PER_HOUR: 'kilograms_per_hour',
  POUNDS_MASS_PER_SECOND: 'pounds_mass_per_second', POUNDS_MASS_PER_MINUTE: 'pounds_mass_per_minute', POUNDS_MASS_PER_HOUR: 'pounds_mass_per_hour',
  GRAMS_PER_SECOND: 'grams_per_second', GRAMS_PER_MINUTE: 'grams_per_minute', TONS_PER_HOUR: 'tons_per_hour',
  WATTS: 'watts', KILOWATTS: 'kilowatts', MEGAWATTS: 'megawatts', MILLIWATTS: 'milliwatts',
  BTUS_PER_HOUR: 'british_thermal_units_per_hour', KILO_BTUS_PER_HOUR: 'kilo_british_thermal_units_per_hour',
  HORSEPOWER: 'horsepower', TONS_REFRIGERATION: 'tons_of_refrigeration',
  PASCALS: 'pascals', KILOPASCALS: 'kilopascals', HECTOPASCALS: 'hectopascals', BARS: 'bars', MILLIBARS: 'millibars',
  POUNDS_FORCE_PER_SQUARE_INCH: 'pounds_per_square_inch',
  CENTIMETERS_OF_WATER: 'centimeters_of_water', INCHES_OF_WATER: 'inches_of_water', MILLIMETERS_OF_WATER: 'millimeters_of_water',
  MILLIMETERS_OF_MERCURY: 'millimeters_of_mercury', CENTIMETERS_OF_MERCURY: 'centimeters_of_mercury', INCHES_OF_MERCURY: 'inches_of_mercury',
  DEGREES_CELSIUS: 'degrees_celsius', DEGREES_KELVIN: 'kelvins', DEGREES_FAHRENHEIT: 'degrees_fahrenheit',
  DELTA_DEGREES_FAHRENHEIT: 'degrees_fahrenheit', DELTA_DEGREES_KELVIN: 'kelvins',
  DEGREE_DAYS_CELSIUS: 'degree_days_celsius', DEGREE_DAYS_FAHRENHEIT: 'degree_days_fahrenheit',
  DEGREES_CELSIUS_PER_HOUR: 'degrees_celsius_per_hour', DEGREES_CELSIUS_PER_MINUTE: 'degrees_celsius_per_minute',
  DEGREES_FAHRENHEIT_PER_HOUR: 'degrees_fahrenheit_per_hour', DEGREES_FAHRENHEIT_PER_MINUTE: 'degrees_fahrenheit_per_minute',
  DEGREES_KELVIN_PER_HOUR: 'kelvins_per_hour', DEGREES_KELVIN_PER_MINUTE: 'kelvins_per_minute',
  YEARS: 'years', MONTHS: 'months', WEEKS: 'weeks', DAYS: 'days', HOURS: 'hours', MINUTES: 'minutes', SECONDS: 'seconds', MILLISECONDS: 'milliseconds',
  METERS_PER_SECOND: 'meters_per_second', METERS_PER_MINUTE: 'meters_per_minute', METERS_PER_HOUR: 'meters_per_hour',
  KILOMETERS_PER_HOUR: 'kilometers_per_hour', FEET_PER_SECOND: 'feet_per_second', FEET_PER_MINUTE: 'feet_per_minute', MILES_PER_HOUR: 'miles_per_hour',
  MILLIMETERS_PER_SECOND: 'millimeters_per_second', MILLIMETERS_PER_MINUTE: 'millimeters_per_minute',
  CUBIC_FEET: 'cubic_feet', CUBIC_METERS: 'cubic_meters', IMPERIAL_GALLONS: 'imperial_gallons', LITERS: 'liters', MILLILITERS: 'milliliters', US_GALLONS: 'us_gallons',
  CUBIC_FEET_PER_MINUTE: 'cubic_feet_per_minute', CUBIC_FEET_PER_SECOND: 'cubic_feet_per_second', CUBIC_FEET_PER_HOUR: 'cubic_feet_per_hour',
  CUBIC_METERS_PER_SECOND: 'cubic_meters_per_second', CUBIC_METERS_PER_MINUTE: 'cubic_meters_per_minute', CUBIC_METERS_PER_HOUR: 'cubic_meters_per_hour',
  IMPERIAL_GALLONS_PER_MINUTE: 'imperial_gallons_per_minute',
  LITERS_PER_SECOND: 'liters_per_second', LITERS_PER_MINUTE: 'liters_per_minute', LITERS_PER_HOUR: 'liters_per_hour',
  MILLILITERS_PER_SECOND: 'milliliters_per_second',
  US_GALLONS_PER_MINUTE: 'us_gallons_per_minute', US_GALLONS_PER_HOUR: 'us_gallons_per_hour',
  NO_UNITS: 'no_units',
  PARTS_PER_MILLION: 'parts_per_million', PARTS_PER_BILLION: 'parts_per_billion',
  PERCENT: 'percent', PER_MILLE: 'per_mille',
  PER_MINUTE: 'per_minute', PER_SECOND: 'per_second', PER_HOUR: 'per_hour',
  REVOLUTIONS_PER_MINUTE: 'revolutions_per_minute',
  NEWTON: 'newtons', NEWTON_METERS: 'newton_meters',
  KILOGRAMS_PER_CUBIC_METER: 'kilograms_per_cubic_meter',
  MICROGRAMS_PER_CUBIC_METER: 'micrograms_per_cubic_meter', MILLIGRAMS_PER_CUBIC_METER: 'milligrams_per_cubic_meter', NANOGRAMS_PER_CUBIC_METER: 'nanograms_per_cubic_meter',
  GRAMS_PER_CUBIC_METER: 'grams_per_cubic_meter',
  MILLIGRAMS_PER_LITER: 'milligrams_per_liter', MICROGRAMS_PER_LITER: 'micrograms_per_liter', GRAMS_PER_LITER: 'grams_per_liter',
  SIEMENS: 'siemens', MILLISIEMENS: 'millisiemens', MICROSIEMENS: 'microsiemens', SIEMENS_PER_METER: 'siemens_per_meter',
  DECIBELS: 'decibels', DECIBELS_A: 'decibels_a',
  PH: 'ph', NEPHELOMETRIC_TURBIDITY_UNIT: 'nephelometric_turbidity_units',
  KILOWATT_HOURS_PER_SQUARE_METER: 'kilowatt_hours_per_square_meter', KILOWATT_HOURS_PER_SQUARE_FOOT: 'kilowatt_hours_per_square_foot',
  WATT_HOURS_PER_CUBIC_METER: 'watt_hours_per_cubic_meter',
  FARADS: 'farads', HENRYS: 'henries', TESLAS: 'teslas', WEBERS: 'webers',
};

// Display symbols. The first entry is canonical (what $units(..., 'symbol')
// returns); the rest are accepted by $unitsFrom(..., 'symbol').
const SYMBOLS = {
  SQUARE_METERS: ['m²', 'm2', 'sqm'], SQUARE_FEET: ['ft²', 'ft2', 'sqft', 'sq ft'], SQUARE_INCHES: ['in²', 'in2'], SQUARE_CENTIMETERS: ['cm²', 'cm2'],
  MILLIAMPERES: ['mA'], AMPERES: ['A', 'amp', 'amps'], AMPERE_SECONDS: ['A·s', 'As'], AMPERE_SQUARE_HOURS: ['A²h'],
  AMPERES_PER_METER: ['A/m'], AMPERES_PER_SQUARE_METER: ['A/m²'], AMPERE_SQUARE_METERS: ['A·m²'],
  OHMS: ['Ω', 'ohm'], KILOOHMS: ['kΩ', 'kohm'], MEGAOHMS: ['MΩ', 'Mohm'], MILLIOHMS: ['mΩ'], OHM_METERS: ['Ω·m'],
  VOLTS: ['V'], KILOVOLTS: ['kV'], MEGAVOLTS: ['MV'], MILLIVOLTS: ['mV'], VOLT_SQUARE_HOURS: ['V²h'],
  VOLTS_PER_DEGREE_KELVIN: ['V/K'], VOLTS_PER_METER: ['V/m'],
  VOLT_AMPERES: ['VA'], KILOVOLT_AMPERES: ['kVA'], MEGAVOLT_AMPERES: ['MVA'],
  VOLT_AMPERES_REACTIVE: ['var', 'VAR'], KILOVOLT_AMPERES_REACTIVE: ['kvar', 'kVAR'], MEGAVOLT_AMPERES_REACTIVE: ['Mvar', 'MVAR'],
  VOLT_AMPERE_HOURS: ['VAh'], KILOVOLT_AMPERE_HOURS: ['kVAh'], MEGAVOLT_AMPERE_HOURS: ['MVAh'],
  VOLT_AMPERE_HOURS_REACTIVE: ['varh'], KILOVOLT_AMPERE_HOURS_REACTIVE: ['kvarh'], MEGAVOLT_AMPERE_HOURS_REACTIVE: ['Mvarh'],
  WATT_HOURS_REACTIVE: ['varh'], KILOWATT_HOURS_REACTIVE: ['kvarh'], MEGAWATT_HOURS_REACTIVE: ['Mvarh'],
  DEGREES_PHASE: ['°φ'], POWER_FACTOR: ['PF', 'pf'],
  JOULES: ['J'], KILOJOULES: ['kJ'], MEGAJOULES: ['MJ'], JOULE_SECONDS: ['J·s'], JOULE_PER_HOURS: ['J/h'],
  WATT_HOURS: ['Wh'], KILOWATT_HOURS: ['kWh', 'kW·h', 'kWhr'], MEGAWATT_HOURS: ['MWh'],
  BTUS: ['BTU', 'Btu'], KILO_BTUS: ['kBTU', 'kBtu', 'MBtu'], MEGA_BTUS: ['MMBTU', 'MMBtu'],
  THERMS: ['thm', 'therm'], TON_HOURS: ['ton·h', 'ton-h', 'TonHr'],
  JOULES_PER_KILOGRAM_DRY_AIR: ['J/kg_da'], KILOJOULES_PER_KILOGRAM_DRY_AIR: ['kJ/kg_da'], MEGAJOULES_PER_KILOGRAM_DRY_AIR: ['MJ/kg_da'],
  BTUS_PER_POUND_DRY_AIR: ['BTU/lb_da'], BTUS_PER_POUND: ['BTU/lb', 'Btu/lb'],
  KILOJOULES_PER_KILOGRAM: ['kJ/kg'],
  JOULES_PER_DEGREE_KELVIN: ['J/K'], KILOJOULES_PER_DEGREE_KELVIN: ['kJ/K'], MEGAJOULES_PER_DEGREE_KELVIN: ['MJ/K'],
  JOULES_PER_KILOGRAM_DEGREE_KELVIN: ['J/(kg·K)'], JOULES_PER_CUBIC_METER: ['J/m³'], WATT_HOURS_PER_CUBIC_METER: ['Wh/m³'],
  CYCLES_PER_HOUR: ['cph'], CYCLES_PER_MINUTE: ['cpm'],
  HERTZ: ['Hz'], KILOHERTZ: ['kHz'], MEGAHERTZ: ['MHz'],
  GRAMS_OF_WATER_PER_KILOGRAM_DRY_AIR: ['g/kg_da', 'gw/kg'],
  PERCENT_RELATIVE_HUMIDITY: ['%RH', '% RH', 'RH%', '%rh'],
  MILLIMETERS: ['mm'], CENTIMETERS: ['cm'], METERS: ['m'], KILOMETERS: ['km'], MICROMETERS: ['µm', 'um', 'μm'],
  INCHES: ['in'], FEET: ['ft'],
  WATTS_PER_SQUARE_FOOT: ['W/ft²', 'W/ft2'], WATTS_PER_SQUARE_METER: ['W/m²', 'W/m2'],
  WATTS_PER_SQUARE_METER_DEGREE_KELVIN: ['W/(m²·K)'], WATTS_PER_METER_PER_DEGREE_KELVIN: ['W/(m·K)'],
  LUMENS: ['lm'], LUXES: ['lx', 'lux'], FOOT_CANDLES: ['fc', 'ftcd'], CANDELAS: ['cd'], CANDELAS_PER_SQUARE_METER: ['cd/m²', 'cd/m2'],
  KILOGRAMS: ['kg'], GRAMS: ['g'], MILLIGRAMS: ['mg'], POUNDS_MASS: ['lb', 'lbs', 'lbm'], TONS: ['ton', 't'],
  KILOGRAMS_PER_SECOND: ['kg/s'], KILOGRAMS_PER_MINUTE: ['kg/min'], KILOGRAMS_PER_HOUR: ['kg/h', 'kg/hr'],
  POUNDS_MASS_PER_SECOND: ['lb/s'], POUNDS_MASS_PER_MINUTE: ['lb/min'], POUNDS_MASS_PER_HOUR: ['lb/h', 'lb/hr'], POUNDS_MASS_PER_DAY: ['lb/d'],
  GRAMS_PER_SECOND: ['g/s'], GRAMS_PER_MINUTE: ['g/min'], TONS_PER_HOUR: ['t/h'],
  WATTS: ['W'], KILOWATTS: ['kW'], MEGAWATTS: ['MW'], MILLIWATTS: ['mW'],
  BTUS_PER_HOUR: ['BTU/h', 'Btu/h', 'BTU/hr', 'BTUH'], KILO_BTUS_PER_HOUR: ['kBTU/h', 'kBtu/h', 'MBH', 'MBtu/h'],
  HORSEPOWER: ['hp', 'HP'], TONS_REFRIGERATION: ['TR', 'tons', 'RT'],
  PASCALS: ['Pa'], KILOPASCALS: ['kPa'], HECTOPASCALS: ['hPa'], BARS: ['bar'], MILLIBARS: ['mbar', 'mb'],
  POUNDS_FORCE_PER_SQUARE_INCH: ['psi', 'PSI', 'lbf/in²'], PSI_PER_DEGREE_FAHRENHEIT: ['psi/°F'],
  CENTIMETERS_OF_WATER: ['cmH₂O', 'cmH2O', 'cm WC'], INCHES_OF_WATER: ['inH₂O', 'inH2O', 'in WC', 'inWC', 'in. w.c.', '"WC', 'iwc'],
  MILLIMETERS_OF_WATER: ['mmH₂O', 'mmH2O', 'mm WC'],
  MILLIMETERS_OF_MERCURY: ['mmHg'], CENTIMETERS_OF_MERCURY: ['cmHg'], INCHES_OF_MERCURY: ['inHg'],
  DEGREES_CELSIUS: ['°C', 'degC', 'deg C', '℃', 'C'], DEGREES_KELVIN: ['K', 'degK', '°K'], DEGREES_FAHRENHEIT: ['°F', 'degF', 'deg F', '℉', 'F'],
  DELTA_DEGREES_FAHRENHEIT: ['Δ°F', 'delta °F', 'ΔF'], DELTA_DEGREES_KELVIN: ['ΔK', 'delta K'],
  DEGREE_DAYS_CELSIUS: ['°C·d', 'CDD'], DEGREE_DAYS_FAHRENHEIT: ['°F·d', 'FDD'],
  DEGREES_CELSIUS_PER_HOUR: ['°C/h'], DEGREES_CELSIUS_PER_MINUTE: ['°C/min'],
  DEGREES_FAHRENHEIT_PER_HOUR: ['°F/h'], DEGREES_FAHRENHEIT_PER_MINUTE: ['°F/min'],
  DEGREES_KELVIN_PER_HOUR: ['K/h'], DEGREES_KELVIN_PER_MINUTE: ['K/min'], MINUTES_PER_DEGREE_KELVIN: ['min/K'],
  YEARS: ['yr'], MONTHS: ['mo'], WEEKS: ['wk'], DAYS: ['d', 'day', 'days'], HOURS: ['h', 'hr', 'hrs'], MINUTES: ['min', 'mins'],
  SECONDS: ['s', 'sec', 'secs'], MILLISECONDS: ['ms'], HUNDREDTHS_SECONDS: ['cs'],
  METERS_PER_SECOND: ['m/s'], METERS_PER_MINUTE: ['m/min'], METERS_PER_HOUR: ['m/h'],
  METERS_PER_SECOND_PER_SECOND: ['m/s²'],
  KILOMETERS_PER_HOUR: ['km/h', 'kph'], FEET_PER_SECOND: ['ft/s', 'fps'], FEET_PER_MINUTE: ['ft/min', 'fpm', 'FPM'], MILES_PER_HOUR: ['mph'],
  MILLIMETERS_PER_SECOND: ['mm/s'], MILLIMETERS_PER_MINUTE: ['mm/min'],
  CUBIC_FEET: ['ft³', 'ft3', 'cf'], CUBIC_METERS: ['m³', 'm3'], IMPERIAL_GALLONS: ['gal (imp)', 'imp gal'], LITERS: ['L', 'l'],
  MILLILITERS: ['mL', 'ml'], US_GALLONS: ['gal', 'gal (US)'],
  CUBIC_FEET_PER_MINUTE: ['cfm', 'CFM', 'ft³/min'], CUBIC_FEET_PER_SECOND: ['cfs', 'ft³/s'], CUBIC_FEET_PER_HOUR: ['cfh', 'ft³/h'], CUBIC_FEET_PER_DAY: ['ft³/d'],
  CUBIC_METERS_PER_SECOND: ['m³/s', 'm3/s'], CUBIC_METERS_PER_MINUTE: ['m³/min', 'm3/min'], CUBIC_METERS_PER_HOUR: ['m³/h', 'm3/h', 'cmh'], CUBIC_METERS_PER_DAY: ['m³/d'],
  IMPERIAL_GALLONS_PER_MINUTE: ['gpm (imp)'],
  LITERS_PER_SECOND: ['L/s', 'l/s'], LITERS_PER_MINUTE: ['L/min', 'l/min', 'lpm'], LITERS_PER_HOUR: ['L/h', 'l/h'],
  MILLILITERS_PER_SECOND: ['mL/s'],
  US_GALLONS_PER_MINUTE: ['gpm', 'GPM', 'gal/min'], US_GALLONS_PER_HOUR: ['gph', 'gal/h'],
  STANDARD_CUBIC_FEET_PER_DAY: ['scfd'], MILLION_STANDARD_CUBIC_FEET_PER_DAY: ['MMscfd'], MILLION_STANDARD_CUBIC_FEET_PER_MINUTE: ['MMscfm'],
  THOUSAND_CUBIC_FEET_PER_DAY: ['Mcfd'], THOUSAND_STANDARD_CUBIC_FEET_PER_DAY: ['Mscfd'],
  DEGREES_ANGULAR: ['°', 'deg'], RADIANS: ['rad'], RADIANS_PER_SECOND: ['rad/s'],
  NO_UNITS: [''],
  PARTS_PER_MILLION: ['ppm', 'PPM'], PARTS_PER_BILLION: ['ppb', 'PPB'],
  PERCENT: ['%', 'pct'], PERCENT_PER_SECOND: ['%/s'], PER_MILLE: ['‰'], MOLE_PERCENT: ['mol%'],
  PERCENT_OBSCURATION_PER_FOOT: ['%/ft'], PERCENT_OBSCURATION_PER_METER: ['%/m'],
  PER_MINUTE: ['/min'], PER_SECOND: ['/s'], PER_HOUR: ['/h'],
  REVOLUTIONS_PER_MINUTE: ['rpm', 'RPM', 'r/min'],
  NEWTON: ['N'], NEWTON_METERS: ['N·m', 'Nm'], NEWTON_SECONDS: ['N·s'], NEWTONS_PER_METER: ['N/m'], SQUARE_METERS_PER_NEWTON: ['m²/N'],
  PASCAL_SECONDS: ['Pa·s'],
  KILOGRAMS_PER_CUBIC_METER: ['kg/m³', 'kg/m3'],
  GRAMS_PER_GRAM: ['g/g'], KILOGRAMS_PER_KILOGRAM: ['kg/kg'], GRAMS_PER_KILOGRAM: ['g/kg'], MILLIGRAMS_PER_GRAM: ['mg/g'], MILLIGRAMS_PER_KILOGRAM: ['mg/kg'],
  GRAMS_PER_MILLILITER: ['g/mL'], GRAMS_PER_LITER: ['g/L'], MILLIGRAMS_PER_LITER: ['mg/L'], MICROGRAMS_PER_LITER: ['µg/L', 'ug/L'],
  GRAMS_PER_CUBIC_METER: ['g/m³', 'g/m3'], MILLIGRAMS_PER_CUBIC_METER: ['mg/m³', 'mg/m3'],
  MICROGRAMS_PER_CUBIC_METER: ['µg/m³', 'ug/m3', 'μg/m³', 'µg/m3', 'μg/m3'], NANOGRAMS_PER_CUBIC_METER: ['ng/m³', 'ng/m3'],
  GRAMS_PER_CUBIC_CENTIMETER: ['g/cm³'], GRAMS_PER_SQUARE_METER: ['g/m²'],
  BECQUERELS: ['Bq'], KILOBECQUERELS: ['kBq'], MEGABECQUERELS: ['MBq'],
  GRAY: ['Gy'], MILLIGRAY: ['mGy'], MICROGRAY: ['µGy'],
  SIEVERTS: ['Sv'], MILLISIEVERTS: ['mSv'], MICROSIEVERTS: ['µSv'], MICROSIEVERTS_PER_HOUR: ['µSv/h'],
  MILLIREMS: ['mrem'], MILLIREMS_PER_HOUR: ['mrem/h'],
  SIEMENS: ['S'], MILLISIEMENS: ['mS'], MICROSIEMENS: ['µS', 'uS'], SIEMENS_PER_METER: ['S/m'],
  HENRYS: ['H'], TESLAS: ['T'], WEBERS: ['Wb'],
  DECIBELS: ['dB'], DECIBELS_MILLIVOLT: ['dBmV'], DECIBELS_VOLT: ['dBV'], DECIBELS_A: ['dBA', 'dB(A)'],
  NEPHELOMETRIC_TURBIDITY_UNIT: ['NTU'], PH: ['pH'],
  KILOWATT_HOURS_PER_SQUARE_METER: ['kWh/m²', 'kWh/m2'], KILOWATT_HOURS_PER_SQUARE_FOOT: ['kWh/ft²', 'kWh/ft2'],
  MEGAJOULES_PER_SQUARE_METER: ['MJ/m²'], MEGAJOULES_PER_SQUARE_FOOT: ['MJ/ft²'],
  OHM_METER_SQUARED_PER_METER: ['Ω·m²/m'],
  DEGREES_LOVIBOND: ['°L'], ALCOHOL_BY_VOLUME: ['%ABV', 'ABV'], INTERNATIONAL_BITTERING_UNITS: ['IBU'], EUROPEAN_BITTERNESS_UNITS: ['EBU'],
  DEGREES_PLATO: ['°P'], SPECIFIC_GRAVITY: ['SG'], EUROPEAN_BREWING_CONVENTION: ['EBC'],
};

// When several units share a DBO name or symbol, the reverse lookup
// ($unitsFrom) returns the unit listed here; otherwise the first in proto order.
const PREFER = {
  dbo: {
    degrees_angle: 'DEGREES_ANGULAR', no_units: 'NO_UNITS', grams_per_kilogram: 'GRAMS_PER_KILOGRAM',
    british_thermal_units_per_pound: 'BTUS_PER_POUND', kilojoules_per_kilogram: 'KILOJOULES_PER_KILOGRAM',
    degrees_fahrenheit: 'DEGREES_FAHRENHEIT', kelvins: 'DEGREES_KELVIN',
    volt_ampere_reactive_hours: 'VOLT_AMPERE_HOURS_REACTIVE', kilovolt_ampere_reactive_hours: 'KILOVOLT_AMPERE_HOURS_REACTIVE',
    megavolt_ampere_reactive_hours: 'MEGAVOLT_AMPERE_HOURS_REACTIVE',
  },
  symbol: { varh: 'VOLT_AMPERE_HOURS_REACTIVE', kvarh: 'KILOVOLT_AMPERE_HOURS_REACTIVE', Mvarh: 'MEGAVOLT_AMPERE_HOURS_REACTIVE' },
};

function parseProto(text) {
  const m = /enum\s+Units\s*\{([\s\S]*?)\}/.exec(text);
  if (!m) throw new Error('enum Units not found');
  const out = [];
  for (const line of m[1].split('\n')) {
    const mm = /^\s*([A-Z0-9_]+)\s*=\s*(\d+)\s*;/.exec(line);
    if (mm) out.push([mm[1], Number(mm[2])]);
  }
  return out;
}

function main() {
  const protoPath = process.argv[2] ||
    path.resolve(__dirname, '../../../../gobac/src/proto/normalgw/hpl/v1/unit.proto');
  const entries = parseProto(fs.readFileSync(protoPath, 'utf8'));
  const known = new Set(entries.map((e) => e[0]));
  for (const k of [...Object.keys(DBO), ...Object.keys(SYMBOLS)]) {
    if (!known.has(k)) throw new Error(`curated unit ${k} is not in the proto`);
  }
  const rows = entries
    .filter(([name]) => name !== 'UNITS_UNKNOWN')
    .map(([name, num]) => {
      const sym = SYMBOLS[name] || [];
      return {
        nf: name,
        proto: num,
        bacnet: name === 'SQUARE_METERS' ? 0 : num,
        udmi: udmiName(name),
        dbo: DBO[name] || null,
        symbol: sym.length ? sym[0] : null,
        aliases: sym.slice(1),
      };
    });
  for (const [vocab, map] of Object.entries(PREFER)) {
    for (const [k, nf] of Object.entries(map)) {
      const row = rows.find((r) => r.nf === nf);
      if (!row || (vocab === 'dbo' ? row.dbo : row.symbol) !== k) throw new Error(`PREFER.${vocab}.${k}: ${nf} does not map to it`);
    }
  }
  const seen = new Map();
  for (const r of rows) {
    if (r.symbol == null || r.symbol === '') continue;
    if (seen.has(r.symbol) && !PREFER.symbol[r.symbol]) process.stderr.write(`warning: symbol ${r.symbol} used by ${seen.get(r.symbol)} and ${r.nf}\n`);
    seen.set(r.symbol, r.nf);
  }
  const body = rows.map((r) => '  ' + JSON.stringify([r.nf, r.proto, r.bacnet, r.udmi, r.dbo, r.symbol, r.aliases])).join(',\n');
  const out = `'use strict';

// GENERATED by lib/template/tools/gen-units.js from normalgw/hpl/v1/unit.proto.
// Do not edit by hand; edit the curated tables in the generator and re-run it.
//
// Columns: [nf, protoNumber, bacnetNumber, udmi, dbo, symbol, symbolAliases]

module.exports = {
  units: [
${body.replace(/^/gm, '  ')},
  ],
  prefer: ${JSON.stringify(PREFER, null, 2).replace(/\n/g, '\n  ')},
};
`;
  const dest = path.resolve(__dirname, '../units-table.js');
  fs.writeFileSync(dest, out);
  process.stdout.write(`wrote ${rows.length} units to ${dest}\n`);
}

if (require.main === module) main();

module.exports = { udmiName, parseProto, DBO, SYMBOLS, PREFER };
