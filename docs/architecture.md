# ra-hud — architecture

A persistent RetroAchievements panel drawn in the pillarbox bars beside a 4:3
game, on KDE Plasma / Wayland.

## Why this exists

RetroArch already computes far more RetroAchievements context than it shows.

| Signal | RetroArch behaviour | Persistent on screen? |
|---|---|---|
| Achievement unlock | Toast notification | No — fades |
| Mastery / summary | Toast at game start | No |
| Leaderboard tracker | Live value while a leaderboard runs | Yes, but only during a leaderboard |
| Challenge indicator | Badge while an achievement is "primed" | Yes, but only while primed |
| Progress tracker | Measured progress, e.g. 34/100 | Transient |
| **Rich presence** | Computed continuously | **Never displayed locally** — pushed to the RA servers only |

There is no built-in way to keep "12/40 achievements · 340 pts" on screen during
play, and no API to draw arbitrary content into the black bars. `ra-hud` fills
that gap by reading the data back from the RA web API and painting it into the
pillarbox with a Wayland layer-shell surface.

The rich presence round-trip is the key trick: RetroArch refuses to show us the
string it computed, but it uploads it, and `API_GetUserSummary` gives it back.

## Data flow

```mermaid
flowchart LR
    RA["RetroArch<br/>cheevos_richpresence_enable"] -->|"push, every ~2 min"| SRV["RetroAchievements<br/>servers"]
    RA -->|"UDP GET_STATUS, 2 s"| D
    SRV -->|"HTTPS poll, 60 s<br/>API_GetUserSummary<br/>API_GetGameInfoAndUserProgress"| D["ra-hud daemon<br/>Node 24 · TypeScript"]
    PROC["/proc scan"] -.->|"fallback: alive?"| D
    D -->|"Zod validation"| D
    D -->|"atomic write<br/>tmp + rename"| J[("~/.local/state/<br/>ra-hud/state.json")]
    J -->|"FileView watchChanges"| Q["Quickshell<br/>wlr-layer-shell, overlay layer"]
    Q --> L["left bar<br/>game · rich presence · profile"]
    Q --> R["right bar<br/>progress · latest unlock<br/>filterable achievement list"]
    Q -->|"click → xdg-open"| WEB["retroachievements.org"]
```

Two processes, one file between them. The split exists so that:

- the API key never enters the QML process;
- the panel can be developed and tested against a hand-written `state.json`,
  with no network and no credentials;
- a crash in either half does not take the other down.

## Cadences, deliberately separate

Every source changes at a different rate, so each runs on its own clock. Coupling
them was a real bug: with a single 60 s loop, the overlay stayed on screen for up
to a minute after RetroArch closed, and an unlock could take a full minute to
appear.

One loop drives all of it, ticking fast and cheap; each job decides for itself
whether it is due. A tick that has nothing to do costs a handful of `Date.now()`
comparisons and, when the log tap is on, one `stat`.

| Job | Period | What it does |
|---|---|---|
| Loop | 500 ms | dispatch only; this is the resolution of "instant" |
| Log tap | 500 ms | reads whatever RetroArch appended to its log (see *Instant unlocks*) |
| Presence | 2 s | port check, then `GET_STATUS` over UDP; publishes immediately on any change |
| Sentinel | 15 s | `API_GetUserProgress` — counters for the current game only, and only while actually playing |
| Summary | 60 s | `API_GetUserSummary` — rich presence, rank, points |
| Game set | on demand | `API_GetGameInfoAndUserProgress` — the expensive one, spent only when something moved |
| Library | 5 min | `API_GetUserCompletionProgress`, for the per-console breakdown |
| Console icons | 24 h | effectively static |

The split between *sentinel* and *game set* is the point. The sentinel asks "did
anything move?" in a few hundred bytes; only a "yes" pays for the full
achievement set. Polling the cheap question four times a minute while spending
the expensive one on demand makes the panel react in seconds **and** issues fewer
large requests than the old flat 60 s cadence did.

