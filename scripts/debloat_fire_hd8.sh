#!/usr/bin/env zsh
# Safe, reversible debloat & speedup script for Amazon Fire HD 8 (10th Gen, KFONWI / Fire OS 7.3.3.1)
# Local-device only: does NOT modify or delete child profiles on your Amazon account or other devices.

set -u

SERIAL=""
AUTO_YES=0
for arg in "$@"; do
  if [[ "$arg" == "--yes" ]]; then
    AUTO_YES=1
  elif [[ -z "$SERIAL" ]]; then
    SERIAL="$arg"
  fi
done

if [[ -n "$SERIAL" ]]; then
  ADB=(adb -s "${SERIAL}")
else
  ADB=(adb)
fi
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
RESTORE_SCRIPT="${SCRIPT_DIR}/restore_fire_hd8.sh"

if [[ "$AUTO_YES" -ne 1 ]]; then
  echo "======================================================================"
  echo "  Amazon Fire HD 8 — Optional Reversible Debloat"
  echo "======================================================================"
  echo "This will disable Amazon bloatware, lockscreen ads, and OTA updates"
  echo "for the current user on the USB-connected Fire HD 8 tablet."
  echo "It is 100% local and reversible via: ${RESTORE_SCRIPT}"
  echo ""
  read -r "CONFIRM?Proceed with debloating the connected Fire HD 8? [y/N] "
  if [[ ! "${CONFIRM:-}" =~ ^[Yy]$ ]]; then
    echo "Cancelled — tablet left untouched."
    exit 0
  fi
fi

echo "=== 1. Checking ADB device (${SERIAL:-default}) ==="
"${ADB[@]}" get-state
echo ""

echo "=== 2. Memory BEFORE optimization ==="
"${ADB[@]}" shell free -h
echo ""

echo "=== 3. Stopping background secondary users (local RAM cleanup only) ==="
for uid in 10 11 12; do
  echo "Stopping user ${uid} (if running)..."
  "${ADB[@]}" shell am stop-user -f "${uid}" 2>&1 || true
done
echo ""

# Initialize reversible restore script
cat <<EOF > "${RESTORE_SCRIPT}"
#!/usr/bin/env zsh
# Auto-generated rollback script to re-enable any packages disabled on this Fire HD 8
set -u
SERIAL="\${1:-${SERIAL}}"
if [[ -n "\${SERIAL}" ]]; then
  ADB=(adb -s "\${SERIAL}")
else
  ADB=(adb)
fi
echo "Restoring disabled packages and animations..."
"\${ADB[@]}" shell settings put global window_animation_scale 1
"\${ADB[@]}" shell settings put global transition_animation_scale 1
"\${ADB[@]}" shell settings put global animator_duration_scale 1
EOF
chmod +x "${RESTORE_SCRIPT}"

# Curated safe package list for Fire HD 8 (KFONWI) Fire OS 7.3.3.1
# Excludes core OS, SystemUI, Settings, WebView (Chromium 138), ParentalControls, and FireLauncher.
PACKAGES=(
  # Amazon Kids / FreeTime (local tablet only - never touches Amazon account)
  "com.amazon.tahoe"
  "com.amazon.comms.kids"
  "com.amazon.cloud9.kids"

  # Alexa & Voice (major background RAM hogs)
  "com.amazon.dee.app"
  "com.amazon.alexa.multimodal.gemini"
  "amazon.speech.sim"
  "amazon.speech.davs.davcservice"
  # Keep com.amazon.redstone (Fire OS default on-screen keyboard!)

  # Amazon Media, Store, Shopping & Preinstalled Bloat
  "com.amazon.windowshop"
  "com.amazon.avod"
  "com.amazon.mp3"
  "com.amazon.photos"
  "com.amazon.kindle"
  "com.audible.application.kindle"
  "com.amazon.ags.app"
  "com.amazon.imdb.tv.mobile.app"
  "com.amazon.weather"
  "com.amazon.venezia"
  "com.amazon.android.marketplace"
  "com.kingsoft.office.amz"
  "com.amazon.csapp"
  "com.amazon.firespotlight"
  "com.amazon.sneakpeek"
  "com.amazon.kor.demo"
  "com.amazon.dp.contacts"
  "com.amazon.dp.fbcontacts"
  "com.android.email"
  "com.amazon.tv.ottssocompanionapp"
  "com.amazon.tv.launcher"
  "com.amazon.kindle.unifiedSearch"
  "com.amazon.kindle.starsight"
  "com.amazon.hedwig"
  "com.amazon.bioscope"
  "com.amazon.whisperlink.core.android"
  "com.amazon.whisperlink.activityview.android"
  "com.amazon.whisperplay.contracts"
  "com.amazon.device.backup"
  "com.amazon.device.sale.service"
  "com.amazon.advertisingidsettings"
  "com.amazon.hybridadidservice"
  "com.amazon.shpm"
  "com.amazon.tcomm"
  "com.amazon.tcomm.client"
  "com.amazon.tcomm.jackson"
  "com.amazon.communication.discovery"
  "jp.co.omronsoft.iwnnime.mlaz"
  "jp.co.omronsoft.iwnnime.languagepack.kokr_az"
  "jp.co.omronsoft.iwnnime.languagepack.zhcn_az"
  "jp.co.omronsoft.iwnnime.languagepack.zhtw_az"

  # Telemetry, Logging & Diagnostics
  "com.amazon.client.metrics"
  "com.amazon.client.metrics.api"
  "com.amazon.device.metrics"
  "com.amazon.device.logmanager"
  "com.amazon.device.crashmanager"
  "com.amazon.dp.logger"
  "com.amazon.recess"
  "com.amazon.wirelessmetrics.service"
  "com.amazon.connectivitydiag"
  "com.amazon.media.session.monitor"
  "com.amazon.aca"

  # Lockscreen Ads & OTA Updates (may be firmware-protected on 7.3.3.1; attempted safely)
  "com.amazon.kindle.kso"
  "com.amazon.device.software.ota"
  "com.amazon.device.software.ota.override"
  "com.amazon.settings.systemupdates"
  "com.amazon.kindle.otter.oobe.forced.ota"
)

