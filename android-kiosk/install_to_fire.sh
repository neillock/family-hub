#!/usr/bin/env bash
set -euo pipefail

# Build (if needed) and install FamilyHub.apk onto a USB-connected Fire or Android tablet.
# Usage:
#   ./install_to_fire.sh [--url http://192.168.1.50:3456] [--rebuild]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APK="${SCRIPT_DIR}/FamilyHub.apk"
PKG="org.familyhub.kiosk"
BUILD_ARGS=()
FORCE_REBUILD=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url)
      BUILD_ARGS+=(--url "$2")
      FORCE_REBUILD=1
      shift 2
      ;;
    --rebuild)
      FORCE_REBUILD=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--url http://<hub-ip>:3456] [--rebuild]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

# Auto-locate adb across macOS Homebrew, Android SDK, and Linux
ADB_BIN="$(command -v adb || true)"
if [[ -z "$ADB_BIN" ]]; then
  for cand in \
    "/opt/homebrew/bin/adb" \
    "/usr/local/bin/adb" \
    "${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb" \
    "$HOME/Android/Sdk/platform-tools/adb"; do
    if [[ -x "$cand" ]]; then
      ADB_BIN="$cand"
      break
    fi
  done
fi

if [[ -z "$ADB_BIN" ]]; then
  echo "ERROR: adb not found. Install Android Platform Tools (macOS: brew install android-platform-tools)." >&2
  exit 1
fi

if [[ ! -f "$APK" || "$FORCE_REBUILD" -eq 1 ]]; then
  echo "Building FamilyHub.apk..."
  bash "${SCRIPT_DIR}/build.sh" "${BUILD_ARGS[@]}"
fi

echo "Checking connected Fire / Android tablet..."
"$ADB_BIN" devices -l

echo "Installing FamilyHub.apk..."
"$ADB_BIN" install -r "$APK"

echo "Granting microphone permission & battery Doze whitelist for reliable morning wake..."
"$ADB_BIN" shell pm grant "$PKG" android.permission.RECORD_AUDIO || true
"$ADB_BIN" shell dumpsys deviceidle whitelist +"$PKG" || true
"$ADB_BIN" shell settings put system screen_off_timeout 300000 || true

echo "Launching Family Hub..."
"$ADB_BIN" shell am start -n "${PKG}/.MainActivity"

echo "✅ Done! Tip: tap the top-left corner 5 times anytime to open hidden Kiosk settings."
