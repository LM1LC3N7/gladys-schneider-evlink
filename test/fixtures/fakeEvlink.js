// -----------------------------------------------------------------------------
// A fake EVlink Pro AC behind the injected `connect` (no network), on the
// timers of the test clock: Modbus TCP framing (MBAP), function 3 reads and
// function 6 writes, answers after a delay. Built from the register addresses
// of the manufacturer's guide (GEX1969300-06): a read must be one of the
// BLOCKS (same start, same count) else exception 2; a write must target 4001
// (remote command) with one of its six command numbers, else exception 2 or
// 3. A command acts like the guide says, after `applyDelay`: 3 ends the
// transaction, 7 suspends it, 8 restarts it, 40 / 41 make the charger
// available / unavailable (at the end of the transaction when one runs), 9
// restarts the charger (it closes its connections and refuses new ones for
// `rebootFor` ms). Values made up, never from a real charger.
// -----------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import { BLOCKS } from '../../src/constants.js';

export const HOST = '192.168.1.60';
export const NOW = Date.UTC(2026, 11, 20, 10, 0, 0);
export const CHARGER_ID = 'garage';
export const MODEL = 'EVlink Pro AC';
export const REFERENCE = 'EVB3S22P4E';

export const stringWords = (text, count) => {
  const bytes = Buffer.alloc(count * 2);
  bytes.write(text, 'latin1');
  return Array.from({ length: count }, (_, i) => bytes.readUInt16BE(i * 2));
};

export const floatWords = (value) => {
  const b = Buffer.alloc(4);
  b.writeFloatBE(value);
  return [b.readUInt16BE(0), b.readUInt16BE(2)];
};

export const int64Words = (value) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(BigInt(value));
  return [0, 2, 4, 6].map((i) => b.readUInt16BE(i));
};

/** A charger charging a car at 16 A on three phases, 11 kW. */
export function defaultRegisters() {
  const r = new Map();
  const put = (address, words) => words.forEach((w, i) => r.set(address + i, w));
  put(1, [8]); // C2: charging
  put(150, [3]); // Charging
  put(1212, [1, 4, 0]);
  put(2999, [...floatWords(16), ...floatWords(16), ...floatWords(16)]);
  put(3027, [...floatWords(230), ...floatWords(231), ...floatWords(229)]);
  put(3059, floatWords(11.04));
  put(3203, int64Words(1_234_567)); // 1234.567 kWh
  put(4020, [0, 0, 0, 0]);
  put(4040, stringWords(MODEL, 10));
  put(4060, stringWords(REFERENCE, 10));
  return r;
}

class FakeSocket extends EventEmitter {
  constructor(dev) {
    super();
    this.dev = dev;
    this.destroyed = false;
  }

  write(bytes) {
    if (this.destroyed) throw new Error('write after destroy');
    this.dev.handle(this, Buffer.from(bytes));
    return true;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.closeTimer) this.dev.timers.clearTimeout(this.closeTimer);
    setImmediate(() => {
      this.dev.open.delete(this);
      this.emit('close');
    });
  }

  end() {
    if (this.destroyed || this.ended) return;
    this.ended = true;
    this.closeTimer = this.dev.timers.setTimeout(() => this.destroy(), this.dev.closeDelay);
  }

  setNoDelay() {}
}