```mermaid
sequenceDiagram
    participant M as main.ts (500 ms tick)
    participant L as retroarch-log.ts
    participant P as retroarch.ts
    participant A as ra-api.ts
    participant S as state.ts
    participant Q as Quickshell

    opt every 2 s
        M->>P: getStatus()  [port check → UDP → /proc]
    end

    alt absent or menu
        P-->>M: {kind: absent | menu}
        M->>S: publish(hidden)
        S-->>Q: panel hides within 2 s
    else game loaded
        M->>L: poll(logPath)
        L-->>M: unlock ids appended since last tick
        opt unlock detected
            M->>M: pendingUnlocks += entry, request game set, start burst
        end

        opt sentinel due (playing, not paused)
            M->>A: fetchUserGameProgress(gameId)
            A-->>M: counters
            opt counters moved
                M->>M: request game set, start burst
            end
        end

        opt summary interval elapsed
            M->>A: fetchUserSummary()
        end

        opt game set requested or backstop elapsed
            M->>A: fetchGameProgress(gameId)
            M->>M: reconcile pendingUnlocks against the payload
        end

        alt any failure
            A-->>M: RaApiError
            M->>M: exponential backoff on all three, cap 10 min, mark stale
        end

        M->>S: publish(buildState() + pending overlay)
        Note over S: fingerprint dedupes; unchanged state costs nothing
        S-->>Q: panel repaints only on real change
    end
```

## Detecting "in a game" vs "in the menus"

The RA web API cannot answer this: it only ever reports the *last* game, however
long ago that was. Two mechanisms, in order of preference:

1. **RetroArch's UDP command interface** (`network_cmd_enable = "true"`).
   `GET_STATUS` replies `PLAYING <system>,<game>,crc32=…`, `PAUSED …`, or
   `CONTENTLESS`. Exact, and instant. This is the supported path.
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
   RetroArch is there but busy or still starting: `unknown`, not `absent`.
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
replaced the moment RA agrees.

### Measured latency

From launching a ROM to correct data on screen: **~5.5 s**, of which ~0.7 s is
RetroArch starting and ~4.6 s is the RA server registering the session. Only the
last part dominates and it is not ours to optimise — hence showing RetroArch's
own ROM name immediately rather than waiting for RA to confirm it.

## Instant unlocks: reading RetroArch's log

### Why the server can never be first

The RA web API offers no SSE, no websocket and no webhook — every endpoint is a
plain `GET` returning JSON. So the only way to learn of an unlock from the server
is to ask for it. But the server is not where an unlock happens: **rcheevos
evaluates achievement conditions locally, inside RetroArch, against emulated
RAM**, and only then uploads the result. RetroArch knows first, by construction.
Any amount of polling is chasing a source that is already behind.

RetroArch says so in its own log:

```
[INFO] [RCHEEVOS] Awarding achievement 12345: Defeat the First Boss
[INFO] [RCHEEVOS] Achievement 12345 awarded, new score: 4200
```

Following that file is the only sub-second source available, and it costs no API
call at all.

### The trade-off, stated plainly

A log format is not an API contract. It can change on any RetroArch update
without notice or deprecation. Everything about this path is therefore
best-effort:

- the tap is **optional** (`RA_LOG_TAIL=false`, or simply RetroArch not logging
  to a file) and the daemon degrades to the sentinel cadence, ~15 s;
- the parser is a **pure function** over a string (`parseUnlockLines`), covered
  by tests that pin the shapes observed in RetroArch 1.22.2, so a format change
  surfaces as a failing test rather than a HUD that quietly stopped reacting;
- a failure line (`Error awarding achievement …`) is never mistaken for a
  success — the words differ only in case, so the parser also rejects any line
  containing `Error`.

It requires `log_to_file = "true"` and `log_verbosity = "true"` in RetroArch.
Verbose logging is chatty (cores log through it too); `libretro_log_level = "3"`
trims it to errors if the file grows too fast.

### Following a file that moves under you

`createLogTail` keeps `{ path, offset, inode }` and reads only the delta, capped
at 256 KB per poll so a backlog is caught up over several ticks instead of in one
allocation. Four cases have to be right:

