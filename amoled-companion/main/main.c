#include "display_fast.h"
#include "esp_log.h"
#include "jukebox_app.h"
#include "launcher.h"
#include "ota_updater.h"
#include "qmi8658.h"

static const char *TAG = "app";

void app_main(void)
{
    ESP_LOGI(TAG, "Booting AMOLED 1.75C Home Launcher");

    lv_display_t *disp = display_fast_start();
    if (!disp) {
        ESP_LOGE(TAG, "Display init failed!");
        return;
    }

    if (qmi8658_start() != ESP_OK) {
        ESP_LOGW(TAG, "Running without IMU motion tracking");
    }

    if (display_fast_lock(-1) == ESP_OK) {
        launcher_start();
        display_fast_unlock();
    }

    /* Lock in the booted OTA slot now that display & launcher came up cleanly */
    ota_updater_confirm_running_app();

    /* Connect Wi-Fi & pre-cache Jukebox album art cleanly in the background */
    jukebox_background_start();

    ESP_LOGI(TAG, "Launcher ready! Tap an app, swipe up from bottom to close, or press side BOOT button.");
}
