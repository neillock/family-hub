#include "launcher.h"

#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "display_fast.h"
#include "driver/gpio.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "jukebox_app.h"
#include "lvgl.h"
#include "ota_updater.h"
#include "qmi8658.h"
#include "rockstars_game.h"
#include "santa_screensaver.h"

static const char *TAG = "launcher";

#define BOOT_BTN_GPIO GPIO_NUM_0

typedef enum {
    APP_HOME = 0,
    APP_JUKEBOX,
    APP_ROCKSTARS,
    APP_BUDDY,
    APP_CLOCK,
    APP_SETTINGS,
} active_app_t;

static active_app_t s_active_app = APP_HOME;
static lv_obj_t *s_stage = NULL;
static lv_obj_t *s_app_container = NULL;
static lv_obj_t *s_sleep_catcher = NULL;
static lv_obj_t *s_ota_banner = NULL;
static lv_obj_t *s_ota_banner_lbl = NULL;

/* Home widgets */
static lv_obj_t *s_home_status_lbl = NULL;

/* Clock app widgets */
static lv_obj_t *s_clock_arc = NULL;
static lv_obj_t *s_clock_time_lbl = NULL;
static lv_obj_t *s_clock_sub_lbl = NULL;
static lv_timer_t *s_clock_timer = NULL;
static int s_clock_accent_idx = 0;

/* Settings + IMU Bubble Level app widgets */
static lv_obj_t *s_set_bright_lbl = NULL;
static lv_obj_t *s_set_mem_lbl = NULL;
static lv_obj_t *s_set_ota_lbl = NULL;
static lv_obj_t *s_level_dot = NULL;
static lv_timer_t *s_set_timer = NULL;

/* Swipe-up gesture helper for Clock / Settings */
static int32_t s_swipe_start_y = 0;
static bool s_swipe_armed = false;

/* Physical BOOT (GPIO 0) button debounce */
static bool s_btn_was_down = false;
static int64_t s_last_btn_us = 0;

/* Hub remote device control state */
static int s_last_hub_cmd_seq = -1;
static bool s_last_hub_paused = false;
static bool s_last_hub_sleep_now = false;
static bool s_manual_wake_override = false;
static int64_t s_last_ctrl_check_us = 0;

static void open_app(active_app_t app);
static void enter_sleep_mode(void);
static void wake_from_sleep(void);

static lv_obj_t *make_box(lv_obj_t *parent, uint32_t hex, int32_t radius)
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

static void add_home_pill(lv_obj_t *parent)
{
    lv_obj_t *pill = make_box(parent, 0xFFFFFF, LV_RADIUS_CIRCLE);
    lv_obj_set_size(pill, 62, 5);
    lv_obj_align(pill, LV_ALIGN_BOTTOM_MID, 0, -14);
    lv_obj_set_style_bg_opa(pill, 120, 0);
}

static void deferred_go_home(void *arg)
{
    (void)arg;
    open_app(APP_HOME);
}

static void on_buddy_exit(void)
{
    open_app(APP_HOME);
}

static void generic_swipe_up_cb(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    lv_indev_t *indev = lv_indev_active();
    if (!indev) return;

    lv_point_t pt;
    lv_indev_get_point(indev, &pt);

    if (code == LV_EVENT_PRESSED) {
        s_swipe_start_y = pt.y;
        s_swipe_armed = (pt.y >= 360);
    } else if (code == LV_EVENT_PRESSING && s_swipe_armed) {
        if ((s_swipe_start_y - pt.y) >= 65) {
            s_swipe_armed = false;
            lv_async_call(deferred_go_home, NULL);
        }
    } else if (code == LV_EVENT_RELEASED || code == LV_EVENT_PRESS_LOST) {
        s_swipe_armed = false;
    }
}

/* ==================== SLEEP / WAKE OVERLAY ==================== */
static void deferred_wake_cb(void *arg)
{
    (void)arg;
    wake_from_sleep();
}

static void sleep_catcher_cb(lv_event_t *e)
{
    if (lv_event_get_code(e) == LV_EVENT_PRESSED) {
        jukebox_device_ctrl_t ctrl;
        jukebox_get_device_ctrl(&ctrl);
        if (ctrl.valid && (ctrl.paused || ctrl.terminated)) {
            return;
        }
        s_manual_wake_override = true;
        lv_async_call(deferred_wake_cb, NULL);
    }
}

