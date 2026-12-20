// -----------------------------------------------------------------------------
// What the raw values mean (pure): a value outside its range is unknown,
// never 0; texts are checked; the OCPP status says whether a transaction runs.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROLE as R } from '../src/constants.js';
import { firmwareOf, interpret, sessionOf, textOf } from '../src/model.js';

test('a charging charger: units converted, rounded', () => {
  const v = interpret({
    evState: 8,
    ocpp: 3,
    powerKw: 11.0449,
    energyWh: 1_234_567,
    currentL1: 16.004,
    currentL2: 0,
    currentL3: -0.2,
    voltageL1: 230.04,
    voltageL2: 0,
    voltageL3: 49,
    errorGroups: 0,
    errorCodes: 0,
    model: 'EVlink Pro AC',
    reference: 'EVB3S22P4E',
    fwMajor: 1,
    fwMinor: 4,
    fwBuild: 0,
  });
  assert.equal(v[R.STATUS], 'Charging');
  assert.equal(v.ocpp, 3);
  assert.equal(v[R.PLUGGED], 1);
  assert.equal(v[R.POWER], 11045);
  assert.equal(v[R.ENERGY_INDEX], 1234.567);
  assert.equal(v[R.CURRENT_L1], 16);
  assert.equal(v[R.CURRENT_L2], 0);
  assert.equal(v[R.CURRENT_L3], 0, 'idle noise');
  assert.equal(v[R.VOLTAGE_L1], 230);
  assert.equal(v[R.VOLTAGE_L2], undefined, '0 V: no phase, not a measure');
  assert.equal(v[R.VOLTAGE_L3], undefined);
  assert.equal(v[R.ERROR], 0);
  assert.equal(v.firmware, '1.4.0');
});

test('unknown is never 0: NaN, Init, 0 Wh, out of range, reserved registers', () => {
  const v = interpret({
    evState: 0xffff,
    ocpp: 0,
    powerKw: undefined,
    energyWh: 0,
    currentL1: 200,
    voltageL1: 900,
    errorGroups: 0,
  });
  for (const key of [
    R.STATUS,
    'ocpp',
    R.PLUGGED,
    R.POWER,
    R.ENERGY_INDEX,
    R.CURRENT_L1,
    R.VOLTAGE_L1,
    R.ERROR,
    'evState',
  ]) {
    assert.equal(v[key], undefined, key);
  }
  assert.equal(interpret({ energyWh: -1 })[R.ENERGY_INDEX], undefined);
  assert.equal(interpret({ powerKw: 51 })[R.POWER], undefined);
  assert.equal(interpret({ powerKw: -0.05 })[R.POWER], 0);
  assert.equal(interpret({ powerKw: -2 })[R.POWER], undefined);
  assert.equal(interpret({ ocpp: 10 }).ocpp, undefined);
  assert.equal(interpret({ evState: 2 })[R.PLUGGED], 0);
  assert.equal(interpret({ evState: 0 })[R.PLUGGED], undefined, 'state E: unknown');
});

test('errors: a bit raised, or a control pilot fault', () => {
  assert.equal(interpret({ errorGroups: 4, errorCodes: 0 })[R.ERROR], 1);
  assert.equal(interpret({ errorGroups: 0, errorCodes: 0, evState: 10 })[R.ERROR], 1);
  assert.equal(interpret({ evState: 11 })[R.ERROR], 1);
  assert.equal(interpret({ evState: 8 })[R.ERROR], undefined, 'errors not read: unknown');
  const reserved = interpret({ errorGroups: 0xffffffff, errorCodes: 0xffffffff });
  assert.equal(reserved[R.ERROR], undefined, 'all ones: registers not served, unknown');
  assert.equal(interpret({ errorGroups: 0xffffffff, errorCodes: 0 })[R.ERROR], undefined);
  assert.equal(interpret({ errorGroups: 0xfffffffe, errorCodes: 0 })[R.ERROR], 1);
});

test('texts and versions: printable and short, else unknown', () => {
  assert.equal(textOf('EVB3S22P4E'), 'EVB3S22P4E');
  assert.equal(textOf('a\nb'), undefined);
  assert.equal(textOf('x'.repeat(21)), undefined);
  assert.equal(textOf('   '), undefined);
  assert.equal(firmwareOf(1, 4, 0), '1.4.0');
  assert.equal(firmwareOf(1, 0xffff, 0), undefined);
  assert.equal(sessionOf(3), true);
  assert.equal(sessionOf(5), true);
  assert.equal(sessionOf(6), false);
  assert.equal(sessionOf(0), undefined);
  assert.equal(sessionOf(undefined), undefined);
});
