# The state contract

Part of the [architecture docs](README.md): the two state files the panel reads, and the artwork cache.

## The state contract: two files

`schemaVersion` is checked by the panel on **both** files, which ignores a
payload it does not understand rather than rendering garbage. Bump it on any
breaking change; `src/schema.test.ts` asserts the daemon and the panel agree.
`src/contract.test.ts` goes further and checks every field the panel reads
against what `toSlowState` / `toLiveState` write ([panel](panel.md#logic-outside-qml)).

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
  "schemaVersion": 25,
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
  "logTap": true,             // RetroArch's log is followed; false = unlocks land a poll late
  // RetroArch's own picture of the latest unlock, by achievement id; null when
  // it took none (cheevos_auto_screenshot off) -- see *The moment of the unlock*.
  "latestCapture": { "achievementId": 2368, "url": "file:///…/Zelda…-cheevo-2368.png" },
  // The sitting that just ended, held ~20 s after the game closes; null while a
  // game is loaded and once `until` passes. While set, the panel stays up.
  "recap": null,
  // This game across evenings and players -- see *Across evenings* in history.md.
  "onThisGame": { "evenings": 3, "pastMs": 19835944, "rank": 4358, "players": 48916,
                  "share": { "atLeast": 74, "pct": 10.2 }, "remainingSeconds": 37440,
                  // Evening by evening, newest first, finished sittings only.
                  "byEvening": [ { "day": "2026-08-20", "sessions": 18, "ms": 18628057,
                                   "unlocks": 16, "points": 119 } ],
                  // Where the latest finished sitting ended; null on a first one.
                  "lastTime": { "presence": "In Turtle Rock · 7 ❤️",
                                "endedAt": "2026-10-15T21:40:00.000Z" } },
  // Every leaderboard with where you stand -- the dashboard's table. RA's own
  // FormattedScore strings; null where you have no entry.
  "boards": [ { "id": 65174, "title": "Moldorm Speedrun", "description": "…",
                "best": "0:16.10", "rank": 476, "top": "0:07.93", "topUser": "…" } ],
  // The bonus sets the content runs beside its core set, earned in the mode
  // played; [] without the log tap -- see subsets.md. `progress` stays the core's.
  "subsets": [ { "gameId": 38565, "title": "Low%", "earned": 0, "total": 14,
                 "url": "https://retroachievements.org/game/38565" } ],
  // The site's achievement of the week, any game; null until fetched. `earned`
  // is null when RA's list (the latest 500 unlocks) is full and you are not in
  // it -- on the loaded game the panel reads the achievement's own row instead.
  "weekly": { "achievementId": 611974, "title": "…", "description": "…", "points": 2,
              "badgeUrl": "…", "url": "…", "gameId": 9967, "gameTitle": "…",
              "console": "Nintendo DS", "startAt": "2026-10-12T00:00:00.000Z", "earned": null },
  // The game beaten or mastered in the mode played, by RA's rule on the core set,
  // pending unlocks included; "mastered" in softcore is RA's "completed".
  "award": "beaten",            // | "mastered" | null
  // Every game, the last 7 and 30 days, finished sittings only; null without a
  // session log. Games longest first.
  "overview": { "week":  { "ms": 9900000, "evenings": 2, "unlocks": 12, "points": 145,
                           "games": [ { "title": "…", "ms": 9900000, "unlocks": 12, "points": 145 } ] },
                "month": { "ms": 32400000, "evenings": 6, "unlocks": 20, "points": 260, "games": [] } },
  // Requests to RA in the last hour, by endpoint, and the 429s; a snapshot taken
  // every five minutes. Null before the first. See docs/polling.md.
  "requests": { "total": 83, "throttled": 0, "at": "2026-10-18T13:55:00.000Z",
                "byEndpoint": [ { "name": "API_GetUserSummary", "count": 60 } ] },
  // "À faire maintenant" over the last 30 days: shown, followed by the unlock
  // (while shown or within 5 min), median delay. Null without a session log.
  "suggestions": { "shown": 12, "hits": 9, "medianMs": 140000 },
  "hardcore": true,           // mode of the *session*, per retroarch.cfg
  "hardcoreSource": "log",    // | "retroarch-config" | "unlock-heuristic"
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
  "achievements": [            // full set for the current game, locked included, subsets after
    { "id": 10035, "title": "Cong-Napped", "description": "…",
      "points": 3, "trueRatio": 3, "type": "progression",
      "badgeUrl": "…", "url": "https://retroachievements.org/achievement/10035",
      "unlocked": false, "unlockedAt": null, "hardcore": false,
      "rarityPct": 87.3, "rarityHardcorePct": 44.2, "displayOrder": 0,
      // Where the set ties it, in the set author's words; [] when the set names
      // no places. Arrives once the set's logic is loaded, a little after the
      // list itself -- see *Places, everywhere*.
      "places": ["In Thieves' Town"],
      // The subset it belongs to ("Low%"), null for the core set. A subset's rows
      // follow the core's, display orders from 100000 up.
      "set": null }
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
        "status": "behind",
        "places": ["In Thieves' Town"] }   // where it is won; [] when unnamed
    ],
    "remaining": 22,          // un-earned missables in total, however judged
    "positionSeconds": 19559  // p90 of your earned medians; null = nothing earned
  }
}
```

### `live.json` — the fast half

```jsonc
{
  "schemaVersion": 25,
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
      "bestAllMs": 15800,      // your best on this board, every evening of this game
      // Where the board stands on RA. Strings are RA's own FormattedScore;
      // bestMs is a comparison value for tinting the clock, never displayed.
      "standing": { "best": "0:16.10", "rank": 445, "bestMs": 16100,
                    "top": "0:07.93", "topUser": "th3g3ntlemen",
                    "rankAsc": true },
      // The submission just shown beat the best RA held for you when it
      // landed -- judged then, so the standings refetch cannot undo it.
      "newRecord": false }
  ],
  // What is within reach: the rows the set ties to the place you are standing
  // in, then what the proximity radar puts one condition away elsewhere. Null
  // when there is neither. See *What is playable here* and *The proximity radar*.
  "here": {
    "place": "In Turtle Rock",     // null when the set names no places
    "remaining": 4,                // unearned *here*, however many rows fit
    "achievements": [
      { "id": 312940, "title": "…", "description": "…",
        "badgeUrl": "…", "url": "…", "type": "missable",
        "points": 10, "rarityPct": 6.2,
        "local": true,             // false: here only because the radar found it
        // What the radar says is still missing, in the set author's own words
        // from RA's code notes; [] when it is not close. A row whose conditions
        // could not all be named is never marked at all.
        "imminent": ["Bombs possessed ↑"] }
    ]
  },
  // Trackers and local rich presence both depend on this; a panel showing
  // neither can be diagnosed from the state file alone.
  "memory": { "available": true, "reason": null },
  // Frames are not advancing. The panel turns into a reading surface and the
  // daemon publishes trackers, challenges and the within-reach block uncapped.
  "paused": false,
  // Why rich presence is the server's copy, lagging up to two minutes:
  // "distrusted" | "no-script" | "no-memory" | "disabled" (the user's own
  // choice, not shown as a degradation) | null when computed here.
  "richPresenceFallback": null,
  // "À faire maintenant", decided by the daemon (src/next-step.ts) once it has
  // held three seconds; null otherwise. `reason`: "pinned" | "missable" |
  // "weekly" | "local" | "order" -- the panel words it.
  "next": { "id": 9010, "title": "Sigil Collector", "description": "…",
            "badgeUrl": "…", "url": "…", "type": "", "points": 10,
            "reason": "pinned", "missing": ["Sigils held ↑"] }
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
