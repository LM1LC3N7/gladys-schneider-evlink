# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

### Added

- Schneider Electric EVlink Pro AC charger over local Modbus TCP: charge point
  status, connector and charging state, vehicle plugged in, error, power,
  current and voltage per phase, energy meter (guarded: never 0, never a drop
  nor a jump without the user).
- "Stop charging", never held back: kept in `/data`, checked every 5 s and
  written again up to 3 times while a charge still shows, given up after 10
  minutes without reaching the charger.
- Suspend, restart, make available, make unavailable and restart the charger,
  each a button behind "Allow the other commands" (off by default), decided on
  a fresh read and confirmed by the state read back.
- "Test the connection", "Accept the held index" and "Accept this charger".
