#include "buddy_screensaver.h"

#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

#include "display_fast.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "lvgl.h"

static const char *TAG = "buddy";

#define SCREEN_W AMOLED_H_RES
#define SCREEN_H AMOLED_V_RES
#define CENTER_X (SCREEN_W / 2)
#define CENTER_Y (SCREEN_H / 2)

#define NUM_SPARKLES 8
#define NUM_ZZZ      3

typedef enum {
    MOOD_IDLE = 0,
    MOOD_TRACKING,
    MOOD_HAPPY,
    MOOD_SURPRISED,
    MOOD_WINK_LEFT,
    MOOD_WINK_RIGHT,
    MOOD_BOOP,
    MOOD_CURIOUS,
    MOOD_SLEEPY,
    MOOD_ASLEEP,
} buddy_mood_t;

typedef struct {
    const char *name;
    uint32_t eye_hex;
    uint32_t blush_hex;
    uint32_t accent_hex;
} buddy_theme_t;

static const buddy_theme_t s_themes[] = {
    {"Aqua Bot",    0x38F3FF, 0xFF6B9D, 0x7CFFE8},
    {"Sunny Slime", 0xFFD166, 0xFF7B54, 0xFFF3B0},
    {"Berry Peach", 0xFF70A6, 0xFF9770, 0xFFD6E0},
    {"Mint Ghost",  0x4DFFA6, 0x5CE1E6, 0xB8FFD9},
    {"Violet Spark",0xB388FF, 0xFF6B9D, 0xE0C3FC},
};
#define NUM_THEMES (sizeof(s_themes) / sizeof(s_themes[0]))

/* Spring scalar helper */
typedef struct {
    float val;
    float vel;
    float target;
} spring_t;

static inline void spring_init(spring_t *s, float v)
{
    s->val = v;
    s->vel = 0.0f;
    s->target = v;
}

static inline void spring_step(spring_t *s, float stiffness, float damping, float dt)
{
    float force = (s->target - s->val) * stiffness;
    s->vel += force * dt;
    s->vel *= expf(-damping * dt);
    s->val += s->vel * dt;
}

typedef struct {
    lv_obj_t *obj;
    float x, y;
    float vx, vy;
    float life;
    float max_life;
    bool active;
} sparkle_t;

typedef struct {
    lv_obj_t *lbl;
    float x, y;
    float phase;
    bool active;
} zzz_t;

/* Visual widgets */
static lv_obj_t *s_root = NULL;

/* Left & right eyes (0 = left, 1 = right) */
static lv_obj_t *s_eye_bg[2];
static lv_obj_t *s_pupil[2];
static lv_obj_t *s_shine_big[2];
static lv_obj_t *s_shine_sm[2];
static lv_obj_t *s_lid_top[2];
static lv_obj_t *s_lid_bot[2];
static lv_obj_t *s_brow[2];

/* Cheeks & mouth */
static lv_obj_t *s_cheek[2];
static lv_obj_t *s_mouth_outer = NULL;
static lv_obj_t *s_mouth_inner = NULL;
static lv_obj_t *s_mouth_mask = NULL;
static lv_obj_t *s_tongue = NULL;

/* Ambient & particles */
static lv_obj_t *s_rim_glow = NULL;
static sparkle_t s_sparkles[NUM_SPARKLES];
static zzz_t s_zzz[NUM_ZZZ];

/* State & springs */
static buddy_mood_t s_mood = MOOD_IDLE;
static int s_theme_idx = 0;
static int s_brightness_step = 0; /* 90%, 55%, 25% */

static spring_t s_face_x, s_face_y;
static spring_t s_gaze_x, s_gaze_y;
static spring_t s_eye_w[2], s_eye_h[2];
static spring_t s_lid_t[2], s_lid_b[2]; /* 0.0 = open, 1.0 = closed */
static spring_t s_pupil_scale;
static spring_t s_blush_opa;
static spring_t s_mouth_w, s_mouth_h, s_mouth_smile; /* smile: +1 happy, 0 O-mouth, -0.4 meh */
static spring_t s_brow_y[2];

/* Timing */
static int64_t s_last_frame_us = 0;
static int64_t s_last_touch_us = 0;
static int64_t s_mood_until_us = 0;
static int64_t s_next_blink_us = 0;
static int64_t s_blink_end_us = 0;
static int64_t s_next_saccade_us = 0;
static int64_t s_next_idle_emote_us = 0;
static bool s_double_blink_pending = false;
static float s_time_sec = 0.0f;

/* Touch gesture tracking */
static bool s_touch_down = false;
static int32_t s_press_x = 0, s_press_y = 0;
static int32_t s_last_tx = 0, s_last_ty = 0;
static int64_t s_press_start_us = 0;
static int64_t s_last_tap_us = 0;
static float s_rub_accum = 0.0f;
static bool s_long_press_fired = false;

static float rand_range(float lo, float hi)
{
    uint32_t r = esp_random();
    return lo + ((float)r / (float)UINT32_MAX) * (hi - lo);
}

static void apply_theme_colors(void)
{
    const buddy_theme_t *th = &s_themes[s_theme_idx];
    lv_color_t eye_c = lv_color_hex(th->eye_hex);
    lv_color_t blush_c = lv_color_hex(th->blush_hex);
    lv_color_t accent_c = lv_color_hex(th->accent_hex);

    for (int i = 0; i < 2; i++) {
        lv_obj_set_style_bg_color(s_eye_bg[i], eye_c, 0);
        lv_obj_set_style_bg_color(s_brow[i], accent_c, 0);
        lv_obj_set_style_bg_color(s_cheek[i], blush_c, 0);
    }
    lv_obj_set_style_bg_color(s_mouth_outer, eye_c, 0);
    lv_obj_set_style_border_color(s_rim_glow, eye_c, 0);
}

