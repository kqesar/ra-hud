# Polling policy

Part of the [architecture docs](README.md): how the RA request budget is spent, and validation at the boundaries.

## Polling policy: spend the budget where things change

RA publishes no rate limit and sends no `Retry-After`, so the ceiling is unknown
and the posture is deliberately conservative. The guiding rule is not "poll
slowly" but **spend requests where information actually changes**, and make the
expensive ones rare.

Different data has different ceilings:

- **Rich presence** is uploaded by RetroArch roughly every two minutes. Polling
  it faster returns the same string over and over, so the summary stays at 60 s.
- **Unlock counters** change the instant the player earns something. That is
  worth asking about often — but only through the smallest call available
  (`API_GetUserProgress`, a few hundred bytes for one game).
- **The achievement set** is large and only changes when the counters do, so it
  is fetched on demand instead of on a clock.

Five reductions keep this honest:

- **Gating.** No poll at all while RetroArch is absent or in the menus, and the
  sentinel is silent while the game is paused — nothing can move, so asking is
  pure noise. The memory read is gated identically.
- **On-demand escalation.** The expensive call fires on a real signal (local
  unlock, counters moved, game changed), with a 60 s backstop.
- **Bursting.** Unlocks arrive in clusters, so any unlock tightens the sentinel
  to 5 s for one minute, then it relaxes on its own.
- **Fingerprinting.** Each state file is rewritten only when a field the panel
  actually shows *in that file* has changed, so an unchanged tick costs zero disk
  writes and zero QML repaints — and a change confined to one half never drags
  the other along. See *The state contract: two files*.
- **Backoff.** Failures double the delay on *all three* API schedules together —
  a failure means RA is unreachable, not that one endpoint is unhappy, and
  letting each retry independently would multiply traffic against a server that
  is already struggling. Capped at 10 minutes; the panel keeps showing the last
  good values flagged `stale` rather than blanking.

All of the above lives in `src/api-schedule.ts`: one `ApiSchedule` holding the
due time of each call, the shared exponential backoff, the 429 floor and the
post-unlock burst, with the clock passed in so `src/api-schedule.test.ts` can
check the curve itself rather than trust it.

### 429 is a signal, not a blip

RA publishes no rate limit and sends no `Retry-After`, but it *does* throttle
readily: a handful of daemon restarts inside a few minutes was enough to earn
HTTP 429 on `API_GetGameProgression` during development. Retrying that on the
ordinary backoff curve — which starts at one poll interval — is how a brief
throttle becomes a sustained one, so `RaApiError` carries the status code and a
429 gets a five-minute floor regardless of how few failures preceded it.

Bursts count too. A game load fires up to seven requests within half a second —
the summary (with the console icons and the library breakdown when those are
due), the counters, the set, the medians when uncached, and the two standings
calls. The standings, last in that burst, drew a 429 three times in one week,
each at a session start; they now wait 10 s (see *Standings*), which spreads the
load over two moments without delaying anything the panel shows first. The
placement calls (`API_GetUserGameRankAndScore`, `API_GetAchievementDistribution`,
for the "SUR CE JEU" block) wait 20 s for the same reason and run once per game
load.

Both are *owed* fetches (`src/owed.ts`): the session records which game they
are owed for and when, and one `runOwed` runs any of them with the same policy
-- applied only if the same session still has the same game loaded, retried
after 30 s then 2 min, a 429 no sooner than the five-minute floor, and never
retried over a fresh request made in the meantime (a leaderboard submission
re-owes the standings at once). Anything else that decorates the panel and
can wait belongs there rather than in the game-load burst.

The **achievement of the week** (`API_GetAchievementOfTheWeek`, `src/weekly.ts`)
is the heaviest payload the daemon receives -- 79 KB, almost all of it the
latest 500 unlocks -- for a handful of fields. It is fetched once a day at most,
or as soon as the week it describes is over, 30 s into a sitting rather than in
the game-load burst, and cached on disk as its projection only. A failure waits
an hour; a 429, the five-minute floor if longer.

### Watching the budget

Every HTTP call to RA, web API and Connect alike, notes itself in
`src/request-budget.ts`: endpoint, and whether RA answered 429. Only the last
hour is kept. From it:

- a journal line every hour: `RA, last hour: 75 requests (API_GetUserSummary
  60, …), 0 × 429`;
- a snapshot every five minutes in `state.json` (`requests`), which the dashboard
  shows under REQUÊTES RA, any 429 in amber;
- `pnpm checkup` counts the `HTTP 429` lines in the daemon's journal over 24 h,
  since the budget itself lives in the daemon's memory: one is a blip the backoff
  absorbs (`info`), several are a pattern (`warn`).

The first real run of that check, on 2026-10-18, found two from the evening
before, both on `API_GetGameLeaderboards`.

The practical consequence for anything added from here: **caching is mandatory,
not an optimisation.** Both on-disk caches (the Connect patch, the progression
medians) exist for that reason, and the failure to write either one is logged
rather than swallowed — a silent `catch` on the patch cache hid an unwritable
directory for several commits, during which the daemon refetched the logic from
RA on every restart.

The floor on `RA_SENTINEL_INTERVAL_MS` (5 s, enforced by the schema) exists so
that no configuration can turn this into something aggressive by accident.

The memory read is not RA traffic at all — it is local UDP to RetroArch — but it
has its own budget, and it is the stricter one: every request is serviced on
RetroArch's main loop, so the cost lands on the player's frame timing rather than
on somebody else's server. Hence the address planner, the 16 KB per-poll cap, the
bound on how many requests may be in flight at once, and the 100 ms floor on
`RA_MEMORY_INTERVAL_MS`. `RA_LIVE_STATS_MS` reports what that actually costs on
your set — read time, evaluation time, spans and bytes per poll — so the budget
can be adjusted from measurements rather than from guesses.

The Connect API is spent once per game and cached on disk, which is strictly
lighter than RetroArch's own behaviour: it makes the identical request at every
game load, uncached.

## Validation at the boundaries

Two untrusted inputs cross into the process, and both are parsed with Zod:

1. **The environment.** Parsed at boot with `parse`; invalid config exits
   immediately. A daemon that starts on a broken config and fails silently two
   hours into a session is worse than one that refuses to start.
2. **The API response.** Parsed with `safeParse` on every poll.

This is not ceremony. Two real shape mismatches were caught the first time the
schema met a live payload:

- the docs describe `HardcoreMode` on a recent achievement; the API actually
  sends `HardcoreAchieved`, and `BadgeURL` does not exist at all — only
  `BadgeName`, from which the CDN path is derived;
- `Type` is documented as a string but is `null` for most achievements;
- `Awarded` and `RecentAchievements` are objects keyed by id when populated and
  an empty **array** when not. RA's backend is PHP, and `json_encode` serialises
  an empty associative array as `[]`. `phpMap()` in `src/ra-api.ts` normalises
  both forms; without it the daemon broke the first time a game had no unlocks.

A `response as UserSummary` cast would have compiled cleanly and produced a
panel showing `undefined` and `NaN`. TypeScript is erased at build time; it
cannot check anything that arrives at runtime.

The schemas are deliberately `.loose()` and null-tolerant: fields RA *adds* must
never break us, while a field that disappears or changes type still fails loudly.
