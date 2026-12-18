#include "santa_screensaver.h"

#include <math.h>
#include <stdbool.h>
#include <stdint.h>

#include "display_fast.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "lvgl.h"
#include "qmi8658.h"
#include "santa_assets.h"

static const char *TAG = "santa_saver";

#define NUM_SNOW   14
#define NUM_STEAM   4
#define NUM_LIGHTS  6

typedef enum {
    EXPR_REST = 0,
    EXPR_HAPPY,
    EXPR_SMIRK,
    EXPR_CURIOUS,
} expr_state_t;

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
    float base_spd;
    float sway_amp;
    float sway_freq;
    float phase;
    int sz;
} snow_flake_t;

typedef struct {
    lv_obj_t *obj;
    float phase;
    float x_off;
} steam_puff_t;

typedef struct {
    lv_obj_t *obj;
    int x, y, sz;
    float freq;
    float phase;
} bokeh_light_t;

/* LVGL widgets */
static lv_obj_t *s_root = NULL;
static lv_timer_t *s_tick_timer = NULL;
static void (*s_on_exit_cb)(void) = NULL;
static bool s_exit_triggered = false;
static lv_obj_t *s_head_group = NULL; /* 506x506 overscanned container that shifts with gyro/tilt */
static lv_obj_t *s_bg_img = NULL;
static lv_obj_t *s_iris[2] = {NULL};
static lv_obj_t *s_lid_top[2] = {NULL};
static lv_obj_t *s_lid_bot[2] = {NULL};
static lv_obj_t *s_eye_mask = NULL;

/* Real-pixel warped facial expression overlays */
static lv_obj_t *s_mouth_smile = NULL;
static lv_obj_t *s_mouth_smirk = NULL;
static lv_obj_t *s_brows_up = NULL;
static lv_obj_t *s_brows_curious = NULL;

/* Cozy festive ambient effects */
static bokeh_light_t s_lights[NUM_LIGHTS];
static steam_puff_t s_steam[NUM_STEAM];
static snow_flake_t s_snow[NUM_SNOW];

/* Springs */
static spring_t s_head_x, s_head_y;
static spring_t s_gaze_x, s_gaze_y;
static spring_t s_lid_t[2], s_lid_b[2];
static spring_t s_w_smile, s_w_smirk;
static spring_t s_w_brows_up, s_w_brows_curious;
static int32_t s_last_hx = 0, s_last_hy = 0;

/* Autonomous state & timers */
static expr_state_t s_expr = EXPR_REST;
static int64_t s_expr_until_us = 0;
static int64_t s_last_frame_us = 0;
static int64_t s_next_blink_us = 0;
static int64_t s_blink_end_us = 0;
static bool s_double_blink = false;

static int64_t s_next_saccade_us = 0;
static int64_t s_next_emote_us = 0;
static int64_t s_wink_end_us = 0;
static int64_t s_last_shake_emote_us = 0;
static int s_wink_eye = 0;
static float s_time_sec = 0.0f;

/* Idle gaze targets (blended with IMU motion) */
static float s_idle_gaze_x = 0.0f;
static float s_idle_gaze_y = 0.0f;

/* Touch state */
static bool s_touch_down = false;
static int32_t s_press_x = 0, s_press_y = 0;
static int32_t s_last_tx = 0, s_last_ty = 0;
static int64_t s_press_start_us = 0;
static float s_rub_accum = 0.0f;
static bool s_long_press_done = false;
static int s_bright_step = 0;

static float rand_f(float lo, float hi)
{
    return lo + ((float)esp_random() / (float)UINT32_MAX) * (hi - lo);
}

static void set_expr(expr_state_t expr, int64_t now, int64_t duration_ms)
{
    s_expr = expr;
    s_expr_until_us = (duration_ms > 0) ? (now + duration_ms * 1000LL) : 0;
}

static void trigger_blink(int64_t now, bool allow_double)
{
    s_blink_end_us = now + 135000LL;
    s_next_blink_us = now + (int64_t)rand_f(2300000.0f, 5200000.0f);
    if (allow_double && (esp_random() % 4 == 0)) {
        s_double_blink = true;
    }
}

static void trigger_wink(int64_t now, int eye_idx)
{
    s_wink_eye = eye_idx;
    s_wink_end_us = now + 520000LL;
    set_expr(EXPR_SMIRK, now, 1700);
}

