# TODO — Schneider EVlink Pro AC v1

Handoff document: what is done, what was decided, what comes next. Keep it up
to date at the end of every milestone.

## Status

- [x] **Milestone 1 — core** (2026-12-20): one EVlink Pro AC by address over
      Modbus TCP (server id 255), one short connection per read, the device
      keyed on the charger id of the configuration, model and commercial
      reference kept as its identity, states, energy meter through the guard
      of gladys-p1-monitor with the two-click acceptance, "Stop charging"
      never held back (kept in /data, checked every 5 s, written again up to
      3 times, given up after 10 minutes unreachable, written again at a
      restart), the other commands as buttons behind `allow_commands` (off),
      test button, docs en/fr, cover. Tested against a simulated charger only
      (virtual clock, and a real local TCP server on the real clock x20).
- [ ] **Milestone 2 — real charger**: run against a real EVlink Pro AC (see
      "To check"), turn the answers (anonymized) into fixtures.
- [ ] **Milestone 3 — more**: the session block (4007-4013: contactor and
      session times, last stop cause, session energy) once the firmware can be
      told apart; the setpoint (4004) as an optional, bounded command with the
      Lifebit question settled; several chargers.

## Decisions

- **Version 0.1.0** set by hand (package.json, lock, manifest, `docker_image`);
  the Release workflow bumps it afterwards.
- **Guide licence**: GEX1969300-06 only grants a personal licence to consult
  it and forbids reproduction. The code uses facts only (addresses, types,
  units, server id, command numbers), in our own words; no text, table or
  figure of the guide is in the repository, the tests or the docs. No third
  copy (Scribd, KNX…) was read. The guide was downloaded from the official
  download center (`download.schneider-electric.com/files?p_Doc_Ref=GEX1969300`,
  200, 615 KB, 21 pages, read on 2026-12-20) into a temporary folder, removed
  after.
- **No logo**: Schneider Electric grants no logo for this use (the guide
  reserves its trademarks; its brand pages answer 403): cover without logo,
  trademark notice in README, docs, THIRD_PARTY_NOTICES (rule of 2026-12-05,
  exception). The brand stays in the store name ("Schneider EVlink", 16
  characters), not restricted by the conditions read.
- **Identity**: the Modbus map has no serial number. Device
  `schneider-evlink:<charger_id>` (frozen rule, `charger_id` of the
  configuration, `charger-1` when empty). The model (4040-4049) and the
  commercial reference (4060-4069) read the first time for that id are kept
  in /data; another one later is another charger (nothing published, no
  command but the stop) until "Accept this charger" (two clicks, 3 s to 5 min)
  or another charger id. Unreadable is not another charger: the values are
  published, but commands need both, equal to those kept. With /data
  unreadable, nothing is learned (commands refused).
- **Registers read** (function 3, documented runs only): 4040/10, 4060/10, 1,
  150, 3059/2, 3203/4, 2999/6, 3027/6, 4020/4, 1212/3. Core (a refusal fails
  the read): 1, 150, 3059, 3203. Not read: 1150 (EV presence; not refreshed
  during a charge: the control pilot state of register 1 is used), 4002
  (command status: its meaning after a command is a diagram only, not used to
  decide), 4007-4013 (see below).
- **Revision 02 shift**: the guide says 1211-1213 and 4003-4011 moved by one
  register at firmware 1.2.1. An older firmware read at today's addresses
  would give shifted values, and the firmware version itself moved: the
  version (1212-1214) is shown only, and the session block (4007-4013) is not
  read in milestone 1.
- **Write**: only register 4001, function 6, values 3, 7, 8, 9, 40, 41,
  checked at the protocol layer. Never the Lifebit (4000: once on, the
  charger applies its degraded current when Gladys stops writing it) nor the
  setpoint (4004).
- **Stop = command 3** (STOP_CHARGE): never behind the option, a read, a
  command, a backoff, the identity or a configuration not read. Confirmed by
  an OCPP state with no transaction (Available, Preparing, Finishing,
  Reserved, Unavailable, Faulted). Not confirmed: checked every 5 s; written
  again only 15 s after the last write (the guide gives 15 s at most for a
  setpoint; nothing for commands) and at most 3 times; then given up with a
  status note. A stop that never left is given up after 10 minutes; a /data
  date in the future is not a date (dropped). A read begun before the click
  never decides. Once a read shows no transaction the stop is done: a charge
  started later (badge, app) is never stopped again.