static void spawn_sparkles(float cx, float cy, int count, uint32_t color_hex, bool float_up)
{
    int spawned = 0;
    for (int i = 0; i < NUM_SPARKLES && spawned < count; i++) {
        if (!s_sparkles[i].active) {
            sparkle_t *sp = &s_sparkles[i];
            sp->active = true;
            sp->x = cx + rand_range(-28.0f, 28.0f);
            sp->y = cy + rand_range(-18.0f, 18.0f);
            if (float_up) {
                sp->vx = rand_range(-38.0f, 38.0f);
                sp->vy = rand_range(-120.0f, -65.0f);
                sp->max_life = rand_range(0.65f, 1.05f);
            } else {
                float ang = rand_range(0.0f, 6.283185f);
                float spd = rand_range(95.0f, 210.0f);
                sp->vx = cosf(ang) * spd;
                sp->vy = sinf(ang) * spd;
                sp->max_life = rand_range(0.42f, 0.72f);
            }
            sp->life = sp->max_life;
            int sz = (int)rand_range(10.0f, 20.0f);
            lv_obj_set_size(sp->obj, sz, sz);
            lv_obj_set_style_bg_color(sp->obj, lv_color_hex(color_hex), 0);
            lv_obj_set_style_opa(sp->obj, LV_OPA_COVER, 0);
            lv_obj_set_pos(sp->obj, (int32_t)sp->x, (int32_t)sp->y);
            lv_obj_set_flag(sp->obj, LV_OBJ_FLAG_HIDDEN, false);
            spawned++;
        }
    }
}

static void set_mood(buddy_mood_t mood, int64_t duration_ms)
{
    s_mood = mood;
    int64_t now = esp_timer_get_time();
    s_mood_until_us = (duration_ms > 0) ? (now + duration_ms * 1000LL) : 0;

    if (mood != MOOD_ASLEEP) {
        for (int i = 0; i < NUM_ZZZ; i++) {
            s_zzz[i].active = false;
            lv_obj_set_flag(s_zzz[i].lbl, LV_OBJ_FLAG_HIDDEN, true);
        }
    }
}

static void trigger_blink(int64_t now, bool allow_double)
{
    s_blink_end_us = now + 135000LL; /* 135 ms crisp blink */
    s_next_blink_us = now + (int64_t)rand_range(2400000.0f, 5200000.0f);
    if (allow_double && (esp_random() % 5 == 0)) {
        s_double_blink_pending = true;
    }
}

