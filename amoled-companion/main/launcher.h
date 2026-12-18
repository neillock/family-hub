#pragma once

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Initialize the Home Launcher, app switcher, sleep/wake manager,
 *        and physical BOOT (GPIO 0) Home/Sleep button.
 *        Must be called while holding display_fast_lock().
 */
void launcher_start(void);

#ifdef __cplusplus
}
#endif
