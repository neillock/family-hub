#include "jukebox_app.h"

#include <ctype.h>
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "display_fast.h"
#include "esp_app_desc.h"
#include "esp_err.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lvgl.h"
#include "nvs_flash.h"
#include "ota_updater.h"

#if __has_include("wifi_secrets.h")
#include "wifi_secrets.h"
#endif

#if __has_include("device_secrets.h")
#include "device_secrets.h"
#endif

#ifndef WIFI_SSID
#define WIFI_SSID ""
#endif

#ifndef WIFI_PASS
#define WIFI_PASS ""
#endif

#ifndef HUB_BASE_URL
#define HUB_BASE_URL "http://familyhub.local:3456"
#endif

#ifndef HUB_DEVICE_TOKEN
#define HUB_DEVICE_TOKEN ""
#endif

static const char *TAG = "jukebox";

#define CD_ART_SIZE          256   /* 256x256 power-of-2 RGB565 source from Pi (131 KB) */
#define CD_ART_BYTES         (CD_ART_SIZE * CD_ART_SIZE * 2)
#define CD_OUT_SIZE          384   /* 1:1 pre-rotated bilinear CD canvas (295 KB x 3 triple-buffered in PSRAM) */
#define CD_OUT_BYTES         (CD_OUT_SIZE * CD_OUT_SIZE * 2)
#define CD_SCALE_PAUSED      180   /* ~270px disc when paused/idle */
#define CD_SCALE_PLAYING     256   /* Exact 1:1 (384px) zero-transform blit when playing! */
#define MAX_ROOMS            12
#define STATE_JSON_BUF_SIZE  4096
#define POLL_INTERVAL_MS     1800
#define UI_TICK_MS           16    /* 60 Hz UI tick */
#define CD_ROT_BUFFERS       3
#define CD_FRAME_PERIOD_US   33333LL /* Rock-steady 30.0 FPS lock-step pacing */
#define CD_SPIN_DEG_PER_SEC  60.0    /* Calm ambient 10.0 RPM (6.0 s/rev) */

typedef struct {
    char id[48];
    char name[48];
    bool playing;
} jukebox_room_t;

typedef struct {
    bool wifi_connected;
    bool hub_connected;
    bool playing;
    bool has_art;
    int room_index;
    int room_count;
    int position_sec;
    int duration_sec;
    int volume;
    int64_t synced_at_us;
    char room_id[48];
    char room_name[48];
    char title[104];
    char artist[104];
    char art_id[24];
    char status_msg[64];
    jukebox_room_t rooms[MAX_ROOMS];
    uint32_t state_epoch;
} jukebox_state_t;

typedef enum {
    CMD_REFRESH = 0,
    CMD_TOGGLE,
    CMD_NEXT,
    CMD_PREV,
    CMD_SWITCH_ROOM,
    CMD_CHECK_OTA,
} jukebox_cmd_type_t;

typedef struct {
    jukebox_cmd_type_t type;
    int delta;
} jukebox_cmd_t;

/* Persistent backend state (survives app switch so re-entering Jukebox is instant) */
static bool s_wifi_started = false;
static bool s_worker_started = false;
static volatile bool s_active = false;
static volatile bool s_wifi_up = false;
static volatile int64_t s_next_wifi_retry_us = 0;

static SemaphoreHandle_t s_state_mux = NULL;
static QueueHandle_t s_cmd_queue = NULL;
static TaskHandle_t s_worker_task = NULL;

static jukebox_state_t s_state;
static jukebox_device_ctrl_t s_dev_ctrl;
static int s_worker_seen_cmd_seq = -1;
static char s_fw_sha_short[16] = "";
static char s_selected_room_id[48] = "";
static char s_loaded_art_id[24] = "";

/* Double-buffered PSRAM circular CD source artwork (256x256 RGB565 little-endian) */
static uint8_t *s_art_buf[2] = {NULL, NULL};
static volatile int s_front_buf = 0;
static volatile bool s_has_valid_art = false;
static volatile uint32_t s_art_ready_epoch = 0;

/* Triple-buffered 1:1 bilinear pre-rotated CD display buffers (384x384 RGB565 in PSRAM)
 * Lock-free consumer pinning guarantees Core 0 NEVER overwrites a buffer Core 1/LVGL is flushing! */
static uint16_t *s_rot_buf[CD_ROT_BUFFERS] = {NULL, NULL, NULL};
static lv_image_dsc_t s_rot_dsc[CD_ROT_BUFFERS];
static volatile int s_rot_ready = -1;
static volatile int s_rot_displayed = -1;
static volatile bool s_rot_has_frame = false;
static volatile uint32_t s_rot_ready_epoch = 0;
static volatile float s_rot_buf_angle[CD_ROT_BUFFERS] = {0.0f, 0.0f, 0.0f};
static volatile bool s_rot_playing = false;
static TaskHandle_t s_rot_task = NULL;
static int16_t s_chord_x0[CD_OUT_SIZE];
static int16_t s_chord_x1[CD_OUT_SIZE];
static int16_t s_hub_x0[CD_OUT_SIZE];
static int16_t s_hub_x1[CD_OUT_SIZE];
static bool s_chord_init = false;

/* Active LVGL UI handles (only touched on LVGL thread) */
static lv_obj_t *s_root = NULL;
static lv_obj_t *s_progress_arc = NULL;
static lv_obj_t *s_cd_rim = NULL;
static lv_obj_t *s_cd_fallback = NULL;
static lv_obj_t *s_cd_img = NULL;
static lv_obj_t *s_poly_ring = NULL;
static lv_obj_t *s_clamp = NULL;
static lv_obj_t *s_clamp_pins[3] = {NULL, NULL, NULL};
static lv_obj_t *s_pause_badge = NULL;
static lv_obj_t *s_room_dot = NULL;
static lv_obj_t *s_room_lbl = NULL;
static lv_obj_t *s_room_count_lbl = NULL;
static lv_obj_t *s_title_bar = NULL;
static lv_obj_t *s_title_lbl = NULL;
static lv_obj_t *s_artist_lbl = NULL;
static lv_obj_t *s_toast_pill = NULL;
static lv_obj_t *s_toast_lbl = NULL;
static lv_timer_t *s_ui_timer = NULL;

static uint32_t s_ui_rendered_epoch = 0;
static uint32_t s_ui_rot_epoch = 0;
static bool s_ui_last_playing = false;
static bool s_ui_last_hub = false;
static double s_cd_angle_deg = 0.0;
static int32_t s_pin_last_x[3] = {999, 999, 999};
static int32_t s_pin_last_y[3] = {999, 999, 999};
static int32_t s_cd_scale = CD_SCALE_PAUSED;
static int32_t s_cd_oy = -6;
static int64_t s_toast_hide_us = 0;
static bool s_opt_playing_valid = false;
static bool s_opt_playing_val = false;
static int64_t s_opt_playing_until_us = 0;
static int64_t s_skip_hold_until_us = 0;

/* Touch gesture tracking */
static bool s_touch_down = false;
static bool s_swipe_fired = false;
static int32_t s_touch_start_x = 0;
static int32_t s_touch_start_y = 0;
static int32_t s_touch_last_x = 0;
static int32_t s_touch_last_y = 0;
static int32_t s_touch_max_move = 0;
static int64_t s_last_tap_us = 0;
static int32_t s_last_tap_x = 0;
static int32_t s_last_tap_y = 0;

/* ==================== HELPERS ==================== */
static void url_encode(const char *src, char *dst, size_t dst_len)
{
    static const char hex[] = "0123456789ABCDEF";
    size_t j = 0;
    for (size_t i = 0; src && src[i] && j + 1 < dst_len; i++) {
        unsigned char c = (unsigned char)src[i];
        if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') {
            dst[j++] = (char)c;
        } else if (j + 3 < dst_len) {
            dst[j++] = '%';
            dst[j++] = hex[(c >> 4) & 0x0F];
            dst[j++] = hex[c & 0x0F];
        } else {
            break;
        }
    }
    dst[j] = '\0';
}

static void set_status_locked(const char *msg, bool hub_ok)
{
    s_state.hub_connected = hub_ok;
    snprintf(s_state.status_msg, sizeof(s_state.status_msg), "%s", msg ? msg : "");
    s_state.state_epoch++;
}

static void show_toast(const char *msg, int duration_ms)
{
    if (!s_toast_pill || !s_toast_lbl) return;
    lv_label_set_text(s_toast_lbl, msg);
    lv_obj_set_flag(s_toast_pill, LV_OBJ_FLAG_HIDDEN, false);
    lv_obj_move_foreground(s_toast_pill);
    s_toast_hide_us = esp_timer_get_time() + (int64_t)duration_ms * 1000LL;
}

static void enqueue_cmd(jukebox_cmd_type_t type, int delta)
{
    if (!s_cmd_queue) return;
    jukebox_cmd_t cmd = {.type = type, .delta = delta};
    xQueueSend(s_cmd_queue, &cmd, 0);
    if (s_worker_task) {
        xTaskNotifyGive(s_worker_task);
    }
}

/* ==================== WI-FI STA MANAGER ==================== */
static void wifi_event_handler(void *arg, esp_event_base_t event_base,
                               int32_t event_id, void *event_data)
{
    (void)arg;
    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_DISCONNECTED) {
        s_wifi_up = false;
        s_next_wifi_retry_us = esp_timer_get_time() + 3000000LL;
        if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
            s_state.wifi_connected = false;
            set_status_locked("Reconnecting Wi-Fi...", false);
            xSemaphoreGive(s_state_mux);
        }
        ESP_LOGW(TAG, "Wi-Fi disconnected; will retry in 3s");
    } else if (event_base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *event = (ip_event_got_ip_t *)event_data;
        ESP_LOGI(TAG, "Wi-Fi connected! IP=" IPSTR, IP2STR(&event->ip_info.ip));
        s_wifi_up = true;
        if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
            s_state.wifi_connected = true;
            set_status_locked("Connecting to Hub...", false);
            xSemaphoreGive(s_state_mux);
        }
        if (s_worker_task) {
            xTaskNotifyGive(s_worker_task);
        }
    }
}

