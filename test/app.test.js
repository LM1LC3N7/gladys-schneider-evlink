// -----------------------------------------------------------------------------
// The app end to end: the SDK's fake Gladys, the exact wiring of the container
// (src/handlers.js), a fake EVlink Pro AC (test/fixtures/fakeEvlink.js) and
// the virtual clock of the kit. Every wait is a virtual one: a test never
// waits for real time, and fails rather than hangs.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROLE as R } from '../src/constants.js';
import { EvlinkApp } from '../src/app.js';
import { memoryStore } from '../src/store.js';
import { ALLOW, CFG, DEVICE, MINUTE, SECOND, feature, ok, refused, setup } from './helpers.js';
import { CHARGER_ID, HOST, MODEL, NOW, REFERENCE, fakeEvlink } from './fixtures/fakeEvlink.js';
import { testClock } from './kit/clock.mjs';

const EN = { ...CFG, language: 'en' };
const ALLOW_EN = { ...ALLOW, language: 'en' };
const TARGET = { host: HOST, port: 502, unitId: 255 };
const status = (gladys) => gladys.fake.connectionStatus?.message?.en ?? '';
const writes = (dev) => dev.writes().map((w) => [w.address, w.value]);
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

test('discovery: one device keyed on the charger id, the states of one read, unit id 255', async (t) => {
  const { gladys, app, dev, state, store } = await setup({ config: EN });
  t.after(() => app.shutdown());
  assert.equal(gladys.fake.discoveredDevices.length, 1);
  assert.equal(gladys.fake.discoveredDevices[0].external_id, DEVICE);
  assert.equal(state(R.POWER).state, 11040);
  assert.equal(state(R.ENERGY_INDEX).state, 1234.567);
  assert.equal(state(R.STATUS).text, 'Charging');
  assert.equal(state(R.PLUGGED).state, 1);
  assert.equal(state(R.ERROR).state, 0);
  assert.equal(state(R.CURRENT_L1).state, 16);
  assert.equal(state(R.VOLTAGE_L2).state, 231);
  assert.equal(gladys.fake.connectionStatus.connected, true);
  assert.match(status(gladys), /Connected to the charger "garage" \(EVlink Pro AC, EVB3S22P4E/);
  assert.ok(
    dev.log.every((r) => r.uid === 255),
    'every request to server id 255',
  );
  assert.deepEqual(writes(dev), [], 'nothing written by a read');
  assert.equal(dev.maxOpen, 1, 'one connection at a time');
  assert.deepEqual(store.data.identity, {
    chargerId: CHARGER_ID,
    model: MODEL,
    reference: REFERENCE,
  });
});

test('never sooner than the interval: test button, scan, reconnection, configuration saved', async (t) => {
  const { gladys, app, dev, advance } = await setup({ config: EN });
  t.after(() => app.shutdown());
  const reads = dev.reads().length;
  const answer = await app.testConnection();
  assert.match(answer.en, /Next read of the charger in/);
  await gladys.fake.scanRequest();
  await app.connected(EN);
  await gladys.fake.configUpdated({ ...EN });
  await advance(10 * SECOND, 100);
  assert.equal(dev.reads().length, reads, 'no read before the interval');
  await advance(21 * SECOND, 100);
  assert.ok(dev.reads().length > reads, 'the next poll at the interval');
});

test('a restart waits for the interval after the last read kept in /data', async (t) => {
  const store = memoryStore({ lastAttemptAt: NOW - 5 * SECOND });
  const { app, dev, advance } = await setup({ config: EN, store, create: false });
  t.after(() => app.shutdown());
  assert.equal(dev.reads().length, 0, 'no read at once');
  await advance(80 * SECOND, 200);
  assert.ok(dev.reads().length > 0);
});

test('stop: command 3 at once, without the option, whatever the value, confirmed by the state', async (t) => {
  const { gladys, app, dev, press, state } = await setup({ config: EN });
  t.after(() => app.shutdown());
  ok(await press(R.STOP, 0));
  assert.deepEqual(writes(dev), [[4001, 3]]);
  assert.equal(state(R.STATUS).text, 'Finishing');
  assert.equal(app.stopGuards.size, 0);
  assert.doesNotMatch(status(gladys), /stop/i);
});

test('stop applied late: seen by the next check, written once', async (t) => {
  const { app, dev, press, advance } = await setup({ config: EN });
  t.after(() => app.shutdown());
  dev.applyDelay = 4 * SECOND;
  refused(await press(R.STOP, 1), /Stop sent, without confirmation/);
  await advance(2 * MINUTE, 100);
  assert.deepEqual(writes(dev), [[4001, 3]]);
  assert.equal(app.stopGuards.size, 0);
});

test('stop never applied: written again 3 times, 15 s apart, then given up and said', async (t) => {
  const { gladys, app, dev, press, advance, store } = await setup({ config: EN });
  t.after(() => app.shutdown());
  dev.ignoreWrites = true;
  refused(await press(R.STOP, 1), /without confirmation/);
  assert.equal(store.data.stops.length, 1);
  assert.equal(store.data.stops[0].written, true);
  assert.match(status(gladys), /A stop is not seen applied yet/);
  await advance(10 * SECOND, 100);
  assert.equal(writes(dev).length, 1, 'never written again before 15 s');
  await advance(70 * SECOND, 100);
  assert.equal(writes(dev).length, 4, 'the first write and 3 more');
  assert.equal(app.stopGuards.size, 0);
  assert.deepEqual(store.data.stops, []);
  assert.match(status(gladys), /kept charging after the stop was written 4 times/);
  await advance(3 * MINUTE, 500);
  assert.equal(writes(dev).length, 4, 'never more');
  dev.ocpp = 1;
  await advance(31 * SECOND, 200);
  assert.doesNotMatch(status(gladys), /kept charging/, 'no charge any more: the note goes');
});

test('stop: a charge started after the stop was seen applied is never stopped again', async (t) => {
  const { app, dev, press, advance } = await setup({ config: EN });
  t.after(() => app.shutdown());
  ok(await press(R.STOP, 1));
  dev.ocpp = 3; // badge or app: a new charge
  await advance(2 * MINUTE, 200);
  assert.deepEqual(writes(dev), [[4001, 3]]);
});

test('stop with the charger unreachable: kept, written when it answers again', async (t) => {
  const { gladys, app, dev, press, advance, store } = await setup({ config: EN });
  t.after(() => app.shutdown());
  dev.down = true;
  refused(await press(R.STOP, 1), /could not leave yet/);
  assert.deepEqual(writes(dev), []);
  assert.equal(store.data.stops[0].written, false);
  assert.match(status(gladys), /could not reach the charger yet/);
  await advance(20 * SECOND, 100);
  dev.down = false;
  await advance(10 * SECOND, 100);
  assert.deepEqual(writes(dev), [[4001, 3]]);
  assert.equal(dev.ocpp, 6);
  assert.equal(app.stopGuards.size, 0);
});

test('stop unreachable for 10 minutes: given up, never sent to a later charge', async (t) => {
  const { gladys, app, dev, press, advance } = await setup({ config: EN });
  t.after(() => app.shutdown());
  dev.down = true;
  refused(await press(R.STOP, 1), /could not leave yet/);
  await advance(11 * MINUTE, 500);
  assert.equal(app.stopGuards.size, 0);
  assert.match(status(gladys), /could not reach the charger for 10 minutes/);
  dev.down = false;
  await advance(2 * MINUTE, 500);
  assert.deepEqual(writes(dev), []);
});

test('stop sent, then the charger unreachable: never checked forever, said after 10 minutes', async (t) => {
  const { gladys, app, dev, press, advance } = await setup({ config: EN });
  t.after(() => app.shutdown());
  dev.ignoreWrites = true;
  refused(await press(R.STOP, 1), /without confirmation/);
  dev.down = true;
  await advance(11 * MINUTE, 500);
  assert.equal(app.stopGuards.size, 0);
  assert.match(status(gladys), /could not be read for 10 minutes after it/);
  assert.equal(writes(dev).length, 1);
});

test('nothing clicked before a stop leaves after it', async (t) => {
  const { app, dev, fire, advance } = await setup({ config: ALLOW_EN });
  t.after(() => app.shutdown());
  dev.delay = 150;
  const suspend = fire(R.SUSPEND, 1);
  await advance(100, 10);
  const stop = fire(R.STOP, 1);
  await advance(5 * SECOND, 50);
  refused(await suspend, /A stop was clicked meanwhile/);
  ok(await stop);
  assert.deepEqual(writes(dev), [[4001, 3]]);
});

test('stop: a wrong echo after the write is never followed by a blind rewrite', async (t) => {
  const { app, dev, press } = await setup({ config: EN });
  t.after(() => app.shutdown());
  dev.badEcho = true;
  dev.ignoreWrites = true;
  refused(await press(R.STOP, 1), /without confirmation/);
  assert.equal(writes(dev).length, 1);
});

test('a stop kept in /data already written: checked at the start, never written again (a charge read after the restart may be a new one)', async (t) => {
  const store = memoryStore({
    target: TARGET,
    stops: [{ ...TARGET, since: NOW - 60 * SECOND, written: true, resends: 0 }],
  });
  const clock = testClock({ start: NOW });
  const dev = fakeEvlink({ timers: clock.timers });
  dev.ignoreWrites = true;
  const { gladys, app, advance } = await setup({
    config: EN,
    store,
    boot: true,
    clock,
    dev,
    create: false,
  });
  t.after(() => app.shutdown());
  await advance(2 * MINUTE, 200);
  assert.deepEqual(writes(dev), [], 'read, never written');
  assert.equal(app.stopGuards.size, 0);
  assert.deepEqual(store.data.stops, []);
  assert.match(status(gladys), /after a gap in the reads since the stop/);
  assert.ok(dev.reads().some((r) => r.address === 150));
});

test('restart (S5): a stop written, applied while the container was down, a new charge: never written on it', async (t) => {
  const clock = testClock({ start: NOW });
  const dev = fakeEvlink({ timers: clock.timers });
  const store = memoryStore();
  const first = await setup({ config: EN, store, clock, dev });
  dev.applyDelay = 5 * SECOND;
  const ack = first.fire(R.STOP, 1);
  await first.advance(4 * SECOND, 50);
  refused(await ack, /without confirmation/);
  assert.equal(store.data.stops[0].written, true);
  first.app.shutdown();
  await first.advance(3 * SECOND, 50);
  assert.equal(dev.ocpp, 6, 'applied while down');
  dev.ocpp = 3; // a new charge (badge)
  await first.advance(8 * SECOND, 50);
  const second = await setup({ config: EN, store, clock, dev, boot: true, create: false });
  t.after(() => second.app.shutdown());
  await second.advance(2 * MINUTE, 200);
  assert.deepEqual(writes(dev), [[4001, 3]], 'only the first write');
  assert.equal(dev.ocpp, 3, 'the new charge goes on');
  assert.match(status(second.gladys), /Click "Stop charging" again if needed/);
});

test('outage (S5b): a stop written, the charger silent, a new charge before it answers: never written again', async (t) => {
  const { gladys, app, dev, press, advance } = await setup({ config: EN });
  t.after(() => app.shutdown());
  dev.ignoreWrites = true;
  refused(await press(R.STOP, 1), /without confirmation/);
  dev.down = true;
  await advance(20 * SECOND, 100);
  dev.ocpp = 6; // applied during the silence
  await advance(20 * SECOND, 100);
  dev.ocpp = 3; // then a new charge
  await advance(20 * SECOND, 100);
  dev.down = false;
  await advance(2 * MINUTE, 200);
  assert.deepEqual(writes(dev), [[4001, 3]]);
  assert.equal(app.stopGuards.size, 0);
  assert.match(status(gladys), /gap in the reads since the stop/);
  dev.ocpp = 1;
  await advance(31 * SECOND, 200);
  assert.doesNotMatch(status(gladys), /gap in the reads/, 'no charge any more: the note goes');
});

test('one check lost (a gap under 12 s): the same charge, written again; two lost: let go', async (t) => {
  {
    const { app, dev, press, advance } = await setup({ config: EN });
    t.after(() => app.shutdown());
    dev.ignoreWrites = true;
    refused(await press(R.STOP, 1, 4 * SECOND), /without confirmation/);
    dev.closeOnRequest = 1; // the next check: connection closed on its read
    await advance(2 * MINUTE, 100);
    assert.equal(writes(dev).length, 4, 'the first write and 3 more');
  }
  {
    const { gladys, app, dev, press, advance } = await setup({ config: EN });
    t.after(() => app.shutdown());
    dev.ignoreWrites = true;
    refused(await press(R.STOP, 1, 4 * SECOND), /without confirmation/);
    dev.closeOnRequest = 2; // two checks in a row: a gap over 12 s
    await advance(2 * MINUTE, 100);
    assert.equal(writes(dev).length, 1);
    assert.match(status(gladys), /gap in the reads since the stop/);
  }
});

test('an unknown state after a stop (Init, 150 refused): never "applied", never a rewrite', async (t) => {
  for (const unknown of ['init', 'refused']) {
    const { gladys, app, dev, press, advance } = await setup({ config: EN });
    t.after(() => app.shutdown());
    dev.ignoreWrites = true;
    refused(await press(R.STOP, 1), /without confirmation/);
    if (unknown === 'init') dev.ocpp = 0;
    else dev.readExceptions.set(150, 4);
    await advance(40 * SECOND, 100);
    assert.equal(app.stopGuards.size, 1, `${unknown}: still held, not taken as applied`);
    assert.equal(writes(dev).length, 1, `${unknown}: never written again on a doubt`);
    dev.ocpp = 3;
    dev.readExceptions.clear();
    await advance(MINUTE, 100);
    assert.equal(writes(dev).length, 1, `${unknown}: a charge after the doubt may be a new one`);
    assert.equal(app.stopGuards.size, 0);
    assert.match(status(gladys), /gap in the reads/);
  }
});

test('the stop: a read back refused after the write answered is never "refused"; exception 4 on the write is "sent"', async (t) => {
  {
    const { app, dev, press } = await setup({ config: EN });
    t.after(() => app.shutdown());
    dev.ignoreWrites = true;
    dev.readExceptions.set(150, 2);
    const ack = await press(R.STOP, 1);
    refused(
      ack,
      /Stop sent, without confirmation \(the write was answered, the state could not be read back/,
    );
    assert.doesNotMatch(ack.error, /refused the stop/);
  }
  {
    const { app, dev, press } = await setup({ config: EN });
    t.after(() => app.shutdown());
    dev.writeExceptions.set(4001, 4);
    const ack = await press(R.STOP, 1);
    refused(ack, /Stop sent, without confirmation/);
    dev.writeExceptions.set(4001, 3);
    dev.ocpp = 3;
    refused(await press(R.STOP, 1), /The charger refused the stop/);
  }
});

test('a /data save stuck during a stop: the write leaves within 300 ms', async (t) => {
  const { app, dev, fire, advance, store } = await setup({ config: EN });
  t.after(() => app.shutdown());
  store.hang = new Promise(() => {});
  const ack = fire(R.STOP, 1);
  await advance(300, 10);
  assert.deepEqual(writes(dev), [[4001, 3]]);
  ok(await ack);
});

test('stop never held back: a read stuck on the line, a backoff, a failed /data save', async (t) => {
  const store = memoryStore(null, { failSave: true });
  const { app, dev, fire, advance } = await setup({ config: EN, store });
  t.after(() => app.shutdown());
  // A read stuck on the meter (no answer): the stop ends it.
  dev.silentReads.add(3203);
  await advance(30 * SECOND + 30, 10);
  assert.equal(app.active?.kind, 'read');
  const ack = fire(R.STOP, 1);
  await advance(300, 10);
  assert.deepEqual(writes(dev), [[4001, 3]], 'written within 300 ms');
  ok(await ack);
  // A backoff after failed reads: a new click still goes at once.
  dev.silentReads.clear();
  dev.down = true;
  await advance(2 * MINUTE, 200);
  assert.equal(app.unit.online, false);
  dev.down = false;
  dev.ocpp = 3;
  const second = fire(R.STOP, 1);
  await advance(300, 10);
  assert.equal(writes(dev).length, 2);
  ok(await second);
});

test('stop before the configuration is read: to the charger of the last read', async (t) => {
  const store = memoryStore({ target: TARGET });
  const { gladys, app, dev, fire, advance } = await setup({
    config: EN,
    store,
    getConfigFails: 100,
    create: false,
  });
  t.after(() => app.shutdown());
  assert.match(status(gladys), /configuration could not be read/);
  const ack = fire(R.STOP, 1);
  await advance(2 * SECOND, 10);
  ok(await ack);
  assert.deepEqual(writes(dev), [[4001, 3]]);
});

test('a stop kept in /data is written at the start, before the configuration and any read', async (t) => {
  const store = memoryStore({
    target: TARGET,
    stops: [{ ...TARGET, since: NOW - 20 * SECOND, written: false, resends: 0 }],
  });
  const { app, dev } = await setup({
    config: EN,
    store,
    boot: true,
    getConfigFails: 100,
    create: false,
  });
  t.after(() => app.shutdown());
  assert.deepEqual([dev.log[0].fc, dev.log[0].address, dev.log[0].value], [6, 4001, 3]);
  assert.equal(app.stopGuards.size, 0, 'confirmed');
});

test('a stop kept in /data already written 4 times is only checked, never written again', async (t) => {
  const store = memoryStore({
    target: TARGET,
    stops: [{ ...TARGET, since: NOW - 60 * SECOND, written: true, resends: 3 }],
  });
  const { app, dev, advance } = await setup({ config: EN, store, boot: true, create: false });
  t.after(() => app.shutdown());
  await advance(MINUTE, 200);
  assert.deepEqual(writes(dev), []);
  assert.equal(app.stopGuards.size, 0);
});

test('the other commands: refused unless allowed, nothing sent', async (t) => {
  const { app, dev, press } = await setup({ config: EN });
  t.after(() => app.shutdown());
  const connections = dev.connections;
  for (const role of [R.SUSPEND, R.RESTART, R.AVAILABLE, R.UNAVAILABLE, R.REBOOT]) {
    refused(await press(role, 1, 100), /disabled/);
  }
  refused(await press(R.POWER, 1, 100), /read only/);
  assert.deepEqual(writes(dev), []);
  assert.equal(dev.connections, connections, 'refused on arrival: no connection opened');
});

test('suspend and restart: decided on a fresh state, confirmed by the state read back', async (t) => {
  const { app, dev, press, state } = await setup({ config: ALLOW_EN });
  t.after(() => app.shutdown());
  refused(await press(R.SUSPEND, 0, 100), /Unexpected value/);
  ok(await press(R.SUSPEND, 1));
  assert.deepEqual(writes(dev), [[4001, 7]]);
  assert.equal(state(R.STATUS).text, 'SuspendedEVSE');
  ok(await press(R.SUSPEND, 1), 'already suspended');
  assert.equal(writes(dev).length, 1, 'nothing sent');
  ok(await press(R.RESTART, '1'));
  assert.deepEqual(writes(dev).at(-1), [4001, 8]);
  assert.equal(dev.ocpp, 3);
  dev.ocpp = 6;
  refused(await press(R.RESTART, 1), /not suspended/);
  refused(await press(R.SUSPEND, 1), /No charge is running/);
  assert.equal(writes(dev).length, 2);
});

test('a command not shown in time: "sent, without confirmation", never success', async (t) => {
  const { app, dev, press } = await setup({ config: ALLOW_EN });
  t.after(() => app.shutdown());
  dev.ignoreWrites = true;
  refused(
    await press(R.SUSPEND, 1),
    /Sent, without confirmation \(the charger does not show it yet\)/,
  );
  assert.deepEqual(writes(dev), [[4001, 7]]);
});

test('unavailable during a charge, available, reboot', async (t) => {
  const { app, dev, press, advance } = await setup({ config: ALLOW_EN });
  t.after(() => app.shutdown());
  refused(await press(R.UNAVAILABLE, 1), /unavailable at the end of the charge/);
  assert.deepEqual(writes(dev), [[4001, 41]]);
  ok(await press(R.STOP, 1));
  assert.equal(dev.ocpp, 8);
  ok(await press(R.UNAVAILABLE, 1), 'already');
  ok(await press(R.AVAILABLE, 1));
  assert.equal(dev.ocpp, 1);
  refused(await press(R.REBOOT, 1), /the charger restarts/);
  assert.deepEqual(writes(dev).at(-1), [4001, 9]);
  await advance(MINUTE, 200);
  assert.equal(app.unit.online, true, 'read again after its restart');
});

test('"Set available": confirmed only by a known state, neither Unavailable nor Faulted', async (t) => {
  const { app, dev, press } = await setup({ config: ALLOW_EN });
  t.after(() => app.shutdown());
  const command = dev.command.bind(dev);
  for (const [after, pattern] of [
    [0, /Sent, without confirmation/],
    [9, /Sent, without confirmation/],
  ]) {
    dev.ocpp = 8;
    dev.command = (value) => {
      if (value === 40) dev.ocpp = after;
      else command(value);
    };
    refused(await press(R.AVAILABLE, 1), pattern);
  }
  dev.ocpp = 8;
  dev.command = command;
  ok(await press(R.AVAILABLE, 1));
  assert.equal(dev.ocpp, 1);
  assert.deepEqual(writes(dev), [
    [4001, 40],
    [4001, 40],
    [4001, 40],
  ]);
});

test('a command whose read back is refused: "sent, without confirmation", never "refused"', async (t) => {
  const { app, dev, press } = await setup({ config: ALLOW_EN });
  t.after(() => app.shutdown());
  const command = dev.command.bind(dev);
  dev.command = (value) => {
    command(value);
    dev.readExceptions.set(150, 2);
  };
  const ack = await press(R.SUSPEND, 1);
  refused(
    ack,
    /Sent, without confirmation \(the write was answered, the state could not be read back/,
  );
  assert.doesNotMatch(ack.error, /Refused by the charger/);
});

test('commands refused while a stop is not seen applied; the option checked right before the write', async (t) => {
  const { gladys, app, dev, press, fire, advance } = await setup({ config: ALLOW_EN });
  t.after(() => app.shutdown());
  dev.ignoreWrites = true;
  refused(await press(R.STOP, 1), /without confirmation/);
  refused(await press(R.RESTART, 1, 100), /A stop is being sent or is not seen applied/);
  await advance(2 * MINUTE, 200);
  assert.equal(app.stopGuards.size, 0);
  dev.ignoreWrites = false;
  const before = writes(dev).length;
  // A slow charger: the option is turned off while the command reads.
  dev.delay = 400;
  const ack = fire(R.SUSPEND, 1);
  await advance(200, 10);
  await gladys.fake.configUpdated({ ...ALLOW_EN, allow_commands: false });
  await advance(4 * SECOND, 50);
  refused(await ack, /disabled/);
  assert.equal(writes(dev).length, before, 'nothing sent');
});

test('a command of another charger id is refused', async (t) => {
  const { gladys, app, dev, advance } = await setup({ config: ALLOW_EN });
  t.after(() => app.shutdown());
  const ack = gladys.fake.setValue(
    { external_id: 'ext:test-integration:schneider-evlink:other' },
    { external_id: 'ext:test-integration:schneider-evlink:other:suspend-charging' },
    1,
  );
  await advance(SECOND, 50);
  refused(await ack, /Another charger/);
  assert.deepEqual(writes(dev), []);
});

test('another charger at the address: nothing published, commands refused but the stop, accepted in two clicks', async (t) => {
  const { gladys, app, dev, press, advance, state, store } = await setup({ config: ALLOW_EN });
  t.after(() => app.shutdown());
  dev.setText(4060, 'EVB1A7PAKU');
  dev.setFloat(3059, 3.5);
  await advance(31 * SECOND, 100);
  assert.match(
    status(gladys),
    /Another charger answers at this address \(EVlink Pro AC \/ EVB1A7PAKU/,
  );
  assert.equal(state(R.POWER).state, 11040, 'its values are not published');
  refused(await press(R.SUSPEND, 1), /Another charger/);
  assert.deepEqual(writes(dev), []);
  assert.match((await app.acceptCharger()).en, /Click again/);
  assert.match((await app.acceptCharger()).en, /Click again/, 'too soon: asked again');
  await advance(4 * SECOND, 100);
  assert.equal((await app.acceptCharger()).en, 'Charger accepted.');
  assert.equal(store.data.identity.reference, 'EVB1A7PAKU');
  await advance(31 * SECOND, 100);
  assert.equal(state(R.POWER).state, 3500);
  assert.equal(
    (await app.acceptCharger()).en,
    'The charger read is the one kept: nothing to accept.',
  );
  // A reference that cannot be read: not another charger, but no command.
  for (let a = 4060; a < 4070; a += 1) dev.map.set(a, 0xffff);
  await advance(31 * SECOND, 100);
  assert.equal(state(R.POWER).state, 3500);
  refused(await press(R.SUSPEND, 1), /model and commercial reference/);
  assert.deepEqual(writes(dev), []);
  // The stop goes to another charger all the same.
  dev.setText(4060, 'EVB3S22P4E');
  await advance(31 * SECOND, 100);
  ok(await press(R.STOP, 1));
  assert.deepEqual(writes(dev), [[4001, 3]]);
});

test('model and reference not served: the device is published, the commands refused', async (t) => {
  const clock = testClock({ start: NOW });
  const dev = fakeEvlink({ timers: clock.timers });
  dev.readExceptions.set(4040, 2);
  dev.readExceptions.set(4060, 2);
  const { gladys, app, press, store } = await setup({ config: ALLOW_EN, clock, dev });
  t.after(() => app.shutdown());
  assert.equal(gladys.fake.discoveredDevices[0].external_id, DEVICE);
  assert.match(status(gladys), /model and commercial reference could not be read yet/);
  assert.equal(store.data.identity, null);
  refused(await press(R.SUSPEND, 1), /model and commercial reference/);
  assert.deepEqual(writes(dev), []);
  ok(await press(R.STOP, 1));
});

test('the energy meter: a drop held, never published, taken in two clicks', async (t) => {
  const { gladys, app, dev, advance, state } = await setup({ config: EN });
  t.after(() => app.shutdown());
  dev.setEnergy(1_000_000);
  await advance(31 * SECOND, 100);
  assert.equal(state(R.ENERGY_INDEX).state, 1234.567);
  assert.match(status(gladys), /energy meter dropped from 1234.567 kWh to 1000 kWh/);
  assert.match((await app.acceptIndex()).en, /Held back/);
  await advance(4 * SECOND, 100);
  assert.equal((await app.acceptIndex()).en, 'Index accepted.');
  await advance(31 * SECOND, 100);
  assert.equal(state(R.ENERGY_INDEX).state, 1000);
  dev.setEnergy(0);
  await advance(31 * SECOND, 100);
  assert.equal(state(R.ENERGY_INDEX).state, 1000, '0 Wh is not a value');
});

test('unknown is never 0: NaN power, Init state; an optional block failing blocks nothing', async (t) => {
  const { gladys, app, dev, advance, state } = await setup({ config: EN });
  t.after(() => app.shutdown());
  const count = gladys.fake.states.length;
  dev.setFloat(3059, Number.NaN);
  dev.ocpp = 0;
  dev.readExceptions.set(4020, 4);
  await advance(31 * SECOND, 100);
  assert.equal(state(R.POWER).state, 11040, 'the last value stays');
  assert.equal(state(R.STATUS).text, 'Charging');
  assert.ok(
    gladys.fake.states
      .slice(count)
      .every((s) => s.state !== 0 || !/power/.test(s.device_feature_external_id)),
  );
  assert.match(status(gladys), /Not read this time: errors/);
  assert.equal(gladys.fake.connectionStatus.connected, true);
});

test('a core block refused: the read fails, no value published, backoff', async (t) => {
  const { gladys, app, dev, advance } = await setup({ config: EN });
  t.after(() => app.shutdown());
  dev.readExceptions.set(150, 4);
  const count = gladys.fake.states.length;
  await advance(31 * SECOND, 100);
  assert.equal(gladys.fake.connectionStatus.connected, false);
  assert.match(status(gladys), /Reading the charger failed \(refused \(exception 4\)\)/);
  assert.equal(gladys.fake.states.length, count);
});

test('getConfig() failing in `connected`: status, tried again every 30 s, then it works', async (t) => {
  const { gladys, app, dev, advance } = await setup({
    config: EN,
    getConfigFails: 1,
    create: false,
  });
  t.after(() => app.shutdown());
  assert.match(status(gladys), /configuration could not be read/);
  assert.equal(dev.reads().length, 0);
  await advance(31 * SECOND, 100);
  assert.ok(dev.reads().length > 0);
  assert.equal(gladys.fake.connectionStatus.connected, true);
});

test('/data unreadable: never overwritten, no identity learned, the commands refused', async (t) => {
  const store = memoryStore(
    { identity: { chargerId: 'garage', model: 'x', reference: 'y' } },
    {
      unreadable: true,
    },
  );
  const { gladys, app, press, advance } = await setup({ config: ALLOW_EN, store });
  t.after(() => app.shutdown());
  assert.match(status(gladys), /Next read of the charger in 30 s/, 'a whole interval first');
  await advance(31 * SECOND, 100);
  assert.equal(store.saves, 0);
  assert.match(status(gladys), /\/data\/schneider-evlink-state.json cannot be read yet/);
  refused(await press(R.SUSPEND, 1), /not known yet/);
  ok(await press(R.STOP, 1));
  assert.equal(store.saves, 0);
});

test('/data slow (3 s) at the start: read again, then the commands go and the stops are kept', async (t) => {
  const store = memoryStore({
    identity: { chargerId: CHARGER_ID, model: MODEL, reference: REFERENCE },
  });
  let release;
  store.hangLoad = new Promise((resolve) => {
    release = resolve;
  });
  const { gladys, app, press, advance } = await setup({ config: ALLOW_EN, store, boot: true });
  t.after(() => app.shutdown());
  assert.match(status(gladys), /cannot be read yet/);
  assert.equal(store.loads, 1);
  await advance(30 * SECOND, 100);
  assert.equal(store.loads, 1, 'one read at a time: a read still running is never doubled');
  refused(await press(R.SUSPEND, 1, 100), /not known yet/);
  store.hangLoad = undefined;
  release();
  await advance(SECOND, 50);
  assert.doesNotMatch(status(gladys), /cannot be read yet/);
  assert.ok(store.saves > 0, 'saved again');
  ok(await press(R.SUSPEND, 1));
  assert.deepEqual(store.data.identity, {
    chargerId: CHARGER_ID,
    model: MODEL,
    reference: REFERENCE,
  });
});

test('/data unreadable once (EIO), then readable: read again in 10 s, merged, saved', async (t) => {
  const store = memoryStore(
    {
      identity: { chargerId: CHARGER_ID, model: MODEL, reference: REFERENCE },
      lastAttemptAt: NOW - 10 * MINUTE,
    },
    { unreadable: true },
  );
  const { gladys, app, advance, press } = await setup({ config: ALLOW_EN, store });
  t.after(() => app.shutdown());
  assert.equal(store.loads, 1);
  store.unreadable = false;
  await advance(11 * SECOND, 100);
  assert.equal(store.loads, 2);
  assert.ok(store.saves > 0);
  assert.equal(store.data.lastAttemptAt, NOW - 10 * MINUTE, 'kept from the file');
  assert.doesNotMatch(status(gladys), /cannot be read yet/);
  ok(await press(R.SUSPEND, 1));
  await advance(30 * SECOND, 100);
  assert.ok(store.data.lastAttemptAt > NOW, 'the read of this run is saved');
});

test('/data not valid: never overwritten, the way out in the status, read again', async (t) => {
  const store = memoryStore({ lastAttemptAt: NOW }, { unreadable: 'corrupt' });
  const { gladys, app, advance } = await setup({ config: EN, store });
  t.after(() => app.shutdown());
  await advance(31 * SECOND, 100);
  assert.match(
    status(gladys),
    /not a valid state file: never overwritten\. Restore it, or delete it/,
  );
  assert.equal(store.saves, 0);
  assert.ok(store.loads >= 3, 'read again every 10 s');
});

test('/data read late: its stop never replaces the one held for the same charger', async (t) => {
  const store = memoryStore({
    target: TARGET,
    stops: [{ ...TARGET, since: NOW - 20 * SECOND, written: false, resends: 0 }],
  });
  let release;
  store.hangLoad = new Promise((resolve) => {
    release = resolve;
  });
  const { app, dev, press, advance } = await setup({ config: EN, store, boot: true });
  t.after(() => app.shutdown());
  dev.ignoreWrites = true;
  refused(await press(R.STOP, 1, 4 * SECOND), /without confirmation/);
  assert.equal(writes(dev).length, 1);
  store.hangLoad = undefined;
  release();
  await advance(2 * SECOND, 50);
  assert.equal(writes(dev).length, 1, 'no blind write of the stop from /data');
  assert.equal(store.data.stops.length, 1);
  assert.equal(store.data.stops[0].written, true, 'the stop held is the one saved');
});

test('nothing old republished: a device created after an outage gets no stale values', async (t) => {
  const { gladys, app, dev, advance } = await setup({ config: EN, create: false });
  t.after(() => app.shutdown());
  dev.down = true;
  await advance(4 * MINUTE, 500);
  const count = gladys.fake.states.length;
  await gladys.fake.deviceCreated(gladys.fake.discoveredDevices[0]);
  await advance(2 * SECOND, 100);
  assert.equal(gladys.fake.states.length, count);
  assert.equal(gladys.fake.connectionStatus.connected, false);
});

test('nothing old republished: values older than 2 minutes stay with Gladys, even online', async (t) => {
  const { gladys, app, advance } = await setup({
    config: { ...EN, poll_interval: 3600 },
    create: false,
  });
  t.after(() => app.shutdown());
  assert.equal(app.unit.online, true);
  await advance(3 * MINUTE, 500);
  const count = gladys.fake.states.length;
  // Never even queued (the publisher would drop it too: two guards).
  const pushed = [];
  const push = app.publisher.push.bind(app.publisher);
  app.publisher.push = (...args) => (pushed.push(args[0]), push(...args));
  await gladys.fake.deviceCreated(gladys.fake.discoveredDevices[0]);
  await app.connected({ ...EN, poll_interval: 3600 });
  await advance(2 * SECOND, 100);
  assert.equal(gladys.fake.states.length, count);
  assert.deepEqual(pushed, []);
});

test('a read begun before the click never decides a stop', async (t) => {
  const { app } = await setup({ config: EN });
  t.after(() => app.shutdown());
  const guard = app.newStopGuard({ host: HOST, port: 502, unitId: 255 });
  assert.equal(app.decideStop(guard, 6, guard.sinceMono - 1), 'ignore');
  assert.equal(app.decideStop(guard, 6, guard.sinceMono + 1), 'done');
  assert.equal(app.decideStop(guard, 3, guard.sinceMono + 1), 'resend', 'never written: written');
  assert.equal(app.decideStop(guard, undefined, guard.sinceMono + 1), 'resend', 'never written');
});

test('a written stop is written again only along an unbroken chain of reads of a charge', (t) => {
  const app = new EvlinkApp({ gladys: {}, logger: quiet, clock: () => 1_000_000 });
  t.after(() => app.shutdown());
  const at = 1_000_000 - 30 * SECOND;
  const fresh = () =>
    Object.assign(app.newStopGuard(TARGET), {
      sinceMono: at - 10,
      written: true,
      sentAt: at,
      seenMono: at,
    });
  let g = fresh();
  assert.equal(app.decideStop(g, 3, at + 5 * SECOND, at + 6 * SECOND), 'wait');
  assert.equal(app.decideStop(g, 3, at + 11 * SECOND, at + 12 * SECOND), 'wait');
  assert.equal(app.decideStop(g, 3, at + 16 * SECOND, at + 17 * SECOND), 'resend');
  g = fresh();
  assert.equal(
    app.decideStop(g, 3, at + 12 * SECOND, at + 12 * SECOND + 1),
    'interrupted',
    '> 12 s',
  );
  g = fresh();
  assert.equal(app.decideStop(g, 3, at + 11 * SECOND, at + 12 * SECOND), 'wait', '12 s: kept');
  g = fresh();
  assert.equal(app.decideStop(g, 0, at + 5 * SECOND, at + 6 * SECOND), 'wait', 'Init: a doubt');
  assert.equal(app.decideStop(g, undefined, at + 9 * SECOND, at + 10 * SECOND), 'wait');
  assert.equal(app.decideStop(g, 3, at + 14 * SECOND, at + 15 * SECOND), 'interrupted');
  assert.equal(app.decideStop(g, 1, at + 20 * SECOND, at + 21 * SECOND), 'done');
  g = fresh();
  assert.equal(app.decideStop(g, 3, at - 5, at + SECOND), 'wait', 'begun before the write');
  assert.equal(g.seenMono, at, 'it carries nothing');
  g = fresh();
  g.sentAt = undefined;
  g.seenMono = -Infinity;
  assert.equal(app.decideStop(g, 3, at + 20 * SECOND), 'interrupted', 'written before a restart');
  g = fresh();
  g.resends = 3;
  for (let i = 1; i <= 3; i += 1) {
    app.decideStop(g, 3, at + i * 5 * SECOND, at + i * 5 * SECOND + 100);
  }
  assert.equal(app.decideStop(g, 3, at + 20 * SECOND, at + 20 * SECOND + 100), 'giveup');
});

test('the transport badge: local while read, unreachable when the charger is not', async (t) => {
  const { gladys, app, dev, advance } = await setup({ config: EN });
  t.after(() => app.shutdown());
  assert.equal(gladys.fake.transports.at(-1).transport, 'local');
  dev.down = true;
  await advance(31 * SECOND, 100);
  assert.equal(gladys.fake.transports.at(-1).transport, 'unreachable');
  assert.ok(feature(R.STOP).startsWith(DEVICE));
});
