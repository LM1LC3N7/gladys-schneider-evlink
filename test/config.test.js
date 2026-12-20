import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig, parseAddress, parseChargerId } from '../src/config.js';

test('the address: IPv4 or host name, optional port, never broadcast, multicast nor control bytes', () => {
  assert.deepEqual(parseAddress('192.168.1.60'), { host: '192.168.1.60', port: 502 });
  assert.deepEqual(parseAddress(' EVlink.local:1502 '), { host: 'evlink.local', port: 1502 });
  for (const bad of [
    '0.0.0.0',
    '192.168.1.255',
    '224.0.0.1',
    '192.168.1.60\r\n',
    'a..b',
    '1.2.3',
    'host:0',
    'host:70000',
    'http://x',
    '',
  ]) {
    assert.equal(parseAddress(bad), undefined, JSON.stringify(bad));
  }
});

test('the charger id: lower case, letters, digits and -, a readable default when missing', () => {
  assert.equal(parseChargerId(' Garage '), 'garage');
  assert.equal(parseChargerId('a'), 'a');
  assert.equal(parseChargerId('x'.repeat(32)), 'x'.repeat(32));
  for (const bad of ['x'.repeat(33), '-a', 'a-', 'a:b', 'a.b', '..', 'a\nb', 'é', 3]) {
    assert.equal(parseChargerId(bad), undefined, JSON.stringify(bad));
  }
  assert.equal(normalizeConfig({}).chargerId, 'charger-1');
  assert.equal(normalizeConfig({ charger_id: '  ' }).chargerId, 'charger-1');
  assert.equal(normalizeConfig({ charger_id: 'a:b' }).chargerId, undefined);
});

test('the configuration: strict numbers, bounded, the commands off unless true', () => {
  const c = normalizeConfig({});
  assert.equal(c.allowCommands, false);
  assert.equal(c.pollInterval, 30);
  assert.equal(normalizeConfig({ allow_commands: 'yes' }).allowCommands, false);
  assert.equal(normalizeConfig({ allow_commands: 'true' }).allowCommands, true);
  assert.equal(normalizeConfig({ poll_interval: 1 }).pollInterval, 10);
  assert.equal(normalizeConfig({ poll_interval: '' }).pollInterval, 30, "'' is not 0");
  assert.equal(normalizeConfig({ poll_interval: 10.5 }).pollInterval, 30);
  assert.equal(normalizeConfig({ host: 'bad host' }).invalid, 8);
  assert.equal(normalizeConfig({ host: 'bad host' }).address, undefined);
  assert.equal(normalizeConfig({ gladys_host: 'x' }).address, undefined, 'never a gladys_ key');
});
