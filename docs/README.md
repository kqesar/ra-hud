# ra-hud — architecture

A persistent RetroAchievements panel drawn in the pillarbox bars beside a 4:3
game, on KDE Plasma / Wayland.

## Where to read next

One file per subject; this page is the overview.

| File | Covers |
|---|---|
| [`detection.md`](detection.md) | is a game loaded, which one, whether RA knows it, and the hardcore mode |
| [`log-tap.md`](log-tap.md) | RetroArch's log as the sub-second event source: unlocks, leaderboard brackets |
| [`live-memory.md`](live-memory.md) | the trigger engine, pointer chains, trackers, leaderboard timers, the server oracle |
| [`radars.md`](radars.md) | the missable radar, what is playable here, the proximity radar |
| [`subsets.md`](subsets.md) | bonus sets beside the core set: from the content's hash to a line on the panel |
| [`history.md`](history.md) | the SQLite session log |
| [`state-contract.md`](state-contract.md) | the two state files the panel reads, and the artwork cache |
| [`polling.md`](polling.md) | how the RA request budget is spent, and validation at the boundaries |
| [`panel.md`](panel.md) | rendering, interaction, bar geometry |
| [`deployment.md`](deployment.md) | how a commit becomes what the services run: releases, atomic switch, rollback, dev state |
| [`operations.md`](operations.md) | configuration, security, failure handling, known limits, day-to-day commands |
| [`media/`](media/README.md) | the screenshots and GIFs, and how they are made |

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

Worse, this HUD makes the situation actively harder: the right bar covers the
screen corner RetroArch draws its progress tracker and leaderboard trackers in.
Whatever it hides, it has to give back — see *Reading emulated RAM*.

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
    RA -->|"UDP READ_CORE_RAM, 250 ms"| D
    RA -->|"log: unlocks + leaderboard events"| D
    SRV -->|"dorequest.php?r=patch<br/>once per game"| D
    SRV -->|"HTTPS poll, 60 s<br/>API_GetUserSummary<br/>API_GetGameInfoAndUserProgress"| D["ra-hud daemon<br/>Node 26 · TypeScript"]
    PROC["/proc scan"] -.->|"fallback: alive?"| D
    D -->|"Zod validation"| D
    D -->|"atomic write, on transition<br/>~58 KB"| J[("~/.local/state/<br/>ra-hud/state.json")]
    D -->|"atomic write, at RAM cadence<br/>~1.5 KB"| LV[("~/.local/state/<br/>ra-hud/live.json")]
    D -->|"sessions · unlocks · attempts<br/>on transitions only"| H[("~/.local/state/<br/>ra-hud/history.db")]
    H -->|"aggregates, memoised"| D
    J -->|"FileView watchChanges"| Q["Quickshell<br/>wlr-layer-shell, overlay layer"]
    LV -->|"FileView watchChanges"| Q
    Q --> L["left bar<br/>game · rich presence · profile"]
    Q --> R["right bar<br/>progress · latest unlock<br/>filterable achievement list"]
    Q -->|"click → xdg-open"| WEB["retroachievements.org"]
```

Two processes, one file between them. The split exists so that:

- the API key never enters the QML process;
- the panel can be developed and tested against hand-written state files,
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
| Loop | 250 ms | dispatch only; this is the resolution of "instant" |
| Log tap | 250 ms | reads whatever RetroArch appended to its log (see *Instant unlocks*) |
| Memory | 250 ms | reads emulated RAM for rich presence, trackers and leaderboard values (see *Reading emulated RAM*) |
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
    participant M as main.ts (250 ms tick)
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
            M->>M: GameData.pending += entry, request game set, start burst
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
            M->>M: reconcile GameData.pending against the payload
        end

        alt any failure
            A-->>M: RaApiError
            M->>M: exponential backoff on all three, cap 10 min, mark stale
        end

        M->>S: publish(buildState(inputs) + pending overlay)
        Note over S: fingerprint dedupes; unchanged state costs nothing
        S-->>Q: panel repaints only on real change
    end
```

## Components