static void ensure_wifi_started(void)
{
    if (s_wifi_started) return;

    if (strlen(WIFI_SSID) == 0) {
        ESP_LOGW(TAG, "WIFI_SSID is empty — create main/wifi_secrets.h");
        if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
            set_status_locked("Set main/wifi_secrets.h", false);
            xSemaphoreGive(s_state_mux);
        }
        return;
    }

    ESP_LOGI(TAG, "Free internal DMA RAM before Wi-Fi: %u B (largest %u B)",
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA),
             (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA));

    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ret = nvs_flash_erase();
        if (ret == ESP_OK) ret = nvs_flash_init();
    }
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "nvs_flash_init failed: %s", esp_err_to_name(ret));
        if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
            set_status_locked("NVS init failed", false);
            xSemaphoreGive(s_state_mux);
        }
        return;
    }

    esp_err_t err = esp_netif_init();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        ESP_LOGE(TAG, "esp_netif_init failed: %s", esp_err_to_name(err));
        return;
    }

    err = esp_event_loop_create_default();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        ESP_LOGE(TAG, "esp_event_loop_create_default failed: %s", esp_err_to_name(err));
        return;
    }

    esp_netif_create_default_wifi_sta();

    /* Tune static Wi-Fi DMA buffers so display QSPI + Wi-Fi share internal DMA SRAM comfortably */
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    cfg.static_rx_buf_num = 6;
    cfg.dynamic_rx_buf_num = 16;
    cfg.static_tx_buf_num = 6;
    cfg.cache_tx_buf_num = 16;
    cfg.rx_ba_win = 6;
    cfg.rx_mgmt_buf_num = 4;
    cfg.mgmt_sbuf_num = 12;

    err = esp_wifi_init(&cfg);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_wifi_init failed: %s", esp_err_to_name(err));
        if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
            set_status_locked("Wi-Fi init failed", false);
            xSemaphoreGive(s_state_mux);
        }
        return;
    }

    err = esp_event_handler_instance_register(
        WIFI_EVENT, ESP_EVENT_ANY_ID, &wifi_event_handler, NULL, NULL);
    if (err == ESP_OK) {
        err = esp_event_handler_instance_register(
            IP_EVENT, IP_EVENT_STA_GOT_IP, &wifi_event_handler, NULL, NULL);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Wi-Fi event register failed: %s", esp_err_to_name(err));
        return;
    }

    wifi_config_t wifi_cfg = {0};
    snprintf((char *)wifi_cfg.sta.ssid, sizeof(wifi_cfg.sta.ssid), "%s", WIFI_SSID);
    snprintf((char *)wifi_cfg.sta.password, sizeof(wifi_cfg.sta.password), "%s", WIFI_PASS);
    wifi_cfg.sta.threshold.authmode =
        (strlen(WIFI_PASS) == 0) ? WIFI_AUTH_OPEN : WIFI_AUTH_WPA_PSK;
    wifi_cfg.sta.pmf_cfg.capable = true;
    wifi_cfg.sta.pmf_cfg.required = false;

    err = esp_wifi_set_mode(WIFI_MODE_STA);
    if (err == ESP_OK) err = esp_wifi_set_config(WIFI_IF_STA, &wifi_cfg);
    if (err == ESP_OK) err = esp_wifi_start();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_wifi_start failed: %s", esp_err_to_name(err));
        if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
            set_status_locked("Wi-Fi start failed", false);
            xSemaphoreGive(s_state_mux);
        }
        return;
    }
    /* Start in low-power modem sleep if Jukebox UI isn't active yet */
    esp_wifi_set_ps(s_active ? WIFI_PS_NONE : WIFI_PS_MIN_MODEM);

    s_wifi_started = true;
    ESP_LOGI(TAG, "Wi-Fi STA started for SSID '%s' (free internal DMA: %u B)",
             WIFI_SSID, (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA));
}

static void ensure_fw_sha_cached(void)
{
    if (s_fw_sha_short[0] != '\0') return;
    const esp_app_desc_t *desc = esp_app_get_description();
    if (!desc) return;
    static const char hex[] = "0123456789abcdef";
    for (int i = 0; i < 6; i++) {
        s_fw_sha_short[i * 2]     = hex[(desc->app_elf_sha256[i] >> 4) & 0x0F];
        s_fw_sha_short[i * 2 + 1] = hex[desc->app_elf_sha256[i] & 0x0F];
    }
    s_fw_sha_short[12] = '\0';
}

