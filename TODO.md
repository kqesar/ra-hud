# TODO

Remaining work from the three-feature plan (missable radar, local session
memory, proximity radar). All three are now implemented, along with the three
incidental fixes. What is left is verification against a real session, which
needs a controller rather than a keyboard.

Full reasoning behind the plan, including the options that were rejected:
`~/.claude/plans/iterative-conjuring-aurora.md`.

---

## Second batch — 2026-08-20

Plan: `~/.claude/plans/noble-mapping-journal.md`.

- [x] **Two state files instead of one.** Rich presence embeds the heart count on
  ALttP, so every quarter-heart rewrote 60 KB and rebuilt the achievement list.
  Measured after the split, over 25 s of play: six writes of 436 bytes,
  `state.json` untouched. Schema 8 → 9.
- [x] **Artwork cached on disk**, `file://` to the panel. 114 files, 796 KB,
  about a second. The QML process now makes no network request at all.
- [x] **`pnpm coverage`** — what fraction of a set compiles, and why the rest
  does not. Numbers below.
- [x] **The ICI block** — what is playable in the room you are standing in.
  47/110 achievements bound to 15 places on ALttP, at zero extra RAM reads.

### Delivered

- [x] **Lot UX** — the box art now yields its space before the bar overruns the
  console block, and what is left clips with a fade. An unlock is marked by one
  gold sweep, the progress bar grows instead of teleporting, and the points count
  up. The 100-row list has a position indicator.
- [x] **Live leaderboard ranking** — PB, rank and the #1 time beside the running
  clock, and the clock turns green while the attempt is under your best. Two
  calls per game, refreshed on submission.
- [x] **`AddAddress` — done.** Pointer chains resolved in bounded read rounds.
  Coverage across the eleven sets: 86.1 % → **99.9 %**; Metal Gear Solid 0/112 →
  112/112. Verified free on a direct set: A Link to the Past reads the same 343
  addresses in the same 4 spans at the same 5.8 ms as before.
- [x] **Empty alt groups — done.** An empty group parses as zero conditions,
  which is what rcheevos does and what a conjunction of nothing means. The
  feared radar noise turned out not to exist: the "closest alt group" rule
  already lands on the right answer, because an alternative demanding nothing
  further *is* zero unmet out of zero, so what remains is exactly the core's own
  conditions. A trigger whose every group is empty is refused — vacuously true
  everywhere would paint it as permanently firing.
  **GoldenEye 007: 53 % → 95 %. All eleven sets: 80.7 % → 86.1 %.**

---

## Done

- [x] **I — Missable radar.** `src/missables.ts` + `src/missables.test.ts`,
  `fetchGameProgression` in `src/ra-api.ts`, wiring in `src/main.ts`, the
  `SANS RETOUR` block in `shell/GamePanel.qml`, docs in
  `docs/architecture.md#the-missable-radar`. Schema bumped 6 → 7.

- [x] **G — Local session memory.** `src/history.ts` + `src/history.test.ts`.
  `node:sqlite` was verified to run under a bare `node src/main.ts` on Node
  24.19 with no flag and no experimental warning, so the JSONL fallback was not
  needed. Schema is `session` / `unlock` / `attempt` with a `schema_version`
  table and forward-only migrations, each in its own transaction. Writes come
  only from signals that already existed — `contentLoaded` transitions,
  `UnlockEvent`, `LeaderboardEvent` — plus the server payload as an unlock
  backstop for `RA_LOG_TAIL=false`, deduplicated by the primary key on
  `(session_id, achievement_id)`. Aggregates are recomputed only when an attempt
  opens or closes and memoised for the 250 ms loop. Panel: sparkline in
  `shell/TrackerRow.qml` (a `Row` of thin `Rectangle`s) and a session line in
  `shell/GamePanel.qml`, whose clock ticks locally off `startedAt` for the same
  reason the leaderboard timers do. Docs:
  `docs/architecture.md#local-session-memory`.

- [x] **H — Proximity radar.** `src/proximity.ts` + `src/proximity.test.ts`.
  - Step 1: instrumentation is in place (`RA_LIVE_STATS_MS`) — the daemon logs
    the address count, span count and bytes per poll once per game, and read and
    evaluation times every minute. `planSpans` was kept and its ceiling became
    `RA_MEMORY_BUDGET_BYTES`.
  - Step 2: `src/core-memory.ts` reads spans with bounded concurrency
    (`RA_MEMORY_CONCURRENCY`, default 8) and retries stragglers alone, which
    separates "datagram lost under load" from "address the core does not map".
    This speeds up every existing tracker.
  - Step 3: `evaluateGroup` returns `unmet` and `total`; `TriggerRuntime.detail()`
    exposes the last poll's outcome, counting the *closest* alt group rather
    than the sum. Purely additive — `readChallenges` is unchanged.
  - Step 4: every trigger compiled, ranked by unmet conditions, filtered by
    `RA_PROXIMITY_MAX_UNMET` and an engagement test (a moved hit counter, or a
    run of un-paused polls). `HudState.nearby` + the `À PORTÉE` block.
  - The per-condition view was kept rather than scoped down to the count: the
    row leads with "1 condition" and carries RA's raw expressions on hover,
    which is the most that exists (RA publishes no naming for RAM addresses).
  - **Off by default** (`RA_PROXIMITY=false`) — see "Still to verify" below.
  - Docs: `docs/architecture.md#the-proximity-radar`.

