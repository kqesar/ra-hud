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

### What the log does and does not carry

The log carries unlocks, **leaderboard transitions** and **whether RA knows the
loaded ROM**, and nothing else useful:

```
[RCHEEVOS] Awarding achievement 12345: Defeat the First Boss
[RCHEEVOS] Leaderboard 65174 started: Moldorm Speedrun
[RCHEEVOS] Leaderboard 65174 canceled: Moldorm Speedrun
[RCHEEVOS] Submitting 0:16.10 (966) for leaderboard 65174: Moldorm Speedrun
[RCHEEVOS] Identifying game: 2097152 bytes at 0x12008680 (/roms/alttpr/seed.sfc)
[RCHEEVOS] Identified game: 355 "The Legend of Zelda: A Link to the Past" (<md5>)
[RCHEEVOS] Load failed (-29): Unknown game
[RCHEEVOS] Game not recognized, pausing hardcore
[RCHEEVOS] Unloading game 0
```

The last five are what *Content RetroAchievements has nothing for* reads.

It carries neither rich presence nor measured progress. That was checked twice —
by grepping real logs, and by pulling the format strings out of the RetroArch
1.22.2 binary — because it is the kind of claim that is easy to assert and
expensive to be wrong about. Both are recomputed instead; see the next section.

The leaderboard lines are worth their weight: a leaderboard's value is normally a
counter rcheevos increments **once per emulated frame**, which sampling can never
reproduce. The log brackets the attempt exactly and states the value RetroArch
actually submitted, which is the difference between a timer that is anchored and
one that is guessed.

## Reading emulated RAM

Three things RetroArch computes and never shares: the rich presence string,
measured achievement progress, and leaderboard tracker values. The first is
merely stale through the API; the other two are absent entirely. All three are
recomputed here, from emulated RAM.

An earlier revision of this document declared that impossible. Two of its three
premises were wrong, and the corrections are worth stating because each was
verified against a live snes9x session rather than reasoned about:

| Claim | Reality |
|---|---|
| The log carries neither rich presence nor measured progress | **True.** Confirmed in real logs and in the binary's format strings. |
| Emulated RAM cannot be read | **False.** `READ_CORE_MEMORY` fails on snes9x ("no memory map defined"), but the legacy `READ_CORE_RAM` works — and routes through rcheevos' own address translation, so its addresses *are* RA addresses. |
| The achievement logic cannot be obtained | **False via the web API**, which returns an MD5 of `MemAddr` and `RichPresencePatch`. **True of the Connect API**: `dorequest.php?r=patch` returns the real thing. |

The remaining premise — that this means reimplementing the rcheevos condition VM
— is also wrong, provided the scope is chosen honestly.

### The subset, and why refusing is the whole design

rcheevos evaluates conditions once per emulated frame. We sample RAM four times a
second. Anything that depends on frame-by-frame state is therefore unreachable,
permanently, no matter how fast we poll.

The response is not to approximate it. `src/rcheevos.ts` **refuses** anything it
does not model exactly, and the caller drops that achievement. Stateful
constructs are parsed — the trigger machine needs them, see *Challenge
indicators* — but `isStateless()` keeps them out of anything that publishes a
number or a string:

| Supported | Stateful: trigger machine only | Refused outright |
|---|---|---|
| sizes `0xH` `0x` `0xW` `0xX` `0xI` `0xJ` `0xG`, bits `0xM`–`0xT`, bitcount `0xK`, nibbles `0xL`/`0xU` | hit targets (`.20.`) | `K:` Remember/Recall |
| `d`/`p` delta and prior | `P:` PauseIf, `R:`/`Z:` ResetIf, `T:` Trigger | float operands |
| `A:` AddSource, `B:` SubSource | `C:`/`D:` AddHits/SubHits | |
| `N:` AndNext, `O:` OrNext, `I:` AddAddress (pointer chains) | | |
| `Q:` MeasuredIf, `M:`/`G:` Measured | | |
| `*` and `/`, with division by zero yielding 0 as rcheevos defines it | | |

On A Link to the Past this compiles 15 of 16 measured achievements and all 23
rich-presence display lines. The one refusal counts rupee pickups frame by frame.

A HUD showing no number is fine. A HUD showing `3/20` frozen forever because 17
frame-ticks were never sampled is worse than no HUD, because it is believed.

### Getting the logic: the Connect API

The public web API hashes exactly the field we need:

```json
"MemAddr": "84899845eff12e3cab0d9ba51a905ffc",
"RichPresencePatch": "aeac4200f817f2ebc381675087f10aa4"
```

That is a deliberate anti-cheat measure with no web-API workaround.
`dorequest.php?r=patch` — the call rcheevos itself makes at game load — returns
the real logic, authenticated with the `cheevos_token` RetroArch already stores
in `retroarch.cfg`.

Three properties are non-negotiable, and `src/ra-connect.ts` enforces them:

- **It is not a public contract.** This is the emulator-integration API. It can
  change without notice; every failure path leaves the feature off rather than
  retrying hard. Same posture as the log tap.
- **One request per game**, then an on-disk cache under `$XDG_CACHE_HOME/ra-hud/patch`.
  RetroArch makes the identical request at the same moment; we must not be
  heavier than that.
- **The token travels in the POST body**, never the query string, so no URL
  carrying it can reach `journalctl`. It is never written to a state file or to
  the cache.

RA answers a request with no `User-Agent` with a bare `403`. The daemon sends
`ra-hud/0.1.0`, so the traffic is attributable rather than anonymous.

### Planning the reads

Addresses are planned, never guessed. The compiled rich-presence script, the
trackable achievements and the RAM-backed leaderboards each declare the addresses
they touch; `planSpans` coalesces them into contiguous requests with a 64-byte
gap tolerance, capped at 4 KB per span and 16 KB per poll.

On ALttP that turns ~40 addresses into 9 requests. A span RetroArch will not
answer is **left out of the snapshot** rather than filled with stale bytes, so
`peek` throws for it and only the items that needed it disappear — one unmapped
address must not blank the panel.

The 16 KB per-poll ceiling is a safety valve rather than a target, and
`RA_MEMORY_BUDGET_BYTES` moves it. It matters mainly to the proximity radar,
which compiles every trigger in a set instead of the handful carrying a `Trigger`
condition; the daemon logs the address count, span count and bytes per poll for
the set you are actually playing so the decision rests on your numbers rather
than on the ones measured here.

### Reading spans concurrently

Reads used to be strictly sequential — `await request(...)` in a `for` loop — so a
plan of nine spans cost nine round trips end to end and the poll was bounded by
their sum. Nothing required that: the reply matcher already discriminates on the
address RetroArch echoes back, so interleaved answers were never ambiguous.

Up to `RA_MEMORY_CONCURRENCY` requests (default 8) are now in flight at once. It
is *bounded* rather than unbounded for two reasons that both point the same way:
the transport is UDP with no flow control, so a burst can overrun a receive
buffer on either side; and RetroArch services every request on its main loop, so
a large burst competes with the frame the player is watching.

A span that does not answer in the burst is retried once, alone. That
distinguishes the two failure modes that used to look identical: a datagram lost
under load answers on the second try, whereas an address the core does not map
stays silent with the channel to itself and is correctly reported unreadable.

