// -----------------------------------------------------------------------------
// The integration: the EVlink Pro AC typed in the configuration (its IP
// address), one read of its registers every poll interval over one Modbus TCP
// connection, the Gladys device and its states, the transport badge, the
// buttons, the commands and the stop. index.js only wires the SDK handlers to
// it (src/handlers.js).
//
// One Modbus connection at a time (the "line"), one request at a time on it:
// a poll is one session of a few reads, closed after; the commands take the
// line from a poll (the poll is dropped, nothing of it published); the stop
// takes it from anything.
//
// Identity: the Modbus map has no serial number. The device is keyed on the
// charger id of the configuration (src/devices.js). The model and the
// commercial reference read the first time for that id are kept in /data;
// a read that shows another model or reference is another charger: nothing
// of it is published and no command but the stop is sent, until the user
// accepts it (two clicks on "Accept this charger") or sets another charger
// id. A model or reference that cannot be read is not another charger, but
// commands need both, equal to those kept.
//
// Reads:
//   - never sooner than the interval after the last one: not for the test
//     button, a Discovery scan, a reconnection to Gladys, a configuration
//     saved unchanged, nor a restart (the time of the last read is kept in
//     /data, written at most once a minute, BEFORE the read); only the reads
//     that follow a command (5 s, 20 s);
//   - an answer for an old configuration (generation) publishes nothing; a
//     read begun before a command left is not applied; a value not read this
//     time is never republished as new, nor values older than 2 minutes;
//   - the energy index goes through src/guard.js: never 0, never a drop nor
//     a jump published without the user ("Accept the held index").
//
// Commands (suspend, restart, set available, set unavailable, reboot):
//   - refused unless "Allow the other commands" is on, checked on arrival
//     and again right before the write (nothing runs in between);
//   - only to the charger whose model and commercial reference are read in
//     the same session and equal to those kept; refused while a stop is sent
//     or not seen applied yet;
//   - decided on a fresh read of the charge point state in the same session,
//     never on the state in memory; one at a time, in their order of
//     arrival; confirmed only by a read that shows the state asked; else
//     "sent, without confirmation" and spaced reads; answered by 3.5 s.
// The stop (command 3) protects: never held back by the option, a command or
// a read in progress, a failed read, a backoff, a charger never read, an
// identity unknown or another one, nor a configuration not read yet (after a
// restart, a stop kept in /data that never left is written before it); every
// command that arrived before it and has not left is dropped; a refused
// connection is tried again every 250 ms for 3 s. A stop not seen applied (a
// state with no transaction) is kept in /data and checked every 5 s. Written
// again, at most 3 times, only for the charge it was written to: 15 s after
// the last write, when every read of the state since that write showed a
// transaction, never more than 12 s apart (decideStop). A gap (the charger
// unreachable, a restart, an unknown state) could hide the end of that charge
// and the start of another: the stop is let go, never written again, and the
// status says so. Also let go when a read begun after the click shows no
// transaction, after the third write left unapplied, or after 10 minutes
// without reaching the charger. A stop that never left is written when the
// charger answers again within those 10 minutes, to the charge it shows then
// (no session id is readable on every firmware: documented).
//
// In-memory times (deadlines, the time of the last read) are on a monotonic
// clock (`clock`); the guard of the energy index on the session clock (the
// wall clock at the start plus the monotonic time since); the wall clock
// (`now`) only to date /data.
// -----------------------------------------------------------------------------

import { DEVICE_TRANSPORTS, createLogger } from '@gladysassistant/integration-sdk';
import { addressKey, normalizeConfig } from './config.js';
import {
  BLOCKS,
  CMD,
  COMMAND_OF,
  COUNTERS,
  IDENTITY_BLOCKS,
  ILLEGAL_DATA_ADDRESS,
  LIMITS,
  NOT_APPLIED_EXCEPTIONS,
  PRESSED,
  REG,
  ROLE as R,
  SECOND,
  STATE_BLOCKS,
  TIMINGS,
  UNIT_ID,
  blockOf,
} from './constants.js';
import { SERVICE, buildDevice, deviceStates, idsOf, parseFeatureId } from './devices.js';
import { IndexGuard, margin } from './guard.js';
import { ERRORS, T, age, join, word } from './i18n.js';
import { interpret, sessionOf } from './model.js';
import { ERROR_KINDS, ModbusError, errorReason, openSession, tcpConnect } from './modbus/client.js';
import {
  decodeBlock,
  isWriteEcho,
  parseRead,
  readRequest,
  writeRequest,
} from './modbus/protocol.js';
import { StatePublisher } from './publisher.js';
import { fileStore, normalizeMemory } from './store.js';

/** A refusal: the message Gladys shows. */
class Refusal extends Error {}

const freshUnit = () => ({
  /** The values of the last read (only those read that time), and when it started. */
  values: undefined,
  /** The values of the last read, whatever the identity (status, identity check). */
  raw: undefined,
  readAt: -Infinity,
  online: undefined,
  failures: 0,
  wait: undefined,
  error: undefined,
  /** The blocks that failed in the last read. */
  failed: [],
  /** The model and reference read when they are not those kept: another charger. */
  mismatch: undefined,
  timer: undefined,
  running: undefined,
  followUps: new Set(),
});

const monotonic = () => performance.now();

/** The key of a charger: address, port, unit id. */
const targetKey = (t) => `${t.host}:${t.port}:${t.unitId}`;

const sameTarget = (a, b) =>
  Boolean(a && b) && a.host === b.host && a.port === b.port && a.unitId === b.unitId;

/** The value Gladys holds for a feature (`{ value, at }`, wall time), when known. */
function lastValueOf(device, featureId) {
  const feature = (device?.features ?? []).find((f) => f?.external_id === featureId);
  const value = Number(feature?.last_value);
  const at = Date.parse(feature?.last_value_changed ?? '');
  return feature?.last_value !== null &&
    feature?.last_value !== undefined &&
    Number.isFinite(value) &&
    Number.isFinite(at)
    ? { value, at }
    : undefined;
}

/**
 * Waits for `promise` at most `ms`: its outcome, or `fallback` (a function:
 * called only then, its value or rejection taken). A stuck promise never
 * holds the caller.
 */
function bounded(promise, ms, timers, fallback) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = timers.setTimeout(
        () => resolve(typeof fallback === 'function' ? fallback() : fallback),
        ms,
      );
    }),
  ]).finally(() => timers.clearTimeout(timer));
}

/**
 * What each optional command needs and shows (on the charge point state,
 * register 150): `when` the state it is sent from, `done` the state that
 * means there is nothing to do (nothing sent), `shows` the state that
 * confirms it. Anything else is refused with `otherwise`.
 */
const COMMANDS = {
  [R.SUSPEND]: {
    when: (s) => s === 3 || s === 4,
    done: (s) => s === 5,
    shows: (s) => s === 5,
    otherwise: 'noSession',
  },
  [R.RESTART]: {
    when: (s) => s === 5,
    done: (s) => s === 3,
    shows: (s) => s === 3 || s === 4,
    otherwise: 'notSuspended',
  },
  [R.AVAILABLE]: {
    when: (s) => s === 8,
    done: (s) => s !== 8,
    // A known state that is neither Unavailable nor Faulted (Init or unread proves nothing).
    shows: (s) => s !== undefined && s !== 8 && s !== 9,
    otherwise: 'unknownValue',
  },
  [R.UNAVAILABLE]: {
    when: (s) => s !== 8,
    done: (s) => s === 8,
    shows: (s) => s === 8,
    otherwise: 'unknownValue',
  },
  [R.REBOOT]: {
    when: () => true,
    done: () => false,
    shows: () => false,
    otherwise: 'unknownValue',
  },
};

export class EvlinkApp {
  constructor({
    gladys,
    logger = createLogger({ name: 'schneider-evlink' }),
    connect = tcpConnect,
    now = Date.now,
    clock = monotonic,
    timers = globalThis,
    store = fileStore(),
  }) {
    this.gladys = gladys;
    this.logger = logger;
    this.connect = connect;
    this.now = now;
    this.clock = clock;
    this.timers = timers;
    this.store = store;
    /** The session clock: the wall clock at the start + the monotonic time since. */
    this.wallStart = now();
    this.monoStart = clock();
    this.publisher = new StatePublisher({ gladys, logger, now: clock, timers });
    this.config = normalizeConfig();
    this.memory = normalizeMemory(null, now());
    /** /data could not be read: never overwritten (a guess would lose what it holds). */
    this.memoryUnreadable = false;
    /** /data was read (its content is in `memory`); it was not a valid file (status). */
    this.memoryKnown = false;
    this.memoryCorrupt = false;
    this.memoryLoaded = undefined;
    this.memoryRead = undefined;
    this.memoryTimer = undefined;
    this.unit = freshUnit();
    this.generation = 0;
    this.started = false;
    this.configRead = false;
    /** Counts the configurations saved; the last one saved (src/handlers.js onConfigUpdated). */
    this.configSeq = 0;
    this.savedRaw = undefined;
    /** The time of the last read sent to the charger (monotonic). */
    this.lastAttemptAt = -Infinity;
    this.lastStatus = undefined;
    this.published = undefined;
    this.badge = undefined;
    /** Optional blocks the firmware does not serve (until a restart), and those answered once. */
    this.absent = new Set();
    this.answered = new Set();
    /** Optional blocks that failed: { failures in a row, skipped until read number }; reads done. */
    this.optional = new Map();
    this.polls = 0;
    /** The session on the line: { kind: 'read' | 'command' | 'protect' | 'check', abort(), done }. */
    this.active = undefined;
    /** Commands and stops waiting for the line (a poll does not start meanwhile). */
    this.reserved = 0;
    /** The commands waiting, in order, and the worker running them. */
    this.queue = [];
    this.worker = undefined;
    /** The stops waiting, and their worker. */
    this.stops = [];
    this.stopWorker = undefined;
    /** Counts the stops: a command that arrived before the current count gives way. */
    this.protectSeq = 0;
    /** When the last write left (a read begun before it is not applied). */
    this.lastSentAt = -Infinity;
    /** The stops not seen applied, one per charger (targetKey). */
    this.stopGuards = new Map();
    /** How the last stop let go when it was not seen applied: { kind, at } (status). */
    this.stopNote = undefined;
    this.checking = false;
    /** Counter guards: role -> IndexGuard, for `counterId` (session dates). */
    this.counterGuards = new Map();
    this.counterId = undefined;
    this.savedCounters = undefined;
    /** The reference read from /data, unchanged since: its wall date is kept there. */
    this.keptWall = undefined;
    /** The first press of "Accept the held index": { chargerId, list, at, listedAt }. */
    this.pendingAccept = undefined;
    /** The first press of "Accept this charger": { chargerId, model, reference, at }. */
    this.pendingCharger = undefined;
  }