- [x] **`writeCachedPatch` no longer swallows its errors** (`src/ra-connect.ts`).
  It throws and `src/live.ts` logs the reason, matching `writeCachedProgression`.

- [x] **Schema version lockstep is now a test.** `src/schema.test.ts` reads
  `shell/HudState.qml` and asserts its guard equals `SCHEMA_VERSION`. Bumped
  7 → 8 for this batch.

- [x] **RA rate limiting is handled explicitly.** `RaApiError` carries the HTTP
  status and a 429 gets a five-minute backoff floor regardless of how few
  failures preceded it, instead of retrying on the ordinary curve.

---

## Still to verify — needs a real session, not a test

Everything below is instrumentation and tuning, not unwritten code.

- [x] **The radar's real numbers, measured on ALttP (game 355, 2026-08-20).**
  Compiling all 109 triggers instead of the 29 carrying a `Trigger` condition
  raises the address count from 243 to 343 — and the planner still coalesces it
  into **4 requests**, 3,635 bytes per poll against 3,532. Under a fifth of the
  16 KB budget either way. Per-poll evaluation went from 0.25 ms to 0.44 ms
  (5800X3D), and read time from 6.2 ms to 6.5 ms. The radar is effectively free;
  cost was never going to be what decided this.
- [x] **Confirmed on real hardware.** No dropped spans over several minutes at
  `RA_MEMORY_CONCURRENCY=8`; `memory.reason` stayed null. 232 polls per minute,
  i.e. the full 4 Hz cadence.
- [x] **`RA_PROXIMITY=true` is now set** in `~/.config/ra-hud/env` (backup
  alongside it). The repo default stays `false` — see the open question below
  before changing it.

- [x] **Edge-detection conditions: resolved by naming them, not by filtering.**
  The histogram that prompted this showed 3 triggers at one unmet condition, 63
  at two, and all three of the 1s waiting on an edge (`X > d(X)`, RA's way of
  writing "you picked the item up") which 250 ms sampling never observes.

  Filtering them out would have removed the most actionable rows the radar has.
  With the address named, `Bombs possessed ↑` means "go pick up a bomb", and the
  row clears on its own when RetroArch's own rcheevos fires the unlock.

- [x] **Conditions are shown in the set author's own words.** `src/code-notes.ts`
  + `src/code-notes.test.ts`. The Connect API's `r=codenotes2` returns per-address
  descriptions — 736 for A Link to the Past, 86 % coverage of what the radar
  reads. Cached on disk beside the patch, one file per game, seven-day TTL.
  Documented in the `retroachievements-api` and `retroarch` skills, both of which
  previously said no such endpoint existed.

- [x] **The radar refuses what it cannot explain.** A row is dropped entirely when
  any unmet condition has an unnamed operand, is a `Measured`/accumulator tail
  (`M:0=56` is a thirty-two term sum, not zero equalling fifty-six), or carries a
  scale factor. Both rejected renderings — `0xH0231=6` and `total = 56` — were
  read as bugs in the panel rather than as hints.

- [x] **`measureTrigger` now chains `AndNext`/`OrNext`.** It judged each link
  independently, which is correct for AND and fatal for OR: ALttP gates its Light
  World chest counter on `O:MapID=0_MapID=255`, exactly one branch of which is
  ever true, so the gate was permanently false and "Lightened the Load" never
  appeared once. The Dark World counter worked, which made it look like a
  property of one achievement. Gates now also see the AddSource accumulator that
  precedes them. Verified live: the counter reads 34/35 and is correctly gated
  while the player is in the Dark World.

- [x] **Measured conditions in alt groups now produce a tracker.** Every group
  carrying an `M:` is a candidate, prefixed with the core group so its outer gate
  still applies, and the first candidate whose gate is open wins — sets write the
  same measurement twice under mutually exclusive gates. The arbitrage this was
  waiting on is settled: a `delta` comparison before the measurement is
  trigger-edge mechanics, **not** a display gate, so it no longer hides the
  counter. Verified live: "Link Builds a Treasure Hoard" reads 51/56 and is on
  screen. ALttP goes from 15/16 to 17/18 measured trackers; "Masonry Maneuver"
  stays out and should — it measures an `AddHits` chain, which is not a fact at
  4 Hz.

