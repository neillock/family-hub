#include "rockstars_game.h"

#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "display_fast.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "rockstars_audio.h"

static const char *TAG = "rockstars";

/* ==================== GAME CONSTANTS & LEVELS ==================== */
#define NUM_LEVELS           8
#define QUESTION_DURATION_MS 10000
#define MAX_DECK_SIZE        18
#define NUM_SPARKS           10

typedef struct {
    uint8_t id;
    const char *name;
    const char *tables_label;
    uint8_t tables[12];
    uint8_t table_count;
    uint8_t question_count;
    bool focus_tricky;
    uint32_t accent_hex;
} rock_level_t;

static const rock_level_t k_levels[NUM_LEVELS] = {
    { 1, "Bedroom Jam",    "1x, 2x, 5x, 10x", {1, 2, 5, 10},                         4, 10, false, 0x22D3EE },
    { 2, "Garage Band",    "2x, 3x, 4x, 5x",  {2, 3, 4, 5},                          4, 12, false, 0x38BDF8 },
    { 3, "Talent Show",    "3x, 4x, 6x",      {3, 4, 6},                             3, 12, false, 0x4ADE80 },
    { 4, "Club Gig",       "6x, 7x, 8x",      {6, 7, 8},                             3, 12, false, 0xFBBF24 },
    { 5, "Rock Festival",  "7x, 8x, 9x",      {7, 8, 9},                             3, 14, false, 0xFB923C },
    { 6, "World Arena",    "9x, 11x, 12x",    {9, 11, 12},                           3, 14, false, 0xF472B6 },
    { 7, "Stadium Mix",    "ALL 1x - 12x",    {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12}, 12, 15, false, 0xA78BFA },
    { 8, "Legend Encore",  "TRICKY 1x - 12x", {2, 3, 4, 6, 7, 8, 9, 11, 12},          9, 18, true,  0xFF2E93 },
};

typedef struct {
    const char *name;
    uint32_t min_coins;
    uint32_t color_hex;
} rock_rank_t;

static const rock_rank_t k_ranks[] = {
    { "AIR GUITARIST", 0,    0x38BDF8 },
    { "BUSKER",        100,  0x4ADE80 },
    { "GARAGE ROCKER", 250,  0xFBBF24 },
    { "SUPPORT ACT",   450,  0xFB923C },
    { "FESTIVAL STAR", 750,  0xF472B6 },
    { "HEADLINER",     1100, 0xC084FC },
    { "ROCK LEGEND",   1600, 0xFF2E93 },
    { "ROCK GOD",      2400, 0xFFD43B },
};

#define NUM_RANKS (sizeof(k_ranks) / sizeof(k_ranks[0]))

/* Persistent player progress saved in NVS flash */
typedef struct {
    uint32_t magic;
    uint32_t coins;
    uint32_t best_streak;
    uint8_t highest_unlocked; /* 1..NUM_LEVELS */
    uint8_t level_stars[NUM_LEVELS];
    uint8_t unlock_all;
    uint8_t sound_enabled;
    uint8_t misses[12][12]; /* miss count per (a-1, b-1) fact for smart Level 8 focus */
} rock_save_t;

#define SAVE_MAGIC 0x524F434BU /* "ROCK" */

typedef struct {
    uint8_t a;
    uint8_t b;
    uint16_t answer;
    uint16_t choices[4];
} question_t;

typedef struct {
    uint8_t a;
    uint8_t b;
    uint16_t answer;
} missed_fact_t;

typedef struct {
    lv_obj_t *dot;
    float x;
    float y;
    float vx;
    float vy;
    int life;
} spark_t;

typedef enum {
    SCREEN_MENU = 0,
    SCREEN_PLAY,
    SCREEN_RESULTS,
} game_screen_t;

/* ==================== MODULE STATE ==================== */
static lv_obj_t *s_parent = NULL;
static lv_obj_t *s_root = NULL;
static void (*s_on_exit_cb)(void) = NULL;

static rock_save_t s_save;
static bool s_nvs_ready = false;

static game_screen_t s_screen = SCREEN_MENU;
static int s_selected_level = 0; /* 0..NUM_LEVELS-1 */

/* Gameplay session state */
static question_t s_deck[MAX_DECK_SIZE];
static int s_deck_len = 0;
static int s_q_index = 0;
static int s_score = 0;
static int s_coins_earned = 0;
static int s_correct_count = 0;
static int s_streak = 0;
static int s_best_round_streak = 0;
static int64_t s_total_correct_ms = 0;
static missed_fact_t s_missed[4];
static int s_missed_count = 0;
static bool s_answer_locked = false;
static int64_t s_q_start_us = 0;
static int s_last_tick_sec = 10;
static int s_unlocked_level_num = 0;

/* Active LVGL widgets */
static lv_timer_t *s_tick_timer = NULL;
static lv_timer_t *s_advance_timer = NULL;

/* Menu widgets */
static lv_obj_t *s_menu_lvl_num = NULL;
static lv_obj_t *s_menu_lvl_name = NULL;
static lv_obj_t *s_menu_lvl_tables = NULL;
static lv_obj_t *s_menu_lvl_meta = NULL;
static lv_obj_t *s_menu_lvl_card = NULL;
static lv_obj_t *s_menu_stars[3] = {NULL, NULL, NULL};
static lv_obj_t *s_menu_play_btn = NULL;
static lv_obj_t *s_menu_play_lbl = NULL;
static lv_obj_t *s_menu_sound_btn = NULL;
static lv_obj_t *s_menu_sound_lbl = NULL;
static lv_obj_t *s_menu_unlock_btn = NULL;
static lv_obj_t *s_menu_stats_lbl = NULL;
static lv_obj_t *s_menu_rank_lbl = NULL;

/* Play widgets */
static lv_obj_t *s_timer_arc = NULL;
static lv_obj_t *s_play_hdr_lbl = NULL;
static lv_obj_t *s_play_streak_lbl = NULL;
static lv_obj_t *s_play_q_card = NULL;
static lv_obj_t *s_play_q_lbl = NULL;
static lv_obj_t *s_play_fb_lbl = NULL;
static lv_obj_t *s_choice_btns[4] = {NULL, NULL, NULL, NULL};
static lv_obj_t *s_choice_lbls[4] = {NULL, NULL, NULL, NULL};
static spark_t s_sparks[NUM_SPARKS];

/* Swipe-up to exit gesture */
static int32_t s_swipe_start_y = 0;
static bool s_swipe_armed = false;

static void show_menu_screen(void);
static void start_level(int level_idx);
static void load_question(void);
static void show_results_screen(void);

/* ==================== NVS PERSISTENCE ==================== */
static void load_save_data(void)
{
    memset(&s_save, 0, sizeof(s_save));
    s_save.magic = SAVE_MAGIC;
    s_save.highest_unlocked = 1;
    s_save.sound_enabled = 1;

    if (!s_nvs_ready) {
        esp_err_t err = nvs_flash_init();
        if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
            nvs_flash_erase();
            err = nvs_flash_init();
        }
        s_nvs_ready = (err == ESP_OK);
    }

    if (!s_nvs_ready) return;

    nvs_handle_t h;
    if (nvs_open("rockstars", NVS_READONLY, &h) == ESP_OK) {
        size_t len = sizeof(rock_save_t);
        rock_save_t tmp;
        if (nvs_get_blob(h, "save_v1", &tmp, &len) == ESP_OK &&
            len == sizeof(rock_save_t) &&
            tmp.magic == SAVE_MAGIC) {
            s_save = tmp;
            if (s_save.highest_unlocked < 1) s_save.highest_unlocked = 1;
            if (s_save.highest_unlocked > NUM_LEVELS) s_save.highest_unlocked = NUM_LEVELS;
        }
        nvs_close(h);
    }

    rockstars_audio_set_enabled(s_save.sound_enabled != 0);
}

