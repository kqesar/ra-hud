# ra-hud

A persistent RetroAchievements panel drawn in the black pillarbox bars beside a
4:3 game, on KDE Plasma / Wayland.

RetroArch shows achievement unlocks as toasts that fade, and never displays the
rich presence string it computes — it only uploads it. `ra-hud` reads that data
back from the RetroAchievements web API and keeps it on screen: current game,
rich presence, progress, the latest unlock, and a filterable, sortable list of
the achievements you are still missing — plus RA's per-console progression
breakdown and your site rank. Every row links to its RA page, and the filter and
sort choices persist across restarts.

It also warns about one-shot achievements you have probably walked past: RA
publishes how long the median player takes to unlock each achievement, which is
enough to place you on that clock and flag the missables most players already had
by the point you have reached. It is a pace estimate, not proof the run has lost
them, and the panel says so — see
[docs/radars.md](docs/radars.md#the-missable-radar).

It keeps a local memory of the sitting, which neither `state.json` nor
RetroAchievements does: how many times you have attempted a leaderboard tonight,
your best and median of the evening as a sparkline next to the running clock, and
what the session has earned so far. It lives in a SQLite file at
`~/.local/state/ra-hud/history.db`, holds no secret, and is written entirely from
signals the daemon already receives — see
[docs/history.md](docs/history.md#local-session-memory).

It also answers the question the missable radar cannot: **what can I do here?**
Walk into a dungeon and the panel lists the achievements that set ties to that
room — missables first, then the critical path, then the commonest ones — under
the set author's own name for the place, with how many of that room's
achievements you already have. The same labels run through the rest of the
panel: missables you have probably walked past say where, and the list can be
filtered to the room you are in or sorted dungeon by dungeon. It works that out
from the set itself,
with no per-game configuration, and reads no memory the panel was not already
reading. When it cannot identify where you are, it says nothing rather than
guessing — see
[docs/radars.md](docs/radars.md#what-is-playable-here).

An optional proximity radar adds to that same block the achievements you are
one condition away from, wherever they are bound, by compiling every trigger in
the set rather than only the ones RetroArch draws a challenge indicator for —
and it says what the missing condition *is*,
in the set author's own words ("Bombs possessed ↑"), by resolving the addresses
against RetroAchievements' code notes. A condition it cannot name is not shown at
all. It is off by default (`RA_PROXIMITY`) while its noise filters are tuned
against real sessions — see
[docs/radars.md](docs/radars.md#the-proximity-radar).

The trigger engine reads pointer chains (`AddAddress`), which decides whether a
set is visible at all rather than merely well covered: measured across eleven
sets, Metal Gear Solid uses one in **all 112** of its achievements while seven
other sets use none. `pnpm coverage <gameId>` reports how much of any set this
engine can read, and why the rest is refused — 99.9 % of that eleven-set sample.

The panel appears only while a game is actually loaded — not in the RetroArch
menus — and RetroArch keeps exclusive fullscreen throughout. It also stays hidden,
at no API cost, when RetroAchievements has nothing for the game: a randomizer
seed, a hack or any ROM RA does not know, a set with no achievement, or
achievements switched off in RetroArch — see
[docs/detection.md](docs/detection.md#content-retroachievements-has-nothing-for).

Unlocks show up as they happen rather than on the next poll: an unlock is
computed locally by RetroArch, so `ra-hud` follows RetroArch's own log and paints
it immediately, then reconciles against the RA servers. Turn that off and it
falls back to a cheap 15-second counter poll — see
[docs/log-tap.md](docs/log-tap.md#instant-unlocks-reading-retroarchs-log).

An on-demand dashboard window, opened from the bar or bound to a keyboard
shortcut over Quickshell's IPC, carries what the bars have no room for: every
missing achievement grouped by place with its description, every leaderboard
with your rank, and the game evening by evening — see
[docs/panel.md](docs/panel.md#the-dashboard).

## Requirements

- KDE Plasma / Wayland (validated on KWin 6.7.4)
- `quickshell` (`sudo pacman -S quickshell`)
- Node 26, pinned by `.nvmrc` — adopted on 2026-10-18 while still *Current*,
  ten days before it became LTS (2026-10-28)
- pnpm 12, installed standalone ([get.pnpm.io](https://pnpm.io/installation)):
  Node no longer ships Corepack from 25.0.0. Whatever pnpm is installed
  switches itself to the version `package.json` pins, and `pnpm-lock.yaml`
  records that version's checksum
- A RetroAchievements account and web API key
- RetroArch with `network_cmd_enable = "true"` (recommended — see
  [docs/operations.md](docs/operations.md#retroarchs-command-interface-is-unauthenticated-and-world-reachable)
  for the security trade-off)
- For instant unlocks, a game shown seconds sooner after load, and the panel
  hidden on ROMs RA does not know (optional): `log_to_file = "true"` and
  `log_verbosity = "true"` in RetroArch's *Settings → Logging*. Set these through
  the menu — RetroArch rewrites its config on exit and overwrites edits made
  while it runs.

## Setup

```bash
pnpm install

# daemon config, holds the API key
mkdir -p ~/.config/ra-hud
cp .env.example ~/.config/ra-hud/env
chmod 600 ~/.config/ra-hud/env
$EDITOR ~/.config/ra-hud/env          # set RA_USERNAME and RA_API_KEY

# panel config, no secret; pin the HUD to the screen RetroArch uses
cp .env.panel.example ~/.config/ra-hud/panel.env
kscreen-doctor -o                      # find the output name

./scripts/deploy.sh                    # needs CI green on origin/main; installs the units
systemctl --user enable --now ra-hud.service ra-hud-panel.service
```

The services run a deployed copy (`~/.local/share/ra-hud/current`), never this
working tree; `./scripts/deploy.sh --rollback` goes back one release. See
[docs/deployment.md](docs/deployment.md). Re-run `./scripts/deploy.sh` (which
re-renders the units) after upgrading Node **and after any change to
`systemd/*.service.in`**. It takes Node from `.nvmrc`, looked up in
nvm's install tree, so it installs the same Node from any directory or shell. The units are sandboxed with
`ProtectHome=read-only` and an explicit `ReadWritePaths`, so a stale installed
unit does not fail loudly — it silently denies the daemon a directory it expects
to write, such as its on-disk caches.

## Development

```bash
pnpm dev                # daemon, tsx watch, state of its own in .dev-state/
pnpm dev:panel          # panel on that state, hot-reloads QML on save
pnpm probe              # dump the raw API payload
pnpm checkup            # is this machine set up right? one line per check, with the fix
pnpm typecheck
pnpm test               # unit tests: parsers, triggers, aggregates, state contract, panel logic
pnpm test:e2e           # the real daemon against a fake RA and a fake RetroArch (~10 s)
```

CI (`.github/workflows/ci.yml`) runs the typecheck and the unit tests on every
push, on the Node version `.nvmrc` pins and the pnpm version `package.json` pins.
Dependabot (`.github/dependabot.yml`) opens one pull request a week that brings
every npm dependency and every pinned action up to date at once; the Node
runtime itself stays a manual, LTS-aware decision.

The panel reads two JSON files, so it can be developed with no network, no
credentials and no RetroArch. `pnpm scenario` lists situations on a made-up game
-- within reach, places, degraded, pinned, a rare unlock, the recap, a record,
large numbers, subsets, the achievement of the week -- and `pnpm scenario <name>
--panel` shows one. It writes to a directory of its own (`$XDG_RUNTIME_DIR/ra-hud-scenario`)
and points the panel's `XDG_STATE_HOME` there, so the daemon keeps running and
your filters and pins are left alone. A new situation is a JSON file in
`src/fixtures/scenarios/`, laid over the base in `src/scenario.ts`;
`src/scenario.test.ts` rejects a misspelt field.

The panel's own rules -- typography, sorts, grouping -- live in
`shell/logic/*.mjs` and are faster to work on through their tests:
`node --test --watch 'shell/logic/*.test.mjs'`.

The session log is a plain SQLite file, so `sqlite3
~/.local/state/ra-hud/history.db` answers questions the panel does not ask.

## Documentation

[docs/README.md](docs/README.md) — the overview: why this exists, data flow,
cadences and components, with an index to one file per subject (detection,
the log tap, emulated RAM, the radars, the session log, the state contract,
polling, the panel, operations).
