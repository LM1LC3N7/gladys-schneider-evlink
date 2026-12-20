# CLAUDE.md

Project rules for coding assistants (Claude Code reads this file) and for
human contributors. Read **[TODO.md](./TODO.md) first**: status, decisions
already taken and the next milestones.

## What this is

A Gladys Assistant **external integration** of type `device`: a Node.js
service (Node 22+, ESM, no build step) in its own sandboxed Docker container,
talking to Gladys through `@gladysassistant/integration-sdk` (v0.16), its only
runtime dependency (Modbus TCP goes through `node:net`). It reads a Schneider
Electric EVlink Pro AC charger over Modbus TCP (port 502, server id 255, no
cloud, no authentication) and shows it as one Gladys device per charger id;
the stop never behind an option, the other commands (suspend, restart,
availability, reboot) behind an off-by-default option. Never tested with a
real device, not affiliated with Schneider Electric.

## Commands

```bash
npm install
npm test                                  # node --test, the built-in runner
npm run lint                              # ESLint
npm run format:check                      # Prettier, as the CI runs it
npm run audit                             # npm audit --omit=dev
npm run cover                             # cover.png (800x534), plain Node
gi ci                                     # the whole CI locally (VM tooling)
```

## Architecture

```
index.js                  SDK bootstrap; app.boot() reads /data first (a stop that never left is written)
src/handlers.js           every SDK handler -> the app (shared with the tests)
src/app.js                EvlinkApp: the line (one session), polling, backoff, identity, device,
                          states, badge, status, buttons, command queue, the stop, the index
src/modbus/client.js      Modbus TCP session: MBAP frames, error kinds, beforeSend/startBy
src/modbus/protocol.js    blocks, requests, types, the bounded write (pure)
src/model.js              raw values -> values: units, ranges, OCPP states (pure)
src/devices.js            the Gladys device, its buttons and states (pure)
src/guard.js              the energy meter (from gladys-p1-monitor, pure)
src/publisher.js          states within 300/min
src/store.js              /data/schneider-evlink-state.json
src/config.js             config_schema normalized
src/constants.js          register map, roles, limits, timings
src/i18n.js               runtime texts (en/fr)
test/fixtures/fakeEvlink.js  the fake charger behind the injected connector
test/kit/                 virtual and real clocks, fake TCP server (from gladys-testkit)
scripts/mutants.mjs       mutation check of the guards (scripts/mutants.json), not in the CI
```

## Rules

- **External ids are forever**: device `schneider-evlink:<CHARGER_ID>` (frozen
  rule, `charger_id` of the configuration), feature roles in `ROLE` of
  `src/constants.js`, manifest keys (`host`, `charger_id`, `allow_commands`,
  `poll_interval`, `language`, the actions `test_connection`,
  `accept_held_index`, `accept_charger`).
- **The guide**: Schneider Electric's "EVlink Pro AC – Modbus Connectivity
  Guide" (GEX1969300-06) is licensed for personal consultation only: use
  facts (addresses, types, units, command numbers), never copy its text,
  tables or figures, here or in the docs. A block is a run of addresses it
  lists (`test/protocol.test.js`); 4003-4013 and 1211 are never read (moved
  in revision 02). The only write: 4001, function 6, values 3, 7, 8, 9, 40, 41. Never the Lifebit (4000) nor the setpoint (4004).
- **One Modbus connection at a time, one request at a time**: everything goes
  through `useLine`; commands take the line from a poll, the stop from
  anything.
- **The stop**: never behind the option, a read, a command, a backoff, the
  identity or a configuration not read; it drops the commands that arrived
  before it; written again at most 3 times, 15 s apart, only along an
  unbroken chain of reads showing a transaction since the write (never more
  than 12 s apart, `TIMINGS.stopContinuity`, `decideStop`): a gap, a restart
  or an unknown state lets it go, never a rewrite; a stop already written is
  never written again at a restart (only checked); never sent after 10
  minutes without reaching the charger; no wait on /data longer than 200 ms
  on its path, the next check armed before any save.
- **Commands**: never a switch or a writable binary; refused unless
  `allow_commands` (checked on arrival and in `beforeSend`); model and
  reference read in the same session and equal to those kept; decided on the
  OCPP state read then; confirmed only by the state read back; never retried.
- **Energy meter**: never 0, never a drop nor a jump without the user.
- Never read sooner than the interval (button, scan, reconnection, restart);
  only the follow-up reads after a command (5 s, 20 s) and the checks of a
  stop.
- **Answers are hostile**: MBAP frames bounded and checked; implausible
  values unknown; never log the bytes received.
- Monotonic clock for every in-memory time; the session clock for the guard;
  the wall clock for /data only. Every wait on /data bounded (2 s); /data
  unreadable or slow is read again every 10 s, one read at a time, and merged
  when read (`adoptMemory`).
- Units only from the core's `DEVICE_FEATURE_UNITS_BY_CATEGORY`.
- Files are UTF-8 without BOM (`test/encoding.test.js`); tests never touch
  the network beyond 127.0.0.1, and remove their temporary directories.