| Situation | Signal | Response |
|---|---|---|
| First attach | no offset yet | seek to **end** — replaying a finished session would resurrect old unlocks as fresh ones |
| RetroArch relaunched | `size < offset` (the fixed-name log is truncated) | rewind to 0 and read the new session from the top |
| Timestamped log rotated | inode changed | same rewind; the path is re-resolved every 30 s, newest file wins |
| Read cut mid-line or mid-character | — | a carry string holds the partial line; a `StringDecoder` holds a partial UTF-8 sequence, so accented titles survive a split |

### Optimistic display, server reconciliation

A detected id is looked up in the achievement list already held, which supplies
title, points and badge — so painting the unlock needs no API round trip on the
path the player is actually watching.

The entry becomes a **pending unlock**, overlaid on top of the last server
payload at publish time rather than written into it (`applyPendingUnlocks`). The
server data stays pristine, which is what makes the merge safe:

- when the payload finally reports the unlock, the overlay is simply redundant
  and drops out — no flicker back to "locked", no double-counted points;
- an unlock the server never confirms is discarded after 10 minutes, so a single
  mis-parsed line cannot leave a phantom achievement on screen;
- the server's own timestamp always wins over the locally invented one.

The server remains the source of truth throughout. The overlay only buys a few
seconds of phase advance.

```mermaid
sequenceDiagram
    participant R as RetroArch (rcheevos)
    participant F as retroarch.log
    participant D as ra-hud daemon
    participant Q as panel
    participant RA as RetroAchievements

    R->>R: conditions met on emulated RAM
    R-->>Q: on-screen toast (RetroArch's own)
    par local path
        R->>F: "Awarding achievement 12345: …"
        F->>D: tail reads the delta (≤500 ms)
        D->>Q: pending unlock overlaid, panel repaints
    and server path
        R->>RA: upload unlock
        D->>RA: sentinel: counters moved
        RA-->>D: full achievement set
        D->>D: pending confirmed → overlay drops out
    end
```

### What this still cannot do

**Measured progress ("37/100") is out of reach**, and no amount of polling or log
reading changes that:

- no RA endpoint exposes a user's partial progress on an achievement — the API
  reports unlocked-or-not and a date, nothing in between;
- RetroArch never logs it either. It is an `rc_client` event consumed solely to
  draw the on-screen "Progress Indicator" widget.

The only theoretical route would be to re-evaluate the achievement conditions
ourselves: read the `MemAddr` definitions from the API and poll emulated RAM
through the `READ_CORE_MEMORY` command. That means reimplementing the rcheevos
condition VM, and it is rejected as wildly out of proportion for a HUD. Enable
RetroArch's own progress tracker instead — see the note on
`cheevos_appearance_anchor` under *Known limits*.

## Single instance

Two daemons writing the same state file interleave their writes; the panel then
flickers between two views or reads a half-updated shape. `src/lock.ts` binds an
abstract-namespace UNIX socket: no filesystem presence, so it cannot be left
stale by `kill -9`, and the kernel releases it the instant the process dies. A
second instance exits immediately with a clear message.

## Components

| File | Responsibility |
|---|---|
| `src/config.ts` | Parses the environment with Zod; exits non-zero on invalid config |
| `src/ra-api.ts` | RA HTTP client, response schema, URL redaction, media URL helper |
| `src/retroarch.ts` | Process detection by scanning `/proc`, no forks |
| `src/state.ts` | `HudState` contract, mapping from the API shape, atomic write, fingerprint |
| `src/lock.ts` | Single-instance guard (abstract UNIX socket) |
| `src/titles.ts` | Fuzzy match between an RA catalogue title and a ROM filename |
| `src/titles.test.ts` | Its test cases, including the sequel-number trap |
| `src/main.ts` | The loop: presence gating, backoff, publishing, signal handling |
| `src/probe.ts` | One-shot raw payload dump, for confirming field shapes |
| `shell/HudState.qml` | Singleton: watches `state.json`, exposes parsed fields |
| `shell/SideBar.qml` | One pillarbox bar; computes its own width from screen geometry |
| `shell/GamePanel.qml` | Left bar content |
| `shell/AchievementPanel.qml` | Right bar: progress, filters, sort, list |
| `shell/AchievementRow.qml` | One achievement row; opens its RA page on click |
| `shell/Chip.qml` | Filter/sort toggle |
| `shell/ConsoleProgress.qml` | One console row of the progression breakdown |
| `shell/Prefs.qml` | Filter/sort choices persisted across restarts |
| `shell/Fmt.qml` | Presentation helpers (thousands separators) |
| `shell/Links.qml` | Singleton: `xdg-open` wrapper |
| `shell/Theme.qml` | Colours and metrics |
| `shell/shell.qml` | Entry point; instantiates two bars per selected screen |