static void set_overlay_weight(lv_obj_t *img, float w)
{
    float clamped = fminf(1.0f, fmaxf(0.0f, w));
    if (clamped > 0.02f) {
        lv_obj_set_flag(img, LV_OBJ_FLAG_HIDDEN, false);
        lv_obj_set_style_image_opa(img, (lv_opa_t)(clamped * 255.0f), 0);
    } else {
        lv_obj_set_flag(img, LV_OBJ_FLAG_HIDDEN, true);
    }
}

static void deferred_exit_cb(void *user_data)
{
    (void)user_data;
    if (s_on_exit_cb) {
        void (*cb)(void) = s_on_exit_cb;
        cb();
    }
}

static void touch_cb(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    lv_indev_t *indev = lv_indev_active();
    if (!indev) return;

    lv_point_t pt;
    lv_indev_get_point(indev, &pt);
    int64_t now = esp_timer_get_time();

    /* Convert screen coordinates into head-group coordinates */
    int32_t lx = SANTA_EYE_L_CX - SANTA_OVERSCAN + s_last_hx;
    int32_t ly = SANTA_EYE_L_CY - SANTA_OVERSCAN + s_last_hy;
    int32_t rx = SANTA_EYE_R_CX - SANTA_OVERSCAN + s_last_hx;
    int32_t ry = SANTA_EYE_R_CY - SANTA_OVERSCAN + s_last_hy;

    if (code == LV_EVENT_PRESSED) {
        s_touch_down = true;
        s_press_x = pt.x;
        s_press_y = pt.y;
        s_last_tx = pt.x;
        s_last_ty = pt.y;
        s_press_start_us = now;
        s_rub_accum = 0.0f;
        s_long_press_done = false;

        int32_t dlx = pt.x - lx, dly = pt.y - ly;
        int32_t drx = pt.x - rx, dry = pt.y - ry;
        if (dlx * dlx + dly * dly < 34 * 34) {
            trigger_wink(now, 0);
        } else if (drx * drx + dry * dry < 34 * 34) {
            trigger_wink(now, 1);
        } else {
            set_expr(EXPR_CURIOUS, now, 0);
        }
    } else if (code == LV_EVENT_PRESSING && s_touch_down) {
        int32_t dx = pt.x - s_last_tx;
        int32_t dy = pt.y - s_last_ty;
        float dist = sqrtf((float)(dx * dx + dy * dy));
        s_last_tx = pt.x;
        s_last_ty = pt.y;

        /* Swipe UP from bottom rim -> close back to Home Launcher */
        if (!s_exit_triggered && s_on_exit_cb && s_press_y >= 365 && (s_press_y - pt.y) >= 65) {
            s_exit_triggered = true;
            s_touch_down = false;
            lv_async_call(deferred_exit_cb, NULL);
            return;
        }

        if (pt.y < 170 && dist > 2.5f) {
            s_rub_accum += dist;
            if (s_rub_accum > 55.0f) {
                s_rub_accum = 15.0f;
                set_expr(EXPR_HAPPY, now, 2800);
            }
        }

        int32_t tdx = pt.x - s_press_x;
        int32_t tdy = pt.y - s_press_y;
        if (!s_long_press_done && (now - s_press_start_us > 1100000LL) &&
            (tdx * tdx + tdy * tdy < 24 * 24)) {
            s_long_press_done = true;
            static const int levels[3] = {90, 55, 25};
            s_bright_step = (s_bright_step + 1) % 3;
            display_fast_set_brightness(levels[s_bright_step]);
            trigger_blink(now, false);
            ESP_LOGI(TAG, "Brightness -> %d%%", levels[s_bright_step]);
        }
    } else if (code == LV_EVENT_RELEASED || code == LV_EVENT_PRESS_LOST) {
        int32_t tdx = pt.x - s_press_x;
        int32_t tdy = pt.y - s_press_y;
        bool was_quick_tap = !s_long_press_done &&
                             (now - s_press_start_us < 380000LL) &&
                             (tdx * tdx + tdy * tdy < 24 * 24);
        s_touch_down = false;

        if (was_quick_tap && now >= s_wink_end_us) {
            s_idle_gaze_x = 0.0f;
            s_idle_gaze_y = 0.0f;
            set_expr(EXPR_HAPPY, now, 2400);
        } else if (s_expr == EXPR_CURIOUS) {
            set_expr(EXPR_REST, now, 0);
        }
    }
}

