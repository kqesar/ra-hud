# Local session memory

Part of the [architecture docs](README.md): the SQLite session log.

## Local session memory

<img src="media/record.png" alt="A leaderboard attempt beating the personal best, with tonight's tries as a sparkline next to the running clock" width="260" align="right">

The state files are a snapshot: they say what is true now and forget it a moment
later. RetroAchievements keeps lifetime totals and a personal best. Neither can
answer the questions a player actually asks in the middle of an evening — how
many times have I fought this boss, am I getting faster, how much have I earned
since I sat down.

`src/history.ts` keeps that, in a SQLite database at
`~/.local/state/ra-hud/history.db`. It is already inside the systemd unit's
`ReadWritePaths`, and it holds no secret: ids, timestamps, points and times.

### No new data source

Every write is driven from a signal the daemon already receives. Nothing here
adds a request, a poll or a file to watch.

| Written | From |
|---|---|
| session boundaries | the `contentLoaded` transitions `src/main.ts` already detects |
| unlocks | `UnlockEvent` off RetroArch's log, with the server payload as a backstop |
| attempts | `LeaderboardEvent`, which brackets an attempt exactly and carries the submitted figure |

The unlock backstop matters more than it looks. The log tap is optional
(`RA_LOG_TAIL=false`, or RetroArch simply not logging to a file), and without a
second source the session line would sit at zero for anyone in that
configuration — a broken feature rather than a degraded one. Both paths write the
same row, and the primary key on `(session_id, achievement_id)` makes the second
report a no-op instead of doubling the evening's point total.

### Schema

```sql
session(id, started_at, ended_at, game_id, system, game, hardcore,
        last_presence, game_title,                          -- revision 3
        family)                                             -- revision 4
unlock (session_id, achievement_id, at, points, hardcore,  -- PK on the pair
        screenshot)                                         -- revision 2
attempt(id, session_id, leaderboard_id, started_at, ended_at,
        outcome, value, value_ms, formatted)
suggestion(id, session_id, achievement_id,                  -- revision 5
           shown_at, hidden_at, unlocked_at)
```

Times are epoch milliseconds, not ISO strings: they sort as integers, subtract
without parsing, and the only consumer is that file.

`game_id` starts null. A session begins the instant RetroArch loads content,
which is up to a couple of minutes before RA agrees on *which* game that is —
that lag is the whole reason `syncing` exists. Recording the id held at that
moment would label the session with the previous game, so the column is filled in
exactly once, later: from rcheevos' identification when the log has one, else
once the summary has caught up. A ROM RA does not know keeps it null.

`attempt` carries the value twice. `value` is RA's own figure in whatever unit
the board uses; `value_ms` is the same figure in milliseconds, and only exists
for a time-formatted board. A best and a median need one unit to be comparable;
a score board contributes attempt counts and a sparkline, but no "record".

`unlock.screenshot` (revision 2) is the path of RetroArch's own capture of the
unlock, when it took one — never image data. It is what the end-of-session
recap's gallery reads; see *The moment of the unlock* in `panel.md`. The upgrade
from revision 1 is tested against a file database holding rows, which it keeps.

`session.last_presence` and `session.game_title` (revision 3) say where a
sitting ended and which game it was, in RA's words. The presence is the last
rich presence published, written when the sitting closes -- and only when that
state described the session's own game, since a session that never got past
syncing still shows the previous one. The title is written once, as soon as the
state names the session's game; the `game` column only has the content's file
name. Together they give the next sitting its first line, "La dernière fois, il
y a 3 j : In Turtle Rock" (`History.lastTime`: the latest *finished* sitting of
the game that has a presence), and the overview across games its names.
Migrated on a copy of the real log first (33 sessions, 16 unlocks, 17 attempts
before and after).

### Suggestions

