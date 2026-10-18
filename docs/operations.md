# Operations

Part of the [architecture docs](README.md): configuration, security, failure handling, known limits, day-to-day commands.

## Single instance

Two daemons writing the same state file interleave their writes; the panel then
flickers between two views or reads a half-updated shape. `src/lock.ts` binds an
abstract-namespace UNIX socket: no filesystem presence, so it cannot be left
stale by `kill -9`, and the kernel releases it the instant the process dies. A
second instance exits immediately with a clear message.

The socket's name is derived from the state path (`ra-hud:<sha256 of it>`):
what the lock protects is the state file, not the program. Two daemons on the
same files still refuse each other; the integration tests' daemon, on files of
its own, runs beside the service.

## Logs

The daemon writes one JSON object per line: time, level, **event**, a message,
and the fields worth querying (`src/log.ts`).

```json
{"t":"2026-10-18T20:15:00.000Z","level":"warn","event":"ra.throttled","msg":"RetroAchievements answered 429 to API_GetUserProgress","endpoint":"API_GetUserProgress"}
```

Under systemd each line starts with its syslog priority (`<3>` error, `<4>`
warning, `<6>` info). journald reads that prefix natively -- it strips it and
records the priority -- so `journalctl -p warning` filters for real and the
journal colours warnings, with no client library. The daemon adds it only when
`JOURNAL_STREAM` is set, which systemd does for a service whose output goes to
the journal; in a terminal or a test the line is plain JSON.

Text was readable and nothing else: `pnpm checkup` found 429s by matching
"HTTP 429" in prose, which one reworded message would have broken without a
sound. It now counts `ra.throttled` events, which the request budget emits on
every 429, and falls back to the old text only for lines written before the
switch. `pnpm logs` turns the journal back into readable lines, with filters by
level, event prefix and time.

| Event | Level | When |
| :-- | :-- | :-- |
| `start`, `stop`, `shutdown` | info | the daemon's life |
| `state` | info | `state.json` rewritten: game, progress, mode, suppression |
| `session.start`, `session.discarded` | info | a sitting opens (`testLaunch` when started with `--appendconfig`); one is dropped, `reason` `short-unknown` or `test-launch` |
| `content.unknown` | info | RA does not know the content; its family |
| `unlock.local`, `unlock.expired` | info, warn | the log announced an unlock; one RA never confirmed |
| `ra.failed`, `ra.throttled` | warn | a polled call failed, with the delay chosen; RA answered 429 |
| `*.failed` (`subset`, `weekly`, `progression`, `notes`, `cache`, …) | warn | a decoration unavailable; the panel works without it |
| `budget`, `backup`, `live.game`, `subsets`, `standings` | info | hourly budget, weekly copy, a game's logic compiled |
| `next.shown`, `next.hidden`, `next.hit` | info | "À faire maintenant" appeared, went, was followed by the unlock |
| `prefs.invalid`, `notify.failed` | warn | `panel-prefs.json` unreadable (pins ignored); a message to systemd refused |
| `tick.failed` | error | an unexpected exception in the loop |

Nothing secret goes in a field: the key and the Connect token never reach a
log call, and URLs are redacted before any message is built.

## Integration tests

`pnpm test:e2e` runs the real `src/main.ts` as a child process against a fake
RetroAchievements (`src/e2e/fake-ra.ts`, an HTTP server on 127.0.0.1 serving a
made-up game and a subset) and a fake RetroArch (`src/e2e/fake-retroarch.ts`,
UDP), with a `retroarch.cfg` and a log the test writes, in a temporary
directory. One evening, in order: the game identified from the log's backlog,
its set and subset published; a core unlock, then a subset unlock (which must
refetch the subset's list and not the core's); hardcore paused; the game
closed; an unknown ROM hidden, and a short sitting of it not recorded.

