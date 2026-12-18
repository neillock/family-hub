#pragma once

#include "lvgl.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Launch the Times Table Rockstars quick-fire multiplication game inside `parent`.
 *        Supports 1x-12x multi-level progression, 10-second multiple choice rounds,
 *        Rockstar ranks, coins/stars saved in NVS flash, and onboard speaker riffs.
 *        Swipe up from the bottom edge or tap Backstage invokes `on_exit_cb`.
 *        Must be called while holding display_fast_lock().
 */
void rockstars_game_create(lv_obj_t *parent, void (*on_exit_cb)(void));

/**
 * @brief Cleanly stop all game timers and free game state.
 *        Must be called while holding display_fast_lock().
 */
void rockstars_game_destroy(void);

#ifdef __cplusplus
}
#endif