## The `state.json` contract

`schemaVersion` is checked by the panel, which ignores a payload it does not
understand rather than rendering garbage. Bump it on any breaking change.

```jsonc
{
  "schemaVersion": 4,
  "updatedAt": "2026-08-18T15:29:05.190Z",
  "retroarchRunning": true,
  "contentLoaded": true,      // drives panel visibility -- NOT retroarchRunning
  "detection": "command-interface",   // | "rich-presence-freshness" | "none"
  "session": { "system": "super_nes", "game": "Congo's Caper (USA)",
               "startedAt": "2026-08-18T15:25:50.089Z" },
  "syncing": false,           // true = RA still describes the previous game
  "stale": false,             // true = API unreachable, values are the last good ones
  "hardcore": true,           // mode of the *session*, per retroarch.cfg
  "hardcoreSource": "retroarch-config",   // | "unlock-heuristic"
  "profile": { "user": "…", "totalPoints": 270,
               "rank": 153974, "rankTotal": 159036, "topPct": 96.82,
               "avatarUrl": "…", "url": "https://retroachievements.org/user/…" },
  "game":    { "id": 11278, "title": "…", "console": "…",
               "boxArtUrl": "…", "iconUrl": "…",
               "richPresence": "…", "richPresenceAt": "2026-08-18 15:26:02",
               "url": "https://retroachievements.org/game/11278" },
  "progress":{ "earned": 0, "total": 14, "points": 0, "possiblePoints": 108,
               "earnedHardcore": 0, "pointsHardcore": 0 },
  "recent":  [ { "id": 10035, "title": "…", "points": 3, "badgeUrl": "…",
                 "unlockedAt": "…", "hardcore": true } ],
  "achievements": [            // full set for the current game, locked included
    { "id": 10035, "title": "Cong-Napped", "description": "…",
      "points": 3, "trueRatio": 3, "type": "progression",
      "badgeUrl": "…", "url": "https://retroachievements.org/achievement/10035",
      "unlocked": false, "unlockedAt": null, "hardcore": false,
      "rarityPct": 87.3, "rarityHardcorePct": 44.2, "displayOrder": 0 }
  ],
  "consoles": [                // RA's per-console "Progression Status"
    { "id": 3, "name": "SNES", "fullName": "SNES/Super Famicom",
      "iconUrl": "https://static.retroachievements.org/assets/images/system/snes.png",
      "unfinished": 3, "beaten": 0, "mastered": 0, "total": 3 }
  ]
}
```

All values are pre-computed — including both unlock rates and the RA page URLs.
The panel renders fields and sorts them; it does not derive them.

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
counts of past unlocks. `cheevos_hardcore_mode_enable` in `retroarch.cfg` does,
so the daemon reads it, probing the native, Flatpak and portable-AppImage layouts
in that order (`RA_RETROARCH_CONFIG` overrides the probe). The read is cached on
the file's mtime: the presence loop runs every two seconds forever, so the
steady-state cost has to be a single `stat`, not a read and a regex.

When no config file is found, the state falls back to the old heuristic
(`NumAchievedHardcore > 0`) and says so in `hardcoreSource`, so a wrong-looking
panel can be diagnosed from the state file alone.

Two caveats, both inherent to the source:

- RetroArch keeps the toggle in memory and writes the file on exit (subject to
  `config_save_on_exit`). Flipping the mode mid-session is picked up at the next
  launch, not immediately.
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
*beaten*. Short console labels ("SNES", "GBA") are taken from RA's own icon
filenames rather than a hand-written mapping that would drift from the site, and
the icons themselves come from `API_GetConsoleIDs.php` so they match exactly.

