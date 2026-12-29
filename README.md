# Family Hub

A self-hosted, Skylight-inspired **Family Wall Display, Smart Home Controller & Interactive Jukebox** built to run on a Raspberry Pi (or any Mac/Linux machine) and bring old **Amazon Fire tablets** (HD 8 / HD 10), Android tablets, phones, and an optional **Waveshare ESP32-S3-Touch-AMOLED-1.75C** mini Jukebox puck to life.

![Family Hub Wall-Mounted CD Player Jukebox](docs/screenshots/jukebox-cd.png)

## Screenshots

<table>
  <tr>
    <td width="50%">
      <strong>Family Calendar &amp; Pinned Countdowns</strong><br/>
      <img src="docs/screenshots/calendar.png" alt="Family Calendar Week View" />
    </td>
    <td width="50%">
      <strong>Kids' Chores, Routines &amp; Stars Shop</strong><br/>
      <img src="docs/screenshots/chores.png" alt="Chores and Stars View" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>Family Music Shelves (Sonos + Spotify)</strong><br/>
      <img src="docs/screenshots/jukebox-shelves.png" alt="Jukebox Family Shelves" />
    </td>
    <td width="50%">
      <strong>Local Smart Lights &amp; Switches (Tapo, Kasa &amp; Govee)</strong><br/>
      <img src="docs/screenshots/lights.png" alt="Smart Lights and Switches" />
    </td>
  </tr>
</table>

<details>
<summary><strong>Guided In-App Integrations Setup (Zero SSH <code>.env</code> Editing)</strong></summary>
<br/>
<img src="docs/screenshots/settings-integrations.png" alt="Guided Integrations Setup in Settings" />
</details>

## What's Included

- **Family Calendar & Today Agenda**: Colour-coded per family member, multi-day spanning bars in Month view, two-way **Google Calendar** OAuth sync (with family invites), free read-only `.ics` calendar feeds (Google / Apple iCloud), pinned notes, and countdowns.
- **Chores, Routines & Stars Shop**: Morning, after-school, and bedtime routines where kids tap to earn stars and redeem family rewards.
- **Meals & Lists**: Weekly dinner planner, shopping lists, and to-do lists.
- **Sonos + Spotify + Interactive Jukebox & Radio**: Whole-home Sonos playback, volume & grouping, Spotify search & personal library integration, family music shelves, **Roberts Revival Petite Radio** mode, and 6 selectable Jukebox decks (Wall-Mounted CD Player in Black or White Frame, **Walnut Vinyl**, **90s Hi-Fi**, **iPod Classic** with Click Wheel & Cover Flow, and **Classic Winamp 2.91** with Playlist & 10-band EQ, saved per device).
- **Smart Lights & Plugs (Local LAN)**: Direct local control for **TP-Link Tapo / Kasa** plugs & bulbs and **Govee** LAN lights with custom rooms, light groups, and per-tablet allowed-lights scoping.
- **Ambient Home Dashboard Screensaver & Overnight Night Mode**: Portrait-first Ambient Home Dashboard (clock, 4-day weather forecast, clickable upcoming calendar events, anti-clipping family photo frame, quick lights + All Lights shortcut, live Sonos bar, and 3 switchable palettes: Warm Stone, Deep Slate, and Soft Sage) alongside Google Photos slideshow mode, per-device overnight sleep schedules, and 5-tap glass wake.
- **Connected Devices Manager** — Monitor, rename, pause, wake, sleep, reload, or push wireless OTA updates to every connected Fire tablet, phone admin, and AMOLED puck from Settings.
- **Optional Gemini Home Assistant** — Voice & text assistant that can read/add calendar events, toggle lights, and control Sonos with configurable daily usage caps.
- **Native Fire Tablet Kiosk APK (`android-kiosk/`)** — Free, open-source alternative to paid kiosk browsers with full-screen immersive mode, real backlight night-sleep + morning wake alarm, microphone permissions, and a hidden 5-tap top-left settings menu.
- **Optional Round AMOLED Companion (`amoled-companion/`)** — ESP-IDF firmware for the Waveshare ESP32-S3-Touch-AMOLED-1.75C with a smooth dual-core bilinear spinning CD Jukebox, swipe track/shelf navigation, burn-in auto-sleep, and wireless Wi-Fi OTA updates.

---

## Zero-Config Guided Setup (No SSH `.env` Editing!)

All optional smart-home & API credentials (**Sonos**, **Spotify**, **Tapo/Kasa**, **Govee**, **Google Calendar**, and **Gemini**) are configured **inside the web app** via the **First-Run Setup Guide** and **Settings → Guided Integrations Setup**:
- Credentials are encrypted locally on your server (`data/integrations.json`, AES-256-GCM, `chmod 0600`) and strictly write-only (never echoed back to browsers).
- Zero server restarts required — live Sonos/Tapo/Govee LAN discovery tests run right in the browser.

---

## Option 1: Set Up with Antigravity (Recommended)

This repository ships with a built-in Antigravity setup skill at [`.agents/skills/family-hub-setup/SKILL.md`](.agents/skills/family-hub-setup/SKILL.md).

