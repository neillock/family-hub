#include "ota_updater.h"

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "esp_app_desc.h"
#include "esp_err.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#if __has_include("device_secrets.h")
#include "device_secrets.h"
#endif

#ifndef HUB_BASE_URL
#define HUB_BASE_URL "http://familyhub.local:3456"
#endif

#ifndef HUB_DEVICE_TOKEN
#define HUB_DEVICE_TOKEN ""
#endif

static const char *TAG = "ota_updater";

static SemaphoreHandle_t s_ota_mux = NULL;
static ota_status_t s_ota_status = {
    .updating = false,
    .progress_pct = 0,
    .status = "Wi-Fi OTA ready",
};
static char s_failed_sha[65] = "";

static void ensure_mux(void)
{
    if (!s_ota_mux) {
        s_ota_mux = xSemaphoreCreateMutex();
    }
}

static void set_ota_status(bool updating, int pct, const char *msg)
{
    ensure_mux();
    if (s_ota_mux && xSemaphoreTake(s_ota_mux, pdMS_TO_TICKS(50)) == pdTRUE) {
        s_ota_status.updating = updating;
        s_ota_status.progress_pct = pct;
        snprintf(s_ota_status.status, sizeof(s_ota_status.status), "%s", msg ? msg : "");
        xSemaphoreGive(s_ota_mux);
    }
}

void ota_updater_get_status(ota_status_t *out)
{
    if (!out) return;
    ensure_mux();
    if (s_ota_mux && xSemaphoreTake(s_ota_mux, 0) == pdTRUE) {
        *out = s_ota_status;
        xSemaphoreGive(s_ota_mux);
    } else {
        memset(out, 0, sizeof(*out));
    }
}

static void get_running_elf_sha_hex(char out_hex[65])
{
    const esp_app_desc_t *desc = esp_app_get_description();
    for (int i = 0; i < 32; i++) {
        snprintf(out_hex + i * 2, 3, "%02x", desc->app_elf_sha256[i]);
    }
    out_hex[64] = '\0';
}

void ota_updater_confirm_running_app(void)
{
    const esp_partition_t *running = esp_ota_get_running_partition();
    esp_ota_img_states_t state = ESP_OTA_IMG_UNDEFINED;
    if (running && esp_ota_get_state_partition(running, &state) == ESP_OK) {
        if (state == ESP_OTA_IMG_PENDING_VERIFY) {
            esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
            ESP_LOGI(TAG, "Confirmed OTA slot '%s' valid (%s)",
                     running->label, esp_err_to_name(err));
        } else {
            ESP_LOGI(TAG, "Running from partition '%s' (state=%d)", running->label, (int)state);
        }
    }
}

