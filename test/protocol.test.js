// -----------------------------------------------------------------------------
// The Modbus PDUs (pure): the blocks are runs of addresses the guide lists,
// the answers are taken only at their exact size, float32 and int64 decoded
// high word first (an unknown value is never a value), the write request is
// register 4001 with one of the six command numbers, nothing else.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCKS, CMD, MAX_READ, blockOf } from '../src/constants.js';
import {
  decodeBlock,
  isWriteEcho,
  parseRead,
  readRequest,
  sizeOf,
  stringOf,
  writableCommand,
  writeRequest,
} from '../src/modbus/protocol.js';
import { floatWords, int64Words, stringWords } from './fixtures/fakeEvlink.js';

/** The addresses the guide (GEX1969300-06) lists, as start and register count. */
const LISTED = [
  [1, 1],
  [150, 1],
  [1150, 1],
  [1212, 1],
  [1213, 1],
  [1214, 1],
  [2999, 2],
  [3001, 2],
  [3003, 2],
  [3009, 2],
  [3027, 2],
  [3029, 2],
  [3031, 2],
  [3035, 2],
  [3053, 2],
  [3055, 2],
  [3057, 2],
  [3059, 2],
  [3067, 2],
  [3075, 2],
  [3083, 2],
  [3109, 2],
  [3203, 4],
  [3219, 4],
  [4000, 1],
  [4001, 1],
  [4002, 2],
  [4004, 1],
  [4005, 1],
  [4006, 1],
  [4007, 2],
  [4009, 2],
  [4011, 1],
  [4012, 2],
  [4020, 2],
  [4022, 2],
  [4024, 12],
  [4040, 10],
  [4060, 10],
];
const listed = new Set(LISTED.flatMap(([a, n]) => Array.from({ length: n }, (_, i) => a + i)));

test('every block is a run of listed registers, within one read; never 4003-4013 nor 1211', () => {
  for (const block of BLOCKS) {
    assert.ok(block.count >= 1 && block.count <= MAX_READ, block.key);
    for (let a = block.address; a < block.address + block.count; a += 1) {
      assert.ok(listed.has(a), `${block.key}: register ${a} is not in the guide`);
      // Moved by one register in the guide's revision 02: never read (TODO.md).
      assert.ok(a < 4003 || a > 4013, `${block.key}: ${a}`);
      assert.notEqual(a, 1211);
    }
    for (const [address, type] of block.points) {
      assert.ok(address >= block.address);
      assert.ok(address + sizeOf(type) <= block.address + block.count, `${block.key} ${address}`);
    }
  }
  const core = BLOCKS.filter((b) => b.core).map((b) => b.key);
  assert.deepEqual(core, ['evState', 'ocpp', 'power', 'energy']);
});

test('a read answer is taken at its exact size only', () => {
  const block = blockOf('power');
  assert.deepEqual([...readRequest(block)], [3, 0x0b, 0xf3, 0, 2]);
  assert.deepEqual(parseRead(block, Buffer.from([3, 4, 0x41, 0x30, 0, 0])), [0x4130, 0]);
  assert.equal(parseRead(block, Buffer.from([3, 2, 0, 16])), undefined);
  assert.equal(parseRead(block, Buffer.from([3, 4, 0, 16, 0, 60, 0])), undefined);
  assert.equal(parseRead(block, Buffer.from([4, 4, 0, 16, 0, 60])), undefined);
  assert.throws(() => readRequest({ key: 'x', address: 0, count: 126 }));
});

test('decoding: float32 and int64 high word first, unknown when not finite or unsafe', () => {
  assert.equal(decodeBlock(blockOf('power'), floatWords(11.5)).powerKw, 11.5);
  assert.equal(decodeBlock(blockOf('power'), [0xffff, 0xffff]).powerKw, undefined, 'NaN');
  assert.equal(decodeBlock(blockOf('power'), [0x7f80, 0]).powerKw, undefined, 'infinity');
  assert.equal(decodeBlock(blockOf('energy'), int64Words(1_234_567)).energyWh, 1_234_567);
  assert.equal(decodeBlock(blockOf('energy'), [0, 0, 0x0012, 0xd687]).energyWh, 1_234_567);
  assert.equal(decodeBlock(blockOf('energy'), [0xffff, 0xffff, 0xffff, 0xffff]).energyWh, -1);
  assert.equal(
    decodeBlock(blockOf('energy'), [0x7fff, 0xffff, 0xffff, 0xffff]).energyWh,
    undefined,
    'beyond the safe integers',
  );
  const errors = decodeBlock(blockOf('errors'), [0x0001, 0x0000, 0x8000, 0x0001]);
  assert.deepEqual(errors, { errorGroups: 0x10000, errorCodes: 0x80000001 });
  assert.equal(
    decodeBlock(blockOf('model'), stringWords('EVlink Pro AC', 10)).model,
    'EVlink Pro AC',
  );
  assert.equal(stringOf([0xffff, 0xffff]), undefined, 'reserved registers: no text');
  assert.equal(stringOf([0x4101]), undefined, 'a control byte is not a text');
  assert.deepEqual(decodeBlock(blockOf('power'), [1]), {}, 'a wrong size decodes nothing');
});

test('words in the other order: a whole number of A, V or kW is unknown, never 0', () => {
  const swap = ([a, b]) => [b, a];
  for (const amps of [6, 10, 16, 32]) {
    const block = blockOf('currents');
    const words = [...swap(floatWords(amps)), ...floatWords(0), ...floatWords(amps)];
    const values = decodeBlock(block, words);
    assert.equal(values.currentL1, undefined, `${amps} A swapped`);
    assert.equal(values.currentL2, 0, 'a real 0 stays 0 (the same in both orders)');
    assert.equal(values.currentL3, amps);
  }
  assert.equal(decodeBlock(blockOf('power'), swap(floatWords(11))).powerKw, undefined);
  assert.equal(
    decodeBlock(blockOf('power'), floatWords(0.5)).powerKw,
    0.5,
    'a small power is a value',
  );
});

test('the write: register 4001 only, the six command numbers, never anything else', () => {
  assert.deepEqual([...writeRequest(4001, CMD.STOP)], [6, 0x0f, 0xa1, 0, 3]);
  for (const value of [3, 7, 8, 9, 40, 41]) {
    assert.equal(writableCommand(value), true);
    assert.doesNotThrow(() => writeRequest(4001, value));
  }
  for (const [address, value] of [
    [4001, 0],
    [4001, 1],
    [4001, 2],
    [4001, 42],
    [4001, 3.5],
    [4001, '3'],
    [4000, 1],
    [4004, 16],
    [4005, 3],
  ]) {
    assert.throws(() => writeRequest(address, value), RangeError, `${address}=${value}`);
  }
  const request = writeRequest(4001, 3);
  assert.equal(isWriteEcho(request, Buffer.from(request)), true);
  assert.equal(isWriteEcho(request, writeRequest(4001, 7)), false);
  assert.equal(isWriteEcho(request, undefined), false);
});
