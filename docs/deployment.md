# Deployment

Part of the [architecture docs](README.md): how the code in this repository
becomes what the services run, and how to go back.

## Why the services do not run from the working tree

They used to: the units ran `src/main.ts` and `shell/shell.qml` straight from
the project directory. Development and the panel on screen were then the same
files. Switching branch, or saving a QML file -- Quickshell hot-reloads what it
loaded -- changed the panel in the middle of a game; on 2026-10-18 a schema bump
reached the running panel before the daemon was restarted, and the panel
refused every state file in between.

The services now run an **immutable copy** of a commit CI has passed, and the
working tree is free to be broken.

```mermaid
flowchart LR
  dev[working tree<br/>pnpm dev / dev:panel<br/>state in .dev-state/] -->|git push| main[origin/main]
  main -->|CI: typecheck, unit, e2e| ci{green?}
  ci -->|yes| deploy[scripts/deploy.sh]
  deploy -->|git archive + pnpm install --prod| rel[releases/date-sha/]
  rel -->|rename over current| cur[current -> releases/…]
  cur --> units[ra-hud.service<br/>ra-hud-panel.service]
  deploy -->|services down after restart| back[switch back to the previous release]
```

## Layout

```
~/.local/share/ra-hud/
  releases/20261018-201500-ac5435e/   one per deploy, never written to again
  releases/…                          the five newest are kept
  current -> releases/20261018-…      what the units run
```

The units (`systemd/*.service.in`, rendered by `scripts/install-service.sh`)
name `current`, never a release, so a deploy does not touch them. Each release
carries a `REVISION` file with its commit, which `pnpm checkup` compares with
`origin/main` ("deployed release").

## Deploying

```bash
pnpm deploy            # ./scripts/deploy.sh
```

It refuses unless the working tree is clean, HEAD is `origin/main`, and CI
passed on that exact commit (`gh run list --commit`). Then it:

1. extracts the commit with `git archive` into a new release directory and runs
   `pnpm install --prod --frozen-lockfile` there: only `zod`, since the daemon
   runs on Node's own type stripping;
2. switches `current` **atomically**: a new link is written beside it and
   renamed over it, and `rename(2)` replaces it in one step, so a service
   starting at that instant sees the old release or the new one, never a mix;
3. re-renders the units (idempotent; also what picks up a Node upgrade);
4. restarts both services. The daemon is `Type=notify`: `systemctl restart`
   returns only once it has said `READY=1`, after a first full tick, or fails
   after `TimeoutStartSec=60` (see *Readiness and the watchdog* in
   [operations](operations.md)). The panel says nothing of the kind, so it gets
   two seconds to fall over before both are checked active. If either is not, it
   switches back to the previous release and restarts again on that;
5. prunes the releases beyond the five newest, never the one running.

The release directory is not made read-only: its `node_modules` are hard links
into pnpm's store, and changing their mode would change the store's own files.
Nothing writes there, by convention.

## Rolling back

```bash
./scripts/deploy.sh --rollback
```

Points `current` at the release before the running one and restarts. It is the
same atomic switch, and needs no network and no build.

## Developing

```bash
pnpm dev               # the daemon, tsx watch, state in ./.dev-state
pnpm dev:panel         # a panel on that state
pnpm scenario <name> --panel   # a panel on a made-up game, no daemon needed
```

`pnpm dev` and `pnpm dev:panel` set `XDG_STATE_HOME` to `./.dev-state`
(gitignored): their state file, session log and preferences are their own, and
the instance lock -- keyed on the state path -- lets the dev daemon run beside
the deployed one. Both read the same RetroArch and spend from the same
RetroAchievements budget, so stop the service for long sessions of daemon work.

## The dashboard shortcut

`qs` keeps the configuration path exactly as given, symlinks included
(verified: `qs ipc -p …/current/shell/shell.qml` reaches a panel started with
that path; the release's own path does not). The KDE launcher therefore names
`current` and survives every deploy; switching it from the working tree needed
the launcher re-registered once, see *The KDE shortcut* in [panel](panel.md).

Verified on the real machine, 2026-10-18: a deploy, a second deploy, a
rollback to the first, a redeploy -- the services up after each, `pnpm checkup`
green ("deployed release — 68e2453"), the shortcut opening the dashboard.

## Supply chain

What runs is only as trustworthy as what it was built from. Four layers, from
the cheapest:

| Layer | What it catches | Where |
| :-- | :-- | :-- |
| Lockfile, `--frozen-lockfile` | a dependency changing under a build | CI, `deploy.sh` |
| `pnpm audit signatures` | a package not signed by the registry it came from | CI |
| `pnpm audit --audit-level high` | a known high or critical vulnerability | CI (registry errors do not fail it) |
| Dependabot alerts and security updates | an advisory published after the last build | GitHub, enabled 2026-10-18 |

The weekly grouped pull request (`.github/dependabot.yml`) keeps versions
current; the security updates open a pull request of their own as soon as an
advisory concerns a dependency, without waiting for the week. Both were checked
through the API (`vulnerability-alerts` → 204, `automated-security-fixes` →
enabled). Actions are pinned by commit SHA and moved by Dependabot.

A manual check worth keeping for any dependency bump with a notable change:
`pnpm view <pkg>@<version> --json` shows its SLSA provenance and registry
signatures; zod 4.6.7 and tsx 4.23.15 were checked that way before being merged.