- **Stop bound to its charge (review r1, I1)**: the map has no session id
  readable on every firmware (4007-4013 moved at 1.2.1). A written stop is
  written again only along an unbroken chain of reads of the state showing a
  transaction since the write, never more than 12 s apart from the start of
  one read to the end of the next (`TIMINGS.stopContinuity`, about two check
  periods; a check every 5 s). A gap (charger unreachable, restart, a state
  unknown: Init or 150 refused), even short of 10 minutes, lets the stop go
  without a write and with a status note ("click again"); a stop already
  written is never written again at a restart, only checked (a read showing
  no transaction lets it go silently). An unknown state never confirms a stop
  and never rewrites a written one. Guaranteed: never a rewrite on a charge
  that started after a gap of more than 12 s in the reads. Not guaranteed: a
  charge that ends and another that starts between two reads less than 12 s
  apart; a stop that never left (charger unreachable from the click) is
  written when the charger answers within 10 minutes, to the charge it shows
  then, and at a restart without a read first (fiche rule): said in the docs.
  Not done: proof by 4009 (session duration) or 4011 (last stop cause) on
  firmware >= 1.2.1, left for milestone 2 (needs a real charger).
- **Stop clicked during Preparing** (r1, M8): Preparing has no transaction,
  so the stop is confirmed at once; a charger in free mode that starts
  charging seconds later is not followed. Documented; to settle on a real
  charger (does command 3 in Preparing cancel the start?).
- **/data slow or unreadable (r1, I2)**: never overwritten; read again every
  10 s, one read at a time (a read still running is never doubled), until it
  is read; then merged: what this run learned wins (charger of the last read,
  latest read time, the stops held, the meter guard if built), the rest
  (identity, meter guard, stops) comes from the file; its stops are resumed,
  never in place of one held for the same charger; then saved. A file that is
  not valid JSON, too big or not a plain file is "corrupt": untouched, the
  status says to restore or delete it. Disk errors (EIO, EACCES) are
  unreadable, never empty.
- **Read back after a write (r1, M3)**: a failed read of 150 after the write
  was answered says "sent, without confirmation (the state could not be read
  back)", for the stop and the commands; only an exception on the write itself
  (1, 2, 3) is a refusal; exception 4 (device failure) is "sent".
- **Make available (r1, M2)**: confirmed only by a known state that is
  neither Unavailable nor Faulted (Init or an unread state proves nothing).
- **Finishing (r1, M5)**: charging state IDLE, as the core's table maps it.
- **Error bits all ones (r1, M6)**: 0xFFFFFFFF is a register not served, so
  unknown, never "Error".
- **Stop refusal (r1, M4)**: the docs now list both cases (configuration
  read with an empty or invalid address; or, before it is read, no charger
  read before); the code is unchanged.
- **Mutants** (`scripts/mutants.json`, all killed): the two yields of a check
  to a newer click or command (`yieldTo` and the test in `beforeSend`) are
  defence in depth not reachable through the handlers: a click aborts the
  check synchronously (`queueStop`) and commands are refused while a stop is
  held; their mutants survive by construction and are not listed. The read
  backs of the first write end within 3.2 s, far inside the 12 s chain, so
  the end time passed there cannot break it (no mutant).
- **Optional commands** (`allow_commands`): suspend (7, from Charging or
  SuspendedEV), restart (8, from SuspendedEVSE), available (40, from
  Unavailable), unavailable (41), reboot (9). Each a `button/push`, never a
  switch. Decided on the identity and the OCPP state read in the same
  session, the option and the stop checked again in `beforeSend`; refused
  while a stop is sent or held. Confirmed only by the state read back within
  3.2 s, else "sent, without confirmation"; reboot is never confirmed (the
  charger restarts).
- **Word order**: float32 and int64 read high word first (the default
  format of the guide); not checked on a real charger. Checked (r1, M1): with
  the words swapped, a whole number of A, V or kW reads as a denormal (about
  1e-41); a float other than 0 below 1e-6 in size is therefore unknown, never
  rounded to 0 (`test/protocol.test.js`). A few other swapped values still
  read as a wrong but plausible current or power (said in the docs); the
  meter reads absurd and is held by the guard.
- **Units**: W, A, V, kWh from the core's `DEVICE_FEATURE_UNITS_BY_CATEGORY`
  (power converted from kW, the meter from Wh).
- **Manifest**: categories `vehicles`, `energy`; no `countries` (sold in many
  countries); no `keywords`; `gladys_version` `>=5.1.0`.
- **Neighbour**: the brief names gladys-alfen; the code follows
  gladys-mennekes-amtron (same author, Modbus TCP charger, approved), closer
  to this charger than Alfen's HTTPS API. Alfen read for the rules only.
- **Workflows**: `timeout-minutes` added to the CI jobs (a hung test never
  holds a runner).

## To check (milestone 2, on a real charger)

- [ ] Function 3 (holding) for every register, server id 255 echoed back.
- [ ] Word order of float32 and of the int64 meter.
- [ ] The model and commercial reference registers: ASCII, padding.
- [ ] The OCPP state right after command 3, and how long it takes.
- [ ] Register 4002 after a command (success number or error code).
- [ ] Whether the charger accepts several Modbus clients at once.
- [ ] The firmware version at 1212-1214 on old and new firmware.

## Next patch

Next patch: N3 first (status of a stop not yet sent says it may stop a charge started meanwhile); N1 test of the no-write-before-read guard; N2 bounded client test.
