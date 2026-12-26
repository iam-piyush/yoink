#!/usr/bin/env bash
set -euo pipefail

# Register Yoink Chrome Native Messaging host on macOS (user-level, no sudo).
if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <CHROME_EXTENSION_ID>"
  echo "Find the 32-character Extension ID in chrome://extensions after loading apps/extension/dist."
  exit 1
fi

EXT_ID="$1"
if [[ ! "$EXT_ID" =~ ^[a-p]{32}$ ]]; then
  echo "ERROR: Invalid Chrome Extension ID format (expected 32 lowercase characters a-p)."
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PYTHON_VENV="$REPO_ROOT/apps/backend/.venv/bin/python"
if [[ ! -x "$PYTHON_VENV" ]]; then
  echo "ERROR: Backend venv not found at $PYTHON_VENV. Run scripts/macos/install.sh first."
  exit 1
fi

DATA_DIR="${YOINK_DATA_DIR:-$HOME/.yoink}"
mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR"

WRAPPER="$DATA_DIR/native-host-launcher.sh"
# Safely shell-quote paths via printf %q to prevent command injection from special path chars.
{
  printf '#!/usr/bin/env bash\n'
  printf 'export YOINK_DATA_DIR=%q\n' "$DATA_DIR"
  printf 'exec %q -m yoink.native_host "$@"\n' "$PYTHON_VENV"
} > "$WRAPPER"
chmod 700 "$WRAPPER"

HOST_NAME="com.yoink.native_host"
MANIFEST_CONTENT="$(
  WRAPPER_PATH="$WRAPPER" EXT_ID_VAL="$EXT_ID" HOST_NAME_VAL="$HOST_NAME" \
    "$PYTHON_VENV" -c '
import json, os
ext_id = os.environ["EXT_ID_VAL"]
print(json.dumps({
    "name": os.environ["HOST_NAME_VAL"],
    "description": "Yoink Local Download Manager Native Messaging Host",
    "path": os.environ["WRAPPER_PATH"],
    "type": "stdio",
    "allowed_origins": [f"chrome-extension://{ext_id}/"],
}, indent=2))
'
)"

BROWSER_DIRS=(
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
)

INSTALLED=0
for DIR in "${BROWSER_DIRS[@]}"; do
  PARENT="$(dirname "$DIR")"
  if [[ -d "$PARENT" ]]; then
    mkdir -p "$DIR"
    TARGET="$DIR/$HOST_NAME.json"
    if [[ -f "$TARGET" ]]; then
      echo "Updating existing Yoink manifest: $TARGET"
    else
      echo "Installing Yoink manifest: $TARGET"
    fi
    printf '%s\n' "$MANIFEST_CONTENT" > "$TARGET"
    chmod 600 "$TARGET"
    INSTALLED=$((INSTALLED + 1))
  fi
done

if [[ $INSTALLED -eq 0 ]]; then
  echo "WARNING: No supported browser profile directory found; writing Chrome default directory."
  DIR="${BROWSER_DIRS[0]}"
  mkdir -p "$DIR"
  printf '%s\n' "$MANIFEST_CONTENT" > "$DIR/$HOST_NAME.json"
  chmod 600 "$DIR/$HOST_NAME.json"
fi

echo "Native Messaging host registered for extension ID: $EXT_ID"
echo "Restart your browser if the extension does not immediately detect the host."
