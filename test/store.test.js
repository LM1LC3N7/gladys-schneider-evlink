// -----------------------------------------------------------------------------
// /data: repaired and bounded, an unreadable file never taken for an empty
// one, a special file (FIFO) never read nor written; the real file in a
// temporary directory, removed.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROLE as R } from '../src/constants.js';
import { fileStore, normalizeMemory } from '../src/store.js';

const NOW = Date.UTC(2026, 11, 20, 10);
const stop = {
  host: '192.168.1.60',
  port: 502,
  unitId: 255,
  since: NOW - 1000,
  written: true,
  resends: 1,
};

test('a stop: kept when valid and younger than 10 minutes, never dated in the future', () => {
  assert.deepEqual(normalizeMemory({ stops: [stop, stop, { ...stop, host: 'b' }] }, NOW).stops, [
    stop,
    { ...stop, host: 'b' },
  ]);
  assert.deepEqual(normalizeMemory({ stop }, NOW).stops, [], 'only the list');
  assert.equal(normalizeMemory({ stops: [{ ...stop, since: NOW + 60_000 }] }, NOW).stops.length, 0);
  assert.equal(
    normalizeMemory({ stops: [{ ...stop, since: NOW - 11 * 60_000 }] }, NOW).stops.length,
    0,
    'older than 10 minutes',
  );
  assert.equal(normalizeMemory({ stops: [{ ...stop, since: 'x' }] }, NOW).stops.length, 0);
  assert.equal(normalizeMemory({ stops: [{ ...stop, host: 'a\nb' }] }, NOW).stops.length, 0);
  assert.equal(normalizeMemory({ stops: [{ ...stop, unitId: 1 }] }, NOW).stops.length, 0);
  assert.equal(normalizeMemory({ stops: [{ ...stop, resends: 9 }] }, NOW).stops[0].resends, 0);
  assert.equal(
    normalizeMemory({ stops: [{ ...stop, written: 'yes' }] }, NOW).stops[0].written,
    false,
  );
});

test('identity and counters: valid only', () => {
  const identity = { chargerId: 'garage', model: 'EVlink Pro AC', reference: 'EVB3S22P4E' };
  assert.deepEqual(normalizeMemory({ identity }, NOW).identity, identity);
  assert.equal(
    normalizeMemory({ identity: { ...identity, chargerId: '../x' } }, NOW).identity,
    null,
  );
  assert.equal(normalizeMemory({ identity: { ...identity, model: 'a\nb' } }, NOW).identity, null);
  assert.equal(normalizeMemory({ identity: { ...identity, reference: '' } }, NOW).identity, null);
  const counters = {
    chargerId: 'garage',
    guards: { [R.ENERGY_INDEX]: { last: { value: 10, at: NOW }, held: null } },
  };
  assert.deepEqual(normalizeMemory({ counters }, NOW).counters, counters);
  assert.equal(
    normalizeMemory(
      { counters: { ...counters, guards: { [R.ENERGY_INDEX]: { last: { value: 0, at: NOW } } } } },
      NOW,
    ).counters.guards[R.ENERGY_INDEX],
    undefined,
  );
  assert.equal(normalizeMemory({ lastAttemptAt: NOW + 5000 }, NOW).lastAttemptAt, NOW);
  assert.deepEqual(normalizeMemory([], NOW).stops, []);
  assert.equal(normalizeMemory({ target: { ...stop, port: 0 } }, NOW).target, null);
});

test('the file: 0600, a round trip, unreadable is not empty, a FIFO never read nor written', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evlink-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const store = fileStore(path);
  assert.deepEqual(await store.load(), { data: null });
  await store.save({ stop });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual((await store.load()).data, { stop });
  const corrupt = { unreadable: true, corrupt: true };
  await writeFile(path, '{not json');
  assert.deepEqual(await store.load(), corrupt);
  await writeFile(path, 'x'.repeat(20_000));
  assert.deepEqual(await store.load(), corrupt);
  const fifo = join(dir, 'fifo.json');
  execFileSync('mkfifo', [fifo]);
  const special = fileStore(fifo);
  assert.deepEqual(await special.load(), corrupt, 'a FIFO is never read');
  const folder = join(dir, 'folder.json');
  await mkdir(folder);
  assert.deepEqual(await fileStore(folder).load(), corrupt, 'a directory is not a file');
  // The temporary file of a save that is a FIFO is removed, never written into.
  execFileSync('mkfifo', [`${path}.tmp`]);
  await store.save({ stop });
  assert.deepEqual((await store.load()).data, { stop });
});

test('a stuck disk never piles writes up: one running, the last one waiting', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evlink-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const store = fileStore(path);
  const saves = [];
  for (let i = 0; i < 50; i += 1) saves.push(store.save({ n: i }));
  await Promise.all(saves);
  assert.deepEqual((await store.load()).data, { n: 49 }, 'the last one wins');
  assert.ok(new Set(saves).size <= 3, `${new Set(saves).size} writes for 50 saves`);
});

test('a disk error (EIO, EACCES) is unreadable, never empty; a missing file is empty', async () => {
  for (const code of ['EIO', 'EACCES']) {
    const store = fileStore('/data/never-opened.json', {
      openFile: async () => {
        throw Object.assign(new Error(code), { code });
      },
    });
    assert.deepEqual(await store.load(), { unreadable: true }, code);
  }
  const missing = fileStore('/data/never-opened.json', {
    openFile: async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  });
  assert.deepEqual(await missing.load(), { data: null });
});