`src/e2e/sittings.e2e.ts` checks that a RetroArch started with `--appendconfig`
(a tool's test launch) shows the panel and leaves no session behind. The daemon
reads the process list from `RA_PROC_DIR`, a directory the harness fills, so a
RetroArch really running on the machine cannot decide the outcome.

`src/e2e/failures.e2e.ts` covers the paths that broke before, each with a daemon
of its own: RA answering 500 (the state turns `stale`, the game and its list stay
on screen, the next try 60 s out); RA answering 429 (the next try 300 s out, and
not one retry in the twelve seconds the 5 s sentinel would otherwise have used);
RetroArch relaunched (a new `retroarch.log`, a new inode, a seed RA does not
know: the tail follows the new file and its verdict). The failure lines now say
the delay the daemon chose (`… failed (1): HTTP 429 …; next try in 300 s`): it is
what tells the throttle floor from the ordinary backoff, in the tests and in the
journal. A mutation treating a 429 as an ordinary failure made the test fail.

Black box on purpose: it imports nothing of the daemon's, so it holds while the
daemon is restructured. `RA_SERVER` points the daemon at the fake server; it
accepts plain http only to the loopback interface, since Connect requests carry
the account's token. It runs in CI as its own step, and a deliberate mutation
(a subset unlock refetching the core set) was checked to make it fail.

## Visual tests

`pnpm visual` (`scripts/visual.ts`) renders every scenario and compares the
pictures with approved ones. The logic tests say a rule decides right; only a
picture says the bar still *looks* right -- a row overflowing at 240 px, a chip
pushed under the next line, a block that no longer fits the 4K band.

```mermaid
flowchart LR
  F["src/fixtures/scenarios/*.json"] -->|writeScenario, dated at a fixed instant| S["state.json, live.json,<br/>panel-prefs.json"]
  S --> Q["qs -p shell/shell.qml<br/>RA_HUD_CAPTURE, RA_HUD_NOW"]
  Q -->|Capture.qml: grabToImage| P["left/right ×<br/>240×1080, 320×1440, 480×2160<br/>+ the dashboard's 3 tabs"]
  P -->|magick compare -fuzz 2%| V{"0 px differ?"}
  B[".visual/baselines/"] --> V
```

- **Capture mode.** With `RA_HUD_CAPTURE=<dir>`, `shell.qml` creates no bar on
  the screens; `shell/Capture.qml` holds both bars' content (`BarContent.qml`,
  the same component `SideBar.qml` puts on the black band) as items of the
  three band sizes, in a one-pixel transparent overlay that takes no input.
  `grabToImage` renders each item at its own size, whatever the window's, so a
  1440p desktop renders the 4K band. The dashboard's three tabs are captured
  the same way (`DashboardContent.qml`, 1040×900). Four seconds after the state
  loads (every animation done), it writes the PNGs and quits.
- **A frozen clock.** Scenarios are dated relative to "now", and the panel
  prints ages and durations. `RA_HUD_NOW` freezes the panel's clock
  (`shell/Clock.qml`) at the instant the scenario was written for;
  `src/contract.test.ts` refuses a `Date.now()` anywhere else in `shell/`.
  `TZ` is fixed too: clock times are local.
- **Comparison.** A 2 % colour fuzz absorbs antialiasing noise -- two renders
  of the same state differed by one pixel without it, by none with it -- and
  not one pixel beyond that is accepted. A one-pixel change of the bar padding
  was caught on every capture.
- **Local, and not committed.** The approved captures live in
  `.visual/baselines/` (ignored by git): they depend on this machine's fonts,
  its Qt and its display scale -- captures come out at the screen's pixel ratio,
  1.65 here, so a 320-px band is a 528-px picture. Committed, 126 pictures of up
  to 150 KB would weigh on every clone for a check no other machine can run.
  After a font, Qt or scale change, check out a known-good commit, run
  `pnpm visual --update`, and return. CI keeps the logic tests and the e2e.

## A failing tick is logged, not fatal

