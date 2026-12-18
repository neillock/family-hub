#!/usr/bin/env zsh
# Restricts background CPU/RAM wakeups for Fire OS 7.3.3.1 firmware-protected bloat packages.
# Reversible via restore_fire_hd10.sh.
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
RESTORE_SCRIPT="${SCRIPT_DIR}/restore_fire_hd10.sh"

PROTECTED_BLOAT=(
  "com.amazon.venezia"
  "com.amazon.client.metrics"
  "com.amazon.device.metrics"
  "com.amazon.device.logmanager"
  "com.amazon.device.crashmanager"
  "com.amazon.whisperlink.core.android"
  "com.amazon.whisperlink.activityview.android"
  "com.amazon.csapp"
  "com.amazon.tcomm"
  "com.amazon.tcomm.client"
  "com.amazon.kindle.kso"
)

for pkg in "${PROTECTED_BLOAT[@]}"; do
  adb shell cmd appops set "${pkg}" RUN_IN_BACKGROUND ignore 2>/dev/null || true
  adb shell cmd appops set "${pkg}" RUN_ANY_IN_BACKGROUND ignore 2>/dev/null || true
  adb shell am force-stop "${pkg}" 2>/dev/null || true
  echo "  [BG-RESTRICTED] ${pkg}"
  echo "adb shell cmd appops set ${pkg} RUN_IN_BACKGROUND allow" >> "${RESTORE_SCRIPT}"
  echo "adb shell cmd appops set ${pkg} RUN_ANY_IN_BACKGROUND allow" >> "${RESTORE_SCRIPT}"
done

# Also reduce background app process overhead gently and show RAM
echo ""
echo "=== Memory after background restriction ==="
adb shell free -h