DISABLED_COUNT=0
UNINSTALLED_COUNT=0
PROTECTED_LIST=()

echo "=== 4. Disabling bloatware packages for user 0 ==="
for pkg in "${PACKAGES[@]}"; do
  out=$("${ADB[@]}" shell pm disable-user --user 0 "${pkg}" 2>&1)
  if echo "${out}" | grep -qiE "new state: disabled"; then
    echo "  [DISABLED]  ${pkg}"
    echo "\"\${ADB[@]}\" shell pm enable --user 0 ${pkg}" >> "${RESTORE_SCRIPT}"
    "${ADB[@]}" shell am force-stop "${pkg}" >/dev/null 2>&1 || true
    DISABLED_COUNT=$((DISABLED_COUNT + 1))
  else
    out2=$("${ADB[@]}" shell pm uninstall -k --user 0 "${pkg}" 2>&1)
    if echo "${out2}" | grep -qi "Success"; then
      echo "  [REMOVED-0] ${pkg}"
      echo "\"\${ADB[@]}\" shell cmd package install-existing ${pkg}" >> "${RESTORE_SCRIPT}"
      UNINSTALLED_COUNT=$((UNINSTALLED_COUNT + 1))
    else
      PROTECTED_LIST+=("${pkg}")
    fi
  fi
done
echo ""

echo "=== 5. Restricting background wakeups on firmware-protected bloat ==="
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
  "${ADB[@]}" shell cmd appops set "${pkg}" RUN_IN_BACKGROUND ignore 2>/dev/null || true
  "${ADB[@]}" shell cmd appops set "${pkg}" RUN_ANY_IN_BACKGROUND ignore 2>/dev/null || true
  "${ADB[@]}" shell am force-stop "${pkg}" 2>/dev/null || true
  echo "\"\${ADB[@]}\" shell cmd appops set ${pkg} RUN_IN_BACKGROUND allow" >> "${RESTORE_SCRIPT}"
  echo "\"\${ADB[@]}\" shell cmd appops set ${pkg} RUN_ANY_IN_BACKGROUND allow" >> "${RESTORE_SCRIPT}"
done

echo "=== 6. Applying instant UI & performance tweaks ==="
"${ADB[@]}" shell settings put global window_animation_scale 0
"${ADB[@]}" shell settings put global transition_animation_scale 0
"${ADB[@]}" shell settings put global animator_duration_scale 0
"${ADB[@]}" shell pm trim-caches 999G >/dev/null 2>&1 || true
echo "  Animation scales set to 0 (instant transitions)"
echo ""

echo "=== 7. Memory AFTER optimization ==="
sleep 2
"${ADB[@]}" shell free -h
echo ""

echo "=== Summary ==="
echo "  Disabled (pm disable-user): ${DISABLED_COUNT}"
echo "  Removed for user 0 (pm uninstall): ${UNINSTALLED_COUNT}"
echo "  Firmware-protected / not installed (skipped safely): ${#PROTECTED_LIST[@]}"
echo "  Rollback script saved to: ${RESTORE_SCRIPT}"
