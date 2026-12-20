// -----------------------------------------------------------------------------
// The Gladys device (pure): ids, categories and units of the core, options
// the core accepts (no option published at all), no switch, the states of
// the OCPP status in the order of the EVlink.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { ROLE as R } from '../src/constants.js';
import {
  COMMAND_ROLES,
  CONNECTOR_STATUS,
  CHARGING_STATE,
  ROLES,
  buildDevice,
  chargingStateOf,
  connectorOf,
  deviceStates,
  parseFeatureId,
} from '../src/devices.js';

const CORE = '/home/claude/code/Gladys/server/utils';
const require = createRequire(import.meta.url);
const core = existsSync(`${CORE}/constants.js`) ? require(`${CORE}/constants.js`) : undefined;
const normalizeSupportedOptions = existsSync(`${CORE}/normalizeSupportedOptions.js`)
  ? require(`${CORE}/normalizeSupportedOptions.js`).normalizeSupportedOptions
  : undefined;

const gladys = {
  externalIds: (type, id) => ({
    device: `ext:test:${type}:${id}`,
    feature: (key) => `ext:test:${type}:${id}:${key}`,
  }),
};

const devices = ['en', 'fr'].map((language) =>
  buildDevice(gladys, {
    chargerId: 'garage',
    model: 'EVlink Pro AC',
    reference: 'EVB3S22P4E',
    firmware: '1.4.0',
    language,
  }),
);
const device = devices[0];

test('ids: the charger id, the role; parsed back strictly; names and model', () => {
  assert.equal(device.external_id, 'ext:test:schneider-evlink:garage');
  assert.deepEqual(parseFeatureId('ext:test:schneider-evlink:garage:stop-charging'), {
    chargerId: 'garage',
    role: R.STOP,
  });
  assert.equal(parseFeatureId('ext:test:schneider-evlink:garage:nope'), undefined);
  assert.equal(parseFeatureId('ext:test:schneider-evlink:Garage:stop-charging'), undefined);
  assert.equal(parseFeatureId('ext:test:mennekes-amtron:garage:stop-charging'), undefined);
  assert.equal(parseFeatureId(42), undefined);
  assert.equal(device.features.length, ROLES.length, 'every role always built');
  assert.equal(device.name, 'EVlink charger garage');
  assert.equal(devices[1].name, 'Borne EVlink garage');
  assert.equal(device.model, 'Schneider Electric EVlink Pro AC');
  assert.equal(device.should_poll, false);
  for (const f of device.features) {
    for (const key of ['min', 'max', 'read_only', 'has_feedback']) {
      assert.ok(key in f, `${f.name}: ${key}`);
    }
    assert.equal(typeof f.min, 'number');
    assert.equal(typeof f.max, 'number');
  }
});

test('no switch, no writable binary; the writable features are the commands', () => {
  for (const f of device.features) {
    assert.ok(f.type !== 'binary' || f.read_only, `${f.name}: a writable binary`);
    assert.notEqual(f.category, 'switch', f.name);
    const role = parseFeatureId(f.external_id).role;
    assert.equal(f.read_only, !COMMAND_ROLES.includes(role), role);
  }
});

test('units: only those the core lists for the category', { skip: !core }, () => {
  const byCategory = core.DEVICE_FEATURE_UNITS_BY_CATEGORY;
  for (const f of device.features) {
    if (f.unit === undefined) continue;
    assert.ok(byCategory[f.category]?.includes(f.unit), `${f.name}: ${f.category} ${f.unit}`);
  }
  const types = core.DEVICE_FEATURE_TYPES;
  for (const f of device.features) {
    const category = Object.keys(core.DEVICE_FEATURE_CATEGORIES).find(
      (k) => core.DEVICE_FEATURE_CATEGORIES[k] === f.category,
    );
    assert.ok(category, f.category);
  }
  assert.ok(types.ELECTRICAL_VEHICLE_CHARGE.LAST_CHARGE_ENERGY_ADDED);
});

test('supported options: none published (the commands are buttons)', () => {
  for (const d of devices) {
    assert.ok(d.features.every((f) => f.supported_options === undefined));
    if (normalizeSupportedOptions) {
      assert.equal(typeof normalizeSupportedOptions, 'function');
    }
  }
  for (const role of COMMAND_ROLES) {
    const f = device.features.find((x) => x.external_id.endsWith(`:${role}`));
    assert.deepEqual([f.category, f.type, f.read_only], ['button', 'push', false], role);
  }
});

test('the OCPP status: connector and charging state as the core reads them', () => {
  assert.equal(connectorOf(1), CONNECTOR_STATUS.AVAILABLE);
  assert.equal(connectorOf(3), CONNECTOR_STATUS.OCCUPIED);
  assert.equal(connectorOf(9), CONNECTOR_STATUS.FAULTED);
  assert.equal(connectorOf(0), undefined);
  assert.equal(chargingStateOf(3), CHARGING_STATE.CHARGING);
  assert.equal(chargingStateOf(4), CHARGING_STATE.PAUSED_BY_VEHICLE, 'SuspendedEV');
  assert.equal(chargingStateOf(5), CHARGING_STATE.PAUSED_BY_CHARGER, 'SuspendedEVSE');
  assert.equal(chargingStateOf(6), CHARGING_STATE.IDLE, 'Finishing: IDLE, as the core maps it');
  assert.equal(chargingStateOf(2), CHARGING_STATE.EV_CONNECTED, 'Preparing');
  assert.equal(connectorOf(8), CONNECTOR_STATUS.UNAVAILABLE);
  assert.equal(chargingStateOf(1), CHARGING_STATE.IDLE);
  assert.equal(chargingStateOf(undefined), undefined);
});

test('states: a text never as a number, out of range dropped', () => {
  const ids = gladys.externalIds('schneider-evlink', 'garage');
  const states = deviceStates(ids, {
    [R.STATUS]: 'Charging',
    ocpp: 3,
    [R.POWER]: 99_999,
    [R.ENERGY_INDEX]: 12.5,
  });
  const byRole = Object.fromEntries(
    states.map((s) => [s.device_feature_external_id.split(':').pop(), s]),
  );
  assert.equal(byRole.status.text, 'Charging');
  assert.equal(byRole.status.state, undefined);
  assert.equal(byRole.power, undefined, 'beyond 50 kW: not a measure');
  assert.equal(byRole.connector.state, CONNECTOR_STATUS.OCCUPIED);
  assert.equal(byRole['charging-state'].state, CHARGING_STATE.CHARGING);
  assert.equal(byRole['energy-index'].state, 12.5);
  assert.deepEqual(deviceStates(ids, {}), [], 'nothing read: nothing published');
});
