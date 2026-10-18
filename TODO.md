# TODO

Work in flight and work agreed but not started, newest first. Everything below
the third batch is a record of what shipped and why, kept because the reasoning
is the expensive part.

Full write-ups, including the options that were rejected:
`~/.claude/plans/iterative-conjuring-aurora.md` (first batch) and
`~/.claude/plans/noble-mapping-journal.md` (second and third).

---

## Fixed 2026-10-18 — the rich presence oracle demoted a correct evaluator

Observed three times on 2026-08-20, resetting A Link to the Past to retry a boss:
the oracle (`noteServerRichPresence`, `src/live.ts`) distrusted an evaluator that
was right, and the rich presence line fell back to RA's copy, up to ~3 minutes
stale, for the rest of the session.

Three causes, the third not in the original diagnosis:

1. **Strikes counted polls, not server values.** The summary is polled every
   60 s, RetroArch pings every ~120 s, so one lagging value was judged two or
   three times. *Fixed as planned:* the last judged value is remembered and
   skipped.
2. **The window aged strings from when they appeared.** The diagnosis written
   here proposed widening it to `120 s + 2 × pollIntervalMs`. That does not fix
   it: a string can be current for any length of time, so no fixed width covers
   a string that outlives it and is replaced just before the server echoes it.
   *Fixed instead* by ageing each string from when it was *replaced*; the
   current one never ages out. The window is now two ping intervals (240 s),
   and the poll interval plays no part — we judge whatever the last ping left.
3. **A never-changing string stopped being judged.** Under the old ageing, a
   string unchanged for 150 s emptied the window, and an empty window skips the
   check. A wrong address space often produces exactly that — one constant
   string — so the oracle went blind on the failure it exists for. Fixed by the
   same change as 2.

`ORACLE_STRIKES` stays at 3. Three new tests in `src/live.test.ts`, each
confirmed to fail on the old code. Docs: `docs/live-memory.md#the-server-as-an-oracle`.

- [x] **Reset mid-session: the evaluator survives.** Verified 2026-10-18 on A
  Link to the Past (game 355): two core resets in RetroArch's log over a
  13-minute session (~9 min un-paused, read off the per-minute poll counts),
  the oracle active (`LastGameID` = the loaded game), no
  `disagreed with the server` line in the journal, `richPresenceSource` still
  `local` at the end. The server was caught lagging at that point — its last
  ping showed *Light World • Master Sword & Flute* while the evaluator had moved
  on to *Dark World • Master Sword & Bow* — and the evaluator stayed trusted.
  This shows no false demotion; it cannot show the old code would have
  demoted in this particular session. The deterministic reproduction is the
  unit test.
- [ ] **A deliberately corrupted local string still demotes** — covered by
  `src/live.test.ts` only, not exercised live.

---

## Seventh batch — agreed 2026-10-18 (night)

Six of seven proposals agreed (the off-machine backup was declined), plus one
found while planning; plan in `~/.claude/plans/generic-doodling-kettle.md`.