  /** The monotonic clock (every in-memory time). */
  mono() {
    return this.clock();
  }

  /** The stop held for the charger of the configuration (else any other one held), or undefined. */
  get stopGuard() {
    const target = this.target();
    return (
      (target && this.stopGuards.get(targetKey(target))) ?? this.stopGuards.values().next().value
    );
  }

  /** The stop held for `target`, or undefined. */
  guardOf(target) {
    return target ? this.stopGuards.get(targetKey(target)) : undefined;
  }

  /** Whether `guard` is still the stop held for its charger. */
  alive(guard) {
    return Boolean(guard) && this.stopGuards.get(targetKey(guard.target)) === guard;
  }

  /** The session clock (ms since epoch): never moved by a wall clock set by NTP. */
  sessionNow() {
    return this.wallStart + (this.mono() - this.monoStart);
  }

  /** The charger of the configuration: { host, port, unitId }, or undefined. */
  target() {
    const a = this.config.address;
    return a ? { host: a.host, port: a.port, unitId: UNIT_ID } : undefined;
  }

  /** The charger id of the last read, when its identity did not contradict the one kept. */
  get chargerId() {
    return this.unit.values?.chargerId;
  }

  // --- /data ----------------------------------------------------------------

  /**
   * Loads /data; the first read is waited for 2 s at most. Unreadable or too
   * slow: never overwritten, nothing learned (identity) and read again every
   * 10 s, one read at a time (a read still running is never doubled), until
   * it is read: then what it holds is taken (adoptMemory).
   */
  loadMemory() {
    if (!this.memoryLoaded) {
      this.memoryLoaded = (async () => {
        const settled = await bounded(this.readMemory(), TIMINGS.storeWait, this.timers, 'slow');
        if (settled === 'slow' && !this.memoryKnown) {
          this.memoryUnreadable = true;
          this.logger.warn(
            'EVlink: /data/schneider-evlink-state.json too slow to read: never overwritten, read again',
          );
          // The timer never starts a second read while this one runs (readMemory).
          this.armMemoryRetry();
        }
      })();
    }
    return this.memoryLoaded;
  }

  /** One read of /data at a time; its outcome taken when it ends, however late. */
  readMemory() {
    if (!this.memoryRead) {
      this.memoryRead = Promise.resolve()
        .then(() => this.store.load())
        .catch(() => ({ unreadable: true }))
        .then((result) => this.adoptMemory(result))
        .finally(() => {
          this.memoryRead = undefined;
        });
    }
    return this.memoryRead;
  }

  /** /data read again in 10 s (unless a read is running: its end decides). */
  armMemoryRetry() {
    if (this.closed || this.memoryTimer) return;
    this.memoryTimer = this.timers.setTimeout(() => {
      this.memoryTimer = undefined;
      if (!this.closed && !this.memoryKnown) this.readMemory();
    }, TIMINGS.storeRetry);
  }

  /**
   * The outcome of a read of /data. Unreadable: kept unread (read again).
   * Read: merged with what this run learned meanwhile, which wins (the
   * charger of the last read, the time of the last read, the stops held,
   * the guard of the meter once built); the rest (identity, the meter guard
   * not built yet, the stops kept) is taken from the file; the stops it
   * holds are resumed (never in place of one held for the same charger);
   * then saved.
   */
  adoptMemory(result) {
    if (this.closed || this.memoryKnown) return;
    if (!result || result.unreadable) {
      if (!this.memoryUnreadable || this.memoryCorrupt !== Boolean(result?.corrupt)) {
        this.logger.warn(
          `EVlink: /data/schneider-evlink-state.json ${result?.corrupt ? 'is not valid' : 'cannot be read'}: never overwritten, read again every 10 s`,
        );
      }
      this.memoryUnreadable = true;
      this.memoryCorrupt = Boolean(result?.corrupt);
      this.lastStatus = undefined;
      this.armMemoryRetry();
      return;
    }
    const late = this.memoryUnreadable;
    const kept = normalizeMemory(result.data ?? null, this.now());
    const ram = this.memory;
    const attempts = [ram.lastAttemptAt, kept.lastAttemptAt].filter((v) => v !== null);
    this.memory = {
      target: ram.target ?? kept.target,
      lastAttemptAt: attempts.length > 0 ? Math.max(...attempts) : null,
      identity: ram.identity ?? kept.identity,
      stops: kept.stops,
      counters: this.counterId ? ram.counters : kept.counters,
    };
    this.memoryKnown = true;
    this.memoryUnreadable = false;
    this.memoryCorrupt = false;
    if (this.memoryTimer) {
      this.timers.clearTimeout(this.memoryTimer);
      this.memoryTimer = undefined;
    }
    if (late) {
      this.logger.warn('EVlink: /data read at last: its stops resumed, saved again');
      this.published = undefined;
      this.lastStatus = undefined;
      // The meter guard built meanwhile is kept, and saved at the next read.
      this.savedCounters = undefined;
    }
    this.resumeKeptStops(kept.stops);
    // A stop clicked before /data was read is saved now (no save went before).
    const stops = this.stopsToKeep();
    const changed = JSON.stringify(stops) !== JSON.stringify(kept.stops);
    this.memory.stops = stops;
    if (late || changed) this.saveLater();
    if (late) this.updateStatus().catch(() => {});
  }

  /** Writes /data; false when it failed or took longer than 2 s (it may still land later). */
  async saveMemory() {
    if (this.memoryUnreadable || !this.memoryKnown) {
      return false;
    }
    try {
      const saved = await bounded(
        Promise.resolve()
          .then(() => this.store.save(this.memory))
          .then(() => true),
        TIMINGS.storeWait,
        this.timers,
        false,
      );
      if (!saved) this.logger.warn('EVlink: saving the state to /data takes too long');
      return saved;
    } catch (err) {
      this.logger.warn(`EVlink: saving the state to /data failed: ${err?.code ?? 'error'}`);
      return false;
    }
  }

  /** A save nobody waits for (its outcome is logged by saveMemory). */
  saveLater() {
    this.saveMemory().catch(() => {});
  }

  /** The stops not seen applied, as /data keeps them. */
  stopsToKeep() {
    return [...this.stopGuards.values()].map((g) => ({
      ...g.target,
      since: g.since,
      written: g.written,
      resends: g.resends,
    }));
  }

  /** The stops not seen applied, in /data (or none). */
  persistStop() {
    const stops = this.stopsToKeep();
    if (JSON.stringify(stops) === JSON.stringify(this.memory.stops ?? [])) {
      return Promise.resolve(true);
    }
    this.memory.stops = stops;
    return this.saveMemory();
  }

  /**
   * Stops read from /data (younger than 10 minutes, src/store.js). One that
   * never left is written at once to the charger it was meant for, without a
   * read first (it may then reach a charge started since the click: the
   * charger gives no session identity readable on every firmware), then
   * checked every 5 s like any stop. One already written is only checked:
   * never written again (the restart is a gap in the reads, so the charge
   * read now may be a later one); a read showing no transaction lets it go,
   * a transaction lets it go with a note. A stop already held for that
   * charger is kept as it is.
   */
  resumeKeptStops(stops) {
    for (const kept of stops ?? []) {
      const target = { host: kept.host, port: kept.port, unitId: kept.unitId };
      if (this.guardOf(target)) continue;
      const guard = this.newStopGuard(target);
      guard.since = kept.since;
      // Its age goes on from the click (wall dates, checked in src/store.js).
      guard.sinceMono = this.mono() - Math.max(0, this.now() - kept.since);
      guard.written = kept.written;
      guard.resends = kept.resends;
      this.stopGuards.set(targetKey(target), guard);
      if (kept.written) {
        this.logger.warn('EVlink: a stop kept in /data is checked (never written again)');
        this.armStopCheck(guard, 0);
        continue;
      }
      this.logger.warn('EVlink: a stop kept in /data never left: written now');
      this.queueStop({ target, received: this.mono(), fromBoot: true });
    }
  }

  /**
   * At the start of the container, before the configuration is read: /data
   * is read and the stops it keeps (not seen applied before the restart)
   * resumed (resumeKeptStops). A /data too slow or unreadable gives its
   * stops when it is read at last (loadMemory).
   */
  async boot() {
    await this.loadMemory();
  }

  // --- Lifecycle -------------------------------------------------------------

  /**
   * `fresh`: started for a new address while running (a read may go at
   * once); otherwise (container start) the first read waits for the interval
   * after the last read kept in /data.
   */
  async start(raw = {}, { fresh = false } = {}) {
    this.stop();
    // Set at once: a `connected` or a configuration saved during this start
    // compares with it (never a restart, never a read before the interval).
    this.config = normalizeConfig(raw);
    const generation = this.generation;
    await this.unit.running;
    await this.loadMemory();
    if (generation !== this.generation) {
      return;
    }
    this.unit = freshUnit();
    this.absent.clear();
    this.answered.clear();
    this.optional.clear();
    this.pendingCharger = undefined;
    this.published = undefined;
    this.badge = undefined;
    this.lastStatus = undefined;
    this.publisher.start();
    if (!this.config.address || !this.config.chargerId) {
      await this.publishAll();
      return;
    }
    await this.setStatus(false, this.status());
    if (generation !== this.generation) {
      return;
    }
    const wait = fresh ? 0 : this.firstWait();
    if (wait > 0) {
      this.schedule(wait);
      await this.publishAll();
      return;
    }
    await this.tick();
  }