static void write_save_data(void)
{
    if (!s_nvs_ready) return;
    nvs_handle_t h;
    if (nvs_open("rockstars", NVS_READWRITE, &h) == ESP_OK) {
        nvs_set_blob(h, "save_v1", &s_save, sizeof(rock_save_t));
        nvs_commit(h);
        nvs_close(h);
    }
}

/* ==================== HELPERS ==================== */
static const rock_rank_t *get_current_rank(void)
{
    const rock_rank_t *r = &k_ranks[0];
    for (size_t i = 0; i < NUM_RANKS; i++) {
        if (s_save.coins >= k_ranks[i].min_coins) {
            r = &k_ranks[i];
        }
    }
    return r;
}

static int get_total_stars(void)
{
    int sum = 0;
    for (int i = 0; i < NUM_LEVELS; i++) {
        sum += s_save.level_stars[i];
    }
    return sum;
}

static bool is_level_unlocked(int idx)
{
    if (idx < 0 || idx >= NUM_LEVELS) return false;
    return (s_save.unlock_all != 0) || ((idx + 1) <= s_save.highest_unlocked);
}

static int get_multiplier(int streak)
{
    if (streak >= 10) return 4;
    if (streak >= 6) return 3;
    if (streak >= 3) return 2;
    return 1;
}

static uint32_t rand_range(uint32_t max_excl)
{
    if (max_excl <= 1) return 0;
    return esp_random() % max_excl;
}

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
    lv_obj_align(pill, LV_ALIGN_BOTTOM_MID, 0, -12);
    lv_obj_set_style_bg_opa(pill, 110, 0);
}

/* Draw a clean glowing 3-star badge row (no Unicode emojis needed) */
static void style_star_dot(lv_obj_t *star_obj, bool earned)
{
    if (!star_obj) return;
    if (earned) {
        lv_obj_set_style_bg_color(star_obj, lv_color_hex(0xFFD43B), 0);
        lv_obj_set_style_border_color(star_obj, lv_color_hex(0xFFF3BF), 0);
        lv_obj_set_style_text_color(star_obj, lv_color_hex(0x1E1038), 0);
    } else {
        lv_obj_set_style_bg_color(star_obj, lv_color_hex(0x1E1B4B), 0);
        lv_obj_set_style_border_color(star_obj, lv_color_hex(0x475569), 0);
        lv_obj_set_style_text_color(star_obj, lv_color_hex(0x64748B), 0);
    }
}

static lv_obj_t *create_star_badge(lv_obj_t *parent, int32_t size, const lv_font_t *font)
{
    lv_obj_t *b = make_box(parent, 0x1E1B4B, LV_RADIUS_CIRCLE);
    lv_obj_set_size(b, size, size);
    lv_obj_set_style_border_width(b, 2, 0);
    lv_obj_set_style_border_color(b, lv_color_hex(0x475569), 0);

    lv_obj_t *lbl = lv_label_create(b);
    lv_label_set_text(lbl, LV_SYMBOL_CHARGE);
    lv_obj_set_style_text_font(lbl, font, 0);
    lv_obj_center(lbl);
    return b;
}

/* Cute mini Rockstar Mascot badge drawn with crisp LVGL vector shapes */
static lv_obj_t *create_rockstar_mascot(lv_obj_t *parent, uint32_t hair_hex, bool has_shades)
{
    lv_obj_t *wrap = make_box(parent, 0x221452, LV_RADIUS_CIRCLE);
    lv_obj_set_size(wrap, 74, 74);
    lv_obj_set_style_border_width(wrap, 3, 0);
    lv_obj_set_style_border_color(wrap, lv_color_hex(hair_hex), 0);

    /* Spiky hair tufts */
    lv_obj_t *h1 = make_box(wrap, hair_hex, 8);
    lv_obj_set_size(h1, 22, 16);
    lv_obj_align(h1, LV_ALIGN_TOP_MID, -10, 5);

    lv_obj_t *h2 = make_box(wrap, hair_hex, 8);
    lv_obj_set_size(h2, 22, 18);
    lv_obj_align(h2, LV_ALIGN_TOP_MID, 10, 4);

    /* Face */
    lv_obj_t *face = make_box(wrap, 0xFFCFB0, LV_RADIUS_CIRCLE);
    lv_obj_set_size(face, 44, 44);
    lv_obj_align(face, LV_ALIGN_CENTER, 0, 5);

    /* Rosy cheeks */
    lv_obj_t *c1 = make_box(face, 0xFF6B9D, LV_RADIUS_CIRCLE);
    lv_obj_set_size(c1, 8, 5);
    lv_obj_align(c1, LV_ALIGN_CENTER, -13, 5);
    lv_obj_set_style_bg_opa(c1, 140, 0);

    lv_obj_t *c2 = make_box(face, 0xFF6B9D, LV_RADIUS_CIRCLE);
    lv_obj_set_size(c2, 8, 5);
    lv_obj_align(c2, LV_ALIGN_CENTER, 13, 5);
    lv_obj_set_style_bg_opa(c2, 140, 0);

    if (has_shades) {
        /* Cool neon rock visor shades unlocked once kid earns 100+ coins! */
        lv_obj_t *visor = make_box(face, 0x00E5FF, 5);
        lv_obj_set_size(visor, 36, 11);
        lv_obj_align(visor, LV_ALIGN_CENTER, 0, -4);
        lv_obj_set_style_border_width(visor, 2, 0);
        lv_obj_set_style_border_color(visor, lv_color_hex(0x151036), 0);
    } else {
        lv_obj_t *e1 = make_box(face, 0x151036, LV_RADIUS_CIRCLE);
        lv_obj_set_size(e1, 7, 7);
        lv_obj_align(e1, LV_ALIGN_CENTER, -9, -3);

        lv_obj_t *e2 = make_box(face, 0x151036, LV_RADIUS_CIRCLE);
        lv_obj_set_size(e2, 7, 7);
        lv_obj_align(e2, LV_ALIGN_CENTER, 9, -3);
    }

    /* Big rockstar grin */
    lv_obj_t *mouth = make_box(face, 0xFF2E93, LV_RADIUS_CIRCLE);
    lv_obj_set_size(mouth, 16, 8);
    lv_obj_align(mouth, LV_ALIGN_CENTER, 0, 10);

    return wrap;
}

/* ==================== SMART QUESTION & DISTRACTOR GENERATOR ==================== */
static void build_choices(uint8_t a, uint8_t b, uint16_t out[4])
{
    uint16_t ans = (uint16_t)(a * b);
    int cands[12] = {
        (a + 1) * b,
        (a > 1) ? (a - 1) * b : ans + 2,
        a * (b + 1),
        (b > 1) ? a * (b - 1) : ans + 3,
        (a + 2) * b,
        a * (b + 2),
        ans + 1,
        ans - 1,
        ans + 2,
        ans - 2,
        ans + 10,
        ans - 10,
    };

    /* Shuffle candidate pool */
    for (int i = 11; i > 0; i--) {
        int j = (int)rand_range((uint32_t)(i + 1));
        int tmp = cands[i];
        cands[i] = cands[j];
        cands[j] = tmp;
    }

    out[0] = ans;
    int filled = 1;

    for (int i = 0; i < 12 && filled < 4; i++) {
        int v = cands[i];
        if (v <= 0 || v > 156 || v == ans) continue;
        bool dup = false;
        for (int k = 0; k < filled; k++) {
            if (out[k] == (uint16_t)v) { dup = true; break; }
        }
        if (!dup) {
            out[filled++] = (uint16_t)v;
        }
    }

    int step = 1;
    while (filled < 4) {
        int v = ans + step++;
        bool dup = false;
        for (int k = 0; k < filled; k++) {
            if (out[k] == (uint16_t)v) { dup = true; break; }
        }
        if (!dup) out[filled++] = (uint16_t)v;
    }

    /* Shuffle the 4 final buttons */
    for (int i = 3; i > 0; i--) {
        int j = (int)rand_range((uint32_t)(i + 1));
        uint16_t tmp = out[i];
        out[i] = out[j];
        out[j] = tmp;
    }
}

