# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.1] - 2026-12-20

### Added

- Schneider Electric EVlink Pro AC charger over local Modbus TCP: charge point
  status, connector and charging state, vehicle plugged in, error, power,
  current and voltage per phase, energy meter (guarded: never 0, never a drop
  nor a jump without the user).
- "Stop charging", never held back: kept in `/data`, checked every 5 s and
  written again up to 3 times only while every read since the write (at most
  12 s apart) showed the charge; after a gap (charger unreachable, restart,
  unknown state) let go without a write and said in the status; given up after
  10 minutes without reaching the charger.
- `/data` slow or unreadable at the start: read again every 10 s, one read at
  a time, then merged; never overwritten, a file that is not valid says how to
  restore or delete it.
- Suspend, restart, make available, make unavailable and restart the charger,
  each a button behind "Allow the other commands" (off by default), decided on
  a fresh read and confirmed by the state read back.
- "Test the connection", "Accept the held index" and "Accept this charger".
- Swapped word order never published as 0 (a tiny float is unknown), error
  registers all ones unknown, Finishing published as idle, "Make available"
  confirmed only by a known state, a failed read back never reported as a
  refusal.

[Unreleased]: https://github.com/LM1LC3N7/gladys-schneider-evlink/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/LM1LC3N7/gladys-schneider-evlink/releases/tag/v0.1.1