`achievements` comes from a second endpoint,
`API_GetGameInfoAndUserProgress.php?g=<id>`, because the summary endpoint only
carries counts and a handful of recent unlocks. It is fetched only while a game
is loaded, and attached to the state only when its game id matches the game on
screen — otherwise a game change would briefly list the previous game's set.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `RA_USERNAME` | — | required |
| `RA_API_KEY` | — | required; secret, see below |
| `RA_POLL_INTERVAL_MS` | `60000` | summary cadence and game-set backstop; minimum 30000 |
| `RA_SENTINEL_INTERVAL_MS` | `15000` | cheap counter poll while playing; minimum 5000 |
| `RA_LOG_TAIL` | `true` | follow RetroArch's log for instant unlocks |
| `RA_RETROARCH_LOG` | unset | explicit log file; otherwise derived from `retroarch.cfg` |
| `RA_RECENT_COUNT` | `5` | unlocks shown in the right bar |
| `RA_STATE_PATH` | `$XDG_STATE_HOME/ra-hud/state.json` | |
| `RA_COMMAND_PORT` | `55355` | RetroArch's `network_cmd_port` |
| `RA_RP_FRESHNESS_MS` | `300000` | fallback detection window |
| `RA_HUD_SCREEN` | unset | panel-side; e.g. `DP-2`. Unset = every screen |
| `RA_HUD_ASPECT` | `1.3333` | panel-side; content aspect ratio |

The panel also persists its own filter/sort choices to
`~/.local/state/ra-hud/panel-prefs.json`; delete the file to reset them.

Daemon variables live in `~/.config/ra-hud/env` (mode 600, holds the key).
Panel variables live in `~/.config/ra-hud/panel.env` — a separate file on
purpose: the Quickshell process must never receive the API key.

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
  pure noise.
- **On-demand escalation.** The expensive call fires on a real signal (local
  unlock, counters moved, game changed), with a 60 s backstop.
- **Bursting.** Unlocks arrive in clusters, so any unlock tightens the sentinel
  to 5 s for one minute, then it relaxes on its own.
- **Fingerprinting.** `state.json` is rewritten only when a field the panel
  actually shows has changed, so an unchanged tick costs zero disk writes and
  zero QML repaints.
- **Backoff.** Failures double the delay on *all three* API schedules together —
  a failure means RA is unreachable, not that one endpoint is unhappy, and
  letting each retry independently would multiply traffic against a server that
  is already struggling. Capped at 10 minutes; the panel keeps showing the last
  good values flagged `stale` rather than blanking.

The floor on `RA_SENTINEL_INTERVAL_MS` (5 s, enforced by the schema) exists so
that no configuration can turn this into something aggressive by accident.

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

## Security

The RA web API key travels as a **query parameter** (`y=…`). That makes any log
line containing a request URL a credential leak into `journalctl`.

- `redactUrl()` in `src/ra-api.ts` is mandatory on every URL that reaches a log.
- Config errors print failing key *names*, never values.
- The key lives in `~/.config/ra-hud/env`, mode 600, injected by systemd's
  `EnvironmentFile`. It is never in the repo; `.env.example` carries fake values
  and `.gitignore` covers `.env` and `env`.
- The unit runs with `ProtectSystem=strict`, `ProtectHome=read-only` and a single
  `ReadWritePaths` entry: the daemon can write its state file and nothing else.

Verify with:

```bash
journalctl --user -u ra-hud.service | grep -c "$RA_API_KEY"   # must print 0
```

### RetroArch's command interface is unauthenticated and world-reachable

`network_cmd_enable = "true"` is required for exact menu/game detection, but
RetroArch binds it to **all interfaces**, not loopback:

```
$ ss -lunp | grep 55355
UNCONN 0 0 0.0.0.0:55355 0.0.0.0:*   users:(("AppRun",pid=…))
```

There is no authentication. Anyone who can reach the machine on UDP 55355 can
send `QUIT`, `LOAD_STATE`, `RESET` and the rest. On a trusted home LAN the
practical risk is low; it is still an open remote-control surface that did not
exist before, and it should be firewalled to loopback:

```bash
sudo firewall-cmd --permanent --add-rich-rule=\
  'rule family=ipv4 source address=127.0.0.1 port port=55355 protocol=udp accept'
sudo firewall-cmd --permanent --add-rich-rule=\
  'rule family=ipv4 port port=55355 protocol=udp drop'
sudo firewall-cmd --reload
```