  /** The wait before the first read after a container start, from the time kept in /data. */
  firstWait() {
    if (this.memoryUnreadable) {
      // The time of the last read is unknown: a whole interval (as if it were now).
      this.lastAttemptAt = Math.max(this.lastAttemptAt, this.mono());
      return this.interval;
    }
    const stored = this.memory.lastAttemptAt;
    if (stored === null) {
      return 0;
    }
    this.lastAttemptAt = Math.max(this.lastAttemptAt, this.mono() - (this.now() - stored));
    // A read may have left up to a minute after the time kept (written at most once a minute).
    const due = stored + TIMINGS.attemptWriteEvery + this.interval;
    return Math.min(this.interval, Math.max(0, due - this.now()));
  }

  stop() {
    this.generation += 1;
    this.clearTimer();
    if (this.configTimer) {
      this.timers.clearTimeout(this.configTimer);
      this.configTimer = undefined;
    }
    for (const handle of this.unit.followUps) {
      this.timers.clearTimeout(handle);
    }
    this.unit.followUps.clear();
    // A read or a command of this configuration ends; a stop or a check has its own target.
    if (this.active && ['read', 'command'].includes(this.active.kind)) {
      this.active.abort('stopped');
    }
    this.publisher.stop();
  }

  /** The container stops: every timer, the check of the stop too (it is in /data). */
  shutdown() {
    this.stop();
    for (const guard of this.stopGuards.values()) {
      if (guard.timer) this.timers.clearTimeout(guard.timer);
      guard.timer = undefined;
    }
    if (this.memoryTimer) {
      this.timers.clearTimeout(this.memoryTimer);
      this.memoryTimer = undefined;
    }
    this.closed = true;
  }

  clearTimer() {
    if (this.unit.timer) {
      this.timers.clearTimeout(this.unit.timer);
      this.unit.timer = undefined;
    }
  }

  /**
   * Connected to Gladys. The first time, start; after a reconnection, resend
   * what Gladys keeps in memory only (status, Discovery list, badge) and the
   * recent states, without reading the charger.
   */
  async connected(raw = {}) {
    this.configRead = true;
    if (!this.started) {
      this.started = true;
      await this.start(raw);
      return;
    }
    if (this.needsRestart(raw)) {
      await this.start(raw, { fresh: true });
      return;
    }
    const previous = this.config;
    this.config = normalizeConfig(raw);
    this.published = undefined;
    this.badge = undefined;
    this.lastStatus = undefined;
    this.gladys.forgetPublishedStates?.();
    this.rescheduleOnNewInterval(previous);
    await this.publishAll();
  }

  /**
   * Connected to Gladys: reads the configuration, tried again every 30 s
   * while it fails (with a status), forever, then `connected`.
   */
  async onConnected(getConfig) {
    if (this.configTimer) {
      this.timers.clearTimeout(this.configTimer);
      this.configTimer = undefined;
    }
    // A configuration saved after this request was sent wins over its answer.
    const seq = this.configSeq;
    let raw;
    try {
      raw = await getConfig();
    } catch (err) {
      this.logger.warn(`EVlink: reading the configuration failed: ${err.message}`);
      this.lastStatus = undefined;
      await this.setStatus(false, T.configUnreadable);
      if (!this.closed) {
        this.configTimer = this.timers.setTimeout(() => {
          this.configTimer = undefined;
          this.onConnected(getConfig).catch(() => {});
        }, TIMINGS.configRetry);
      }
      return;
    }
    await this.inOrder(() => {
      if (seq !== this.configSeq) {
        this.logger.debug('EVlink: configuration read before a newer save: the newer one kept');
        return this.connected(this.savedRaw);
      }
      return this.connected(raw);
    });
  }

  /** Configurations (read or saved) applied one at a time, in their order of arrival. */
  inOrder(fn) {
    const run = (this.configChain ?? Promise.resolve()).then(fn);
    this.configChain = run.catch(() => {});
    return run;
  }

  /** A new address or charger id restarts (an interval, the option, the language only apply). */
  needsRestart(raw) {
    const next = normalizeConfig(raw);
    return (
      JSON.stringify(next.address ?? null) !== JSON.stringify(this.config.address ?? null) ||
      next.invalid !== this.config.invalid ||
      next.chargerId !== this.config.chargerId
    );
  }

  rescheduleOnNewInterval(previous) {
    const u = this.unit;
    if (
      this.config.pollInterval !== previous.pollInterval &&
      this.config.address &&
      !u.running &&
      u.online !== false &&
      u.timer
    ) {
      this.schedule();
    }
  }

  /**
   * The configuration saved: applied in order of arrival, the last one wins
   * (each one waits for the one before it).
   */
  configUpdated(raw = {}) {
    // Counted on arrival: a `getConfig()` answer that left before it is stale.
    this.configSeq += 1;
    this.savedRaw = raw;
    return this.inOrder(() => this.applyConfig(raw));
  }

  async applyConfig(raw) {
    this.configRead = true;
    if (!this.started) {
      this.started = true;
      await this.start(raw, { fresh: true });
      return;
    }
    if (this.needsRestart(raw)) {
      await this.start(raw, { fresh: true });
      return;
    }
    const previous = this.config;
    this.config = normalizeConfig(raw);
    this.rescheduleOnNewInterval(previous);
    if (this.config.allowCommands !== previous.allowCommands) {
      this.logger.info(
        `EVlink: the other commands ${this.config.allowCommands ? 'allowed' : 'disabled'}`,
      );
    }
    if (this.config.language !== previous.language) {
      this.published = undefined;
    }
    await this.publishAll();
  }

  async setStatus(connected, message) {
    const key = JSON.stringify([connected, message ?? null]);
    if (key === this.lastStatus) {
      return;
    }
    this.lastStatus = key;
    await this.gladys
      .setConnectionStatus(connected, message)
      .catch((err) => this.logger.warn(`setConnectionStatus failed: ${err.message}`));
  }

  // --- The line (one Modbus connection at a time) ------------------------------

  /**
   * Runs `fn(session)` on its own connection to `target`; the line is held
   * until it ends. The only lock of the line: a session opens only once no
   * other holds it (a stop ends any other session first and waits for its
   * end). `yieldTo()`: checked right before the line is taken, with no
   * `await` in between; true gives the turn up. `retryUntil`: a refused
   * connection is tried again every 250 ms until then (nothing is sent
   * before the connection, so this never repeats a write).
   */
  async useLine(kind, target, timeoutMs, fn, { retryUntil, yieldTo } = {}) {
    while (this.active) {
      if (kind === 'protect' && this.active.kind !== 'protect') {
        this.active.abort('line taken');
      }
      await this.active.done;
    }
    if (yieldTo?.()) {
      throw Object.assign(new ModbusError(ERROR_KINDS.ABORTED, 'turn given up'), {
        yielded: true,
      });
    }
    let finish;
    const record = {
      kind,
      aborted: false,
      opener: undefined,
      session: undefined,
      done: new Promise((resolve) => {
        finish = resolve;
      }),
      abort: (message) => {
        record.aborted = true;
        record.opener?.abort();
        record.session?.abort(message);
      },
    };
    this.active = record;
    try {
      let session;
      for (;;) {
        const attemptMs =
          retryUntil === undefined
            ? timeoutMs
            : Math.min(timeoutMs, Math.max(100, retryUntil - this.mono()));
        record.opener = openSession({
          host: target.host,
          port: target.port,
          unitId: target.unitId,
          connect: this.connect,
          timeoutMs: attemptMs,
          timers: this.timers,
          now: () => this.mono(),
        });
        try {
          session = await record.opener.promise;
          break;
        } catch (err) {
          const again =
            err.kind === ERROR_KINDS.UNREACHABLE &&
            !record.aborted &&
            retryUntil !== undefined &&
            this.mono() + TIMINGS.connectRetry < retryUntil;
          if (!again) {
            throw err;
          }
        }
        await new Promise((resolve) => this.timers.setTimeout(resolve, TIMINGS.connectRetry));
        if (record.aborted) {
          throw new ModbusError(ERROR_KINDS.ABORTED, 'line taken');
        }
      }
      record.session = session;
      if (record.aborted) {
        session.abort();
        throw new ModbusError(ERROR_KINDS.ABORTED, 'line taken');
      }
      return await fn(session, record);
    } finally {
      // The line is free only once the connection is closed (never two at once).
      await record.session?.close();
      if (this.active === record) {
        this.active = undefined;
      }
      finish();
    }
  }

  /** Ends the session on the line when it is one of `kinds`, and waits for its end. */
  async takeLine(kinds) {
    const current = this.active;
    if (current && kinds.includes(current.kind)) {
      current.abort('line taken');
      await current.done;
    }
  }

  /** One block read in `session`: its raw values decoded (src/modbus/protocol.js). */
  async readBlock(session, block, options) {
    const pdu = await session.request(readRequest(block), options);
    const words = parseRead(block, pdu);
    if (words === undefined) {
      // An answer of the wrong size: the session is not trusted any more.
      session.fail(new ModbusError(ERROR_KINDS.PROTOCOL, 'answer of the wrong size'));
      throw new ModbusError(ERROR_KINDS.PROTOCOL, 'answer of the wrong size', { sent: true });
    }
    return decodeBlock(block, words);
  }

  /** Blocks read now and interpreted together (any failure throws). */
  async readValues(session, keys, options) {
    const raw = {};
    for (const key of keys) {
      Object.assign(raw, await this.readBlock(session, blockOf(key), options));
    }
    return interpret(raw);
  }

  // --- Polling ---------------------------------------------------------------

  /** The poll interval (ms). */
  get interval() {
    return this.config.pollInterval * SECOND;
  }

  /** The earliest time the next polling read may go: the interval after the last one. */
  get due() {
    return this.lastAttemptAt + this.interval;
  }

  /** The next read: after its backoff, else the interval; never sooner than the interval after the last read. */
  schedule(delay) {
    const u = this.unit;
    this.clearTimer();
    if (this.closed) return;
    let wait = delay ?? (u.online === false ? u.wait : this.interval);
    wait = Math.max(wait ?? this.interval, Math.min(this.interval, this.due - this.mono()), 0);
    const generation = this.generation;
    u.timer = this.timers.setTimeout(() => {
      u.timer = undefined;
      if (generation === this.generation && u === this.unit) {
        this.tick().catch(() => this.logger.error('EVlink refresh failed'));
      }
    }, wait);
  }

