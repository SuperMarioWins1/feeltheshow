#!/bin/sh
# Copy the web app (../app) into the iOS project and stamp the build id, like the Pages deploy does.
# Run after every change in app/ (or in the plugin), then press Run in Xcode.
set -e
cd "$(dirname "$0")"
npx cap sync ios
V=$(git rev-parse --short=7 HEAD 2>/dev/null || echo ios)
PUB=ios/App/App/public
sed -i '' "s/__V__/$V/g" "$PUB/index.html" "$PUB"/*.js
echo "Synced app/ into the iOS project (build $V)."
