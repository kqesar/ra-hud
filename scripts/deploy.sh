#!/usr/bin/env bash
# Deploy the current commit to the services, or roll back to the previous one.
#
#   ./scripts/deploy.sh             deploy HEAD (clean, = origin/main, CI green)
#   ./scripts/deploy.sh --rollback  point back to the previous release
#
# The services used to run straight from this working tree: switching branch,
# or saving a QML file, changed the panel in the middle of a game (Quickshell
# hot-reloads what it loaded). They now run from an immutable copy:
#
#   ~/.local/share/ra-hud/releases/<date>-<sha>/   one per deploy, never edited
#   ~/.local/share/ra-hud/current -> releases/…    what the units run
#
# `current` is swapped atomically (a new link renamed over the old one), so the
# services never see a half-written tree, and rolling back is pointing it back.
# The units name `current`, never a release, so they do not change per deploy.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/ra-hud"
RELEASES="$ROOT/releases"
CURRENT="$ROOT/current"
KEEP=5
UNITS=(ra-hud.service ra-hud-panel.service)

die() { echo "deploy: $*" >&2; exit 1; }

# Point `current` at a release, atomically: rename(2) replaces the link in one step.
switch_to() {
  ln -sfn "$1" "$ROOT/current.next"
  mv -Tf "$ROOT/current.next" "$CURRENT"
}

# The daemon is Type=notify: `restart` returns once it has said READY=1 (a
# first tick has run), or fails after TimeoutStartSec. The panel is a plain
# process that says nothing, so it still gets a moment to fall over.
restart_and_check() {
  systemctl --user restart "${UNITS[@]}" || return 1
  sleep 2
  for unit in "${UNITS[@]}"; do
    systemctl --user is-active --quiet "$unit" || return 1
  done
}

if [[ "${1:-}" == "--rollback" ]]; then
  [[ -L "$CURRENT" ]] || die "nothing deployed yet"
  active="$(basename "$(readlink "$CURRENT")")"
  previous="$(ls -1 "$RELEASES" | sort | grep -B1 -x "$active" | head -n 1)"
  [[ -n "$previous" && "$previous" != "$active" ]] || die "no release before $active"
  switch_to "releases/$previous"
  restart_and_check || die "rolled back to $previous, but a service did not come up: journalctl --user -u ra-hud"
  echo "rolled back: $active -> $previous"
  exit 0
fi

cd "$REPO"
git fetch --quiet origin
[[ -z "$(git status --porcelain)" ]] || die "the working tree has uncommitted changes"
sha="$(git rev-parse HEAD)"
[[ "$sha" == "$(git rev-parse origin/main)" ]] || die "HEAD is not origin/main; deploy what main holds"

# Only what CI has passed: typecheck, unit tests, daemon integration tests.
ci="$(gh run list --commit "$sha" --workflow ci --json conclusion --jq '.[0].conclusion' 2>/dev/null || true)"
[[ "$ci" == "success" ]] || die "CI for ${sha:0:7} is '${ci:-missing}', not success; wait for it or fix it"

release="$(date +%Y%m%d-%H%M%S)-${sha:0:7}"
mkdir -p "$RELEASES/$release"
git archive "$sha" | tar -x -C "$RELEASES/$release"
echo "$sha" > "$RELEASES/$release/REVISION"
# Runtime dependencies only: the daemon runs on Node's own type stripping.
# Not made read-only: node_modules are hard links into pnpm's store, and a
# chmod there would change the store's own files. Nothing writes here anyway.
(cd "$RELEASES/$release" && pnpm install --prod --frozen-lockfile --silent)

previous="$( [[ -L "$CURRENT" ]] && readlink "$CURRENT" || true )"
switch_to "releases/$release"
# Units name `current`; re-rendering keeps them right after a Node upgrade too.
"$REPO/scripts/install-service.sh" >/dev/null

if ! restart_and_check; then
  if [[ -n "$previous" ]]; then
    switch_to "$previous"
    restart_and_check || true
    die "$release did not come up; rolled back to $(basename "$previous")"
  fi
  die "$release did not come up: journalctl --user -u ra-hud"
fi
echo "deployed $release"

# Keep the newest few, never the one running.
ls -1 "$RELEASES" | sort | head -n -"$KEEP" | while read -r old; do
  [[ "releases/$old" == "$(readlink "$CURRENT")" ]] && continue
  rm -rf "${RELEASES:?}/$old"
done