  /** One read at a time: a tick during a read joins it. */
  tick() {
    const u = this.unit;
    if (!u.running) {
      u.running = this.run().finally(() => {
        u.running = undefined;
      });
    }
    return u.running;
  }

  /** Keeps the time of this read; in /data BEFORE the read, at most once a minute (2 s at most). */
  async noteAttempt() {
    this.lastAttemptAt = this.mono();
    const now = this.now();
    const stored = this.memory.lastAttemptAt;
    if (stored === null || now - stored >= TIMINGS.attemptWriteEvery || now < stored) {
      this.memory.lastAttemptAt = now;
      await this.saveMemory();
    }
  }

  async run() {
    const generation = this.generation;
    const target = this.target();
    if (!target || !this.config.chargerId) {
      return;
    }
    if (this.active || this.reserved > 0) {
      // A command, a stop or a check holds the line: the poll waits for the next turn
      // (never sooner than the interval: their own reads follow them at 5 s).
      this.schedule();
      return;
    }
    await this.noteAttempt();
    if (generation !== this.generation) {
      return;
    }
    if (this.active || this.reserved > 0) {
      this.schedule();
      return;
    }
    const startedAt = this.mono();
    let result;
    let failure;
    try {
      result = await this.useLine(
        'read',
        target,
        TIMINGS.connectTimeout,
        (session) => this.readAll(session),
        { yieldTo: () => this.reserved > 0 || this.stops.length > 0 },
      );
    } catch (err) {
      failure = err;
    }
    if (generation !== this.generation) {
      return;
    }
    let delay;
    if (failure?.kind === ERROR_KINDS.ABORTED) {
      this.logger.debug('EVlink: read dropped, a command took the line');
    } else if (failure) {
      delay = this.failed(failure);
    } else if (startedAt <= this.lastSentAt) {
      // Begun before a command left: it may show the state before it.
      this.logger.debug('EVlink: read begun before a command, not applied');
    } else {
      await this.applyRead(result, startedAt);
    }
    if (generation !== this.generation) {
      return;
    }
    await this.publishAll();
    if (generation === this.generation) {
      this.schedule(delay);
    }
  }

  /**
   * Every block, one after the other, the identity first. A core block
   * refused fails the read; an optional block refused with "illegal data
   * address" before it was ever answered is not served by this firmware (not
   * read again until a restart); any other refusal leaves its values unknown
   * this time. A timeout, a closed connection or a wrong answer fails the
   * whole read when it hits a core block; on an optional one, the values
   * already read are kept and the rest waits for the next read.
   */
  async readAll(session) {
    const raw = {};
    const failed = [];
    /** When the charge point state was read (the stop decides on it). */
    let ocppSpan;
    this.polls += 1;
    let dead = false;
    for (const block of BLOCKS) {
      if (this.absent.has(block.key)) {
        continue;
      }
      if (dead || (!block.core && this.polls < (this.optional.get(block.key)?.skipUntil ?? 0))) {
        if (block.core) {
          throw new ModbusError(ERROR_KINDS.CLOSED, 'session lost on an optional block', {
            sent: true,
          });
        }
        failed.push(block.key);
        continue;
      }
      let values;
      const from = this.mono();
      try {
        values = await this.readBlock(session, block, { timeoutMs: TIMINGS.requestTimeout });
      } catch (err) {
        if (block.core || err.kind === ERROR_KINDS.ABORTED) {
          throw err;
        }
        failed.push(block.key);
        if (err.kind === ERROR_KINDS.REFUSED) {
          if (err.code === ILLEGAL_DATA_ADDRESS && !this.answered.has(block.key)) {
            failed.pop();
            this.absent.add(block.key);
            this.logger.info(`EVlink: the firmware does not serve the ${block.key} registers`);
            continue;
          }
        } else {
          dead = true;
        }
        this.optionalFailed(block.key);
        this.logger.warn(`EVlink: reading the ${block.key} registers failed (${errorReason(err)})`);
        continue;
      }
      this.answered.add(block.key);
      this.optional.delete(block.key);
      Object.assign(raw, values);
      if (block.key === 'ocpp') ocppSpan = { from, to: this.mono() };
    }
    return { values: interpret(raw), failed, ocppSpan };
  }

  /**
   * An optional block failed: after LIMITS.optionalFailures failures in a row
   * it is skipped for LIMITS.optionalSkip reads (never blocking the others).
   */
  optionalFailed(key) {
    const entry = this.optional.get(key) ?? { failures: 0, skipUntil: 0 };
    entry.failures += 1;
    if (entry.failures >= LIMITS.optionalFailures) {
      entry.failures = 0;
      entry.skipUntil = this.polls + LIMITS.optionalSkip;
    }
    this.optional.set(key, entry);
  }

  /** The model and reference kept for the charger id of the configuration, else undefined. */
  knownIdentity() {
    const id = this.memory.identity;
    return id && id.chargerId === this.config.chargerId ? id : undefined;
  }

  /** Whether `values` show a model or reference other than those kept (another charger). */
  contradicts(values, id = this.knownIdentity()) {
    if (!id) return false;
    return (
      (values.model !== undefined && values.model !== id.model) ||
      (values.reference !== undefined && values.reference !== id.reference)
    );
  }

  /** A read: the values of this read only (a value not read is unknown). */
  async applyRead({ values, failed, ocppSpan }, startedAt) {
    const u = this.unit;
    u.online = true;
    u.failures = 0;
    u.wait = undefined;
    u.error = undefined;
    u.readAt = startedAt;
    u.failed = failed;
    u.raw = values;
    const target = this.target();
    if (!sameTarget(target, this.memory.target)) {
      this.memory.target = target;
      this.saveLater();
    }
    // The stop sees the raw state, whatever the identity (it was sent to this address).
    this.observe(values, ocppSpan ?? { from: startedAt, to: this.mono() });
    if (sessionOf(values.ocpp) === false) {
      // No transaction now: what the last stop could not do is no news any more.
      this.stopNote = undefined;
    }
    const chargerId = this.config.chargerId;
    if (this.contradicts(values)) {
      if (!u.mismatch) this.logger.warn('EVlink: another charger answers at this address');
      u.mismatch = { model: values.model, reference: values.reference };
      u.values = undefined;
      return;
    }
    u.mismatch = undefined;
    if (
      !this.knownIdentity() &&
      !this.memoryUnreadable &&
      values.model !== undefined &&
      values.reference !== undefined
    ) {
      // The first identity read for this charger id: kept (another one later is another charger).
      this.memory.identity = { chargerId, model: values.model, reference: values.reference };
      this.published = undefined;
      this.saveLater();
    }
    const copy = { ...values, chargerId };
    await this.guardCounters(copy);
    if (u.raw !== values) {
      // A newer read arrived meanwhile.
      return;
    }
    u.values = copy;
  }

  /** A failed read: the delay before the next one. */
  failed(err) {
    const u = this.unit;
    const reason = errorReason(err);
    const wait = Math.max(
      this.interval,
      TIMINGS.backoff[Math.min(u.failures, TIMINGS.backoff.length - 1)],
    );
    u.failures += 1;
    u.online = false;
    u.wait = wait;
    u.error = reason;
    this.logger.warn(`EVlink: ${reason}; next try in ${Math.round(u.wait / 1000)} s`);
    return u.wait;
  }

  // --- Status ------------------------------------------------------------------------

  /** Notes added to every status: the stop held or given up, the index held. */
  notes(text) {
    let out = text;
    const held = this.stopGuard;
    if (held) {
      out = join(
        out,
        held.written
          ? T.stopHeld(age(Math.max(0, this.now() - held.since)), held.resends)
          : T.stopWaiting(age(Math.max(0, this.now() - held.since))),
      );
    } else if (this.stopNote) {
      const note = {
        expired: T.stopExpired,
        unseen: T.stopUnseen,
        givenUp: T.stopGivenUp,
        interrupted: T.stopInterrupted,
      };
      out = join(out, note[this.stopNote.kind]);
    }
    if (this.memoryUnreadable) {
      out = join(out, this.memoryCorrupt ? T.dataCorrupt : T.dataRetry);
    }
    for (const [, guard] of this.counterGuards) {
      if (guard.held) out = join(out, T.indexHeld(guard.held));
    }
    return out;
  }

  /** The connection status of the configuration screen. */
  status() {
    const u = this.unit;
    const c = this.config;
    if (!c.address) {
      return this.notes(c.invalid ? T.invalid(c.invalid) : T.noHost);
    }
    if (!c.chargerId) {
      return this.notes(T.badChargerId);
    }
    if (u.online === false) {
      const wait = age(u.wait ?? this.interval);
      return this.notes(
        [ERROR_KINDS.UNREACHABLE, ERROR_KINDS.TIMEOUT, ERROR_KINDS.CLOSED].includes(u.error)
          ? T.unreachable(addressKey(c.address), wait)
          : T.failing(u.error ?? 'error', wait),
      );
    }
    if (u.online === undefined) {
      return this.notes(
        u.timer && this.due > this.mono() ? T.waiting(age(this.due - this.mono())) : T.connecting,
      );
    }
    if (u.mismatch) {
      return this.notes(T.otherCharger(this.knownIdentity(), u.mismatch));
    }
    if (!u.values) {
      return this.notes(T.connecting);
    }
    let text = T.connected(u.values.chargerId, u.values);
    if (u.failed.length > 0) {
      text = join(text, T.missingBlocks(u.failed.join(', ')));
    }
    if (!this.knownIdentity()) {
      text = join(text, this.memoryUnreadable ? T.identityNotKept : T.identityUnread);
    }
    return this.notes(text);
  }

  async updateStatus() {
    await this.setStatus(
      this.unit.online === true &&
        Boolean(this.config.address) &&
        Boolean(this.unit.values) &&
        this.mono() - this.unit.readAt <= TIMINGS.freshFor + this.interval,
      this.status(),
    );
  }

  // --- Energy index ------------------------------------------------------------------

  /** Session dates of wall dates (Gladys, /data), never later than now. */
  toSession(ref) {
    if (!ref || !Number.isFinite(ref.at)) return ref;
    const sessionNow = this.sessionNow();
    return { ...ref, at: Math.min(ref.at - (this.now() - sessionNow), sessionNow) };
  }