static void generate_deck_for_level(const rock_level_t *lvl)
{
    typedef struct {
        uint8_t a;
        uint8_t b;
        uint8_t weight;
        bool used;
    } pair_item_t;

    pair_item_t pool[144];
    int pool_len = 0;

    bool has_one_table = false;
    for (int i = 0; i < lvl->table_count; i++) {
        if (lvl->tables[i] == 1) has_one_table = true;
    }

    for (int i = 0; i < lvl->table_count; i++) {
        uint8_t t = lvl->tables[i];
        for (uint8_t m = 1; m <= 12; m++) {
            uint8_t lo = (t < m) ? t : m;
            uint8_t hi = (t < m) ? m : t;

            bool exists = false;
            for (int k = 0; k < pool_len; k++) {
                if (pool[k].a == lo && pool[k].b == hi) {
                    exists = true;
                    break;
                }
            }
            if (exists) continue;

            uint8_t miss_cnt = s_save.misses[lo - 1][hi - 1];
            uint8_t w = 2;
            if (lvl->focus_tricky && miss_cnt > 0) {
                w = (uint8_t)(4 + ((miss_cnt > 5) ? 5 : miss_cnt));
            } else if (miss_cnt > 0) {
                w = 4;
            }
            if (lo == 1 && !has_one_table) {
                w = 1;
            }

            pool[pool_len].a = lo;
            pool[pool_len].b = hi;
            pool[pool_len].weight = w;
            pool[pool_len].used = false;
            pool_len++;
        }
    }

    s_deck_len = lvl->question_count;
    if (s_deck_len > MAX_DECK_SIZE) s_deck_len = MAX_DECK_SIZE;

    for (int q = 0; q < s_deck_len; q++) {
        int total_w = 0;
        for (int i = 0; i < pool_len; i++) {
            if (!pool[i].used) total_w += pool[i].weight;
        }
        if (total_w == 0) {
            for (int i = 0; i < pool_len; i++) {
                pool[i].used = false;
                total_w += pool[i].weight;
            }
        }

        int pick = (int)rand_range((uint32_t)total_w);
        int chosen = 0;
        for (int i = 0; i < pool_len; i++) {
            if (pool[i].used) continue;
            pick -= pool[i].weight;
            if (pick < 0) {
                chosen = i;
                break;
            }
        }
        pool[chosen].used = true;

        bool swap = (rand_range(2) == 1);
        uint8_t a = swap ? pool[chosen].b : pool[chosen].a;
        uint8_t b = swap ? pool[chosen].a : pool[chosen].b;

        s_deck[q].a = a;
        s_deck[q].b = b;
        s_deck[q].answer = (uint16_t)(a * b);
        build_choices(a, b, s_deck[q].choices);
    }
}

/* ==================== TIMERS & EXIT ==================== */
static void stop_game_timers(void)
{
    if (s_tick_timer) {
        lv_timer_delete(s_tick_timer);
        s_tick_timer = NULL;
    }
    if (s_advance_timer) {
        lv_timer_delete(s_advance_timer);
        s_advance_timer = NULL;
    }
}

static void deferred_exit_cb(void *arg)
{
    (void)arg;
    void (*cb)(void) = s_on_exit_cb;
    rockstars_game_destroy();
    if (cb) cb();
}

static void swipe_up_exit_cb(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    lv_indev_t *indev = lv_indev_active();
    if (!indev) return;

    lv_point_t pt;
    lv_indev_get_point(indev, &pt);

    if (code == LV_EVENT_PRESSED) {
        s_swipe_start_y = pt.y;
        s_swipe_armed = (pt.y >= 385);
    } else if (code == LV_EVENT_PRESSING && s_swipe_armed) {
        if ((s_swipe_start_y - pt.y) >= 65) {
            s_swipe_armed = false;
            lv_async_call(deferred_exit_cb, NULL);
        }
    } else if (code == LV_EVENT_RELEASED || code == LV_EVENT_PRESS_LOST) {
        s_swipe_armed = false;
    }
}

/* ==================== CELEBRATION SPARKS ==================== */
static void spawn_sparks(int cx, int cy)
{
    static const uint32_t colors[5] = {0xFFD43B, 0xFF2E93, 0x00E5FF, 0x4ADE80, 0xC084FC};
    for (int i = 0; i < NUM_SPARKS; i++) {
        if (!s_sparks[i].dot) continue;
        float angle = (float)i * (2.0f * (float)M_PI / (float)NUM_SPARKS) + ((float)rand_range(30) * 0.01f);
        float speed = 3.6f + (float)rand_range(35) * 0.1f;
        s_sparks[i].x = (float)cx;
        s_sparks[i].y = (float)cy;
        s_sparks[i].vx = cosf(angle) * speed;
        s_sparks[i].vy = sinf(angle) * speed - 1.5f;
        s_sparks[i].life = 18;
        lv_obj_set_style_bg_color(s_sparks[i].dot, lv_color_hex(colors[i % 5]), 0);
        lv_obj_set_style_bg_opa(s_sparks[i].dot, LV_OPA_COVER, 0);
        lv_obj_set_pos(s_sparks[i].dot, cx, cy);
        lv_obj_set_flag(s_sparks[i].dot, LV_OBJ_FLAG_HIDDEN, false);
    }
}

static void update_sparks(void)
{
    for (int i = 0; i < NUM_SPARKS; i++) {
        if (!s_sparks[i].dot || s_sparks[i].life <= 0) continue;
        s_sparks[i].x += s_sparks[i].vx;
        s_sparks[i].y += s_sparks[i].vy;
        s_sparks[i].vy += 0.25f;
        s_sparks[i].life--;

        if (s_sparks[i].life <= 0) {
            lv_obj_set_flag(s_sparks[i].dot, LV_OBJ_FLAG_HIDDEN, true);
        } else {
            lv_obj_set_pos(s_sparks[i].dot, (int32_t)s_sparks[i].x, (int32_t)s_sparks[i].y);
            lv_obj_set_style_bg_opa(s_sparks[i].dot, (lv_opa_t)(s_sparks[i].life * 14), 0);
        }
    }
}

/* ==================== SCREEN 1: ROCKSTAR TOUR MENU ==================== */
static void refresh_menu_ui(void)
{
    const rock_level_t *lvl = &k_levels[s_selected_level];
    bool unlocked = is_level_unlocked(s_selected_level);
    int stars = s_save.level_stars[s_selected_level];
    const rock_rank_t *rank = get_current_rank();

    lv_label_set_text_fmt(s_menu_lvl_num, "LEVEL %u / %d", (unsigned)lvl->id, NUM_LEVELS);
    lv_label_set_text(s_menu_lvl_name, lvl->name);
    lv_label_set_text(s_menu_lvl_tables, lvl->tables_label);
    lv_obj_set_style_text_color(s_menu_lvl_tables, lv_color_hex(lvl->accent_hex), 0);

    if (unlocked) {
        lv_label_set_text_fmt(s_menu_lvl_meta, "%u Qs  ·  10s each", (unsigned)lvl->question_count);
        lv_obj_set_style_border_color(s_menu_lvl_card, lv_color_hex(lvl->accent_hex), 0);
        lv_obj_set_style_bg_color(s_menu_play_btn, lv_color_hex(0xF59E0B), 0);
        lv_obj_set_style_border_color(s_menu_play_btn, lv_color_hex(0xFEF08A), 0);
        lv_label_set_text(s_menu_play_lbl, LV_SYMBOL_PLAY "  ROCK ON!");
        lv_obj_set_style_text_color(s_menu_play_lbl, lv_color_hex(0x160C2E), 0);
    } else {
        lv_label_set_text_fmt(s_menu_lvl_meta, "Get 2 stars on Level %u!", (unsigned)(lvl->id - 1));
        lv_obj_set_style_border_color(s_menu_lvl_card, lv_color_hex(0x475569), 0);
        lv_obj_set_style_bg_color(s_menu_play_btn, lv_color_hex(0x334155), 0);
        lv_obj_set_style_border_color(s_menu_play_btn, lv_color_hex(0x64748B), 0);
        lv_label_set_text(s_menu_play_lbl, "LOCKED");
        lv_obj_set_style_text_color(s_menu_play_lbl, lv_color_hex(0x94A3B8), 0);
    }

    for (int i = 0; i < 3; i++) {
        style_star_dot(s_menu_stars[i], unlocked && (i < stars));
    }

    lv_label_set_text(s_menu_rank_lbl, rank->name);
    lv_obj_set_style_text_color(s_menu_rank_lbl, lv_color_hex(rank->color_hex), 0);

    lv_label_set_text_fmt(s_menu_stats_lbl, "Coins %lu  ·  Stars %d/%d  ·  Best %lu",
                          (unsigned long)s_save.coins,
                          get_total_stars(),
                          NUM_LEVELS * 3,
                          (unsigned long)s_save.best_streak);

    lv_label_set_text(s_menu_sound_lbl, s_save.sound_enabled ? LV_SYMBOL_VOLUME_MAX : LV_SYMBOL_MUTE);
    lv_obj_set_style_border_color(s_menu_sound_btn,
                                  lv_color_hex(s_save.sound_enabled ? 0x22D3EE : 0x475569), 0);

    lv_obj_set_style_bg_color(s_menu_unlock_btn,
                              lv_color_hex(s_save.unlock_all ? 0x16A34A : 0x1E1B4B), 0);
    lv_obj_set_style_border_color(s_menu_unlock_btn,
                                  lv_color_hex(s_save.unlock_all ? 0x86EFAC : 0x64748B), 0);
}

