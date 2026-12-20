// -----------------------------------------------------------------------------
// The EVlink Pro AC -> one Gladys device, its features, its commands and its
// states (pure).
//
// `ext:<selector>:schneider-evlink:<CHARGER_ID>`: FROZEN RULE, the "charger
// id" of the configuration (lower-case letters, digits and -, 1 to 32): the
// Modbus map of the charger has no serial number (only a model and a
// commercial reference, the same on every charger of a kind). Changing the
// charger id makes a new device. The feature roles (src/constants.js ROLE)
// are published forever: never rename them. Every role is always built, so a
// republished device never loses a feature (a single-phase charger leaves L2
// and L3 empty).
//
// No switch, no writable binary: a "turn everything off" (Google Home, Alexa,
// HomeKit, MCP, `switch.*` scenes) must never reach a charge command. Every
// command is its own `button/push` feature.
//
// Categories and units are those the core lists
// (DEVICE_FEATURE_UNITS_BY_CATEGORY): W, A and V on `energy-sensor`, and the
// energy index (kWh, `energy-sensor/index`, the meter total of the charger,
// through the guard of src/guard.js).
// -----------------------------------------------------------------------------

import {
  DEVICE_FEATURE_CATEGORIES as C,
  DEVICE_FEATURE_TYPES as T,
  DEVICE_FEATURE_UNITS as U,
} from '@gladysassistant/integration-sdk';
import { ROLE as R } from './constants.js';
import { DEVICE_NAME, FEATURE_NAMES, word } from './i18n.js';

export const SERVICE = 'schneider-evlink';

/** CHARGING_STATION_CONNECTOR_STATUS of the core (server/utils/constants.js). */
export const CONNECTOR_STATUS = {
  AVAILABLE: 0,
  OCCUPIED: 1,
  RESERVED: 2,
  UNAVAILABLE: 3,
  FAULTED: 4,
};

/** CHARGING_STATION_CHARGING_STATE of the core (OCPP 2.0.1 chargingState). */
export const CHARGING_STATE = {
  CHARGING: 0,
  EV_CONNECTED: 1,
  PAUSED_BY_VEHICLE: 2,
  PAUSED_BY_CHARGER: 3,
  IDLE: 4,
};

const sensor = (definition) => ({
  read_only: true,
  has_feedback: false,
  keep_history: true,
  ...definition,
});
const binary = sensor({ category: C.UNKNOWN, type: T.SENSOR.BINARY, min: 0, max: 1 });
const button = {
  category: C.BUTTON,
  type: T.BUTTON.PUSH,
  min: 0,
  max: 1,
  read_only: false,
  has_feedback: false,
  keep_history: false,
};
const current = sensor({
  category: C.ENERGY_SENSOR,
  type: T.ENERGY_SENSOR.CURRENT,
  unit: U.AMPERE,
  min: 0,
  max: 80,
});
const voltage = sensor({
  category: C.ENERGY_SENSOR,
  type: T.ENERGY_SENSOR.VOLTAGE,
  unit: U.VOLT,
  min: 0,
  max: 500,
});
const text = sensor({ category: C.TEXT, type: T.TEXT.TEXT, min: 0, max: 0 });

/** The features, by role, in display order. */
export const DEFINITIONS = {
  [R.STATUS]: text,
  [R.CONNECTOR]: sensor({
    category: C.CHARGING_STATION,
    type: T.CHARGING_STATION.CONNECTOR_STATUS,
    min: 0,
    max: 4,
  }),
  [R.CHARGING_STATE]: sensor({
    category: C.CHARGING_STATION,
    type: T.CHARGING_STATION.CHARGING_STATE,
    min: 0,
    max: 5,
  }),
  [R.PLUGGED]: sensor({
    category: C.ELECTRICAL_VEHICLE_CHARGE,
    type: T.ELECTRICAL_VEHICLE_CHARGE.PLUGGED,
    min: 0,
    max: 1,
  }),
  [R.ERROR]: binary,
  [R.POWER]: sensor({
    category: C.ENERGY_SENSOR,
    type: T.ENERGY_SENSOR.POWER,
    unit: U.WATT,
    min: 0,
    max: 50_000,
  }),
  [R.CURRENT_L1]: current,
  [R.CURRENT_L2]: current,
  [R.CURRENT_L3]: current,
  [R.VOLTAGE_L1]: voltage,
  [R.VOLTAGE_L2]: voltage,
  [R.VOLTAGE_L3]: voltage,
  [R.ENERGY_INDEX]: sensor({
    category: C.ENERGY_SENSOR,
    type: T.ENERGY_SENSOR.INDEX,
    unit: U.KILOWATT_HOUR,
    min: 0,
    max: 2_000_000,
  }),
  [R.STOP]: button,
  [R.SUSPEND]: button,
  [R.RESTART]: button,
  [R.AVAILABLE]: button,
  [R.UNAVAILABLE]: button,
  [R.REBOOT]: button,
};

