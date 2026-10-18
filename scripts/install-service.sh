#!/usr/bin/env bash
# Generate and install the systemd --user units.
#
# The node binary is resolved at install time rather than hardcoded: it comes
# from nvm here, so its path carries the version number and would break on every
# Node upgrade. Re-run this script after upgrading Node.
set -euo pipefail

PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
ENV_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/ra-hud/env"

# The Node .nvmrc pins, looked up in nvm's install tree, so the unit gets the
# same Node whichever directory or shell this runs from. Taking `node` off PATH
# alone froze whatever version the calling shell happened to have active.
resolve_node() {
  local spec dir match
  spec="$(tr -d '[:space:]' < "$PROJECT/.nvmrc" 2>/dev/null || true)"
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
      "$PROJECT/systemd/$unit.service.in" > "$UNIT_DIR/$unit.service"
  echo "wrote $UNIT_DIR/$unit.service"
done

systemctl --user daemon-reload
echo
echo "Enable with:"
echo "  systemctl --user enable --now ra-hud.service"
echo "  systemctl --user enable --now ra-hud-panel.service"
