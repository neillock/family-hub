#pragma once

#include <stdbool.h>
#include "lvgl.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Start Wi-Fi and the Jukebox background worker immediately on boot so
 *        Wi-Fi stays connected in the background (with low-power modem sleep
 *        when Jukebox is closed) and album art is pre-cached for instant open.
 */
void jukebox_background_start(void);

/**
 * @brief Returns true when background Wi-Fi is connected with an IP address.
 */
bool jukebox_is_wifi_connected(void);

typedef struct {
    bool valid;
    bool paused;
    bool terminated;
    bool sleep_now;
    bool playing;
    bool any_playing;
    int idle_sleep_min;
    int cmd_seq;
    char cmd[24];
} jukebox_device_ctrl_t;

/**
 * @brief Request an immediate Wi-Fi OTA update check from the Pi Hub.
 */
void jukebox_trigger_ota_check(void);

/**
 * @brief Read the latest Hub device control state (pause/terminate/sleep schedule/commands).
 */
void jukebox_get_device_ctrl(jukebox_device_ctrl_t *out);

/**
 * @brief Create and start the Jukebox spinning-CD companion app inside `parent`.
 *        Controls:
 *          - Tap: Play / Pause
 *          - Swipe Left / Right: Next / Previous track
 *          - Swipe Up / Down: Switch Sonos room
 *          - Physical BOOT button: Return to Home Launcher
 *        Must be called while holding display_fast_lock().
 */
void jukebox_app_create(lv_obj_t *parent, void (*on_exit_cb)(void));

/**
 * @brief Cleanly stop UI timers and detach LVGL widgets.
 *        Safe to call even if Jukebox was not active.
 *        Must be called while holding display_fast_lock().
 */
void jukebox_app_destroy(void);

#ifdef __cplusplus
}
#endif