/* ==================== HTTP CLIENT HELPERS ==================== */
static bool http_fetch_state(bool lite)
{
    ensure_fw_sha_cached();
    const char *screen_str = display_fast_is_asleep()
                                 ? "asleep"
                                 : (s_active ? "jukebox" : "home");
    char url[300];
    char enc_room[128] = "";

    if (lite) {
        snprintf(url, sizeof(url), "%s/api/amoled/state?lite=1&screen=%s",
                 HUB_BASE_URL, screen_str);
    } else if (s_selected_room_id[0]) {
        url_encode(s_selected_room_id, enc_room, sizeof(enc_room));
        snprintf(url, sizeof(url), "%s/api/amoled/state?roomId=%s&artSize=%d&screen=%s",
                 HUB_BASE_URL, enc_room, CD_ART_SIZE, screen_str);
    } else {
        snprintf(url, sizeof(url), "%s/api/amoled/state?artSize=%d&screen=%s",
                 HUB_BASE_URL, CD_ART_SIZE, screen_str);
    }

    esp_http_client_config_t cfg = {
        .url = url,
        .method = HTTP_METHOD_GET,
        .timeout_ms = 3500,
        .buffer_size = 1024,
        .buffer_size_tx = 512,
    };

    esp_http_client_handle_t client = esp_http_client_init(&cfg);
    if (!client) return false;

    esp_http_client_set_header(client, "X-Device-Token", HUB_DEVICE_TOKEN);
    esp_http_client_set_header(client, "X-Device-Id", "amoled-175c");
    if (s_fw_sha_short[0]) {
        esp_http_client_set_header(client, "X-Firmware-Sha", s_fw_sha_short);
    }

    esp_err_t err = esp_http_client_open(client, 0);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "state open failed: %s", esp_err_to_name(err));
        esp_http_client_cleanup(client);
        return false;
    }

    esp_http_client_fetch_headers(client);
    int status = esp_http_client_get_status_code(client);

    char *buf = heap_caps_malloc(STATE_JSON_BUF_SIZE, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!buf) buf = malloc(STATE_JSON_BUF_SIZE);
    if (!buf) {
        esp_http_client_close(client);
        esp_http_client_cleanup(client);
        return false;
    }

    int total = 0;
    while (total < STATE_JSON_BUF_SIZE - 1) {
        int r = esp_http_client_read(client, buf + total, (STATE_JSON_BUF_SIZE - 1) - total);
        if (r <= 0) break;
        total += r;
    }
    buf[total] = '\0';

    esp_http_client_close(client);
    esp_http_client_cleanup(client);

    if (status == 403) {
        ESP_LOGW(TAG, "Device terminated by Hub admin (HTTP 403)");
        free(buf);
        if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
            s_dev_ctrl.valid = true;
            s_dev_ctrl.terminated = true;
            s_dev_ctrl.paused = true;
            snprintf(s_dev_ctrl.cmd, sizeof(s_dev_ctrl.cmd), "terminate");
            set_status_locked("Disconnected by Admin", false);
            xSemaphoreGive(s_state_mux);
        }
        return false;
    }

    if (status != 200 || total == 0) {
        ESP_LOGW(TAG, "state HTTP %d (%d bytes)", status, total);
        free(buf);
        if (status == 401 && s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
            set_status_locked("Auth token mismatch", false);
            xSemaphoreGive(s_state_mux);
        }
        return false;
    }

    cJSON *root = cJSON_Parse(buf);
    free(buf);
    if (!root) {
        ESP_LOGW(TAG, "state JSON parse error");
        return false;
    }

    /* Parse per-device Hub control block (pause, sleep schedule, remote commands) */
    bool trigger_remote_ota = false;
    const cJSON *j_dev = cJSON_GetObjectItemCaseSensitive(root, "device");
    if (cJSON_IsObject(j_dev)) {
        const cJSON *jd_paused   = cJSON_GetObjectItemCaseSensitive(j_dev, "paused");
        const cJSON *jd_term     = cJSON_GetObjectItemCaseSensitive(j_dev, "terminated");
        const cJSON *jd_sleep    = cJSON_GetObjectItemCaseSensitive(j_dev, "sleepNow");
        const cJSON *jd_idle     = cJSON_GetObjectItemCaseSensitive(j_dev, "idleSleepMin");
        const cJSON *jd_cmd_seq  = cJSON_GetObjectItemCaseSensitive(j_dev, "cmdSeq");
        const cJSON *jd_cmd      = cJSON_GetObjectItemCaseSensitive(j_dev, "cmd");

        int seq = cJSON_IsNumber(jd_cmd_seq) ? jd_cmd_seq->valueint : 0;
        const char *cmd_s = (cJSON_IsString(jd_cmd) && jd_cmd->valuestring) ? jd_cmd->valuestring : "";

        if (s_worker_seen_cmd_seq >= 0 && seq > s_worker_seen_cmd_seq && strcmp(cmd_s, "ota") == 0) {
            trigger_remote_ota = true;
        }
        if (seq >= 0) {
            s_worker_seen_cmd_seq = seq;
        }

        if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(80)) == pdTRUE) {
            s_dev_ctrl.valid = true;
            s_dev_ctrl.paused = cJSON_IsTrue(jd_paused);
            s_dev_ctrl.terminated = cJSON_IsTrue(jd_term);
            s_dev_ctrl.sleep_now = cJSON_IsTrue(jd_sleep);
            s_dev_ctrl.idle_sleep_min = cJSON_IsNumber(jd_idle) ? jd_idle->valueint : 0;
            s_dev_ctrl.cmd_seq = seq;
            snprintf(s_dev_ctrl.cmd, sizeof(s_dev_ctrl.cmd), "%s", cmd_s);
            xSemaphoreGive(s_state_mux);
        }
    }

    if (lite) {
        cJSON_Delete(root);
        if (trigger_remote_ota) {
            ota_updater_check_and_apply(true);
        }
        return true;
    }

    const cJSON *j_room_id   = cJSON_GetObjectItemCaseSensitive(root, "roomId");
    const cJSON *j_room_name = cJSON_GetObjectItemCaseSensitive(root, "roomName");
    const cJSON *j_room_idx  = cJSON_GetObjectItemCaseSensitive(root, "roomIndex");
    const cJSON *j_room_cnt  = cJSON_GetObjectItemCaseSensitive(root, "roomCount");
    const cJSON *j_playing   = cJSON_GetObjectItemCaseSensitive(root, "playing");
    const cJSON *j_any_play  = cJSON_GetObjectItemCaseSensitive(root, "anyPlaying");
    const cJSON *j_title     = cJSON_GetObjectItemCaseSensitive(root, "title");
    const cJSON *j_artist    = cJSON_GetObjectItemCaseSensitive(root, "artist");
    const cJSON *j_pos       = cJSON_GetObjectItemCaseSensitive(root, "positionSec");
    const cJSON *j_dur       = cJSON_GetObjectItemCaseSensitive(root, "durationSec");
    const cJSON *j_vol       = cJSON_GetObjectItemCaseSensitive(root, "volume");
    const cJSON *j_art_id    = cJSON_GetObjectItemCaseSensitive(root, "artId");
    const cJSON *j_has_art   = cJSON_GetObjectItemCaseSensitive(root, "hasArt");
    const cJSON *j_rooms     = cJSON_GetObjectItemCaseSensitive(root, "rooms");

    char next_art_id[24] = "";
    char next_room_id[48] = "";
    bool next_has_art = cJSON_IsTrue(j_has_art);

    if (cJSON_IsString(j_art_id) && j_art_id->valuestring) {
        snprintf(next_art_id, sizeof(next_art_id), "%s", j_art_id->valuestring);
    }
    if (cJSON_IsString(j_room_id) && j_room_id->valuestring) {
        snprintf(next_room_id, sizeof(next_room_id), "%s", j_room_id->valuestring);
    }

    if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(100)) == pdTRUE) {
        s_state.wifi_connected = true;
        s_state.hub_connected = true;
        s_state.status_msg[0] = '\0';
        s_state.playing = cJSON_IsTrue(j_playing);
        s_dev_ctrl.any_playing = j_any_play ? cJSON_IsTrue(j_any_play) : s_state.playing;
        s_state.has_art = next_has_art;
        s_state.room_index = cJSON_IsNumber(j_room_idx) ? j_room_idx->valueint : 0;
        s_state.room_count = cJSON_IsNumber(j_room_cnt) ? j_room_cnt->valueint : 0;
        s_state.position_sec = cJSON_IsNumber(j_pos) ? j_pos->valueint : 0;
        s_state.duration_sec = cJSON_IsNumber(j_dur) ? j_dur->valueint : 0;
        s_state.volume = cJSON_IsNumber(j_vol) ? j_vol->valueint : 0;
        s_state.synced_at_us = esp_timer_get_time();

        snprintf(s_state.room_id, sizeof(s_state.room_id), "%s", next_room_id);
        snprintf(s_state.room_name, sizeof(s_state.room_name), "%s",
                 (cJSON_IsString(j_room_name) && j_room_name->valuestring) ? j_room_name->valuestring : "Sonos");
        snprintf(s_state.title, sizeof(s_state.title), "%s",
                 (cJSON_IsString(j_title) && j_title->valuestring) ? j_title->valuestring : "Ready to play");
        snprintf(s_state.artist, sizeof(s_state.artist), "%s",
                 (cJSON_IsString(j_artist) && j_artist->valuestring) ? j_artist->valuestring : "");
        snprintf(s_state.art_id, sizeof(s_state.art_id), "%s", next_art_id);

        if (cJSON_IsArray(j_rooms)) {
            int n = 0;
            const cJSON *item = NULL;
            cJSON_ArrayForEach(item, j_rooms) {
                if (n >= MAX_ROOMS) break;
                const cJSON *rid = cJSON_GetObjectItemCaseSensitive(item, "id");
                const cJSON *rnm = cJSON_GetObjectItemCaseSensitive(item, "name");
                const cJSON *rpl = cJSON_GetObjectItemCaseSensitive(item, "playing");
                if (cJSON_IsString(rid) && rid->valuestring) {
                    snprintf(s_state.rooms[n].id, sizeof(s_state.rooms[n].id), "%s", rid->valuestring);
                    snprintf(s_state.rooms[n].name, sizeof(s_state.rooms[n].name), "%s",
                             (cJSON_IsString(rnm) && rnm->valuestring) ? rnm->valuestring : "Sonos");
                    s_state.rooms[n].playing = cJSON_IsTrue(rpl);
                    n++;
                }
            }
            s_state.room_count = n;
        }

        if (s_selected_room_id[0] == '\0' && next_room_id[0] != '\0') {
            snprintf(s_selected_room_id, sizeof(s_selected_room_id), "%s", next_room_id);
        }

        s_state.state_epoch++;
        xSemaphoreGive(s_state_mux);
    }

    cJSON_Delete(root);

    if (trigger_remote_ota) {
        ota_updater_check_and_apply(true);
    }

    /* Fetch circular RGB565 CD art whenever artId changes */
    if (!next_has_art || next_art_id[0] == '\0') {
        if (s_has_valid_art) {
            s_has_valid_art = false;
            s_loaded_art_id[0] = '\0';
            s_art_ready_epoch++;
        }
        return true;
    }

    if (strcmp(next_art_id, s_loaded_art_id) != 0 && s_art_buf[0] && s_art_buf[1]) {
        int back = 1 - s_front_buf;
        char art_url[280];
        char enc_id[128] = "";
        url_encode(next_room_id, enc_id, sizeof(enc_id));
        snprintf(art_url, sizeof(art_url), "%s/api/amoled/art?roomId=%s&size=%d",
                 HUB_BASE_URL, enc_id, CD_ART_SIZE);

        int64_t art_t0 = esp_timer_get_time();
        esp_http_client_config_t acfg = {
            .url = art_url,
            .method = HTTP_METHOD_GET,
            .timeout_ms = 5000,
            .buffer_size = 16384,
            .buffer_size_tx = 512,
        };
        esp_http_client_handle_t aclient = esp_http_client_init(&acfg);
        if (aclient) {
            esp_http_client_set_header(aclient, "X-Device-Token", HUB_DEVICE_TOKEN);
            if (esp_http_client_open(aclient, 0) == ESP_OK) {
                esp_http_client_fetch_headers(aclient);
                int astatus = esp_http_client_get_status_code(aclient);
                int got = 0;
                if (astatus == 200) {
                    while (got < CD_ART_BYTES) {
                        int r = esp_http_client_read(
                            aclient, (char *)s_art_buf[back] + got, CD_ART_BYTES - got);
                        if (r <= 0) break;
                        got += r;
                    }
                }
                esp_http_client_close(aclient);

                int elapsed_ms = (int)((esp_timer_get_time() - art_t0) / 1000LL);
                if (astatus == 200 && got == CD_ART_BYTES) {
                    s_front_buf = back;
                    s_has_valid_art = true;
                    snprintf(s_loaded_art_id, sizeof(s_loaded_art_id), "%s", next_art_id);
                    s_art_ready_epoch++;
                    ESP_LOGI(TAG, "Loaded circular CD art %s (%d B -> buf %d in %d ms)",
                             next_art_id, got, back, elapsed_ms);
                } else {
                    ESP_LOGW(TAG, "art fetch failed: HTTP %d, got %d/%d (%d ms)",
                             astatus, got, CD_ART_BYTES, elapsed_ms);
                }
            }
            esp_http_client_cleanup(aclient);
        }
    }

    return true;
}

static bool http_post_command(const char *room_id, const char *action)
{
    if (!room_id || !room_id[0] || !action || !action[0]) return false;

    char url[192];
    snprintf(url, sizeof(url), "%s/api/amoled/command", HUB_BASE_URL);

    char body[160];
    snprintf(body, sizeof(body), "{\"roomId\":\"%s\",\"action\":\"%s\"}", room_id, action);

    esp_http_client_config_t cfg = {
        .url = url,
        .method = HTTP_METHOD_POST,
        .timeout_ms = 3500,
        .buffer_size = 512,
        .buffer_size_tx = 512,
    };

    esp_http_client_handle_t client = esp_http_client_init(&cfg);
    if (!client) return false;

    esp_http_client_set_header(client, "Content-Type", "application/json");
    esp_http_client_set_header(client, "X-Device-Token", HUB_DEVICE_TOKEN);

    size_t body_len = strlen(body);
    esp_err_t err = esp_http_client_open(client, (int)body_len);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "cmd open failed: %s", esp_err_to_name(err));
        esp_http_client_cleanup(client);
        return false;
    }

    int written = esp_http_client_write(client, body, (int)body_len);
    esp_http_client_fetch_headers(client);
    int status = esp_http_client_get_status_code(client);
    char drain[128];
    while (esp_http_client_read(client, drain, sizeof(drain)) > 0) {
        /* drain response */
    }
    esp_http_client_close(client);
    esp_http_client_cleanup(client);

    ESP_LOGI(TAG, "POST command '%s' on %s -> HTTP %d (%d B)", action, room_id, status, written);
    return (status >= 200 && status < 300);
}

/* ==================== BACKGROUND WORKER TASK (CORE 0) ==================== */
#define BG_POLL_INTERVAL_MS    20000
#define SLEEP_POLL_INTERVAL_MS 15000
#define OTA_CHECK_INTERVAL_MS  30000

