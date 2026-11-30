# Subsets

Part of the [architecture docs](README.md): the bonus sets a game runs beside its
core set, from the content's hash to a line on the panel.

## What a subset is

RetroAchievements attaches extra sets to a game: a bonus set ("Low%" on A Link
to the Past, 14 achievements), and other kinds RA adds over time. rcheevos runs
them in the same runtime as the core set, and RetroArch logs their unlocks on
the same lines. But on RA's side each subset is a **game of its own**: its own
game id on the web API (38565 beside 355, `ParentGameID` 355), its own page,
its own counters, its own awards.

Before this, the daemon knew only the core set. A subset unlock reached the log,
matched nothing in the list, and was dropped -- while costing a refetch of the
core set, since an unknown id read as "the list is out of date".

## Where each piece comes from

| What | Source | When |
| :-- | :-- | :-- |
| Which subsets the content runs, and their logic | Connect `r=achievementsets&m=<hash>` (`fetchSubsets`, `src/ra-connect.ts`) | at game load; disk cache keyed by hash, one week |
| The content's hash | the log line `Identified game: 355 "…" (<md5>)` (`src/retroarch-log.ts`) | at load, latched on the `Session` with the game id |
| A subset's rows, unlock states, rarities | web `API_GetGameInfoAndUserProgress` on the subset's own id | 5 s after load, then on demand (below) |
| A subset's counters | the sentinel's `API_GetUserProgress`, which takes a CSV of ids | on the sentinel's cadence, **in the same request** as the core's |

`r=achievementsets` is the call rcheevos 1.22 itself makes at load. It returns
every set of the hash in `r=patch`'s format; the core set keeps coming from
`r=patch` and its cache, so only the other sets are kept.

```mermaid
sequenceDiagram
  participant RA as RetroArch log
  participant D as daemon
  participant C as RA Connect
  participant W as RA web API
  participant P as panel
  RA->>D: Identified game: 355 (hash)
  D->>C: r=patch g=355 (cached)
  D->>C: r=achievementsets m=hash (cached a week)
  Note over D: live layer compiles core + subsets together
  D->>W: API_GetUserProgress i=355,38565 (sentinel, one request)
  D->>W: API_GetGameInfoAndUserProgress g=38565 (5 s after load)
  D->>P: state.json: achievements (set "Low%"), subsets [Low% 0/14]
  RA->>D: Awarding achievement 611485 (a Low% one)
  D->>W: API_GetGameInfoAndUserProgress g=38565 only
```

## What changes in the daemon

- **The live layer compiles every set together** (`compile` in `src/live.ts`):
  a subset's counters, radar rows and places are drawn like the core's.
- **The list is the core's rows, then each subset's** (`GameData.all` in
  `src/game-data.ts`). A subset row carries `set: "Low%"`, and its display order starts
  at 100 000 times the subset's rank, so RA's order shows the core set first. RA
  leaves a subset's own display orders at 0 more often than not (all fourteen on
  Low%); ids, which follow creation order, break the tie.
- **The core set keeps its own figures.** `progress` (74/109), the missable
  radar, the median clock and the "players with at least as many" share are the
  core set's alone, like RA's own game page. A pending subset unlock is in the
  list and the recent rows but does not move `progress`.
- **A subset unlock refetches the subset's list**, not the core's
  (`Subsets.want`). So does a moved subset counter on the sentinel.
- **The revision check covers subsets** (see
  [live memory](live-memory.md#when-the-set-is-revised)): each set's web ids
  against its own logic, a subset's once its list has arrived.

`src/subsets.ts` holds the schedule, with the clock passed in so
`src/subsets.test.ts` checks it: the first fetch waits 5 s past the game-load
burst, subsets go one at a time at least 2 s apart, a list with nothing pointing
at it is refetched every 5 minutes at most, a failure retries after a minute and
a 429 after the five-minute floor. A subset fetch sits outside the shared
backoff, like the medians: it decorates the panel, and its failure must not slow
the polls the rest of the panel depends on.

## Cost

Measured on A Link to the Past (2026-10-18): one `r=achievementsets` request the
first time the hash is seen (10 KB cached), one `API_GetGameInfoAndUserProgress`
for Low% 5 s after load, and nothing on the sentinel, which asks for both games
in the request it already made. A game with no subset costs the one Connect
request per hash per week and nothing else. The live layer went from 109 to 123
compiled triggers with the same 4 spans per poll: Low%'s conditions read
addresses the core set already reads.

## On the panel

<img src="media/subsets.png" alt="A bonus subset: a progress line under the core set, tagged rows and set chips" width="260" align="right">

- one line per subset under the core set's bar, `LOW% · 0/14`, earned in the mode
  played; clicking opens the subset's page;
- a `LOW%` tag on each of its rows, in the neutral grey of context rather than
  state (the type's colour keeps its meaning);
- set chips above the sort row, **Tous · Principal · LOW%**: both sets are live
  at once, so the list holds both by default, and a rarity sort interleaves
  them. Added after the first real session, when the mix read as a bug;
- in the dashboard, each subset as a group of its own after the core set's
  places.

## Limits

- **No log tap, no subsets.** The hash comes only from RetroArch's log; without
  it the content runs its core set alone here, as before. The web API has no
  hash-to-subsets lookup.
- **A subset's leaderboards get no standings.** Their clocks run, but ranks and
  the #1 are fetched for the core game only.
- **A new subset is seen within a week**, when the cached set list expires. The
  revision check cannot catch it: the core set's web list does not move.