An exception escaping one 250 ms tick is caught in the main loop, logged with
its stack, and the next tick runs as usual. Letting it through would have
systemd restart the daemon ten seconds later — a blank panel meanwhile, and the
session log cut in two. Retrying is safe because every job re-derives what it
needs on its own cadence. The same error repeating is logged once a minute, so a
persistent fault cannot fill the journal at four lines a second.

## Readiness and the watchdog

`Restart=on-failure` only sees a process that **exits**. A daemon alive but
stuck -- an event loop spinning, a tick awaiting a promise that never settles
-- keeps its process, so systemd saw nothing wrong while the panel stayed
frozen. The daemon's unit now uses systemd's notification protocol
(`sd_notify`) for two things:

| Message | When | What systemd does with it |
|---|---|---|
| `READY=1` | once, after the first full tick (configuration, lock, session log, one pass over every job) | `Type=notify`: the start counts as done only now, so `systemctl restart` -- and `deploy.sh` -- waits for it; `TimeoutStartSec=60` fails a start that never gets there |
| `WATCHDOG=1` | every 20 s, from a timer, and only while ticks keep finishing | `WatchdogSec=60`: three missed pings and the daemon is killed (SIGABRT) and restarted by `Restart=on-failure` |

Pinging from a **timer** catches a blocked event loop: the timer cannot fire.
Pinging only while **ticks finish** (the last one within five minutes) catches a
hung tick: the loop is free, but the daemon has stopped doing its work. Five
minutes, because Node's HTTP client gives up on a silent server after 300 s on
its own; a tick still unfinished past that is stuck, not slow. The clock is the
monotonic one, so a laptop waking from suspend is not mistaken for a stall.

Node cannot write to the notify socket -- it is a unix *datagram* socket, and
`dgram` only speaks UDP -- so the messages go through `systemd-notify`, a
child process (`src/notify.ts`). That is why the unit says `NotifyAccess=all`:
the default only accepts messages from the main process. `systemd-notify`
waits until systemd has processed each message, which closes the known race
where a sender exits before systemd can tell which unit it belonged to. Outside
systemd (`pnpm dev`, the tests) `NOTIFY_SOCKET` is unset and nothing is sent.

`pnpm checkup` counts systemd's `Watchdog timeout` lines over the last day; any
is worth reading the journal lines just before it.

Checked for real on 2026-10-18: the daemon frozen with `kill -STOP` at
17:23:58 was killed by systemd (`Watchdog timeout (limit 1min)!`, `Failed with
result 'watchdog'`) and running again under a new PID at 17:24:58; `checkup`
then flagged the restart. The kill signal is SIGABRT, so systemd-coredump keeps
a core of the stuck process (10 MB here): `coredumpctl list node`, then
`coredumpctl debug` shows where it was stuck.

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
| `RA_MEMORY_BUDGET_BYTES` | `16384` | ceiling on bytes read from emulated RAM per poll |
| `RA_MEMORY_CONCURRENCY` | `8` | memory requests in flight at once; 1 restores the old sequential read |
| `RA_LIVE_STATS_MS` | `60000` | how often the live layer logs what it costs; `0` disables |
| `RA_HISTORY` | `true` | local session log (attempts per boss, unlocks and points tonight) |
| `RA_HISTORY_PATH` | `$XDG_STATE_HOME/ra-hud/history.db` | holds no secret |
| `RA_SERVER` | `https://retroachievements.org` | for the integration tests' fake server only; https, or http to 127.0.0.1/localhost |
| `RA_PROC_DIR` | `/proc` | for the integration tests only; where the test-launch check lists processes |
| `RA_HUD_SCREEN` | unset | panel-side; e.g. `DP-2`. Unset = every screen |
| `RA_HUD_ASPECT` | `1.3333` | panel-side; content aspect ratio |

The panel also persists its own filter/sort choices to
`~/.local/state/ra-hud/panel-prefs.json`; delete the file to reset them.