`delta` and `prior` resolve against the previous *poll*, 250 ms back, not the
previous frame. Edge-detecting conditions therefore rarely fire, which makes a
rich-presence line fail to match and fall through to a more general one. That is
the safe direction to be wrong in, and it is never used to invent a value.

### Test fixtures are synthetic, deliberately

The natural fixture here is a real set: real `MemAddr` logic, a real script, a
real RAM capture. It is also not ours to publish — RA hashes both fields in the
public API precisely so they are not redistributed, and the titles and
descriptions are community-authored.

So `src/fixtures/` describes an invented game whose logic uses every construct
real sets do. That proves the evaluator is self-consistent; it cannot prove it
agrees with rcheevos. `pnpm verify:live` closes that gap against **your own**
account and **your own** running game, and it is the check that matters:

```
compiled  : 23 display lines, 15/110 measurable achievements, 16 leaderboards
memory    : 121 addresses in 9 requests
  local  13:36:07  "Exploring the Light World • Master Sword & Book of Mudora • …"
  server 13:36:19  "Exploring the Light World • Master Sword & Book of Mudora • …"
  MATCH -- the address space, the parser and the evaluator agree with rcheevos.
```

It compares the way the daemon does, against a window of recent local strings
rather than the current one — see below.

### Challenge indicators: what is still winnable

RetroArch badges an achievement that is *primed* -- one you are in the middle of
and can still win. "Kill the boss without being hit" primes when the fight starts
and un-primes the moment you take damage. **The badge disappearing is the
information**: it says the attempt is dead and you can stop playing carefully.

That is a property of the trigger, not of a value, and it is the one part of this
system that cannot be read from a snapshot. rcheevos keeps per-condition hit
counters and reacts to `ResetIf` frame by frame, so `src/trigger.ts` keeps the
same state machine and drives it from our polls: alt groups, `Trigger`,
`ResetIf`, `ResetNextIf`, `PauseIf`, `AddHits`/`SubHits` and hit targets.

Two consequences, pulling in opposite directions:

- **Hit counts under-count.** One poll contributes at most one hit, so a target
  of 20 frames needs 20 polls. Targets of **1** -- a latch, "did this ever
  happen" -- are the common case and behave correctly: 25 of A Link to the Past's
  29 challenge achievements are built that way. Larger targets prime late or
  never, which only ever *delays* an indicator. Safe direction.
- **A `ResetIf` true for a single frame can be missed**, and that is the
  dangerous direction -- the badge lingering on a dead attempt. Two things make
  it rare: most resets are level conditions ("you left the room") that stay true
  as long as they matter, and our `delta` means the previous *poll*, so
  `health < d(health)` stays true for the whole window after a hit instead of one
  frame. That is exactly the case that matters most.

So challenge indicators are **best-effort and labelled as such**, while measured
progress stays exact. Keeping the two promises apart is what `isStateless()` in
`src/rcheevos.ts` is for: anything that publishes a number or picks a
rich-presence line refuses a stateful condition outright, and only the trigger
machine accepts one.

### `AddAddress`: reading through a pointer

The span planner decides an address list once per game and reuses it four times a
second. That works because a set's addresses are normally fixed. `AddAddress`
(`I:`) breaks the assumption on purpose: the condition reads a *pointer*, and
every following condition treats its own declared address as an offset from it.
It is how RA reaches an entity in a list, or a struct the game allocated.

On the SNES this is exotic. On consoles whose games allocate dynamically it is
ordinary, and the cost of refusing it was not a degraded set but an invisible
one — the achievement never compiled, so it contributed no tracker, no radar row
and no challenge indicator. Measured with `pnpm coverage`:

| Set | Before | After |
|---|---|---|
| Metal Gear Solid (PS1) | **0 / 112** | 112 / 112 |
| Super Mario 64 (N64) | 83 / 114 | 114 / 114 |
| GoldenEye 007 (N64) | 75 / 141 | 141 / 141 |
| eleven-set sample | 80.7 % | **99.9 %** |

The one remaining refusal across all eleven sets is a float operand, which is a
different gap entirely.

#### Two readings, both matching rcheevos

- The accumulator **replaces** rather than adds, which is what makes a chain a
  chain: `I:ptrA_I:ptrB_0xH10=5` reads the pointer at `ptrA`, then the pointer at
  `ptrB +` that, then the byte at `0x10 +` that. Adding instead would produce a
  plausible number from an unrelated address.
- It **resets after the first non-`I:` condition**, so a chain reaches exactly one
  condition unless it is repeated.

`indirectionOffsets` computes the offset in effect for every condition of a group
in one walk, and the four evaluation loops index into it. A set with no pointers
gets an array of zeros and behaves exactly as before.

#### Reading what you cannot plan

Addresses behind a pointer cannot go in the plan, and putting the *declared*
offset there would fetch an unrelated part of memory and look like it worked —
so `collectAddresses` skips them and collects only the chain's first link, which
is fixed and is what makes the rest resolvable.

`readIndirect` then reads in rounds: resolve what the current snapshot allows,
ask for exactly those addresses, repeat. Bounded at `MAX_INDIRECT_ROUNDS` (3), so
the deepest chain costs four round trips — about 20 ms against a 250 ms cadence,
and only for sets that use pointers. Rounds stop early, almost always after one,
because a pointer that has not moved resolves to spans the snapshot already
holds.

**Verified for zero cost on a direct set.** A Link to the Past before and after:
343 addresses, 4 spans, 3,635 bytes per poll, 233 polls a minute, 5.8 ms read and
0.53 ms evaluation. Identical figures — `readIndirect` returns after the first
read when the group list is empty.

#### `delta` behind a pointer needs no special case

It was going to be refused outright, and that would have been the wrong call. The
previous poll's snapshot either holds the same absolute address — the pointer did
not move, and the comparison is exactly right — or it does not, and `peek` throws,
dropping that item for that poll. Which is the honest answer: a delta across two
different addresses compares two different things.

### Empty alt groups, and why they were costing whole achievements

RA's editor serialises a trailing `S`, leaving an empty final alt group. It is
not rare — **59 of GoldenEye 007's 141 achievements end in one** — and the parser
refused it, which discarded each of those achievements whole. That is precisely
why it went unnoticed for so long: nothing rendered wrong, the triggers simply
never appeared, and an absent tracker is indistinguishable from a set that has
none.

An empty group is a group of zero conditions. A conjunction of nothing is true,
so a trigger carrying one fires on its core group alone — which is what rcheevos
does, and matching rcheevos is the only defensible reading of an editor artefact.

The feared consequence did not materialise. The worry was that the proximity
radar, which reports the *closest* alt group, would read an empty one as "zero
conditions missing" and announce every such achievement as about to fire. But
that reading is correct: an alternative that demands nothing further genuinely is
zero unmet out of zero, so what the radar reports is exactly the core group's own
remaining conditions — which is the honest answer.

Two things stay refused, because they are malformed rather than idiomatic:

- a trigger whose **every** group is empty — vacuously true everywhere, it would
  paint an achievement as permanently firing on the strength of having no
  conditions at all;
- an empty condition *inside* a real group (`0xH1=1__0xH2=2`) — inventing a
  meaning for that would be guessing.

Measured with `pnpm coverage` before and after: GoldenEye 007 went from 53 % to
**95 %** of its set compiling, and the eleven-set sample from 80.7 % to **86.1 %**.

### Coverage is a property of the set, not of this code

