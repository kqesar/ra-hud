#!/usr/bin/env bash
# Generate and install the systemd --user units.
#
# The node binary is resolved at install time rather than hardcoded: it comes
# from nvm here, so its path carries the version number and would break on every
# Node upgrade. Re-run this script after upgrading Node.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# What the units run: the deployed release, never this working tree. See
# scripts/deploy.sh -- `current` is swapped atomically on each deploy, so the
# units name it and stay the same from one deploy to the next.
PROJECT="${XDG_DATA_HOME:-$HOME/.local/share}/ra-hud/current"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
ENV_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/ra-hud/env"

# The Node .nvmrc pins, looked up in nvm's install tree, so the unit gets the
# same Node whichever directory or shell this runs from. Taking `node` off PATH
# alone froze whatever version the calling shell happened to have active.
resolve_node() {
  local spec dir match
  spec="$(tr -d '[:space:]' < "$PROJECT/.nvmrc" 2>/dev/null || tr -d '[:space:]' < "$REPO/.nvmrc" 2>/dev/null || true)"
  spec="${spec#v}"
  dir="${NVM_DIR:-$HOME/.nvm}/versions/node"
  if [[ -n "$spec" && -d "$dir" ]]; then
    match="$(ls -1 "$dir" | grep -E "^v${spec//./\\.}(\.|$)" | sort -V | tail -n 1 || true)"
    if [[ -n "$match" && -x "$dir/$match/bin/node" ]]; then
      echo "$dir/$match/bin/node"
      return
    fi
    echo "Warning: .nvmrc asks for Node $spec, which nvm has not installed; using node from PATH." >&2
  fi
  command -v node
}

NODE="$(resolve_node)"
QS="$(command -v qs)"

[[ -x "$NODE" ]] || { echo "node not found in PATH" >&2; exit 1; }
[[ -x "$QS" ]] || { echo "qs (quickshell) not found in PATH" >&2; exit 1; }

if [[ ! -e "$PROJECT/src/main.ts" ]]; then
  echo "Nothing deployed at $PROJECT yet: run ./scripts/deploy.sh, which installs the units." >&2
  exit 1
fi

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing $ENV_FILE. Copy .env.example there and chmod 600 it." >&2
  exit 1
fi

if [[ "$(stat -c '%a' "$ENV_FILE")" != "600" ]]; then
  echo "Warning: $ENV_FILE is not mode 600 - it holds your RA web API key." >&2
fi

mkdir -p "$UNIT_DIR"
for unit in ra-hud ra-hud-panel; do
  sed -e "s|@PROJECT@|$PROJECT|g" \
      -e "s|@NODE@|$NODE|g" \
      -e "s|@QS@|$QS|g" \
      "$REPO/systemd/$unit.service.in" > "$UNIT_DIR/$unit.service"
  echo "wrote $UNIT_DIR/$unit.service"
done

systemctl --user daemon-reload
echo
echo "Enable with:"
echo "  systemctl --user enable --now ra-hud.service"
echo "  systemctl --user enable --now ra-hud-panel.service"