If you would rather not open the port at all, leave `network_cmd_enable` off and
accept the slower rich-presence fallback: menu/game detection then reacts in
minutes instead of two seconds. `RA_RP_FRESHNESS_MS` tunes that trade-off.

## Rendering: why the overlay layer

The requirement was a **centred** game with **both** black bars used. That rules
out the naive approach of running RetroArch in a borderless window offset to one
side with a normal window in the gap.

`wlr-layer-shell` defines stacking layers independent of the normal window
stack. A surface on the `overlay` layer draws above everything, including a
fullscreen window, so RetroArch keeps exclusive fullscreen — no compromise on
VRR or latency — and the panel paints on top of the bars.

**This was verified, not assumed.** On KWin 6.7.4 (Plasma 6.7.4, Wayland), a
probe panel on the `overlay` layer stayed visible above RetroArch in both
`video_windowed_fullscreen = true` and `false`.

Two properties matter as much as the layer:

- `exclusionMode: ExclusionMode.Ignore` — without it the panel reserves screen
  space, which shrinks the usable area and can push RetroArch's surface
  off-centre, moving the very bars we are drawing into.
- `WlrKeyboardFocus.None` — the panel must never take keyboard or controller
  input away from the game.

### Fallback, if a future KWin stops honouring this

Set `video_windowed_fullscreen = "true"` and run RetroArch as a centred
borderless window, then replace `PanelWindow` with plain windows pinned by KWin
window rules (position + keep-above + no focus). The QML content components are
unchanged; only the window type differs.

## Interaction

The panel is clickable, and deliberately **pointer-only**:
`WlrKeyboardFocus.None` means keyboard and controller input always reach the
game, never the HUD. Layer-shell keyboard interactivity is independent of
pointer input, so clicks and wheel scrolling still work.

