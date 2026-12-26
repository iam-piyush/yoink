#!/usr/bin/env bash
set -euo pipefail

# Yoink One-Command Setup & Launcher (macOS & Linux, no sudo required)
# Usage:
#   ./start.sh                    Setup (if needed), build, start backend + dashboard
#   ./start.sh --ext-id <ID>      Also register Chrome Native Messaging host for <ID>
#   ./start.sh --rebuild          Force rebuild of extension dist/ and Next.js bundle
#   ./start.sh --no-open          Do not open browser automatically
#   ./start.sh --stop             Stop processes previously started by start.sh

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$REPO_ROOT/apps/backend"
EXT_DIR="$REPO_ROOT/apps/extension"
WEB_DIR="$REPO_ROOT/apps/web"
VENV_DIR="$BACKEND_DIR/.venv"
VENV_PY="$VENV_DIR/bin/python"
YOINK_BIN="$VENV_DIR/bin/yoink"

DATA_DIR="${YOINK_DATA_DIR:-$HOME/.yoink}"
RUN_DIR="$DATA_DIR/run"
LOG_DIR="$DATA_DIR/logs"
BACKEND_PID_FILE="$RUN_DIR/backend.pid"
WEB_PID_FILE="$RUN_DIR/web.pid"
BACKEND_URL="http://127.0.0.1:47620"
WEB_URL="http://127.0.0.1:3000"

EXT_ID=""
REBUILD=0
NO_OPEN="${YOINK_NO_OPEN:-0}"
DO_STOP=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ext-id)
      [[ $# -ge 2 ]] || { echo "ERROR: --ext-id requires a 32-character Chrome Extension ID."; exit 1; }
      EXT_ID="$2"
      shift 2
      ;;
    --rebuild)
      REBUILD=1
      shift
      ;;
    --no-open)
      NO_OPEN=1
      shift
      ;;
    --stop)
      DO_STOP=1
      shift
      ;;
    -h|--help)
      sed -n '4,10p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown flag: $1"
      echo "Run ./start.sh --help for usage."
      exit 1
      ;;
  esac
done

case "$(uname -s)" in
  Darwin) OS_NAME="macos" ;;
  Linux)  OS_NAME="linux" ;;
  *)
    echo "ERROR: Unsupported OS '$(uname -s)'. On Windows, run start.bat."
    exit 1
    ;;
esac

stop_pid_file() {
  local pid_file="$1"
  local label="$2"
  if [[ -f "$pid_file" ]]; then
    local pid
    pid="$(cat "$pid_file" 2>/dev/null || true)"
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      echo "==> Stopping $label (pid $pid)..."
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 20); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.2
      done
      if kill -0 "$pid" 2>/dev/null; then
        kill -9 "$pid" 2>/dev/null || true
      fi
    fi
    rm -f "$pid_file"
  fi
}

if [[ "$DO_STOP" -eq 1 ]]; then
  stop_pid_file "$WEB_PID_FILE" "dashboard"
  stop_pid_file "$BACKEND_PID_FILE" "backend"
  echo "Stopped."
  exit 0
fi

# Validate Extension ID early if supplied
if [[ -n "$EXT_ID" && ! "$EXT_ID" =~ ^[a-p]{32}$ ]]; then
  echo "ERROR: Invalid Chrome Extension ID (expected 32 lowercase characters a-p)."
  exit 1
fi

check_prerequisites() {
  local py_bin
  py_bin="$(command -v python3.12 || command -v python3 || true)"
  if [[ -z "$py_bin" ]]; then
    echo "ERROR: Python 3.12+ is required."
    exit 1
  fi
  "$py_bin" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)' || {
    echo "ERROR: Python 3.12 or newer is required."
    exit 1
  }
  if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    echo "ERROR: Node.js 20+ and npm are required."
    exit 1
  fi
  PYTHON_BIN="$py_bin"
}

check_url_ok() {
  local target_url="$1"
  "$VENV_PY" -c '
import sys, urllib.request
try:
    with urllib.request.urlopen(sys.argv[1], timeout=1.5) as resp:
        raise SystemExit(0 if resp.status < 500 else 1)
except Exception:
    raise SystemExit(1)
' "$target_url"
}

