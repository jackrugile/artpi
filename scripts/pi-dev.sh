#!/usr/bin/env bash
set -euo pipefail

PORT="${PORT:-4173}"
HOST="${ARTPI_HOST:-jackrugile@artpi.local}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
started_dev=0
dev_pid=""

cleanup() {
  if [[ "$started_dev" -eq 1 && -n "$dev_pid" ]]; then
    kill "$dev_pid" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if curl -sf "http://127.0.0.1:${PORT}/__dev_status" | grep -qx "artpi-dev"; then
  echo "Using existing dev server on http://127.0.0.1:${PORT}"
else
  if curl -sf -o /dev/null --connect-timeout 1 "http://127.0.0.1:${PORT}"; then
    echo "port ${PORT} is already in use" >&2
    exit 1
  fi
  PORT="$PORT" node "$ROOT/scripts/dev-server.mjs" &
  dev_pid=$!
  started_dev=1

  ready=0
  for _ in $(seq 1 40); do
    if curl -sf "http://127.0.0.1:${PORT}/__dev_status" | grep -qx "artpi-dev"; then
      ready=1
      break
    fi
    if ! kill -0 "$dev_pid" >/dev/null 2>&1; then
      echo "dev server failed to start" >&2
      exit 1
    fi
    sleep 0.25
  done

  if [[ "$ready" -ne 1 ]]; then
    echo "dev server failed to start" >&2
    exit 1
  fi

  echo "Dev server at http://127.0.0.1:${PORT}"
fi

echo "Local page: http://127.0.0.1:${PORT}"
echo "Tunneling to ${HOST} and starting kiosk. Leave this session open."
echo "Ctrl+C stops the tunnel. Run npm run pi:kiosk to point back at GitHub Pages."

if command -v powershell.exe >/dev/null 2>&1; then
  powershell.exe -NoProfile -Command "Start-Process 'http://127.0.0.1:${PORT}'" || true
elif command -v open >/dev/null 2>&1; then
  open "http://127.0.0.1:${PORT}" || true
fi

# No local TTY required. The remote loop keeps the reverse tunnel open until Ctrl+C.
ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -R "${PORT}:127.0.0.1:${PORT}" "$HOST" \
  "KIOSK_URL=http://127.0.0.1:${PORT} nohup bash \$HOME/artpi-kiosk.sh > /tmp/artpi-kiosk.log 2>&1 & echo; echo 'Kiosk is using your local preview.'; echo 'Keep this SSH session open.'; while true; do sleep 3600; done"
