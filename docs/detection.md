# Detection: what is loaded, and in which mode

Part of the [architecture docs](README.md): is a game loaded, which one, whether RA knows it, and the hardcore mode.

## Detecting "in a game" vs "in the menus"

The RA web API cannot answer this: it only ever reports the *last* game, however
long ago that was. Two mechanisms, in order of preference:

1. **RetroArch's UDP command interface** (`network_cmd_enable = "true"`).
   `GET_STATUS` replies `PLAYING <system>,<game>,crc32=…`, `PAUSED …`, or
   `CONTENTLESS`. Exact, and instant. This is the supported path. The name is
   not escaped, so it is read as everything between the first comma and
   `,crc32=`: splitting on every comma reported `Legend of Zelda` for
   `Legend of Zelda, The - A Link to the Past (USA)`.
2. **Rich-presence freshness**, when the command interface is off. RetroArch
   stops pushing rich presence in the menus, so a timestamp older than
   `RA_RP_FRESHNESS_MS` means "not playing". It works, but reacts in minutes
   rather than seconds, and cannot distinguish "just closed the game" from
   "still playing but the push has not landed".

### The cost of asking, every two seconds

This check runs every two seconds for as long as the user is logged in, so its
cost is not incidental — it *is* the daemon's idle footprint. The order of the
three probes is chosen accordingly, cheapest first:

1. **Is the command port bound?** One read of `/proc/net/udp`, looking for the
   port in the local-address column (55355 → `D83B`). RetroArch binds it
   whenever `network_cmd_enable` is on, so an unbound port answers "not running"
   for free, and no socket is created at all.
2. **`GET_STATUS` over UDP**, only when the port is bound. Bound but silent means
   RetroArch is there but busy, starting up or shutting down. If it answered
   within the last 10 s, the silence keeps meaning that last answer
   (`statusDuringSilence`); otherwise it is `unknown`, never `absent`. Reading a
   shutdown's two silent seconds as `unknown` used to drop the daemon onto the
   rich presence heuristic and flash the "syncing" placeholder just as the game
   closed; reading a busy load as `absent` would end the session mid-game.
   RetroArch also releases the port *before* its process exits, so an unbound
   port moments after an answer gets the same hold while the process lingers —
   checked every poll in that window, not every 15 s, so the exit itself still
   lands within one presence poll. Verified on 1.22.2: quitting now goes from the
   game straight to hidden, with no `unknown` and no placeholder in between.
3. **A full `/proc` scan**, at most every 15 s. The only case this catches is
   RetroArch running with the command interface *off*, so it does not need to be
   frequent — and it is by far the most expensive of the three.

Measured on the target machine, idle with RetroArch closed:

| Approach | CPU | over a 12 h session |
|---|---|---|
| `/proc` scan every 2 s | 1.034 % of a core | 7.4 min |
| Port check first | **0.214 %** | 1.5 min |

A five-fold reduction with no loss of responsiveness — detection still lands
1.5 s after launch. An earlier attempt bought the same saving by *stretching the
interval* instead, which was strictly worse: it traded latency the user can feel
(a panel arriving seconds after the game) for CPU nobody notices. Making the
question cheap beats asking it less often.

### The /proc matching trap

`isRetroArchRunning()` compares only **argv[0]'s basename**, never the full
command line. Matching the whole cmdline produces false positives from any
process that merely mentions RetroArch — a shell running `pkill retroarch`, an
editor with `retroarch.cfg` open, this project's own tooling. That bug kept the
HUD on screen with RetroArch closed and is easy to reintroduce.

### RA lags a game change

RetroArch knows a new game is loaded instantly; the RA servers take a few
seconds to register the session, and refresh rich presence only every ~2
minutes. In that window every RA field still describes the *previous* game.

While `syncing` is true the panel shows the ROM name straight from RetroArch
plus "Synchronisation avec RetroAchievements…", and hides progress and the
achievement list rather than confidently displaying another game's data.

**The signal is a title comparison**, not a timer. `src/titles.ts` matches RA's
catalogue title against the ROM name from `GET_STATUS`. Timestamp and id
heuristics were tried first and both failed in ordinary situations:

- a freshly started daemon has no previous `LastGameID` to compare against, so
  the id test silently passed and the panel showed the wrong game;
- `RichPresenceMsgDate` trails the data by up to two minutes, so the timestamp
  test kept the panel blanked long after RA had caught up.