  /** The guards of `chargerId` (from Gladys and /data the first time), on the session clock. */
  countersOf(chargerId) {
    if (this.counterId !== chargerId) {
      this.counterGuards = new Map();
      this.counterId = chargerId;
      this.pendingAccept = undefined;
      this.savedCounters = undefined;
      this.keptWall = undefined;
      const saved =
        this.memory.counters?.chargerId === chargerId ? this.memory.counters.guards : {};
      const device = this.createdDevice(chargerId);
      const ids = idsOf(this.gladys, chargerId);
      const sessionNow = this.sessionNow();
      for (const role of COUNTERS) {
        const kept = saved[role]
          ? {
              last: this.toSession(saved[role].last),
              held: this.toSession(saved[role].held),
            }
          : undefined;
        const guard = new IndexGuard(
          this.toSession(lastValueOf(device, ids.feature(role))),
          kept,
          sessionNow,
        );
        this.counterGuards.set(role, guard);
        const last = guard.last;
        if (last && kept?.last && last.value === kept.last.value && last.at === kept.last.at) {
          // Unchanged since /data: its wall date stays there (never the bounded one).
          this.keptWall = { role, value: last.value, at: last.at, wall: saved[role].last.at };
        }
      }
    }
    return this.counterGuards;
  }

  /** Drops from `values` every counter its guard holds back; keeps the guards in /data. */
  async guardCounters(values) {
    const guards = this.countersOf(values.chargerId);
    const at = this.sessionNow();
    for (const role of COUNTERS) {
      if (values[role] === undefined) continue;
      if (!guards.get(role).accept(values[role], at)) {
        delete values[role];
      }
    }
    this.persistCounters();
  }

  /** The guards in /data (wall dates), when something changed; never waited for. */
  persistCounters() {
    if (!this.counterId) return;
    const offset = this.now() - this.sessionNow();
    const kept = this.keptWall;
    const state = { chargerId: this.counterId, guards: {} };
    for (const [role, guard] of this.counterGuards) {
      const s = guard.state();
      if (!s.last) continue;
      const toWall = (ref) => {
        if (!ref || !Number.isFinite(ref.at)) return ref;
        if (
          ref === s.last &&
          kept?.role === role &&
          ref.value === kept.value &&
          ref.at === kept.at
        ) {
          return { ...ref, at: kept.wall };
        }
        return { ...ref, at: Math.round(ref.at + offset) };
      };
      state.guards[role] = { last: toWall(s.last), held: toWall(s.held) };
    }
    const key = JSON.stringify([
      [...this.counterGuards].map(([, g]) => [g.last, g.held]),
      Math.round(offset / 60_000),
      this.counterId,
    ]);
    if (key === this.savedCounters) return;
    this.memory.counters = state;
    this.saveMemory().then((ok) => {
      if (ok) this.savedCounters = key;
    });
  }

  /**
   * "Accept the held index", two presses: the first lists the value held;
   * the second, from 3 s to 5 minutes later, accepts exactly that one (a
   * value held since that moved beyond what the charger may have drawn since
   * the first press is not accepted).
   */
  async acceptIndex() {
    const chargerId = this.counterId;
    const held = [...this.counterGuards]
      .filter(([, g]) => g.held)
      .map(([role, g]) => ({
        role,
        direction: g.held.direction,
        from: g.held.from,
        to: g.held.to,
      }));
    const pending = this.pendingAccept;
    this.pendingAccept = undefined;
    const mono = this.mono();
    const elapsed = pending ? mono - pending.at : undefined;
    if (
      pending &&
      pending.chargerId === chargerId &&
      elapsed >= TIMINGS.acceptAfter &&
      elapsed <= TIMINGS.acceptWithin
    ) {
      const accepted = [];
      const skipped = [];
      const now = this.sessionNow();
      for (const item of pending.list) {
        const guard = this.counterGuards.get(item.role);
        const h = guard?.held;
        if (
          h &&
          h.from === item.from &&
          h.direction === item.direction &&
          h.to >= item.to &&
          h.to - item.to <= margin(pending.listedAt, now)
        ) {
          guard.acceptHeld();
          accepted.push(item);
        } else {
          skipped.push(item);
        }
      }
      this.persistCounters();
      this.logger.info(`EVlink: index accepted by the user: ${accepted.length > 0 ? 'yes' : 'no'}`);
      return T.accept.done(accepted, skipped);
    }
    if (!chargerId || held.length === 0) {
      return T.accept.nothing;
    }
    this.pendingAccept = { chargerId, list: held, at: mono, listedAt: this.sessionNow() };
    return T.accept.confirm(held);
  }

  /**
   * "Accept this charger", two presses: the first shows the model and
   * reference read now that are not those kept; the second, 3 s to 5 minutes
   * later and while the same ones are still read, keeps them for this charger
   * id (the device, its history and its scenes stay). Read again at the next
   * poll; never a read sooner than the interval.
   */
  async acceptCharger() {
    const mismatch = this.unit.mismatch;
    const pending = this.pendingCharger;
    this.pendingCharger = undefined;
    const chargerId = this.config.chargerId;
    if (!mismatch || !chargerId || !mismatch.model || !mismatch.reference) {
      return mismatch ? T.charger.unreadable : T.charger.nothing;
    }
    const elapsed = pending ? this.mono() - pending.at : undefined;
    if (
      pending &&
      pending.chargerId === chargerId &&
      pending.model === mismatch.model &&
      pending.reference === mismatch.reference &&
      elapsed >= TIMINGS.acceptAfter &&
      elapsed <= TIMINGS.acceptWithin
    ) {
      if (this.memoryUnreadable) {
        return T.charger.notSaved;
      }
      this.memory.identity = {
        chargerId,
        model: mismatch.model,
        reference: mismatch.reference,
      };
      this.unit.mismatch = undefined;
      this.published = undefined;
      const saved = await this.saveMemory();
      this.logger.info('EVlink: another charger accepted by the user');
      this.lastStatus = undefined;
      await this.updateStatus();
      return saved ? T.charger.done : T.charger.notSaved;
    }
    this.pendingCharger = { chargerId, ...mismatch, at: this.mono() };
    return T.charger.confirm(mismatch);
  }

  // --- Gladys ----------------------------------------------------------------

  createdDevice(chargerId = this.chargerId) {
    if (!chargerId) return undefined;
    const id = idsOf(this.gladys, chargerId).device;
    return (this.gladys.devices ?? []).find((d) => d?.external_id === id);
  }

  /** Every created device of this integration (another charger id included). */
  createdDevices() {
    return (this.gladys.devices ?? []).filter(
      (d) => typeof d?.external_id === 'string' && d.external_id.includes(`:${SERVICE}:`),
    );
  }

  async publishAll() {
    const generation = this.generation;
    await this.publishDevices();
    if (generation !== this.generation) {
      return;
    }
    this.queueStates();
    await this.flush();
    if (generation !== this.generation) {
      return;
    }
    await this.publishBadge();
    if (generation !== this.generation) {
      return;
    }
    await this.updateStatus();
  }

  async flush() {
    await this.publisher
      .flush()
      .catch((err) => this.logger.warn(`Sending to Gladys failed: ${err.message}`));
  }

  /** The device, once the charger answered with an identity that does not contradict the one kept. */
  async publishDevices() {
    const values = this.unit.values;
    if (this.unit.online !== true || !values?.chargerId) {
      return;
    }
    const kept = this.knownIdentity();
    const devices = [
      buildDevice(this.gladys, {
        chargerId: values.chargerId,
        model: values.model ?? kept?.model,
        reference: values.reference ?? kept?.reference,
        firmware: values.firmware,
        language: this.config.language,
      }),
    ];
    const json = JSON.stringify(devices);
    if (json === this.published) {
      return;
    }
    try {
      await this.gladys.publishDiscoveredDevices(devices);
      this.published = json;
    } catch (err) {
      this.logger.warn(`Publishing the discovered devices failed: ${err.message}`);
    }
  }

  createdFeatures(chargerId = this.chargerId) {
    return new Set((this.createdDevice(chargerId)?.features ?? []).map((f) => f?.external_id));
  }

  /** Pushes the given values (only these) to the created features of `chargerId`. */
  queueValues(values, chargerId, created = this.createdFeatures(chargerId), at = this.mono()) {
    if (!chargerId) return;
    const states = deviceStates(idsOf(this.gladys, chargerId), values);
    for (const { device_feature_external_id: id, ...value } of states) {
      if (created.has(id)) {
        this.publisher.push(id, value, at);
      }
    }
  }

  /** The last values, only when recent (never an old read republished as new). */
  queueStates(created) {
    const u = this.unit;
    if (u.online === true && u.values && this.mono() - u.readAt <= TIMINGS.freshFor) {
      this.queueValues(u.values, u.values.chargerId, created, u.readAt);
    }
  }

  async publishBadge() {
    const online = this.unit.online;
    if (online === undefined && this.config.address) {
      return;
    }
    const current = this.chargerId ? idsOf(this.gladys, this.chargerId).device : undefined;
    const entries = this.createdDevices().map((d) => ({
      external_id: d.external_id,
      transport:
        online === true && d.external_id === current
          ? DEVICE_TRANSPORTS.LOCAL
          : DEVICE_TRANSPORTS.UNREACHABLE,
    }));
    if (entries.length === 0) {
      return;
    }
    const json = JSON.stringify(entries);
    if (json === this.badge) {
      return;
    }
    try {
      await this.gladys.publishTransports(entries);
      this.badge = json;
    } catch (err) {
      this.logger.warn(`Transport badge failed: ${err.message}`);
    }
  }

  /** A device was created (or updated): send its recent values at once. */
  async deviceCreated(device) {
    this.badge = undefined;
    const created = this.createdFeatures();
    for (const f of device?.features ?? []) {
      created.add(f?.external_id);
    }
    this.queueStates(created);
    await this.flush();
    await this.publishBadge();
  }

  async deviceDeleted(device) {
    this.badge = undefined;
    if (typeof device?.external_id === 'string') {
      this.publisher.forget(device.external_id);
    }
  }

  /** The Discovery tab asks for a scan: the device sent again (no read). */
  async scan() {
    this.published = undefined;
    await this.publishDevices();
  }

  // --- Configuration button ------------------------------------------------------

