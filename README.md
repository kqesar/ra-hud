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

The panel appears only while a game is actually loaded — not in the RetroArch
menus — and RetroArch keeps exclusive fullscreen throughout.

## Requirements

- KDE Plasma / Wayland (validated on KWin 6.7.4)
- `quickshell` (`sudo pacman -S quickshell`)
- Node 24 LTS
- A RetroAchievements account and web API key
- RetroArch with `network_cmd_enable = "true"` (recommended — see
  [docs/architecture.md](docs/architecture.md#retroarchs-command-interface-is-unauthenticated-and-world-reachable)
  for the security trade-off)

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

./scripts/install-service.sh
systemctl --user enable --now ra-hud.service ra-hud-panel.service
```

## Development

```bash
pnpm dev                # daemon, tsx watch
qs -p shell/shell.qml   # panel, hot-reloads QML on save
pnpm probe              # dump the raw API payload
pnpm typecheck
pnpm test               # title-matching unit tests
```

The panel reads a single JSON file, so it can be developed with no network and
no credentials by hand-editing `~/.local/state/ra-hud/state.json`.

## Documentation

[docs/architecture.md](docs/architecture.md) — data flow, the state contract,
detection mechanisms, polling policy, security, and the layer-shell rationale.