void ota_updater_check_and_apply(bool manual_request)
{
    ensure_mux();
    if (manual_request) {
        set_ota_status(false, 0, "Checking Pi for update...");
    }

    char info_url[192];
    snprintf(info_url, sizeof(info_url), "%s/api/amoled/ota/info", HUB_BASE_URL);

    esp_http_client_config_t icfg = {
        .url = info_url,
        .method = HTTP_METHOD_GET,
        .timeout_ms = 3500,
        .buffer_size = 1024,
        .buffer_size_tx = 512,
    };
    esp_http_client_handle_t iclient = esp_http_client_init(&icfg);
    if (!iclient) return;

    esp_http_client_set_header(iclient, "X-Device-Token", HUB_DEVICE_TOKEN);
    if (esp_http_client_open(iclient, 0) != ESP_OK) {
        esp_http_client_cleanup(iclient);
        if (manual_request) set_ota_status(false, 0, "Pi unreachable");
        return;
    }

    esp_http_client_fetch_headers(iclient);
    int istatus = esp_http_client_get_status_code(iclient);
    char body[512];
    int total = 0;
    while (total < (int)sizeof(body) - 1) {
        int r = esp_http_client_read(iclient, body + total, (int)sizeof(body) - 1 - total);
        if (r <= 0) break;
        total += r;
    }
    body[total] = '\0';
    esp_http_client_close(iclient);
    esp_http_client_cleanup(iclient);

    if (istatus != 200 || total == 0) {
        if (manual_request) set_ota_status(false, 0, "OTA check failed");
        return;
    }

    cJSON *root = cJSON_Parse(body);
    if (!root) {
        if (manual_request) set_ota_status(false, 0, "Bad OTA metadata");
        return;
    }

    const cJSON *j_avail = cJSON_GetObjectItemCaseSensitive(root, "available");
    const cJSON *j_sha = cJSON_GetObjectItemCaseSensitive(root, "elfSha256");
    const cJSON *j_size = cJSON_GetObjectItemCaseSensitive(root, "size");

    bool available = cJSON_IsTrue(j_avail);
    char remote_sha[65] = "";
    int remote_size = cJSON_IsNumber(j_size) ? j_size->valueint : 0;
    if (cJSON_IsString(j_sha) && j_sha->valuestring) {
        snprintf(remote_sha, sizeof(remote_sha), "%s", j_sha->valuestring);
    }
    cJSON_Delete(root);

    char running_sha[65];
    get_running_elf_sha_hex(running_sha);

    if (!available || strlen(remote_sha) != 64 || remote_size <= 0) {
        if (manual_request) set_ota_status(false, 0, "Up to date");
        return;
    }
    if (strcmp(remote_sha, running_sha) == 0) {
        if (manual_request) set_ota_status(false, 0, "Up to date");
        return;
    }
    if (!manual_request && strcmp(remote_sha, s_failed_sha) == 0) {
        return;
    }

    const esp_partition_t *update_part = esp_ota_get_next_update_partition(NULL);
    if (!update_part) {
        ESP_LOGE(TAG, "No OTA update partition found (flash dual-OTA partitions via USB once)");
        set_ota_status(false, 0, "No OTA partition");
        return;
    }

    ESP_LOGI(TAG, "Starting Wi-Fi OTA (%d B) -> slot '%s'", remote_size, update_part->label);
    set_ota_status(true, 0, "Updating firmware... 0%");

    /* Full Wi-Fi speed during OTA download */
    esp_wifi_set_ps(WIFI_PS_NONE);

    char bin_url[192];
    snprintf(bin_url, sizeof(bin_url), "%s/api/amoled/ota/firmware.bin", HUB_BASE_URL);

    esp_http_client_config_t bcfg = {
        .url = bin_url,
        .method = HTTP_METHOD_GET,
        .timeout_ms = 12000,
        .buffer_size = 8192,
        .buffer_size_tx = 512,
    };
    esp_http_client_handle_t bclient = esp_http_client_init(&bcfg);
    if (!bclient) {
        set_ota_status(false, 0, "OTA client init failed");
        return;
    }

    esp_http_client_set_header(bclient, "X-Device-Token", HUB_DEVICE_TOKEN);
    if (esp_http_client_open(bclient, 0) != ESP_OK) {
        esp_http_client_cleanup(bclient);
        set_ota_status(false, 0, "OTA download failed");
        return;
    }

    int64_t content_len = esp_http_client_fetch_headers(bclient);
    int bstatus = esp_http_client_get_status_code(bclient);
    if (bstatus != 200) {
        esp_http_client_close(bclient);
        esp_http_client_cleanup(bclient);
        set_ota_status(false, 0, "OTA HTTP error");
        return;
    }

    int expected = (content_len > 0) ? (int)content_len : remote_size;
    esp_ota_handle_t ota_handle = 0;
    esp_err_t err = esp_ota_begin(update_part, OTA_WITH_SEQUENTIAL_WRITES, &ota_handle);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_ota_begin failed: %s", esp_err_to_name(err));
        esp_http_client_close(bclient);
        esp_http_client_cleanup(bclient);
        snprintf(s_failed_sha, sizeof(s_failed_sha), "%s", remote_sha);
        set_ota_status(false, 0, "OTA flash begin failed");
        return;
    }

    uint8_t *chunk = heap_caps_malloc(4096, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!chunk) chunk = malloc(4096);
    if (!chunk) {
        esp_ota_abort(ota_handle);
        esp_http_client_close(bclient);
        esp_http_client_cleanup(bclient);
        set_ota_status(false, 0, "OTA out of memory");
        return;
    }

    int written = 0;
    int last_pct = -1;
    bool write_ok = true;
    while (true) {
        int r = esp_http_client_read(bclient, (char *)chunk, 4096);
        if (r < 0) {
            write_ok = false;
            break;
        }
        if (r == 0) break;

        err = esp_ota_write(ota_handle, chunk, (size_t)r);
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "esp_ota_write failed at %d: %s", written, esp_err_to_name(err));
            write_ok = false;
            break;
        }
        written += r;

        int pct = (expected > 0) ? (int)((int64_t)written * 100LL / expected) : 0;
        if (pct > 100) pct = 100;
        if (pct != last_pct && (pct - last_pct >= 5 || pct == 100)) {
            last_pct = pct;
            char msg[48];
            snprintf(msg, sizeof(msg), "Updating... %d%%", pct);
            set_ota_status(true, pct, msg);
            ESP_LOGI(TAG, "OTA progress: %d%% (%d/%d B)", pct, written, expected);
        }
    }

    free(chunk);
    esp_http_client_close(bclient);
    esp_http_client_cleanup(bclient);

    if (!write_ok || written < 65536 || (expected > 0 && written != expected)) {
        ESP_LOGE(TAG, "OTA incomplete (%d/%d B)", written, expected);
        esp_ota_abort(ota_handle);
        snprintf(s_failed_sha, sizeof(s_failed_sha), "%s", remote_sha);
        set_ota_status(false, 0, "OTA download interrupted");
        return;
    }

    err = esp_ota_end(ota_handle);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_ota_end validation failed: %s", esp_err_to_name(err));
        snprintf(s_failed_sha, sizeof(s_failed_sha), "%s", remote_sha);
        set_ota_status(false, 0, "OTA verify failed");
        return;
    }

    err = esp_ota_set_boot_partition(update_part);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_ota_set_boot_partition failed: %s", esp_err_to_name(err));
        snprintf(s_failed_sha, sizeof(s_failed_sha), "%s", remote_sha);
        set_ota_status(false, 0, "OTA boot switch failed");
        return;
    }

    set_ota_status(true, 100, "Updated! Rebooting...");
    ESP_LOGI(TAG, "Wi-Fi OTA complete (%d B -> %s)! Rebooting in 500ms...",
             written, update_part->label);
    vTaskDelay(pdMS_TO_TICKS(500));
    esp_restart();
}
