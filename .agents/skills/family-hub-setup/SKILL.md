---
name: family-hub-setup
description: Guided end-to-end installer and hardware setup assistant for Family Hub (Raspberry Pi / Mac / Linux server provisioning, optional Fire HD 8 / HD 10 debloating with explicit user confirmation, native FamilyHub.apk kiosk build & install, optional Waveshare ESP32-S3 AMOLED 1.75C companion flashing, and handoff to the in-app Guided Setup for Sonos, Spotify, Tapo/Kasa, Govee, Google Calendar, and Gemini). Use whenever a user asks to set up, deploy, install, or configure Family Hub on their own network or devices.
---

# Family Hub Guided Setup Skill (Antigravity)

Follow this phased workflow whenever a user opens this repository and asks to set up Family Hub on their home network and hardware.

## Safety & Privacy Rules (Mandatory)
1. **Never print, echo, log, or commit credentials** (passwords, Wi-Fi keys, Spotify/Google client secrets, Tapo passwords, Gemini API keys, `.amoled_token`, or `.session_secret`).
2. **Never advise port-forwarding `:3456` or `:3443` to the public internet.** Family Hub enforces a LAN-only IP guard by default; if the user wants remote access away from home, recommend **Tailscale** or **WireGuard** (and optionally offer subnet-only `ufw` rules on their Raspberry Pi).
3. **Always ask before modifying a Fire tablet's OS.** Never run `scripts/debloat_fire_hd10.sh` or `scripts/debloat_fire_hd8.sh` without asking the user explicitly first (see Phase 2).
4. **Never edit `.env` with smart-home credentials unless the user prefers `.env`.** Guide them to the in-app **First-Run Setup Wizard** and **Settings → Guided Integrations Setup** (encrypted locally in `data/integrations.json`).

---

## Phase 1 — Server Provisioning (Raspberry Pi, Mac, or Linux)

First, ask the user where they want the Family Hub server to run:
- **Option A — Raspberry Pi (Recommended 24/7 appliance):** Ask for their SSH target (e.g. `pi@raspberrypi.local` or `user@192.168.1.50`).
  - Run `./scripts/deploy_pi.sh <user>@<pi-host>`.
  - This installs Node.js 22 (if missing), builds the React frontend, creates `.venv` with `python-kasa` + `pillow` + `numpy`, enables `family-hub.service`, and verifies `http://<pi-host>:3456/api/auth/status`.
- **Option B — Local Mac / Linux machine:**
  - Run `npm install && npm run build`.
  - Optionally set up `.venv` (`python3 -m venv .venv && .venv/bin/pip install python-kasa pillow numpy`) if they use Tapo/Kasa lights or an AMOLED companion.
  - Find their LAN IP (macOS: `ipconfig getifaddr en0`, Linux: `hostname -I`) and run `HOST=0.0.0.0 PORT=3456 npm start`.
- **Optional HTTPS for Microphone (Gemini Voice on Fire tablets & phones):**
  - If the user wants voice input on LAN tablets, explain that browsers require HTTPS for microphone access and offer to generate a local self-signed CA + server cert under `data/certs/` (`ca.crt`, `server.key`, `server.crt`) and download `http://<hub-ip>:3456/api/auth/ca-cert` on their phone/tablet.

Once the server responds on `http://<hub-ip>:3456`, direct the user to open it in a browser, create their **Parent Password**, and walk through the **in-app First-Run Setup Guide** (Household Name & Members → Features → Sonos / Spotify / Tapo / Govee / Google Calendar / Gemini → Tablet Pairing Code).

---

## Phase 2 — Wall Tablet Setup (Amazon Fire HD 8 / HD 10 or Android)

Ask the user:
1. Are you setting up an **Amazon Fire tablet** (HD 8 / HD 10), an **Android tablet**, or an **iPad / browser only**?
2. **MANDATORY DEBLOAT CONFIRMATION (Fire tablets only):**
   > *"Before installing the kiosk app, would you like to **clear/debloat Fire OS first** (disables Amazon bloatware, lock-screen ads, and Fire OS auto-updates for a faster wall display — 100% local and reversible via `scripts/restore_fire_*.sh`), or **leave Fire OS untouched** and only install the Family Hub kiosk app?"*