Worth knowing before assuming another game behaves like the one you tested. Real
figures, measured by compiling each set:

| Game | Rich presence | Measured trackers | Leaderboards |
|---|---|---|---|
| Zelda: A Link to the Past | 23 lines | 17/18 | 16/16 |
| Super Mario World | 1 line | 24/27 | 76/76 |
| Donkey Kong Country | 1 line | **3/14** | 10/10 |
| Donkey Kong Country 2 | 1 line | **0/20** | 2/2 |
| Donkey Kong Country 3 | 1 line | 8/27 | 5/5 |
| Chrono Trigger | 2 lines | 1/1 | 2/2 |

Rich presence works everywhere, because a script is a stateless expression by
design. Measured trackers vary wildly: DKC's counters are `AddHits` over
per-frame events ("collect N bananas"), which is a count we cannot reproduce, so
they are refused rather than shown wrong. That is the set's authoring style, not
a defect here, and nothing short of frame-accurate evaluation would change it.

ALttP's figure moved from 15/16 to 17/18 once three bugs in *this* code were
found, all of which had looked like set-authoring style. They are worth naming,
because each one hides as "that achievement just does not have a tracker":

- **`Measured` may live in an alt group.** The compiler read the core group only,
  so two achievements produced no counter at all. Alt groups are now candidates,
  each prefixed with the core group so its outer gate still applies, and the
  first candidate whose gate is open wins — sets write the same measurement twice
  under mutually exclusive gates, and taking the first unconditionally would hide
  the counter half the time.
- **`AndNext`/`OrNext` must chain into the following condition.** Each link used
  to be judged alone, which is right for AND and fatal for OR: the Light World
  chest counter is gated on `O:MapID=0_MapID=255` — overworld *or* indoors — and
  exactly one branch is ever true, so the gate was permanently shut. The Dark
  World counter, gated on two plain conditions, worked; that asymmetry is what
  disguised a loop bug as a property of one achievement.
- **A `delta` comparison before the measurement is not a display gate.**
  `d(total) > 51 AND d(total) < 56` is how a set makes an achievement fire once,
  at the transition to 56. Honouring it as a gate showed a fifty-six step counter
  only during its last four steps. A display gate answers "is this counter
  meaningful *now*", which no edge test can. The accumulator feeding such a
  condition is tracked too, because the condition itself often reads a bare `0`
  and the `delta` is invisible on it.

The remaining ALttP gap is genuine: "Masonry Maneuver" measures an `AddHits`
chain over flying tiles, which is the DKC case above.

### Which counter goes first: where you are, then how close you are

Trackers used to sort by percentage alone — finish the chests before you leave
the room. That rule was written for room counters and a whole-run counter breaks
it: "obtain all key items" sits at 91 % permanently and took the top slot from
the dungeon actually on screen.

So location-bound counters sort above global ones, and the original rule orders
each block. The interesting part is telling the two apart **without knowing the
game**. There is no per-game configuration here and there must not be: the HUD
sees hundreds of sets and RA publishes no schema for what an address means.

What RA does publish is the set, and its shape gives the answer away: **an
address that many trackers gate on, each against a different constant, is the
byte the set uses to say which place you are in.** The thresholds are three
trackers and two distinct values — two trackers can share an unrelated flag by
coincidence, three with differing values cannot.

On A Link to the Past that finds `0x00040c` (the code notes call it "Map ID"),
gated on by 14 of 16 trackers with 15 distinct values, while every other address
is used by one or two. The two counters left global are "obtain all key items"
and the map-completion one — exactly right.

Two details keep it honest. `!=` comparisons are excluded, because that is how
sets write "not on the file-select screen", which every achievement shares and
which says nothing about location. And a set too small to produce a
discriminator leaves every counter global, degrading to the previous ordering
rather than guessing.

### The server as an oracle

The one failure this design cannot detect on its own is an address space that is
wrong for a console nobody has tested. So the server checks our work: RA
publishes the string real rcheevos computed, a couple of minutes late.

The daemon keeps every locally computed string that could still be on the
server, and each server value should match one of them — comparing against only
the *current* string would false-alarm every time the player changes room. Three
consecutive server values matching nothing demote rich presence back to the
server's copy and log the fact once.

Two details decide whether it judges the evaluator or the lag:

- **A string's age runs from when it was replaced**, not from when it appeared.
  The server shows whatever RetroArch's last ping carried, every ~2 minutes, so a
  string stays a valid answer for one ping interval after it stops being current
  — `ORACLE_WINDOW_MS` allows two, for jitter and RA-side caching. The current
  string never ages out. Ageing from first appearance had two failures: a string
  current for longer than the window was gone by the time the player left it, so
  the server echoing it a moment later struck a correct evaluator; and a
  never-changing string, which is what a wrong address space often produces,
  emptied the window and stopped being judged at all.
- **A strike is a new server value.** The summary is polled faster than
  RetroArch pings, so one lagging value is read two or three times. Counting each
  read let a single disagreement — a reset that moves the player instantly while
  the server still describes the previous room — demote a correct evaluator on
  its own. Observed three times in one evening, retrying a boss on A Link to the
  Past.

Making it more tolerant across the board, by raising `ORACLE_STRIKES`, was
rejected: that trades this silent failure for the one the oracle exists to catch.

### Leaderboard timers: exact at both ends

| Part | Exactness |
|---|---|
| Start, cancel, submit | **Exact** — from the log |
| Final submitted value | **Exact** — RetroArch logs the number it sent |
| `VALUE` leaderboards with a stateless `VAL:` | **Exact** — read from RAM like a tracker |
| The `TIME` clock ticking in between | Anchored wall clock, ≤250 ms offset |

The clock freezes while `GET_STATUS` reports `PAUSED`. It still drifts if the
emulator does not run at 1× — fast-forward, rewind, slow motion — and there is no
way to detect that over the command interface. The panel marks an approximated
figure with a leading `~` rather than letting it pass as a reading.

When the attempt ends, the approximation is replaced by the figure RetroArch
logged having submitted, the `~` disappears, and the row lingers eight seconds so
the player can read their result. A cancelled attempt vanishes at once — there is
no result to show.

The daemon publishes an **anchor timestamp**, not an elapsed value, and the panel
advances the clock itself. Rewriting a state file four times a second purely to
move a timer would defeat the fingerprint that keeps repaints rare.

### Standings: your best, your rank, and the world's

A running clock says how long *this* try has taken. It does not say whether the
try is worth finishing. "Four seconds off your own best" does, and that is the
only piece of context on the panel that changes a decision **during** an attempt.

Two calls, folded into one standing per board by `mergeStandings`:

| Call | Answers |
|---|---|
| `API_GetGameLeaderboards?i=<game>` | who leads each board — same for everyone, one call for the whole game |
| `API_GetUserGameLeaderboards?i=<game>&u=<user>` | where *you* sit — only boards you have actually submitted to |

Spent **once per game, and again after a submission**. Standings move on other
players' schedules rather than yours, so polling them would be spending requests
to watch paint dry; a submission is the one moment your own rank can have moved,
and watching it move is half the reward.

The per-game fetch waits **10 s after the game loads** rather than riding the
load itself, which is a burst already (see *429 is a signal, not a blip*). A
failure is retried twice, after 30 s and 2 min — a 429 no sooner than the
five-minute throttle floor — and then the game goes without: the clocks run the
same, minus the record next to them. A result that lands after another game has
loaded is dropped rather than applied to it.