Matching is token-based, because the two names come from different worlds: RA
says "The Legend of Zelda: A Link to the Past", RetroArch reports
"Legend of Zelda, The - A Link to the Past (USA)". Bracketed region and revision
tags, punctuation and articles are dropped, then at least 60 % of the shorter
title's words must appear in the other.

One rule saves it from a nasty false positive: **numeric tokens must match
exactly**. "Sonic the Hedgehog 2" and "Sonic the Hedgehog 3" share 67 % of their
words and would otherwise be judged the same game. `pnpm test` covers this.

While syncing, the API is polled every 3 s instead of 60 s, so the placeholder is
replaced the moment RA agrees. The decision itself is `syncVerdict` in
`src/session.ts`, a pure function covered by `src/session.test.ts`.

**With the log tap, rcheevos' own id settles it.** rcheevos asks RA which game
the ROM's hash belongs to a second or two after load, and logs the answer
(`Identified game: 355 "…"`); the summary names the game only once RA has
registered the session. Same server, same answer, earlier. When the log holds an
id for the content on screen (`src/main.ts`, `identifiedGameId`, fed to
`syncVerdict`):

- the summary counts as current exactly when its `LastGameID` is that id — the
  title and timestamp heuristics are bypassed;
- until then, the panel describes the game from `API_GetGameInfoAndUserProgress`,
  fetched by that id, instead of waiting (`withGameFromProgress` in
  `src/state.ts`). Counters and recent unlocks are derived from its achievement
  list; on game 355 they matched the summary's `Awarded` and
  `RecentAchievements` exactly. Rich presence stays empty until the local
  evaluator has a string, because the summary's copy describes the previous
  game;
- the live layer, the session log's `game_id` and every per-game RA call use that
  id from the start.

Without the log, or while its verdict concerns other content, everything above
falls back to the summary heuristics unchanged.

```mermaid
flowchart TD
    S{"log: identified N<br/>for this content?"}
    S -->|no| H{"title match, id moved on,<br/>or fresh rich presence?"}
    H -->|yes| CU["summary path"]
    H -->|no| SY["syncing placeholder"]
    S -->|yes| L{"summary LastGameID = N?"}
    L -->|yes| CU
    L -->|no| P{"payload for N<br/>in hand?"}
    P -->|yes| GP["payload path:<br/>game, counters, recent from N's set"]
    P -->|no| SY
```

The rich-presence oracle only hears the summary while it describes the game the
live layer is loaded for. The live layer can now start before RA has registered
the session, and the previous game's string would otherwise count against a
correct evaluator.

The live layer waits on the same signal, read off a state published **for this
session**. It used to read the previous publish, which on a session's first tick
still describes the menu or the last game and says `syncing: false` — so the
previous game's logic ran against the new game's memory until RA caught up, and
its id was written into the session log. On a ROM RA does not know, that lasted
the whole sitting.

### Measured latency

From launching a ROM to correct data on screen: **~5.5 s**, of which ~0.7 s is
RetroArch starting and ~4.6 s is the RA server registering the session. That
figure predates the log's id: with the tap on, the wait becomes rcheevos' own
identification — the same ~1–3 s as the `unrecognized` verdict below — plus one
`API_GetGameInfoAndUserProgress` round trip, **not yet measured end to end**.
Without the tap, the 4.6 s still dominates and is not ours to optimise — hence
showing RetroArch's own ROM name immediately rather than waiting for RA to
confirm it.

### Content RetroAchievements has nothing for

A loaded game is not enough to want the panel. On a ROM RA does not know — a
randomizer seed, a hack, a prototype, a bad dump — no RA session ever starts, so
`syncing` never clears: the panel used to sit on its placeholder for the whole
sitting, polling the summary at the 3 s syncing cadence for as long as the game
ran. The same holds, less visibly, for a game RA knows but has no achievement
for, and for RetroArch with achievements switched off.

`suppressed` in `state.json` names the reason, and the panel stays hidden exactly
as in the menus. A suppressed session makes no RA call and reads no memory
(`src/suppression.ts`).

| `suppressed` | Signal | Lands |
|---|---|---|
| `identifying` | rcheevos has hashed the ROM and is asking RA | at load, for 10 s at most |
| `unrecognized` | `Load failed (…): Unknown game` or `Game not recognized` | ~1–3 s after load |
| `no-achievements` | RA's set for this session's game is empty | with the log's id, once that set arrives; else once `syncing` clears, ~5 s |
| `achievements-off` | `cheevos_enable = "false"`, and no verdict for this content | at load |

