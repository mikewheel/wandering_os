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
#
# To build with a non-default Xcode (e.g. the Xcode 27 beta for iOS 27 /
# Foundation Models), set `export WOS_XCODE=/Applications/Xcode-beta.app`. It
# scopes the toolchain to this build only, leaving your `xcode-select` default
# untouched.
set -euo pipefail

cd "$(dirname "$0")/.."   # repo root, so the script works from anywhere

SCHEME=BasicEventProducer
PROJ=app/BasicEventProducer.xcodeproj
CONFIG=${1:-Release}

# Optional: point every xcrun/xcodebuild below at a specific Xcode. WOS_XCODE
# accepts either the .app bundle or its Developer dir; a DEVELOPER_DIR you have
# already exported is used as-is.
if [ -n "${WOS_XCODE:-}" ]; then
  case "${WOS_XCODE%/}" in
    *.app) export DEVELOPER_DIR="${WOS_XCODE%/}/Contents/Developer" ;;
    *)     export DEVELOPER_DIR="${WOS_XCODE%/}" ;;
  esac
fi
[ -n "${DEVELOPER_DIR:-}" ] && echo "→ toolchain: $(xcrun xcodebuild -version 2>/dev/null | head -1) ($DEVELOPER_DIR)"

# A physical iPhone shows as "connected" or "available (paired)", depending on
# the Xcode version, and its id looks like 00001234-0123456789ABCDEF.
# Simulators are excluded by their "simulated" fidelity column.
DEVICE=${WOS_DEVICE:-$(xcrun devicectl list devices 2>/dev/null \
  | awk '/iPhone/ && !/simulated/ && !/unavailable/ && (/connected/ || /available/) {print; exit}' \
  | grep -oiE '[0-9a-f]{8}-[0-9a-f]{16}|[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}' \
  | head -1 || true)}
[ -n "${DEVICE:-}" ] || { echo "No iPhone found. Plug in via USB, trust this Mac, or export WOS_DEVICE=<udid>."; exit 1; }

xcodebuild -project "$PROJ" -scheme "$SCHEME" -configuration "$CONFIG" \
  -destination "generic/platform=iOS" -allowProvisioningUpdates \
  -derivedDataPath build build

APP="build/Build/Products/${CONFIG}-iphoneos/${SCHEME}.app"
xcrun devicectl device install app --device "$DEVICE" "$APP"
BUNDLE_ID=$(defaults read "$(pwd)/$APP/Info" CFBundleIdentifier)
xcrun devicectl device process launch --device "$DEVICE" "$BUNDLE_ID"
echo "✈  ${SCHEME} (${CONFIG}) running on ${DEVICE}"