static void jukebox_worker_task(void *arg)
{
    (void)arg;
    int64_t last_poll_us = 0;
    int64_t last_ota_check_us = 0;
    bool last_ps_high_perf = false;

    while (true) {
        /* Start Wi-Fi automatically on boot (runs on Core 0, never blocks LVGL) */
        if (!s_wifi_started) {
            ensure_wifi_started();
            if (!s_wifi_started) {
                ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(3000));
                continue;
            }
            last_ps_high_perf = s_active;
        }

        /* Switch Wi-Fi power-save mode automatically:
         *  - Active Jukebox UI: WIFI_PS_NONE (instant swipes & fast art loads)
         *  - Background / Sleep: WIFI_PS_MIN_MODEM (stays connected, ~70% less radio power) */
        bool want_high_perf = s_active && !display_fast_is_asleep();
        if (want_high_perf != last_ps_high_perf) {
            esp_wifi_set_ps(want_high_perf ? WIFI_PS_NONE : WIFI_PS_MIN_MODEM);
            last_ps_high_perf = want_high_perf;
        }

        /* Keep Wi-Fi connected in the background if AP ever drops */
        if (!s_wifi_up) {
            int64_t now = esp_timer_get_time();
            if (s_next_wifi_retry_us > 0 && now >= s_next_wifi_retry_us) {
                s_next_wifi_retry_us = now + 5000000LL;
                esp_wifi_connect();
            }
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(500));
            continue;
        }

        /* Drain queued user commands immediately */
        bool need_immediate_poll = false;
        bool track_skip_pending = false;
        jukebox_cmd_t cmd;
        while (xQueueReceive(s_cmd_queue, &cmd, 0) == pdTRUE) {
            char cur_room[48] = "";
            if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
                snprintf(cur_room, sizeof(cur_room), "%s",
                         s_selected_room_id[0] ? s_selected_room_id : s_state.room_id);
                xSemaphoreGive(s_state_mux);
            }

            if (cmd.type == CMD_TOGGLE) {
                if (cur_room[0] == '\0') {
                    http_fetch_state(false);
                    if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
                        snprintf(cur_room, sizeof(cur_room), "%s",
                                 s_selected_room_id[0] ? s_selected_room_id : s_state.room_id);
                        xSemaphoreGive(s_state_mux);
                    }
                }
                const char *act = (cmd.delta > 0) ? "play" : (cmd.delta < 0 ? "pause" : "toggle");
                bool ok = http_post_command(cur_room, act);
                if (!ok) {
                    /* Retry once in case Wi-Fi was just waking from modem-sleep */
                    vTaskDelay(pdMS_TO_TICKS(280));
                    ok = http_post_command(cur_room, act);
                }
                if (!ok) {
                    s_opt_playing_valid = false;
                }
                vTaskDelay(pdMS_TO_TICKS(260));
                need_immediate_poll = true;
            } else if (cmd.type == CMD_NEXT) {
                if (!http_post_command(cur_room, "next")) {
                    vTaskDelay(pdMS_TO_TICKS(250));
                    http_post_command(cur_room, "next");
                }
                vTaskDelay(pdMS_TO_TICKS(320));
                need_immediate_poll = true;
                track_skip_pending = true;
            } else if (cmd.type == CMD_PREV) {
                if (!http_post_command(cur_room, "previous")) {
                    vTaskDelay(pdMS_TO_TICKS(250));
                    http_post_command(cur_room, "previous");
                }
                vTaskDelay(pdMS_TO_TICKS(320));
                need_immediate_poll = true;
                track_skip_pending = true;
            } else if (cmd.type == CMD_SWITCH_ROOM) {
                if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
                    if (s_state.room_count > 1) {
                        int idx = s_state.room_index;
                        idx = (idx + cmd.delta) % s_state.room_count;
                        if (idx < 0) idx += s_state.room_count;
                        snprintf(s_selected_room_id, sizeof(s_selected_room_id), "%s",
                                 s_state.rooms[idx].id);
                        s_state.room_index = idx;
                        snprintf(s_state.room_id, sizeof(s_state.room_id), "%s",
                                 s_state.rooms[idx].id);
                        snprintf(s_state.room_name, sizeof(s_state.room_name), "%s",
                                 s_state.rooms[idx].name);
                        s_state.state_epoch++;
                    }
                    xSemaphoreGive(s_state_mux);
                }
                need_immediate_poll = true;
            } else if (cmd.type == CMD_REFRESH) {
                need_immediate_poll = true;
            } else if (cmd.type == CMD_CHECK_OTA) {
                ota_updater_check_and_apply(true);
                last_ota_check_us = esp_timer_get_time();
            }
        }

        /* Lightweight heartbeat while OLED is asleep so Hub sees device online
         * and can wake/resume/OTA it remotely or wake it on morning schedule */
        if (display_fast_is_asleep()) {
            int64_t now_slp = esp_timer_get_time();
            if (last_poll_us == 0 || (now_slp - last_poll_us) >= (int64_t)SLEEP_POLL_INTERVAL_MS * 1000LL) {
                http_fetch_state(true);
                last_poll_us = esp_timer_get_time();
            }
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000));
            continue;
        }

        /* Periodically check Pi Hub for wireless OTA firmware updates */
        int64_t now_ota = esp_timer_get_time();
        if (last_ota_check_us == 0) {
            /* First auto-check ~10s after Wi-Fi comes up */
            last_ota_check_us = now_ota - (int64_t)(OTA_CHECK_INTERVAL_MS - 10000) * 1000LL;
        } else if ((now_ota - last_ota_check_us) >= (int64_t)OTA_CHECK_INTERVAL_MS * 1000LL) {
            ota_updater_check_and_apply(false);
            last_ota_check_us = esp_timer_get_time();
        }

        /* Poll fast (2.5s) while Jukebox is open, or gently (20s) in background to keep art warm */
        int64_t interval_us = (int64_t)(s_active ? POLL_INTERVAL_MS : BG_POLL_INTERVAL_MS) * 1000LL;
        int64_t now = esp_timer_get_time();
        if (need_immediate_poll || last_poll_us == 0 || (now - last_poll_us) >= interval_us) {
            char prev_art[24];
            snprintf(prev_art, sizeof(prev_art), "%s", s_loaded_art_id);

            bool ok = http_fetch_state(false);
            if (!ok && s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
                if (s_state.status_msg[0] == '\0') {
                    set_status_locked("Hub unreachable", false);
                }
                xSemaphoreGive(s_state_mux);
            }
            /* If we just skipped tracks and Sonos hasn't updated artwork yet, re-poll quickly */
            if (track_skip_pending && strcmp(prev_art, s_loaded_art_id) == 0) {
                vTaskDelay(pdMS_TO_TICKS(300));
                http_fetch_state(false);
            }
            last_poll_us = esp_timer_get_time();
        }

        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(s_active ? 250 : 1000));
    }
}

/* ==================== CORE-0 PARALLEL BILINEAR CD ROTATOR ==================== */
static void init_cd_chord_tables(void)
{
    if (s_chord_init) return;
    const float c = ((float)CD_OUT_SIZE - 1.0f) * 0.5f;
    const float r_out = ((float)CD_OUT_SIZE * 0.5f) - 1.0f;
    const float r_out2 = r_out * r_out;
    const float r_hub = 23.0f; /* Safely inside 52px metallic s_clamp */
    const float r_hub2 = r_hub * r_hub;

    for (int y = 0; y < CD_OUT_SIZE; y++) {
        float dy = (float)y - c;
        float dy2 = dy * dy;
        if (dy2 >= r_out2) {
            s_chord_x0[y] = 1;
            s_chord_x1[y] = 0;
        } else {
            float dx = sqrtf(r_out2 - dy2);
            int x0 = (int)ceilf(c - dx);
            int x1 = (int)floorf(c + dx);
            if (x0 < 0) x0 = 0;
            if (x1 >= CD_OUT_SIZE) x1 = CD_OUT_SIZE - 1;
            s_chord_x0[y] = (int16_t)x0;
            s_chord_x1[y] = (int16_t)x1;
        }

        if (dy2 >= r_hub2) {
            s_hub_x0[y] = 1;
            s_hub_x1[y] = 0;
        } else {
            float dx = sqrtf(r_hub2 - dy2);
            int hx0 = (int)ceilf(c - dx);
            int hx1 = (int)floorf(c + dx);
            s_hub_x0[y] = (int16_t)hx0;
            s_hub_x1[y] = (int16_t)hx1;
        }
    }
    s_chord_init = true;
}

static inline uint16_t IRAM_ATTR sample_rgb565_bilinear_256(
    const uint16_t *src, int32_t u, int32_t v)
{
    if ((uint32_t)u >= (255U << 16) || (uint32_t)v >= (255U << 16)) {
        return 0;
    }
    uint32_t sx = (uint32_t)u >> 16;
    uint32_t sy = (uint32_t)v >> 16;
    uint32_t fx = ((uint32_t)u >> 12) & 15U;
    uint32_t fy = ((uint32_t)v >> 12) & 15U;
    uint32_t ifx = 16U - fx;
    uint32_t ify = 16U - fy;

    const uint16_t *r0 = src + (sy << 8) + sx;
    const uint16_t *r1 = r0 + 256;

    uint32_t p00 = r0[0];
    uint32_t p10 = r0[1];
    uint32_t p01 = r1[0];
    uint32_t p11 = r1[1];

    uint32_t c00 = (p00 | (p00 << 16)) & 0x07E0F81FU;
    uint32_t c10 = (p10 | (p10 << 16)) & 0x07E0F81FU;
    uint32_t c01 = (p01 | (p01 << 16)) & 0x07E0F81FU;
    uint32_t c11 = (p11 | (p11 << 16)) & 0x07E0F81FU;

    uint32_t top = ((c00 * ifx + c10 * fx) >> 4) & 0x07E0F81FU;
    uint32_t bot = ((c01 * ifx + c11 * fx) >> 4) & 0x07E0F81FU;
    uint32_t res = ((top * ify + bot * fy) >> 4) & 0x07E0F81FU;

    return (uint16_t)(res | (res >> 16));
}