  /** A read now, unless the last one is more recent than the interval (then its result). */
  async testConnection() {
    if (!this.config.address || !this.config.chargerId) {
      return this.status();
    }
    const u = this.unit;
    if (u.running) {
      await u.running;
      return this.status();
    }
    if (this.mono() < this.due) {
      const waited = T.waiting(age(this.due - this.mono()));
      return Number.isFinite(this.lastAttemptAt) && u.online !== undefined
        ? join(join(this.status(), T.lastRead(age(this.mono() - this.lastAttemptAt))), waited)
        : waited;
    }
    this.clearTimer();
    await this.tick();
    return this.status();
  }

  // --- Commands --------------------------------------------------------------------

  refusal(text) {
    return new Refusal(word(text, this.config.language));
  }

  async setValue(_device, feature, value) {
    // The deadlines count from the arrival of the command, before any wait.
    const received = this.mono();
    const parsed = parseFeatureId(feature?.external_id);
    if (!parsed || COMMAND_OF[parsed.role] === undefined) {
      throw this.refusal(ERRORS.readOnly);
    }
    if (parsed.role === R.STOP) {
      // The stop: never held back by its value, the option, a read or the identity; before
      // the configuration is read (Gladys unreachable), to the charger of the last read.
      if (!this.configRead && !this.target()) {
        // /data holds the charger of the last read (loaded once, 2 s at most).
        await this.loadMemory();
      }
      const target =
        this.target() ?? (this.configRead ? undefined : (this.memory.target ?? undefined));
      if (!target) {
        throw this.refusal(ERRORS.noHost);
      }
      return this.protect(received, target);
    }
    if (value !== PRESSED && value !== String(PRESSED)) {
      throw this.refusal(ERRORS.badValue);
    }
    if (!this.config.allowCommands) {
      throw this.refusal(ERRORS.disabled);
    }
    if (!this.target() || !this.config.chargerId) {
      throw this.refusal(ERRORS.noHost);
    }
    if (parsed.chargerId !== this.config.chargerId) {
      throw this.refusal(ERRORS.otherDevice);
    }
    if (this.stops.length > 0 || this.stopWorker || this.guardOf(this.target())) {
      // A command after a stop not seen applied yet could start again what it stops.
      throw this.refusal(ERRORS.stopRunning);
    }
    if (this.queue.length >= LIMITS.queue) {
      throw this.refusal(ERRORS.busy);
    }
    return this.enqueue({ role: parsed.role, chargerId: parsed.chargerId }, received);
  }

  /**
   * Queues a command; answers by 3.5 s after its arrival: its outcome, or,
   * when it is still waiting its turn or its answer, what is known then (it
   * goes on in the background).
   */
  async enqueue(plan, received) {
    const job = {
      plan,
      received,
      seq: this.protectSeq,
      generation: this.generation,
      target: this.target(),
      state: { written: false },
    };
    job.done = new Promise((resolve) => {
      job.resolve = resolve;
    });
    this.queue.push(job);
    this.runQueue();
    const answerIn = Math.max(0, received + TIMINGS.commandAnswerBy - this.mono());
    let timer;
    const outcome = await new Promise((resolve) => {
      timer = this.timers.setTimeout(() => resolve({ late: true }), answerIn);
      job.done.then(resolve);
    });
    this.timers.clearTimeout(timer);
    if (outcome.late) {
      job.done.then((o) => {
        if (o.error) {
          this.logger.warn(`EVlink: ${plan.role} after the ack: ${o.error.message}`);
        }
      });
      if (!job.state.written) {
        throw this.refusal(ERRORS.queued);
      }
      throw this.refusal(ERRORS.sentUnconfirmed(word(ERRORS.noAnswerYet, this.config.language)));
    }
    if (outcome.error) {
      throw outcome.error;
    }
    return undefined;
  }

  /** The worker of the commands: one session, the jobs one after the other. */
  runQueue() {
    if (this.worker) {
      return;
    }
    this.reserved += 1;
    this.worker = (async () => {
      try {
        while (this.queue.length > 0) {
          // The stops first, all of them.
          while (this.stopWorker) {
            await this.stopWorker;
          }
          await this.takeLine(['read', 'check']);
          if (this.queue.length === 0) break;
          const job = this.queue[0];
          if (!sameTarget(job.target, this.target()) || job.generation !== this.generation) {
            this.queue.shift();
            job.resolve({ error: this.refusal(ERRORS.configChanged) });
            continue;
          }
          try {
            await this.useLine(
              'command',
              job.target,
              TIMINGS.commandConnectMax,
              (session) => this.drain(session, job.target),
              // Checked right before the line is taken: a stop arrived meanwhile goes first.
              { yieldTo: () => this.stops.length > 0 || Boolean(this.stopWorker) },
            );
          } catch (err) {
            if (err.yielded) {
              continue;
            }
            // The connection failed or was taken: the job in front answers it.
            const front = this.queue[0];
            if (front && front === job && !job.started) {
              this.queue.shift();
              job.resolve({ error: this.commandError(err, job) });
            }
          }
        }
      } finally {
        this.reserved -= 1;
        this.worker = undefined;
      }
    })();
  }

  /** Runs the queued jobs for `target` on one session. */
  async drain(session, target) {
    while (this.queue.length > 0) {
      if (this.stops.length > 0) {
        // A stop waits: the session ends, the stop goes, the queue after it.
        return;
      }
      const job = this.queue[0];
      if (!sameTarget(job.target, target)) {
        return;
      }
      this.queue.shift();
      job.started = true;
      let outcome;
      try {
        await this.commandSession(session, job);
        outcome = {};
      } catch (err) {
        outcome = { error: this.commandError(err, job) };
        if ((!(err instanceof Refusal) || err.sessionDead) && !err?.beforeSend) {
          // The session failed: the next jobs open a new one.
          job.resolve(outcome);
          return;
        }
      }
      job.resolve(outcome);
    }
  }

  /** The answer to Gladys of a command that did not end confirmed. */
  commandError(err, job) {
    const { plan, state } = job;
    if (err?.beforeSend && state.written) {
      // An earlier write of the same command left: never "not sent".
      this.followUp();
      return this.refusal(ERRORS.sentUnconfirmed(err.message));
    }
    if (err instanceof Refusal || err?.beforeSend) {
      if (state.written) this.followUp();
      return err;
    }
    const reason = errorReason(err);
    if (!state.written) {
      this.logger.warn(`EVlink: command NOT sent (${plan.role}): ${reason}`);
      if (err?.kind === ERROR_KINDS.LATE) {
        return this.refusal(ERRORS.tooSlow);
      }
      if (err?.kind === ERROR_KINDS.ABORTED) {
        return this.refusal(
          job.seq !== this.protectSeq ? ERRORS.protectMeanwhile : ERRORS.configChanged,
        );
      }
      return this.refusal(ERRORS.notSent(reason));
    }
    if (state.refused) {
      this.logger.warn(`EVlink: command refused by the charger (${plan.role}): ${reason}`);
      this.followUp();
      return this.refusal(ERRORS.refused(reason));
    }
    this.followUp();
    this.logger.warn(`EVlink: command sent, NOT confirmed (${plan.role}): ${reason}`);
    return this.refusal(ERRORS.sentUnconfirmed(reason));
  }

  /** The checks before every write, on the latest configuration. */
  checkCommand(job) {
    if (!this.config.allowCommands) {
      throw this.refusal(ERRORS.disabled);
    }
    if (
      job.generation !== this.generation ||
      !sameTarget(job.target, this.target()) ||
      job.plan.chargerId !== this.config.chargerId
    ) {
      throw this.refusal(ERRORS.configChanged);
    }
    if (
      job.seq !== this.protectSeq ||
      this.stops.length > 0 ||
      this.stopWorker ||
      this.guardOf(job.target)
    ) {
      throw this.refusal(ERRORS.protectMeanwhile);
    }
  }

  /** Reads now in the session; a failure is a refusal (nothing sent), the session dead unless refused. */
  async freshRead(session, keys, timeoutMs) {
    try {
      return await this.readValues(session, keys, { timeoutMs });
    } catch (err) {
      if (err.kind === ERROR_KINDS.ABORTED) {
        throw err;
      }
      const refusal = this.refusal(ERRORS.unknownState(errorReason(err)));
      if (err.kind !== ERROR_KINDS.REFUSED) {
        refusal.sessionDead = true;
      }
      throw refusal;
    }
  }

  /**
   * Reads the charge point state in `session` every 500 ms until `shows`
   * holds or `until` (monotonic) passes: `{ state }`, the state that
   * confirms, else the last one read (or undefined). Only reads begun after
   * the write count. A read that fails ends it: `{ state, error }` (the
   * write itself was answered: a failed read back is never a refusal of it).
   * `onRead(state, from, to)` sees every read.
   */
  async confirmLoop(session, shows, until, onRead) {
    let last;
    for (;;) {
      const from = this.mono();
      try {
        last = (await this.readValues(session, STATE_BLOCKS, { timeoutMs: TIMINGS.requestTimeout }))
          .ocpp;
      } catch (err) {
        if (err.kind === ERROR_KINDS.ABORTED) throw err;
        return { state: last, error: err };
      }
      onRead?.(last, from, this.mono());
      if (shows(last) || this.mono() + TIMINGS.confirmEvery >= until) {
        return { state: last };
      }
      await new Promise((resolve) => this.timers.setTimeout(resolve, TIMINGS.confirmEvery));
    }
  }

