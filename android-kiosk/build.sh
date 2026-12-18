#!/usr/bin/env bash
set -euo pipefail

# Build FamilyHub.apk for Amazon Fire & Android wall tablets.
# Usage:
#   ./build.sh [--url http://192.168.1.50:3456]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB_URL="${HUB_URL:-http://familyhub.local:3456}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url)
      HUB_URL="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--url http://<hub-ip>:3456]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

# Auto-detect Android SDK
SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [[ -z "$SDK_ROOT" ]]; then
  for cand in "$HOME/Library/Android/sdk" "$HOME/Android/Sdk" "/usr/local/share/android-sdk"; do
    if [[ -d "$cand" ]]; then
      SDK_ROOT="$cand"
      break
    fi
  done
fi

if [[ -z "$SDK_ROOT" || ! -d "$SDK_ROOT" ]]; then
  echo "ERROR: Android SDK not found. Set ANDROID_HOME or install Android build-tools." >&2
  exit 1
fi

# Pick latest installed build-tools & platform jar (prefer 34+)
BUILD_TOOLS="$(ls -d "${SDK_ROOT}/build-tools/"* 2>/dev/null | sort -V | tail -n 1 || true)"
PLATFORM_JAR="$(ls -d "${SDK_ROOT}/platforms/android-"*/android.jar 2>/dev/null | sort -V | tail -n 1 || true)"
if [[ -z "$BUILD_TOOLS" || -z "$PLATFORM_JAR" ]]; then
  echo "ERROR: Android build-tools or platform android.jar missing under ${SDK_ROOT}" >&2
  exit 1
fi

if [[ -z "${JAVA_HOME:-}" ]]; then
  for jcand in \
    "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home" \
    "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home" \
    "/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home" \
    "/usr/lib/jvm/java-17-openjdk-amd64"; do
    if [[ -d "$jcand" ]]; then
      export JAVA_HOME="$jcand"
      break
    fi
  done
fi
export PATH="${JAVA_HOME:+$JAVA_HOME/bin:}$PATH"

BUILD_DIR="${SCRIPT_DIR}/build"
GEN_DIR="${BUILD_DIR}/gen"
OBJ_DIR="${BUILD_DIR}/obj"
DEX_DIR="${BUILD_DIR}/dex"
RES_DIR="${BUILD_DIR}/compiled_res"
KEYSTORE="${SCRIPT_DIR}/familyhub-local.keystore"
OUT_APK="${SCRIPT_DIR}/FamilyHub.apk"
CONFIG_XML="${SCRIPT_DIR}/res/values/hub_config.xml"

# Escape XML entities in HUB_URL
ESCAPED_URL="${HUB_URL//&/&amp;}"
ESCAPED_URL="${ESCAPED_URL//</&lt;}"
ESCAPED_URL="${ESCAPED_URL//>/&gt;}"

cat > "${CONFIG_XML}" <<XMLEOF
<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="default_hub_url" translatable="false">${ESCAPED_URL}</string>
</resources>
XMLEOF

rm -rf "$BUILD_DIR"
mkdir -p "$GEN_DIR" "$OBJ_DIR" "$DEX_DIR" "$RES_DIR"

echo "1/5 Compiling Android resources (Hub URL: ${HUB_URL})..."
"${BUILD_TOOLS}/aapt2" compile --dir "${SCRIPT_DIR}/res" -o "${RES_DIR}/resources.zip"

echo "2/5 Linking APK skeleton & generating R.java..."
"${BUILD_TOOLS}/aapt2" link \
  -I "${PLATFORM_JAR}" \
  --manifest "${SCRIPT_DIR}/AndroidManifest.xml" \
  --java "${GEN_DIR}" \
  -o "${BUILD_DIR}/unaligned.apk" \
  "${RES_DIR}/resources.zip"

echo "3/5 Compiling Java sources..."
javac --release 11 \
  -classpath "${PLATFORM_JAR}" \
  -d "${OBJ_DIR}" \
  $(find "${SCRIPT_DIR}/src" "${GEN_DIR}" -name '*.java')

echo "4/5 Converting bytecode to DEX..."
"${BUILD_TOOLS}/d8" \
  --min-api 26 \
  --lib "${PLATFORM_JAR}" \
  --output "${DEX_DIR}" \
  $(find "${OBJ_DIR}" -name '*.class')

echo "5/5 Packaging, aligning & signing FamilyHub.apk..."
cp "${BUILD_DIR}/unaligned.apk" "${BUILD_DIR}/with_dex.apk"
(cd "${DEX_DIR}" && zip -q -u "${BUILD_DIR}/with_dex.apk" classes*.dex)

"${BUILD_TOOLS}/zipalign" -f -p 4 "${BUILD_DIR}/with_dex.apk" "${BUILD_DIR}/aligned.apk"

if [[ ! -f "${KEYSTORE}" ]]; then
  echo "Generating local signing keystore (gitignored)..."
  keytool -genkeypair -v \
    -keystore "${KEYSTORE}" \
    -alias familyhub \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass familyhub -keypass familyhub \
    -dname "CN=Family Hub Kiosk, O=Family Hub, C=GB" >/dev/null 2>&1
fi

"${BUILD_TOOLS}/apksigner" sign \
  --ks "${KEYSTORE}" \
  --ks-key-alias familyhub \
  --ks-pass pass:familyhub \
  --key-pass pass:familyhub \
  --out "${OUT_APK}" \
  "${BUILD_DIR}/aligned.apk"

"${BUILD_TOOLS}/apksigner" verify "${OUT_APK}"
ls -lh "${OUT_APK}"
echo "✅ Built ${OUT_APK}"