`suggestion` (revision 5) records each "À faire maintenant" showing: one row
when the daemon's three-second gate lets a step through (`suggestionShown`),
`hidden_at` when it goes -- another step, the radar losing it, the sitting
closing -- and `unlocked_at` when the achievement follows. `recordUnlock`
credits the **latest** showing of that achievement in the **same** sitting,
on screen or gone less than five minutes ago (`SUGGESTION_GRACE_MS`), and only
the first report of the unlock: the server repeating it later changes nothing.
One unlock, one credit, so a step shown twice does not count twice.

`suggestionStats` reads the last 30 days for the dashboard: showings, hits, the
median delay from showing to unlock. A discarded sitting (a test launch, a short
unknown one) takes its suggestions with it. Migrated on a copy of the real log
first: 33 sessions, 16 unlocks and 17 attempts before and after, integrity ok.

### Migration discipline

Forward-only, in code, one entry per revision in `MIGRATIONS`, each applied in
its own transaction with its own version bump — an interrupted upgrade leaves the
database on the last complete revision rather than half-way through one.

**Never edit an existing entry.** A database in the field has already run it, so
an edit changes what new installs get and nothing else, which is exactly how two
machines end up with silently different schemas. Add an entry.

### Why SQLite, and why the built-in one

The read pattern is "median of the values for this leaderboard in this session",
which is a query rather than a scan — the case a JSONL journal with in-memory
aggregates handles worst. `node:sqlite` ships inside Node, so it costs no
dependency, no build step and no native module to rebuild after a Node upgrade.

The condition for choosing it over the JSONL fallback was that it had to run
**under the sandboxed systemd unit with a bare `node src/main.ts` and no extra
flag**. On Node 24.19 it does, with no experimental warning; the fallback was not
needed. Re-verified on Node 26.12, same result.

`DatabaseSync` is synchronous, which is acceptable *here* and would not be
elsewhere. Every write is one row on a transition the player caused — a game
loaded, an unlock, an attempt ending — and never anything on the 250 ms poll
loop. `journal_mode = WAL` and `synchronous = NORMAL` trade an fsync per commit
for one per checkpoint; the worst case is losing the last few seconds of a
session log to a power cut, which is the right trade for a file whose entire
content is a convenience.

### Aggregates are read on the hot path, so they are memoised

`statsFor` runs on every publish, four times a second. Its answer can only change
when an attempt opens or closes, and both of those invalidate the entry rather
than letting the loop pay for a query it cannot change. The session totals are
memoised the same way; only the elapsed figure is computed each time, and it is
one subtraction.

### Across games

`History.overview` sums the finished sittings of the last 7 and 30 days over
every game: time, distinct evenings, unlocks, points, and each game's share. It
is memoised like the per-game figures and recomputed when a sitting opens or
closes, when an unlock lands, or after ten minutes, since the window slides.
Titles come from `game_title` (revision 3); older rows of known games show
their file name. Content RA does not know is grouped by family, "alttpr · hors
RA" (see *Content RetroAchievements does not know*).

### Across evenings

<img src="media/game-facts.png" alt="SUR CE JEU: evenings on this game, rank, share of players and time left at the median pace, where you left off" width="260" align="right">

Every session row carries its `game_id`, so the log answers questions about a
game rather than an evening, and the "SUR CE JEU" block reads them:

- **how many evenings, how long in total** (`gameTotals`): distinct local
  calendar days with a session of this game, and the time in finished sessions.
  The open session's time is added by the panel off `session.startedAt`, on its
  own clock — published, a figure that grows every tick would rewrite
  `state.json` four times a second;
