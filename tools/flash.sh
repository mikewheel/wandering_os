#!/usr/bin/env bash
# tools/flash.sh [Debug|Release] — build, install, launch on the connected iPhone.
#
# One-time prerequisites (see docs/GETTING_STARTED.md §6 and app/README.md):
#   1. Xcode signed into your Apple ID, team selected under Signing & Capabilities.
#   2. iPhone: Settings → Privacy & Security → Developer Mode → on (reboots).
#   3. Plug in via USB and "Trust This Computer".
#
# If the device auto-detection misfires (devicectl columns shift between Xcode
# versions), run `xcrun devicectl list devices`, copy the UDID, and
# `export WOS_DEVICE=<udid>`.
set -euo pipefail

cd "$(dirname "$0")/.."   # repo root, so the script works from anywhere

SCHEME=BasicEventProducer
PROJ=app/BasicEventProducer.xcodeproj
CONFIG=${1:-Release}

DEVICE=${WOS_DEVICE:-$(xcrun devicectl list devices 2>/dev/null \
  | awk '/iPhone/ && /connected/ {print; exit}' \
  | grep -oiE '[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}')}
[ -n "${DEVICE:-}" ] || { echo "No iPhone found. Plug in via USB, trust this Mac, or export WOS_DEVICE=<udid>."; exit 1; }

xcodebuild -project "$PROJ" -scheme "$SCHEME" -configuration "$CONFIG" \
  -destination "generic/platform=iOS" -allowProvisioningUpdates \
  -derivedDataPath build build

APP="build/Build/Products/${CONFIG}-iphoneos/${SCHEME}.app"
xcrun devicectl device install app --device "$DEVICE" "$APP"
BUNDLE_ID=$(defaults read "$(pwd)/$APP/Info" CFBundleIdentifier)
xcrun devicectl device process launch --device "$DEVICE" "$BUNDLE_ID"
echo "✈  ${SCHEME} (${CONFIG}) running on ${DEVICE}"