/* Touch event handler covering the entire round display */
static void screen_touch_cb(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    lv_indev_t *indev = lv_indev_active();
    if (!indev) return;

    lv_point_t pt;
    lv_indev_get_point(indev, &pt);
    int64_t now = esp_timer_get_time();

    if (code == LV_EVENT_PRESSED) {
        bool was_asleep = (s_mood == MOOD_ASLEEP || s_mood == MOOD_SLEEPY);
        s_touch_down = true;
        s_press_x = pt.x;
        s_press_y = pt.y;
        s_last_tx = pt.x;
        s_last_ty = pt.y;
        s_press_start_us = now;
        s_last_touch_us = now;
        s_rub_accum = 0.0f;
        s_long_press_fired = false;

        if (was_asleep) {
            /* Cute startled wake-up! */
            set_mood(MOOD_SURPRISED, 900);
            s_face_y.vel = -260.0f;
            spawn_sparkles(CENTER_X, CENTER_Y - 40, 5, s_themes[s_theme_idx].accent_hex, false);
            return;
        }

        /* Double-tap anywhere -> cycle color palette! */
        if (now - s_last_tap_us < 340000LL) {
            s_theme_idx = (s_theme_idx + 1) % NUM_THEMES;
            apply_theme_colors();
            set_mood(MOOD_HAPPY, 1300);
            s_face_y.vel = -280.0f;
            spawn_sparkles(pt.x, pt.y, 7, s_themes[s_theme_idx].eye_hex, false);
            s_last_tap_us = 0;
            ESP_LOGI(TAG, "Theme -> %s", s_themes[s_theme_idx].name);
            return;
        }
        s_last_tap_us = now;

        /* Check hit zones: Left eye, Right eye, Nose/Boop center */
        int32_t lx = CENTER_X - 82 + (int32_t)s_face_x.val;
        int32_t rx = CENTER_X + 82 + (int32_t)s_face_x.val;
        int32_t ey = CENTER_Y - 22 + (int32_t)s_face_y.val;

        int32_t dlx = pt.x - lx, dly = pt.y - ey;
        int32_t drx = pt.x - rx, dry = pt.y - ey;
        int32_t dnx = pt.x - (CENTER_X + (int32_t)s_face_x.val);
        int32_t dny = pt.y - (CENTER_Y + 46 + (int32_t)s_face_y.val);

        if (dlx * dlx + dly * dly < 64 * 64) {
            /* Poked left eye! */
            set_mood(MOOD_WINK_LEFT, 950);
            s_face_x.vel = 220.0f;
            s_face_y.vel = -180.0f;
            spawn_sparkles(lx, ey, 5, 0xFFD166, false);
        } else if (drx * drx + dry * dry < 64 * 64) {
            /* Poked right eye! */
            set_mood(MOOD_WINK_RIGHT, 950);
            s_face_x.vel = -220.0f;
            s_face_y.vel = -180.0f;
            spawn_sparkles(rx, ey, 5, 0xFFD166, false);
        } else if (dnx * dnx + dny * dny < 62 * 62) {
            /* Nose / mouth BOOP! */
            set_mood(MOOD_BOOP, 1200);
            s_face_y.vel = -310.0f;
            spawn_sparkles(CENTER_X, CENTER_Y + 30, 6, s_themes[s_theme_idx].blush_hex, true);
        } else {
            /* Track finger smoothly */
            set_mood(MOOD_TRACKING, 0);
        }
    } else if (code == LV_EVENT_PRESSING && s_touch_down) {
        s_last_touch_us = now;
        int32_t dx = pt.x - s_last_tx;
        int32_t dy = pt.y - s_last_ty;
        float step = sqrtf((float)(dx * dx + dy * dy));
        s_last_tx = pt.x;
        s_last_ty = pt.y;

        /* Petting gesture on forehead or cheeks (gentle back-and-forth rub) */
        if (step > 2.5f && pt.y < CENTER_Y + 20) {
            s_rub_accum += step;
            if (s_rub_accum > 70.0f) {
                set_mood(MOOD_HAPPY, 1400);
                s_rub_accum = 25.0f;
                s_face_y.vel = -110.0f;
                spawn_sparkles(pt.x, pt.y - 12, 2, s_themes[s_theme_idx].blush_hex, true);
            }
        }

        /* Long press while still (>1.1s, minimal movement) -> cycle brightness */
        int32_t total_dx = pt.x - s_press_x;
        int32_t total_dy = pt.y - s_press_y;
        if (!s_long_press_fired && (now - s_press_start_us > 1100000LL) &&
            (total_dx * total_dx + total_dy * total_dy < 28 * 28)) {
            s_long_press_fired = true;
            static const int levels[3] = {90, 55, 25};
            s_brightness_step = (s_brightness_step + 1) % 3;
            display_fast_set_brightness(levels[s_brightness_step]);
            trigger_blink(now, false);
            spawn_sparkles(CENTER_X, CENTER_Y - 120, 4, s_themes[s_theme_idx].accent_hex, true);
            ESP_LOGI(TAG, "Brightness -> %d%%", levels[s_brightness_step]);
        }

        /* Update gaze target toward finger */
        if (s_mood == MOOD_TRACKING || s_mood == MOOD_IDLE || s_mood == MOOD_CURIOUS) {
            float nx = ((float)pt.x - CENTER_X) / (SCREEN_W * 0.45f);
            float ny = ((float)pt.y - CENTER_Y) / (SCREEN_H * 0.45f);
            if (nx < -1.0f) nx = -1.0f;
            if (nx > 1.0f) nx = 1.0f;
            if (ny < -1.0f) ny = -1.0f;
            if (ny > 1.0f) ny = 1.0f;
            s_gaze_x.target = nx * 24.0f;
            s_gaze_y.target = ny * 22.0f;
            s_face_x.target = nx * 22.0f;
            s_face_y.target = ny * 18.0f;
        }
    } else if (code == LV_EVENT_RELEASED || code == LV_EVENT_PRESS_LOST) {
        s_touch_down = false;
        s_last_touch_us = now;
        if (s_mood == MOOD_TRACKING) {
            set_mood(MOOD_IDLE, 0);
            s_face_x.target = 0.0f;
            s_face_y.target = 0.0f;
            s_gaze_x.target = 0.0f;
            s_gaze_y.target = 0.0f;
        }
    }
}