- [x] **0. Test launches are not sittings.** A RetroArch started with
  `--appendconfig` (every tool's test launch) shows the panel but its session
  is discarded at closing; a test instance beside the player's own never drops
  the player's. `src/retroarch-process.ts`, `src/e2e/sittings.e2e.ts`.
- [x] **5. systemd watchdog and real readiness.** `Type=notify`, `READY=1`
  after the first tick, `WATCHDOG=1` every 20 s while ticks keep finishing,
  `WatchdogSec=60`, all through `systemd-notify` (`src/notify.ts`); deploy
  waits on readiness; `checkup` counts watchdog restarts.
- [x] **3. Local visual tests.** `pnpm visual`: every scenario captured at
  240×1080, 320×1440 and 480×2160 (`shell/Capture.qml`, `grabToImage`) with a
  frozen clock (`shell/Clock.qml`), compared with `magick compare -fuzz 2%`.
  Approved captures stay local (`.visual/`, machine-specific). A one-pixel
  padding change was caught.
- [x] **4. Dashboard tabs.** Jeu / Soirées & bilan / Technique
  (`DashboardContent.qml`, `logic/dashboard.mjs`); opens on the last tab, Jeu
  giving way without a game; "SUCCÈS MANQUANTS" no longer shown over nothing.
  Scenario `nogame`; the three tabs captured by `pnpm visual`.
- [x] **2. Measure "À faire maintenant".** Decided in the daemon
  (`src/next-step.ts`, same rules and three seconds, tests ported), published
  as `live.next` (schema 25); each showing and whether the unlock followed
  within 5 min in history revision 5; pins read from `panel-prefs.json` with
  Zod; the 30-day share in the Technique tab; `next.shown/hidden/hit` in the
  journal. Bars identical to the pixel after the move.
- [ ] **7. alltp-tracker's stream view in the bars during a seed.** *Stopped,
  as the plan said it would on this.* A `WebEngineView` inside Quickshell 0.3.2
  aborts the whole panel (`FATAL: Argument list is empty…`, Chromium's
  command line). A separate process works (Qt's `qml` runtime + KDE
  `layer-shell-qt`): the obs grid rendered in a 320×280 overlay surface, scaled
  0.625, for ~450 MB while running. Still needs an obs view that tracks on its
  own via SNI -- the tracker's rule today is "only the tracker autotracks", and
  the alltp-tracker session puts that to the user. Options for the user: see
  `docs/panel.md`, *Web content in the bars*.
- [x] **1. Verification evening.** `pnpm session-report` (one sitting: unlocks,
  suggestions followed, journal trouble) and the checklist in
  `docs/operations.md`, *A verification evening*.

---

## Sixth batch — agreed 2026-10-18 (evening)

Six proposals, all agreed; plan in `~/.claude/plans/generic-doodling-kettle.md`.

- [x] **1. Randomizer sittings, by family.** Unknown content is kept again,
  filed under its folder (`alttpr`), shown as "alttpr · hors RA" in the
  overview; under 2 min it is a test and dropped. History revision 4,
  backfilled: 11 real seed sittings, three names, one family.
- [x] **2. Dev / prod separation.** `scripts/deploy.sh`: clean tree, HEAD =
  origin/main, CI green, then `git archive` into `releases/<date>-<sha>`, an
  atomic switch of `current`, restart, automatic switch back if a service does
  not come up, five releases kept; `--rollback`. Units name `current`; `pnpm
  dev` / `dev:panel` use `.dev-state/`. `qs` keeps the symlink path, so the
  KDE shortcut names `current`. See `docs/deployment.md`.
- [x] **3. Security alerts.** Dependabot vulnerability alerts and security
  updates enabled and read back through the API; CI runs `pnpm audit --audit-level
  high` and `pnpm audit signatures` (68 packages signed). See *Supply chain* in
  `docs/deployment.md`.
- [x] **4. e2e failure paths.** Shared `src/e2e/harness.ts`; RA 500 (stale,
  values kept, next try 60 s), RA 429 (next try 300 s, no retry in 12 s),
  RetroArch relaunched (new log followed). Failure lines now log the delay
  chosen; a mutation of the 429 floor was caught.
- [x] **5. Structured JSON logs.** `src/log.ts`: one JSON object per line,
  named events, syslog priority prefix under journald (`journalctl -p warning`
  works). `ra.throttled` emitted on every 429 and counted by `checkup`; `pnpm
  logs` for reading. Events listed in `docs/operations.md`.
- [x] **6. "À faire maintenant".** `nextStep`: only radar rows a named
  condition away and not earned; urgency order pinned > missable > weekly >
  here > set order; silent when memory is unreadable, the evaluator distrusted,
  RA syncing or the sitting over; shown after 3 s of the same candidate, gone at
  once; not listed twice. Every rule tested, the silences included.

---

## Fifth batch — agreed 2026-10-18 (afternoon)

Eight proposals, all agreed; plan in `~/.claude/plans/generic-doodling-kettle.md`.
Order: data safety, then the test net, then the refactor, then features.

- [x] **1. history.db backups** (#7). Weekly `VACUUM INTO` copies by the daemon,
  four kept, read back by `pnpm checkup`. First real copy 2026-10-18: 33
  sessions, intact. The hand-made `history.db.bak-*` files are the user's and
  were left in place.
- [x] **2. Dependabot** (#8). One weekly grouped PR for npm and actions, as in
  the tracker; `@types/node` majors ignored (they follow the runtime). Front
  (QML) has no package dependencies and there is no Dockerfile; the Node
  runtime stays a manual LTS decision.
- [x] **3. Daemon integration tests** (#4). `pnpm test:e2e`, in CI: the real
  daemon against a fake RA and a fake RetroArch, one evening in six steps, ~10 s.
  Needed `RA_SERVER` (https or loopback http only) and a lock keyed on the
  state path. A mutation of the subset-refetch rule made it fail, as it should.
- [x] **4. Split main.ts** (#5). 1 500 → 819 lines, in three committed steps:
  `GameData` (per-game state, one method per reset), `build-state.ts` (the
  assembly from explicit inputs, now unit-tested), `api-tasks.ts` (every RA
  call). Behaviour unchanged: unit and e2e suites green at each step.
- [x] **5. Beaten / mastered** (#2). RA's rule on the merged core list, so it
  shows at the deciding unlock with no request: TERMINÉ / MAÎTRISÉ (COMPLÉTÉ in
  softcore) beside the mode badge, and JEU TERMINÉ in the latest-unlock header
  for 20 s when it steps up. Schema 21. Seen through the scenario harness.
- [x] **6. "Last time"** (#1). History revision 3 (`last_presence`,
  `game_title`), migrated on a copy of the real log first with nothing lost.
  The presence is recorded only when the last state described the session's
  own game. First 15 min: a line under the rich presence; then in SUR CE JEU;
  always in the dashboard. Schema 22; checked end to end.
- [x] **7. Overview across games** (#3). `History.overview`: last 7 and 30
  days, every game, finished sittings, memoised; a BILAN section in the
  dashboard. Schema 23. Seen on the real log: it lists ALttPR seed sittings
  recorded before the unknown-ROM change -- a trade-off flagged to the user,
  since seeds are now left out of the overview too.
- [x] **8. RA request budget** (#6). Every RA call counted for the last hour:
  an hourly journal line, a 5-min snapshot in the dashboard (429s in amber),
  and a `checkup` verdict from 24 h of journal. Schema 24. First real run: two
  429s from the evening before, both on API_GetGameLeaderboards.

---

## Fourth batch — agreed 2026-10-18 (evening)

Ten proposals, all agreed; plan in `~/.claude/plans/generic-doodling-kettle.md`.
Order: foundations first, so every later contract change is checked.

- [x] **1. Contract test and tested panel logic** (#7, #6). `src/contract.test.ts`
  checks every `data.X` / `live.X` the panel reads against what the daemon
  writes, every singleton member and every module call. The panel's own rules
  moved to `shell/logic/*.mjs`, run by Node and by Quickshell alike. It found two
  bugs on the way: unknown rarities floated to the top of a descending sort, and
  a running clock printed `0:60.00`. Quickshell 0.3.2 does not hot-reload an
  `.mjs`; `shell.qml` now watches them. See `docs/panel.md#logic-outside-qml`.
- [x] **2. Deferred fetches factored** (#8). `src/owed.ts`: one `runOwed` with the
  shared policy (still wanted, bounded retries, 429 floor, no retry over a fresh
  request), tested on its own; standings and placement are two jobs. Behaviour
  unchanged.
- [x] **3. Set revision detection** (#2). Once per game load, the web set's ids
  against the cached logic's; a difference refetches and recompiles. Free in the
  normal case, checked on three real sets with no false drift. See
  `docs/live-memory.md#when-the-set-is-revised`.
- [x] **4. Subsets** (#1). The log's hash names the content's sets
  (`r=achievementsets`, cached a week); the live layer compiles them with the
  core, the sentinel asks for every set in one request, and each subset's web
  list is fetched on its own schedule. Tested for real on A Link to the Past:
  Low% 0/14 beside 74/109, 123 triggers in the same 4 spans, standings and
  placement unaffected. Schema 19. See `docs/subsets.md`. Follow-up asked by
  the user the same day: the core and Low% rows interleaved in a rarity sort and
  read as a bug, so a set filter (Tous · Principal · LOW%) now narrows the list.
- [x] **5. Hardcore followed live from the log** (#3). Lines observed on a real
  softcore launch, a switch on in Settings, a pause and a resume from the Quick
  Menu; the log outranks retroarch.cfg while its verdict describes the content.
  Verified end to end: `softcore (log)` against a hardcore config, then
  HARDCORE within seconds of the switch. `hardcoreSource` gains `"log"`.
- [x] **6. Achievement of the week** (#4). Fetched once a day at most, cached
  as its projection (the payload is 79 KB of unlocks). On the loaded game: a
  SEMAINE tag on its row and a block heading À PORTÉE; always named in the
  dashboard. RA's unlock list holds the latest 500 only, so "earned" can be
  unknown off the loaded game. Schema 20.
- [x] **7. French console legend** (#5). Terminés / Maîtrisés in RA's colours,
  "manquables restants", and "présence enrichie" (RetroArch's own French) in the
  degraded line. Every other panel string was already French.
- [x] **8. Scenario harness** (#9). `pnpm scenario [<name> [--panel]]`: ten
  situations on a made-up game, validated against the contract by a test. Better
  than planned: it writes to its own `XDG_STATE_HOME`, so the daemon keeps
  running and the user's prefs are never touched -- no need to refuse when the
  service is active.
- [x] **9. KDE shortcut for the dashboard** (#10). `Meta+Shift+R`, through a
  launcher with `X-KDE-Shortcuts` and `kbuildsycoca6` rather than editing
  `kglobalshortcutsrc` (KWin owns it). Fired over D-Bus: it opens then closes
  the dashboard. Desktop config, outside the repo; recipe in
  `docs/panel.md#the-kde-shortcut`.

## Open — 2026-10-18

- [x] **Test sittings in `history.db`** — removed by the user on 2026-10-18 (with a
  backup, `history.db.bak-before-test-cleanup`); verified: 33 sessions, none in
  34–48. Visual checks since use fixture state files rather than RetroArch, so
  no further test sitting is recorded. Original note: driving a real RetroArch to test the
  2026-10-18 work recorded sessions **34–48** (ALttP and Congo's Caper, no unlock,
  no attempt). They inflate "SUR CE JEU" (evenings, total time) and the
  dashboard's evening table. Removing them was refused by the permission layer,
  rightly — it is the user's data. Sessions 30–33 predate the tests and are real.
- [ ] **Not exercised end to end**, tested through fixtures instead: a real right
  click to pin (no input tool under Wayland), a real personal best, a recap with
  real unlocks. Worth a glance in the next real session.
- [x] **Number formatting** — French typography panel-wide since 2026-10-18
  (`118 378`, `15,6 %`), clocks excepted; see `docs/panel.md#typography`. The
  English profile line ("Site Rank: … of …") went French with it.
- [x] **Sittings of unknown ROMs are no longer recorded** (2026-10-18, asked by
  the user): `discardSession` drops the row the moment rcheevos says the hash is
  unknown, and no recap is shown for it. Verified on a real ALttPR seed. Sessions
  49–51, recorded before the fix from another tool's seed tests, are left for
  the user to delete.
- Correction: commit `cead390` says declaring pnpm in `devEngines.packageManager`
  is what records its checksums in the lockfile. Measured afterwards, it is
  **pnpm 12** that records them, from `packageManager` alone as well; pnpm 11
  only did with `devEngines`. Pushed history is left as is; this is the record.

---

## Panel UX — done 2026-10-18

Four proposals from the 2026-10-18 review, outside the third batch: a degraded
line naming what runs below par (rich presence from the server, log not
followed, command interface silent); pause as a reading mode (descriptions
shown, caps lifted daemon-side); pinning an achievement as the evening's goal
(right click, OBJECTIF block); a rare-unlock sweep under 5 %. Schema 13. Not
exercised: a real right click — no input tool under Wayland — so pinning was
tested through `panel-prefs.json`. Docs: `docs/panel.md#interaction`.

---

## Third batch — agreed 2026-08-20, not started

Five chantiers, ordered. The thread running through them: **the panel already
computes more than it shows.** Place data feeds one block, the SQLite history
keeps every evening and nothing reads it back, standings are only shown during an
attempt. Three of the five add no new data source at all.

Three arbitrations are already settled and frame the batch:

- **DP-1 is occupied while playing**, so the second screen is an *on-demand
  window*, not a permanent surface;
- **the proximity radar merges into the ICI block** — the last open case from the
  first batch;
- all four proposed directions are in.

### 1. E — Merge the proximity radar into ICI  *(small)* — **done 2026-10-18**

One block, À PORTÉE: local rows first, a local row the radar finds carries its
missing condition, then the radar's finds from elsewhere with two reserved slots
(`REACH_RESERVED`) — the trap below is a test (`a full room still leaves the
radar's find from elsewhere a row`, checked to fail without the reserve).
`nearby` left the state contract (schema 11); `RA_PROXIMITY_MAX` is gone.
Docs: `docs/radars.md#merged-into-the-within-reach-block`.


First, because it is the smallest and it closes the first batch's last open case.
An achievement one condition away *and* playable here is the same row shown
twice, in two blocks competing for the same bar height. Merged: an ICI row
carries a marker and the missing condition (`Bombs possessed ↑`) when the radar
says it is imminent, and the À PORTÉE block goes away.

**The trap not to miss:** an achievement one condition away that is *not* bound to
a place — "collect 999 rupees" — would stop appearing anywhere. Those rows stay,
in the same block, below the local ones. The block therefore stops being "here"
in the strict sense and becomes "within reach", which the heading must reflect.

`RA_PROXIMITY_MAX` disappears. `RA_PROXIMITY` stays: it is the switch that
decides whether all 109 triggers are compiled rather than the 29 carrying a
`Trigger` condition.

Files: `src/live.ts` (merge inside `hereList`), `shell/GamePanel.qml` (delete the
block), `src/config.ts`, `docs/radars.md`.

### 2. A — Place data, everywhere  *(medium)* — **done 2026-10-18**

All four, as specified: `places` per achievement in `state.json` (schema 12),
missables say where, the Ici chip, "2/5 ici", the Lieu sort (dungeon order, by
the set's display order). Multi-place rows show the first plus "+n". Measured on
ALttP: 31/109 labelled across 13 places. Docs: `docs/radars.md#places-everywhere`.


`src/here.ts` already knows, for **every** achievement in a set, which place its
trigger binds it to, and can name that place in the set author's words. One line
of the panel uses it. Four near-free consequences:

1. **Missables say where.** "It's a Trap!" becomes "It's a Trap! — Thieves'
   Town". Today the block announces a probable loss without saying where it
   happened, which is half of what you need to decide whether to reload a save.
2. **An "Ici" chip in the right-hand list**, on the existing `Prefs` machinery:
   filter 109 achievements down to the current place.
3. **A "2/5 here" counter** at the head of the block — the question you actually
   ask on leaving a room.
4. **A "Place" sort** that groups the set by dungeon.

Published as `places: string[]` per achievement in **`state.json`**: it is fixed
for the life of the set, so it belongs in the slow half. The current place is
already in `live.json`.

**To arbitrate:** an achievement can belong to several places. Proposal — publish
the list, the row shows the first plus "+n", the filter tests membership. Revisit
on a set that abuses it.

**Honesty:** none of this exists on a set with no place discriminator. The field
is then empty everywhere and the chip and the sort do not appear — the same rule
the ICI block already follows.

Files: `src/here.ts` (export the value → name table), `src/state.ts`
(`HudGameAchievement.places`), `src/live.ts`, `shell/AchievementPanel.qml`,
`shell/AchievementRow.qml`, `shell/GamePanel.qml`.

### 3. C — The moment of the unlock  *(medium)* — **done 2026-10-18**

C1 changed mechanism, for the better: RetroArch already saves every unlock as
`<content>-cheevo-<id>.png` (`cheevos_auto_screenshot`), so the daemon looks the
file up by id — no `SCREENSHOT` command, no timing correlation, no ambiguity to
refuse. Migration 2 keeps the path per unlock. C2 judges a record when the
submission lands, before the standings refetch. C3 holds a recap 20 s after the
game closes. Found on the way: every submitted figure rendered black (`""` as a
QML colour). Docs: `docs/panel.md#the-moment-of-the-unlock`.


**C1 — Automatic capture.** Send `SCREENSHOT` over the UDP command interface the
moment the log tap announces the unlock, and keep the image. `src/retroarch.ts`
only knows how to ask `GET_STATUS` today (`queryCommandInterface`); it needs a
fire-and-forget send.

*The delicate part, not to underestimate:* RetroArch names the file itself.
Finding it means watching its screenshot directory (`screenshot_directory` in
`retroarch.cfg`, already read by `readRetroarchSettings`) and taking the file
that appeared just after the send. That is temporal correlation, not
identification: two unlocks in the same second, or a capture you took yourself at
that instant, and the association is wrong. The project's rule applies — when
ambiguous, associate nothing rather than associate wrongly.

Storage: a column on `unlock`, migration #2 (the mechanism exists in
`src/history.ts`, each migration in its own transaction). Display: a thumbnail on
the DERNIER SUCCÈS row, and a gallery in the session recap below. `SCREENSHOT`
has no effect on hardcore.

**C2 — Celebrate a personal best.** The data was missing; it has been there since
the second batch. On a `submitted` `LeaderboardEvent`, compare against
`standing.bestMs`; if better, a distinct sweep and "RECORD PERSONNEL". Reuses the
unlock animation in `shell/AchievementPanel.qml`, already written to play once.

**C3 — End-of-session recap.** The panel vanishes the instant RetroArch closes —
exactly when the evening's tally becomes interesting. Hold it ~20 s: unlocks,
points, attempts, best times, captures. Touches `HudState.active`, which drives
visibility: it needs a "the session just ended" state distinct from "nothing is
running", or the panel reappears at the next launch showing last night's recap.

Files: `src/retroarch.ts`, `src/main.ts`, `src/history.ts` (migration + the recap
query), `src/state.ts`, `shell/HudState.qml`, `shell/GamePanel.qml`.

### 4. D — Long memory  *(medium)* — **done 2026-10-18**

"SUR CE JEU": evenings and total time (finished sittings + tonight on the panel's
clock), rank among the game's players, share with at least your count, time left
to master at the median pace. All-evenings best on each board's note. The two
RA calls are deferred 20 s and once per game. The pace compares nothing against
tonight's rate — deliberately, see `docs/history.md#across-evenings`. Measured on
ALttP: 3rd evening, 5 h 31, rank 4,358 of 48,916, 10.2 % with 74+, ~10 h 24 left.


The SQLite file has kept `session`, `unlock` and `attempt` since the first
evening, with `game_id` on each session. **Nothing reads across sessions.** Three
queries open the whole thing up:

- "**third evening on this game · 7 h 40 in total**", beside what tonight
  produced;
- "**best Moldorm 0:41, all evenings**", beside tonight's best, which is the only
  one the panel currently knows;
- **pace**, carefully worded: remaining achievements × their median unlock time
  (RA publishes it, `fetchGameProgression` already fetches it for the missable
  radar) against your actual rate tonight. It is an estimate off medians, with
  the same vocabulary discipline as the SANS RETOUR block — and the same risk: an
  estimate stated too firmly makes the whole block ignorable.

Plus two calls that place you on *this game* rather than in time:
`API_GetUserGameRankAndScore` and `API_GetAchievementDistribution` ("you are in
the 12 % with at least 70 achievements"). Both near-static: one call per game
load.

Files: `src/history.ts` (cross-session queries), `src/ra-api.ts` (two fetchers +
Zod schemas), `src/state.ts`, `shell/GamePanel.qml`.

### 5. B — On-demand dashboard  *(large)* — **done 2026-10-18**

As specified: `FloatingWindow` in a `LazyLoader`, an `IpcHandler` (`dashboard
toggle`) and a button on the bar. Within reach is uncapped by reading `places`
in QML rather than moving the daemon's tested cap. `boards` and `byEvening` are
published at no extra request (schema 18). Found: a hot reload does not register
a new `IpcHandler`; the panel needs one restart. Docs: `docs/panel.md#the-dashboard`.


The biggest item, and the one that lifts the standing constraint: **291 logical
pixels of width.** Everything above competes for it — descriptions on hover,
capped lists, blocks that yield their space.

DP-1 being occupied, this is **not** a second permanent bar but an ordinary
window, opened when wanted: movable, resizable, parkable on another virtual
desktop, closable.

Mechanics, verified present in Quickshell 0.3:

| Piece | Role |
|---|---|
| `FloatingWindow` (`Quickshell`) | ordinary xdg window, no layer-shell |
| `LazyLoader` (`Quickshell`) | costs nothing until opened |
| `IpcHandler` (`Quickshell.Io`) | `qs ipc call dashboard toggle`, bound to a KDE shortcut |

Contents — what the bar cannot carry: the full list with **descriptions always
visible** (no mandatory hover), grouped by place thanks to chantier A; the ICI
block unfolded with no row cap; **all 16 leaderboards with your rank**, not only
the running one; the evening history from chantier D, as a table.

One daemon-side addition: standings are currently attached only to *running*
attempts, so the full board table needs publishing. The data is already fetched
(`fetchGameLeaderboards` / `fetchUserGameLeaderboards`) — no extra call, just one
more field in the slow half. The rest is QML reusing `HudState`, `Theme`,
`AchievementRow` and `TrackerRow` as they are.

Files: `shell/Dashboard.qml` (new), `shell/shell.qml`, `src/state.ts`,
`src/live.ts`, `src/main.ts`.

### Verification, when the time comes

`pnpm test` and `pnpm typecheck` per lot, plus a real session, as this project
has done throughout.

- **E**: force an achievement one condition away *outside* the current place and
  check it still appears — that is the case the merge can lose.
- **A**: walk into a dungeon and check the chip and the counter agree with the
  block; then a set with no discriminator, where all of it must disappear without
  leaving a gap.
- **C1**: unlock two achievements in a cascade and check the correlation refuses
  to associate rather than guessing.
- **D**: compare the cross-session total against `sqlite3 history.db`.
- **B**: open and close the window mid-game and check neither the bar nor the
  game flinches — one process, two surfaces.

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
  `docs/radars.md#the-missable-radar`. Schema bumped 6 → 7.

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
  `docs/history.md#local-session-memory`.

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
  - Docs: `docs/radars.md#the-proximity-radar`.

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

- [x] **Re-judge the noise now that rows are readable — decided, superseded.**
  The question was "does this tell you something you did not know". The ICI block
  of the second batch answers the actionable half of it directly, from the set's
  own place gate rather than from a heuristic, so the two blocks now overlap. The
  resolution is not more tuning but a merge: see chantier E of the third batch.
  `maxUnmet = 1` and the two-second un-paused run stand as they are.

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

## Backlog — analysed, not scheduled

Kept so the analysis is not lost. What used to sit here has mostly moved: live
leaderboard ranking and `AddAddress` shipped in the second batch, and automatic
capture, "where you stand" and cross-session history are chantiers C, D and D of
the third. What remains:

- **Remote view over HTTP + SSE** (phone or tablet). Costed, since it was
  promised: ~200 lines of daemon on `node:http` plus a self-contained page, and
  pedagogically interesting — SSE, no framework, no dependency. Set aside because
  it **duplicates the on-demand dashboard** for a device nobody asked for, and it
  opens a LAN port carrying the RA username, the current game and the whole
  progression. The dashboard has no security surface; this one does. Revisit if
  "watch it without being at the keyboard" turns out to be a real need.
- **Friends live** — `API_GetUsersIFollow` (returns the key owner's list, no `u`
  parameter) then `API_GetUserSummary` per friend for their game and rich
  presence. The legitimate version of the site's "Recent Players" panel, which
  has **no Web API endpoint** and would otherwise require scraping HTML. Nothing
  it shows changes a decision mid-game, which is why it keeps losing.
- **Community hints** — `API_GetComments` (`t=2`) for a selected achievement.
  Spoiler-heavy, and it needs a selection interaction the panel does not have.
- **Float operands (`fF`)** — the last construct the trigger engine refuses.
  Exactly **one achievement in 1089** across the eleven measured sets (GoldenEye's
  "James, You Were Wonderful!"). Recorded, not planned.
- **`K:` Remember** — the other refused flag. **Measured 2026-10-18: used by 0 of
  1,103 achievements** across the twelve cached sets (the eleven above plus
  Congo's Caper; `pnpm coverage` on every id under `~/.cache/ra-hud/patch`). Same
  run: 1102/1103 compile, the float operand being the only refusal. Achievements
  only — leaderboards and rich presence are not counted by `coverage`. Nothing
  to build until a set you play shows it.
- **Internationalisation** — the panel is hard-coded French. Only becomes a
  subject if the repository is published.
