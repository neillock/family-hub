#pragma once

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Build and start the interactive cartoony desk-buddy screensaver.
 *        Must be called while holding display_fast_lock().
 */
void buddy_screensaver_create(void);

#ifdef __cplusplus
}
#endif
