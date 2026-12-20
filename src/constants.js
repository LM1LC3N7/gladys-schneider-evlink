// -----------------------------------------------------------------------------
// Schneider EVlink Pro AC constants: the Modbus TCP map, manifest keys,
// feature roles, limits and timings.
//
// The EVlink Pro AC answers Modbus TCP on port 502, server (unit) id 255,
// without authentication, once Modbus is enabled on it (eSetup). The
// addresses below are those of the manufacturer's connectivity guide,
// reference GEX1969300, revision 06 (January 2026), "base 0". Only the
// addresses, types and units are used here (facts needed to talk to the
// charger); no text nor table of the guide is reproduced (it is licensed for
// personal consultation only).
//
// Only these requests are ever sent:
//   - read holding registers (function 3) of the blocks below, each one a run
//     of addresses the guide lists (never a gap);
//   - write single register (function 6) at 4001 (remote command), with one
//     of the six command numbers of CMD, nothing else.
// Never written: the Lifebit (4000: once set, the charger falls back to its
// degraded current when Gladys stops writing it) and the setpoint (4004).
//
// Data types: uint16 one register; uint32 two registers, high word first;
// float32 two registers, IEEE 754, high word first; int64 four registers,
// highest word first; text two characters per register, high byte first.
// The guide names the types but not the word order of float32 and int64:
// high word first is the order of its own type list for the plain names,
// never checked on a real charger (TODO.md, "To check").
// -----------------------------------------------------------------------------

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

export const DEFAULT_PORT = 502;
/** The server id of the charger (the guide: 255). */
export const UNIT_ID = 255;
/** Seconds between two reads. */
export const POLL_INTERVAL = { min: 10, max: 3600, default: 30 };

/** Modbus function codes used (nothing else is ever sent). */
export const FC = {
  READ_HOLDING: 0x03,
  WRITE_SINGLE: 0x06,
};

/** The MBAP header (7 bytes) and the largest frame Modbus TCP allows (260 bytes). */
export const MBAP_SIZE = 7;
export const MAX_FRAME = 260;

/** Modbus exception "illegal data address". */
export const ILLEGAL_DATA_ADDRESS = 2;
/** Exceptions after which the charger did not apply a write (illegal function, address, value). */
export const NOT_APPLIED_EXCEPTIONS = new Set([1, 2, 3]);

/** The register written: the remote command. */
export const REG = {
  COMMAND: 4001,
};

/** The command numbers of register 4001 (the only values ever written). */
export const CMD = {
  STOP: 3,
  SUSPEND: 7,
  RESTART: 8,
  REBOOT: 9,
  AVAILABLE: 40,
  UNAVAILABLE: 41,
};
export const COMMAND_VALUES = new Set(Object.values(CMD));

/**
 * The blocks read, in this order: `[address, type, key]` points inside one
 * read of `count` registers from `address`. `core`: an exception on it fails
 * the read (the states the stop decides on, the power and the meter). The
 * others are optional: one refused with "illegal data address" before it was
 * ever answered is not served by this firmware (not read again until a
 * restart); one that fails leaves its values unknown that time. The model
 * and the commercial reference come first: they tell this charger from
 * another one at the same address.
 *
 * Not read: 1211-1214 and 4003-4013 moved by one register in the guide's
 * revision 02 (firmware 1.2.1): on an older firmware the session values
 * would be shifted, so the session block waits for a real charger (TODO.md);
 * 1212-1214 (the firmware version) is shown only, never decided on.
 */