1. Clone this repository and open it in **Antigravity**.
2. Ask: **"Help me set up Family Hub on my network and Fire tablet."**
3. Antigravity will walk you step-by-step through:
   - Deploying to your Raspberry Pi (or running locally on Mac/Linux)
   - Asking whether you want to **clear/debloat Fire OS first** (reversible) or leave your tablet untouched
   - Building & installing `FamilyHub.apk` targeted at your Hub's local IP
   - Optionally flashing a Waveshare AMOLED 1.75C companion over USB (with wireless OTA enabled thereafter)
   - Handing off to the in-app **First-Run Setup Guide** to name your household and connect your Sonos, Spotify, Tapo, Govee, Google Calendar, or Gemini.

---

## Option 2: Manual Setup

### 1. Run the Hub Server

**On a Raspberry Pi (from your Mac/Linux laptop via SSH):**
```bash
./scripts/deploy_pi.sh pi@raspberrypi.local
```

**Or locally on Mac / Linux (Node.js 22+ required):**
```bash
npm install
npm run build
# Optional: Python venv for Tapo/Kasa smart lights & AMOLED artwork
python3 -m venv .venv && .venv/bin/pip install python-kasa pillow numpy
HOST=0.0.0.0 PORT=3456 npm start
```

Open `http://<your-hub-ip>:3456` in your browser, create your **Parent Password**, and follow the on-screen **Setup Guide**.

### 2. Install on an Amazon Fire Tablet (Optional)

Enable **USB Debugging** on your Fire tablet, connect it via a **data** USB cable, and:
- *(Optional, reversible)* Debloat Fire OS first:
  - Fire HD 10 (9th Gen `KFMAWI`): `zsh scripts/debloat_fire_hd10.sh`
  - Fire HD 8 (10th Gen `KFONWI`): `zsh scripts/debloat_fire_hd8.sh`
- Build and install the native kiosk app pointing at your Hub IP:
  ```bash
  bash android-kiosk/install_to_fire.sh --url http://<your-hub-ip>:3456
  ```
- Tap **Pair This Tablet** and enter the 6-character code generated in **Settings** (or Step 4 of the Setup Guide).
- **Tip:** Tap the **top-left corner 5 times** anytime to open the hidden Kiosk Settings menu.

### 3. Flash the Optional Waveshare AMOLED 1.75C Companion

1. Copy `amoled-companion/main/wifi_secrets.example.h` → `amoled-companion/main/wifi_secrets.h` (gitignored) and enter your 2.4 GHz Wi-Fi credentials.
2. Copy `amoled-companion/main/device_secrets.example.h` → `amoled-companion/main/device_secrets.h` (gitignored) and enter your Hub URL + token from your server's `data/.amoled_token`.
3. Source ESP-IDF v5.5+ and flash once over USB (`source amoled-companion/idf_env.sh && cd amoled-companion && idf.py build && idf.py flash`). Subsequent firmware updates can be pushed wirelessly via the Hub's `data/amoled_ota/firmware.bin`.

---

## Security & Privacy Notes

- **LAN-Only Guard Enabled by Default:** Even when bound to `HOST=0.0.0.0`, Family Hub inspects the TCP peer IP (`trust proxy: false`) and **blocks any request from outside your private home network or Tailscale subnet (`403 Forbidden`)**. This prevents accidental router port-forwarding from exposing your home to the public internet.
- **Never Port-Forward to the Public Internet:** If you want remote access to your Hub while away from home, use a private VPN such as **Tailscale** or **WireGuard** instead of opening ports on your router.
- **Optional Pi Firewall (`ufw`):** On a Raspberry Pi, you can add an extra OS-level layer limiting ports to private LAN ranges only:
  ```bash
  sudo apt-get install -y ufw
  sudo ufw default deny incoming
  sudo ufw allow from 192.168.0.0/16 to any port 22,3456,3443 proto tcp
  sudo ufw allow from 10.0.0.0/8 to any port 22,3456,3443 proto tcp
  sudo ufw allow from 100.64.0.0/10 to any port 22,3456,3443 proto tcp # optional: Tailscale
  sudo ufw enable
  ```
- **Encrypted Credentials & OAuth Tokens at Rest:** Integration credentials (`data/integrations.json`) and Spotify/Google OAuth tokens (`data/*_tokens.json`) are encrypted locally with **AES-256-GCM** (`chmod 0600`).
- **Hardened Pi Sandbox:** `deploy/family-hub.service` runs with `ProtectSystem=strict`, `ProtectHome=read-only`, `ReadWritePaths=<app>/data`, `NoNewPrivileges=true`, and `UMask=0077` so the server can only write inside `data/`.
- **Strict Auth & RBAC:** Every `/api/*` endpoint requires an `HttpOnly` session cookie + CSRF token, with Parent-only RBAC on admin/integration routes and strict failed-login rate limiting.
- **Zero Tracked Secrets:** `data/`, `.env`, `*.keystore`, `*.apk`, and `amoled-companion/main/*_secrets.h` are strictly gitignored. Run `bash scripts/check_public_safety.sh` before any commit or push.

## Licence

MIT — see [LICENSE](LICENSE).
