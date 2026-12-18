#!/usr/bin/env bash
# OpenOCD Studio starter (Linux/macOS/Git Bash): the OpenOCD debugger GUI in its own window.
#
#   ./starter.sh             install deps if needed, build if needed, launch the Electron app
#   ./starter.sh --check     install deps + build only, do not launch
#   ./starter.sh --browser   run the bundled server and open the page in a browser (no Electron window)
#   ./starter.sh --rebuild   force `npm run build` before launching
#
# --browser runs the same server the embeddyn Lab embeds (dist-electron/server.mjs); it listens on
# OPENOCD_GUI_PORT (default 4500) and serves dist/.
set -euo pipefail
cd "$(dirname "$0")"

MODE="run"
REBUILD=0
PORT="${OPENOCD_GUI_PORT:-4500}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --check) MODE="check"; shift ;;
    --browser) MODE="browser"; shift ;;
    --rebuild) REBUILD=1; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

step() { printf '\n== %s ==\n' "$1"; }
have() { command -v "$1" >/dev/null 2>&1; }
die() { echo "error: $*" >&2; exit 1; }

case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) IS_WIN=1 ;; *) IS_WIN=0 ;; esac

step "Checking Node.js"
major=""
if have node; then major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"; fi
if [ -z "$major" ] || [ "$major" -lt 20 ]; then
  die "Node.js 20+ not found - install it from https://nodejs.org and run ./starter.sh again"
fi
echo "node $(node --version), npm $(npm --version)"

step "Installing dependencies"
if [ ! -d node_modules ] || [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm ci
else
  echo "dependencies up to date"
fi

step "Building"
need_build="$REBUILD"
for f in dist/index.html dist-electron/server.mjs dist-electron/main.cjs; do
  [ -f "$f" ] || need_build=1
done
if [ "$need_build" = 1 ]; then
  npm run build
else
  echo "build artifacts present (use --rebuild to force)"
fi

if [ "$MODE" = "check" ]; then
  echo
  echo "Check complete - run ./starter.sh to open OpenOCD Studio."
  exit 0
fi

if [ "$MODE" = "browser" ]; then
  step "Starting the server"
  OPENOCD_GUI_PORT="$PORT" node dist-electron/server.mjs &
  server_pid=$!
  trap 'kill "$server_pid" 2>/dev/null || true' EXIT INT TERM
  ok=""
  for _ in $(seq 1 60); do
    if node -e "fetch('http://127.0.0.1:$PORT/api/health').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
      ok=1; break
    fi
    kill -0 "$server_pid" 2>/dev/null || die "server exited - see output above"
    sleep 0.5
  done
  [ -n "$ok" ] || die "server did not answer on port $PORT"
  url="http://127.0.0.1:$PORT/"
  echo "OpenOCD Studio: $url"
  if have xdg-open; then xdg-open "$url" >/dev/null 2>&1 &
  elif have open; then open "$url" >/dev/null 2>&1 &
  elif [ "$IS_WIN" = 1 ]; then
    (cmd //c start "" "$url" >/dev/null 2>&1 || explorer.exe "$url" >/dev/null 2>&1) &
  fi
  wait "$server_pid"
  exit 0
fi

step "Starting OpenOCD Studio"
electron_bin="node_modules/electron/dist/electron"
[ "$IS_WIN" = 1 ] && electron_bin="$electron_bin.exe"
if [ ! -x "$electron_bin" ]; then
  echo "Electron binary missing - rebuilding the electron package..."
  npm rebuild electron
fi
[ -x "$electron_bin" ] || die "Electron is not installed (its postinstall did not run?). Try: cd node_modules/electron && node install.js"
exec node scripts/electron-run.mjs