wait_for_url() {
  local target_url="$1"
  local label="$2"
  local timeout_s="${3:-25}"
  local elapsed=0
  while (( elapsed < timeout_s * 5 )); do
    if check_url_ok "$target_url"; then
      return 0
    fi
    sleep 0.2
    elapsed=$((elapsed + 1))
  done
  echo "ERROR: Timed out waiting for $label at $target_url"
  return 1
}

check_prerequisites

mkdir -p "$DATA_DIR" "$RUN_DIR" "$LOG_DIR"
chmod 700 "$DATA_DIR" "$RUN_DIR" "$LOG_DIR"

# 1. Backend Python venv + editable install (idempotent)
if [[ ! -x "$YOINK_BIN" || "$REBUILD" -eq 1 ]]; then
  echo "==> Setting up Python backend..."
  if [[ ! -d "$VENV_DIR" ]]; then
    "$PYTHON_BIN" -m venv "$VENV_DIR"
  fi
  "$VENV_PY" -m pip install --upgrade pip
  "$VENV_PY" -m pip install -e "$BACKEND_DIR"
fi

# 2. Chrome Extension deps + dist/ build (idempotent)
if [[ ! -d "$EXT_DIR/node_modules" ]]; then
  echo "==> Installing extension dependencies..."
  (cd "$EXT_DIR" && npm install)
fi
if [[ ! -f "$EXT_DIR/dist/manifest.json" || "$REBUILD" -eq 1 ]]; then
  echo "==> Building Chrome extension..."
  (cd "$EXT_DIR" && npm run build)
fi

# 3. Dashboard deps + .env.local + production build (idempotent)
if [[ ! -d "$WEB_DIR/node_modules" ]]; then
  echo "==> Installing dashboard dependencies..."
  (cd "$WEB_DIR" && npm install)
fi
if [[ ! -f "$WEB_DIR/.env.local" ]]; then
  (
    umask 077
    printf '%s\n' \
      'NEXT_PUBLIC_YOINK_API_URL=http://127.0.0.1:47620' \
      'NEXT_PUBLIC_YOINK_WS_URL=ws://127.0.0.1:47620/api/v1/events' \
      'YOINK_AUTO_PAIR=true' \
      > "$WEB_DIR/.env.local"
  )
  chmod 600 "$WEB_DIR/.env.local"
  echo "==> Created apps/web/.env.local (loopback auto-pair enabled)"
fi
if [[ ! -f "$WEB_DIR/.next/BUILD_ID" || "$REBUILD" -eq 1 ]]; then
  echo "==> Building Next.js dashboard..."
  (cd "$WEB_DIR" && npm run build)
fi

# 4. Native Messaging Host registration (via existing hardened script)
if [[ -n "$EXT_ID" ]]; then
  echo "==> Registering Native Messaging host for $EXT_ID..."
  "$REPO_ROOT/scripts/$OS_NAME/install-native-host.sh" "$EXT_ID"
else
  HAS_VALID_HOST="$("$YOINK_BIN" doctor --json 2>/dev/null | "$VENV_PY" -c '
import json, sys
try:
    data = json.load(sys.stdin)
    manifests = data.get("native_manifests") or []
    print("1" if any(m.get("valid") for m in manifests) else "0")
except Exception:
    print("0")
' || echo "0")"

  if [[ "$HAS_VALID_HOST" != "1" ]]; then
    echo ""
    echo "==> Chrome extension setup (one-time manual Chrome step):"
    echo "    1. Open chrome://extensions -> enable Developer mode"
    echo "    2. Click Load unpacked -> select: $EXT_DIR/dist"
    echo "    3. Copy the 32-character Extension ID"
    if [[ -t 0 ]]; then
      read -r -p "    Paste Extension ID to register Native Host now (Enter to skip): " INPUT_ID || true
      INPUT_ID="${INPUT_ID// /}"
      if [[ -n "$INPUT_ID" ]]; then
        if [[ "$INPUT_ID" =~ ^[a-p]{32}$ ]]; then
          "$REPO_ROOT/scripts/$OS_NAME/install-native-host.sh" "$INPUT_ID"
        else
          echo "    WARNING: Invalid Extension ID format; skipping Native Host registration."
        fi
      fi
    else
      echo "    Then run: ./start.sh --ext-id <EXTENSION_ID>"
    fi
    echo ""
  fi
