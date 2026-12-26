#!/usr/bin/env bash
set -euo pipefail

HOST_NAME="com.yoink.native_host"
DATA_DIR="${YOINK_DATA_DIR:-$HOME/.yoink}"

BROWSER_DIRS=(
  "$HOME/.config/google-chrome/NativeMessagingHosts"
  "$HOME/.config/chromium/NativeMessagingHosts"
  "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/.config/microsoft-edge/NativeMessagingHosts"
)

for DIR in "${BROWSER_DIRS[@]}"; do
  TARGET="$DIR/$HOST_NAME.json"
  if [[ -f "$TARGET" ]]; then
    rm -f "$TARGET"
    echo "Removed $TARGET"
  fi
done

rm -f "$DATA_DIR/native-host-launcher.sh"
echo "Yoink Native Messaging host uninstalled. User downloads and SQLite DB were preserved."