export const BLOCKS = [
  {
    key: 'model',
    address: 4040,
    count: 10,
    points: [[4040, 'ascii10', 'model']],
  },
  {
    key: 'reference',
    address: 4060,
    count: 10,
    points: [[4060, 'ascii10', 'reference']],
  },
  {
    key: 'evState',
    core: true,
    address: 1,
    count: 1,
    points: [[1, 'u16', 'evState']],
  },
  {
    key: 'ocpp',
    core: true,
    address: 150,
    count: 1,
    points: [[150, 'u16', 'ocpp']],
  },
  {
    key: 'power',
    core: true,
    address: 3059,
    count: 2,
    points: [[3059, 'f32', 'powerKw']],
  },
  {
    key: 'energy',
    core: true,
    address: 3203,
    count: 4,
    points: [[3203, 'i64', 'energyWh']],
  },
  {
    key: 'currents',
    address: 2999,
    count: 6,
    points: [
      [2999, 'f32', 'currentL1'],
      [3001, 'f32', 'currentL2'],
      [3003, 'f32', 'currentL3'],
    ],
  },
  {
    key: 'voltages',
    address: 3027,
    count: 6,
    points: [
      [3027, 'f32', 'voltageL1'],
      [3029, 'f32', 'voltageL2'],
      [3031, 'f32', 'voltageL3'],
    ],
  },
  {
    key: 'errors',
    address: 4020,
    count: 4,
    points: [
      [4020, 'u32', 'errorGroups'],
      [4022, 'u32', 'errorCodes'],
    ],
  },
  {
    key: 'firmware',
    address: 1212,
    count: 3,
    points: [
      [1212, 'u16', 'fwMajor'],
      [1213, 'u16', 'fwMinor'],
      [1214, 'u16', 'fwBuild'],
    ],
  },
];

export const blockOf = (key) => BLOCKS.find((b) => b.key === key);

/** The blocks a stop and a command decide on: the charge point state only. */
export const STATE_BLOCKS = ['ocpp'];
/** The blocks that tell the charger: its model and commercial reference. */
export const IDENTITY_BLOCKS = ['model', 'reference'];

/** The largest read (Modbus allows 125 registers). */
export const MAX_READ = 125;

/** OCPP 1.6 charge point status (register 150), in the order of the charger. */
export const OCPP_STATUS = {
  0: 'Init',
  1: 'Available',
  2: 'Preparing',
  3: 'Charging',
  4: 'SuspendedEV',
  5: 'SuspendedEVSE',
  6: 'Finishing',
  7: 'Reserved',
  8: 'Unavailable',
  9: 'Faulted',
};

/** OCPP states of a running transaction: charging, or suspended by the car or the charger. */
export const IN_SESSION = new Set([3, 4, 5]);
/** OCPP states with no transaction running (a stop is seen applied). */
export const NO_SESSION = new Set([1, 2, 6, 7, 8, 9]);

/**
 * Vehicle state (register 1, IEC 61851 control pilot): the codes of a car
 * plugged in (B, C, D), of none (A), else unknown (E, F, pilot faults).
 */
export const EV_PLUGGED = new Set([3, 4, 5, 7, 8, 9]);
export const EV_ABSENT = new Set([2, 6]);
/** Control pilot faults (10, 11): an error. */
export const EV_FAULT = new Set([10, 11]);

/** Manifest actions. */
export const ACTIONS = {
  TEST_CONNECTION: 'test_connection',
  ACCEPT_INDEX: 'accept_held_index',
  ACCEPT_CHARGER: 'accept_charger',
};

/**
 * Feature roles: the last part of the feature external ids, published
 * forever: never rename one.
 */
export const ROLE = {
  STATUS: 'status',
  CONNECTOR: 'connector',
  CHARGING_STATE: 'charging-state',
  PLUGGED: 'plugged',
  ERROR: 'error',
  POWER: 'power',
  CURRENT_L1: 'current-l1',
  CURRENT_L2: 'current-l2',
  CURRENT_L3: 'current-l3',
  VOLTAGE_L1: 'voltage-l1',
  VOLTAGE_L2: 'voltage-l2',
  VOLTAGE_L3: 'voltage-l3',
  ENERGY_INDEX: 'energy-index',
  STOP: 'stop-charging',
  SUSPEND: 'suspend-charging',
  RESTART: 'restart-charging',
  AVAILABLE: 'set-available',
  UNAVAILABLE: 'set-unavailable',
  REBOOT: 'reboot',
};

/** The command number of each button. */
export const COMMAND_OF = {
  [ROLE.STOP]: CMD.STOP,
  [ROLE.SUSPEND]: CMD.SUSPEND,
  [ROLE.RESTART]: CMD.RESTART,
  [ROLE.AVAILABLE]: CMD.AVAILABLE,
  [ROLE.UNAVAILABLE]: CMD.UNAVAILABLE,
  [ROLE.REBOOT]: CMD.REBOOT,
};
/** The buttons behind "Allow the other commands" (everything but the stop). */
export const OPTIONAL_ROLES = [
  ROLE.SUSPEND,
  ROLE.RESTART,
  ROLE.AVAILABLE,
  ROLE.UNAVAILABLE,
  ROLE.REBOOT,
];