- each row is badged with its RA type — *Progression*, *Manquable*, *Victoire*
  (RA's `win_condition`, shortened to fit the bar). RA renders these markers
  monochrome and leans on icon shapes; at 10 px in peripheral vision only colour
  survives, so each type carries a hue instead: blue for the critical path, red
  for losable, green for the win condition;
- clicking the box art or the game title opens the game's RA page;
- clicking any achievement row opens that achievement's RA page;
- hovering a row reveals its description;
- filter chips: missing / unlocked / all — missing is the default, since that is
  the list you actually act on while playing;
- type chips: progression / missable / win condition, wearing the same colours as
  the row badges so they double as the list's legend. Clicking the active one
  clears the filter, which is why there is no *all* chip;
- sort chips: RA display order, points, rarity, unlock date. The rarity sort
  reads the same per-mode figure the row prints, so switching modes reorders the
  list consistently with its labels.

The direction toggle used to be a control of its own on a fourth row. Clicking
the already selected sort key to flip it is the same two states in one control,
and the row it frees pays for the type filter: the block is three rows now, as it
was before the filter existed.

Links open through `xdg-open`, launched with `Quickshell.execDetached`.

Filter and sort choices persist across restarts via `shell/Prefs.qml`, a
`FileView` + `JsonAdapter` bound to `~/.local/state/ra-hud/panel-prefs.json`.
They live in the state directory rather than the config directory on purpose:
they are clicked, not hand-edited, and losing the file must be harmless — it is
recreated with defaults on first run.

Filtering and sorting are chip-driven rather than typed, on purpose: a text
field would require taking keyboard focus, which is exactly what the panel must
never do mid-game.

The achievement list is a `ListView`, so delegates are recycled and only the
badges of visible rows are ever downloaded — the list is routinely 100+ entries.

## Bar geometry

The bar width is derived, never hardcoded:

```
barWidth = (screen.width - screen.height * contentAspect) / 2
```

This matters more than it looks on a scaled display. The target monitors are
3840×2160 physical but **2328×1310 logical** at ~165 % scale, and Quickshell
works in logical pixels. The formula yields 291 logical px — exactly the 480
physical px of the pillarbox — and keeps working if the scale, the resolution or
the core's aspect ratio changes.

## Known limits

- **Freshness is capped at ~2 minutes** for rich presence, by RetroArch's own
  upload cadence. Nothing on our side can improve it: the string is computed by
  RetroArch and only ever uploaded, never exposed locally. Unlocks are *not*
  bound by this — they have a local source, see *Instant unlocks*.
- **The panel needs network.** Offline, it shows the last known state marked
  `stale`.
- **Hardcore lags a mid-session toggle.** The mode comes from `retroarch.cfg`,
  which RetroArch only rewrites on exit; see *Hardcore vs softcore*. Without a
  readable config the daemon falls back to inferring it from unlock counts, which
  calls a freshly started hardcore run softcore until its first unlock.
- **Library breakdown is capped at 500 games.** `API_GetUserCompletionProgress`
  is paginated and only the first page is fetched; beyond that the per-console
  counts would under-report. Deliberate: this is a HUD, not a library browser.
- **Roman numerals defeat the sequel guard.** Title matching compares digits, so
  "Final Fantasy IV" and "Final Fantasy II" are not told apart. Harmless in
  practice — the mismatch only delays clearing the `syncing` placeholder until
  RA's own data catches up.
- **No per-achievement "primed" or measured state.** RetroArch's challenge
  indicators know which achievement is about to trigger, and its progress tracker
  knows you are at 37/100 — neither is exposed by the web API, and neither is
  written to the log. Both remain worth enabling in RetroArch itself. Their
  position is set by `cheevos_appearance_anchor` (`0`–`5`, in the order top-left,
  top-centre, top-right, bottom-left, bottom-centre, bottom-right) plus
  `cheevos_appearance_padding_*` once `cheevos_appearance_padding_auto` is off.
  Note that a single anchor drives both the notifications and the leaderboard
  trackers, which RetroArch places mirrored from it — so moving one moves the
  other. See *Instant unlocks → What this still cannot do*.
- **Multi-monitor**: with `RA_HUD_SCREEN` unset the bars are drawn on every
  screen. Set it to the output RetroArch uses — `video_monitor_index = "2"` in
  retroarch.cfg corresponds to `DP-2` on this setup; confirm with
  `kscreen-doctor -o` and a screenshot rather than assuming the indices line up.
- **Locked badge art**: RA serves the unlocked badge through this endpoint, so
  locked achievements reuse it at reduced opacity rather than showing the true
  greyed-out artwork.
- **Memory**: measured, not estimated — the daemon sits at ~63 MB and the
  Quickshell panel at ~119-134 MB (Qt6 plus decoded badge images), so roughly
  200 MB together. That is fine on a desktop; it would not be on the 2 GB VPS
  envelope used elsewhere in these projects.
- **CPU**: ~0.21 % of one core idle with RetroArch closed, and **0.07 %
  measured over 40 s with a game loaded** on the 500 ms dispatch loop (30 ms of
  CPU for 40 s of wall clock). Counter-intuitively the idle case is the more
  expensive one: with RetroArch closed the presence check falls through to
  scanning `/proc` every 15 s, whereas a live session is answered by one UDP
  round trip. The 500 ms loop itself is a few `Date.now()` comparisons plus one
  `stat`; it does not register. See "The cost of asking, every two seconds".

## Operations

Both units start with the **graphical session**, not at machine boot: user units
need a login unless lingering is enabled, and a panel has nothing to draw on
before then. After logging in there is nothing to launch by hand — start a game
and the HUD appears.

```bash
# prerequisites
sudo pacman -S --needed quickshell
# RetroArch: set network_cmd_enable = "true" (see the security note above)

# install / re-install the systemd --user units (re-run after a Node upgrade:
# the node path comes from nvm and carries the version number)
./scripts/install-service.sh
systemctl --user enable --now ra-hud.service ra-hud-panel.service

# development, with hot reload on both halves
pnpm dev                      # tsx watch on the daemon
qs -p shell/shell.qml         # Quickshell reloads QML on save

# inspect
systemctl --user status ra-hud.service
journalctl --user -u ra-hud.service -f
cat ~/.local/state/ra-hud/state.json

# confirm the live payload shape after an RA API change
pnpm probe | less
```

Production runs the daemon on Node 24's native TypeScript stripping, so there is
no build step and no `tsx` at runtime; `tsx` is a dev dependency for watch mode
only.
