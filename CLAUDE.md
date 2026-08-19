# ra-hud

## RetroAchievements API

This project consumes the RetroAchievements Web API.

**Load the `retroachievements-api` skill before any task touching the RA API** — endpoint
choice, query params, response shapes, or the polling layer. It holds the full endpoint
reference offline; do not fetch api-docs.retroachievements.org.

The RA layer lives in `src/ra-api.ts` (client) and `src/probe.ts` (polling).

If a real response contradicts the skill's reference, reality wins: fix the code, then flag
the discrepancy so the skill can be corrected.