static void menu_prev_cb(lv_event_t *e)
{
    (void)e;
    s_selected_level = (s_selected_level + NUM_LEVELS - 1) % NUM_LEVELS;
    rockstars_audio_play(ROCK_SFX_TAP, 0);
    refresh_menu_ui();
}

static void menu_next_cb(lv_event_t *e)
{
    (void)e;
    s_selected_level = (s_selected_level + 1) % NUM_LEVELS;
    rockstars_audio_play(ROCK_SFX_TAP, 0);
    refresh_menu_ui();
}

static void menu_sound_cb(lv_event_t *e)
{
    (void)e;
    s_save.sound_enabled = s_save.sound_enabled ? 0 : 1;
    rockstars_audio_set_enabled(s_save.sound_enabled != 0);
    write_save_data();
    if (s_save.sound_enabled) {
        rockstars_audio_play(ROCK_SFX_TAP, 0);
    }
    refresh_menu_ui();
}

static void menu_unlock_all_cb(lv_event_t *e)
{
    (void)e;
    s_save.unlock_all = s_save.unlock_all ? 0 : 1;
    write_save_data();
    rockstars_audio_play(ROCK_SFX_TAP, 0);
    refresh_menu_ui();
}

static void menu_play_cb(lv_event_t *e)
{
    (void)e;
    if (!is_level_unlocked(s_selected_level)) {
        rockstars_audio_play(ROCK_SFX_WRONG, 0);
        return;
    }
    rockstars_audio_play(ROCK_SFX_TAP, 0);
    start_level(s_selected_level);
}

