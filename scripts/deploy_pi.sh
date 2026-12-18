#!/usr/bin/env bash
# Deploy Family Hub from macOS/Linux to a Raspberry Pi (or Linux server) over SSH + rsync
# and enable systemd autostart.
#
# Usage:
#   ./scripts/deploy_pi.sh pi@192.168.1.50 [/home/pi/family-hub]
#
# Never copies local .env, data/, secrets, APKs, or firmware build files.
# Configure Sonos, Spotify, Tapo, Govee, Google Calendar, and Gemini directly
# in the web UI under Settings -> Guided Integrations Setup.

set -euo pipefail

PI_TARGET="${1:-}"
if [[ -z "$PI_TARGET" ]]; then
  echo "Usage: $0 <user@pi-host-or-ip> [remote-dir]" >&2
  echo "Example: $0 pi@raspberrypi.local /home/pi/family-hub" >&2
  exit 1
fi

PI_USER="${PI_TARGET%@*}"
PI_HOST="${PI_TARGET#*@}"
REMOTE_DIR="${2:-/home/${PI_USER}/family-hub}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "=== 1. Checking Node.js & Python on ${PI_TARGET} ==="
NODE_BIN=$(ssh "${PI_TARGET}" 'command -v node || true')
if [[ -z "${NODE_BIN}" ]]; then
  echo "Node.js not found on ${PI_TARGET}. Installing Node.js 22 LTS via NodeSource..."
  ssh -t "${PI_TARGET}" 'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs python3 python3-venv'
  NODE_BIN=$(ssh "${PI_TARGET}" 'command -v node')
fi
NODE_VER=$(ssh "${PI_TARGET}" "${NODE_BIN} -v")
echo "Remote Node: ${NODE_BIN} (${NODE_VER})"

echo "=== 2. Building React frontend locally ==="
(cd "${REPO_DIR}" && npm run build)

echo "=== 3. Syncing app files to ${PI_TARGET}:${REMOTE_DIR} ==="
ssh "${PI_TARGET}" "mkdir -p '${REMOTE_DIR}' '${REMOTE_DIR}/data' && chmod 700 '${REMOTE_DIR}/data'"

rsync -az --delete \
  --exclude 'node_modules/' \
  --exclude 'data/' \
  --exclude '.venv/' \
  --exclude '.git/' \
  --exclude '.env' \
  --exclude '.env.*' \
  --exclude 'apks/' \
  --exclude 'android-kiosk/' \
  --exclude 'amoled-companion/' \
  --exclude '__pycache__/' \
  --exclude '*.pyc' \
  --exclude '.DS_Store' \
  "${REPO_DIR}/" "${PI_TARGET}:${REMOTE_DIR}/"

echo "=== 4. Installing production Node dependencies on Pi ==="
ssh "${PI_TARGET}" "cd '${REMOTE_DIR}' && npm install --omit=dev"

echo "=== 5. Installing local Python helper environment (Tapo/Kasa + AMOLED art) ==="
ssh "${PI_TARGET}" "
  set -e
  cd '${REMOTE_DIR}'
  if [[ ! -x .venv/bin/python3 ]]; then
    python3 -m venv .venv
  fi
  .venv/bin/pip install --quiet --upgrade pip
  .venv/bin/pip install --quiet python-kasa pillow numpy
  .venv/bin/python3 -c 'import kasa, PIL, numpy; print(\"python-kasa + Pillow + NumPy ready\")'
"

echo "=== 6. Initializing minimal .env if missing (credentials are managed in-app) ==="
ssh "${PI_TARGET}" "
  set -e
  ENV_FILE='${REMOTE_DIR}/.env'
  if [[ ! -f \"\${ENV_FILE}\" ]]; then
    cat > \"\${ENV_FILE}\" <<'ENVEOF'
# Family Hub Server Configuration
# Bind to LAN so wall tablets and phones on your home Wi-Fi can connect.
HOST=0.0.0.0
PORT=3456
HTTPS_PORT=3443
# Integrations (Sonos, Spotify, Tapo, Govee, Google Calendar, Gemini) can be
# configured right inside the web UI under Settings -> Guided Integrations Setup.
ENVEOF
    chmod 600 \"\${ENV_FILE}\"
  fi
"

echo "=== 7. Installing and starting systemd service (family-hub.service) ==="
ssh -t "${PI_TARGET}" "
  set -e
  sed -e 's|__PI_USER__|${PI_USER}|g' \
      -e 's|__APP_DIR__|${REMOTE_DIR}|g' \
      -e 's|__NODE_BIN__|${NODE_BIN}|g' \
      '${REMOTE_DIR}/deploy/family-hub.service' | sudo tee /etc/systemd/system/family-hub.service >/dev/null
  sudo systemctl daemon-reload
  sudo systemctl enable --now family-hub.service
  sudo systemctl restart family-hub.service
  sleep 2
  sudo systemctl --no-pager --full status family-hub.service | head -n 18
"

echo "=== 8. Verifying Family Hub HTTP endpoint ==="
ssh "${PI_TARGET}" "curl -fsS http://127.0.0.1:3456/api/auth/status && echo ''"

echo ""
echo "✅ Family Hub is live on http://${PI_HOST}:3456"
echo "   Open that URL in your browser to create your Parent password and walk through the Guided Setup!"
