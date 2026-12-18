#include "rockstars_audio.h"

#include <math.h>
#include <stdint.h>
#include <string.h>

#include "bsp/esp32_s3_touch_amoled_1_75.h"
#include "esp_codec_dev.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"

static const char *TAG = "rock_audio";

#define AUDIO_SAMPLE_RATE 22050
#define AUDIO_CHUNK_SAMPLES 512

typedef struct {
    rock_sfx_t sfx;
    int streak;
} sfx_cmd_t;

static esp_codec_dev_handle_t s_spk = NULL;
static QueueHandle_t s_queue = NULL;
static bool s_inited = false;
static bool s_enabled = true;

static void synth_tone(float freq1, float freq2, int duration_ms, float volume, bool rock_overdrive)
{
    if (!s_spk || !s_enabled) return;

    int total_samples = (AUDIO_SAMPLE_RATE * duration_ms) / 1000;
    int16_t buf[AUDIO_CHUNK_SAMPLES];
    int rendered = 0;

    while (rendered < total_samples) {
        int n = total_samples - rendered;
        if (n > AUDIO_CHUNK_SAMPLES) n = AUDIO_CHUNK_SAMPLES;

        for (int i = 0; i < n; i++) {
            int idx = rendered + i;
            float t = (float)idx / (float)AUDIO_SAMPLE_RATE;
            float progress = (float)idx / (float)total_samples;

            /* Fast attack, smooth exponential release */
            float env = 1.0f;
            if (idx < 140) {
                env = (float)idx / 140.0f;
            } else {
                env = expf(-3.2f * progress);
            }

            float w1 = sinf(2.0f * (float)M_PI * freq1 * t);
            float w2 = (freq2 > 1.0f) ? sinf(2.0f * (float)M_PI * freq2 * t) : 0.0f;
            float s = (freq2 > 1.0f) ? (0.62f * w1 + 0.38f * w2) : w1;

            if (rock_overdrive) {
                /* Warm electric-guitar soft clipping + 2nd harmonic */
                float harm = 0.25f * sinf(4.0f * (float)M_PI * freq1 * t);
                s = tanhf((s + harm) * 2.1f);
            }

            float out = s * env * volume * 18000.0f;
            if (out > 30000.0f) out = 30000.0f;
            if (out < -30000.0f) out = -30000.0f;
            buf[i] = (int16_t)out;
        }

        esp_codec_dev_write(s_spk, buf, n * sizeof(int16_t));
        rendered += n;
    }
}

static void synth_silence(int duration_ms)
{
    if (!s_spk) return;
    int total_samples = (AUDIO_SAMPLE_RATE * duration_ms) / 1000;
    int16_t zeros[AUDIO_CHUNK_SAMPLES];
    memset(zeros, 0, sizeof(zeros));

    int sent = 0;
    while (sent < total_samples) {
        int n = total_samples - sent;
        if (n > AUDIO_CHUNK_SAMPLES) n = AUDIO_CHUNK_SAMPLES;
        esp_codec_dev_write(s_spk, zeros, n * sizeof(int16_t));
        sent += n;
    }
}

static void audio_worker_task(void *arg)
{
    (void)arg;
    sfx_cmd_t cmd;

    while (1) {
        if (xQueueReceive(s_queue, &cmd, portMAX_DELAY) != pdTRUE) {
            continue;
        }
        if (!s_enabled || !s_spk) {
            continue;
        }

        /* Drain stale queued sounds if kid taps rapidly, keep latest */
        while (xQueueReceive(s_queue, &cmd, 0) == pdTRUE) {
            /* keep newest */
        }

        static const float roots[8] = {
            261.63f, 293.66f, 329.63f, 349.23f,
            392.00f, 440.00f, 493.88f, 523.25f
        };

        switch (cmd.sfx) {
        case ROCK_SFX_TAP:
            synth_tone(660.0f, 0.0f, 35, 0.35f, false);
            break;

        case ROCK_SFX_CORRECT: {
            int idx = cmd.streak - 1;
            if (idx < 0) idx = 0;
            if (idx > 7) idx = 7;
            float r = roots[idx];
            /* Crunchy electric guitar power chord (root + fifth) */
            synth_tone(r, r * 1.498f, 150, 0.55f, true);
            synth_tone(r * 2.0f, r * 1.498f, 120, 0.45f, false);
            break;
        }

        case ROCK_SFX_STREAK_BIG: {
            /* Big 5-streak celebratory rock arpeggio! */
            synth_tone(392.00f, 587.33f, 95, 0.55f, true);
            synth_tone(493.88f, 739.99f, 95, 0.55f, true);
            synth_tone(587.33f, 880.00f, 110, 0.58f, true);
            synth_tone(783.99f, 1174.66f, 200, 0.62f, true);
            break;
        }

        case ROCK_SFX_WRONG:
            /* Gentle, non-harsh muted low pluck */
            synth_tone(220.0f, 0.0f, 110, 0.42f, false);
            synth_tone(174.61f, 0.0f, 150, 0.38f, false);
            break;

        case ROCK_SFX_TICK:
            synth_tone(780.0f, 0.0f, 38, 0.30f, false);
            break;

        case ROCK_SFX_TICK_URGENT:
            synth_tone(1046.5f, 0.0f, 48, 0.42f, false);
            break;

        case ROCK_SFX_VICTORY:
            synth_tone(392.00f, 196.00f, 110, 0.55f, true);
            synth_tone(493.88f, 246.94f, 110, 0.55f, true);
            synth_tone(587.33f, 293.66f, 120, 0.58f, true);
            synth_tone(783.99f, 392.00f, 260, 0.65f, true);
            break;
        }

        synth_silence(20);
    }
}

void rockstars_audio_init(void)
{
    if (s_inited) return;
    s_inited = true;

    s_spk = bsp_audio_codec_speaker_init();
    if (!s_spk) {
        ESP_LOGW(TAG, "Speaker codec init unavailable; running silently");
        return;
    }

    esp_codec_dev_sample_info_t fs = {
        .bits_per_sample = 16,
        .channel = 1,
        .channel_mask = 0,
        .sample_rate = AUDIO_SAMPLE_RATE,
        .mclk_multiple = 0,
    };
    esp_codec_dev_set_out_vol(s_spk, 72);
    if (esp_codec_dev_open(s_spk, &fs) != ESP_OK) {
        ESP_LOGW(TAG, "Failed to open speaker codec; running silently");
        s_spk = NULL;
        return;
    }

    s_queue = xQueueCreate(6, sizeof(sfx_cmd_t));
    if (s_queue) {
        xTaskCreatePinnedToCore(audio_worker_task, "rock_audio", 4096, NULL, 4, NULL, 0);
        ESP_LOGI(TAG, "Rockstars speaker synth ready (ES8311 @ 22.05 kHz)");
    }
}

void rockstars_audio_set_enabled(bool enabled)
{
    s_enabled = enabled;
}

bool rockstars_audio_is_enabled(void)
{
    return s_enabled;
}

void rockstars_audio_play(rock_sfx_t sfx, int streak)
{
    if (!s_enabled || !s_queue) return;
    sfx_cmd_t cmd = { .sfx = sfx, .streak = streak };
    xQueueSend(s_queue, &cmd, 0);
}