**The signal is rcheevos' own verdict**, read from the log. It is the only
generic one: the web API cannot say "this hash is unknown" — it keeps describing
the previous game — and computing RA's hash locally would mean reimplementing
rcheevos' per-console hashing. Nothing in it is specific to randomizers: whatever
RA does not know, rcheevos says so.

```mermaid
stateDiagram-v2
    [*] --> unknown
    unknown --> identifying: Identifying game
    identifying --> identified: Identified game N
    identifying --> unrecognized: Unknown game / Game not recognized
    identifying --> unknown: any other Load failed
    identified --> unknown: Unloading game
    unrecognized --> unknown: Unloading game
    note right of unknown
        also on a new file, a truncated
        file, or a detached tail
    end note
```

Three details make it trustworthy rather than merely plausible:

- **A verdict is state, not an event.** The tail starts at the end of a file it
  has not seen, so that history is not replayed as fresh unlocks. The verdict
  cannot be skipped that way: rcheevos settles a ROM a second or two after load,
  and the daemon attaches to a new timestamped log about as late (2.1 s in the
  session that motivated this). On first attach the tail re-reads up to 256 KB
  for the verdict alone; unlocks in that backlog stay ignored. A session start
  also re-resolves the log path in the same tick rather than on the next presence
  poll.
- **A verdict is tied to the content on screen.** The log and `GET_STATUS` are
  separate channels and can race. A verdict counts only when the path on its
  `Identifying game` line starts with the name `GET_STATUS` reports — a prefix,
  because `GET_STATUS` names the content without its extension, and because it
  still holds if a name arrives cut short (`GET_STATUS` does not escape commas).
- **Every doubt shows the panel.** No log, a verdict about other content, an
  absent config key, a load that failed for another reason (no network says
  nothing about the ROM), an identification still silent after 10 s: each falls
  through to showing it. Hiding is only ever a positive conclusion, so the worst a
  missed signal can do is the behaviour that predates this.

The hold during `identifying` keeps an unknown ROM from flashing the panel for
the second or two before its verdict. The price is that a known game's panel
appears that much later, when it would only have shown the ROM name and the
syncing placeholder anyway.

`unrecognized` is held for the rest of the session: a ROM cannot become known
while it is loaded, and the log moves on to the next ROM up to a presence poll
before `GET_STATUS` does — switching content from the quick menu would otherwise
bring the panel back on the old one in between. `no-achievements` is latched the
same way, since a set does not grow mid-session.

`achievements-off` gives way to any verdict for this content. RetroArch writes a
toggle made in its menu back to `retroarch.cfg` on exit only, so rcheevos
visibly running outranks the file.

### One session, one object

Everything that describes the loaded content and nothing else — when it
started, which game RA was reporting before it, the RA id rcheevos announced
for it (latched, so the "Unloading game" line RetroArch logs while shutting
down cannot take it back), the RA id the live layer runs,
the suppression verdict, the empty-set latch, the standings owed — lives on a
`Session` record (`src/session.ts`). A new content key builds a fresh one;
leaving for the menu or loading other content goes through a single
`endSession()`. The previous design reset module variables by hand, in two
lists that had already drifted apart, and the previous game's state leaking into
the next one is a bug this project shipped (the live layer once ran the previous
game's logic against the new game's memory).

Three things are deliberately **not** on it:

- **The unconfirmed local unlocks, the sentinel's counters and the burst
  window.** Without the command interface no session ever starts, yet the log
  tap still delivers instant unlocks; on the session they would vanish for that
  configuration. They stay daemon-level and are reset in `beginSession`.
- **The paused flag.** It mirrors the live layer's attempt tracker, which
  survives `live.clear()`. Reset with the session while the tracker's stayed
  set, the next game would run its leaderboard clocks frozen.
- **Game-keyed caches** — the achievement list, the medians. They already
  compare game ids, and stay valid across sessions of the same game.

The two decisions most often gotten wrong live beside it as pure functions with
their own tests: `syncVerdict` (has RA caught up, and what describes the game
until it has) and `caughtUpGameId` (which RA id the live layer may trust).

## Hardcore vs softcore

