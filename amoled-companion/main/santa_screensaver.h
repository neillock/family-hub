#pragma once

#include "lvgl.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Build and start the animated festive character screensaver inside `parent`.
 *        Swipe up from the bottom edge invokes `on_exit_cb` (if non-NULL).
 *        Must be called while holding display_fast_lock().
 */
void santa_screensaver_create(lv_obj_t *parent, void (*on_exit_cb)(void));

/**
 * @brief Cleanly stop timers and free all widgets created by santa_screensaver_create().
 *        Must be called while holding display_fast_lock().
 */
void santa_screensaver_destroy(void);

#ifdef __cplusplus
}
#endif
