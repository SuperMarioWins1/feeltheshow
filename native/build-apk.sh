#!/bin/sh
# Build the Android app (native/feeltheshow.apk) and install it on a phone connected with USB debugging.
# First run creates native/android. Needs Node 24+ and Android Studio (opened once, so it downloads the SDK).
set -e
cd "$(dirname "$0")"

STUDIO_JDK="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
[ -n "$JAVA_HOME" ] || [ ! -d "$STUDIO_JDK" ] || export JAVA_HOME="$STUDIO_JDK"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
[ -n "$JAVA_HOME" ] || /usr/libexec/java_home >/dev/null 2>&1 || {
  echo "No Java found. Install Android Studio from https://developer.android.com/studio and open it once."; exit 1; }
[ -d "$ANDROID_HOME" ] || {
  echo "No Android SDK in $ANDROID_HOME. Open Android Studio once and finish its setup wizard."; exit 1; }

[ -d node_modules ] || npm install
[ -d android ] || npx cap add android
npx cap sync android
(cd android && ./gradlew --quiet assembleDebug)
cp android/app/build/outputs/apk/debug/app-debug.apk feeltheshow.apk
cp feeltheshow.apk ../download/feeltheshow.apk  # the homepage's "Android app" download: commit it to publish
echo "Built native/feeltheshow.apk (and download/feeltheshow.apk for the homepage)"

ADB="$ANDROID_HOME/platform-tools/adb"
if [ -x "$ADB" ] && "$ADB" devices | grep -q 'device$'; then
  "$ADB" install -r feeltheshow.apk && echo "Installed on the connected phone."
else
  echo "No phone with USB debugging connected: send feeltheshow.apk to the phone and open it to install."
fi
