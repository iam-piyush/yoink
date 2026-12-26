#!/usr/bin/env bash
set -euo pipefail

# Yoink Linux bootstrap script (no sudo required)
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND_DIR="$REPO_ROOT/apps/backend"
EXT_DIR="$REPO_ROOT/apps/extension"
WEB_DIR="$REPO_ROOT/apps/web"

PYTHON_BIN="$(command -v python3.12 || command -v python3 || true)"
if [[ -z "$PYTHON_BIN" ]]; then
  echo "ERROR: Python 3.12+ is required."
  exit 1
fi
PY_VER="$("$PYTHON_BIN" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')"
"$PYTHON_BIN" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)' || {
  echo "ERROR: Python 3.12 or newer is required (found $PY_VER)."
  exit 1
}
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: Node.js 20+ and npm are required."
  exit 1
fi

if [[ ! -d "$BACKEND_DIR/.venv" ]]; then
  "$PYTHON_BIN" -m venv "$BACKEND_DIR/.venv"
fi
"$BACKEND_DIR/.venv/bin/python" -m pip install --upgrade pip
"$BACKEND_DIR/.venv/bin/python" -m pip install -e "$BACKEND_DIR"

(cd "$EXT_DIR" && npm install && npm run build)
(cd "$WEB_DIR" && npm install)

"$BACKEND_DIR/.venv/bin/yoink" doctor
echo "Setup complete! Register native host with: $REPO_ROOT/scripts/linux/install-native-host.sh <EXTENSION_ID>"