- [x] **Location-bound counters now sort above global ones**, closest-to-done
  within each group, and `RA_TRACKER_MAX` went from 3 to 6. The two are told
  apart with no per-game configuration: an address many trackers gate on against
  *different* constants is the set's own place selector (`markLocationBound` in
  `src/trackers.ts`). On ALttP that finds `0x00040c` — 14 of 16 trackers, 15
  distinct values — and leaves exactly the two whole-run counters global.
  Verified live: standing in Turtle Rock, "Tanked the Turtle 4/11" now leads.

- [ ] **Re-judge the noise now that rows are readable.** `maxUnmet = 1` and the
  two-second un-paused run are still the plan's starting points. The question is
  no longer "can this be read" but "does it tell you something you did not know".

---

## Trigger-engine coverage, measured 2026-08-20

`pnpm coverage <gameId> …` (`scripts/coverage.ts`) compiles a set through the
real parser and counts refusals **by reason**, which the daemon deliberately
swallows one achievement at a time. Run on eleven sets:

| Set | Compiles | Chief refusal |
|---|---|---|
| A Link to the Past (SNES) | 109/109 — 100 % | — |
| Final Fantasy VII (PS1) | 207/207 — 100 % | — |
| Symphony of the Night (PS1) | 105/105 — 100 % | — |
| Crash Bandicoot (PS1) | 46/46 — 100 % | — |
| Metroid Fusion (GBA) | 43/43 — 100 % | — |
| Golden Sun (GBA) | 60/60 — 100 % | — |
| Advance Wars (GBA) | 92/92 — 100 % | — |
| Banjo-Kazooie (N64) | 59/60 — 98 % | 1 AddAddress |
| Super Mario 64 (N64) | 83/114 — 73 % | 30 AddAddress (26 %) |
| GoldenEye 007 (N64) | 75/141 — 53 % | **59 empty alt group** (42 %) |
| Metal Gear Solid (PS1) | **0/112 — 0 %** | 112 AddAddress (100 %) |
| **total** | 879/1089 — 80.7 % | 150 AddAddress, 60 empty group |

**Both were then fixed.** Re-measured on the same eleven sets: **1088/1089 —
99.9 %**. Metal Gear Solid 0/112 → 112/112, GoldenEye 53 % → 100 %, Super Mario
64 73 % → 100 %. The single remaining refusal is a float operand, a different
gap. The bimodal finding stands and is worth keeping: a set either barely uses
pointers or is built entirely on them, so `pnpm coverage <id>` remains the way to
know before playing.

Two conclusions the plan did not have:

- **`AddAddress` is bimodal, not gradual.** A set either barely uses pointers or
  is built entirely on them. "PS1/N64 needs it" is wrong as stated: three of the
  four PS1 sets are at 100 % and Metal Gear Solid is at 0. So the feature is not
  a percentage improvement across a library — it is the difference between a set
  working and a set being invisible. That is a stronger argument for building it,
  and a weaker one for building it *now*: it pays off only on the sets that use
  it, and `pnpm coverage <id>` answers that per game before playing.

- **An unplanned refusal is nearly as large.** 60 of the 210 failures are an
  *empty alt group* — a trailing `S` in `MemAddr`, 59 of them in GoldenEye. This
  is a serialisation artefact of the set editor, not a language feature, and it
  currently discards the whole achievement. It looks far cheaper than AddAddress
  but it is **not** trivial: an empty condition group is vacuously true, which the
  proximity radar would read as "zero conditions missing" and surface as an
  achievement about to fire. Needs a decision, not just a parser tweak.

## Backlog — proposed, not selected

Kept so the analysis is not lost. Full write-up in the plan file.

- **Live leaderboard ranking** — your PB, your rank and the #1 time next to the
  running clock. `API_GetUserGameLeaderboards` + `API_GetGameLeaderboards`
  (carries `TopEntry` for every leaderboard in one call) +
  `API_GetLeaderboardEntries` for neighbours and the participant total. The only
  candidate that changes a decision *during* an attempt. Now cheaper than it was:
  the session log already holds the local half of that comparison.
- **Automatic capture on unlock** — `SCREENSHOT` over the command interface at
  the moment the log announces the unlock; optionally a 30 s replay-buffer clip.
- **Friends live** — `API_GetUsersIFollow` (returns the key owner's list, no `u`
  parameter) then `API_GetUserSummary` per friend for their game and rich
  presence. The legitimate version of the site's "Recent Players" panel, which
  has **no Web API endpoint** and would otherwise require scraping HTML.
- **Where you stand on this game** — `API_GetAchievementDistribution` +
  `API_GetUserGameRankAndScore`.
- **Remote view** — daemon serves the state over HTTP + SSE on localhost, for a
  phone or second screen.
- **Community hints** — `API_GetComments` (`t=2`) for a selected achievement.
  Spoiler-heavy and needs a selection interaction the panel does not have.
- **History beyond the session** — the schema already keeps every session, but
  nothing reads across them. "Your best on this boss, ever" and "the third
  evening on this game" are queries away, and would need a surface the panel
  does not currently have.
- **`AddAddress` pointer chains** — still the single largest gap in tracker
  coverage, and unaffected by any of the above.