static void IRAM_ATTR render_rotated_cd_bilinear(
    const uint16_t *src, uint16_t *dst, float angle_deg)
{
    /* Clockwise disc rotation -> inverse-map destination (x,y) by -angle */
    const float rad = -(angle_deg * 3.14159265f) / 180.0f;
    const float scale = 252.0f / (float)CD_OUT_SIZE;
    const float c = cosf(rad) * scale;
    const float s = sinf(rad) * scale;

    const int32_t du = (int32_t)lroundf(c * 65536.0f);
    const int32_t dv = (int32_t)lroundf(s * 65536.0f);
    const int32_t u_step_y = (int32_t)lroundf(-s * 65536.0f);
    const int32_t v_step_y = (int32_t)lroundf(c * 65536.0f);

    const float half_out = ((float)CD_OUT_SIZE - 1.0f) * 0.5f;
    const int32_t center_src = (int32_t)(127.5f * 65536.0f);

    for (int y = 0; y < CD_OUT_SIZE; y++) {
        int x0 = s_chord_x0[y];
        int x1 = s_chord_x1[y];
        if (x0 > x1) continue;

        int32_t dy = (int32_t)lroundf((float)y - half_out);
        int32_t dx0 = (int32_t)lroundf((float)x0 - half_out);
        int32_t u = center_src + dx0 * du + dy * u_step_y;
        int32_t v = center_src + dx0 * dv + dy * v_step_y;

        uint16_t *row = dst + y * CD_OUT_SIZE;
        int hx0 = s_hub_x0[y];
        int hx1 = s_hub_x1[y];

        if (hx0 <= hx1 && hx0 > x0 && hx1 < x1) {
            for (int x = x0; x < hx0; x++) {
                row[x] = sample_rgb565_bilinear_256(src, u, v);
                u += du;
                v += dv;
            }
            int skip = (hx1 - hx0) + 1;
            u += du * skip;
            v += dv * skip;
            for (int x = hx1 + 1; x <= x1; x++) {
                row[x] = sample_rgb565_bilinear_256(src, u, v);
                u += du;
                v += dv;
            }
        } else {
            for (int x = x0; x <= x1; x++) {
                row[x] = sample_rgb565_bilinear_256(src, u, v);
                u += du;
                v += dv;
            }
        }
    }
}

static void cd_rotator_task(void *arg)
{
    (void)arg;
    uint32_t last_src_epoch = 0;
    int64_t last_wall_us = 0;
    int64_t next_deadline_us = 0;

    while (true) {
        if ((!s_active && s_rot_has_frame) || display_fast_is_asleep() || !s_has_valid_art ||
            !s_rot_buf[0] || !s_rot_buf[1] || !s_rot_buf[2] || !s_art_buf[0] || !s_art_buf[1]) {
            last_wall_us = 0;
            next_deadline_us = 0;
            vTaskDelay(pdMS_TO_TICKS(40));
            continue;
        }

        uint32_t src_ep = s_art_ready_epoch;
        bool need_render = (src_ep != last_src_epoch) || !s_rot_has_frame || s_rot_playing;
        if (!need_render) {
            last_wall_us = 0;
            next_deadline_us = 0;
            vTaskDelay(pdMS_TO_TICKS(25));
            continue;
        }

        int64_t now_us = esp_timer_get_time();
        if (s_rot_playing) {
            if (last_wall_us > 0 && now_us > last_wall_us) {
                int64_t dt_us = now_us - last_wall_us;
                if (dt_us > 250000LL) dt_us = CD_FRAME_PERIOD_US;
                s_cd_angle_deg += ((double)dt_us * CD_SPIN_DEG_PER_SEC) / 1000000.0;
                if (s_cd_angle_deg >= 360.0) s_cd_angle_deg -= 360.0 * (int)(s_cd_angle_deg / 360.0);
            }
            last_wall_us = now_us;
        } else {
            last_wall_us = 0;
        }

        /* Lock-free triple-buffer slot selection: never touch displayed or latest ready slot */
        int disp = s_rot_displayed;
        int ready = s_rot_ready;
        int back = 0;
        for (int i = 0; i < CD_ROT_BUFFERS; i++) {
            if (i != disp && i != ready) {
                back = i;
                break;
            }
        }

        float frame_angle = (float)s_cd_angle_deg;
        int src_idx = s_front_buf;
        render_rotated_cd_bilinear(
            (const uint16_t *)s_art_buf[src_idx], s_rot_buf[back], frame_angle);

        s_rot_buf_angle[back] = frame_angle;
        __sync_synchronize();
        s_rot_ready = back;
        s_rot_has_frame = true;
        last_src_epoch = src_ep;
        s_rot_ready_epoch++;

        /* Exact 30.0 FPS wall-clock deadline pacing (leaves ~19 ms/frame for Wi-Fi on Core 0) */
        if (next_deadline_us == 0) {
            next_deadline_us = now_us + CD_FRAME_PERIOD_US;
        } else {
            next_deadline_us += CD_FRAME_PERIOD_US;
            int64_t after_us = esp_timer_get_time();
            if (next_deadline_us < after_us) {
                next_deadline_us = after_us + 2000LL;
            }
        }
        int64_t rem_us = next_deadline_us - esp_timer_get_time();
        int wait_ms = (rem_us > 1000LL) ? (int)(rem_us / 1000LL) : 1;
        vTaskDelay(pdMS_TO_TICKS(wait_ms));
    }
}