static void enter_sleep_mode(void)
{
    if (display_fast_is_asleep()) return;

    /* Pause heavy animations while screen is off */
    if (s_active_app == APP_JUKEBOX) {
        jukebox_app_destroy();
    } else if (s_active_app == APP_BUDDY) {
        santa_screensaver_destroy();
    } else if (s_active_app == APP_ROCKSTARS) {
        rockstars_game_destroy();
    }

    if (!s_sleep_catcher) {
        s_sleep_catcher = lv_obj_create(s_stage);
        lv_obj_set_size(s_sleep_catcher, AMOLED_H_RES, AMOLED_V_RES);
        lv_obj_set_pos(s_sleep_catcher, 0, 0);
        lv_obj_set_style_bg_color(s_sleep_catcher, lv_color_hex(0x000000), 0);
        lv_obj_set_style_bg_opa(s_sleep_catcher, LV_OPA_COVER, 0);
        lv_obj_set_style_border_width(s_sleep_catcher, 0, 0);
        lv_obj_set_style_pad_all(s_sleep_catcher, 0, 0);
        lv_obj_set_flag(s_sleep_catcher, LV_OBJ_FLAG_SCROLLABLE, false);
        lv_obj_add_event_cb(s_sleep_catcher, sleep_catcher_cb, LV_EVENT_PRESSED, NULL);
    }
    lv_obj_set_flag(s_sleep_catcher, LV_OBJ_FLAG_HIDDEN, false);
    lv_obj_move_foreground(s_sleep_catcher);

    display_fast_set_sleep(true);
}

static void wake_from_sleep(void)
{
    if (!display_fast_is_asleep()) return;

    display_fast_set_sleep(false);
    lv_display_trigger_activity(NULL);

    if (s_sleep_catcher) {
        lv_obj_set_flag(s_sleep_catcher, LV_OBJ_FLAG_HIDDEN, true);
    }

    /* Restore whichever app was active (or Home) */
    active_app_t prev = s_active_app;
    open_app(prev);
}

/* ==================== APP 2: DESK CLOCK ==================== */
static void clock_tick_cb(lv_timer_t *t)
{
    (void)t;
    if (!s_clock_arc || display_fast_is_asleep()) return;

    int64_t ms = esp_timer_get_time() / 1000LL;
    uint32_t total_sec = (uint32_t)(ms / 1000LL);
    uint32_t frac_ms = (uint32_t)(ms % 1000LL);
    uint32_t secs = total_sec % 60;
    uint32_t mins = (total_sec / 60) % 60;
    uint32_t hrs  = (total_sec / 3600) % 24;

    /* Smooth 60 FPS sweeping outer second arc */
    int32_t deg = (int32_t)(((float)secs + (float)frac_ms / 1000.0f) * 6.0f);
    lv_arc_set_end_angle(s_clock_arc, deg);

    lv_label_set_text_fmt(s_clock_time_lbl, "%02lu:%02lu", (unsigned long)hrs, (unsigned long)mins);
    lv_label_set_text_fmt(s_clock_sub_lbl, ":%02lu  ·  UPTIME", (unsigned long)secs);
}

static void clock_tap_cb(lv_event_t *e)
{
    if (lv_event_get_code(e) == LV_EVENT_CLICKED) {
        static const uint32_t accents[4] = {0x22D3EE, 0xF472B6, 0xA3E635, 0xFBBF24};
        s_clock_accent_idx = (s_clock_accent_idx + 1) % 4;
        lv_obj_set_style_arc_color(s_clock_arc, lv_color_hex(accents[s_clock_accent_idx]), LV_PART_INDICATOR);
        lv_obj_set_style_text_color(s_clock_sub_lbl, lv_color_hex(accents[s_clock_accent_idx]), 0);
    }
}

