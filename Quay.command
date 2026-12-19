#!/bin/bash
# Double-click this file to start Quay and open it in the browser.
# The first run installs dependencies and builds the interface, which takes about a minute.
cd "$(dirname "$0")" || exit 1
URL="http://localhost:${PORT:-4477}"

pause() {
  read -n 1 -s -r -p "Press any key to close this window."
  echo
}

if curl -s -o /dev/null --max-time 2 "$URL/api/stack"; then
  echo "Quay is already running. Opening $URL"
  open "$URL"
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install version 20 or newer from https://nodejs.org, then run this again."
  pause
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing dependencies (first run only)..."
  npm install --no-audit --no-fund || { echo "npm install failed."; pause; exit 1; }
fi

if [ ! -f dist/index.html ]; then
  echo "Building the interface (first run only)..."
  npm run build || { echo "The build failed."; pause; exit 1; }
fi

(sleep 2 && open "$URL") &
echo "Starting Quay at $URL. Keep this window open; close it to stop Quay."
exec node server/index.js