static void ensure_backend_initialized(void)
{
    init_cd_chord_tables();

    if (!s_state_mux) {
        s_state_mux = xSemaphoreCreateMutex();
        memset(&s_state, 0, sizeof(s_state));
        snprintf(s_state.room_name, sizeof(s_state.room_name), "JUKEBOX");
        snprintf(s_state.title, sizeof(s_state.title), "Connecting Wi-Fi...");
        snprintf(s_state.status_msg, sizeof(s_state.status_msg), "Connecting Wi-Fi...");
        s_state.state_epoch = 1;
    }

    if (!s_cmd_queue) {
        s_cmd_queue = xQueueCreate(8, sizeof(jukebox_cmd_t));
    }

    for (int i = 0; i < 2; i++) {
        if (!s_art_buf[i]) {
            s_art_buf[i] = heap_caps_malloc(CD_ART_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
            if (!s_art_buf[i]) {
                ESP_LOGE(TAG, "Failed to allocate PSRAM CD source buffer %d (%d bytes)", i, CD_ART_BYTES);
            } else {
                memset(s_art_buf[i], 0, CD_ART_BYTES);
            }
        }
    }

    for (int i = 0; i < CD_ROT_BUFFERS; i++) {
        if (!s_rot_buf[i]) {
            s_rot_buf[i] = heap_caps_malloc(CD_OUT_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
            if (!s_rot_buf[i]) {
                ESP_LOGE(TAG, "Failed to allocate PSRAM CD rotated buffer %d (%d bytes)", i, CD_OUT_BYTES);
            } else {
                memset(s_rot_buf[i], 0, CD_OUT_BYTES);
                s_rot_dsc[i].header.magic = LV_IMAGE_HEADER_MAGIC;
                s_rot_dsc[i].header.cf = LV_COLOR_FORMAT_RGB565;
                s_rot_dsc[i].header.flags = 0;
                s_rot_dsc[i].header.w = CD_OUT_SIZE;
                s_rot_dsc[i].header.h = CD_OUT_SIZE;
                s_rot_dsc[i].header.stride = CD_OUT_SIZE * 2;
                s_rot_dsc[i].data_size = CD_OUT_BYTES;
                s_rot_dsc[i].data = (const uint8_t *)s_rot_buf[i];
            }
        }
    }

    if (!s_worker_started) {
        xTaskCreatePinnedToCore(jukebox_worker_task, "jukebox_http", 8192, NULL, 3, &s_worker_task, 0);
        xTaskCreatePinnedToCore(cd_rotator_task, "cd_rotator", 4096, NULL, 5, &s_rot_task, 0);
        s_worker_started = true;
    }
}

void jukebox_background_start(void)
{
    ensure_backend_initialized();
    if (s_worker_task) {
        xTaskNotifyGive(s_worker_task);
    }
}

bool jukebox_is_wifi_connected(void)
{
    return s_wifi_up;
}

void jukebox_trigger_ota_check(void)
{
    enqueue_cmd(CMD_CHECK_OTA, 0);
}

void jukebox_get_device_ctrl(jukebox_device_ctrl_t *out)
{
    if (!out) return;
    memset(out, 0, sizeof(*out));
    if (s_state_mux && xSemaphoreTake(s_state_mux, pdMS_TO_TICKS(20)) == pdTRUE) {
        *out = s_dev_ctrl;
        out->playing = s_state.playing;
        xSemaphoreGive(s_state_mux);
    }
}

static void fire_jukebox_swipe(int32_t dx, int32_t dy)
{
    int32_t adx = (dx >= 0) ? dx : -dx;
    int32_t ady = (dy >= 0) ? dy : -dy;
    s_swipe_fired = true;
    s_last_tap_us = 0;

    if (adx > ady) {
        /* Keep CD full-size and spinning smoothly across track transitions */
        if (s_ui_last_playing) {
            s_skip_hold_until_us = esp_timer_get_time() + 4500000LL;
        }
        if (dx < 0) {
            show_toast("Next  " LV_SYMBOL_NEXT, 900);
            enqueue_cmd(CMD_NEXT, 0);
        } else {
            show_toast(LV_SYMBOL_PREV "  Previous", 900);
            enqueue_cmd(CMD_PREV, 0);
        }
    } else {
        s_skip_hold_until_us = 0;
        int delta = (dy < 0) ? +1 : -1;
        char preview_name[64] = "";
        if (s_state_mux && xSemaphoreTake(s_state_mux, 0) == pdTRUE) {
            if (s_state.room_count > 1) {
                int next_idx = (s_state.room_index + delta) % s_state.room_count;
                if (next_idx < 0) next_idx += s_state.room_count;
                snprintf(preview_name, sizeof(preview_name), "%s  %s",
                         (delta > 0) ? LV_SYMBOL_UP : LV_SYMBOL_DOWN,
                         s_state.rooms[next_idx].name);
            } else {
                snprintf(preview_name, sizeof(preview_name), "Only 1 speaker");
            }
            xSemaphoreGive(s_state_mux);
        }
        if (preview_name[0]) {
            show_toast(preview_name, 1100);
        }
        enqueue_cmd(CMD_SWITCH_ROOM, delta);
    }
}

/* ==================== LVGL UI TICK & GESTURES (CORE 1) ==================== */
static void jukebox_touch_cb(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    lv_indev_t *indev = lv_indev_active();
    if (!indev) return;

    lv_point_t pt;
    lv_indev_get_point(indev, &pt);

    if (code == LV_EVENT_PRESSED) {
        s_touch_down = true;
        s_swipe_fired = false;
        s_touch_start_x = pt.x;
        s_touch_start_y = pt.y;
        s_touch_last_x = pt.x;
        s_touch_last_y = pt.y;
        s_touch_max_move = 0;
    } else if (code == LV_EVENT_PRESSING && s_touch_down) {
        s_touch_last_x = pt.x;
        s_touch_last_y = pt.y;
        int32_t mdx = pt.x - s_touch_start_x;
        int32_t mdy = pt.y - s_touch_start_y;
        int32_t amdx = (mdx >= 0) ? mdx : -mdx;
        int32_t amdy = (mdy >= 0) ? mdy : -mdy;
        int32_t m = amdx + amdy;
        if (m > s_touch_max_move) s_touch_max_move = m;

        /* Trigger swipe immediately mid-drag for snappy, unmistakable track/room switching */
        if (!s_swipe_fired && (amdx >= 34 || amdy >= 34)) {
            fire_jukebox_swipe(mdx, mdy);
        }
    } else if (code == LV_EVENT_RELEASED && s_touch_down) {
        s_touch_down = false;
        if (s_swipe_fired) {
            s_swipe_fired = false;
            return;
        }
        s_touch_last_x = pt.x;
        s_touch_last_y = pt.y;
        int32_t dx = s_touch_last_x - s_touch_start_x;
        int32_t dy = s_touch_last_y - s_touch_start_y;
        int32_t adx = (dx >= 0) ? dx : -dx;
        int32_t ady = (dy >= 0) ? dy : -dy;
        int32_t total_move = adx + ady;
        if (total_move > s_touch_max_move) s_touch_max_move = total_move;

        /* Catch fast short flicks (>= 22px) as swipes rather than taps */
        if (adx >= 22 || ady >= 22) {
            fire_jukebox_swipe(dx, dy);
        } else if (s_touch_max_move < 14 && adx < 14 && ady < 14) {
            int64_t now_us = esp_timer_get_time();
            int32_t tap_dx = pt.x - s_last_tap_x;
            int32_t tap_dy = pt.y - s_last_tap_y;
            if (tap_dx < 0) tap_dx = -tap_dx;
            if (tap_dy < 0) tap_dy = -tap_dy;

            bool cur_play = false;
            if (s_state_mux && xSemaphoreTake(s_state_mux, 0) == pdTRUE) {
                cur_play = s_state.playing;
                xSemaphoreGive(s_state_mux);
            }
            if (s_opt_playing_valid && now_us < s_opt_playing_until_us) {
                cur_play = s_opt_playing_val;
            }

            if (s_last_tap_us > 0 && (now_us - s_last_tap_us) <= 450000LL &&
                tap_dx < 55 && tap_dy < 55) {
                s_last_tap_us = 0;
                s_skip_hold_until_us = 0;
                s_opt_playing_val = !cur_play;
                s_opt_playing_valid = true;
                s_opt_playing_until_us = now_us + 1800000LL;

                show_toast(s_opt_playing_val ? (LV_SYMBOL_PLAY "  Playing")
                                             : (LV_SYMBOL_PAUSE "  Paused"),
                           800);
                enqueue_cmd(CMD_TOGGLE, s_opt_playing_val ? +1 : -1);
            } else {
                s_last_tap_us = now_us;
                s_last_tap_x = pt.x;
                s_last_tap_y = pt.y;
                show_toast(cur_play ? "Double-tap to pause" : "Double-tap to play", 650);
            }
        } else {
            s_last_tap_us = 0;
        }
    } else if (code == LV_EVENT_PRESS_LOST) {
        s_touch_down = false;
        s_swipe_fired = false;
        s_touch_max_move = 0;
        s_last_tap_us = 0;
    }
}

static void jukebox_ui_tick_cb(lv_timer_t *t)
{
    (void)t;
    if (!s_root || display_fast_is_asleep()) return;

    int64_t now = esp_timer_get_time();

    /* Hide toast once expired */
    if (s_toast_pill && s_toast_hide_us > 0 && now >= s_toast_hide_us) {
        lv_obj_set_flag(s_toast_pill, LV_OBJ_FLAG_HIDDEN, true);
        s_toast_hide_us = 0;
    }

    jukebox_state_t snap;
    bool got_snap = false;
    if (s_state_mux && xSemaphoreTake(s_state_mux, 0) == pdTRUE) {
        snap = s_state;
        got_snap = true;
        xSemaphoreGive(s_state_mux);
    }
    if (!got_snap) return;

    bool effective_playing = snap.playing;
    if (s_opt_playing_valid) {
        if (now < s_opt_playing_until_us) {
            effective_playing = s_opt_playing_val;
        } else {
            s_opt_playing_valid = false;
        }
    } else if (s_skip_hold_until_us > 0) {
        if (now < s_skip_hold_until_us) {
            effective_playing = true;
        } else {
            s_skip_hold_until_us = 0;
        }
    }

    /* Drive Core-0 parallel bilinear CD rotator */
    s_rot_playing = effective_playing && s_has_valid_art;

    /* Swap 1:1 pre-rotated bilinear frame from Core 0 (ZERO LVGL rotation cost!) */
    uint32_t rot_ep = s_rot_ready_epoch;
    if (!s_has_valid_art) {
        if (s_cd_img && !lv_obj_has_flag(s_cd_img, LV_OBJ_FLAG_HIDDEN)) {
            lv_obj_set_flag(s_cd_img, LV_OBJ_FLAG_HIDDEN, true);
            if (s_cd_fallback) lv_obj_set_flag(s_cd_fallback, LV_OBJ_FLAG_HIDDEN, false);
        }
    } else if (s_rot_has_frame && rot_ep != s_ui_rot_epoch) {
        int ready = s_rot_ready;
        if (ready >= 0 && ready < CD_ROT_BUFFERS) {
            s_ui_rot_epoch = rot_ep;
            s_rot_displayed = ready;
            __sync_synchronize();
            if (s_cd_img) {
                lv_image_set_src(s_cd_img, &s_rot_dsc[ready]);
                lv_obj_set_flag(s_cd_img, LV_OBJ_FLAG_HIDDEN, false);
                lv_obj_invalidate(s_cd_img);
                if (s_cd_fallback) lv_obj_set_flag(s_cd_fallback, LV_OBJ_FLAG_HIDDEN, true);
            }
            /* Keep the 3 locking ball-bearings on the centre spindle locked to the exact frame angle */
            float base_rad = (s_rot_buf_angle[ready] * 3.14159265f) / 180.0f;
            for (int i = 0; i < 3; i++) {
                if (s_clamp_pins[i]) {
                    float a = base_rad + (float)i * 2.09439510f;
                    int32_t px = (int32_t)lroundf(sinf(a) * 16.0f);
                    int32_t py = (int32_t)lroundf(-cosf(a) * 16.0f);
                    if (px != s_pin_last_x[i] || py != s_pin_last_y[i]) {
                        s_pin_last_x[i] = px;
                        s_pin_last_y[i] = py;
                        lv_obj_align(s_clamp_pins[i], LV_ALIGN_CENTER, px, py);
                    }
                }
            }
        }
    }

    /* Update labels only when state actually changes (preserves smooth marquee scrolling) */
    if (snap.state_epoch != s_ui_rendered_epoch) {
        s_ui_rendered_epoch = snap.state_epoch;

        if (s_room_lbl) {
            lv_label_set_text(s_room_lbl, snap.room_name[0] ? snap.room_name : "JUKEBOX");
        }
        if (s_room_count_lbl) {
            if (snap.room_count > 1) {
                lv_label_set_text_fmt(s_room_count_lbl, "%d / %d", snap.room_index + 1, snap.room_count);
            } else if (!snap.hub_connected) {
                lv_label_set_text(s_room_count_lbl, "OFFLINE");
            } else {
                lv_label_set_text(s_room_count_lbl, "SONOS");
            }
            lv_obj_set_flag(s_room_count_lbl, LV_OBJ_FLAG_HIDDEN, effective_playing);
        }
        if (s_title_lbl) {
            if (!snap.hub_connected && snap.status_msg[0]) {
                lv_label_set_text(s_title_lbl, snap.status_msg);
            } else {
                lv_label_set_text(s_title_lbl, snap.title[0] ? snap.title : "Ready to play");
            }
        }
        if (s_artist_lbl) {
            if (!snap.hub_connected) {
                lv_label_set_text(s_artist_lbl, WIFI_SSID[0] ? WIFI_SSID : "No Wi-Fi configured");
            } else {
                lv_label_set_text(s_artist_lbl, snap.artist[0] ? snap.artist : "2x tap play · Swipe track/room");
            }
        }
    }

    /* Update playing/paused visual indicators whenever state or optimistic play toggles */
    if (effective_playing != s_ui_last_playing || snap.hub_connected != s_ui_last_hub) {
        s_ui_last_playing = effective_playing;
        s_ui_last_hub = snap.hub_connected;

        if (s_room_dot) {
            uint32_t dot_hex = effective_playing ? 0x22C55E : (snap.hub_connected ? 0xF59E0B : 0x64748B);
            lv_obj_set_style_bg_color(s_room_dot, lv_color_hex(dot_hex), 0);
        }
        if (s_room_count_lbl) {
            lv_obj_set_flag(s_room_count_lbl, LV_OBJ_FLAG_HIDDEN, effective_playing);
        }
        if (s_cd_rim) {
            lv_obj_set_flag(s_cd_rim, LV_OBJ_FLAG_HIDDEN, effective_playing);
        }
        if (s_pause_badge) {
            bool show_play_icon = snap.hub_connected && !effective_playing;
            lv_obj_set_flag(s_pause_badge, LV_OBJ_FLAG_HIDDEN, !show_play_icon);
        }
        if (s_progress_arc) {
            uint32_t arc_hex = effective_playing ? 0x22C55E : 0xF59E0B;
            lv_obj_set_style_arc_color(s_progress_arc, lv_color_hex(arc_hex), LV_PART_INDICATOR);
        }
    }

    /* Smoothly expand CD to almost full-screen when playing, shrink back when paused */
    int32_t target_scale = (effective_playing && s_has_valid_art) ? CD_SCALE_PLAYING : CD_SCALE_PAUSED;
    int32_t target_oy = (effective_playing && s_has_valid_art) ? 0 : -6;
    if (s_cd_scale != target_scale) {
        int32_t diff = target_scale - s_cd_scale;
        if (diff > -3 && diff < 3) {
            s_cd_scale = target_scale;
        } else {
            s_cd_scale += (diff * 3) / 10;
            if (s_cd_scale == target_scale - diff) {
                s_cd_scale += (diff > 0) ? 1 : -1;
            }
        }
        if (s_cd_img) {
            lv_image_set_scale(s_cd_img, (uint32_t)s_cd_scale);
        }
    }
    if (s_cd_oy != target_oy) {
        s_cd_oy += (target_oy > s_cd_oy) ? 1 : -1;
        if (s_cd_img) lv_obj_align(s_cd_img, LV_ALIGN_CENTER, 0, s_cd_oy);
        if (s_poly_ring) lv_obj_align(s_poly_ring, LV_ALIGN_CENTER, 0, s_cd_oy);
        if (s_clamp) lv_obj_align(s_clamp, LV_ALIGN_CENTER, 0, s_cd_oy);
        if (s_pause_badge) lv_obj_align(s_pause_badge, LV_ALIGN_CENTER, 0, s_cd_oy);
    }

    /* Smooth outer track progress arc with local second interpolation */
    if (s_progress_arc) {
        if (snap.duration_sec > 0) {
            int pos = snap.position_sec;
            if (effective_playing && snap.synced_at_us > 0) {
                int elapsed = (int)((now - snap.synced_at_us) / 1000000LL);
                if (elapsed > 0 && elapsed < 15) pos += elapsed;
            }
            if (pos > snap.duration_sec) pos = snap.duration_sec;
            int32_t deg = (int32_t)((pos * 360LL) / snap.duration_sec);
            if (deg < 0) deg = 0;
            if (deg > 360) deg = 360;
            lv_arc_set_end_angle(s_progress_arc, deg);
        } else {
            lv_arc_set_end_angle(s_progress_arc, 0);
        }
    }
}

/* ==================== PUBLIC CREATE / DESTROY ==================== */
static lv_obj_t *make_circle(lv_obj_t *parent, int32_t d, uint32_t bg_hex, lv_opa_t bg_opa)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_set_size(o, d, d);
    lv_obj_set_style_radius(o, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(o, lv_color_hex(bg_hex), 0);
    lv_obj_set_style_bg_opa(o, bg_opa, 0);
    lv_obj_set_style_border_width(o, 0, 0);
    lv_obj_set_style_pad_all(o, 0, 0);
    lv_obj_set_flag(o, LV_OBJ_FLAG_SCROLLABLE, false);
    lv_obj_set_flag(o, LV_OBJ_FLAG_CLICKABLE, false);
    return o;
}

void jukebox_app_create(lv_obj_t *parent, void (*on_exit_cb)(void))
{
    (void)on_exit_cb; /* Physical side BOOT button exits back to Home Launcher */

    jukebox_app_destroy();
    ensure_backend_initialized();

    /* Full-screen pure AMOLED black touch canvas */
    s_root = lv_obj_create(parent);
    lv_obj_set_size(s_root, AMOLED_H_RES, AMOLED_V_RES);
    lv_obj_set_pos(s_root, 0, 0);
    lv_obj_set_style_bg_color(s_root, lv_color_hex(0x000000), 0);
    lv_obj_set_style_bg_opa(s_root, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(s_root, 0, 0);
    lv_obj_set_style_pad_all(s_root, 0, 0);
    lv_obj_set_flag(s_root, LV_OBJ_FLAG_SCROLLABLE, false);
    lv_obj_set_flag(s_root, LV_OBJ_FLAG_CLICKABLE, true);
    lv_obj_add_event_cb(s_root, jukebox_touch_cb, LV_EVENT_ALL, NULL);

    /* Centre CD Tray Bezel Ring (shown when paused/idle; hides as CD expands full-screen) */
    s_cd_scale = CD_SCALE_PAUSED;
    s_cd_oy = -6;
    s_cd_rim = make_circle(s_root, 278, 0x05080F, LV_OPA_COVER);
    lv_obj_align(s_cd_rim, LV_ALIGN_CENTER, 0, s_cd_oy);
    lv_obj_set_style_border_width(s_cd_rim, 2, 0);
    lv_obj_set_style_border_color(s_cd_rim, lv_color_hex(0x273244), 0);

    /* Fallback sleek dark CD disc when no album art is available yet */
    s_cd_fallback = make_circle(s_root, 270, 0x111827, LV_OPA_COVER);
    lv_obj_align(s_cd_fallback, LV_ALIGN_CENTER, 0, s_cd_oy);
    lv_obj_set_style_border_width(s_cd_fallback, 2, 0);
    lv_obj_set_style_border_color(s_cd_fallback, lv_color_hex(0x334155), 0);

    lv_obj_t *g1 = make_circle(s_cd_fallback, 200, 0x000000, LV_OPA_TRANSP);
    lv_obj_center(g1);
    lv_obj_set_style_border_width(g1, 1, 0);
    lv_obj_set_style_border_color(g1, lv_color_hex(0x1E293B), 0);

    lv_obj_t *g2 = make_circle(s_cd_fallback, 134, 0x000000, LV_OPA_TRANSP);
    lv_obj_center(g2);
    lv_obj_set_style_border_width(g2, 1, 0);
    lv_obj_set_style_border_color(g2, lv_color_hex(0x1E293B), 0);

    lv_obj_t *note = lv_label_create(s_cd_fallback);
    lv_label_set_text(note, LV_SYMBOL_AUDIO);
    lv_obj_set_style_text_font(note, &lv_font_montserrat_32, 0);
    lv_obj_set_style_text_color(note, lv_color_hex(0x475569), 0);
    lv_obj_align(note, LV_ALIGN_CENTER, 0, -64);

    /* Live Spinning Circular Album-Art CD (1:1 384x384 bilinear pre-rotated on Core 0) */
    s_cd_img = lv_image_create(s_root);
    lv_obj_set_size(s_cd_img, CD_OUT_SIZE, CD_OUT_SIZE);
    lv_obj_align(s_cd_img, LV_ALIGN_CENTER, 0, s_cd_oy);
    lv_image_set_pivot(s_cd_img, CD_OUT_SIZE / 2, CD_OUT_SIZE / 2);
    lv_image_set_antialias(s_cd_img, false);
    lv_image_set_scale(s_cd_img, (uint32_t)s_cd_scale);
    lv_obj_set_flag(s_cd_img, LV_OBJ_FLAG_CLICKABLE, false);
    if (s_has_valid_art && s_rot_has_frame && s_rot_ready >= 0 && s_rot_ready < CD_ROT_BUFFERS) {
        s_rot_displayed = s_rot_ready;
        lv_image_set_src(s_cd_img, &s_rot_dsc[s_rot_displayed]);
        lv_obj_set_flag(s_cd_fallback, LV_OBJ_FLAG_HIDDEN, true);
    } else {
        lv_obj_set_flag(s_cd_img, LV_OBJ_FLAG_HIDDEN, true);
    }

    /* Perfectly concentric CoolGeek-style frosted polycarbonate hub + metallic clamp */
    s_poly_ring = make_circle(s_root, 96, 0xE2E8F0, 96);
    lv_obj_align(s_poly_ring, LV_ALIGN_CENTER, 0, s_cd_oy);
    lv_obj_set_style_border_width(s_poly_ring, 2, 0);
    lv_obj_set_style_border_color(s_poly_ring, lv_color_hex(0xFFFFFF), 0);
    lv_obj_set_style_border_opa(s_poly_ring, 185, 0);

    s_clamp = make_circle(s_root, 52, 0xCBD5E1, LV_OPA_COVER);
    lv_obj_align(s_clamp, LV_ALIGN_CENTER, 0, s_cd_oy);
    lv_obj_set_style_border_width(s_clamp, 2, 0);
    lv_obj_set_style_border_color(s_clamp, lv_color_hex(0x475569), 0);

    /* 3 locking ball-bearings at 120 deg intervals on the clamp (spin in sync with the CD) */
    float init_rad = ((float)s_cd_angle_deg * 3.14159265f) / 180.0f;
    for (int i = 0; i < 3; i++) {
        float a = init_rad + (float)i * 2.09439510f;
        int32_t px = (int32_t)lroundf(sinf(a) * 16.0f);
        int32_t py = (int32_t)lroundf(-cosf(a) * 16.0f);
        s_clamp_pins[i] = make_circle(s_clamp, 6, 0x1E293B, LV_OPA_COVER);
        lv_obj_set_style_border_width(s_clamp_pins[i], 1, 0);
        lv_obj_set_style_border_color(s_clamp_pins[i], lv_color_hex(0xF8FAFC), 0);
        lv_obj_align(s_clamp_pins[i], LV_ALIGN_CENTER, px, py);
    }

    lv_obj_t *spindle = make_circle(s_clamp, 16, 0x090D16, LV_OPA_COVER);
    lv_obj_center(spindle);
    lv_obj_set_style_border_width(spindle, 1, 0);
    lv_obj_set_style_border_color(spindle, lv_color_hex(0x64748B), 0);

    /* Translucent Play overlay badge when paused */
    s_pause_badge = make_circle(s_root, 68, 0x000000, 185);
    lv_obj_align(s_pause_badge, LV_ALIGN_CENTER, 0, s_cd_oy);
    lv_obj_set_style_border_width(s_pause_badge, 2, 0);
    lv_obj_set_style_border_color(s_pause_badge, lv_color_hex(0xF59E0B), 0);
    lv_obj_set_flag(s_pause_badge, LV_OBJ_FLAG_HIDDEN, true);

    lv_obj_t *play_ic = lv_label_create(s_pause_badge);
    lv_label_set_text(play_ic, LV_SYMBOL_PLAY);
    lv_obj_set_style_text_font(play_ic, &lv_font_montserrat_28, 0);
    lv_obj_set_style_text_color(play_ic, lv_color_hex(0xFFFFFF), 0);
    lv_obj_align(play_ic, LV_ALIGN_CENTER, 2, 0);

    /* Outer 458x458 track progress arc rendered cleanly ON TOP of the expanded CD rim */
    s_progress_arc = lv_arc_create(s_root);
    lv_obj_set_size(s_progress_arc, 458, 458);
    lv_obj_center(s_progress_arc);
    lv_arc_set_rotation(s_progress_arc, 270);
    lv_arc_set_bg_angles(s_progress_arc, 0, 360);
    lv_arc_set_angles(s_progress_arc, 0, 0);
    lv_obj_remove_style(s_progress_arc, NULL, LV_PART_KNOB);
    lv_obj_set_flag(s_progress_arc, LV_OBJ_FLAG_CLICKABLE, false);
    lv_obj_set_style_arc_width(s_progress_arc, 5, LV_PART_MAIN);
    lv_obj_set_style_arc_color(s_progress_arc, lv_color_hex(0x141A24), LV_PART_MAIN);
    lv_obj_set_style_arc_opa(s_progress_arc, LV_OPA_COVER, LV_PART_MAIN);
    lv_obj_set_style_arc_width(s_progress_arc, 5, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(s_progress_arc, lv_color_hex(0x22C55E), LV_PART_INDICATOR);
    lv_obj_set_style_arc_rounded(s_progress_arc, false, LV_PART_INDICATOR);

    /* Top Room Pill (high-contrast pill floating cleanly over expanded CD) */
    lv_obj_t *pill = lv_obj_create(s_root);
    lv_obj_set_size(pill, LV_SIZE_CONTENT, 30);
    lv_obj_align(pill, LV_ALIGN_TOP_MID, 0, 22);
    lv_obj_set_style_radius(pill, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(pill, lv_color_hex(0x0B1120), 0);
    lv_obj_set_style_bg_opa(pill, 225, 0);
    lv_obj_set_style_border_width(pill, 1, 0);
    lv_obj_set_style_border_color(pill, lv_color_hex(0x334155), 0);
    lv_obj_set_style_pad_hor(pill, 14, 0);
    lv_obj_set_style_pad_ver(pill, 4, 0);
    lv_obj_set_layout(pill, LV_LAYOUT_FLEX);
    lv_obj_set_flex_flow(pill, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(pill, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(pill, 8, 0);
    lv_obj_set_flag(pill, LV_OBJ_FLAG_SCROLLABLE, false);
    lv_obj_set_flag(pill, LV_OBJ_FLAG_CLICKABLE, false);

    s_room_dot = make_circle(pill, 8, 0x64748B, LV_OPA_COVER);

    s_room_lbl = lv_label_create(pill);
    lv_label_set_text(s_room_lbl, "JUKEBOX");
    lv_obj_set_style_text_font(s_room_lbl, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(s_room_lbl, lv_color_hex(0xF8FAFC), 0);

    /* Speaker index badge (hidden automatically while playing) */
    s_room_count_lbl = lv_label_create(s_root);
    lv_label_set_text(s_room_count_lbl, "SONOS");
    lv_obj_set_style_text_font(s_room_count_lbl, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(s_room_count_lbl, lv_color_hex(0x94A3B8), 0);
    lv_obj_align(s_room_count_lbl, LV_ALIGN_TOP_MID, 0, 56);

    /* Translucent frosted-white bottom chord bar (clipped naturally by circular AMOLED bezel) */
    s_title_bar = lv_obj_create(s_root);
    lv_obj_set_size(s_title_bar, AMOLED_H_RES, 98);
    lv_obj_align(s_title_bar, LV_ALIGN_BOTTOM_MID, 0, 0);
    lv_obj_set_style_radius(s_title_bar, 0, 0);
    lv_obj_set_style_bg_color(s_title_bar, lv_color_hex(0xFFFFFF), 0);
    lv_obj_set_style_bg_opa(s_title_bar, 200, 0);
    lv_obj_set_style_border_width(s_title_bar, 2, 0);
    lv_obj_set_style_border_side(s_title_bar, LV_BORDER_SIDE_TOP, 0);
    lv_obj_set_style_border_color(s_title_bar, lv_color_hex(0xFFFFFF), 0);
    lv_obj_set_style_border_opa(s_title_bar, 230, 0);
    lv_obj_set_style_pad_all(s_title_bar, 0, 0);
    lv_obj_set_flag(s_title_bar, LV_OBJ_FLAG_SCROLLABLE, false);
    lv_obj_set_flag(s_title_bar, LV_OBJ_FLAG_CLICKABLE, false);

    s_title_lbl = lv_label_create(s_title_bar);
    lv_obj_set_width(s_title_lbl, 286);
    lv_label_set_long_mode(s_title_lbl, LV_LABEL_LONG_SCROLL_CIRCULAR);
    lv_obj_set_style_text_align(s_title_lbl, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(s_title_lbl, &lv_font_montserrat_20, 0);
    lv_obj_set_style_text_color(s_title_lbl, lv_color_hex(0x0F172A), 0);
    lv_label_set_text(s_title_lbl, "Connecting...");
    lv_obj_align(s_title_lbl, LV_ALIGN_TOP_MID, 0, 14);

    s_artist_lbl = lv_label_create(s_title_bar);
    lv_obj_set_width(s_artist_lbl, 224);
    lv_label_set_long_mode(s_artist_lbl, LV_LABEL_LONG_SCROLL_CIRCULAR);
    lv_obj_set_style_text_align(s_artist_lbl, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(s_artist_lbl, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(s_artist_lbl, lv_color_hex(0x334155), 0);
    lv_label_set_text(s_artist_lbl, "2x tap play · Swipe track/room");
    lv_obj_align(s_artist_lbl, LV_ALIGN_TOP_MID, 0, 42);

    /* Keep outer progress arc cleanly framing the bezel over the translucent bar */
    lv_obj_move_foreground(s_progress_arc);

    /* Floating Gesture Feedback Toast Pill */
    s_toast_pill = lv_obj_create(s_root);
    lv_obj_set_size(s_toast_pill, LV_SIZE_CONTENT, 38);
    lv_obj_align(s_toast_pill, LV_ALIGN_CENTER, 0, -96);
    lv_obj_set_style_radius(s_toast_pill, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(s_toast_pill, lv_color_hex(0x0F172A), 0);
    lv_obj_set_style_bg_opa(s_toast_pill, 235, 0);
    lv_obj_set_style_border_width(s_toast_pill, 2, 0);
    lv_obj_set_style_border_color(s_toast_pill, lv_color_hex(0x22C55E), 0);
    lv_obj_set_style_pad_hor(s_toast_pill, 18, 0);
    lv_obj_set_style_pad_ver(s_toast_pill, 6, 0);
    lv_obj_set_flag(s_toast_pill, LV_OBJ_FLAG_SCROLLABLE, false);
    lv_obj_set_flag(s_toast_pill, LV_OBJ_FLAG_CLICKABLE, false);
    lv_obj_set_flag(s_toast_pill, LV_OBJ_FLAG_HIDDEN, true);

    s_toast_lbl = lv_label_create(s_toast_pill);
    lv_label_set_text(s_toast_lbl, "");
    lv_obj_set_style_text_font(s_toast_lbl, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(s_toast_lbl, lv_color_hex(0xFFFFFF), 0);
    lv_obj_center(s_toast_lbl);

    /* Force initial sync + immediate UI render */
    s_ui_rendered_epoch = 0;
    s_ui_rot_epoch = 0;
    for (int i = 0; i < 3; i++) {
        s_pin_last_x[i] = 999;
        s_pin_last_y[i] = 999;
    }
    s_ui_last_playing = false;
    s_ui_last_hub = false;
    s_opt_playing_valid = false;
    s_skip_hold_until_us = 0;
    s_toast_hide_us = 0;
    s_active = true;

    enqueue_cmd(CMD_REFRESH, 0);
    jukebox_ui_tick_cb(NULL);
    s_ui_timer = lv_timer_create(jukebox_ui_tick_cb, UI_TICK_MS, NULL);
}

void jukebox_app_destroy(void)
{
    s_active = false;
    s_rot_playing = false;
    s_touch_down = false;
    s_swipe_fired = false;
    s_last_tap_us = 0;

    if (s_ui_timer) {
        lv_timer_delete(s_ui_timer);
        s_ui_timer = NULL;
    }

    s_root = NULL;
    s_progress_arc = NULL;
    s_cd_rim = NULL;
    s_cd_fallback = NULL;
    s_cd_img = NULL;
    s_poly_ring = NULL;
    s_clamp = NULL;
    for (int i = 0; i < 3; i++) s_clamp_pins[i] = NULL;
    s_pause_badge = NULL;
    s_room_dot = NULL;
    s_room_lbl = NULL;
    s_room_count_lbl = NULL;
    s_title_bar = NULL;
    s_title_lbl = NULL;
    s_artist_lbl = NULL;
    s_toast_pill = NULL;
    s_toast_lbl = NULL;

    /* Wake worker so it drops smoothly into low-power modem-sleep while in background */
    if (s_worker_task) {
        xTaskNotifyGive(s_worker_task);
    }
}