Daemon variables live in `~/.config/ra-hud/env` (mode 600, holds the key).
Panel variables live in `~/.config/ra-hud/panel.env` — a separate file on
purpose: the Quickshell process must never receive the API key.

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

## A verification evening

The batches of 2026-10-18 were tested on scenarios, fakes and captures; some of
it only shows in a real evening. During the next one, with `pnpm logs -f` in a
terminal on the other screen:

| Watch | Expected |
|---|---|
| Loading a game | the panel shows within seconds, no "syncing" past the first ~5 s; `session.start` without `testLaunch` |
| "À faire maintenant" | appears only for a row the radar already marks one condition away, after ~3 s, gone at once when you leave; `next.shown` / `next.hidden` follow it |
| An unlock it suggested | `next.hit` in the journal; the Technique tab's share moves |
| A seed (ALttPR) | panel hidden, `content.unknown` with its family; no recap; the sitting kept if over 2 min |
| Quitting RetroArch | the recap, then the panel hides; `session.start` of the next content, or nothing |
| The dashboard (Meta+Shift+R) | opens on the last tab; Jeu with a game, Soirées & bilan without |

The morning after: `pnpm session-report` (that sitting: unlocks, suggestions
and how many were followed, every warning of the journal over it) and
`pnpm checkup` (the setup). A line in either that the table does not explain is
a bug to write down.

## Known limits

- **Rich presence falls back to a ~3-minute lag** whenever the local evaluator
  cannot run: no Connect token, no network on first load of a game, a core that
  will not answer a memory read, a script using a refused construct, or the
  server oracle having demoted us. `richPresenceSource` in `live.json` says
  which of the two is on screen.
- **The panel needs network.** Offline, it shows the last known state marked
  `stale`.