  async commandSession(session, job) {
    const { plan, state } = job;
    // A queued command starts within 15 s of its arrival, or never.
    const startBy = job.received + TIMINGS.queueWindow;
    const left = () => startBy - this.mono();
    const readMs = Math.min(TIMINGS.commandReadMax, left());
    if (readMs < TIMINGS.commandMinRead) {
      throw this.refusal(ERRORS.tooSlow);
    }
    this.checkCommand(job);
    // The identity and the state, read now in this very session.
    let identity;
    try {
      identity = await this.readValues(session, IDENTITY_BLOCKS, { timeoutMs: readMs });
    } catch (err) {
      if (err.kind === ERROR_KINDS.ABORTED) throw err;
      // Not served by this firmware, or not answered: no command without an identity.
      const refusal = this.refusal(ERRORS.unknownIdentity);
      if (err.kind !== ERROR_KINDS.REFUSED) refusal.sessionDead = true;
      throw refusal;
    }
    const kept = this.knownIdentity();
    if (identity.model === undefined || identity.reference === undefined || !kept) {
      throw this.refusal(ERRORS.unknownIdentity);
    }
    if (this.contradicts(identity, kept)) {
      throw this.refusal(ERRORS.otherDevice);
    }
    const fresh = await this.freshRead(session, STATE_BLOCKS, readMs);
    this.checkCommand(job);
    const rule = COMMANDS[plan.role];
    const ocpp = fresh.ocpp;
    if (ocpp === undefined) {
      throw this.refusal(ERRORS.unknownValue);
    }
    this.noteValues(fresh, job.target);
    if (rule.done(ocpp)) {
      this.logger.info(`EVlink: ${plan.role}: already the state asked, nothing sent`);
      return;
    }
    if (!rule.when(ocpp)) {
      throw this.refusal(ERRORS[rule.otherwise]);
    }
    const command = COMMAND_OF[plan.role];
    const request = writeRequest(REG.COMMAND, command);
    const sendBy = this.mono() + TIMINGS.commandMinSend + TIMINGS.commandMinRead;
    this.logger.info(`EVlink: ${plan.role} (command ${command})`);
    let echo;
    try {
      echo = await session.request(request, {
        timeoutMs: TIMINGS.requestTimeout,
        startBy: Math.min(sendBy, startBy + TIMINGS.commandMinSend),
        beforeSend: () => {
          // The option, the configuration and a stop, right before the write.
          this.checkCommand(job);
          // The write that leaves counts: never "not sent" after it.
          state.written = true;
          this.lastSentAt = this.mono();
        },
      });
    } catch (err) {
      if (err.kind === ERROR_KINDS.REFUSED && NOT_APPLIED_EXCEPTIONS.has(err.code)) {
        state.refused = true;
      }
      throw err;
    }
    if (!isWriteEcho(request, echo)) {
      session.fail(new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write'));
      throw new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write', { sent: true });
    }
    this.followUp();
    if (command === CMD.REBOOT) {
      // The charger restarts: nothing to read back now, and this session is over.
      const refusal = this.refusal(
        ERRORS.sentUnconfirmed(word(ERRORS.rebooting, this.config.language)),
      );
      refusal.sessionDead = true;
      throw refusal;
    }
    // Confirmed only by a read that shows the state asked.
    const { state: back, error: readError } = await this.confirmLoop(
      session,
      rule.shows,
      job.received + TIMINGS.confirmUntil,
    );
    if (back !== undefined) this.noteValues(interpret({ ocpp: back }), job.target);
    if (!rule.shows(back)) {
      let reason;
      if (readError) {
        reason = ERRORS.readBackFailed(errorReason(readError));
      } else if (command === CMD.UNAVAILABLE && sessionOf(back) === true) {
        reason = ERRORS.atSessionEnd;
      } else {
        reason = ERRORS.notShownYet;
      }
      const refusal = this.refusal(ERRORS.sentUnconfirmed(word(reason, this.config.language)));
      if (readError && readError.kind !== ERROR_KINDS.REFUSED) refusal.sessionDead = true;
      throw refusal;
    }
    this.logger.info(`EVlink: ${plan.role} confirmed by the charger`);
  }

  /** The charge point state a command or a stop read: in memory and to Gladys in the background. */
  noteValues(values, target) {
    const u = this.unit;
    // Only the charger of the configuration: a stop held for an old address shows nothing.
    if (u.online !== true || !u.values || !sameTarget(target, this.target())) {
      return;
    }
    const copy = {};
    for (const key of ['ocpp', R.STATUS]) {
      if (values[key] !== undefined) copy[key] = values[key];
    }
    if (Object.keys(copy).length === 0) return;
    Object.assign(u.values, copy);
    if (u.raw) Object.assign(u.raw, copy);
    this.queueValues(copy, u.values.chargerId);
    this.flush().catch(() => {});
  }

  // --- The stop (protective) ---------------------------------------------------

  /**
   * The stop clicked: queued before anything (it ends a read, a command or a
   * check on the line), answered by 3.5 s after the click.
   */
  async protect(received, target) {
    // Every command that arrived before this stop and has not left gives way.
    this.protectSeq += 1;
    const job = this.queueStop({ target, received });
    const answerIn = Math.max(0, received + TIMINGS.commandAnswerBy - this.mono());
    let timer;
    const outcome = await new Promise((resolve) => {
      timer = this.timers.setTimeout(() => resolve({ late: true }), answerIn);
      job.done.then(resolve);
    });
    this.timers.clearTimeout(timer);
    if (outcome.late) {
      if (!job.state.written) {
        throw this.refusal(ERRORS.stopPending);
      }
      throw this.refusal(ERRORS.stopUnconfirmed(word(ERRORS.noAnswerYet, this.config.language)));
    }
    if (outcome.error) {
      throw outcome.error;
    }
    return undefined;
  }

  /**
   * Queues a stop: in the order of the clicks. A click for the same target
   * still waiting is joined. The poll, a command or a check on the line is
   * ended at once (synchronously).
   */
  queueStop({ target, received, fromBoot = false }) {
    let job = this.stops.find((j) => !j.running && sameTarget(j.target, target));
    if (job) {
      return job;
    }
    job = { target, received, fromBoot, state: { written: false } };
    job.done = new Promise((resolve) => {
      job.resolve = resolve;
    });
    this.stops.push(job);
    if (this.active && this.active.kind !== 'protect') {
      this.active.abort('line taken');
    }
    this.runStops();
    return job;
  }

  /** The worker of the stops: before anything else on the line. */
  runStops() {
    if (this.stopWorker) {
      return;
    }
    this.reserved += 1;
    this.stopWorker = (async () => {
      try {
        while (this.stops.length > 0) {
          const job = this.stops[0];
          job.running = true;
          try {
            await this.sendStop(job);
          } catch (err) {
            this.logger.warn(`EVlink: stop failed: ${err.message}`);
            job.resolve({ error: this.refusal(ERRORS.notSent(errorReason(err))) });
          }
          this.stops.shift();
        }
      } finally {
        this.reserved -= 1;
        this.stopWorker = undefined;
        if (this.queue.length > 0) this.runQueue();
      }
    })();
  }

  newStopGuard(target) {
    return {
      target,
      /** The click (wall, /data and status) and its monotonic time (the reads that count). */
      since: this.now(),
      sinceMono: this.mono(),
      written: false,
      sentAt: undefined,
      /**
       * The start of the last read that showed the charge the stop was
       * written to (or the last write): the chain of reads, never broken
       * by more than TIMINGS.stopContinuity, that alone allows a rewrite.
       */
      seenMono: -Infinity,
      resends: 0,
      timer: undefined,
    };
  }

  /**
   * What a read of the state says of a stop (`from`, `to`: when that read of
   * register 150 began and ended, monotonic):
   *   - 'ignore': begun before the click;
   *   - 'done': no transaction (nothing left to stop);
   *   - never written: 'resend' (its first write), or 'expire' after 10 minutes;
   *   - written: 'wait' while the charger had no time to apply it (15 s),
   *     for a read begun before the last write, and for an unknown state (a
   *     doubt never rewrites a stop); 'interrupted' when the reads since the
   *     write left a gap longer than TIMINGS.stopContinuity (a restart, the
   *     charger unreachable, a state unknown for long): the charge may be a
   *     later one, never written again; 'resend' 15 s after the last write
   *     when every read since showed a transaction without a gap; 'giveup'
   *     once written 4 times.
   * A transaction read without a gap carries the chain on (guard.seenMono).
   */
  decideStop(guard, ocpp, from, to = this.mono()) {
    if (from <= guard.sinceMono) {
      return 'ignore';
    }
    const session = sessionOf(ocpp);
    if (session === false) {
      return 'done';
    }
    if (!guard.written) {
      return this.mono() - guard.sinceMono > TIMINGS.stopLifetime ? 'expire' : 'resend';
    }
    if (session === undefined || from < guard.sentAt) {
      return 'wait';
    }
    if (guard.sentAt === undefined || !(to - guard.seenMono <= TIMINGS.stopContinuity)) {
      return 'interrupted';
    }
    guard.seenMono = Math.max(guard.seenMono, from);
    if (from < guard.sentAt + TIMINGS.applyDelay) {
      return 'wait';
    }
    return guard.resends >= LIMITS.stopResends ? 'giveup' : 'resend';
  }

  /**
   * One stop: one write of command 3 without a read first, then the reads
   * that alone confirm it (every 500 ms until 3.2 s after the click). A
   * refused connection, a closed connection, a timeout or a wrong answer
   * before the write left is tried again every 250 ms until 3 s after the
   * click. Not confirmed: kept (in /data) and checked every 5 s. Nothing
   * waits on /data longer than 200 ms here: the next check is armed before
   * any save.
   */
  async sendStop(job) {
    const { target, state } = job;
    const retryUntil = Math.max(job.received, this.mono()) + TIMINGS.commandSendBy;
    // One stop held per charger: a stop to another address never lets this one go.
    let guard = this.guardOf(target);
    if (!guard) {
      guard = this.newStopGuard(target);
      this.stopGuards.set(targetKey(target), guard);
    } else if (!job.fromBoot) {
      // A new click: a new stop (its own writes, from now).
      guard.since = this.now();
      guard.sinceMono = Math.min(this.mono(), job.received);
      guard.written = false;
      guard.sentAt = undefined;
      guard.seenMono = -Infinity;
      guard.resends = 0;
    }
    if (!job.fromBoot) {
      this.stopNote = undefined;
    }
    // In /data before the first byte, so a restart writes it again; a save that fails or
    // hangs never holds the stop back (200 ms at most).
    await bounded(
      this.persistStop().catch(() => false),
      TIMINGS.stopSaveWait,
      this.timers,
      false,
    );
    let back;
    let readError;
    const attempt = async (session) => {
      const request = writeRequest(REG.COMMAND, CMD.STOP);
      const echo = await session.request(request, {
        timeoutMs: Math.max(250, Math.min(TIMINGS.requestTimeout, retryUntil - this.mono())),
        beforeSend: () => {
          state.written = true;
          const at = this.mono();
          this.lastSentAt = at;
          if (this.alive(guard)) {
            // Written meanwhile by a check (never expected: a check gives way to a click): a resend.
            if (guard.written) guard.resends += 1;
            guard.written = true;
            guard.sentAt = at;
            // The chain starts at the write: the charge running now is the one it stops.
            guard.seenMono = at;
          }
        },
      });
      if (!isWriteEcho(request, echo)) {
        session.fail(new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write'));
        throw new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write', { sent: true });
      }
      ({ state: back, error: readError } = await this.confirmLoop(
        session,
        (s) => sessionOf(s) === false,
        job.received + TIMINGS.confirmUntil,
        // Every read back carries the chain on (a transaction read right after the write).
        (s, from, to) => {
          if (this.alive(guard)) this.decideStop(guard, s, from, to);
        },
      ));
    };
    const AGAIN = [ERROR_KINDS.CLOSED, ERROR_KINDS.TIMEOUT, ERROR_KINDS.PROTOCOL];
    let failure;
    this.logger.info('EVlink: stop charging (command 3)');
    for (;;) {
      try {
        await this.useLine('protect', target, TIMINGS.connectTimeout, attempt, { retryUntil });
        failure = undefined;
        break;
      } catch (err) {
        failure = err;
        // Tried again only while nothing left: a stop written is checked, never rewritten blind.
        if (
          state.written ||
          !AGAIN.includes(err?.kind) ||
          this.mono() + TIMINGS.connectRetry >= retryUntil
        ) {
          break;
        }
        await new Promise((resolve) => this.timers.setTimeout(resolve, TIMINGS.connectRetry));
      }
    }
    const confirmed = sessionOf(back) === false;
    if (this.alive(guard)) {
      if (confirmed) {
        this.dropStopGuard(guard, 'applied');
      } else {
        // Armed first: a stuck /data never holds the next check.
        this.armStopCheck(guard);
        this.persistStop().catch(() => {});
      }
    }
    if (state.written) {
      // The reads that follow publish the state.
      this.followUp();
    }
    if (back !== undefined) this.noteValues(interpret({ ocpp: back }), target);
    this.lastStatus = undefined;
    this.updateStatus().catch(() => {});
    let result;
    if (confirmed) {
      this.logger.info('EVlink: stop confirmed by the charger');
      result = {};
    } else if (failure) {
      const reason = errorReason(failure);
      this.logger.warn(`EVlink: stop failed (${reason})`);
      if (!state.written) {
        result = { error: this.refusal(ERRORS.stopPending) };
      } else if (failure.kind === ERROR_KINDS.REFUSED && NOT_APPLIED_EXCEPTIONS.has(failure.code)) {
        result = { error: this.refusal(ERRORS.stopRefused(reason)) };
      } else {
        result = { error: this.refusal(ERRORS.stopUnconfirmed(reason)) };
      }
    } else {
      // Written and answered: a read back that failed is never a refusal of the stop.
      const why = readError
        ? word(ERRORS.readBackFailed(errorReason(readError)), this.config.language)
        : word(ERRORS.notShownYet, this.config.language);
      result = { error: this.refusal(ERRORS.stopUnconfirmed(why)) };
    }
    job.resolve(result);
  }

  /** Whether a click or a command waits or runs: a check gives way to them (they are newer). */
  checkMustYield() {
    return (
      this.stops.length > 0 ||
      Boolean(this.stopWorker) ||
      this.queue.length > 0 ||
      Boolean(this.worker)
    );
  }

  /**
   * The periodic check of the stop: reads the state, then writes the stop
   * again only when `decideStop` says so. Never ends another session: it
   * waits for the line, and gives its turn up (tried again a second later)
   * to a click or a command waiting or running; a click ends it. Right
   * before its write, it gives way again if a click or a command arrived.
   */
  async runCheck(guard) {
    if (!this.alive(guard)) return;
    if (this.mono() - guard.sinceMono > TIMINGS.stopLifetime) {
      // 10 minutes after the click: never sent (expired), or sent and never read back.
      this.giveUpStop(guard, guard.written ? 'unseen' : 'expired');
      return;
    }
    if (this.checkMustYield() || this.checking) {
      this.armStopCheck(guard, TIMINGS.checkYield);
      return;
    }
    const outcome = { decision: undefined, back: undefined, written: false, yielded: false };
    this.checking = true;
    try {
      await this.useLine(
        'check',
        guard.target,
        TIMINGS.connectTimeout,
        async (session) => {
          const startedAt = this.mono();
          let value;
          try {
            value = await this.readValues(session, STATE_BLOCKS);
          } catch (err) {
            if (err.kind === ERROR_KINDS.ABORTED) throw err;
            // A state that cannot be read: unknown (a stop never written goes, a written one waits).
            value = undefined;
            if (err.kind !== ERROR_KINDS.REFUSED) throw err;
          }
          if (!this.alive(guard)) return;
          outcome.back = value?.ocpp;
          outcome.decision = this.decideStop(guard, value?.ocpp, startedAt);
          if (outcome.decision !== 'resend') return;
          const request = writeRequest(REG.COMMAND, CMD.STOP);
          const echo = await session.request(request, {
            timeoutMs: TIMINGS.requestTimeout,
            beforeSend: () => {
              if (this.checkMustYield() || !this.alive(guard)) {
                throw Object.assign(new Error('a newer click or command'), { yielded: true });
              }
              this.logger.warn('EVlink: still charging after a stop: written again');
              outcome.written = true;
              if (guard.written) guard.resends += 1;
              guard.written = true;
              guard.sentAt = this.mono();
              guard.seenMono = guard.sentAt;
              this.lastSentAt = guard.sentAt;
            },
          });
          if (!isWriteEcho(request, echo)) {
            session.fail(new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write'));
            throw new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write', {
              sent: true,
            });
          }
          outcome.back = (await this.readValues(session, STATE_BLOCKS)).ocpp;
        },
        { yieldTo: () => this.checkMustYield() },
      );
    } catch (err) {
      if (err?.yielded) {
        // Gave its turn to a click or a command: tried again a second later.
        outcome.yielded = true;
      } else if (err?.kind !== ERROR_KINDS.ABORTED) {
        this.logger.warn(`EVlink: check of the stop failed (${errorReason(err)})`);
      }
    } finally {
      this.checking = false;
    }
    if (!this.alive(guard)) return;
    if (outcome.written || outcome.decision === 'done') {
      // The state shown changed (or will): read again soon.
      this.followUp();
    }
    if (outcome.back !== undefined)
      this.noteValues(interpret({ ocpp: outcome.back }), guard.target);
    if (outcome.decision === 'done' || (outcome.written && sessionOf(outcome.back) === false)) {
      this.dropStopGuard(guard, 'applied');
    } else if (['giveup', 'expire', 'interrupted'].includes(outcome.decision)) {
      const kinds = { giveup: 'givenUp', expire: 'expired', interrupted: 'interrupted' };
      this.giveUpStop(guard, kinds[outcome.decision]);
    } else {
      // Armed first: a stuck /data never holds the next check (a turn given up: 1 s).
      this.armStopCheck(guard, outcome.yielded ? TIMINGS.checkYield : undefined);
      this.persistStop().catch(() => {});
      this.updateStatus().catch(() => {});
    }
  }

  /** A stop let go without being seen applied: said in the status until a read shows no charge. */
  giveUpStop(guard, kind) {
    if (!this.alive(guard)) return;
    const why = {
      expired: 'the stop could not reach the charger for 10 minutes',
      unseen: 'the state could not be read for 10 minutes after the stop',
      givenUp: 'the charger keeps charging after the stop was written 4 times',
      interrupted: 'a charge is read after a gap in the reads since the stop: never written again',
    };
    this.logger.warn(`EVlink: ${why[kind]}: given up`);
    this.stopNote = { kind, at: this.mono() };
    this.dropStopGuard(guard, kind);
  }

  dropStopGuard(guard, reason) {
    if (!this.alive(guard)) return;
    if (guard.timer) this.timers.clearTimeout(guard.timer);
    this.stopGuards.delete(targetKey(guard.target));
    this.logger.debug(`EVlink: stop let go (${reason})`);
    this.persistStop().catch(() => {});
    this.lastStatus = undefined;
    this.updateStatus().catch(() => {});
  }

  /** The next check of a stop: every 5 s, whatever the refresh interval and the failures. */
  armStopCheck(guard, delay = TIMINGS.stopRetry) {
    if (!this.alive(guard) || this.closed) return;
    if (guard.timer) this.timers.clearTimeout(guard.timer);
    guard.timer = this.timers.setTimeout(() => {
      guard.timer = undefined;
      if (!this.alive(guard)) return;
      this.runCheck(guard).catch((err) => this.logger.warn(`EVlink: check: ${err.message}`));
    }, delay);
  }

  /**
   * A poll read through the stop: it ends it ('done'), carries its chain on,
   * or lets it go after a gap ('interrupted'); the writing is the job of the
   * checks (a stop never written is checked at once).
   */
  observe(values, span) {
    const stop = this.guardOf(this.target());
    if (!stop) {
      return;
    }
    const decision = this.decideStop(stop, values.ocpp, span.from, span.to);
    if (decision === 'done') {
      this.dropStopGuard(stop, 'applied');
    } else if (decision === 'interrupted') {
      this.giveUpStop(stop, 'interrupted');
    } else if (decision === 'resend' && !stop.written) {
      // The charger answers again and the stop never left: written now, by a check.
      this.armStopCheck(stop, 0);
    }
  }

  /**
   * Spaced reads after a command: its effect, then a check. One series
   * pending at a time (a scene pressing in a loop never multiplies them).
   */
  followUp() {
    const generation = this.generation;
    const u = this.unit;
    for (const handle of u.followUps) {
      this.timers.clearTimeout(handle);
    }
    u.followUps.clear();
    if (this.closed) return;
    for (const delay of TIMINGS.followUps) {
      const handle = this.timers.setTimeout(() => {
        u.followUps.delete(handle);
        if (generation === this.generation && u === this.unit) {
          Promise.resolve(u.running)
            .then(() => this.tick())
            .catch(() => this.logger.error('EVlink refresh failed'));
        }
      }, delay);
      u.followUps.add(handle);
    }
  }
}
