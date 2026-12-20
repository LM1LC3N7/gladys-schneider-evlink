# gladys-schneider-evlink

[Gladys Assistant](https://gladysassistant.com) external integration for **Schneider Electric
EVlink Pro AC** EV chargers, through their **Modbus TCP** server on the local network (port 502,
server id 255, no cloud, no password): charge point status, vehicle plugged in, error, power,
current and voltage per phase, energy meter (guarded); **stop charging** never held back;
suspend, restart, available, unavailable and reboot behind an off-by-default option, each one a
button. **Never tested with a real device. Not affiliated with Schneider Electric.** Modbus TCP
has no authentication: keep the charger on a trusted network.

User documentation: [docs/en.md](docs/en.md) · [docs/fr.md](docs/fr.md).

## How it works

```
Gladys ⇄ SDK ⇄ src/handlers.js ⇄ src/app.js (EvlinkApp)
                                  ├─ src/modbus/client.js    one Modbus TCP session at a time, bounded MBAP frames
                                  ├─ src/modbus/protocol.js  blocks, requests, types, the bounded write (pure)
                                  ├─ src/model.js            units, plausible ranges, OCPP states (pure)
                                  ├─ src/devices.js          the device, its buttons and states (pure)
                                  ├─ src/guard.js            energy meter: no 0, no drop, no jump (pure)
                                  ├─ src/publisher.js        states within 300/min
                                  └─ src/store.js            /data/schneider-evlink-state.json
```

- **Reads**: one connection per poll (every 30 s, 10 s – 1 h), function 3 on runs of the
  addresses the guide lists (model and commercial reference first), then closed. The test button,
  Discovery, a reconnection and a restart never read sooner than the interval (time kept in
  `/data` before the read).
- **Device**: `ext:<selector>:schneider-evlink:<CHARGER_ID>` (frozen rule): the charger id of the
  configuration, since the Modbus map has no serial number. The model and commercial reference
  read the first time are kept in `/data`; another one at the address publishes nothing and gets
  no command but the stop until "Accept this charger" (two clicks).
- **Stop** (protective): register 4001 = 3, never behind the option, a read, a command, a backoff
  or the identity; drops every command that arrived before; retried for 3 s while it could not
  leave; confirmed by a state with no transaction; kept in `/data` and checked every 5 s: written
  again up to 3 times (15 s apart) only while every read since the write showed a transaction, at
  most 12 s apart (after a longer gap, a restart or an unknown state: let go, never written
  again, said in the status); one that never left is given up after 10 minutes and written at a
  restart before the configuration is read (it may then reach a later charge: no session id).
- **Commands** (`allow_commands`, off by default): 7, 8, 40, 41, 9 on register 4001, each decided
  on the identity and the state read in the same session, checked again right before the write,
  confirmed only by the state read back. Never written: the Lifebit (4000) and the setpoint
  (4004).

## Development

```bash
npm install
npm test
npm run lint && npm run format:check
gi ci                         # the whole CI locally (VM tooling)
node scripts/mutants.mjs      # mutation check of the guards (scripts/mutants.json)
```

Registers: the addresses, types and units of the Schneider Electric guide "EVlink Pro AC –
Modbus Connectivity Guide" (GEX1969300, revision 06), which is licensed for personal consultation
only: no text nor table of it is in this repository (see `THIRD_PARTY_NOTICES.md`).

## License

Apache-2.0, see [LICENSE](LICENSE).

Schneider Electric, EVlink and their logos are trademarks of Schneider Electric SE or its
subsidiaries. This integration is unofficial and is not affiliated with, endorsed or sponsored by
Schneider Electric.