/* 60 Hz animation, autonomous personality & spring solver */
static void buddy_tick_cb(lv_timer_t *t)
{
    (void)t;
    int64_t now = esp_timer_get_time();
    float dt = (float)(now - s_last_frame_us) / 1000000.0f;
    s_last_frame_us = now;
    if (dt <= 0.0f || dt > 0.06f) {
        dt = 0.016f;
    }
    s_time_sec += dt;

    /* Expire timed moods back to IDLE */
    if (s_mood_until_us > 0 && now >= s_mood_until_us && !s_touch_down) {
        set_mood(MOOD_IDLE, 0);
    }

    /* Autonomous idle personality when untouched */
    int64_t idle_us = now - s_last_touch_us;
    if (!s_touch_down) {
        if (s_mood == MOOD_IDLE) {
            if (idle_us > 28000000LL) {
                /* Drift into sleepy mode after 28 s */
                set_mood(MOOD_SLEEPY, 4500);
            } else {
                /* Occasional natural saccades (looking around) */
                if (now >= s_next_saccade_us) {
                    int choice = esp_random() % 5;
                    if (choice == 0) {
                        s_gaze_x.target = 0.0f;
                        s_gaze_y.target = 0.0f;
                        s_face_x.target = 0.0f;
                        s_face_y.target = 0.0f;
                    } else {
                        float gx = rand_range(-20.0f, 20.0f);
                        float gy = rand_range(-14.0f, 12.0f);
                        s_gaze_x.target = gx;
                        s_gaze_y.target = gy;
                        s_face_x.target = gx * 0.55f;
                        s_face_y.target = gy * 0.45f;
                    }
                    s_next_saccade_us = now + (int64_t)rand_range(1600000.0f, 3800000.0f);
                }

                /* Occasional spontaneous emote */
                if (now >= s_next_idle_emote_us) {
                    int em = esp_random() % 3;
                    if (em == 0) {
                        set_mood(MOOD_CURIOUS, 1800);
                    } else if (em == 1) {
                        set_mood(MOOD_HAPPY, 1500);
                        s_face_y.vel = -160.0f;
                    } else {
                        trigger_blink(now, true);
                    }
                    s_next_idle_emote_us = now + (int64_t)rand_range(5500000.0f, 11000000.0f);
                }
            }
        } else if (s_mood == MOOD_SLEEPY && s_mood_until_us > 0 && now >= s_mood_until_us - 100000LL) {
            set_mood(MOOD_ASLEEP, 0);
        }
    }

    /* Blink scheduler (only when awake) */
    bool blinking = false;
    if (s_mood != MOOD_ASLEEP && s_mood != MOOD_HAPPY && s_mood != MOOD_WINK_LEFT && s_mood != MOOD_WINK_RIGHT) {
        if (now >= s_next_blink_us) {
            trigger_blink(now, true);
        }
        if (now < s_blink_end_us) {
            blinking = true;
        } else if (s_double_blink_pending && now >= s_blink_end_us + 95000LL) {
            s_double_blink_pending = false;
            s_blink_end_us = now + 120000LL;
            blinking = true;
        }
    }

    /* Gentle organic breathing bob */
    float breath_y = sinf(s_time_sec * (s_mood == MOOD_ASLEEP ? 1.5f : 2.6f)) *
                     (s_mood == MOOD_ASLEEP ? 7.0f : 4.5f);

    /* Set target facial pose per mood */
    switch (s_mood) {
    case MOOD_IDLE:
        s_eye_w[0].target = 104.0f; s_eye_h[0].target = 122.0f;
        s_eye_w[1].target = 104.0f; s_eye_h[1].target = 122.0f;
        s_lid_t[0].target = 0.0f;   s_lid_b[0].target = 0.0f;
        s_lid_t[1].target = 0.0f;   s_lid_b[1].target = 0.0f;
        s_pupil_scale.target = 1.0f;
        s_blush_opa.target = 55.0f;
        s_mouth_w.target = 56.0f;   s_mouth_h.target = 28.0f; s_mouth_smile.target = 1.0f;
        s_brow_y[0].target = 0.0f;  s_brow_y[1].target = 0.0f;
        break;

    case MOOD_TRACKING:
        s_eye_w[0].target = 112.0f; s_eye_h[0].target = 132.0f;
        s_eye_w[1].target = 112.0f; s_eye_h[1].target = 132.0f;
        s_lid_t[0].target = 0.0f;   s_lid_b[0].target = 0.0f;
        s_lid_t[1].target = 0.0f;   s_lid_b[1].target = 0.0f;
        s_pupil_scale.target = 1.15f;
        s_blush_opa.target = 95.0f;
        s_mouth_w.target = 44.0f;   s_mouth_h.target = 26.0f; s_mouth_smile.target = 0.7f;
        s_brow_y[0].target = -12.0f; s_brow_y[1].target = -12.0f;
        break;

    case MOOD_HAPPY:
        /* Joyful ^ ^ curved smiling eyes via raised bottom eyelid */
        s_eye_w[0].target = 116.0f; s_eye_h[0].target = 108.0f;
        s_eye_w[1].target = 116.0f; s_eye_h[1].target = 108.0f;
        s_lid_t[0].target = 0.0f;   s_lid_b[0].target = 0.72f;
        s_lid_t[1].target = 0.0f;   s_lid_b[1].target = 0.72f;
        s_pupil_scale.target = 1.05f;
        s_blush_opa.target = 235.0f;
        s_mouth_w.target = 96.0f;   s_mouth_h.target = 56.0f; s_mouth_smile.target = 1.0f;
        s_brow_y[0].target = -16.0f; s_brow_y[1].target = -16.0f;
        s_face_x.target = sinf(s_time_sec * 9.0f) * 8.0f;
        s_face_y.target = -6.0f;
        break;

    case MOOD_SURPRISED:
        s_eye_w[0].target = 122.0f; s_eye_h[0].target = 142.0f;
        s_eye_w[1].target = 122.0f; s_eye_h[1].target = 142.0f;
        s_lid_t[0].target = 0.0f;   s_lid_b[0].target = 0.0f;
        s_lid_t[1].target = 0.0f;   s_lid_b[1].target = 0.0f;
        s_pupil_scale.target = 0.58f; /* Tiny shocked pupils! */
        s_blush_opa.target = 120.0f;
        s_mouth_w.target = 48.0f;   s_mouth_h.target = 58.0f; s_mouth_smile.target = 0.0f;
        s_brow_y[0].target = -26.0f; s_brow_y[1].target = -26.0f;
        break;

    case MOOD_WINK_LEFT:
        s_eye_w[0].target = 112.0f; s_eye_h[0].target = 96.0f;
        s_eye_w[1].target = 116.0f; s_eye_h[1].target = 134.0f;
        s_lid_t[0].target = 0.50f;  s_lid_b[0].target = 0.55f;
        s_lid_t[1].target = 0.0f;   s_lid_b[1].target = 0.0f;
        s_pupil_scale.target = 0.78f;
        s_blush_opa.target = 190.0f;
        s_mouth_w.target = 52.0f;   s_mouth_h.target = 40.0f; s_mouth_smile.target = 0.0f;
        s_brow_y[0].target = 10.0f; s_brow_y[1].target = -20.0f;
        break;

    case MOOD_WINK_RIGHT:
        s_eye_w[0].target = 116.0f; s_eye_h[0].target = 134.0f;
        s_eye_w[1].target = 112.0f; s_eye_h[1].target = 96.0f;
        s_lid_t[0].target = 0.0f;   s_lid_b[0].target = 0.0f;
        s_lid_t[1].target = 0.50f;  s_lid_b[1].target = 0.55f;
        s_pupil_scale.target = 0.78f;
        s_blush_opa.target = 190.0f;
        s_mouth_w.target = 52.0f;   s_mouth_h.target = 40.0f; s_mouth_smile.target = 0.0f;
        s_brow_y[0].target = -20.0f; s_brow_y[1].target = 10.0f;
        break;

    case MOOD_BOOP:
        /* Cute cross-eyed boop grin */
        s_eye_w[0].target = 114.0f; s_eye_h[0].target = 122.0f;
        s_eye_w[1].target = 114.0f; s_eye_h[1].target = 122.0f;
        s_lid_t[0].target = 0.0f;   s_lid_b[0].target = 0.42f;
        s_lid_t[1].target = 0.0f;   s_lid_b[1].target = 0.42f;
        s_pupil_scale.target = 1.10f;
        s_blush_opa.target = 245.0f;
        s_mouth_w.target = 80.0f;   s_mouth_h.target = 46.0f; s_mouth_smile.target = 1.0f;
        s_brow_y[0].target = -14.0f; s_brow_y[1].target = -14.0f;
        s_face_x.target = 0.0f;
        s_face_y.target = 4.0f;
        break;

    case MOOD_CURIOUS:
        /* One big eye + one squinted eye, tilted brows */
        s_eye_w[0].target = 118.0f; s_eye_h[0].target = 136.0f;
        s_eye_w[1].target = 96.0f;  s_eye_h[1].target = 104.0f;
        s_lid_t[0].target = 0.0f;   s_lid_b[0].target = 0.0f;
        s_lid_t[1].target = 0.30f;  s_lid_b[1].target = 0.12f;
        s_pupil_scale.target = 1.12f;
        s_blush_opa.target = 70.0f;
        s_mouth_w.target = 42.0f;   s_mouth_h.target = 24.0f; s_mouth_smile.target = 0.25f;
        s_brow_y[0].target = -22.0f; s_brow_y[1].target = 8.0f;
        break;

    case MOOD_SLEEPY:
        s_eye_w[0].target = 106.0f; s_eye_h[0].target = 112.0f;
        s_eye_w[1].target = 106.0f; s_eye_h[1].target = 112.0f;
        s_lid_t[0].target = 0.56f;  s_lid_b[0].target = 0.15f;
        s_lid_t[1].target = 0.56f;  s_lid_b[1].target = 0.15f;
        s_pupil_scale.target = 0.90f;
        s_blush_opa.target = 45.0f;
        /* Big sleepy yawn! */
        s_mouth_w.target = 44.0f;   s_mouth_h.target = 48.0f; s_mouth_smile.target = 0.0f;
        s_brow_y[0].target = 8.0f;  s_brow_y[1].target = 8.0f;
        s_face_x.target = 0.0f;
        s_face_y.target = 10.0f;
        s_gaze_x.target = 0.0f;
        s_gaze_y.target = 10.0f;
        break;

    case MOOD_ASLEEP:
        s_eye_w[0].target = 108.0f; s_eye_h[0].target = 100.0f;
        s_eye_w[1].target = 108.0f; s_eye_h[1].target = 100.0f;
        s_lid_t[0].target = 0.86f;  s_lid_b[0].target = 0.18f;
        s_lid_t[1].target = 0.86f;  s_lid_b[1].target = 0.18f;
        s_pupil_scale.target = 0.85f;
        s_blush_opa.target = 80.0f;
        {
            float breathe_m = 16.0f + sinf(s_time_sec * 1.5f) * 8.0f;
            s_mouth_w.target = breathe_m + 10.0f;
            s_mouth_h.target = breathe_m;
            s_mouth_smile.target = 0.0f;
        }
        s_brow_y[0].target = 16.0f; s_brow_y[1].target = 16.0f;
        s_face_x.target = 0.0f;
        s_face_y.target = 16.0f;
        break;
    }

    if (blinking) {
        s_lid_t[0].target = 0.96f;
        s_lid_t[1].target = 0.96f;
        s_lid_b[0].target = 0.15f;
        s_lid_b[1].target = 0.15f;
    }

    /* Step spring-damper physics */
    spring_step(&s_face_x, 120.0f, 12.0f, dt);
    spring_step(&s_face_y, 120.0f, 12.0f, dt);
    spring_step(&s_gaze_x, 220.0f, 16.0f, dt);
    spring_step(&s_gaze_y, 220.0f, 16.0f, dt);
    spring_step(&s_pupil_scale, 200.0f, 14.0f, dt);
    spring_step(&s_blush_opa, 80.0f, 10.0f, dt);
    spring_step(&s_mouth_w, 180.0f, 13.0f, dt);
    spring_step(&s_mouth_h, 180.0f, 13.0f, dt);
    spring_step(&s_mouth_smile, 160.0f, 14.0f, dt);

    for (int i = 0; i < 2; i++) {
        spring_step(&s_eye_w[i], 210.0f, 14.0f, dt);
        spring_step(&s_eye_h[i], 210.0f, 14.0f, dt);
        spring_step(&s_lid_t[i], blinking ? 520.0f : 240.0f, blinking ? 22.0f : 16.0f, dt);
        spring_step(&s_lid_b[i], 240.0f, 16.0f, dt);
        spring_step(&s_brow_y[i], 170.0f, 13.0f, dt);
    }

    /* Position & render eyes */
    float fx = s_face_x.val;
    float fy = s_face_y.val + breath_y;

    for (int i = 0; i < 2; i++) {
        float side = (i == 0) ? -1.0f : 1.0f;
        int32_t ew = (int32_t)fmaxf(40.0f, s_eye_w[i].val);
        int32_t eh = (int32_t)fmaxf(40.0f, s_eye_h[i].val);
        int32_t ex = (int32_t)(CENTER_X + side * 82.0f + fx) - ew / 2;
        int32_t ey = (int32_t)(CENTER_Y - 22.0f + fy) - eh / 2;

        lv_obj_set_pos(s_eye_bg[i], ex, ey);
        lv_obj_set_size(s_eye_bg[i], ew, eh);
        lv_obj_set_style_radius(s_eye_bg[i], ew / 2, 0);

        /* Pupil inside eye (cross-eyed slightly on BOOP!) */
        float pgx = s_gaze_x.val + ((s_mood == MOOD_BOOP) ? (-side * 18.0f) : 0.0f);
        float pgy = s_gaze_y.val + ((s_mood == MOOD_BOOP) ? 10.0f : 0.0f);
        int32_t pw = (int32_t)fmaxf(20.0f, 48.0f * s_pupil_scale.val);
        int32_t ph = (int32_t)fmaxf(22.0f, 56.0f * s_pupil_scale.val);
        int32_t px = (ew - pw) / 2 + (int32_t)pgx;
        int32_t py = (eh - ph) / 2 + (int32_t)pgy;

        lv_obj_set_size(s_pupil[i], pw, ph);
        lv_obj_set_pos(s_pupil[i], px, py);

        /* Glossy specular highlights */
        int32_t sh1 = (int32_t)fmaxf(8.0f, 17.0f * s_pupil_scale.val);
        int32_t sh2 = (int32_t)fmaxf(4.0f, 8.0f * s_pupil_scale.val);
        lv_obj_set_size(s_shine_big[i], sh1, sh1);
        lv_obj_set_pos(s_shine_big[i], px + pw / 5, py + ph / 6);
        lv_obj_set_size(s_shine_sm[i], sh2, sh2);
        lv_obj_set_pos(s_shine_sm[i], px + (pw * 3) / 5, py + (ph * 3) / 5);

        /* Top & bottom pure-black eyelid masks (clipped cleanly inside s_eye_bg) */
        float lt = fminf(1.05f, fmaxf(0.0f, s_lid_t[i].val));
        float lb = fminf(1.05f, fmaxf(0.0f, s_lid_b[i].val));
        int32_t th = (int32_t)(eh * lt);
        int32_t bh = (int32_t)(eh * lb);

        if (th >= 3) {
            lv_obj_set_flag(s_lid_top[i], LV_OBJ_FLAG_HIDDEN, false);
            lv_obj_set_size(s_lid_top[i], ew + 4, th);
            lv_obj_set_pos(s_lid_top[i], -2, 0);
        } else {
            lv_obj_set_flag(s_lid_top[i], LV_OBJ_FLAG_HIDDEN, true);
        }

        if (bh >= 3) {
            lv_obj_set_flag(s_lid_bot[i], LV_OBJ_FLAG_HIDDEN, false);
            lv_obj_set_size(s_lid_bot[i], ew + 12, bh + 28);
            lv_obj_set_pos(s_lid_bot[i], -6, eh - bh);
            lv_obj_set_style_radius(s_lid_bot[i], (ew + 12) / 2, 0);
        } else {
            lv_obj_set_flag(s_lid_bot[i], LV_OBJ_FLAG_HIDDEN, true);
        }

        /* Eyebrows */
        int32_t bw = 64;
        int32_t bx = (int32_t)(CENTER_X + side * 82.0f + fx * 1.05f) - bw / 2;
        int32_t by = ey - 24 + (int32_t)s_brow_y[i].val;
        lv_obj_set_pos(s_brow[i], bx, by);
        lv_obj_set_style_opa(s_brow[i], (s_mood == MOOD_ASLEEP) ? 90 : 215, 0);

        /* Rosy cheeks */
        int32_t chx = (int32_t)(CENTER_X + side * 124.0f + fx * 0.9f) - 27;
        int32_t chy = (int32_t)(CENTER_Y + 54.0f + fy * 0.9f) - 14;
        lv_obj_set_pos(s_cheek[i], chx, chy);
        int32_t b_opa = (int32_t)fminf(255.0f, fmaxf(0.0f, s_blush_opa.val));
        lv_obj_set_style_bg_opa(s_cheek[i], (lv_opa_t)b_opa, 0);
    }

    /* Render cartoon mouth (blends cleanly between open smile :D, curved smile :), and O) */
    int32_t mw = (int32_t)fmaxf(16.0f, s_mouth_w.val);
    int32_t mh = (int32_t)fmaxf(14.0f, s_mouth_h.val);
    int32_t mx = (int32_t)(CENTER_X + fx * 0.92f) - mw / 2;
    int32_t my = (int32_t)(CENTER_Y + 86.0f + fy * 0.92f) - mh / 2;

    lv_obj_set_pos(s_mouth_outer, mx, my);
    lv_obj_set_size(s_mouth_outer, mw, mh);
    lv_obj_set_style_radius(s_mouth_outer, mh / 2, 0);

    int32_t inner_pad = 7;
    int32_t iw = (mw > inner_pad * 2) ? (mw - inner_pad * 2) : 2;
    int32_t ih = (mh > inner_pad * 2) ? (mh - inner_pad * 2) : 2;
    lv_obj_set_pos(s_mouth_inner, inner_pad, inner_pad);
    lv_obj_set_size(s_mouth_inner, iw, ih);
    lv_obj_set_style_radius(s_mouth_inner, ih / 2, 0);

    /* Top mask cuts top half of mouth into a crisp smiling D or U curve */
    float sm = fminf(1.0f, fmaxf(0.0f, s_mouth_smile.val));
    int32_t mask_h = (int32_t)((mh * 0.56f) * sm);
    if (mask_h >= 2) {
        lv_obj_set_flag(s_mouth_mask, LV_OBJ_FLAG_HIDDEN, false);
        lv_obj_set_pos(s_mouth_mask, mx - 2, my - 2);
        lv_obj_set_size(s_mouth_mask, mw + 4, mask_h + 2);
    } else {
        lv_obj_set_flag(s_mouth_mask, LV_OBJ_FLAG_HIDDEN, true);
    }

    /* Cute pink tongue peeks out on big happy grins! */
    if (s_mood == MOOD_HAPPY || s_mood == MOOD_BOOP) {
        int32_t tw = mw / 2;
        int32_t th_t = mh / 3;
        lv_obj_set_size(s_tongue, tw, th_t);
        lv_obj_set_pos(s_tongue, (mw - tw) / 2, mh - th_t - 4);
        lv_obj_set_flag(s_tongue, LV_OBJ_FLAG_HIDDEN, false);
    } else {
        lv_obj_set_flag(s_tongue, LV_OBJ_FLAG_HIDDEN, true);
    }

    /* Update subtle circular rim glow */
    lv_opa_t rim_o = (s_mood == MOOD_HAPPY || s_mood == MOOD_BOOP) ? 140 :
                     (s_mood == MOOD_ASLEEP) ? 28 : 55;
    lv_obj_set_style_border_opa(s_rim_glow, rim_o, 0);

    /* Update sparkle particles */
    for (int i = 0; i < NUM_SPARKLES; i++) {
        sparkle_t *sp = &s_sparkles[i];
        if (!sp->active) continue;
        sp->life -= dt;
        if (sp->life <= 0.0f) {
            sp->active = false;
            lv_obj_set_flag(sp->obj, LV_OBJ_FLAG_HIDDEN, true);
            continue;
        }
        sp->x += sp->vx * dt;
        sp->y += sp->vy * dt;
        sp->vx *= 0.96f;
        sp->vy *= 0.97f;
        float alpha = sp->life / sp->max_life;
        lv_obj_set_pos(sp->obj, (int32_t)sp->x, (int32_t)sp->y);
        lv_obj_set_style_opa(sp->obj, (lv_opa_t)(alpha * 255.0f), 0);
    }

    /* Floating Z z z when asleep */
    if (s_mood == MOOD_ASLEEP) {
        for (int i = 0; i < NUM_ZZZ; i++) {
            zzz_t *z = &s_zzz[i];
            if (!z->active) {
                z->active = true;
                z->phase = (float)i * 0.33f;
                lv_obj_set_flag(z->lbl, LV_OBJ_FLAG_HIDDEN, false);
            }
            z->phase += dt * 0.35f;
            if (z->phase >= 1.0f) {
                z->phase -= 1.0f;
            }
            float p = z->phase;
            int32_t zx = (int32_t)(CENTER_X + 74.0f + p * 52.0f + sinf(p * 6.283f) * 10.0f);
            int32_t zy = (int32_t)(CENTER_Y - 62.0f - p * 105.0f);
            float alpha = (p < 0.2f) ? (p / 0.2f) : (p > 0.75f ? (1.0f - p) / 0.25f : 1.0f);
            lv_obj_set_pos(z->lbl, zx, zy);
            lv_obj_set_style_text_opa(z->lbl, (lv_opa_t)(alpha * 220.0f), 0);
        }
    }
}

