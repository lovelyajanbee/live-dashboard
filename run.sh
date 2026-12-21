#!/bin/bash
set -e
cd "$(dirname "$0")"

PORT="${PORT:-8820}"
URL="http://127.0.0.1:${PORT}"
opener=$(command -v open || command -v xdg-open || echo true)

if curl -s -m 2 -o /dev/null "${URL}/api/status"; then
  echo "Live Dashboard already running: ${URL}"
  "$opener" "$URL" >/dev/null 2>&1 || true
  exit 0
fi

PY=$(command -v python3 || true)
if [ -z "$PY" ]; then
  echo "Python 3.10+ is required."
  exit 1
fi

if [ ! -x .venv/bin/python ]; then
  echo "Creating virtual environment in .venv..."
  "$PY" -m venv .venv
  .venv/bin/pip install -q --upgrade pip
  .venv/bin/pip install -q -r requirements.txt
fi

( sleep 2; "$opener" "$URL" ) >/dev/null 2>&1 &
exec .venv/bin/python -u app.py