Three details that are easy to get wrong:

- **Always render `FormattedScore`.** RA formats per board — `TIME` counts
  frames, `MILLISECS` counts hundredths, `VALUE` is a plain number — and a second
  formatter that disagrees with the site in one corner is a bug waiting to be
  written. `formatValue` stays reserved for the clock we tick ourselves, which
  has no RA-formatted equivalent while it is still running.
- **`TopEntry.Score` is a string** on `API_GetGameLeaderboards` and a number on
  `API_GetLeaderboardEntries`. The Zod layer coerces; a cast would not have.
- **`RankAsc`** says which direction wins (`true` = lowest, i.e. every speedrun
  board). It decides both the sparkline's sense and whether the running clock may
  be compared against the personal best at all.

`bestMs` is the one figure derived rather than displayed: the panel needs the
personal best in the same unit as the clock it is ticking, so a live attempt can
turn green while it is still under it. On a board whose format this code does not
model, it stays null and the clock keeps its ordinary colour — no comparison
rather than a wrong one.

## The missable radar

RA tags an achievement `missable` when a single playthrough can put it out of
reach. The panel already carried that tag on every row, which is worth little
mid-run: a flat list of 38 missables does not answer *is it too late for this
one?*

### Placing the player on RA's clock

`API_GetGameProgression` publishes, per achievement, the **median time to unlock**
counted from when a player first touched the set. That is the only clock RA
exposes, and it is enough to locate the player on it:

```
position       = p90( medians of the achievements already earned )
flag a missable if it is un-earned and its median < position
```

No knowledge of the game's geography is needed, which is the point — the same
code works for every set RA has progression data for.

```mermaid
flowchart LR
  A[HudGameAchievement list<br/>type + unlocked, per user] --> C[toHudMissables]
  B[API_GetGameProgression<br/>median unlock times] --> C
  C --> D{"median &lt; position?"}
  D -- yes, sample big enough --> E["behind[] — shown as a warning"]
  D -- no --> F[silent]
  D -- sample too thin --> F
```

### Why p90 rather than the maximum

The maximum is the obvious estimator and it is fragile: one lucky early unlock of
a normally-late achievement drags the apparent position hours forward and flags
most of the set. p90 discards that tail. Both were run against a real session
(game 355, 46 of 109 earned) and produced the **same single flag** out of 23
un-earned missables, so the robust estimator costs nothing here and bounds the
damage on sets where the tail is worse.

### What the radar may not claim

This is a **pace** signal, not proof of a lockout. RA does not publish, and
cannot publish, "this is now impossible" — that lives in game state no API
exposes. So the panel says *probably* past, in amber rather than the red used for
hardcore, and `src/missables.ts` refuses to sharpen the claim beyond what the
data carries. Overstating it once would make the block ignorable forever.

### Sample sizes are small, and travel with the answer

The medians behind ALttP's set rest on **11 to 53 players each**, against 46,416
distinct players overall. That is far thinner than the unlock-rate figures on the
same page. Below `MIN_SAMPLE` (15) an achievement is reported `unknown` rather
than judged, and the sample size is published so the panel can show what a claim
rests on. The threshold is deliberately low: a bar tuned for a well-populated
statistic would discard every late achievement and blind the radar exactly where
a run is most expensive to redo.

### Cost

One request per game and mode, cached on disk for seven days under
`$XDG_CACHE_HOME/ra-hud/patch/progression/`. Mode is part of the cache key
because `h=1` selects a different population, not a different view of the same
one. A failure is retried every ten minutes and costs the radar only: the medians
are an embellishment on one game and must never delay the summary and sentinel
polls the rest of the panel depends on.

## Local session memory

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
session(id, started_at, ended_at, game_id, system, game, hardcore)
unlock (session_id, achievement_id, at, points, hardcore)   -- PK on the pair
attempt(id, session_id, leaderboard_id, started_at, ended_at,
        outcome, value, value_ms, formatted)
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

### What it refuses to claim

A single result is a reading, not a distribution. `medianMs` stays null until
there are two, because publishing the first attempt of the evening as a "median"
would put an authoritative-looking figure next to the run that produced it and
say nothing the figure itself did not already say.

Cancelled attempts count as attempts. Most attempts at a boss end in a reset, and
"your fourth try tonight" has to include them or the number describes a different
evening than the one you had.

### Failure is not fatal

A state directory that cannot be written, or a corrupt file, disables history and
logs why. The panel then behaves exactly as it did before this existed: attempt
counters vanish, everything else stays.

## What is playable here

The missable radar above is retrospective by construction: it compares your
position on RA's median clock against when most players unlocked a one-shot
achievement, so the strongest thing it can ever say is *"you have probably walked
past this"*. Useful, and too late.

The proximity radar below is present-tense but deliberately narrow — it only
speaks when a trigger is one condition from firing.

Neither answers the question a player actually has on walking into a room: **what
can I do here?** `src/here.ts` does, and it costs nothing extra to ask.

### Finding "here" without knowing the game

There is no per-game configuration, and there must not be. What RA publishes is
the set, and its shape gives the answer away: **an address that many triggers
gate on with `= <constant>`, each against a different constant, is the byte the
set uses to distinguish rooms.**

That search already existed — it is how the progress trackers decide which
counter is local and which is whole-run (*Which counter goes first*). It was
extracted as `findPlaceDiscriminators` and is now fed two different populations
on purpose: tracker ordering judges on the 16 measured achievements of A Link to
the Past, because that is the population being ordered and the behaviour verified
on real sessions; this judges on all 109 triggers, which is far more evidence for
the same question. Both land on `0x00040c` — "Map ID" in the code notes.

Measured on ALttP: **47 of 110 achievements are bound to a place, across 15
distinct values, and the address count and span count did not move** (343
addresses, 4 spans, 3,635 bytes per poll, exactly as before). Every trigger that
belongs to a room already gates on that byte, so the poll was carrying it.

### Naming the place, in the set author's words

A number is not a place. But the rich presence script already carries the
mapping: ALttP declares `Lookup:Location` and uses it as `@Location(0xH00040c)`,
the very address the search finds. So the name is free, and it is the set
author's: *"In Turtle Rock"*, not *"map 24"*.

**The fallback entry is not used as a name**, and that refusal was earned on a
live session. ALttP's table ends `*=Exploring Hyrule`; using it produced

```
ICI · EXPLORING HYRULE          ← from the Location lookup's catch-all
Exploring the Dark World • …    ← the rich presence, three lines above
```