- **Subsets need the log tap.** The content's hash, which names its bonus sets,
  comes only from RetroArch's log; without it the core set runs alone. A
  subset's leaderboards get no standings, and a newly created subset shows up
  within a week. See [subsets](subsets.md#limits).
- **Without the log tap, hardcore lags a mid-session toggle.** The log follows
  it within a poll; `retroarch.cfg`, the fallback, is rewritten only on exit.
  See *Hardcore vs softcore*. Without either, the daemon infers the mode from
  unlock counts, which calls a freshly started hardcore run softcore until its
  first unlock.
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
- **Memory**: measured, not estimated — and measured as *private* memory, because
  RSS misleads here. Re-measured 2026-10-18 (NVIDIA driver, Quickshell 0.3.2,
  Qt 6.12): the panel shows **~340–390 MB RSS but ~96 MB private anonymous**;
  the rest is shared libraries mapped into every GL process, chiefly NVIDIA's
  shader compiler (`libnvidia-gpucomp`, ~70 MB), `libnvidia-eglcore`, LLVM and
  Mesa. The daemon: ~148 MB RSS, ~56 MB private, the rest Node's own binary and
  libraries. The dashboard adds ~40 MB while open and keeps ~27 MB of Qt caches
  after its first close, flat across further cycles — no leak. A long session
  of QML hot reloads does accumulate (388 MB RSS after a day of them), a
  development artefact a panel restart clears. Fine on a desktop; it would not
  be on the 2 GB VPS envelope used elsewhere in these projects. Measure with
  `grep -E '^(Rss|Pss|Anonymous)' /proc/<pid>/smaps_rollup`, not RSS alone.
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

## Checking the setup: `pnpm checkup`

Everything that breaks this setup breaks quietly: the panel does not say that
the unit still points at a Node nvm has replaced, that the installed unit is
older than its template (which denies the sandboxed daemon a directory rather
than failing), that a cache directory was moved outside `ReadWritePaths`, or
that RetroArch stopped logging to a file. `pnpm checkup` asks each question once
and prints one line per answer, with the exact fix for anything wrong:

| Area | Checked against |
|---|---|
| Node | `.nvmrc`, resolved in nvm's install tree as `install-service.sh` does |
| Units | each installed unit equals its template rendered today; the daemon's `ExecStart` node exists and matches `.nvmrc`; both services active; the deployed release against `origin/main`; watchdog restarts in the last 24 h |
| Daemon config | `~/.config/ra-hud/env` exists, is mode 600, and passes the same Zod schema as the daemon |
| RetroArch | `network_cmd_enable`, `log_to_file` + `log_verbosity`, `cheevos_enable`; `GET_STATUS` answers when RetroArch runs |
| RetroAchievements | one `API_GetUserSummary` call |
| Directories | state, session log and both caches are writable **and** inside the unit's `ReadWritePaths` |

It changes nothing, and exits 1 when something fails. The verdicts are pure
functions in `src/checkup.ts`, tested in `src/checkup.test.ts`; the script only
gathers facts. It is not called `pnpm doctor` because pnpm 12 has a built-in of
that name, and a built-in wins over a package script.

## Operations

Both units start with the **graphical session**, not at machine boot: user units
need a login unless lingering is enabled, and a panel has nothing to draw on
before then. After logging in there is nothing to launch by hand — start a game
and the HUD appears.

```bash
# prerequisites
sudo pacman -S --needed quickshell
# RetroArch: set network_cmd_enable = "true" (see the security note above)

# deploy what main holds once CI is green; installs the units too (they run
# ~/.local/share/ra-hud/current, never this tree) -- see docs/deployment.md
./scripts/deploy.sh
systemctl --user enable --now ra-hud.service ra-hud-panel.service
./scripts/deploy.sh --rollback      # back to the previous release

# development, with hot reload on both halves, on state of its own (.dev-state/)
pnpm dev                      # tsx watch on the daemon
pnpm dev:panel                # Quickshell reloads QML on save

# the real daemon against a fake RetroAchievements and a fake RetroArch (~10 s)
pnpm test:e2e                 # ~30 s, the files in parallel

# the panel in a given situation, on a made-up game, beside the running daemon
pnpm scenario                 # list: reach, places, degraded, pinned, rare, recap, ...
pnpm scenario record --panel  # write it and run a panel on it; Ctrl+C stops
pnpm scenario recap           # with that panel running: switch it in place

# every scenario captured at the 1080p, 1440p and 4K band widths, compared to
# the approved captures (~70 s; local only) -- see "Visual tests" above
pnpm visual
pnpm visual --update          # approve this run once the captures are right

# the latest sitting in a few lines: unlocks, "à faire maintenant", journal trouble
pnpm session-report           # or: pnpm session-report <session id>

# inspect: the daemon logs one JSON object per line (src/log.ts)
systemctl --user status ra-hud.service
pnpm logs -f                                  # readable, followed
pnpm logs --level warn --since "-24h"         # warnings and errors of the day
pnpm logs --event ra.                         # every RA failure and throttle
journalctl --user -u ra-hud.service -p warning   # journald knows each line's priority
journalctl --user -u ra-hud.service -o cat | jq 'select(.event == "unlock.local")'
cat ~/.local/state/ra-hud/state.json     # slow half: identity, set, library
cat ~/.local/state/ra-hud/live.json      # fast half: RAM-derived rows

# the weekly dependency pull request (npm + actions, one PR): review, merge if CI is green
gh pr list --author app/dependabot

# the session log's weekly copy, read back
ls ~/.local/state/ra-hud/backups/
pnpm checkup                  # "session log backup — …: N sessions, intact"

# confirm the live payload shape after an RA API change
pnpm probe | less

# check the local evaluator against rcheevos, on the game you are playing
pnpm verify:live
```

Production runs the daemon on Node's native TypeScript stripping, so there is
no build step and no `tsx` at runtime; `tsx` is a dev dependency for watch mode
only.