export function fakeEvlink({ timers, unitId = 255 } = {}) {
  const map = defaultRegisters();
  const dev = {
    map,
    unitId,
    open: new Set(),
    maxOpen: 0,
    /** Every request: { fc, address, count?, value? }. */
    log: [],
    connections: 0,
    refused: 0,
    down: false,
    connectDelay: 5,
    delay: 10,
    closeDelay: 0,
    /** Addresses (start of a request) that never answer, or answer an exception. */
    silent: new Set(),
    exceptions: new Map(),
    writeExceptions: new Map(),
    silentReads: new Set(),
    readExceptions: new Map(),
    /** Commands acknowledged but not applied, or applied after `applyDelay` ms. */
    ignoreWrites: false,
    applyDelay: 0,
    badEcho: false,
    /** The next requests that close the connection instead of being answered. */
    closeOnRequest: 0,
    /** A reboot: connections refused for this long. */
    rebootFor: 5_000,
    /** Becomes unavailable at the end of the transaction (command 41 during a charge). */
    unavailableAfter: false,
    timers,
    singleClient: false,
    get(address) {
      return map.get(address);
    },
    set(address, value) {
      map.set(address, value < 0 ? value + 0x10000 : value);
    },
    setFloat(address, value) {
      floatWords(value).forEach((w, i) => map.set(address + i, w));
    },
    setEnergy(wh) {
      int64Words(wh).forEach((w, i) => map.set(3203 + i, w));
    },
    setText(address, text) {
      stringWords(text, 10).forEach((w, i) => map.set(address + i, w));
    },
    get ocpp() {
      return map.get(150);
    },
    set ocpp(value) {
      map.set(150, value);
    },
    /** The effect of a command on the state (as the guide describes it). */
    command(value) {
      const ocpp = map.get(150);
      const inSession = [3, 4, 5].includes(ocpp);
      const end = () => {
        map.set(150, dev.unavailableAfter ? 8 : 6);
        dev.unavailableAfter = false;
        map.set(1, 7);
        dev.setFloat(3059, 0);
      };
      if (value === 3 && inSession) end();
      else if (value === 7 && (ocpp === 3 || ocpp === 4)) {
        map.set(150, 5);
        dev.setFloat(3059, 0);
      } else if (value === 8 && ocpp === 5) {
        map.set(150, 3);
        dev.setFloat(3059, 11.04);
      } else if (value === 40 && ocpp === 8) map.set(150, 1);
      else if (value === 41) {
        if (inSession) dev.unavailableAfter = true;
        else map.set(150, 8);
      } else if (value === 9) {
        dev.down = true;
        for (const socket of [...dev.open]) socket.destroy();
        timers.setTimeout(() => {
          dev.down = false;
          map.set(150, 1);
        }, dev.rebootFor);
      }
    },
    apply(value) {
      if (dev.ignoreWrites) return;
      const run = () => dev.command(value);
      if (dev.applyDelay > 0) timers.setTimeout(run, dev.applyDelay);
      else run();
    },
    handle(socket, frame) {
      const tid = frame.readUInt16BE(0);
      const uid = frame[6];
      const pdu = frame.subarray(7);
      const fc = pdu[0];
      const address = pdu.readUInt16BE(1);
      let entry;
      if (fc === 3) entry = { fc, address, count: pdu.readUInt16BE(3), uid };
      else if (fc === 6) entry = { fc, address, value: pdu.readUInt16BE(3), uid };
      else entry = { fc, address, uid };
      dev.log.push(entry);
      if (dev.closeOnRequest > 0) {
        dev.closeOnRequest -= 1;
        socket.destroy();
        return;
      }
      if (dev.silent.has(address) || (fc === 3 && dev.silentReads.has(address))) return;
      timers.setTimeout(() => {
        if (socket.destroyed) return;
        let answer;
        let applied;
        const exception =
          dev.exceptions.get(address) ??
          (fc === 3 ? dev.readExceptions.get(address) : dev.writeExceptions.get(address));
        if (uid !== dev.unitId) {
          answer = Buffer.from([fc | 0x80, 0x0b]);
        } else if (exception) {
          answer = Buffer.from([fc | 0x80, exception]);
        } else if (fc === 3) {
          const ok = BLOCKS.some((b) => b.address === address && b.count === entry.count);
          if (!ok) {
            answer = Buffer.from([fc | 0x80, 2]);
          } else {
            answer = Buffer.alloc(2 + entry.count * 2);
            answer[0] = fc;
            answer[1] = entry.count * 2;
            for (let i = 0; i < entry.count; i += 1) {
              answer.writeUInt16BE(map.get(address + i) ?? 0xffff, 2 + i * 2);
            }
          }
        } else if (fc === 6) {
          if (address !== 4001) {
            answer = Buffer.from([fc | 0x80, 2]);
          } else if (![3, 7, 8, 9, 40, 41].includes(entry.value)) {
            answer = Buffer.from([fc | 0x80, 3]);
          } else {
            applied = entry.value;
            answer = Buffer.from(pdu.subarray(0, 5));
            if (dev.badEcho) answer[4] ^= 1;
          }
        } else {
          answer = Buffer.from([fc | 0x80, 1]);
        }
        const out = Buffer.alloc(7 + answer.length);
        out.writeUInt16BE(tid, 0);
        out.writeUInt16BE(0, 2);
        out.writeUInt16BE(answer.length + 1, 4);
        out[6] = uid;
        answer.copy(out, 7);
        socket.emit('data', out);
        if (applied !== undefined) dev.apply(applied);
      }, dev.delay);
    },
    connect() {
      const socket = new FakeSocket(dev);
      dev.connections += 1;
      timers.setTimeout(() => {
        if (socket.destroyed) return;
        if (dev.down || (dev.singleClient && dev.open.size > 0)) {
          dev.refused += 1;
          socket.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
          return;
        }
        dev.open.add(socket);
        dev.maxOpen = Math.max(dev.maxOpen, dev.open.size);
        socket.emit('connect');
      }, dev.connectDelay);
      return socket;
    },
    writes: () => dev.log.filter((r) => r.fc === 6),
    reads: () => dev.log.filter((r) => r.fc === 3),
  };
  dev.connectFn = () => dev.connect();
  return dev;
}
