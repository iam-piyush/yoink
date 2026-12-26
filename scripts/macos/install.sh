#!/usr/bin/env bash
set -euo pipefail

# Yoink macOS bootstrap script (no sudo required)
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND_DIR="$REPO_ROOT/apps/backend"
EXT_DIR="$REPO_ROOT/apps/extension"
WEB_DIR="$REPO_ROOT/apps/web"

echo "==> Checking prerequisites..."
PYTHON_BIN="$(command -v python3.12 || command -v python3 || true)"
if [[ -z "$PYTHON_BIN" ]]; then
  echo "ERROR: Python 3.12+ is required. Install via Homebrew: brew install python@3.12"
  exit 1
fi
PY_VER="$("$PYTHON_BIN" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')"
echo "Using Python $PY_VER ($PYTHON_BIN)"
"$PYTHON_BIN" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)' || {
  echo "ERROR: Python 3.12 or newer is required (found $PY_VER)."
  exit 1
}

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: Node.js 20+ and npm are required. Install via Homebrew: brew install node"
  exit 1
fi

echo "==> Setting up Python virtual environment..."
if [[ ! -d "$BACKEND_DIR/.venv" ]]; then
  "$PYTHON_BIN" -m venv "$BACKEND_DIR/.venv"
fi
"$BACKEND_DIR/.venv/bin/python" -m pip install --upgrade pip
"$BACKEND_DIR/.venv/bin/python" -m pip install -e "$BACKEND_DIR"

echo "==> Building Chrome Extension..."
(cd "$EXT_DIR" && npm install && npm run build)

echo "==> Installing Next.js Dashboard dependencies..."
(cd "$WEB_DIR" && npm install)

echo "==> Running Yoink doctor..."
"$BACKEND_DIR/.venv/bin/yoink" doctor

cat <<EOF

Yoink setup complete!
Next steps:
  1. Start backend:   $BACKEND_DIR/.venv/bin/yoink serve
  2. Start dashboard: cd "$WEB_DIR" && npm run dev
  3. Load extension:  chrome://extensions -> Developer mode -> Load unpacked -> $EXT_DIR/dist
  4. Register Native Messaging host with your Extension ID:
     $REPO_ROOT/scripts/macos/install-native-host.sh <EXTENSION_ID>
EOF