static lv_obj_t *make_plain_box(lv_obj_t *parent, uint32_t hex_color, int32_t radius)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_set_style_bg_color(o, lv_color_hex(hex_color), 0);
    lv_obj_set_style_bg_opa(o, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(o, 0, 0);
    lv_obj_set_style_pad_all(o, 0, 0);
    lv_obj_set_style_radius(o, radius, 0);
    lv_obj_set_flag(o, LV_OBJ_FLAG_SCROLLABLE, false);
    lv_obj_set_flag(o, LV_OBJ_FLAG_CLICKABLE, false);
    return o;
}

void buddy_screensaver_create(void)
{
    lv_obj_t *scr = lv_screen_active();
    lv_obj_set_style_bg_color(scr, lv_color_hex(0x000000), 0);
    lv_obj_set_style_bg_opa(scr, LV_OPA_COVER, 0);
    lv_obj_set_flag(scr, LV_OBJ_FLAG_SCROLLABLE, false);

    s_root = lv_obj_create(scr);
    lv_obj_set_size(s_root, SCREEN_W, SCREEN_H);
    lv_obj_set_pos(s_root, 0, 0);
    lv_obj_set_style_bg_color(s_root, lv_color_hex(0x000000), 0);
    lv_obj_set_style_bg_opa(s_root, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(s_root, 0, 0);
    lv_obj_set_style_pad_all(s_root, 0, 0);
    lv_obj_set_flag(s_root, LV_OBJ_FLAG_SCROLLABLE, false);
    lv_obj_add_event_cb(s_root, screen_touch_cb, LV_EVENT_ALL, NULL);

    /* Subtle ambient glow ring hugging the circular AMOLED bezel */
    s_rim_glow = lv_obj_create(s_root);
    lv_obj_set_size(s_rim_glow, SCREEN_W - 8, SCREEN_H - 8);
    lv_obj_center(s_rim_glow);
    lv_obj_set_style_radius(s_rim_glow, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_opa(s_rim_glow, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(s_rim_glow, 4, 0);
    lv_obj_set_style_border_opa(s_rim_glow, 55, 0);
    lv_obj_set_flag(s_rim_glow, LV_OBJ_FLAG_CLICKABLE, false);

    /* Cheeks (behind eyes/mouth) */
    for (int i = 0; i < 2; i++) {
        s_cheek[i] = make_plain_box(s_root, 0xFF6B9D, LV_RADIUS_CIRCLE);
        lv_obj_set_size(s_cheek[i], 54, 28);
        lv_obj_set_style_bg_opa(s_cheek[i], 55, 0);
    }

    /* Mouth */
    s_mouth_outer = make_plain_box(s_root, 0x38F3FF, LV_RADIUS_CIRCLE);
    s_mouth_inner = make_plain_box(s_mouth_outer, 0x050810, LV_RADIUS_CIRCLE);
    s_tongue = make_plain_box(s_mouth_outer, 0xFF5C8A, LV_RADIUS_CIRCLE);
    lv_obj_set_flag(s_tongue, LV_OBJ_FLAG_HIDDEN, true);
    s_mouth_mask = make_plain_box(s_root, 0x000000, 0);

    /* Eyes, pupils, specular highlights, eyelid masks & brows */
    for (int i = 0; i < 2; i++) {
        s_eye_bg[i] = make_plain_box(s_root, 0x38F3FF, LV_RADIUS_CIRCLE);
        lv_obj_set_style_clip_corner(s_eye_bg[i], true, 0);

        s_pupil[i] = make_plain_box(s_eye_bg[i], 0x060A14, LV_RADIUS_CIRCLE);
        s_shine_big[i] = make_plain_box(s_eye_bg[i], 0xFFFFFF, LV_RADIUS_CIRCLE);
        s_shine_sm[i] = make_plain_box(s_eye_bg[i], 0xFFFFFF, LV_RADIUS_CIRCLE);

        s_lid_top[i] = make_plain_box(s_eye_bg[i], 0x000000, 0);
        s_lid_bot[i] = make_plain_box(s_eye_bg[i], 0x000000, LV_RADIUS_CIRCLE);
        lv_obj_set_flag(s_lid_top[i], LV_OBJ_FLAG_HIDDEN, true);
        lv_obj_set_flag(s_lid_bot[i], LV_OBJ_FLAG_HIDDEN, true);

        s_brow[i] = make_plain_box(s_root, 0x7CFFE8, LV_RADIUS_CIRCLE);
        lv_obj_set_size(s_brow[i], 64, 10);
    }

    /* Pre-allocated sparkle particle pool */
    for (int i = 0; i < NUM_SPARKLES; i++) {
        s_sparkles[i].obj = make_plain_box(s_root, 0xFFFFFF, LV_RADIUS_CIRCLE);
        s_sparkles[i].active = false;
        lv_obj_set_flag(s_sparkles[i].obj, LV_OBJ_FLAG_HIDDEN, true);
    }

    /* Sleepy floating Z labels */
    const lv_font_t *z_fonts[NUM_ZZZ] = {
        &lv_font_montserrat_20,
        &lv_font_montserrat_28,
        &lv_font_montserrat_32,
    };
    const char *z_chars[NUM_ZZZ] = {"z", "Z", "Z"};
    for (int i = 0; i < NUM_ZZZ; i++) {
        s_zzz[i].lbl = lv_label_create(s_root);
        lv_label_set_text(s_zzz[i].lbl, z_chars[i]);
        lv_obj_set_style_text_font(s_zzz[i].lbl, z_fonts[i], 0);
        lv_obj_set_style_text_color(s_zzz[i].lbl, lv_color_hex(0x94A3B8), 0);
        lv_obj_set_flag(s_zzz[i].lbl, LV_OBJ_FLAG_CLICKABLE, false);
        lv_obj_set_flag(s_zzz[i].lbl, LV_OBJ_FLAG_HIDDEN, true);
        s_zzz[i].active = false;
    }

    /* Initialize springs */
    spring_init(&s_face_x, 0.0f);
    spring_init(&s_face_y, 0.0f);
    spring_init(&s_gaze_x, 0.0f);
    spring_init(&s_gaze_y, 0.0f);
    spring_init(&s_pupil_scale, 1.0f);
    spring_init(&s_blush_opa, 55.0f);
    spring_init(&s_mouth_w, 56.0f);
    spring_init(&s_mouth_h, 28.0f);
    spring_init(&s_mouth_smile, 1.0f);
    for (int i = 0; i < 2; i++) {
        spring_init(&s_eye_w[i], 104.0f);
        spring_init(&s_eye_h[i], 122.0f);
        spring_init(&s_lid_t[i], 0.95f); /* Cute wake-up eye open on boot! */
        spring_init(&s_lid_b[i], 0.0f);
        spring_init(&s_brow_y[i], 0.0f);
    }

    apply_theme_colors();

    int64_t now = esp_timer_get_time();
    s_last_frame_us = now;
    s_last_touch_us = now;
    s_next_blink_us = now + 2600000LL;
    s_next_saccade_us = now + 1800000LL;
    s_next_idle_emote_us = now + 6000000LL;

    /* Position all elements cleanly before first render, then run at ~60 Hz */
    buddy_tick_cb(NULL);
    lv_timer_create(buddy_tick_cb, 16, NULL);
    ESP_LOGI(TAG, "Cartoon buddy screensaver active!");
}