### Connecting via USB & ADB
1. Guide the user to enable **USB Debugging** on the Fire tablet:
   - *Settings → Device Options → About Fire Tablet* → tap **Serial Number** 7 times → back to *Device Options → Developer Options* → enable **USB Debugging**.
2. Locate `adb` (check `command -v adb`, `/opt/homebrew/bin/adb`, `/usr/local/bin/adb`, `$ANDROID_HOME/platform-tools/adb`). If missing on macOS, offer `brew install android-platform-tools`.
3. Run `adb devices -l`:
   - If empty: remind the user to check for a **charge-only USB cable** (swap to a data cable) and tap **"Always allow from this computer"** on the tablet screen.
   - Detect exact model via `adb shell getprop ro.product.model` (`KFMAWI` = Fire HD 10 9th Gen, `KFONWI` = Fire HD 8 10th Gen).
4. **Only if the user explicitly chose to debloat:**
   - Run the matching script (`zsh scripts/debloat_fire_hd10.sh` or `zsh scripts/debloat_fire_hd8.sh`), which writes a local rollback script (`restore_fire_*.sh`).
5. **Build & Install `FamilyHub.apk` targeted at their Hub URL:**
   - Run:
     ```bash
     bash android-kiosk/install_to_fire.sh --url http://<hub-ip>:3456
     ```
   - This builds a fresh local keystore (gitignored), compiles `FamilyHub.apk` with their exact Hub URL, installs it via ADB, grants `RECORD_AUDIO`, whitelists battery Doze for morning wake, and launches the app straight to the pairing screen.
   - Remind them: **5 taps in the top-left corner** opens the hidden Kiosk Settings menu anytime (to switch between HTTP `:3456` and HTTPS `:3443`, change the Hub URL, or open Android Settings).

---

## Phase 3 — Optional Waveshare ESP32-S3-Touch-AMOLED-1.75C Companion

Only run this phase if the user has the round 1.75" Waveshare AMOLED display and wants a wireless Jukebox puck.

1. Check ESP-IDF v5.5+ (`source amoled-companion/idf_env.sh` or `command -v idf.py`).
2. **Wi-Fi credentials (never echo or print the password):**
   - Ask the user to copy `amoled-companion/main/wifi_secrets.example.h` → `amoled-companion/main/wifi_secrets.h` (gitignored) and enter their **2.4 GHz** Wi-Fi SSID & password.
3. **Hub URL & AMOLED Token:**
   - Read/copy the Hub's auto-generated `data/.amoled_token` on their Pi/server directly into `amoled-companion/main/device_secrets.h` (gitignored, template at `main/device_secrets.example.h`) alongside `#define HUB_BASE_URL "http://<hub-ip>:3456"`, without printing the token into chat.
4. **One-time dual-OTA USB flash:**
   - Connect the AMOLED via USB-C data cable, detect `/dev/cu.usbmodem*` (macOS) or `/dev/ttyACM*` (Linux), build (`idf.py build`), and flash the full partition table (`esptool.py write_flash @flash_args`) so future updates work wirelessly over Wi-Fi OTA!
   - Copy `amoled-companion/build/amoled_175c_app.bin` to the server's `data/amoled_ota/firmware.bin` so the Hub can serve wireless OTA updates going forward.

---

## Phase 4 — Final Verification & Handoff

1. Confirm the wall tablet is paired and appears under **Settings → Connected Devices** on the Parent phone/browser.
2. Confirm any chosen integrations (**Sonos**, **Spotify**, **Tapo/Kasa**, **Govee**, **Google Calendar**, **Gemini**) show green status badges under **Settings → Guided Integrations Setup**.
3. If the user hits any hardware or integration snag, consult `references/troubleshooting.md`.