static void show_menu_screen(void)
{
    stop_game_timers();
    s_screen = SCREEN_MENU;
    lv_obj_clean(s_root);

    /* Subtle circular neon stage border */
    lv_obj_t *ring = make_box(s_root, 0x000000, LV_RADIUS_CIRCLE);
    lv_obj_set_size(ring, AMOLED_H_RES - 10, AMOLED_V_RES - 10);
    lv_obj_center(ring);
    lv_obj_set_style_bg_opa(ring, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(ring, 3, 0);
    lv_obj_set_style_border_color(ring, lv_color_hex(0x6D28D9), 0);

    /* Title */
    lv_obj_t *title = lv_label_create(s_root);
    lv_label_set_text(title, LV_SYMBOL_AUDIO "  ROCKSTARS");
    lv_obj_set_style_text_font(title, &lv_font_montserrat_20, 0);
    lv_obj_set_style_text_color(title, lv_color_hex(0xFFD43B), 0);
    lv_obj_align(title, LV_ALIGN_TOP_MID, 0, 26);

    /* Rank label under title */
    s_menu_rank_lbl = lv_label_create(s_root);
    lv_obj_set_style_text_font(s_menu_rank_lbl, &lv_font_montserrat_14, 0);
    lv_obj_align(s_menu_rank_lbl, LV_ALIGN_TOP_MID, 0, 52);

    /* Cute Rockstar mascot in upper-center */
    const rock_rank_t *rank = get_current_rank();
    lv_obj_t *mascot = create_rockstar_mascot(s_root, rank->color_hex, s_save.coins >= 100);
    lv_obj_align(mascot, LV_ALIGN_CENTER, 0, -118);

    /* Sound toggle button (left of mascot) */
    s_menu_sound_btn = lv_button_create(s_root);
    lv_obj_set_size(s_menu_sound_btn, 46, 46);
    lv_obj_align(s_menu_sound_btn, LV_ALIGN_CENTER, -96, -118);
    lv_obj_set_style_radius(s_menu_sound_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(s_menu_sound_btn, lv_color_hex(0x1E1B4B), 0);
    lv_obj_set_style_border_width(s_menu_sound_btn, 2, 0);
    lv_obj_set_style_shadow_width(s_menu_sound_btn, 0, 0);
    lv_obj_add_event_cb(s_menu_sound_btn, menu_sound_cb, LV_EVENT_CLICKED, NULL);
    s_menu_sound_lbl = lv_label_create(s_menu_sound_btn);
    lv_obj_set_style_text_font(s_menu_sound_lbl, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(s_menu_sound_lbl, lv_color_hex(0xFFFFFF), 0);
    lv_obj_center(s_menu_sound_lbl);

    /* Parent Unlock-All toggle button (right of mascot) */
    s_menu_unlock_btn = lv_button_create(s_root);
    lv_obj_set_size(s_menu_unlock_btn, 46, 46);
    lv_obj_align(s_menu_unlock_btn, LV_ALIGN_CENTER, 96, -118);
    lv_obj_set_style_radius(s_menu_unlock_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_border_width(s_menu_unlock_btn, 2, 0);
    lv_obj_set_style_shadow_width(s_menu_unlock_btn, 0, 0);
    lv_obj_add_event_cb(s_menu_unlock_btn, menu_unlock_all_cb, LV_EVENT_CLICKED, NULL);
    lv_obj_t *ulbl = lv_label_create(s_menu_unlock_btn);
    lv_label_set_text(ulbl, "ALL");
    lv_obj_set_style_text_font(ulbl, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(ulbl, lv_color_hex(0xFFFFFF), 0);
    lv_obj_center(ulbl);

    /* Center Level Selector Card */
    s_menu_lvl_card = make_box(s_root, 0x160E38, 26);
    lv_obj_set_size(s_menu_lvl_card, 262, 144);
    lv_obj_align(s_menu_lvl_card, LV_ALIGN_CENTER, 0, 4);
    lv_obj_set_style_border_width(s_menu_lvl_card, 3, 0);

    s_menu_lvl_num = lv_label_create(s_menu_lvl_card);
    lv_obj_set_style_text_font(s_menu_lvl_num, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(s_menu_lvl_num, lv_color_hex(0x94A3B8), 0);
    lv_obj_align(s_menu_lvl_num, LV_ALIGN_TOP_LEFT, 16, 12);

    /* 3 mini stars top-right inside card */
    for (int i = 0; i < 3; i++) {
        s_menu_stars[i] = create_star_badge(s_menu_lvl_card, 24, &lv_font_montserrat_14);
        lv_obj_align(s_menu_stars[i], LV_ALIGN_TOP_RIGHT, -14 - (2 - i) * 28, 9);
    }

    s_menu_lvl_name = lv_label_create(s_menu_lvl_card);
    lv_obj_set_style_text_font(s_menu_lvl_name, &lv_font_montserrat_24, 0);
    lv_obj_set_style_text_color(s_menu_lvl_name, lv_color_hex(0xFFFFFF), 0);
    lv_obj_align(s_menu_lvl_name, LV_ALIGN_CENTER, 0, -6);

    s_menu_lvl_tables = lv_label_create(s_menu_lvl_card);
    lv_obj_set_style_text_font(s_menu_lvl_tables, &lv_font_montserrat_20, 0);
    lv_obj_align(s_menu_lvl_tables, LV_ALIGN_CENTER, 0, 26);

    s_menu_lvl_meta = lv_label_create(s_menu_lvl_card);
    lv_obj_set_style_text_font(s_menu_lvl_meta, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(s_menu_lvl_meta, lv_color_hex(0xCBD5E1), 0);
    lv_obj_align(s_menu_lvl_meta, LV_ALIGN_BOTTOM_MID, 0, -10);

    /* Left & Right Big Level Arrow Buttons */
    lv_obj_t *prev_btn = lv_button_create(s_root);
    lv_obj_set_size(prev_btn, 58, 58);
    lv_obj_align(prev_btn, LV_ALIGN_CENTER, -168, 4);
    lv_obj_set_style_radius(prev_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(prev_btn, lv_color_hex(0x1E1B4B), 0);
    lv_obj_set_style_border_width(prev_btn, 2, 0);
    lv_obj_set_style_border_color(prev_btn, lv_color_hex(0x38BDF8), 0);
    lv_obj_set_style_shadow_width(prev_btn, 0, 0);
    lv_obj_add_event_cb(prev_btn, menu_prev_cb, LV_EVENT_CLICKED, NULL);
    lv_obj_t *pl = lv_label_create(prev_btn);
    lv_label_set_text(pl, LV_SYMBOL_LEFT);
    lv_obj_set_style_text_font(pl, &lv_font_montserrat_24, 0);
    lv_obj_center(pl);

    lv_obj_t *next_btn = lv_button_create(s_root);
    lv_obj_set_size(next_btn, 58, 58);
    lv_obj_align(next_btn, LV_ALIGN_CENTER, 168, 4);
    lv_obj_set_style_radius(next_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(next_btn, lv_color_hex(0x1E1B4B), 0);
    lv_obj_set_style_border_width(next_btn, 2, 0);
    lv_obj_set_style_border_color(next_btn, lv_color_hex(0x38BDF8), 0);
    lv_obj_set_style_shadow_width(next_btn, 0, 0);
    lv_obj_add_event_cb(next_btn, menu_next_cb, LV_EVENT_CLICKED, NULL);
    lv_obj_t *nl = lv_label_create(next_btn);
    lv_label_set_text(nl, LV_SYMBOL_RIGHT);
    lv_obj_set_style_text_font(nl, &lv_font_montserrat_24, 0);
    lv_obj_center(nl);

    /* Stats line */
    s_menu_stats_lbl = lv_label_create(s_root);
    lv_obj_set_style_text_font(s_menu_stats_lbl, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(s_menu_stats_lbl, lv_color_hex(0x94A3B8), 0);
    lv_obj_align(s_menu_stats_lbl, LV_ALIGN_CENTER, 0, 96);

    /* Big Neon Gold Play Button */
    s_menu_play_btn = lv_button_create(s_root);
    lv_obj_set_size(s_menu_play_btn, 224, 56);
    lv_obj_align(s_menu_play_btn, LV_ALIGN_CENTER, 0, 148);
    lv_obj_set_style_radius(s_menu_play_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_border_width(s_menu_play_btn, 3, 0);
    lv_obj_set_style_shadow_width(s_menu_play_btn, 0, 0);
    lv_obj_add_event_cb(s_menu_play_btn, menu_play_cb, LV_EVENT_CLICKED, NULL);

    s_menu_play_lbl = lv_label_create(s_menu_play_btn);
    lv_obj_set_style_text_font(s_menu_play_lbl, &lv_font_montserrat_24, 0);
    lv_obj_center(s_menu_play_lbl);

    add_home_pill(s_root);
    refresh_menu_ui();
}

/* ==================== SCREEN 2: QUICK-FIRE 10s GAMEPLAY ==================== */
static void advance_question_cb(lv_timer_t *t)
{
    (void)t;
    if (s_advance_timer) {
        lv_timer_delete(s_advance_timer);
        s_advance_timer = NULL;
    }
    s_q_index++;
    if (s_q_index >= s_deck_len) {
        show_results_screen();
    } else {
        load_question();
    }
}

static void record_miss(uint8_t a, uint8_t b, uint16_t ans)
{
    uint8_t lo = (a < b) ? a : b;
    uint8_t hi = (a < b) ? b : a;
    if (lo >= 1 && lo <= 12 && hi >= 1 && hi <= 12) {
        if (s_save.misses[lo - 1][hi - 1] < 250) {
            s_save.misses[lo - 1][hi - 1]++;
        }
    }
    for (int i = 0; i < s_missed_count; i++) {
        if (s_missed[i].a == a && s_missed[i].b == b) return;
    }
    if (s_missed_count < 4) {
        s_missed[s_missed_count].a = a;
        s_missed[s_missed_count].b = b;
        s_missed[s_missed_count].answer = ans;
        s_missed_count++;
    }
}

static void record_hit(uint8_t a, uint8_t b)
{
    uint8_t lo = (a < b) ? a : b;
    uint8_t hi = (a < b) ? b : a;
    if (lo >= 1 && lo <= 12 && hi >= 1 && hi <= 12) {
        if (s_save.misses[lo - 1][hi - 1] > 0) {
            s_save.misses[lo - 1][hi - 1]--;
        }
    }
}

static void reveal_answers(int tapped_slot, bool is_correct)
{
    const question_t *q = &s_deck[s_q_index];
    for (int i = 0; i < 4; i++) {
        lv_obj_t *btn = s_choice_btns[i];
        if (!btn) continue;
        if (q->choices[i] == q->answer) {
            lv_obj_set_style_bg_color(btn, lv_color_hex(0x16A34A), 0);
            lv_obj_set_style_border_color(btn, lv_color_hex(0xBBF7D0), 0);
            lv_obj_set_style_opa(btn, LV_OPA_COVER, 0);
        } else if (i == tapped_slot && !is_correct) {
            lv_obj_set_style_bg_color(btn, lv_color_hex(0xE11D48), 0);
            lv_obj_set_style_border_color(btn, lv_color_hex(0xFECDD3), 0);
            lv_obj_set_style_opa(btn, LV_OPA_COVER, 0);
        } else {
            lv_obj_set_style_opa(btn, 95, 0);
        }
    }
}

static void handle_choice_tap(lv_event_t *e)
{
    if (s_answer_locked || s_screen != SCREEN_PLAY) return;
    s_answer_locked = true;

    int slot = (int)(intptr_t)lv_event_get_user_data(e);
    if (slot < 0 || slot > 3) return;

    const question_t *q = &s_deck[s_q_index];
    int64_t elapsed_ms = (esp_timer_get_time() - s_q_start_us) / 1000LL;
    if (elapsed_ms > QUESTION_DURATION_MS) elapsed_ms = QUESTION_DURATION_MS;

    bool ok = (q->choices[slot] == q->answer);
    reveal_answers(slot, ok);

    if (ok) {
        s_correct_count++;
        s_streak++;
        if (s_streak > s_best_round_streak) s_best_round_streak = s_streak;
        s_total_correct_ms += elapsed_ms;
        record_hit(q->a, q->b);

        bool fast = (elapsed_ms <= 3500);
        int mult = get_multiplier(s_streak);
        int pts = (100 + (fast ? 50 : 0)) * mult;
        s_score += pts;
        s_coins_earned += 8 + (fast ? 4 : 0);

        lv_label_set_text_fmt(s_play_fb_lbl, fast ? "LIGHTNING! +%d" : "ROCK ON! +%d", pts);
        lv_obj_set_style_text_color(s_play_fb_lbl, lv_color_hex(0x4ADE80), 0);
        lv_obj_set_style_border_color(s_play_q_card, lv_color_hex(0x4ADE80), 0);

        spawn_sparks(233, 154);

        if (s_streak > 0 && (s_streak % 5) == 0) {
            rockstars_audio_play(ROCK_SFX_STREAK_BIG, s_streak);
        } else {
            rockstars_audio_play(ROCK_SFX_CORRECT, s_streak);
        }

        s_advance_timer = lv_timer_create(advance_question_cb, 650, NULL);
        lv_timer_set_repeat_count(s_advance_timer, 1);
    } else {
        s_streak = 0;
        record_miss(q->a, q->b, q->answer);
        lv_label_set_text_fmt(s_play_fb_lbl, "Almost! %u x %u = %u",
                              (unsigned)q->a, (unsigned)q->b, (unsigned)q->answer);
        lv_obj_set_style_text_color(s_play_fb_lbl, lv_color_hex(0xFFD43B), 0);
        lv_obj_set_style_border_color(s_play_q_card, lv_color_hex(0xF59E0B), 0);
        rockstars_audio_play(ROCK_SFX_WRONG, 0);

        s_advance_timer = lv_timer_create(advance_question_cb, 1500, NULL);
        lv_timer_set_repeat_count(s_advance_timer, 1);
    }
}

static void handle_timeout(void)
{
    if (s_answer_locked || s_screen != SCREEN_PLAY) return;
    s_answer_locked = true;
    s_streak = 0;

    const question_t *q = &s_deck[s_q_index];
    record_miss(q->a, q->b, q->answer);
    reveal_answers(-1, false);

    lv_arc_set_end_angle(s_timer_arc, 0);
    lv_label_set_text_fmt(s_play_fb_lbl, "Time! %u x %u = %u",
                          (unsigned)q->a, (unsigned)q->b, (unsigned)q->answer);
    lv_obj_set_style_text_color(s_play_fb_lbl, lv_color_hex(0xFFD43B), 0);
    lv_obj_set_style_border_color(s_play_q_card, lv_color_hex(0xFF2E63), 0);
    rockstars_audio_play(ROCK_SFX_WRONG, 0);

    s_advance_timer = lv_timer_create(advance_question_cb, 1500, NULL);
    lv_timer_set_repeat_count(s_advance_timer, 1);
}

static void play_tick_cb(lv_timer_t *t)
{
    (void)t;
    if (display_fast_is_asleep() || s_screen != SCREEN_PLAY) return;

    update_sparks();

    if (s_answer_locked) return;

    int64_t elapsed_ms = (esp_timer_get_time() - s_q_start_us) / 1000LL;
    int64_t rem_ms = QUESTION_DURATION_MS - elapsed_ms;
    if (rem_ms <= 0) {
        handle_timeout();
        return;
    }

    int32_t deg = (int32_t)((rem_ms * 360LL) / QUESTION_DURATION_MS);
    lv_arc_set_end_angle(s_timer_arc, deg);

    uint32_t arc_hex = 0x00E5FF;
    if (rem_ms <= 3000) arc_hex = 0xFF2E63;
    else if (rem_ms <= 5500) arc_hex = 0xFFD43B;
    lv_obj_set_style_arc_color(s_timer_arc, lv_color_hex(arc_hex), LV_PART_INDICATOR);

    int sec_whole = (int)(rem_ms / 1000);
    int sec_tenth = (int)((rem_ms % 1000) / 100);
    int mult = get_multiplier(s_streak);
    if (s_streak >= 3) {
        lv_label_set_text_fmt(s_play_streak_lbl, "STREAK %d x%d · %d.%ds", s_streak, mult, sec_whole, sec_tenth);
        lv_obj_set_style_text_color(s_play_streak_lbl, lv_color_hex(0xFFD43B), 0);
    } else {
        lv_label_set_text_fmt(s_play_streak_lbl, "STREAK %d  ·  %d.%ds", s_streak, sec_whole, sec_tenth);
        lv_obj_set_style_text_color(s_play_streak_lbl, lv_color_hex(arc_hex), 0);
    }

    int ceil_sec = (int)((rem_ms + 999) / 1000);
    if (ceil_sec < s_last_tick_sec && ceil_sec >= 1 && ceil_sec <= 3) {
        rockstars_audio_play(ceil_sec == 1 ? ROCK_SFX_TICK_URGENT : ROCK_SFX_TICK, 0);
    }
    s_last_tick_sec = ceil_sec;
}

static void play_back_cb(lv_event_t *e)
{
    (void)e;
    rockstars_audio_play(ROCK_SFX_TAP, 0);
    show_menu_screen();
}

static void load_question(void)
{
    const rock_level_t *lvl = &k_levels[s_selected_level];
    const question_t *q = &s_deck[s_q_index];

    s_answer_locked = false;
    s_q_start_us = esp_timer_get_time();
    s_last_tick_sec = 10;

    lv_arc_set_end_angle(s_timer_arc, 360);
    lv_obj_set_style_arc_color(s_timer_arc, lv_color_hex(0x00E5FF), LV_PART_INDICATOR);

    lv_label_set_text_fmt(s_play_hdr_lbl, "LVL %u  ·  Q %d / %d",
                          (unsigned)lvl->id, s_q_index + 1, s_deck_len);
    lv_label_set_text_fmt(s_play_q_lbl, "%u x %u = ?", (unsigned)q->a, (unsigned)q->b);
    lv_obj_set_style_border_color(s_play_q_card, lv_color_hex(0x38BDF8), 0);

    if (s_streak >= 3) {
        lv_label_set_text_fmt(s_play_fb_lbl, "%d IN A ROW! KEEP GOING!", s_streak);
        lv_obj_set_style_text_color(s_play_fb_lbl, lv_color_hex(0xF472B6), 0);
    } else {
        lv_label_set_text(s_play_fb_lbl, "TAP THE ANSWER!");
        lv_obj_set_style_text_color(s_play_fb_lbl, lv_color_hex(0x94A3B8), 0);
    }

    static const uint32_t pad_bg[4]  = { 0x1D4ED8, 0xBE185D, 0x6D28D9, 0x0F766E };
    static const uint32_t pad_bdr[4] = { 0x60A5FA, 0xF472B6, 0xC084FC, 0x2DD4BF };

    for (int i = 0; i < 4; i++) {
        lv_obj_set_style_bg_color(s_choice_btns[i], lv_color_hex(pad_bg[i]), 0);
        lv_obj_set_style_border_color(s_choice_btns[i], lv_color_hex(pad_bdr[i]), 0);
        lv_obj_set_style_opa(s_choice_btns[i], LV_OPA_COVER, 0);
        lv_label_set_text_fmt(s_choice_lbls[i], "%u", (unsigned)q->choices[i]);
    }
}

static void start_level(int level_idx)
{
    stop_game_timers();
    s_screen = SCREEN_PLAY;
    s_selected_level = level_idx;

    s_q_index = 0;
    s_score = 0;
    s_coins_earned = 0;
    s_correct_count = 0;
    s_streak = 0;
    s_best_round_streak = 0;
    s_total_correct_ms = 0;
    s_missed_count = 0;
    s_unlocked_level_num = 0;

    generate_deck_for_level(&k_levels[level_idx]);

    lv_obj_clean(s_root);

    /* Full 360-degree outer AMOLED 10-second countdown arc */
    s_timer_arc = lv_arc_create(s_root);
    lv_obj_set_size(s_timer_arc, 454, 454);
    lv_obj_center(s_timer_arc);
    lv_arc_set_rotation(s_timer_arc, 270);
    lv_arc_set_bg_angles(s_timer_arc, 0, 360);
    lv_arc_set_angles(s_timer_arc, 0, 360);
    lv_obj_remove_style(s_timer_arc, NULL, LV_PART_KNOB);
    lv_obj_set_flag(s_timer_arc, LV_OBJ_FLAG_CLICKABLE, false);
    lv_obj_set_style_arc_width(s_timer_arc, 12, LV_PART_MAIN);
    lv_obj_set_style_arc_color(s_timer_arc, lv_color_hex(0x161230), LV_PART_MAIN);
    lv_obj_set_style_arc_width(s_timer_arc, 12, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(s_timer_arc, lv_color_hex(0x00E5FF), LV_PART_INDICATOR);
    lv_obj_set_style_arc_rounded(s_timer_arc, true, LV_PART_INDICATOR);

    /* Top question counter & streak/time */
    s_play_hdr_lbl = lv_label_create(s_root);
    lv_obj_set_style_text_font(s_play_hdr_lbl, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(s_play_hdr_lbl, lv_color_hex(0xCBD5E1), 0);
    lv_obj_align(s_play_hdr_lbl, LV_ALIGN_TOP_MID, 0, 34);

    s_play_streak_lbl = lv_label_create(s_root);
    lv_obj_set_style_text_font(s_play_streak_lbl, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(s_play_streak_lbl, lv_color_hex(0x00E5FF), 0);
    lv_obj_align(s_play_streak_lbl, LV_ALIGN_TOP_MID, 0, 60);

    /* Center Question Display Card */
    s_play_q_card = make_box(s_root, 0x150E36, 24);
    lv_obj_set_size(s_play_q_card, 316, 86);
    lv_obj_align(s_play_q_card, LV_ALIGN_CENTER, 0, -90);
    lv_obj_set_style_border_width(s_play_q_card, 3, 0);
    lv_obj_set_style_border_color(s_play_q_card, lv_color_hex(0x38BDF8), 0);

    s_play_q_lbl = lv_label_create(s_play_q_card);
    lv_obj_set_style_text_font(s_play_q_lbl, &lv_font_montserrat_48, 0);
    lv_obj_set_style_text_color(s_play_q_lbl, lv_color_hex(0xFFFFFF), 0);
    lv_obj_center(s_play_q_lbl);

    /* Feedback / encouragement banner */
    s_play_fb_lbl = lv_label_create(s_root);
    lv_obj_set_style_text_font(s_play_fb_lbl, &lv_font_montserrat_16, 0);
    lv_obj_align(s_play_fb_lbl, LV_ALIGN_CENTER, 0, -26);

    /* 2x2 Big Multiple-Choice Pads tucked safely inside the circular bezel */
    static const int32_t ox[4] = { -80,  80, -80,  80 };
    static const int32_t oy[4] = {  30,  30, 108, 108 };

    for (int i = 0; i < 4; i++) {
        lv_obj_t *btn = lv_button_create(s_root);
        lv_obj_set_size(btn, 148, 66);
        lv_obj_align(btn, LV_ALIGN_CENTER, ox[i], oy[i]);
        lv_obj_set_style_radius(btn, 22, 0);
        lv_obj_set_style_border_width(btn, 3, 0);
        lv_obj_set_style_shadow_width(btn, 0, 0);
        lv_obj_add_event_cb(btn, handle_choice_tap, LV_EVENT_CLICKED, (void *)(intptr_t)i);

        lv_obj_t *lbl = lv_label_create(btn);
        lv_obj_set_style_text_font(lbl, &lv_font_montserrat_32, 0);
        lv_obj_set_style_text_color(lbl, lv_color_hex(0xFFFFFF), 0);
        lv_obj_center(lbl);

        s_choice_btns[i] = btn;
        s_choice_lbls[i] = lbl;
    }

    /* Compact Back-to-Levels button inside bottom curve */
    lv_obj_t *back_btn = lv_button_create(s_root);
    lv_obj_set_size(back_btn, 118, 34);
    lv_obj_align(back_btn, LV_ALIGN_BOTTOM_MID, 0, -32);
    lv_obj_set_style_radius(back_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(back_btn, lv_color_hex(0x1E1B4B), 0);
    lv_obj_set_style_border_width(back_btn, 1, 0);
    lv_obj_set_style_border_color(back_btn, lv_color_hex(0x475569), 0);
    lv_obj_set_style_shadow_width(back_btn, 0, 0);
    lv_obj_add_event_cb(back_btn, play_back_cb, LV_EVENT_CLICKED, NULL);

    lv_obj_t *bl = lv_label_create(back_btn);
    lv_label_set_text(bl, LV_SYMBOL_LEFT " LEVELS");
    lv_obj_set_style_text_font(bl, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(bl, lv_color_hex(0x94A3B8), 0);
    lv_obj_center(bl);

    /* Pre-allocated celebration spark dots */
    for (int i = 0; i < NUM_SPARKS; i++) {
        lv_obj_t *dot = make_box(s_root, 0xFFD43B, LV_RADIUS_CIRCLE);
        lv_obj_set_size(dot, 12, 12);
        lv_obj_set_flag(dot, LV_OBJ_FLAG_HIDDEN, true);
        s_sparks[i].dot = dot;
        s_sparks[i].life = 0;
    }

    add_home_pill(s_root);
    load_question();
    s_tick_timer = lv_timer_create(play_tick_cb, 33, NULL);
}

/* ==================== SCREEN 3: GIG RESULTS ==================== */
static void res_levels_cb(lv_event_t *e)
{
    (void)e;
    rockstars_audio_play(ROCK_SFX_TAP, 0);
    show_menu_screen();
}

static void res_primary_cb(lv_event_t *e)
{
    (void)e;
    rockstars_audio_play(ROCK_SFX_TAP, 0);
    int next_idx = s_selected_level + 1;
    if (next_idx < NUM_LEVELS && is_level_unlocked(next_idx) && s_correct_count * 100 >= s_deck_len * 70) {
        start_level(next_idx);
    } else {
        start_level(s_selected_level);
    }
}

static void show_results_screen(void)
{
    stop_game_timers();
    s_screen = SCREEN_RESULTS;

    int acc = (s_deck_len > 0) ? (s_correct_count * 100) / s_deck_len : 0;
    int stars = 0;
    if (acc >= 92) stars = 3;
    else if (acc >= 70) stars = 2;
    else if (acc >= 45) stars = 1;

    int total_coins = s_coins_earned + 15 + stars * 10;
    s_save.coins += (uint32_t)total_coins;
    if ((uint32_t)s_best_round_streak > s_save.best_streak) {
        s_save.best_streak = (uint32_t)s_best_round_streak;
    }
    if (stars > s_save.level_stars[s_selected_level]) {
        s_save.level_stars[s_selected_level] = (uint8_t)stars;
    }
    if (stars >= 2 && (s_selected_level + 1) == s_save.highest_unlocked && s_save.highest_unlocked < NUM_LEVELS) {
        s_save.highest_unlocked++;
        s_unlocked_level_num = s_save.highest_unlocked;
    }
    write_save_data();

    lv_obj_clean(s_root);

    /* Celebratory outer ring */
    lv_obj_t *ring = make_box(s_root, 0x000000, LV_RADIUS_CIRCLE);
    lv_obj_set_size(ring, AMOLED_H_RES - 10, AMOLED_V_RES - 10);
    lv_obj_center(ring);
    lv_obj_set_style_bg_opa(ring, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(ring, 5, 0);
    lv_obj_set_style_border_color(ring, lv_color_hex(stars >= 2 ? 0xFFD43B : 0x38BDF8), 0);

    const rock_level_t *lvl = &k_levels[s_selected_level];
    lv_obj_t *sub = lv_label_create(s_root);
    lv_label_set_text_fmt(sub, "LEVEL %u · %s", (unsigned)lvl->id, lvl->name);
    lv_obj_set_style_text_font(sub, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(sub, lv_color_hex(0x22D3EE), 0);
    lv_obj_align(sub, LV_ALIGN_TOP_MID, 0, 44);

    /* 3 Big Star Badges */
    for (int i = 0; i < 3; i++) {
        lv_obj_t *sb = create_star_badge(s_root, 50, &lv_font_montserrat_24);
        lv_obj_align(sb, LV_ALIGN_CENTER, (i - 1) * 66, -124);
        style_star_dot(sb, i < stars);
    }

    /* Headline */
    const char *headline = "KEEP PRACTICING!";
    if (stars == 3) headline = "ROCK LEGEND!";
    else if (stars == 2) headline = "AWESOME GIG!";
    else if (stars == 1) headline = "NICE JAM!";

    lv_obj_t *hl = lv_label_create(s_root);
    lv_label_set_text(hl, headline);
    lv_obj_set_style_text_font(hl, &lv_font_montserrat_32, 0);
    lv_obj_set_style_text_color(hl, lv_color_hex(0xFFFFFF), 0);
    lv_obj_align(hl, LV_ALIGN_CENTER, 0, -68);

    /* Stats Box */
    lv_obj_t *box = make_box(s_root, 0x160E38, 22);
    lv_obj_set_size(box, 326, 86);
    lv_obj_align(box, LV_ALIGN_CENTER, 0, -4);
    lv_obj_set_style_border_width(box, 2, 0);
    lv_obj_set_style_border_color(box, lv_color_hex(0x6D28D9), 0);

    lv_obj_t *st1 = lv_label_create(box);
    lv_label_set_text_fmt(st1, "%d / %d (%d%%)   ·   Streak %d",
                          s_correct_count, s_deck_len, acc, s_best_round_streak);
    lv_obj_set_style_text_font(st1, &lv_font_montserrat_20, 0);
    lv_obj_set_style_text_color(st1, lv_color_hex(0xFFFFFF), 0);
    lv_obj_align(st1, LV_ALIGN_CENTER, 0, -16);

    int avg_tenths = (s_correct_count > 0) ? (int)((s_total_correct_ms / s_correct_count) / 100) : 0;
    lv_obj_t *st2 = lv_label_create(box);
    lv_label_set_text_fmt(st2, "+%d Coins   ·   Avg %d.%ds",
                          total_coins, avg_tenths / 10, avg_tenths % 10);
    lv_obj_set_style_text_font(st2, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(st2, lv_color_hex(0xFFD43B), 0);
    lv_obj_align(st2, LV_ALIGN_CENTER, 0, 18);

    /* Unlock banner or tricky-fact reminder */
    lv_obj_t *tip = lv_label_create(s_root);
    lv_obj_set_style_text_font(tip, &lv_font_montserrat_16, 0);
    lv_obj_align(tip, LV_ALIGN_CENTER, 0, 62);

    if (s_unlocked_level_num > 0) {
        lv_label_set_text_fmt(tip, "UNLOCKED LVL %d: %s!",
                              s_unlocked_level_num, k_levels[s_unlocked_level_num - 1].name);
        lv_obj_set_style_text_color(tip, lv_color_hex(0x4ADE80), 0);
    } else if (s_missed_count > 0) {
        char buf[64];
        if (s_missed_count >= 2) {
            snprintf(buf, sizeof(buf), "Tip: %ux%u=%u  ·  %ux%u=%u",
                     (unsigned)s_missed[0].a, (unsigned)s_missed[0].b, (unsigned)s_missed[0].answer,
                     (unsigned)s_missed[1].a, (unsigned)s_missed[1].b, (unsigned)s_missed[1].answer);
        } else {
            snprintf(buf, sizeof(buf), "Remember: %u x %u = %u!",
                     (unsigned)s_missed[0].a, (unsigned)s_missed[0].b, (unsigned)s_missed[0].answer);
        }
        lv_label_set_text(tip, buf);
        lv_obj_set_style_text_color(tip, lv_color_hex(0xFFD43B), 0);
    } else {
        lv_label_set_text(tip, "100% FLAWLESS SHOW!");
        lv_obj_set_style_text_color(tip, lv_color_hex(0x4ADE80), 0);
    }

    /* Action Buttons */
    lv_obj_t *lvl_btn = lv_button_create(s_root);
    lv_obj_set_size(lvl_btn, 132, 54);
    lv_obj_align(lvl_btn, LV_ALIGN_CENTER, -74, 126);
    lv_obj_set_style_radius(lvl_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(lvl_btn, lv_color_hex(0x1E1B4B), 0);
    lv_obj_set_style_border_width(lvl_btn, 2, 0);
    lv_obj_set_style_border_color(lvl_btn, lv_color_hex(0x38BDF8), 0);
    lv_obj_set_style_shadow_width(lvl_btn, 0, 0);
    lv_obj_add_event_cb(lvl_btn, res_levels_cb, LV_EVENT_CLICKED, NULL);
    lv_obj_t *ll = lv_label_create(lvl_btn);
    lv_label_set_text(ll, "LEVELS");
    lv_obj_set_style_text_font(ll, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(ll, lv_color_hex(0xFFFFFF), 0);
    lv_obj_center(ll);

    bool show_next = (stars >= 2) && ((s_selected_level + 1) < NUM_LEVELS) && is_level_unlocked(s_selected_level + 1);
    lv_obj_t *pri_btn = lv_button_create(s_root);
    lv_obj_set_size(pri_btn, 146, 54);
    lv_obj_align(pri_btn, LV_ALIGN_CENTER, 76, 126);
    lv_obj_set_style_radius(pri_btn, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(pri_btn, lv_color_hex(0xF59E0B), 0);
    lv_obj_set_style_border_width(pri_btn, 3, 0);
    lv_obj_set_style_border_color(pri_btn, lv_color_hex(0xFEF08A), 0);
    lv_obj_set_style_shadow_width(pri_btn, 0, 0);
    lv_obj_add_event_cb(pri_btn, res_primary_cb, LV_EVENT_CLICKED, NULL);
    lv_obj_t *pl = lv_label_create(pri_btn);
    lv_label_set_text(pl, show_next ? "NEXT LVL" : "AGAIN!");
    lv_obj_set_style_text_font(pl, &lv_font_montserrat_20, 0);
    lv_obj_set_style_text_color(pl, lv_color_hex(0x160C2E), 0);
    lv_obj_center(pl);

    add_home_pill(s_root);
    rockstars_audio_play(ROCK_SFX_VICTORY, stars);
}

/* ==================== PUBLIC ENTRYPOINTS ==================== */
void rockstars_game_create(lv_obj_t *parent, void (*on_exit_cb)(void))
{
    rockstars_game_destroy();

    s_parent = parent;
    s_on_exit_cb = on_exit_cb;

    rockstars_audio_init();
    load_save_data();

    /* Default to highest unlocked level so kids jump straight into their progress */
    s_selected_level = (int)s_save.highest_unlocked - 1;
    if (s_selected_level < 0) s_selected_level = 0;
    if (s_selected_level >= NUM_LEVELS) s_selected_level = NUM_LEVELS - 1;

    s_root = make_box(parent, 0x070416, 0);
    lv_obj_set_size(s_root, AMOLED_H_RES, AMOLED_V_RES);
    lv_obj_set_flag(s_root, LV_OBJ_FLAG_CLICKABLE, true);
    lv_obj_add_event_cb(s_root, swipe_up_exit_cb, LV_EVENT_ALL, NULL);

    show_menu_screen();
    ESP_LOGI(TAG, "Times Table Rockstars ready (Lvl %d unlocked, %lu coins)",
             (int)s_save.highest_unlocked, (unsigned long)s_save.coins);
}

void rockstars_game_destroy(void)
{
    stop_game_timers();
    s_parent = NULL;
    s_root = NULL;
    s_on_exit_cb = NULL;
    s_timer_arc = NULL;
    s_play_hdr_lbl = NULL;
    s_play_streak_lbl = NULL;
    s_play_q_card = NULL;
    s_play_q_lbl = NULL;
    s_play_fb_lbl = NULL;
    for (int i = 0; i < 4; i++) {
        s_choice_btns[i] = NULL;
        s_choice_lbls[i] = NULL;
    }
    for (int i = 0; i < NUM_SPARKS; i++) {
        s_sparks[i].dot = NULL;
        s_sparks[i].life = 0;
    }
}
