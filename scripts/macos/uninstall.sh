#!/usr/bin/env bash
set -euo pipefail

HOST_NAME="com.yoink.native_host"
DATA_DIR="${YOINK_DATA_DIR:-$HOME/.yoink}"

BROWSER_DIRS=(
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
)

for DIR in "${BROWSER_DIRS[@]}"; do
  TARGET="$DIR/$HOST_NAME.json"
  if [[ -f "$TARGET" ]]; then
    rm -f "$TARGET"
    echo "Removed $TARGET"
  fi
done

if [[ -f "$DATA_DIR/native-host-launcher.sh" ]]; then
  rm -f "$DATA_DIR/native-host-launcher.sh"
  echo "Removed $DATA_DIR/native-host-launcher.sh"
fi

echo "Yoink Native Messaging host uninstalled. User downloads and SQLite DB were preserved."
