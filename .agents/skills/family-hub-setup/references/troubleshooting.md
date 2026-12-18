# Family Hub Setup — Troubleshooting Runbook

## 1. Amazon Fire Tablet & ADB
- **`adb devices` shows nothing:** 90% of the time this is a **charge-only USB cable** or a USB-C hub issue. Swap to a known data-capable USB cable plugged directly into the computer, unlock the Fire tablet screen, and check for the *"Allow USB debugging?"* popup.
- **Need to change the Hub URL or exit the Kiosk app:** Tap the **top-left corner 5 times** within 3 seconds to open the hidden **Family Hub Kiosk** dialog (change URL, switch between HTTP `:3456` and HTTPS `:3443`, trigger Sleep/Wake, or open Android Settings). If the Hub is unreachable, tapping anywhere on the *"Connecting to Family Hub…"* overlay also opens the dialog.
- **Want to undo Fire OS debloating:** Re-connect the Fire tablet via USB and run `zsh scripts/restore_fire_hd10.sh` or `zsh scripts/restore_fire_hd8.sh`.

## 2. Sonos Discovery on Mesh Routers (Eero, Deco, UniFi, Orbi)
- Some mesh routers block UDP SSDP/mDNS multicast packets between Wi-Fi nodes and wired Ethernet.
- **Fix:** Open **Settings → Guided Integrations Setup → Sonos Speakers**, open the official Sonos app (*Settings → About My System*), copy **any one** speaker's local IP address (e.g. `192.168.1.50`), paste it into **Fallback Speaker IP(s)**, and click **Save & Scan Network**. Family Hub will query that single speaker's ZoneGroupTopology XML to discover every Sonos speaker in your home automatically.

## 3. Spotify "INVALID_CLIENT: Invalid redirect URI"
- Spotify strictly forbids private LAN IPs (like `http://192.168.1.50:...`) and `localhost` as OAuth Redirect URIs — it requires an explicit **`127.0.0.1` loopback URI** (default: `http://127.0.0.1:8000/auth/spotify/callback`).
- **Fix:** Copy the exact URI shown inside **Settings → Guided Integrations Setup → Spotify**, paste it into your app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard), click **Save** on Spotify's site, then sign in. When your browser lands on the unreachable `127.0.0.1` page, copy the entire URL from the address bar (including `?code=...&state=...`) and paste it back into the Hub!
- Note: Playing Spotify tracks directly onto Sonos speakers requires **Spotify Premium** linked inside the official Sonos app.

## 4. Tapo / Kasa Smart Plugs & Bulbs
- **Discovery finds 0 devices or returns an authentication error:** Open the **Tapo** mobile app → **Me → Third-Party Services → Third-Party Compatibility** and toggle it **ON**.
- **One plug is missed by UDP broadcast:** Find its IP in your router's DHCP list (or the Tapo app → Device Info) and add it to **Extra Device IPs** inside **Settings → Guided Integrations Setup → Tapo & Kasa**.

## 5. Govee Smart Lights
- Open the **Govee Home** app → tap your light → gear icon → toggle **LAN Control ON** (wait ~1 minute after turning it on for the toggle to appear if just added to Wi-Fi). Then click **Scan LAN for Govee Lights** in Settings.

## 6. Waveshare ESP32-S3-Touch-AMOLED-1.75C
- **Flashing fails to connect:** Hold the **BOOT** button while tapping **RESET**, then release **BOOT** to enter USB download mode.
- **Wi-Fi won't connect:** ESP32-S3 supports **2.4 GHz Wi-Fi only** (WPA2/WPA3-transition). Check `main/wifi_secrets.h`.
- **Wireless OTA updates:** After the first full dual-OTA USB flash (`@flash_args`), placing a new `firmware.bin` into the Hub's `data/amoled_ota/firmware.bin` allows wireless updates from **Settings → Connected Devices → Check OTA**.
