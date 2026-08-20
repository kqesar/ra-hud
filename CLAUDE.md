# ra-hud

## RetroAchievements API

This project consumes the RetroAchievements Web API.

**Load the `retroachievements-api` skill before any task touching the RA API** — endpoint
choice, query params, response shapes, or the polling layer. It holds the full endpoint
reference offline; do not fetch api-docs.retroachievements.org.

The RA layer lives in `src/ra-api.ts` (client) and `src/probe.ts` (polling).

## RetroArch

**Load the `retroarch` skill before any task touching the emulator side** — the
UDP command interface, `retroarch.cfg`, the log tap, or the rcheevos trigger
language (`MemAddr`, flags, AddSource accumulators, AndNext/OrNext chaining).
It holds the protocol details and the semantics that are routinely implemented
wrong; two bugs in this repo came from getting them wrong.

That layer lives in `src/retroarch.ts`, `src/retroarch-log.ts`,
`src/core-memory.ts` and `src/rcheevos.ts`.

If a real response contradicts the skill's reference, reality wins: fix the code, then flag
the discrepancy so the skill can be corrected.