/** The value a `button/push` feature sends (BUTTON_PUSH.PRESSED of the core). */
export const PRESSED = 1;

/** The lifetime counter (kWh), guarded before it reaches Gladys (src/guard.js). */
export const COUNTERS = [ROLE.ENERGY_INDEX];
/** The meter never rises faster than this on average (22 kW at most, with a margin). */
export const INDEX_MAX_KW = 25;
/** kWh always accepted on top (a late read). */
export const INDEX_SLACK_KWH = 0.05;

export const LIMITS = {
  /** Gladys accepts 300 states a minute for the whole integration. */
  statesPerMinute: 300,
  statesPerRequest: 100,
  /** Commands waiting in the queue at most. */
  queue: 16,
  /** An optional block failing this many reads in a row is skipped for the next 10 reads. */
  optionalFailures: 3,
  optionalSkip: 10,
  /** A stop is written again at most this many times after its first write. */
  stopResends: 3,
};

export const TIMINGS = {
  /** Opening the TCP connection of a poll. */
  connectTimeout: 3 * SECOND,
  /** A session closed gracefully waits this long for the charger to close its side. */
  closeWait: 500,
  /** One answer. */
  requestTimeout: 2 * SECOND,
  /** A refused connection of a stop is tried again this often, until its deadline. */
  connectRetry: 250,
  /** Failed reads: 30 s, 1, 2, then 5 minutes, never shorter than the interval. */
  backoff: [30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE],
  /** The time of the last read goes to /data at most once a minute. */
  attemptWriteEvery: MINUTE,
  /** A read or a write of /data that takes longer is given up (a stuck disk never holds anything). */
  storeWait: 2 * SECOND,
  /** /data unreadable or too slow at the start: read again this often (one read at a time) until it is read. */
  storeRetry: 10 * SECOND,
  /** The publisher sends what is pending every second; unchanged states again every 30 min. */
  flushInterval: SECOND,
  stateHeartbeat: 30 * MINUTE,
  /**
   * Gladys waits 5 s for the ack: every click is answered by 3.5 s (a command
   * or a stop still running goes on, and the answer says what is known); a
   * stop is tried (connection refused, closed, timeout) until 3 s after its
   * click.
   */
  commandSendBy: 3_000,
  commandAnswerBy: 3_500,
  commandConnectMax: 2_000,
  commandReadMax: 1_500,
  commandMinRead: 300,
  commandMinSend: 300,
  /** After a write, the state is read again this often while the answer may wait (3.2 s at most). */
  confirmEvery: 500,
  confirmUntil: 3_200,
  /** A command waiting its turn (a scene pressing several buttons) starts within 15 s, or never. */
  queueWindow: 15 * SECOND,
  /** The configuration could not be read from Gladys: tried again this often, forever. */
  configRetry: 30 * SECOND,
  /** Reads after a command: its effect, then a check. */
  followUps: [5 * SECOND, 20 * SECOND],
  /**
   * A stop is written again only once the charger had the time to apply it
   * (the guide gives 15 s at most for a setpoint; the same is taken here).
   */
  applyDelay: 15 * SECOND,
  /** The stop waits this long at most for /data before its first byte (a stuck disk never holds it). */
  stopSaveWait: 200,
  /** A stop not seen applied is checked this often (read, then written again when due). */
  stopRetry: 5 * SECOND,
  /**
   * A written stop is written again only for the charge it was written to:
   * every read since the write showed a transaction, never more than this
   * apart (from the start of one read of the state to the end of the next).
   * A longer gap (the charger unreachable, a restart, a state unknown) could
   * hide the end of that charge and the start of another one: the stop is
   * then let go, never written again.
   */
  stopContinuity: 12 * SECOND,
  /**
   * A stop that could not reach the charger for this long is given up (it
   * belongs to the charge running when it was clicked, never to a later one).
   */
  stopLifetime: 10 * MINUTE,
  /** A check that gave its turn up to a click or a command is tried again this soon. */
  checkYield: SECOND,
  /** Last values older than this are never sent again to Gladys (connected, device created). */
  freshFor: 2 * MINUTE,
  /** Two-click actions ("Accept the held index", "Accept this charger"): 3 s to 5 min apart. */
  acceptAfter: 3 * SECOND,
  acceptWithin: 5 * MINUTE,
};