export const ROLES = Object.keys(DEFINITIONS);
export const COMMAND_ROLES = [R.STOP, R.SUSPEND, R.RESTART, R.AVAILABLE, R.UNAVAILABLE, R.REBOOT];

export const idsOf = (gladys, chargerId) => gladys.externalIds(SERVICE, chargerId);

/** The charger id and role of one of our feature external ids, else undefined. */
export function parseFeatureId(externalId) {
  if (typeof externalId !== 'string' || externalId.length > 200) return undefined;
  const match = new RegExp(`:${SERVICE}:([a-z0-9-]{1,32}):([a-z0-9-]{1,32})$`).exec(externalId);
  return match && ROLES.includes(match[2]) ? { chargerId: match[1], role: match[2] } : undefined;
}

/** The Gladys device of the charger. */
export function buildDevice(gladys, { chargerId, model, reference, firmware, language }) {
  const i = idsOf(gladys, chargerId);
  const params = [
    { name: 'protocol', value: 'Modbus TCP' },
    { name: 'EVLINK_CHARGER_ID', value: chargerId },
  ];
  if (reference) params.push({ name: 'reference', value: reference });
  if (firmware) params.push({ name: 'firmware', value: firmware });
  const named = model ?? reference;
  return {
    name: `${word(DEVICE_NAME, language)} ${chargerId}`.slice(0, 64),
    external_id: i.device,
    model: named ? `Schneider Electric ${named}`.slice(0, 64) : 'Schneider Electric EVlink Pro AC',
    should_poll: false,
    features: ROLES.map((role) => ({
      name: word(FEATURE_NAMES[role], language),
      external_id: i.feature(role),
      ...DEFINITIONS[role],
    })),
    params,
  };
}

/** The connector, as the core's charging-station category reads it (undefined: unknown). */
export function connectorOf(ocpp) {
  switch (ocpp) {
    case 1:
      return CONNECTOR_STATUS.AVAILABLE;
    case 2:
    case 3:
    case 4:
    case 5:
    case 6:
      return CONNECTOR_STATUS.OCCUPIED;
    case 7:
      return CONNECTOR_STATUS.RESERVED;
    case 8:
      return CONNECTOR_STATUS.UNAVAILABLE;
    case 9:
      return CONNECTOR_STATUS.FAULTED;
    default:
      return undefined;
  }
}

/**
 * The charging state (OCPP's chargingState). No vehicle, unavailable or a
 * fault: IDLE, so a scene never keeps reading "charging" after the car left.
 */
export function chargingStateOf(ocpp) {
  switch (ocpp) {
    case 3:
      return CHARGING_STATE.CHARGING;
    case 2:
      return CHARGING_STATE.EV_CONNECTED;
    case 4:
      return CHARGING_STATE.PAUSED_BY_VEHICLE;
    case 5:
      return CHARGING_STATE.PAUSED_BY_CHARGER;
    // Finishing (6): the core's table gives IDLE (the transaction is over).
    case 1:
    case 6:
    case 7:
    case 8:
    case 9:
      return CHARGING_STATE.IDLE;
    default:
      return undefined;
  }
}

/**
 * The states of the values given (a value not read this time is left out:
 * Gladys keeps its last one, never republished as new). Texts are stable
 * English keys, whatever the language (scenes keep working); a text is never
 * published as a number, a number never as a text.
 */
export function deviceStates(i, values) {
  const states = [];
  const add = (role, value) => {
    const { min, max } = DEFINITIONS[role];
    if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max) {
      states.push({ device_feature_external_id: i.feature(role), state: value });
    }
  };
  if (typeof values[R.STATUS] === 'string') {
    states.push({ device_feature_external_id: i.feature(R.STATUS), text: values[R.STATUS] });
  }
  if (values.ocpp !== undefined) {
    add(R.CONNECTOR, connectorOf(values.ocpp));
    add(R.CHARGING_STATE, chargingStateOf(values.ocpp));
  }
  for (const role of [
    R.PLUGGED,
    R.ERROR,
    R.POWER,
    R.CURRENT_L1,
    R.CURRENT_L2,
    R.CURRENT_L3,
    R.VOLTAGE_L1,
    R.VOLTAGE_L2,
    R.VOLTAGE_L3,
    R.ENERGY_INDEX,
  ]) {
    add(role, values[role]);
  }
  return states;
}
