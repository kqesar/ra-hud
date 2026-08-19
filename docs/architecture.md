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

### What the log does and does not carry

The log carries unlocks and **leaderboard transitions**, and nothing else useful:

```
[RCHEEVOS] Awarding achievement 12345: Defeat the First Boss
[RCHEEVOS] Leaderboard 65174 started: Moldorm Speedrun
[RCHEEVOS] Leaderboard 65174 canceled: Moldorm Speedrun
[RCHEEVOS] Submitting 0:16.10 (966) for leaderboard 65174: Moldorm Speedrun
```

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

The response is not to approximate it. `src/rcheevos.ts` **refuses to parse**
anything it does not model exactly, and the caller drops that achievement:

| Supported | Refused |
|---|---|
| sizes `0xH` `0x` `0xW` `0xX` `0xI` `0xJ` `0xG`, bits `0xM`–`0xT`, bitcount `0xK`, nibbles `0xL`/`0xU` | hit targets (`.20.`) |
| `d`/`p` delta and prior | `P:` PauseIf, `R:`/`Z:` ResetIf, `T:` Trigger |
| `A:` AddSource, `B:` SubSource | `C:`/`D:` AddHits/SubHits |
| `N:` AndNext, `O:` OrNext | `I:` AddAddress (pointer chains — a second read pass would fix this) |
| `Q:` MeasuredIf, `M:`/`G:` Measured | `K:` Remember/Recall, float operands |
| `*` and `/`, with division by zero yielding 0 as rcheevos defines it | |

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
  carrying it can reach `journalctl`. It is never written to `state.json` or to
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

### Coverage is a property of the set, not of this code

Worth knowing before assuming another game behaves like the one you tested. Real
figures, measured by compiling each set:

| Game | Rich presence | Measured trackers | Leaderboards |
|---|---|---|---|
| Zelda: A Link to the Past | 23 lines | 15/16 | 16/16 |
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

### The server as an oracle

The one failure this design cannot detect on its own is an address space that is
wrong for a console nobody has tested. So the server checks our work: RA
publishes the string real rcheevos computed, a couple of minutes late.

The daemon keeps every locally computed string from the last 2.5 minutes. Each
server value should match one of them — comparing against only the *current*
string would false-alarm every time the player changes room. Three consecutive
server values matching nothing demote rich presence back to the server's copy and
log the fact once.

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
advances the clock itself. Rewriting `state.json` four times a second purely to
move a timer would defeat the fingerprint that keeps repaints rare.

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
| `src/rcheevos.ts` | Parser + evaluator for RA's condition/value language; refuses anything it cannot model exactly |
| `src/richpresence.ts` | Rich-presence script: `Format`/`Lookup`/`Display` blocks and `@Macro` rendering |
| `src/trackers.ts` | Measured achievements: the gate, the value, the target |
| `src/trigger.ts` | The rcheevos trigger state machine: alt groups, hit counters, reset/pause, primed |
| `src/challenges.ts` | Which achievements get a challenge indicator, and which are primed now |
| `src/leaderboards.ts` | Leaderboard `VAL:` compilation, RA value formats, attempt clocks |
| `src/core-memory.ts` | `READ_CORE_RAM` client, address-span planner, snapshot + previous snapshot |
| `src/ra-connect.ts` | Connect API `r=patch` client, schema, on-disk cache |
| `src/live.ts` | Assembles the four above into the panel-facing view |
| `src/titles.test.ts` | Its test cases, including the sequel-number trap |
| `src/main.ts` | The loop: presence gating, backoff, publishing, signal handling |
| `src/probe.ts` | One-shot raw payload dump, for confirming field shapes |
| `shell/HudState.qml` | Singleton: watches `state.json`, exposes parsed fields |
| `shell/SideBar.qml` | One pillarbox bar; computes its own width from screen geometry |
| `shell/GamePanel.qml` | Left bar content |
| `shell/AchievementPanel.qml` | Right bar: progress, filters, sort, list |
| `shell/AchievementRow.qml` | One achievement row; opens its RA page on click |
| `shell/TrackerRow.qml` | One item in progress: a measured counter or a running timer |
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
  "schemaVersion": 6,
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
               "richPresenceSource": "local",   // | "server" -- see the oracle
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
      "exact": false }         // false => wall clock, rendered with a "~"
  ],
  // Trackers and local rich presence both depend on this; a panel showing
  // neither can be diagnosed from the state file alone.
  "memory": { "available": true, "reason": null }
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
| `RA_MEMORY_INTERVAL_MS` | `250` | emulated-RAM read cadence; minimum 100 |
| `RA_LOCAL_RICH_PRESENCE` | `true` | compute rich presence locally instead of reading RA's stale copy |
| `RA_TRACKERS` | `true` | measured-achievement progress trackers |
| `RA_TRACKER_MAX` | `3` | how many of each the bar has room for |
| `RA_CHALLENGES` | `true` | challenge indicators (best-effort; see above) |
| `RA_LEADERBOARDS` | `true` | leaderboard attempt timers |
| `RA_PATCH_CACHE_DIR` | `$XDG_CACHE_HOME/ra-hud/patch` | achievement logic cache, one file per game |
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

The memory read is not RA traffic at all — it is local UDP to RetroArch — but it
has its own budget, and it is the stricter one: every request is serviced on
RetroArch's main loop, so the cost lands on the player's frame timing rather than
on somebody else's server. Hence the address planner, the 16 KB per-poll cap, and
the 100 ms floor on `RA_MEMORY_INTERVAL_MS`.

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
body, and never logged, never written to `state.json`, never written to the patch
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
  server oracle having demoted us. `richPresenceSource` in `state.json` says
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
- **Roman numerals defeat the sequel guard.** Title matching compares digits, so
  "Final Fantasy IV" and "Final Fantasy II" are not told apart. Harmless in
  practice — the mismatch only delays clearing the `syncing` placeholder until
  RA's own data catches up.
- **Measured progress is limited to stateless achievements.** Anything rcheevos
  counts frame by frame ("collect 100 rupees") is refused rather than shown
  wrong; on ALttP that is 1 of 16, but on Donkey Kong Country it is 11 of 14 --
  coverage is a property of how a set was authored. See the table under
  *Reading emulated RAM*.
- **Challenge indicators are best-effort**, unlike everything else here. They can
  appear late, and one whose failure condition is true for a single frame can
  linger. `RA_MEMORY_INTERVAL_MS` trades CPU for fidelity on both counts.
- **`AddAddress` pointer chains are not followed yet.** An achievement whose
  addresses are computed from a pointer needs a second read pass before the real
  addresses are known. Nothing on ALttP uses it; games with dynamic entity
  tables do, and their trackers simply do not appear. This is the single largest
  gap in tracker coverage and the obvious next step.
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

# check the local evaluator against rcheevos, on the game you are playing
pnpm verify:live
```

Production runs the daemon on Node 24's native TypeScript stripping, so there is
no build step and no `tsx` at runtime; `tsx` is a dev dependency for watch mode
only.