Almost every figure RA publishes exists twice, once per mode: unlock counts,
points, and the share of players who own an achievement. Showing the wrong one is
not a rounding error — the softcore unlock rate of a progression achievement is
routinely double its hardcore rate, so a hardcore player reading it is being told
about a population they are not competing against.

The mode is therefore resolved once, at the root of the state, and every per-mode
figure downstream keys off it:

| Field | Softcore | Hardcore |
| --- | --- | --- |
| headline count | `progress.earned` | `progress.earnedHardcore` |
| points line | `progress.points` | `progress.pointsHardcore` |
| row unlock rate | `rarityPct` | `rarityHardcorePct` |

### Where the mode comes from

The web API never reports the mode of the *current session* — only per-mode
counts of past unlocks. Two local sources do, read in this order
(`sessionMode` in `src/main.ts`):

1. **RetroArch's log**, which rcheevos writes to at every change of mode
   (`applyModeLines` in `src/retroarch-log.ts`). Observed on 1.22.2:

   | Moment | Line |
   | :-- | :-- |
   | launch, setting off | `Hardcore disabled` |
   | game load | `Load started, hardcore active` / `… hardcore not active` |
   | game loaded | `Game 355 loaded, hardcore enabled` / `… hardcore disabled` |
   | switched on mid-game (Settings, or *Resume* in the Quick Menu) | `Hardcore enabled, waiting for reset`, then the core resets |
   | paused mid-game (Quick Menu > Achievements) | `Hardcore disabled` |

   It follows a mid-session switch within a poll: verified end to end on
   2026-10-18, a softcore launch read `softcore (log)` while `retroarch.cfg`
   said hardcore, and switching it on in the menu turned the panel's badge to
   HARDCORE within seconds. The log's mode is trusted only while its verdict
   describes the content on screen, which keeps a log from the previous launch
   (followed until the next path recheck) from speaking for this one; the
   backlog is read when the tail attaches, like the verdict.
2. **`cheevos_hardcore_mode_enable` in `retroarch.cfg`**, without the log tap.
   The daemon reads it, probing the native, Flatpak and portable-AppImage layouts
in that order (`RA_RETROARCH_CONFIG` overrides the probe). The read is cached on
the file's mtime: the presence loop runs every two seconds forever, so the
steady-state cost has to be a single `stat`, not a read and a regex.

When no config file is found, the state falls back to the old heuristic
(`NumAchievedHardcore > 0`) and says so in `hardcoreSource`, so a wrong-looking
panel can be diagnosed from the state file alone.

Two caveats of the config file, the reason it comes second:

- RetroArch keeps the toggle in memory and writes the file on exit (subject to
  `config_save_on_exit`). Without the log tap, flipping the mode mid-session is
  picked up at the next launch, not immediately.
- The file is read for exactly one key. It also holds `cheevos_token`, an
  account credential — it must never be logged or echoed.

The panel draws the split rather than hiding it: the progress bar stacks the full
unlock count in neutral grey under the hardcore share in RA's amber-to-gold
gradient, the same two layers the site uses, so softcore unlocks earned before
switching modes stay visible instead of silently disappearing from the total.

Those two colours are then reused wherever a mode is being stated — the
`HARDCORE` / `SOFTCORE` badge beside the points line, and the points figure of an
unlocked achievement — so the bar, the badge and any row agree at a glance
without the reader having to decode three separate conventions. The badge is
drawn in both modes on purpose: "no badge means softcore" is indistinguishable
from "the daemon has not said yet". A still-locked achievement has no mode and
stays neutral.

`consoles` aggregates `API_GetUserCompletionProgress.php` into the three buckets
the RA profile shows. RA distinguishes softcore "completed" from hardcore
"mastered" and likewise for beaten; the bar only has room for the site's three
columns, so both completion kinds collapse to *mastered* and both beaten kinds to
*beaten* -- labelled *Maîtrisés* and *Terminés* on the panel, in the site's
colours, beside *Inachevés*. Short console labels ("SNES", "GBA") are taken from RA's own icon
filenames rather than a hand-written mapping that would drift from the site, and
the icons themselves come from `API_GetConsoleIDs.php` so they match exactly.

`achievements` comes from a second endpoint,
`API_GetGameInfoAndUserProgress.php?g=<id>`, because the summary endpoint only
carries counts and a handful of recent unlocks. It is fetched only while a game
is loaded, and attached to the state only when its game id matches the game on
screen — otherwise a game change would briefly list the previous game's set.
