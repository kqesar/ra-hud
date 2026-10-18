# The log tap

Part of the [architecture docs](README.md): RetroArch's log as the sub-second event source: unlocks, leaderboard brackets.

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
