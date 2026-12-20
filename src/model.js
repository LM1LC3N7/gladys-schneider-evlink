// -----------------------------------------------------------------------------
// What the raw values of a read mean (pure): plausibility ranges, units, the
// codes of the states. A value outside its plausible range is unknown, never
// published; the meter total at 0 is unknown ("not available", never a
// measure of 0); a voltage of 0 V is a phase not connected (L2 and L3 of a
// single-phase charger), not a measure.
//
// Units (the guide): currents in A, voltages in V, the power in kW, the
// meter total in Wh. Published: W, A, V, kWh.
// -----------------------------------------------------------------------------

import {
  EV_ABSENT,
  EV_FAULT,
  EV_PLUGGED,
  IN_SESSION,
  NO_SESSION,
  OCPP_STATUS,
  ROLE as R,
} from './constants.js';

const within = (value, min, max) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;

const round = (value, digits = 0) => {
  if (value === undefined) return undefined;
  const f = 10 ** digits;
  const r = Math.round(value * f) / f;
  return Object.is(r, -0) ? 0 : r;
};

/** A text the charger gives (model, commercial reference): printable, 1 to 20 characters. */
export const textOf = (text) =>
  typeof text === 'string' && /^[\x20-\x7e]{1,20}$/.test(text)
    ? text.trim() || undefined
    : undefined;

/** The firmware version of three registers, each 0 to 999, else undefined (shown only). */
export function firmwareOf(major, minor, build) {
  const parts = [major, minor, build];
  return parts.every((p) => Number.isInteger(p) && p >= 0 && p <= 999)
    ? parts.join('.')
    : undefined;
}

/** Whether an OCPP status shows a transaction running (true), none (false), or unknown. */
export function sessionOf(ocpp) {
  if (IN_SESSION.has(ocpp)) return true;
  if (NO_SESSION.has(ocpp)) return false;
  return undefined;
}

/**
 * The values of a read, by key (the feature roles, plus the identity and the
 * raw codes the commands and the stop decide on): only those known this time.
 */
export function interpret(raw) {
  const values = {};
  const put = (key, value) => {
    if (value !== undefined) values[key] = value;
  };
  put('model', textOf(raw.model));
  put('reference', textOf(raw.reference));
  put('firmware', firmwareOf(raw.fwMajor, raw.fwMinor, raw.fwBuild));

  // Init (0) says nothing yet: unknown.
  const ocpp = Number.isInteger(raw.ocpp) && raw.ocpp >= 1 ? raw.ocpp : undefined;
  if (ocpp !== undefined && Object.hasOwn(OCPP_STATUS, ocpp)) {
    put('ocpp', ocpp);
    put(R.STATUS, OCPP_STATUS[ocpp]);
  }
  const ev = Number.isInteger(raw.evState) ? raw.evState : undefined;
  if (EV_PLUGGED.has(ev)) put(R.PLUGGED, 1);
  else if (EV_ABSENT.has(ev)) put(R.PLUGGED, 0);
  if (ev !== undefined && ev >= 0 && ev <= 11) put('evState', ev);

  // All ones is a register not served (reserved registers read 0xFFFF): unknown, not an error.
  const groups = within(raw.errorGroups, 0, 0xfffffffe);
  const codes = within(raw.errorCodes, 0, 0xfffffffe);
  if (groups !== undefined && codes !== undefined) {
    put(R.ERROR, groups !== 0 || codes !== 0 || EV_FAULT.has(ev) ? 1 : 0);
    put('errorBits', `${groups.toString(16).toUpperCase()}/${codes.toString(16).toUpperCase()}`);
  } else if (EV_FAULT.has(ev)) {
    // A control pilot fault is an error even when the error registers were not read.
    put(R.ERROR, 1);
  }

  // The power (kW): small negatives (idle noise) read as 0; never above 50 kW.
  const kw = within(raw.powerKw, -0.1, 50);
  put(R.POWER, kw === undefined ? undefined : Math.max(0, round(kw * 1000)));
  const phases = [
    [raw.currentL1, raw.voltageL1, R.CURRENT_L1, R.VOLTAGE_L1],
    [raw.currentL2, raw.voltageL2, R.CURRENT_L2, R.VOLTAGE_L2],
    [raw.currentL3, raw.voltageL3, R.CURRENT_L3, R.VOLTAGE_L3],
  ];
  for (const [current, voltage, currentRole, voltageRole] of phases) {
    const amps = within(current, -1, 80);
    put(currentRole, amps === undefined ? undefined : Math.max(0, round(amps, 2)));
    // Below 50 V: the phase is not connected, not a measure.
    put(voltageRole, round(within(voltage, 50, 500), 1));
  }
  // The meter total (Wh): 0 is "not available", a counter never counts down to 0.
  const wh = within(raw.energyWh, 1, 2_000_000_000);
  put(R.ENERGY_INDEX, wh === undefined ? undefined : round(wh / 1000, 3));
  return values;
}
