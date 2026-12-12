#!/bin/sh
# One-time setup of the iOS project (native/ios). Needs a Mac with Xcode and Node.js 24+.
set -e
cd "$(dirname "$0")"

command -v node >/dev/null 2>&1 || { echo "Node.js is missing: install Node 24+ from https://nodejs.org"; exit 1; }
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 24 ] || { echo "Node $NODE_MAJOR found, Capacitor 9 needs 24+."; exit 1; }
xcodebuild -version >/dev/null 2>&1 || {
  echo "Xcode is missing or not selected. Install it from the App Store, open it once, then run:"
  echo "  sudo xcode-select -s /Applications/Xcode.app/Contents/Developer"
  exit 1
}

npm install
[ -d ios ] || npx cap add ios
sh ./sync-ios.sh

# Permission texts iOS shows the first time (Live mode uses the mic; captions use speech recognition).
PLIST=ios/App/App/Info.plist
setkey() {
  /usr/libexec/PlistBuddy -c "Set :$1 $2" "$PLIST" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :$1 string $2" "$PLIST"
}
setkey NSMicrophoneUsageDescription "Live mode listens to the music so your phone can vibrate on the beat."
setkey NSSpeechRecognitionUsageDescription "Live captions turn what the artist says into text."
# No custom encryption (HTTPS only): saves the export-compliance question on every TestFlight upload.
/usr/libexec/PlistBuddy -c "Set :ITSAppUsesNonExemptEncryption false" "$PLIST" 2>/dev/null \
  || /usr/libexec/PlistBuddy -c "Add :ITSAppUsesNonExemptEncryption bool false" "$PLIST"
# App icon (1024 px, no transparency, iOS rounds the corners).
cp resources/ios-icon-1024.png ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png

echo
echo "Done. Opening Xcode: pick your team under Signing & Capabilities, connect your iPhone, press Run."
npx cap open ios