— the panel contradicting itself about where the player was standing. And the
catch-all *value* is the one whole-run triggers gate on ("complete the game
swordless" requires being in the overworld), so the rows underneath were not
local either. A catch-all is not a place. When a set names places and does not
name this one, the author is saying "anywhere else", and the block is dropped.

### Ordering is the design

This block is the only place the panel offers a **choice** rather than a fact, so
it leads with what you would regret missing:

1. **missables** — leaving the room is what makes them unwinnable;
2. **progression and win conditions** — the critical path;
3. everything else by unlock rate, **commonest first** — the cheapest way to turn
   a visit into an unlock.

Each row carries its points and its unlock rate, because a choice needs its
price. Anything already earned in the mode being played is dropped, exactly as
the trackers and the radar drop it.

### What it refuses

- No discriminator found (a set too small, or one that tracks position another
  way) → no block, and there is nothing to degrade to.
- An achievement gating on more than half the known place values is using the
  byte as a filter ("not in a dungeon"), not as an address → excluded.
- The address unreadable this poll → no block. Guessing a room is worse than
  silence.
- A missable listed here is *not* also listed under `SANS RETOUR`: this block
  read the set's own place gate, the other is an estimate off a median, and the
  panel must not argue with itself.

## The proximity radar

`compileChallenges` deliberately keeps only the achievements carrying a `Trigger`
condition, because that is rcheevos' rule for a challenge *indicator*. On a
typical set that is a handful out of a hundred, so most of a trigger engine that
already works here never runs. `src/proximity.ts` compiles the rest and asks a
different question of them: not "is this primed?" but **"how many conditions are
still false?"**.

One is the interesting answer. It is the difference between a player about to
leave a room they cannot re-enter and one who is finished with it.

**It is off by default** (`RA_PROXIMITY`). The two filters below are heuristics
that want tuning against a real session, and compiling every trigger raises the
address count past what the span planner's published figures were measured on.
The daemon logs both numbers for the set you are playing, so this is a switch to
flip once you have looked at your own, not a default to inherit.

### Noise is the problem, not cost

Almost every trigger in a set is unmet at any given moment, simply because you
are elsewhere in the game. Two filters, both heuristic, both dials:

- **`RA_PROXIMITY_MAX_UNMET`** (default 1). The strong one. "One condition
  missing" is a claim worth reading; "eleven conditions missing" is the rest of
  the game.
- **Evidence of engagement.** Either a hit counter has advanced — proof this
  session actually interacted with the trigger — or the trigger has been `active`
  rather than `paused` for a run of consecutive polls (two seconds' worth at the
  default cadence). Sets use `PauseIf` for exactly this purpose ("not in this
  dungeon"), so a trigger that stays unpaused is one whose gate you are standing
  inside.

### One pass, two answers

When the radar is on it feeds the challenge indicators too, and
`readChallenges` is not called at all. That is not an optimisation: a trigger
must be advanced **exactly once per poll** or every hit counter it carries
doubles. `readProximity` therefore returns the primed ids alongside the rankings,
and an achievement that is primed is never also listed as nearby — it is already
on screen in the block above.

### Per-condition detail

`evaluateGroup` in `src/trigger.ts` always knew which condition dropped `met`; it
simply discarded the information. It now returns `unmet` (positions) and `total`,
and `TriggerRuntime.detail()` exposes the last poll's outcome. The change is
purely additive — `readChallenges` is untouched.

A trigger with alt groups reports the core's unmet conditions plus those of the
**closest alt**, not the sum over all of them. A set offering four routes to the
same achievement must not read as four times further away than it is.

### Naming the conditions

This feature shipped once asserting that RA published no naming for RAM
addresses, so a condition could only ever be shown as `0xH00f343>d0xH00f343`.
**That was wrong**, and it made the radar close to useless — the first person to
hover a row said so immediately.

Set developers annotate addresses in RA's Memory Inspector, and the Connect API's
`dorequest.php?r=codenotes2` returns those annotations: 736 of them for A Link to
the Past, covering 86 % of the addresses a full trigger compilation reads. The
same condition then renders `Bombs possessed ↑`. See `src/code-notes.ts`.

A note is free text in whatever style its author chose. Three things have to be
done to it before it fits a 291 px bar:

- **take the first line only** — the rest is usually a value enumeration
  (`0x01=Player select`, …), which is a reference table, not a HUD row;
- **strip the size marker** — `[8-bit] X`, `X [16-Bit]` and `(32) X` all occur,
  and the condition already knows its own width;
- **name the bit** when the condition reads one — a note describes the whole
  byte, so "Pendants obtained" and "Pendants obtained bit 2" are different claims
  and the trigger is making the second.

### The radar only shows what it can explain

A condition that cannot be named honestly is dropped, and the whole row with it.
This is the rule that makes the block worth reading, and it was learned twice
from the same reaction — a row nobody can parse reads as a bug in the panel, not
as a hint. Refused:

- **Any operand with no code note.** Half a name is not a name; mixing the two
  vocabularies in one string is worse than either alone.
- **A `Measured` condition, and any accumulator tail.** `M:0xQ00f248=35` is
  thirty-four chest bits summed, not "bit 4 equals 35"; `M:0=56` is a thirty-two
  term chain, not zero equalling fifty-six. Progress belongs in the tracker
  block, which renders it correctly as `24/35`.
- **A scaled term** (`0xH0204*0.125`), which has no short honest rendering.

The count leads regardless, because it is the part that is always readable.

### Why most "one away" triggers are edge tests, and why that is fine

Measured on a real set mid-dungeon: 3 triggers at one unmet condition, 63 at two,
22 at three. Nearly every one of the 3 was waiting on an edge — `X > d(X)`, which
is how RA writes "you picked the item up".

Our `delta` is the previous *poll*, 250 ms back, not the previous frame, so that
edge is essentially never observed and the trigger stays one condition short
indefinitely. That looked like a reason to filter these out. It is not: the row
is a true statement of what is missing, it is the most actionable thing the radar
can say once the address is named, and it clears on its own — RetroArch's own
rcheevos does see the frame, the unlock lands, and the earned filter drops the
row.

Filtering them would have removed exactly the rows worth reading. Naming them was
the fix.

### It is best-effort, like the challenge indicators

Same reason: rcheevos evaluates every emulated frame and we sample a few times a
second. See *Challenge indicators* above for which way that errs. Nothing here is
published as exact.

## Single instance

Two daemons writing the same state file interleave their writes; the panel then
flickers between two views or reads a half-updated shape. `src/lock.ts` binds an
abstract-namespace UNIX socket: no filesystem presence, so it cannot be left
stale by `kill -9`, and the kernel releases it the instant the process dies. A
second instance exits immediately with a clear message.

## A failing tick is logged, not fatal

An exception escaping one 250 ms tick is caught in the main loop, logged with
its stack, and the next tick runs as usual. Letting it through would have
systemd restart the daemon ten seconds later — a blank panel meanwhile, and the
session log cut in two. Retrying is safe because every job re-derives what it
needs on its own cadence. The same error repeating is logged once a minute, so a
persistent fault cannot fill the journal at four lines a second.

## Components

| File | Responsibility |
|---|---|
| `src/config.ts` | Parses the environment with Zod; exits non-zero on invalid config |
| `src/ra-api.ts` | RA HTTP client, response schema, URL redaction, media URL helper |
| `src/retroarch.ts` | Process detection by scanning `/proc`, no forks |
| `src/retroarch-log.ts` | Follows RetroArch's log: unlocks, leaderboard brackets, rcheevos' verdict on the ROM |
| `src/suppression.ts` | Whether RA has anything for the loaded game, and why not |
| `src/state.ts` | `HudState` contract, its projection onto the two files, atomic writes, fingerprints |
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
| `src/main.ts` | The loop: presence gating, session lifecycle, backoff, publishing, signal handling |
| `src/probe.ts` | One-shot raw payload dump, for confirming field shapes |
| `shell/HudState.qml` | Singleton: watches both state files, exposes parsed fields |
| `shell/SideBar.qml` | One pillarbox bar; computes its own width from screen geometry |
| `shell/GamePanel.qml` | Left bar content |
| `shell/AchievementPanel.qml` | Right bar: progress, filters, sort, list |
| `shell/AchievementRow.qml` | One achievement row; opens its RA page on click |
| `shell/TrackerRow.qml` | One item in progress: a measured counter, a running timer, a radar row; draws the attempt sparkline |
| `shell/Chip.qml` | Filter/sort toggle |
| `shell/ConsoleProgress.qml` | One console row of the progression breakdown |
| `shell/Prefs.qml` | Filter/sort choices persisted across restarts |
| `shell/Fmt.qml` | Presentation helpers (thousands separators, clocks, coarse playtimes) |
| `shell/Links.qml` | Singleton: `xdg-open` wrapper |
| `shell/Theme.qml` | Colours and metrics |
| `shell/shell.qml` | Entry point; instantiates two bars per selected screen |

## The state contract: two files

`schemaVersion` is checked by the panel on **both** files, which ignores a
payload it does not understand rather than rendering garbage. Bump it on any
breaking change; `src/schema.test.ts` asserts the daemon and the panel agree.

### Why two

One file coupled two things that change four orders of magnitude apart.

`state.json` is ~58 KB, almost all of it the achievement set, and it moves when
an unlock lands. Rich presence is a few dozen bytes and moves constantly — on A
Link to the Past the string embeds the player's heart count
(`@Number(0xHf36c*0.125) ❤️`), so **every quarter-heart of damage rewrote the
whole payload**. The panel then re-parsed 58 KB on the GUI thread, replaced its
root object, re-evaluated every binding, re-filtered and re-sorted 109
achievements and reset the ListView model — destroying and rebuilding every
delegate, and losing the scroll position. Several dozen times a minute during a
boss fight, sharing a GPU with a fullscreen emulator.

The fingerprint was already doing its job; the problem was that one legitimate
change dragged everything else with it. So the same in-memory `HudState` is
projected onto two files with two fingerprints (`toSlowState` / `toLiveState` in
`src/state.ts`), and the panel keeps one `FileView` per file.

| | `state.json` | `live.json` |
|---|---|---|
| Holds | identity, progress, achievement set, library | everything computed from emulated RAM |
| Written when | a transition happens | RAM says so |
| Size | ~58 KB | ~1–2 KB |
| Formatting | pretty-printed — humans read it while debugging | compact — nobody does |

**The pairing hazard.** Two atomic writes can be observed mid-swap, and every
live field is meaningless against another game's set. `live.json` therefore
carries `gameId`, and the panel discards the whole live payload for a tick when
it disagrees with the slow file's game id. The daemon writes the slow file first
for the same reason: the worst case becomes one tick of *missing* rows rather
than a tick of *wrong* ones.

### `state.json` — the slow half

```jsonc
{
  "schemaVersion": 10,
  "updatedAt": "2026-08-18T15:29:05.190Z",
  "retroarchRunning": true,
  "contentLoaded": true,      // drives panel visibility -- NOT retroarchRunning
  "detection": "command-interface",   // | "rich-presence-freshness" | "none"
  // Session identity only. The counters that move are in live.json.
  "session": { "system": "super_nes", "game": "Congo's Caper (USA)",
               "startedAt": "2026-08-18T15:25:50.089Z" },
  "syncing": false,           // true = RA still describes the previous game
  // Non-null = a game is loaded but RA has nothing for it; the panel stays hidden.
  // "identifying" | "unrecognized" | "no-achievements" | "achievements-off"
  "suppressed": null,
  "stale": false,             // true = API unreachable, values are the last good ones
  "hardcore": true,           // mode of the *session*, per retroarch.cfg
  "hardcoreSource": "retroarch-config",   // | "unlock-heuristic"
  "profile": { "user": "…", "totalPoints": 270,
               "rank": 153974, "rankTotal": 159036, "topPct": 96.82,
               "avatarUrl": "…", "url": "https://retroachievements.org/user/…" },
  // Identity only. Rich presence moves at RAM cadence and lives in live.json.
  "game":    { "id": 11278, "title": "…", "console": "…",
               "boxArtUrl": "…", "iconUrl": "…",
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
  ],
  // One-shot achievements most players already had by the point you have
  // reached. A pace estimate, never a lockout proof -- see *The missable radar*.
  "missables": {
    "behind": [               // shown as a warning; empty is the common case
      { "id": 4321, "title": "To the Hereafter", "description": "…",
        "badgeUrl": "…", "url": "…",
        "medianSeconds": 19476,   // when players usually unlock it
        "sampleSize": 51,         // players behind that median; small = weak claim
        "status": "behind" }
    ],
    "remaining": 22,          // un-earned missables in total, however judged
    "positionSeconds": 19559  // p90 of your earned medians; null = nothing earned
  }
}
```

### `live.json` — the fast half

```jsonc
{
  "schemaVersion": 10,
  "updatedAt": "2026-08-18T15:29:05.190Z",
  // Which game these rows describe. A mismatch against state.json means the
  // pair was caught mid-swap; the panel drops this payload for that tick.
  "gameId": 11278,
  "richPresence": "In the Tower of Hera • Master Sword & Hookshot • 10 ❤️",
  "richPresenceAt": "2026-08-18 15:26:02",   // when the string *changed*
  "richPresenceSource": "local",             // | "server" -- see the oracle
  // This sitting, from the local session log -- RA keeps none of it. The
  // elapsed clock is aged by the panel from `session.startedAt` in state.json,
  // so it never forces a write of its own.
  "sessionStats": { "unlocks": 3, "points": 45, "elapsedMs": 4321000 },
  "trackers": [                // measured achievements in progress, from RAM
    { "id": 312937, "title": "Hera's Treasure",
      "description": "Open all treasure chests in the Tower of Hera.",
      "badgeUrl": "…", "url": "…", "type": "missable",
      "current": 3, "target": 4, "pct": 75 }
  ],
  "challenges": [              // primed: live attempts that can still succeed
    { "id": 314001, "title": "…", "description": "…",
      "badgeUrl": "…", "url": "…", "type": "missable" }
  ],
  "leaderboards": [            // attempts running right now
    { "id": 65174, "title": "Moldorm Speedrun", "description": "…",
      "format": "FRAMES",
      "anchorAt": "2026-08-19T12:31:02.412Z",  // elapsed = now - anchorAt
      "running": true,         // false => `elapsedMs` is the frozen value
      "elapsedMs": 0,
      "value": null,           // set only for RAM-backed leaderboards
      "exact": false,          // false => wall clock, rendered with a "~"
      // This session's attempts at this board -- see *Local session memory*.
      "attempts": 4,
      "bestMs": 16100,         // null off a time-formatted board
      "medianMs": 17250,       // null until there are two results
      "recent": [966, 1102, 1035],    // raw submitted values, oldest first
      // Where the board stands on RA. Strings are RA's own FormattedScore;
      // bestMs is a comparison value for tinting the clock, never displayed.
      "standing": { "best": "0:16.10", "rank": 445, "bestMs": 16100,
                    "top": "0:07.93", "topUser": "th3g3ntlemen",
                    "rankAsc": true } }
  ],
  // Achievements a condition or two from firing. Empty unless RA_PROXIMITY is
  // on -- see *The proximity radar*.
  "nearby": [
    { "id": 312940, "title": "…", "description": "…",
      "badgeUrl": "…", "url": "…", "type": "progression",
      "unmet": 1, "total": 6,
      // What is still missing, in the set author's own words, resolved from RA's
      // code notes. A row whose conditions could not all be named is not
      // published at all.
      "conditions": ["Bombs possessed ↑"] }
  ],
  // Trackers and local rich presence both depend on this; a panel showing
  // neither can be diagnosed from the state file alone.
  "memory": { "available": true, "reason": null }
}
```

All values are pre-computed — including both unlock rates and the RA page URLs.
The panel renders fields and sorts them; it does not derive them.

## Artwork: cached on disk, served as `file://`

Every image in the panel — ~110 achievement badges per set, the box art, the
avatar, the console icons — used to be an `https://media.retroachievements.org/…`
URL handed straight to a QML `Image`.

Quickshell keeps **no HTTP disk cache** (`~/.cache/quickshell/` holds a graphics
pipeline cache and nothing else), so those requests were reissued on every panel
start, and scrolling the list waited on the network for badges fetched an hour
earlier. It also made drawing depend on the CDN: with RA unreachable, the list
rendered as rows of empty squares even though every byte of *text* was already on
disk.

So the daemon fetches them once into `~/.cache/ra-hud/media/` and publishes
`file://` URLs. The QML process now makes no network request at all, which was
already true of everything else it does. Measured on A Link to the Past: **114
files, 796 KB, fetched in about a second** on first load of the game.

Three details carry the design:

- **Immutability.** `/Badge/129299.png` is that badge forever — a set revision
  publishes a *new* id rather than changing an old one — so there is nothing to
  revalidate. `/UserPic/<name>.png` is the exception, a stable path whose owner
  can replace the file, and it gets a 7-day TTL. Everything else is dropped at
  90 days, which is age rather than use: nothing rewrites a cached file, so its
  mtime *is* its download date, and `atime` is `relatime` on every filesystem
  this runs on.
- **Failure is free.** A download that fails leaves `localise` returning the
  remote URL, so the panel behaves exactly as it did before this existed. A
  failed URL is remembered for the life of the process: retrying a 404 badge on
  every tick would be the one way this could become expensive.
- **The republish flag.** Badges land *after* the write that referenced them, and
  a URL changing from remote to local moves no field either fingerprint watches.
  Without an explicit "files arrived" flag forcing one rewrite, a set's badges
  would stay remote until the next unlock rewrote the file for other reasons.

`cacheRelativePath` is the sanitiser as well as the scope limit: only RA's own
hosts, only path segments of `[A-Za-z0-9._-]`, only an image extension, and only
under the four prefixes RA actually serves (`Badge/`, `Images/`, `UserPic/`,
`assets/`). Whatever it returns, the daemon writes — so it is an allowlist rather
than a traversal check. `new URL()` normalises `..` away before the parser ever
sees it, and reasoning about that is exactly what stops being true when someone
edits the parser.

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
| `RA_STATE_PATH` | `$XDG_STATE_HOME/ra-hud/state.json` | the slow half |
| `RA_LIVE_PATH` | `live.json` beside `RA_STATE_PATH` | the fast half |
| `RA_COMMAND_PORT` | `55355` | RetroArch's `network_cmd_port` |
| `RA_RP_FRESHNESS_MS` | `300000` | fallback detection window |
| `RA_MEMORY_INTERVAL_MS` | `250` | emulated-RAM read cadence; minimum 100 |
| `RA_LOCAL_RICH_PRESENCE` | `true` | compute rich presence locally instead of reading RA's stale copy |
| `RA_TRACKERS` | `true` | measured-achievement progress trackers |
| `RA_TRACKER_MAX` | `6` | how many trackers, and how many challenge indicators, the bar has room for |
| `RA_CHALLENGES` | `true` | challenge indicators (best-effort; see above) |
| `RA_LEADERBOARDS` | `true` | leaderboard attempt timers |
| `RA_MEDIA_CACHE` | `true` | cache RA artwork on disk, serve `file://` |
| `RA_MEDIA_CACHE_DIR` | `$XDG_CACHE_HOME/ra-hud/media` | safe to delete |
| `RA_PATCH_CACHE_DIR` | `$XDG_CACHE_HOME/ra-hud/patch` | achievement logic cache, one file per game |
| `RA_PROXIMITY` | `false` | proximity radar; off until you have read your own span figures |
| `RA_PROXIMITY_MAX_UNMET` | `1` | the noise dial; 1 means "one condition away" and nothing else |
| `RA_HERE` | `true` | list what is playable in the current place |
| `RA_HERE_MAX` | `5` | rows of it the bar has room for |
| `RA_PROXIMITY_MAX` | `3` | how many radar rows the bar has room for |
| `RA_MEMORY_BUDGET_BYTES` | `16384` | ceiling on bytes read from emulated RAM per poll |
| `RA_MEMORY_CONCURRENCY` | `8` | memory requests in flight at once; 1 restores the old sequential read |
| `RA_LIVE_STATS_MS` | `60000` | how often the live layer logs what it costs; `0` disables |
| `RA_HISTORY` | `true` | local session log (attempts per boss, unlocks and points tonight) |
| `RA_HISTORY_PATH` | `$XDG_STATE_HOME/ra-hud/history.db` | holds no secret |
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
load over two moments without delaying anything the panel shows first.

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

## Security

The RA web API key travels as a **query parameter** (`y=…`). That makes any log
line containing a request URL a credential leak into `journalctl`.

- `redactUrl()` in `src/ra-api.ts` is mandatory on every URL that reaches a log.
  It strips `t` and `p` alongside `y`, so a hand-built Connect URL cannot leak
  either.
- Config errors print failing key *names*, never values.
- The key lives in `~/.config/ra-hud/env`, mode 600, injected by systemd's
  `EnvironmentFile`. It is never in the repo; `.env.example` carries fake values
  and `.gitignore` covers `.env` and `env`.
- The unit runs with `ProtectSystem=strict`, `ProtectHome=read-only` and two
  `ReadWritePaths` entries: the daemon can write its state file and its patch
  cache, and nothing else.

`retroarch.cfg` holds a **second** credential, `cheevos_token`, which the live
layer needs for the Connect API. It is read into memory, sent only in a POST
body, and never logged, never written to a state file, never written to the patch
cache. Verify the same way:

```bash
journalctl --user -u ra-hud.service | grep -c "$(grep cheevos_token retroarch.cfg | cut -d\" -f2)"
```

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

On the machine this was built on, none of that is needed: `ufw` is active with
a default **deny (incoming)** policy and allows only KDE Connect, which already
keeps 55355 off the network (`sudo ufw status verbose`, checked 2026-10-18). The
`firewall-cmd` recipe above is for systems running firewalld instead.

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
- an **EN COURS** block under the rich presence card carries what RetroArch would
  be drawing in the corner the right bar now covers: running leaderboard timers
  first, then measured progress closest-to-done first. It hides itself when there
  is nothing in progress, and a `~` marks a figure that is an anchored clock
  rather than a reading;
- a tracker row opens its achievement's RA page; a timer row is not a link,
  because a leaderboard page mid-attempt is not what anyone wants;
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

- **Rich presence falls back to a ~3-minute lag** whenever the local evaluator
  cannot run: no Connect token, no network on first load of a game, a core that
  will not answer a memory read, a script using a refused construct, or the
  server oracle having demoted us. `richPresenceSource` in `live.json` says
  which of the two is on screen.
- **The panel needs network.** Offline, it shows the last known state marked
  `stale`.
- **Hardcore lags a mid-session toggle.** The mode comes from `retroarch.cfg`,
  which RetroArch only rewrites on exit; see *Hardcore vs softcore*. Without a
  readable config the daemon falls back to inferring it from unlock counts, which
  calls a freshly started hardcore run softcore until its first unlock.
- **Library breakdown is capped at 500 games.** `API_GetUserCompletionProgress`
  is paginated and only the first page is fetched; beyond that the per-console
  counts would under-report. Deliberate: this is a HUD, not a library browser.
- **An unknown ROM needs the log tap.** Without `log_to_file`, nothing says RA
  does not know the ROM: the panel sits on its syncing placeholder for the whole
  sitting, polling the summary every 3 s, as it always did. See *Content
  RetroAchievements has nothing for*.
- **An empty set is only known through RA.** `no-achievements` lands once RA's
  set for the session's game has arrived: right after rcheevos' identification
  with the log tap, otherwise once `syncing` clears, ~5 s after load — and then
  it relies on RA registering a session for a game with no achievement. A set
  made only of leaderboards is hidden too.
- **`cheevos_enable` is read from the file**, which RetroArch rewrites on exit
  only: switching achievements off in the menu takes effect at the next launch.
  Switching them on is seen at once, through rcheevos' own verdict.
- **Roman numerals defeat the sequel guard.** Title matching compares digits, so
  "Final Fantasy IV" and "Final Fantasy II" are not told apart. Harmless in
  practice — the mismatch only delays clearing the `syncing` placeholder until
  RA's own data catches up — and moot with the log tap, where rcheevos' id
  replaces the title match.
- **The payload path has no server rich presence.** Between rcheevos'
  identification and the summary catching up, the rich-presence line shows only
  what the local evaluator computes; with `RA_LOCAL_RICH_PRESENCE=false`, or a
  game without a script, it stays hidden until the next summary poll (≤60 s).
- **Measured progress is limited to stateless achievements.** Anything rcheevos
  counts frame by frame ("collect 100 rupees") is refused rather than shown
  wrong; on ALttP that is 1 of 16, but on Donkey Kong Country it is 11 of 14 --
  coverage is a property of how a set was authored. See the table under
  *Reading emulated RAM*.
- **Challenge indicators are best-effort**, unlike everything else here. They can
  appear late, and one whose failure condition is true for a single frame can
  linger. `RA_MEMORY_INTERVAL_MS` trades CPU for fidelity on both counts.
- **The proximity radar is limited by how well a set was mapped.** Conditions are
  named from RA's code notes, written by hand per address; coverage was 86 % on A
  Link to the Past and will be lower on a less-loved set. A row whose conditions
  cannot all be named is not shown, so a poorly mapped game yields a quiet radar
  rather than an unreadable one. It is also off by default, and its two noise
  filters are heuristics that want tuning — see *The proximity radar*.
- **The session log starts when the daemon does.** History is keyed to sessions
  the daemon observed; a game played while it was stopped is not in it, and
  nothing can reconstruct that afterwards. Restarting the daemon mid-game starts
  a new session rather than resuming the old one.
- **Pointer chains are followed to a bounded depth.** `readIndirect` stops after
  `MAX_INDIRECT_ROUNDS` (3) extra read rounds. A condition behind a deeper chain
  stays unread, and its item drops out for that poll rather than reading an
  address it could not resolve. See *`AddAddress`: reading through a pointer*.
- **A running leaderboard timer is an anchored wall clock**, not a frame count.
  It is exact at both ends — start, cancel and the submitted value all come from
  RetroArch's log — but drifts in between if the emulator runs off-speed. Such a
  figure is drawn with a leading `~`.
- **The address space is verified on SNES only.** `READ_CORE_RAM` routes through
  rcheevos' translation, so it should hold generally, but only snes9x has been
  confirmed. The rich-presence oracle is the guard: persistent disagreement with
  the server disables local evaluation instead of showing a wrong string.
- **No per-achievement "primed" state.** RetroArch's challenge indicators know
  which achievement is about to trigger; that is an `rc_client` event, exposed
  neither by the web API nor by the log, and unlike measured progress it is not
  recoverable from RAM without tracking hit counts. Worth leaving enabled in
  RetroArch. Its position is set by `cheevos_appearance_anchor` (`0`–`5`, in the
  order top-left, top-centre, top-right, bottom-left, bottom-centre,
  bottom-right) plus `cheevos_appearance_padding_*` once
  `cheevos_appearance_padding_auto` is off. Note that a single anchor drives both
  the notifications and the leaderboard trackers, which RetroArch places mirrored
  from it — so moving one moves the other.
- **Multi-monitor**: with `RA_HUD_SCREEN` unset the bars are drawn on every
  screen. Set it to the output RetroArch uses — `video_monitor_index = "2"` in
  retroarch.cfg corresponds to `DP-2` on this setup; confirm with
  `kscreen-doctor -o` and a screenshot rather than assuming the indices line up.
- **Locked badge art**: RA serves the unlocked badge through this endpoint, so
  locked achievements reuse it at reduced opacity rather than showing the true
  greyed-out artwork.
- **Memory**: measured, not estimated — the daemon sits at ~129 MB with a game's
  definitions compiled (~63 MB idle) and the Quickshell panel at ~119-134 MB
  (Qt6 plus decoded badge images), so roughly 250 MB together. That is fine on a desktop; it would not be on the 2 GB VPS
  envelope used elsewhere in these projects.
- **CPU**: **0.20 % of one core measured over 40 s idle** with RetroArch closed,
  unchanged by the live layer — every RAM read is gated on a game being loaded
  and unpaused, so an idle daemon does none. With RetroArch closed the presence
  check falls through to scanning `/proc` every 15 s, which is what that figure
  mostly is; see "The cost of asking, every two seconds". The 250 ms dispatch
  loop itself is a few `Date.now()` comparisons plus one `stat` and does not
  register. The in-game figure is dominated by the memory job rather than by the
  loop. **Measured at 0.57 % of one core with a game loaded**, against 0.07 %
  before the live layer existed: four UDP round trips every 250 ms, carrying
  ~3.4 KB. The span planner is what keeps that at four rather than seventeen --
  see `MERGE_GAP` in `src/core-memory.ts`.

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
# the node path comes from nvm and carries the version number; the version is
# the one .nvmrc pins, whatever node the calling shell has active)
./scripts/install-service.sh
systemctl --user enable --now ra-hud.service ra-hud-panel.service

# development, with hot reload on both halves
pnpm dev                      # tsx watch on the daemon
qs -p shell/shell.qml         # Quickshell reloads QML on save

# inspect
systemctl --user status ra-hud.service
journalctl --user -u ra-hud.service -f
cat ~/.local/state/ra-hud/state.json     # slow half: identity, set, library
cat ~/.local/state/ra-hud/live.json      # fast half: RAM-derived rows

# confirm the live payload shape after an RA API change
pnpm probe | less

# check the local evaluator against rcheevos, on the game you are playing
pnpm verify:live
```

Production runs the daemon on Node's native TypeScript stripping, so there is
no build step and no `tsx` at runtime; `tsx` is a dev dependency for watch mode
only.