static void build_clock_app(lv_obj_t *parent)
{
    lv_obj_t *root = make_box(parent, 0x000000, 0);
    lv_obj_set_size(root, AMOLED_H_RES, AMOLED_V_RES);
    lv_obj_set_flag(root, LV_OBJ_FLAG_CLICKABLE, true);
    lv_obj_add_event_cb(root, generic_swipe_up_cb, LV_EVENT_ALL, NULL);
    lv_obj_add_event_cb(root, clock_tap_cb, LV_EVENT_CLICKED, NULL);

    s_clock_arc = lv_arc_create(root);
    lv_obj_set_size(s_clock_arc, 434, 434);
    lv_obj_center(s_clock_arc);
    lv_arc_set_rotation(s_clock_arc, 270);
    lv_arc_set_bg_angles(s_clock_arc, 0, 360);
    lv_arc_set_angles(s_clock_arc, 0, 0);
    lv_obj_remove_style(s_clock_arc, NULL, LV_PART_KNOB);
    lv_obj_set_flag(s_clock_arc, LV_OBJ_FLAG_CLICKABLE, false);
    lv_obj_set_style_arc_width(s_clock_arc, 12, LV_PART_MAIN);
    lv_obj_set_style_arc_color(s_clock_arc, lv_color_hex(0x111827), LV_PART_MAIN);
    lv_obj_set_style_arc_width(s_clock_arc, 12, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(s_clock_arc, lv_color_hex(0x22D3EE), LV_PART_INDICATOR);
    lv_obj_set_style_arc_rounded(s_clock_arc, true, LV_PART_INDICATOR);

    lv_obj_t *hdr = lv_label_create(root);
    lv_label_set_text(hdr, "AMOLED CLOCK");
    lv_obj_set_style_text_font(hdr, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(hdr, lv_color_hex(0x64748B), 0);
    lv_obj_align(hdr, LV_ALIGN_CENTER, 0, -76);

    s_clock_time_lbl = lv_label_create(root);
    lv_label_set_text(s_clock_time_lbl, "00:00");
    lv_obj_set_style_text_font(s_clock_time_lbl, &lv_font_montserrat_48, 0);
    lv_obj_set_style_text_color(s_clock_time_lbl, lv_color_hex(0xFFFFFF), 0);
    lv_obj_align(s_clock_time_lbl, LV_ALIGN_CENTER, 0, -10);

    s_clock_sub_lbl = lv_label_create(root);
    lv_label_set_text(s_clock_sub_lbl, ":00  ·  UPTIME");
    lv_obj_set_style_text_font(s_clock_sub_lbl, &lv_font_montserrat_20, 0);
    lv_obj_set_style_text_color(s_clock_sub_lbl, lv_color_hex(0x22D3EE), 0);
    lv_obj_align(s_clock_sub_lbl, LV_ALIGN_CENTER, 0, 48);

    lv_obj_t *hint = lv_label_create(root);
    lv_label_set_text(hint, "Tap color · Swipe up for Home");
    lv_obj_set_style_text_font(hint, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(hint, lv_color_hex(0x475569), 0);
    lv_obj_align(hint, LV_ALIGN_BOTTOM_MID, 0, -42);

    add_home_pill(root);
    clock_tick_cb(NULL);
    s_clock_timer = lv_timer_create(clock_tick_cb, 33, NULL);
}

/* ==================== APP 3: SETTINGS & IMU LEVEL ==================== */
static void settings_bright_cb(lv_event_t *e)
{
    lv_obj_t *sl = lv_event_get_target(e);
    int val = (int)lv_slider_get_value(sl);
    display_fast_set_brightness(val);
    lv_label_set_text_fmt(s_set_bright_lbl, "Brightness  %d%%", val);
}

static void settings_home_btn_cb(lv_event_t *e)
{
    (void)e;
    lv_async_call(deferred_go_home, NULL);
}

static void settings_ota_btn_cb(lv_event_t *e)
{
    (void)e;
    jukebox_trigger_ota_check();
}

static void settings_tick_cb(lv_timer_t *t)
{
    (void)t;
    if (!s_level_dot || display_fast_is_asleep()) return;

    qmi8658_state_t imu;
    qmi8658_get_state(&imu);
    if (imu.present) {
        int32_t dx = (int32_t)fmaxf(-36.0f, fminf(36.0f, imu.ax * 42.0f));
        int32_t dy = (int32_t)fmaxf(-36.0f, fminf(36.0f, imu.ay * 42.0f));
        lv_obj_align(s_level_dot, LV_ALIGN_CENTER, dx, dy);
    }

    size_t sram_kb = heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024;
    size_t psram_kb = heap_caps_get_free_size(MALLOC_CAP_SPIRAM) / 1024;
    uint32_t fps = display_fast_get_fps();
    lv_label_set_text_fmt(s_set_mem_lbl, "FPS %lu  ·  SRAM %u KB  ·  PSRAM %u KB",
                          (unsigned long)fps, (unsigned)sram_kb, (unsigned)psram_kb);

    if (s_set_ota_lbl) {
        ota_status_t st;
        ota_updater_get_status(&st);
        lv_label_set_text(s_set_ota_lbl, st.status[0] ? st.status : "Wi-Fi OTA ready");
    }
}

static void build_settings_app(lv_obj_t *parent)
{
    lv_obj_t *root = make_box(parent, 0x000000, 0);
    lv_obj_set_size(root, AMOLED_H_RES, AMOLED_V_RES);
    lv_obj_set_flag(root, LV_OBJ_FLAG_CLICKABLE, true);
    lv_obj_add_event_cb(root, generic_swipe_up_cb, LV_EVENT_ALL, NULL);

    lv_obj_t *title = lv_label_create(root);
    lv_label_set_text(title, "SETTINGS & IMU");
    lv_obj_set_style_text_font(title, &lv_font_montserrat_20, 0);
    lv_obj_set_style_text_color(title, lv_color_hex(0xA78BFA), 0);
    lv_obj_align(title, LV_ALIGN_TOP_MID, 0, 44);

    int cur_b = display_fast_get_brightness();
    if (cur_b < 10) cur_b = 85;
    s_set_bright_lbl = lv_label_create(root);
    lv_label_set_text_fmt(s_set_bright_lbl, "Brightness  %d%%", cur_b);
    lv_obj_set_style_text_font(s_set_bright_lbl, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(s_set_bright_lbl, lv_color_hex(0xFFFFFF), 0);
    lv_obj_align(s_set_bright_lbl, LV_ALIGN_TOP_MID, 0, 86);

    lv_obj_t *sl = lv_slider_create(root);
    lv_obj_set_size(sl, 270, 22);
    lv_obj_align(sl, LV_ALIGN_TOP_MID, 0, 120);
    lv_slider_set_range(sl, 10, 100);
    lv_slider_set_value(sl, cur_b, LV_ANIM_OFF);
    lv_obj_set_style_bg_color(sl, lv_color_hex(0x1E293B), LV_PART_MAIN);
    lv_obj_set_style_bg_color(sl, lv_color_hex(0xA78BFA), LV_PART_INDICATOR);
    lv_obj_set_style_bg_color(sl, lv_color_hex(0xFFFFFF), LV_PART_KNOB);
    lv_obj_set_style_pad_all(sl, 7, LV_PART_KNOB);
    lv_obj_add_event_cb(sl, settings_bright_cb, LV_EVENT_VALUE_CHANGED, NULL);

    /* Live IMU 2D bubble level */
    lv_obj_t *ring = make_box(root, 0x0B1120, LV_RADIUS_CIRCLE);
    lv_obj_set_size(ring, 108, 108);
    lv_obj_align(ring, LV_ALIGN_CENTER, 0, 26);
    lv_obj_set_style_border_width(ring, 2, 0);
    lv_obj_set_style_border_color(ring, lv_color_hex(0x334155), 0);

    lv_obj_t *cross = make_box(ring, 0x000000, LV_RADIUS_CIRCLE);
    lv_obj_set_size(cross, 26, 26);
    lv_obj_center(cross);
    lv_obj_set_style_bg_opa(cross, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(cross, 1, 0);
    lv_obj_set_style_border_color(cross, lv_color_hex(0x475569), 0);

    s_level_dot = make_box(ring, 0x38BDF8, LV_RADIUS_CIRCLE);
    lv_obj_set_size(s_level_dot, 20, 20);
    lv_obj_center(s_level_dot);

    s_set_mem_lbl = lv_label_create(root);
    lv_label_set_text(s_set_mem_lbl, "IMU ready");
    lv_obj_set_style_text_font(s_set_mem_lbl, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(s_set_mem_lbl, lv_color_hex(0x94A3B8), 0);
    lv_obj_align(s_set_mem_lbl, LV_ALIGN_BOTTOM_MID, 0, -116);

    s_set_ota_lbl = lv_label_create(root);
    lv_label_set_text(s_set_ota_lbl, "Wi-Fi OTA ready");
    lv_obj_set_style_text_font(s_set_ota_lbl, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(s_set_ota_lbl, lv_color_hex(0x34D399), 0);
    lv_obj_align(s_set_ota_lbl, LV_ALIGN_BOTTOM_MID, 0, -94);

    lv_obj_t *ota_btn = lv_button_create(root);
    lv_obj_set_size(ota_btn, 128, 42);
    lv_obj_align(ota_btn, LV_ALIGN_BOTTOM_MID, -72, -42);
    lv_obj_set_style_radius(ota_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(ota_btn, lv_color_hex(0x064E3B), 0);
    lv_obj_set_style_border_width(ota_btn, 2, 0);
    lv_obj_set_style_border_color(ota_btn, lv_color_hex(0x10B981), 0);
    lv_obj_add_event_cb(ota_btn, settings_ota_btn_cb, LV_EVENT_CLICKED, NULL);

    lv_obj_t *ol = lv_label_create(ota_btn);
    lv_label_set_text(ol, LV_SYMBOL_DOWNLOAD " Update");
    lv_obj_set_style_text_font(ol, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(ol, lv_color_hex(0xFFFFFF), 0);
    lv_obj_center(ol);

    lv_obj_t *home_btn = lv_button_create(root);
    lv_obj_set_size(home_btn, 120, 42);
    lv_obj_align(home_btn, LV_ALIGN_BOTTOM_MID, 72, -42);
    lv_obj_set_style_radius(home_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(home_btn, lv_color_hex(0x1E293B), 0);
    lv_obj_set_style_border_width(home_btn, 2, 0);
    lv_obj_set_style_border_color(home_btn, lv_color_hex(0xA78BFA), 0);
    lv_obj_add_event_cb(home_btn, settings_home_btn_cb, LV_EVENT_CLICKED, NULL);

    lv_obj_t *bl = lv_label_create(home_btn);
    lv_label_set_text(bl, LV_SYMBOL_HOME " Home");
    lv_obj_set_style_text_font(bl, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(bl, lv_color_hex(0xFFFFFF), 0);
    lv_obj_center(bl);

    add_home_pill(root);
    settings_tick_cb(NULL);
    s_set_timer = lv_timer_create(settings_tick_cb, 40, NULL);
}

/* ==================== HOME LAUNCHER ==================== */
static void launch_jukebox_cb(lv_event_t *e)   { (void)e; open_app(APP_JUKEBOX); }
static void launch_rockstars_cb(lv_event_t *e) { (void)e; open_app(APP_ROCKSTARS); }
static void launch_buddy_cb(lv_event_t *e)     { (void)e; open_app(APP_BUDDY); }
static void launch_clock_cb(lv_event_t *e)     { (void)e; open_app(APP_CLOCK); }
static void launch_settings_cb(lv_event_t *e)  { (void)e; open_app(APP_SETTINGS); }
static void launch_sleep_cb(lv_event_t *e)     { (void)e; enter_sleep_mode(); }

static lv_obj_t *make_app_tile(lv_obj_t *parent, int32_t ox, int32_t oy,
                               int32_t w, int32_t h, int32_t radius,
                               const char *icon, const char *title,
                               uint32_t bg_hex, uint32_t accent_hex,
                               lv_event_cb_t cb)
{
    lv_obj_t *btn = lv_button_create(parent);
    lv_obj_set_size(btn, w, h);
    lv_obj_align(btn, LV_ALIGN_CENTER, ox, oy);
    lv_obj_set_style_radius(btn, radius, 0);
    lv_obj_set_style_bg_color(btn, lv_color_hex(bg_hex), 0);
    lv_obj_set_style_bg_opa(btn, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(btn, 2, 0);
    lv_obj_set_style_border_color(btn, lv_color_hex(accent_hex), 0);
    lv_obj_set_style_shadow_width(btn, 0, 0);
    lv_obj_set_style_pad_all(btn, 0, 0);
    lv_obj_add_event_cb(btn, cb, LV_EVENT_CLICKED, NULL);

    lv_obj_t *ic = lv_label_create(btn);
    lv_label_set_text(ic, icon);
    lv_obj_set_style_text_font(ic, &lv_font_montserrat_28, 0);
    lv_obj_set_style_text_color(ic, lv_color_hex(accent_hex), 0);
    lv_obj_align(ic, LV_ALIGN_CENTER, 0, -14);

    lv_obj_t *lbl = lv_label_create(btn);
    lv_label_set_text(lbl, title);
    lv_obj_set_style_text_font(lbl, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(lbl, lv_color_hex(0xF8FAFC), 0);
    lv_obj_align(lbl, LV_ALIGN_CENTER, 0, 22);

    return btn;
}

static void build_home_screen(lv_obj_t *parent)
{
    lv_obj_t *root = make_box(parent, 0x000000, 0);
    lv_obj_set_size(root, AMOLED_H_RES, AMOLED_V_RES);

    /* Subtle circular rim */
    lv_obj_t *rim = make_box(root, 0x000000, LV_RADIUS_CIRCLE);
    lv_obj_set_size(rim, AMOLED_H_RES - 8, AMOLED_V_RES - 8);
    lv_obj_center(rim);
    lv_obj_set_style_bg_opa(rim, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(rim, 2, 0);
    lv_obj_set_style_border_color(rim, lv_color_hex(0x1E293B), 0);

    lv_obj_t *title = lv_label_create(root);
    lv_label_set_text(title, "AMOLED 1.75C");
    lv_obj_set_style_text_font(title, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(title, lv_color_hex(0x94A3B8), 0);
    lv_obj_align(title, LV_ALIGN_TOP_MID, 0, 24);

    s_home_status_lbl = lv_label_create(root);
    lv_label_set_text(s_home_status_lbl, "HOME");
    lv_obj_set_style_text_font(s_home_status_lbl, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(s_home_status_lbl, lv_color_hex(0x38BDF8), 0);
    lv_obj_align(s_home_status_lbl, LV_ALIGN_TOP_MID, 0, 46);

    /* Featured Hero App Tile: Spinning CD Jukebox */
    lv_obj_t *juke_btn = lv_button_create(root);
    lv_obj_set_size(juke_btn, 252, 84);
    lv_obj_align(juke_btn, LV_ALIGN_CENTER, 0, -102);
    lv_obj_set_style_radius(juke_btn, 30, 0);
    lv_obj_set_style_bg_color(juke_btn, lv_color_hex(0x06281E), 0);
    lv_obj_set_style_bg_opa(juke_btn, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(juke_btn, 3, 0);
    lv_obj_set_style_border_color(juke_btn, lv_color_hex(0x10B981), 0);
    lv_obj_set_style_shadow_width(juke_btn, 0, 0);
    lv_obj_set_style_pad_all(juke_btn, 0, 0);
    lv_obj_add_event_cb(juke_btn, launch_jukebox_cb, LV_EVENT_CLICKED, NULL);

    lv_obj_t *juke_title = lv_label_create(juke_btn);
    lv_label_set_text(juke_title, LV_SYMBOL_AUDIO "  JUKEBOX");
    lv_obj_set_style_text_font(juke_title, &lv_font_montserrat_24, 0);
    lv_obj_set_style_text_color(juke_title, lv_color_hex(0x6EE7B7), 0);
    lv_obj_align(juke_title, LV_ALIGN_CENTER, 0, -13);

    lv_obj_t *juke_sub = lv_label_create(juke_btn);
    lv_label_set_text(juke_sub, "Spinning Sonos CD");
    lv_obj_set_style_text_font(juke_sub, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(juke_sub, lv_color_hex(0xA7F3D0), 0);
    lv_obj_align(juke_sub, LV_ALIGN_CENTER, 0, 17);

    /* 2x2 Circular-Safe App Grid below */
    make_app_tile(root, -85,  -6, 158, 84, 24, LV_SYMBOL_CHARGE,   "Rockstars", 0x3B0764, 0xFF2E93, launch_rockstars_cb);
    make_app_tile(root,  85,  -6, 158, 84, 24, LV_SYMBOL_EYE_OPEN, "Buddy",     0x3B1115, 0xFBBF24, launch_buddy_cb);
    make_app_tile(root, -78,  86, 144, 76, 22, LV_SYMBOL_REFRESH,  "Clock",     0x082F49, 0x22D3EE, launch_clock_cb);
    make_app_tile(root,  78,  86, 144, 76, 22, LV_SYMBOL_SETTINGS, "Settings",  0x23144A, 0xA78BFA, launch_settings_cb);

    /* Compact Sleep Pill at bottom */
    lv_obj_t *sleep_btn = lv_button_create(root);
    lv_obj_set_size(sleep_btn, 134, 44);
    lv_obj_align(sleep_btn, LV_ALIGN_CENTER, 0, 158);
    lv_obj_set_style_radius(sleep_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(sleep_btn, lv_color_hex(0x111827), 0);
    lv_obj_set_style_bg_opa(sleep_btn, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(sleep_btn, 2, 0);
    lv_obj_set_style_border_color(sleep_btn, lv_color_hex(0x64748B), 0);
    lv_obj_set_style_shadow_width(sleep_btn, 0, 0);
    lv_obj_set_style_pad_all(sleep_btn, 0, 0);
    lv_obj_add_event_cb(sleep_btn, launch_sleep_cb, LV_EVENT_CLICKED, NULL);

    lv_obj_t *sleep_lbl = lv_label_create(sleep_btn);
    lv_label_set_text(sleep_lbl, LV_SYMBOL_POWER "  Sleep");
    lv_obj_set_style_text_font(sleep_lbl, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(sleep_lbl, lv_color_hex(0xE2E8F0), 0);
    lv_obj_center(sleep_lbl);

    lv_obj_t *hint = lv_label_create(root);
    lv_label_set_text(hint, "Side BOOT btn: Home / Sleep");
    lv_obj_set_style_text_font(hint, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(hint, lv_color_hex(0x475569), 0);
    lv_obj_align(hint, LV_ALIGN_BOTTOM_MID, 0, -16);
}

/* ==================== APP SWITCHING & HARDWARE BUTTON ==================== */
static void cleanup_active_app(void)
{
    jukebox_app_destroy();
    santa_screensaver_destroy();
    rockstars_game_destroy();

    if (s_clock_timer) {
        lv_timer_delete(s_clock_timer);
        s_clock_timer = NULL;
    }
    s_clock_arc = NULL;
    s_clock_time_lbl = NULL;
    s_clock_sub_lbl = NULL;

    if (s_set_timer) {
        lv_timer_delete(s_set_timer);
        s_set_timer = NULL;
    }
    s_set_bright_lbl = NULL;
    s_set_mem_lbl = NULL;
    s_set_ota_lbl = NULL;
    s_level_dot = NULL;
    s_home_status_lbl = NULL;

    if (s_app_container) {
        lv_obj_clean(s_app_container);
    }
}

static void open_app(active_app_t app)
{
    cleanup_active_app();
    s_active_app = app;

    switch (app) {
    case APP_HOME:
        ESP_LOGI(TAG, "Switched to HOME launcher");
        build_home_screen(s_app_container);
        break;
    case APP_JUKEBOX:
        ESP_LOGI(TAG, "Launched Spinning CD Jukebox");
        jukebox_app_create(s_app_container, on_buddy_exit);
        break;
    case APP_ROCKSTARS:
        ESP_LOGI(TAG, "Launched Times Table Rockstars");
        rockstars_game_create(s_app_container, on_buddy_exit);
        break;
    case APP_BUDDY:
        ESP_LOGI(TAG, "Launched Festive Buddy");
        santa_screensaver_create(s_app_container, on_buddy_exit);
        break;
    case APP_CLOCK:
        ESP_LOGI(TAG, "Launched Desk Clock");
        build_clock_app(s_app_container);
        break;
    case APP_SETTINGS:
        ESP_LOGI(TAG, "Launched Settings & IMU Level");
        build_settings_app(s_app_container);
        break;
    }
}

/* Poll physical side BOOT button (GPIO 0, active-LOW) at 33 Hz */
static void sys_btn_timer_cb(lv_timer_t *t)
{
    (void)t;
    bool down = (gpio_get_level(BOOT_BTN_GPIO) == 0);
    int64_t now = esp_timer_get_time();

    if (down && !s_btn_was_down && (now - s_last_btn_us > 280000LL)) {
        s_last_btn_us = now;
        jukebox_device_ctrl_t ctrl;
        jukebox_get_device_ctrl(&ctrl);
        bool locked_by_admin = ctrl.valid && (ctrl.paused || ctrl.terminated);
        if (display_fast_is_asleep()) {
            if (!locked_by_admin) {
                s_manual_wake_override = true;
                wake_from_sleep();
            }
        } else if (s_active_app != APP_HOME) {
            open_app(APP_HOME);
        } else {
            enter_sleep_mode();
        }
    }
    s_btn_was_down = down;

    /* Enforce Hub remote sleep/pause/terminate/schedule & idle auto-sleep every 500 ms */
    if (now - s_last_ctrl_check_us >= 500000LL) {
        s_last_ctrl_check_us = now;
        jukebox_device_ctrl_t ctrl;
        jukebox_get_device_ctrl(&ctrl);
        if (ctrl.valid) {
            /* 1. One-shot remote commands from Hub Admin */
            if (s_last_hub_cmd_seq < 0) {
                s_last_hub_cmd_seq = ctrl.cmd_seq;
            } else if (ctrl.cmd_seq > s_last_hub_cmd_seq) {
                s_last_hub_cmd_seq = ctrl.cmd_seq;
                if (strcmp(ctrl.cmd, "sleep") == 0 ||
                    strcmp(ctrl.cmd, "pause") == 0 ||
                    strcmp(ctrl.cmd, "terminate") == 0) {
                    s_manual_wake_override = false;
                    enter_sleep_mode();
                } else if (strcmp(ctrl.cmd, "wake") == 0) {
                    if (!ctrl.paused && !ctrl.terminated) {
                        s_manual_wake_override = true;
                        wake_from_sleep();
                        lv_display_trigger_activity(NULL);
                    }
                }
            }

            /* 2. Admin pause or termination lock */
            if (ctrl.paused || ctrl.terminated) {
                if (!display_fast_is_asleep()) {
                    enter_sleep_mode();
                }
            } else if (s_last_hub_paused && !ctrl.sleep_now) {
                /* Unpaused by admin during daytime -> wake immediately */
                wake_from_sleep();
                lv_display_trigger_activity(NULL);
            }
            s_last_hub_paused = (ctrl.paused || ctrl.terminated);

            /* 3. Per-device overnight sleep schedule (computed on Pi local clock) */
            if (!ctrl.paused && !ctrl.terminated) {
                if (ctrl.sleep_now && !s_last_hub_sleep_now) {
                    /* Bedtime just started */
                    s_manual_wake_override = false;
                } else if (!ctrl.sleep_now && s_last_hub_sleep_now) {
                    /* Morning wake time arrived -> wake automatically */
                    s_manual_wake_override = false;
                    if (display_fast_is_asleep()) {
                        wake_from_sleep();
                        lv_display_trigger_activity(NULL);
                    }
                }
                s_last_hub_sleep_now = ctrl.sleep_now;

                bool any_music = ctrl.any_playing || ctrl.playing;
                if (any_music) {
                    /* Keep display awake & reset idle burn-in timer while any speaker plays music */
                    lv_display_trigger_activity(NULL);
                }

                if (ctrl.sleep_now && !s_manual_wake_override && !any_music) {
                    if (!display_fast_is_asleep()) {
                        enter_sleep_mode();
                    }
                }

                /* 4. Per-device idle auto-sleep timeout (when nothing is playing on any speaker) */
                if (!display_fast_is_asleep() && ctrl.idle_sleep_min > 0 && !any_music) {
                    uint32_t idle_ms = lv_display_get_inactive_time(NULL);
                    if (idle_ms >= (uint32_t)ctrl.idle_sleep_min * 60000U) {
                        ESP_LOGI(TAG, "No music playing for %d min -> sleeping OLED to prevent burn-in",
                                 ctrl.idle_sleep_min);
                        enter_sleep_mode();
                    }
                }
            }
        } else if (!display_fast_is_asleep()) {
            /* Offline fallback: protect AMOLED from burn-in after 15 mins idle even if Hub unreachable */
            if (lv_display_get_inactive_time(NULL) >= 15U * 60000U) {
                enter_sleep_mode();
            }
        }
    }

    /* Floating OTA progress overlay when wireless update is actively streaming */
    if (!display_fast_is_asleep() && s_stage) {
        ota_status_t ost;
        ota_updater_get_status(&ost);
        if (ost.updating) {
            if (!s_ota_banner) {
                s_ota_banner = lv_obj_create(s_stage);
                lv_obj_set_size(s_ota_banner, LV_SIZE_CONTENT, 40);
                lv_obj_align(s_ota_banner, LV_ALIGN_CENTER, 0, 0);
                lv_obj_set_style_radius(s_ota_banner, LV_RADIUS_CIRCLE, 0);
                lv_obj_set_style_bg_color(s_ota_banner, lv_color_hex(0x064E3B), 0);
                lv_obj_set_style_bg_opa(s_ota_banner, 245, 0);
                lv_obj_set_style_border_width(s_ota_banner, 2, 0);
                lv_obj_set_style_border_color(s_ota_banner, lv_color_hex(0x34D399), 0);
                lv_obj_set_style_pad_hor(s_ota_banner, 20, 0);
                lv_obj_set_flag(s_ota_banner, LV_OBJ_FLAG_SCROLLABLE, false);
                lv_obj_set_flag(s_ota_banner, LV_OBJ_FLAG_CLICKABLE, false);
                s_ota_banner_lbl = lv_label_create(s_ota_banner);
                lv_obj_set_style_text_font(s_ota_banner_lbl, &lv_font_montserrat_16, 0);
                lv_obj_set_style_text_color(s_ota_banner_lbl, lv_color_hex(0xFFFFFF), 0);
                lv_obj_center(s_ota_banner_lbl);
            }
            lv_label_set_text(s_ota_banner_lbl, ost.status);
            lv_obj_set_flag(s_ota_banner, LV_OBJ_FLAG_HIDDEN, false);
            lv_obj_move_foreground(s_ota_banner);
        } else if (s_ota_banner) {
            lv_obj_set_flag(s_ota_banner, LV_OBJ_FLAG_HIDDEN, true);
        }
    }

    /* Update subtle Home status text once per second when on Home */
    if (!display_fast_is_asleep() && s_active_app == APP_HOME && s_home_status_lbl) {
        static int64_t last_stat = 0;
        if (now - last_stat > 1000000LL) {
            last_stat = now;
            if (jukebox_is_wifi_connected()) {
                lv_obj_set_style_text_color(s_home_status_lbl, lv_color_hex(0x34D399), 0);
                lv_label_set_text(s_home_status_lbl, LV_SYMBOL_WIFI "  CONNECTED");
            } else {
                lv_obj_set_style_text_color(s_home_status_lbl, lv_color_hex(0x38BDF8), 0);
                lv_label_set_text(s_home_status_lbl, LV_SYMBOL_WIFI "  CONNECTING...");
            }
        }
    }
}

void launcher_start(void)
{
    /* Configure physical BOOT button (GPIO 0) with internal pull-up */
    gpio_config_t btn_cfg = {
        .pin_bit_mask = (1ULL << BOOT_BTN_GPIO),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    gpio_config(&btn_cfg);

    lv_obj_t *scr = lv_screen_active();
    lv_obj_set_style_bg_color(scr, lv_color_hex(0x000000), 0);
    lv_obj_set_style_bg_opa(scr, LV_OPA_COVER, 0);
    lv_obj_set_flag(scr, LV_OBJ_FLAG_SCROLLABLE, false);

    s_stage = make_box(scr, 0x000000, 0);
    lv_obj_set_size(s_stage, AMOLED_H_RES, AMOLED_V_RES);

    s_app_container = make_box(s_stage, 0x000000, 0);
    lv_obj_set_size(s_app_container, AMOLED_H_RES, AMOLED_V_RES);

    /* Start on Home Launcher so all apps & Sleep are immediately visible */
    open_app(APP_HOME);

    lv_timer_create(sys_btn_timer_cb, 30, NULL);
    ESP_LOGI(TAG, "Home Launcher active (swipe up from bottom or press BOOT button to go Home/Sleep)");
}