static void tick_cb(lv_timer_t *t)
{
    (void)t;
    int64_t now = esp_timer_get_time();
    float dt = (float)(now - s_last_frame_us) / 1000000.0f;
    s_last_frame_us = now;
    if (dt <= 0.0f || dt > 0.06f) {
        dt = 0.016f;
    }
    s_time_sec += dt;

    /* Read live 6-axis IMU state (lock-free, polled on Core 0) */
    qmi8658_state_t imu;
    qmi8658_get_state(&imu);

    if (!s_touch_down && s_expr_until_us > 0 && now >= s_expr_until_us) {
        set_expr(EXPR_REST, now, 0);
    }

    /* Shake reaction: snow-globe flurry + startled double-blink + big smile! */
    if (imu.present && imu.shake > 0.55f && (now - s_last_shake_emote_us > 1400000LL)) {
        s_last_shake_emote_us = now;
        set_expr(EXPR_HAPPY, now, 2800);
        trigger_blink(now, true);
        s_head_x.vel += rand_f(-180.0f, 180.0f);
        s_head_y.vel += rand_f(-140.0f, 140.0f);
        for (int i = 0; i < NUM_SNOW; i++) {
            s_snow[i].vx += rand_f(-140.0f, 140.0f);
            s_snow[i].vy += rand_f(-140.0f, 90.0f);
        }
    }

    bool winking = (now < s_wink_end_us);

    /* Autonomous living-portrait glances & emotes when untouched */
    if (!s_touch_down) {
        if (now >= s_next_saccade_us) {
            int r = esp_random() % 7;
            if (r == 0 || r == 1) {
                s_idle_gaze_x = 0.0f;
                s_idle_gaze_y = 0.0f;
            } else if (r == 2) {
                s_idle_gaze_x = rand_f(-1.5f, 1.5f);
                s_idle_gaze_y = 2.6f;
                set_expr(EXPR_HAPPY, now, 1800);
            } else if (r == 3) {
                s_idle_gaze_x = (esp_random() % 2 == 0) ? -4.5f : 4.5f;
                s_idle_gaze_y = rand_f(-1.4f, 1.0f);
                set_expr(EXPR_SMIRK, now, 1900);
            } else {
                s_idle_gaze_x = rand_f(-4.5f, 4.5f);
                s_idle_gaze_y = rand_f(-2.2f, 1.8f);
            }
            s_next_saccade_us = now + (int64_t)rand_f(1800000.0f, 4000000.0f);
        }

        if (now >= s_next_emote_us && s_expr == EXPR_REST) {
            int em = esp_random() % 3;
            if (em == 0) {
                s_idle_gaze_x = 0.0f;
                s_idle_gaze_y = -0.4f;
                set_expr(EXPR_HAPPY, now, 2500);
            } else if (em == 1) {
                s_idle_gaze_x = 0.0f;
                s_idle_gaze_y = 0.0f;
                trigger_wink(now, (int)(esp_random() % 2));
            } else {
                s_idle_gaze_x = rand_f(-3.8f, 3.8f);
                s_idle_gaze_y = -2.4f;
                set_expr(EXPR_CURIOUS, now, 2000);
            }
            s_next_emote_us = now + (int64_t)rand_f(5800000.0f, 10500000.0f);
        }
    }

    /* Combine IMU 3D head-turn + gyro anticipation + touch gaze */
    float head_tx = 0.0f, head_ty = 0.0f;
    float imu_eye_x = 0.0f, imu_eye_y = 0.0f;
    float motion_mag = 0.0f;

    if (imu.present) {
        /* Gyro gives instant zero-lag head/eye turn response when rotating the watch */
        float gyro_x_kick = fmaxf(-1.0f, fminf(1.0f, (imu.gy * 0.0085f) + (imu.gz * 0.0045f)));
        float gyro_y_kick = fmaxf(-1.0f, fminf(1.0f, (-imu.gx * 0.0085f)));

        /* Tilt + gyro smoothly steer his head inside the 506x506 overscan (+/-17 px max!) */
        head_tx = fmaxf(-17.0f, fminf(17.0f, imu.tilt_x * 15.0f + gyro_x_kick * 10.0f));
        head_ty = fmaxf(-17.0f, fminf(17.0f, imu.tilt_y * 15.0f + gyro_y_kick * 10.0f));

        /* Eyes actively track into the turn so he feels alive and looking at you */
        imu_eye_x = fmaxf(-5.8f, fminf(5.8f, imu.tilt_x * 4.2f + gyro_x_kick * 4.5f));
        imu_eye_y = fmaxf(-3.0f, fminf(3.0f, imu.tilt_y * 2.4f + gyro_y_kick * 2.5f));

        motion_mag = fabsf(imu.tilt_x) + fabsf(imu.tilt_y) + fabsf(gyro_x_kick) + fabsf(gyro_y_kick);
        if (!s_touch_down && motion_mag > 0.65f && s_expr == EXPR_REST) {
            /* Subtle curious brow lift as you actively turn him around */
            set_expr(EXPR_CURIOUS, now, 650);
        }
    }

    if (s_touch_down) {
        float nx = ((float)s_last_tx - 233.0f) / 175.0f;
        float ny = ((float)s_last_ty - 192.0f) / 175.0f;
        if (nx < -1.0f) nx = -1.0f;
        if (nx >  1.0f) nx =  1.0f;
        if (ny < -1.0f) ny = -1.0f;
        if (ny >  1.0f) ny =  1.0f;
        s_gaze_x.target = nx * 5.8f;
        s_gaze_y.target = ny * 3.0f;
        s_head_x.target = fmaxf(-17.0f, fminf(17.0f, nx * 8.0f + head_tx * 0.5f));
        s_head_y.target = fmaxf(-17.0f, fminf(17.0f, ny * 6.0f + head_ty * 0.5f));
    } else {
        /* When tilting/turning actively, IMU leads the eyes; when still, idle glances take over */
        float imu_blend = fminf(1.0f, motion_mag * 1.15f);
        float gx = s_idle_gaze_x * (1.0f - imu_blend) + imu_eye_x;
        float gy = s_idle_gaze_y * (1.0f - imu_blend) + imu_eye_y;
        s_gaze_x.target = fmaxf(-5.8f, fminf(5.8f, gx));
        s_gaze_y.target = fmaxf(-3.0f, fminf(3.0f, gy));
        s_head_x.target = head_tx;
        s_head_y.target = head_ty;
    }

    /* Blink scheduler */
    bool blinking = false;
    if (!winking) {
        if (now >= s_next_blink_us) {
            trigger_blink(now, true);
        }
        if (now < s_blink_end_us) {
            blinking = true;
        } else if (s_double_blink && now >= s_blink_end_us + 95000LL) {
            s_double_blink = false;
            s_blink_end_us = now + 120000LL;
            blinking = true;
        }
    }

    /* Expression weights */
    s_w_smile.target         = (s_expr == EXPR_HAPPY) ? 1.0f : 0.0f;
    s_w_smirk.target         = (s_expr == EXPR_SMIRK) ? 1.0f : 0.0f;
    s_w_brows_up.target      = (s_expr == EXPR_HAPPY) ? 0.90f : 0.0f;
    s_w_brows_curious.target = (s_expr == EXPR_SMIRK || s_expr == EXPR_CURIOUS) ? 1.0f : 0.0f;

    for (int i = 0; i < 2; i++) {
        if (blinking) {
            s_lid_t[i].target = 1.0f;
            s_lid_b[i].target = 0.25f;
        } else if (winking && i == s_wink_eye) {
            s_lid_t[i].target = 0.86f;
            s_lid_b[i].target = 0.42f;
        } else if (s_expr == EXPR_HAPPY) {
            s_lid_t[i].target = 0.0f;
            s_lid_b[i].target = 0.28f;
        } else {
            s_lid_t[i].target = 0.0f;
            s_lid_b[i].target = 0.0f;
        }
    }

    /* Step spring physics */
    spring_step(&s_head_x, 95.0f, 11.5f, dt);
    spring_step(&s_head_y, 95.0f, 11.5f, dt);
    spring_step(&s_gaze_x, 220.0f, 17.0f, dt);
    spring_step(&s_gaze_y, 220.0f, 17.0f, dt);
    spring_step(&s_w_smile, 110.0f, 14.0f, dt);
    spring_step(&s_w_smirk, 120.0f, 14.0f, dt);
    spring_step(&s_w_brows_up, 120.0f, 14.0f, dt);
    spring_step(&s_w_brows_curious, 130.0f, 14.0f, dt);

    for (int i = 0; i < 2; i++) {
        spring_step(&s_lid_t[i], blinking ? 520.0f : 260.0f, blinking ? 24.0f : 18.0f, dt);
        spring_step(&s_lid_b[i], 240.0f, 17.0f, dt);
    }

    /* 1. Shift 506x506 overscanned head container smoothly (with 1px deadzone when resting!) */
    int32_t hx = (int32_t)roundf(fmaxf(-(float)(SANTA_OVERSCAN - 2), fminf((float)(SANTA_OVERSCAN - 2), s_head_x.val)));
    int32_t hy = (int32_t)roundf(fmaxf(-(float)(SANTA_OVERSCAN - 2), fminf((float)(SANTA_OVERSCAN - 2), s_head_y.val)));
    if (hx != s_last_hx || hy != s_last_hy) {
        s_last_hx = hx;
        s_last_hy = hy;
        lv_obj_set_pos(s_head_group, -SANTA_OVERSCAN + hx, -SANTA_OVERSCAN + hy);
    }

    /* 2. Move irises & blinking eyelids inside s_head_group (behind his real glasses!) */
    const int eye_cx[2] = {SANTA_EYE_L_CX, SANTA_EYE_R_CX};
    const int eye_cy[2] = {SANTA_EYE_L_CY, SANTA_EYE_R_CY};

    for (int i = 0; i < 2; i++) {
        int32_t ix = eye_cx[i] - (SANTA_IRIS_SIZE / 2) + (int32_t)roundf(s_gaze_x.val);
        int32_t iy = eye_cy[i] - (SANTA_IRIS_SIZE / 2) + (int32_t)roundf(s_gaze_y.val);
        lv_obj_set_pos(s_iris[i], ix, iy);

        float lt = fminf(1.05f, fmaxf(0.0f, s_lid_t[i].val));
        float lb = fminf(1.05f, fmaxf(0.0f, s_lid_b[i].val));
        int32_t th = (int32_t)roundf(lt * 20.0f);
        int32_t bh = (int32_t)roundf(lb * 14.0f);

        if (th >= 2) {
            lv_obj_set_flag(s_lid_top[i], LV_OBJ_FLAG_HIDDEN, false);
            lv_obj_set_pos(s_lid_top[i], eye_cx[i] - 18, eye_cy[i] - 12);
            lv_obj_set_size(s_lid_top[i], 36, th);
        } else {
            lv_obj_set_flag(s_lid_top[i], LV_OBJ_FLAG_HIDDEN, true);
        }

        if (bh >= 2) {
            lv_obj_set_flag(s_lid_bot[i], LV_OBJ_FLAG_HIDDEN, false);
            lv_obj_set_pos(s_lid_bot[i], eye_cx[i] - 18, eye_cy[i] + 9 - bh);
            lv_obj_set_size(s_lid_bot[i], 36, bh + 4);
        } else {
            lv_obj_set_flag(s_lid_bot[i], LV_OBJ_FLAG_HIDDEN, true);
        }
    }

    /* 3. Crossfade authentic real-pixel warped smiles & eyebrows */
    set_overlay_weight(s_mouth_smile, s_w_smile.val);
    set_overlay_weight(s_mouth_smirk, s_w_smirk.val);
    set_overlay_weight(s_brows_up, s_w_brows_up.val);
    set_overlay_weight(s_brows_curious, s_w_brows_curious.val);

    /* 4. Twinkling golden bokeh lights with 3D depth parallax */
    float twinkle_boost = (s_expr == EXPR_HAPPY) ? 1.45f : 1.0f;
    int32_t px_bg = -(int32_t)(s_head_x.val * 0.45f);
    int32_t py_bg = -(int32_t)(s_head_y.val * 0.45f);
    for (int i = 0; i < NUM_LIGHTS; i++) {
        bokeh_light_t *lt = &s_lights[i];
        float pulse = 0.5f + 0.5f * sinf(s_time_sec * lt->freq + lt->phase);
        lv_opa_t opa = (lv_opa_t)fminf(150.0f, (18.0f + pulse * 62.0f) * twinkle_boost);
        lv_obj_set_pos(lt->obj, lt->x - lt->sz / 2 + px_bg, lt->y - lt->sz / 2 + py_bg);
        lv_obj_set_style_bg_opa(lt->obj, opa, 0);
    }

    /* 5. Hot-cocoa steam curls UP opposite to real tilt gravity! */
    float steam_drift_x = imu.present ? (-imu.tilt_x * 26.0f) : 0.0f;
    for (int i = 0; i < NUM_STEAM; i++) {
        steam_puff_t *st = &s_steam[i];
        st->phase += dt * 0.26f;
        if (st->phase >= 1.0f) {
            st->phase -= 1.0f;
            st->x_off = rand_f(-10.0f, 10.0f);
        }
        float p = st->phase;
        int32_t sx = (int32_t)(226.0f + s_last_hx + st->x_off + steam_drift_x * p + sinf(p * 6.283f + i) * 7.0f);
        int32_t sy = (int32_t)(358.0f + s_last_hy - p * 68.0f);
        int32_t sz = 10 + (int32_t)(p * 14.0f);
        float a = (p < 0.25f) ? (p / 0.25f) : (1.0f - (p - 0.25f) / 0.75f);
        lv_obj_set_pos(st->obj, sx - sz / 2, sy - sz / 2);
        lv_obj_set_size(st->obj, sz, sz);
        lv_obj_set_style_bg_opa(st->obj, (lv_opa_t)(a * 64.0f), 0);
    }

    /* 6. Real snow-globe gravity! Tilt the watch & snowflakes curve/fall with gravity */
    float grav_x = 0.0f;
    float grav_y = 1.0f;
    if (imu.present) {
        float planar = sqrtf(imu.ax * imu.ax + imu.ay * imu.ay);
        if (planar > 0.18f) {
            /* Blend real gravity direction smoothly with gentle downward fall */
            float w = fminf(1.0f, (planar - 0.18f) * 2.0f);
            grav_x = (imu.ax / planar) * w;
            grav_y = (imu.ay / planar) * w + (1.0f - w);
        }
    }

    for (int i = 0; i < NUM_SNOW; i++) {
        snow_flake_t *fl = &s_snow[i];
        float target_vx = grav_x * fl->base_spd + cosf(fl->phase) * fl->sway_amp;
        float target_vy = grav_y * fl->base_spd;
        fl->vx += (target_vx - fl->vx) * (3.5f * dt);
        fl->vy += (target_vy - fl->vy) * (3.5f * dt);

        fl->x += fl->vx * dt;
        fl->y += fl->vy * dt;
        fl->phase += fl->sway_freq * dt;

        /* Wrap cleanly around the circular viewport in any tilt direction */
        if (fl->y > AMOLED_V_RES + 8.0f)  fl->y = -8.0f;
        if (fl->y < -10.0f)               fl->y = AMOLED_V_RES + 6.0f;
        if (fl->x > AMOLED_H_RES + 8.0f)  fl->x = -8.0f;
        if (fl->x < -10.0f)               fl->x = AMOLED_H_RES + 6.0f;

        lv_obj_set_pos(fl->obj, (int32_t)fl->x, (int32_t)fl->y);
    }
}

