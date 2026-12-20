# Third-party notices

This integration is licensed under the Apache License 2.0 (see `LICENSE`).
No third-party code is included; the sources below are described here.

## Schneider Electric Modbus connectivity guide

"EVlink Pro AC – Modbus Connectivity Guide", reference GEX1969300, revision 06
(January 2026), published by Schneider Electric on its download center. The
guide grants a non-exclusive, personal licence to consult it and forbids its
reproduction: only the facts needed to talk to the charger are used (register
addresses, data types, units, the server id and the command numbers, in
`src/constants.js` and `src/model.js`), written in our own words. No text,
table or figure of the guide is reproduced in this repository, its tests or
its documentation.

## gladys-mennekes-amtron, gladys-p1-monitor and gladys-solakon

<https://github.com/LM1LC3N7/gladys-mennekes-amtron> (the structure of
`src/app.js`, `src/store.js`, `src/publisher.js`, `src/config.js`, the tests
and their fake charger, commit dcf7508),
<https://github.com/LM1LC3N7/gladys-p1-monitor> (`src/guard.js`, commit
c0dd76c) and <https://github.com/LM1LC3N7/gladys-solakon>
(`src/modbus/client.js`, commit 718b315), and `test/kit/` from gladys-testkit:
Gladys integrations of the same author, Apache License 2.0 (the `LICENSE` of
this repository). The guard of the energy index is taken as is (its tariff
check left out, its constants changed); the Modbus TCP session as is; the app
adapted to the EVlink: its own register map, the stop command instead of a
current limit, the identity on a charger id with the model and reference
kept, the other commands as buttons.

## Trademarks

Schneider Electric, EVlink and their logos are trademarks of Schneider
Electric SE or its subsidiaries. This integration is unofficial and is not
affiliated with, endorsed or sponsored by Schneider Electric. No logo is used:
none is granted for this use (TODO.md, "Decisions").
