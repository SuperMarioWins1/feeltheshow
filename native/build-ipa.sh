#!/bin/sh
# Build an unsigned iOS app (download/feeltheshow.ipa) for sideloading with Sideloadly or AltStore,
# which sign it with the tester's own free Apple ID. Needs Xcode and native/ios (sh setup-ios.sh).
set -e
cd "$(dirname "$0")"
OUT=$(mktemp -d)
sh ./sync-ios.sh
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$OUT/App.xcarchive" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" -quiet archive
mkdir -p "$OUT/Payload"
cp -R "$OUT/App.xcarchive/Products/Applications/App.app" "$OUT/Payload/"
(cd "$OUT" && zip -qry feeltheshow.ipa Payload)
cp "$OUT/feeltheshow.ipa" ../download/feeltheshow.ipa
rm -rf "$OUT"
echo "Built download/feeltheshow.ipa: commit and push it to update the homepage download."
