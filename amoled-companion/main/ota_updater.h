#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    bool updating;
    int progress_pct;      /* 0..100 while downloading */
    char status[64];       /* Human-readable status for Settings / toast */
} ota_status_t;

/**
 * @brief Confirm the currently running OTA slot as valid so the bootloader
 *        does not roll back on next reboot. Call once display & launcher boot cleanly.
 */
void ota_updater_confirm_running_app(void);

/**
 * @brief Query Pi Hub (/api/amoled/ota/info). If a newer firmware ELF SHA256
 *        is staged, stream it into the inactive OTA partition, verify, and reboot.
 *        Safe to call from Core 0 background worker when Wi-Fi is connected.
 */
void ota_updater_check_and_apply(bool manual_request);

/**
 * @brief Thread-safe snapshot of current OTA status/progress for UI display.
 */
void ota_updater_get_status(ota_status_t *out);

#ifdef __cplusplus
}
#endif