static lv_obj_t *make_clean_obj(lv_obj_t *parent, uint32_t hex, int32_t radius)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_set_style_bg_color(o, lv_color_hex(hex), 0);
    lv_obj_set_style_bg_opa(o, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(o, 0, 0);
    lv_obj_set_style_pad_all(o, 0, 0);
    lv_obj_set_style_radius(o, radius, 0);
    lv_obj_set_flag(o, LV_OBJ_FLAG_SCROLLABLE, false);
    lv_obj_set_flag(o, LV_OBJ_FLAG_CLICKABLE, false);
    return o;
}

static lv_obj_t *make_hidden_overlay(lv_obj_t *parent, const lv_image_dsc_t *src, int32_t x, int32_t y)
{
    lv_obj_t *img = lv_image_create(parent);
    lv_image_set_src(img, src);
    lv_obj_set_pos(img, x, y);
    lv_obj_set_style_image_opa(img, 0, 0);
    lv_obj_set_flag(img, LV_OBJ_FLAG_CLICKABLE, false);
    lv_obj_set_flag(img, LV_OBJ_FLAG_HIDDEN, true);
    return img;
}

void santa_screensaver_create(lv_obj_t *parent, void (*on_exit_cb)(void))
{
    santa_screensaver_destroy();

    s_on_exit_cb = on_exit_cb;
    s_exit_triggered = false;
    s_touch_down = false;
    s_last_hx = 0;
    s_last_hy = 0;

    lv_obj_t *host = parent ? parent : lv_screen_active();

    s_root = lv_obj_create(host);
    lv_obj_set_size(s_root, AMOLED_H_RES, AMOLED_V_RES);
    lv_obj_set_pos(s_root, 0, 0);
    lv_obj_set_style_bg_color(s_root, lv_color_hex(0x000000), 0);
    lv_obj_set_style_bg_opa(s_root, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(s_root, 0, 0);
    lv_obj_set_style_pad_all(s_root, 0, 0);
    lv_obj_set_flag(s_root, LV_OBJ_FLAG_SCROLLABLE, false);
    lv_obj_add_event_cb(s_root, touch_cb, LV_EVENT_ALL, NULL);

    /* Overscanned 506x506 head/portrait container for smooth 3D gyro/tilt motion */
    s_head_group = make_clean_obj(s_root, 0x000000, 0);
    lv_obj_set_size(s_head_group, SANTA_BG_SIZE, SANTA_BG_SIZE);
    lv_obj_set_pos(s_head_group, -SANTA_OVERSCAN, -SANTA_OVERSCAN);

    /* Layer 1: 506x506 Pixar portrait with clean shaded white sclera in the eyes */
    s_bg_img = lv_image_create(s_head_group);
    lv_image_set_src(s_bg_img, &santa_bg_img);
    lv_obj_set_pos(s_bg_img, 0, 0);
    lv_obj_set_flag(s_bg_img, LV_OBJ_FLAG_CLICKABLE, false);

    /* Layer 2: Moving Pixar brown irises + skin-matched blinking eyelids */
    for (int i = 0; i < 2; i++) {
        s_iris[i] = lv_image_create(s_head_group);
        lv_image_set_src(s_iris[i], &santa_iris_img);
        lv_obj_set_flag(s_iris[i], LV_OBJ_FLAG_CLICKABLE, false);

        s_lid_top[i] = make_clean_obj(s_head_group, 0xDF9F86, 4);
        lv_obj_set_style_border_width(s_lid_top[i], 2, 0);
        lv_obj_set_style_border_side(s_lid_top[i], LV_BORDER_SIDE_BOTTOM, 0);
        lv_obj_set_style_border_color(s_lid_top[i], lv_color_hex(0x361E19), 0);
        lv_obj_set_flag(s_lid_top[i], LV_OBJ_FLAG_HIDDEN, true);

        s_lid_bot[i] = make_clean_obj(s_head_group, 0xE5A38C, 8);
        lv_obj_set_style_border_width(s_lid_bot[i], 1, 0);
        lv_obj_set_style_border_side(s_lid_bot[i], LV_BORDER_SIDE_TOP, 0);
        lv_obj_set_style_border_color(s_lid_bot[i], lv_color_hex(0x7A463B), 0);
        lv_obj_set_flag(s_lid_bot[i], LV_OBJ_FLAG_HIDDEN, true);
    }

    /* Layer 3: Real glasses frames & lashes aperture mask ON TOP of irises & eyelids */
    s_eye_mask = lv_image_create(s_head_group);
    lv_image_set_src(s_eye_mask, &santa_eye_mask_img);
    lv_obj_set_pos(s_eye_mask, SANTA_EYE_MASK_X, SANTA_EYE_MASK_Y);
    lv_obj_set_flag(s_eye_mask, LV_OBJ_FLAG_CLICKABLE, false);

    /* Layer 4: Real-pixel warped facial expression overlays (pixel-locked inside s_head_group!) */
    s_mouth_smile   = make_hidden_overlay(s_head_group, &santa_mouth_smile_img,   SANTA_MOUTH_X, SANTA_MOUTH_Y);
    s_mouth_smirk   = make_hidden_overlay(s_head_group, &santa_mouth_smirk_img,   SANTA_MOUTH_X, SANTA_MOUTH_Y);
    s_brows_up      = make_hidden_overlay(s_head_group, &santa_brows_up_img,      SANTA_BROW_X,  SANTA_BROW_Y);
    s_brows_curious = make_hidden_overlay(s_head_group, &santa_brows_curious_img, SANTA_BROW_X,  SANTA_BROW_Y);

    /* Layer 5: Twinkling warm golden bokeh lights (independent depth parallax on s_root) */
    const int light_pos[NUM_LIGHTS][3] = {
        { 84, 152, 22},
        { 58, 286, 20},
        {118, 222, 14},
        {396, 130, 22},
        {412, 260, 18},
        {374, 214, 14},
    };
    for (int i = 0; i < NUM_LIGHTS; i++) {
        bokeh_light_t *lt = &s_lights[i];
        lt->x = light_pos[i][0];
        lt->y = light_pos[i][1];
        lt->sz = light_pos[i][2];
        lt->freq = rand_f(1.5f, 3.2f);
        lt->phase = rand_f(0.0f, 6.283f);
        lt->obj = make_clean_obj(s_root, 0xFFE39B, LV_RADIUS_CIRCLE);
        lv_obj_set_size(lt->obj, lt->sz, lt->sz);
        lv_obj_set_pos(lt->obj, lt->x - lt->sz / 2, lt->y - lt->sz / 2);
        lv_obj_set_style_bg_opa(lt->obj, 30, 0);
    }

    /* Layer 6: Curling hot-cocoa steam wisps */
    for (int i = 0; i < NUM_STEAM; i++) {
        s_steam[i].obj = make_clean_obj(s_root, 0xFFF7EE, LV_RADIUS_CIRCLE);
        lv_obj_set_style_bg_opa(s_steam[i].obj, 0, 0);
        s_steam[i].phase = (float)i / (float)NUM_STEAM;
        s_steam[i].x_off = rand_f(-8.0f, 8.0f);
    }

    /* Layer 7: Real-gravity winter snowflakes */
    for (int i = 0; i < NUM_SNOW; i++) {
        snow_flake_t *fl = &s_snow[i];
        fl->sz = (i % 3 == 0) ? 5 : ((i % 2 == 0) ? 4 : 3);
        fl->obj = make_clean_obj(s_root, 0xFFFDF8, LV_RADIUS_CIRCLE);
        lv_obj_set_size(fl->obj, fl->sz, fl->sz);
        lv_obj_set_style_bg_opa(fl->obj, (fl->sz >= 5) ? 185 : 135, 0);
        fl->x = rand_f(20.0f, AMOLED_H_RES - 20.0f);
        fl->y = rand_f(0.0f, AMOLED_V_RES);
        fl->base_spd = rand_f(22.0f, 44.0f);
        fl->vx = 0.0f;
        fl->vy = fl->base_spd;
        fl->sway_amp = rand_f(8.0f, 18.0f);
        fl->sway_freq = rand_f(1.2f, 2.4f);
        fl->phase = rand_f(0.0f, 6.283f);
    }

    /* Initialize springs */
    spring_init(&s_head_x, 0.0f);
    spring_init(&s_head_y, 0.0f);
    spring_init(&s_gaze_x, 0.0f);
    spring_init(&s_gaze_y, 0.0f);
    spring_init(&s_w_smile, 0.0f);
    spring_init(&s_w_smirk, 0.0f);
    spring_init(&s_w_brows_up, 0.0f);
    spring_init(&s_w_brows_curious, 0.0f);
    for (int i = 0; i < 2; i++) {
        spring_init(&s_lid_t[i], 0.0f);
        spring_init(&s_lid_b[i], 0.0f);
    }

    /* Subtle bottom home-bar pill cue (swipe up to return Home) */
    if (s_on_exit_cb) {
        lv_obj_t *home_pill = make_clean_obj(s_root, 0xFFFFFF, LV_RADIUS_CIRCLE);
        lv_obj_set_size(home_pill, 62, 5);
        lv_obj_align(home_pill, LV_ALIGN_BOTTOM_MID, 0, -14);
        lv_obj_set_style_bg_opa(home_pill, 115, 0);
    }

    int64_t now = esp_timer_get_time();
    s_last_frame_us = now;
    s_next_blink_us = now + 2000000LL;
    s_next_saccade_us = now + 1500000LL;
    s_next_emote_us = now + 1200000LL;

    tick_cb(NULL);
    s_tick_timer = lv_timer_create(tick_cb, 16, NULL);
    ESP_LOGI(TAG, "3D IMU living-portrait snow-globe screensaver ready!");
}

void santa_screensaver_destroy(void)
{
    if (s_tick_timer) {
        lv_timer_delete(s_tick_timer);
        s_tick_timer = NULL;
    }
    if (s_root) {
        lv_obj_delete(s_root);
        s_root = NULL;
    }
    s_head_group = NULL;
    s_bg_img = NULL;
    s_eye_mask = NULL;
    s_mouth_smile = NULL;
    s_mouth_smirk = NULL;
    s_brows_up = NULL;
    s_brows_curious = NULL;
    s_on_exit_cb = NULL;
    s_touch_down = false;
    s_exit_triggered = false;
}
