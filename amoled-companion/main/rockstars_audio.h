#pragma once

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    ROCK_SFX_CORRECT = 0,
    ROCK_SFX_STREAK_BIG,
    ROCK_SFX_WRONG,
    ROCK_SFX_TICK,
    ROCK_SFX_TICK_URGENT,
    ROCK_SFX_VICTORY,
    ROCK_SFX_TAP,
} rock_sfx_t;

/**
 * @brief Initialize the onboard ES8311 speaker synth worker (safe if called multiple times).
 */
void rockstars_audio_init(void);

/**
 * @brief Enable or mute sound effects.
 */
void rockstars_audio_set_enabled(bool enabled);

/**
 * @brief Query whether sound effects are enabled.
 */
bool rockstars_audio_is_enabled(void);

/**
 * @brief Queue a non-blocking rock synth sound effect (with optional streak pitch boost).
 */
void rockstars_audio_play(rock_sfx_t sfx, int streak);

#ifdef __cplusplus
}
#endif