- **your best on a board, all evenings** (`bestAllMs` on each board's stats):
  shown beside tonight's record only when an earlier evening was better.

Both are memoised like the session aggregates: they only move when a session
opens, closes, learns its game, or an attempt closes. The same block carries two
RA figures fetched once per game load — your rank among the game's players and
how its players' unlock counts are spread ("10.2 % des joueurs ont 74 succès ou
plus", in the mode played) — and the time left at the median pace: RA's median
time to master, minus your position on that clock (the missable radar's). It is
worded as the median it is. Tonight's own rate is deliberately *not* turned into
a projection: one evening of boss retries and exploration is noise, and its
figures are already on screen a few lines up for the player to compare.

### What it refuses to claim

A single result is a reading, not a distribution. `medianMs` stays null until
there are two, because publishing the first attempt of the evening as a "median"
would put an authoritative-looking figure next to the run that produced it and
say nothing the figure itself did not already say.

Cancelled attempts count as attempts. Most attempts at a boss end in a reset, and
"your fourth try tonight" has to include them or the number describes a different
evening than the one you had.

### Content RetroAchievements does not know

A randomizer seed, a hack or a prototype hashes to nothing RA knows. Such a
sitting has no game id, so no per-game figure here uses it -- but it is an
evening of play, and the overview counts it. When rcheevos' verdict says the
hash is unknown (about a second after the load; see *Does RA know this ROM?* in
[detection](detection.md)), the open session is filed under a **family**
(`session.family`, revision 4; `src/family.ts`): the folder the ROM sits in,
from the full path in the log (`/roms/alttpr/<seed>.sfc` → `alttpr`), else the
name before " - ", else the whole name. Every seed is a different file; the
family is what puts them on one line, "alttpr · hors RA", in the overview. Rows
recorded before revision 4 got theirs by the name rule on upgrade: on the real
log, eleven seed sittings under three different names (one cut at a comma by
`GET_STATUS`) all became `alttpr`.

A sitting of unknown content shorter than **two minutes** is a test, not an
evening: on 2026-10-18 another tool loading ALttPR seeds left rows of 0.8 to 1.9
minutes. It is dropped when it closes -- `discardSession`, in one transaction,
attempts and unlocks first -- whether the content closed or the daemon stopped.
For a while that day every unknown sitting was dropped at the verdict; that lost
real randomizer evenings, which is why the family came in.

No recap is shown for such content: the panel hid it throughout. A known game
with an empty set is recorded like any other game: RA knows which game it is.

### Test launches

Tools testing against the real RetroArch -- the alltp-tracker session, this
repo's own checks -- start it with `--appendconfig=<overrides>`, so the player's
config, saves and states stay untouched. Their seed tests run 20 to 30 minutes,
past the two-minute floor above, and were being filed as randomizer evenings.
At a session's start the daemon lists the running processes
(`src/retroarch-process.ts`): when every RetroArch among them carries
`--appendconfig`, the session is a **test launch**. The panel shows as usual --
a tool testing the panel needs it -- and the row is discarded at closing, unlocks
and attempts included, like a short unknown sitting (`session.discarded`,
`reason: "test-launch"` in the journal).

"Every" is deliberate: a test instance running beside the player's own must not
drop the player's evening. The player's launcher passes no `--appendconfig`
(`RetroArch.AppImage %F`); a front-end that did would have every sitting
discarded, and this check would have to learn another marker.

### Backups

The daemon copies the log once a week into `backups/` beside it
(`history-YYYY-MM-DD.db`, the four newest kept), at start and then on a 6 h
check (`src/backup.ts`). The copy is made by SQLite's `VACUUM INTO`, not by
copying the file: in WAL mode recent writes live in `history.db-wal` until a
checkpoint, and a `cp` of the main file can miss them. `pnpm checkup` opens the
newest copy read-only, runs `PRAGMA integrity_check` and counts its sessions --
a backup nobody has read back is a hope, not a backup.

A systemd timer was the alternative, and was not worth it: a unit to install,
enable and watch, for a 28 KB file the daemon already holds open. Only files
named like its own copies are ever pruned; anything else in the directory is
left alone. To restore, stop the daemon and copy a backup over `history.db`
(removing `history.db-wal` and `-shm`, which belong to the replaced file).

### Failure is not fatal

A state directory that cannot be written, or a corrupt file, disables history and
logs why. The panel then behaves exactly as it did before this existed: attempt
counters vanish, everything else stays.