fi

# Track only PIDs spawned by this invocation for clean Ctrl+C shutdown.
SPAWNED_BACKEND_PID=""
SPAWNED_WEB_PID=""

cleanup() {
  local exit_code=$?
  trap - INT TERM EXIT
  if [[ -n "$SPAWNED_WEB_PID" ]]; then
    kill "$SPAWNED_WEB_PID" 2>/dev/null || true
    rm -f "$WEB_PID_FILE"
  fi
  if [[ -n "$SPAWNED_BACKEND_PID" ]]; then
    kill "$SPAWNED_BACKEND_PID" 2>/dev/null || true
    rm -f "$BACKEND_PID_FILE"
  fi
  exit "$exit_code"
}
trap cleanup INT TERM EXIT

# 5. Start backend if not already healthy on 127.0.0.1:47620
if check_url_ok "$BACKEND_URL/api/v1/health"; then
  echo "==> Backend already running at $BACKEND_URL"
else
  echo "==> Starting Yoink backend ($BACKEND_URL)..."
  "$YOINK_BIN" serve >"$LOG_DIR/backend.log" 2>&1 &
  SPAWNED_BACKEND_PID=$!
  printf '%s\n' "$SPAWNED_BACKEND_PID" > "$BACKEND_PID_FILE"
  chmod 600 "$BACKEND_PID_FILE"
  wait_for_url "$BACKEND_URL/api/v1/health" "backend" 25 || {
    echo "Last backend log lines:"
    tail -n 20 "$LOG_DIR/backend.log" || true
    exit 1
  }
fi

# 6. Start Next.js dashboard if not already responding on 127.0.0.1:3000
if check_url_ok "$WEB_URL"; then
  echo "==> Dashboard already running at $WEB_URL"
else
  echo "==> Starting Next.js dashboard ($WEB_URL)..."
  (cd "$WEB_DIR" && exec "$WEB_DIR/node_modules/.bin/next" start -H 127.0.0.1 -p 3000) >"$LOG_DIR/web.log" 2>&1 &
  SPAWNED_WEB_PID=$!
  printf '%s\n' "$SPAWNED_WEB_PID" > "$WEB_PID_FILE"
  chmod 600 "$WEB_PID_FILE"
  wait_for_url "$WEB_URL" "dashboard" 25 || {
    echo "Last dashboard log lines:"
    tail -n 20 "$LOG_DIR/web.log" || true
    exit 1
  }
fi

echo ""
echo "Yoink is ready:"
echo "  Dashboard: $WEB_URL"
echo "  Backend:   $BACKEND_URL"
echo "  Extension: $EXT_DIR/dist"
echo "  Logs:      $LOG_DIR"

if [[ "$NO_OPEN" != "1" ]]; then
  if [[ "$OS_NAME" == "macos" ]] && command -v open >/dev/null 2>&1; then
    open "$WEB_URL" >/dev/null 2>&1 || true
  elif [[ "$OS_NAME" == "linux" ]] && command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$WEB_URL" >/dev/null 2>&1 || true
  fi
fi

# Keep foreground alive only if this script launched at least one process.
if [[ -n "$SPAWNED_BACKEND_PID" || -n "$SPAWNED_WEB_PID" ]]; then
  echo ""
  echo "Press Ctrl+C to stop Yoink."
  while true; do
    if [[ -n "$SPAWNED_BACKEND_PID" ]] && ! kill -0 "$SPAWNED_BACKEND_PID" 2>/dev/null; then
      echo "Backend exited unexpectedly. Check $LOG_DIR/backend.log"
      exit 1
    fi
    if [[ -n "$SPAWNED_WEB_PID" ]] && ! kill -0 "$SPAWNED_WEB_PID" 2>/dev/null; then
      echo "Dashboard exited unexpectedly. Check $LOG_DIR/web.log"
      exit 1
    fi
    sleep 1
  done
fi