| File | Responsibility |
|---|---|
| `src/config.ts` | Parses the environment with Zod; exits non-zero on invalid config |
| `src/ra-api.ts` | RA HTTP client, response schema, URL redaction, media URL helper |
| `src/retroarch.ts` | Process detection by scanning `/proc`, no forks |
| `src/retroarch-log.ts` | Follows RetroArch's log: unlocks, leaderboard brackets, rcheevos' verdict on the ROM |
| `src/suppression.ts` | Whether RA has anything for the loaded game, and why not |
| `src/state.ts` | `HudState` contract, its projection onto the two files, atomic writes, fingerprints |
| `src/contract.test.ts` | Holds the panel's field reads, singleton members and module calls to what the daemon and the modules define |
| `src/media-cache.ts` | Disk cache for RA artwork; publishes `file://` URLs |
| `src/here.ts` | Which achievements the set ties to the place you are standing in |
| `scripts/coverage.ts` | Diagnostic: how much of a set compiles, and why the rest does not |
| `src/lock.ts` | Single-instance guard (abstract UNIX socket) |
| `src/titles.ts` | Fuzzy match between an RA catalogue title and a ROM filename |
| `src/rcheevos.ts` | Parser + evaluator for RA's condition/value language; refuses anything it cannot model exactly |
| `src/richpresence.ts` | Rich-presence script: `Format`/`Lookup`/`Display` blocks and `@Macro` rendering |
| `src/trackers.ts` | Measured achievements: the gate, the value, the target |
| `src/trigger.ts` | The rcheevos trigger state machine: alt groups, hit counters, reset/pause, primed |
| `src/challenges.ts` | Which achievements get a challenge indicator, and which are primed now |
| `src/leaderboards.ts` | Leaderboard `VAL:` compilation, RA value formats, attempt clocks |
| `src/core-memory.ts` | `READ_CORE_RAM` client, address-span planner, snapshot + previous snapshot |
| `src/ra-connect.ts` | Connect API `r=patch` client, schema, on-disk cache |
| `src/missables.ts` | Missable radar: position on RA's median clock, and its on-disk cache |
| `src/proximity.ts` | Proximity radar: every trigger compiled, ranked by unmet conditions |
| `src/code-notes.ts` | RA code notes: per-address names, and rendering a condition with them |
| `src/history.ts` | Local session log: sessions, unlocks, leaderboard attempts, and their aggregates |
| `src/live.ts` | Assembles the four above into the panel-facing view |
| `src/titles.test.ts` | Its test cases, including the sequel-number trap |
| `src/session.ts` | One loaded game's lifetime, and whether RA has caught up with it |
| `src/set-revision.ts` | Whether the set was revised since its logic was cached: the web set's ids against the patch's |
| `src/subsets.ts` | The loaded content's subsets on the web side: their lists and when each is fetched |
| `src/weekly.ts` | The achievement of the week: its projection, its daily schedule, its disk cache |
| `src/scenario.ts` | The made-up game `pnpm scenario` lays situations over (`scripts/scenario.ts`, `src/fixtures/scenarios/`) |
| `src/e2e/` | Integration tests: the real daemon against a fake RetroAchievements and a fake RetroArch |
| `src/ra-server.ts` | Where RetroAchievements is: the real site, or the tests' stand-in on loopback |
| `src/request-budget.ts` | Requests to RA in the last hour, by endpoint, and the 429s: the journal line, the dashboard, `checkup` |
| `src/owed.ts` | Per-game fetches deferred off the game-load burst, and their shared retry policy |
| `src/api-schedule.ts` | When each RA call may next go out: due times, the shared backoff, the 429 floor, the post-unlock burst |
| `src/session-report.ts` | The verdicts behind `pnpm session-report` (`scripts/session-report.ts`): one sitting in a few lines |
| `src/checkup.ts` | The verdicts behind `pnpm checkup` (`scripts/checkup.ts`) |
| `src/main.ts` | The loop: presence gating, session lifecycle, the log tap, publishing, signal handling |
| `src/game-data.ts` | What the daemon holds about the game being played, with one method per reset |
| `src/build-state.ts` | Assembles the published `HudState` from explicit inputs; unit-tested on its own |
| `src/api-tasks.ts` | Every RetroAchievements call on its own schedule: the polls, their shared backoff, the decorations |
| `src/probe.ts` | One-shot raw payload dump, for confirming field shapes |
| `src/next-step.ts` | "À faire maintenant": the choice, and the three-second gate before it shows ([panel](panel.md#what-to-do-now)) |
| `src/panel-prefs.ts` | The panel's pins, read and validated for the step |
| `src/notify.ts` | Readiness and watchdog messages to systemd ([operations](operations.md#readiness-and-the-watchdog)) |
| `src/retroarch-process.ts` | Tells a tool's test launch of RetroArch (`--appendconfig`) from the player's ([history](history.md#test-launches)) |
| `shell/HudState.qml` | Singleton: watches both state files, exposes parsed fields |
| `shell/SideBar.qml` | One pillarbox bar; computes its own width from screen geometry |
| `shell/BarContent.qml` | What a bar draws, without its window: shared by `SideBar.qml` and the capture mode |
| `shell/DashboardContent.qml` | The dashboard's three tabs, without the window: shared by `Dashboard.qml` and the capture mode |
| `shell/Capture.qml` | Capture mode for `pnpm visual`: both bars at three band sizes, written to PNG ([operations](operations.md#visual-tests)) |
| `shell/Clock.qml` | Singleton: the panel's "now", frozen under `RA_HUD_NOW` for the visual tests |
| `shell/GamePanel.qml` | Left bar content |
| `shell/AchievementPanel.qml` | Right bar: progress, filters, sort, list |
| `shell/AchievementRow.qml` | One achievement row; opens its RA page on click |
| `shell/TrackerRow.qml` | One item in progress: a measured counter, a running timer, a radar row; draws the attempt sparkline |
| `shell/Chip.qml` | Filter/sort toggle |
| `shell/ConsoleProgress.qml` | One console row of the progression breakdown |
| `shell/Prefs.qml` | Filter/sort choices persisted across restarts |
| `shell/Fmt.qml` | Facade over `shell/logic/format.mjs` for the components |
| `shell/logic/*.mjs` | The panel's own decisions as plain ES modules, tested by Node: typography, sorts and grouping, degradations ([panel](panel.md#logic-outside-qml)) |
| `shell/Links.qml` | Singleton: `xdg-open` wrapper |
| `shell/Theme.qml` | Colours and metrics |
| `shell/shell.qml` | Entry point; instantiates two bars per selected screen, or the capture mode |
