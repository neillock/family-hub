#include "display_fast.h"

#include "bsp/esp32_s3_touch_amoled_1_75.h"
#include "driver/spi_master.h"
#include "esp_check.h"
#include "esp_lcd_co5300.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_touch_cst9217.h"
#include "esp_log.h"
#include "esp_lv_adapter.h"

static const char *TAG = "display_fast";

static esp_lcd_panel_io_handle_t s_io_handle = NULL;
static esp_lcd_panel_handle_t s_panel_handle = NULL;
static esp_lcd_touch_handle_t s_tp_handle = NULL;
static lv_display_t *s_disp = NULL;
static int s_brightness_pct = 90;
static int s_saved_brightness_pct = 90;
static bool s_asleep = false;

/* Exact CO5300 panel init sequence from Waveshare ESP32-S3-Touch-AMOLED-1.75 BSP */
static const co5300_lcd_init_cmd_t s_co5300_init_cmds[] = {
    {0xFE, (uint8_t[]){0x20}, 1, 0},
    {0x19, (uint8_t[]){0x10}, 1, 0},
    {0x1C, (uint8_t[]){0xA0}, 1, 0},

    {0xFE, (uint8_t[]){0x00}, 1, 0},
    {0xC4, (uint8_t[]){0x80}, 1, 0},
    {0x3A, (uint8_t[]){0x55}, 1, 0}, /* RGB565 */
    {0x35, (uint8_t[]){0x00}, 1, 0}, /* TE on */
    {0x53, (uint8_t[]){0x20}, 1, 0},
    {0x51, (uint8_t[]){0xFF}, 1, 0}, /* Full brightness */
    {0x63, (uint8_t[]){0xFF}, 1, 0},
    {0x2A, (uint8_t[]){0x00, 0x06, 0x01, 0xD7}, 4, 0},
    {0x2B, (uint8_t[]){0x00, 0x00, 0x01, 0xD1}, 4, 120},
    {0x11, NULL, 0, 120}, /* Sleep out */
    {0x29, NULL, 0, 0},   /* Display on */
};

/* CO5300 requires even start coordinates and odd end coordinates */
static void co5300_area_rounder_cb(lv_area_t *area, void *user_data)
{
    (void)user_data;
    area->x1 = (area->x1 >> 1) << 1;
    area->y1 = (area->y1 >> 1) << 1;
    area->x2 = ((area->x2 >> 1) << 1) + 1;
    area->y2 = ((area->y2 >> 1) << 1) + 1;
}

esp_err_t display_fast_set_brightness(int percent)
{
    if (!s_io_handle) {
        return ESP_ERR_INVALID_STATE;
    }
    if (percent < 0) {
        percent = 0;
    } else if (percent > 100) {
        percent = 100;
    }
    s_brightness_pct = percent;

    uint8_t raw = (uint8_t)((percent * 255) / 100);
    uint32_t lcd_cmd = (0x02U << 24) | (0x51U << 8);
    return esp_lcd_panel_io_tx_param(s_io_handle, lcd_cmd, &raw, 1);
}

int display_fast_get_brightness(void)
{
    return s_brightness_pct;
}

esp_err_t display_fast_set_sleep(bool sleep)
{
    if (!s_panel_handle || !s_io_handle) {
        return ESP_ERR_INVALID_STATE;
    }
    if (sleep == s_asleep) {
        return ESP_OK;
    }
    if (sleep) {
        s_saved_brightness_pct = (s_brightness_pct > 10) ? s_brightness_pct : 85;
        display_fast_set_brightness(0);
        esp_err_t err = esp_lcd_panel_disp_on_off(s_panel_handle, false);
        if (err == ESP_OK) {
            s_asleep = true;
            ESP_LOGI(TAG, "Display entered sleep mode (OLED off)");
        }
        return err;
    } else {
        esp_err_t err = esp_lcd_panel_disp_on_off(s_panel_handle, true);
        if (err == ESP_OK) {
            s_asleep = false;
            display_fast_set_brightness(s_saved_brightness_pct);
            ESP_LOGI(TAG, "Display woke from sleep (brightness %d%%)", s_saved_brightness_pct);
        }
        return err;
    }
}

bool display_fast_is_asleep(void)
{
    return s_asleep;
}

esp_err_t display_fast_lock(int32_t timeout_ms)
{
    return esp_lv_adapter_lock(timeout_ms);
}

void display_fast_unlock(void)
{
    esp_lv_adapter_unlock();
}

uint32_t display_fast_get_fps(void)
{
    uint32_t fps = 0;
    if (s_disp && esp_lv_adapter_get_fps(s_disp, &fps) == ESP_OK) {
        return fps;
    }
    return 0;
}

lv_display_t *display_fast_start(void)
{
    /* 1. Initialize LVGL adapter pinned to Core 1 */
    esp_lv_adapter_config_t adapter_cfg = ESP_LV_ADAPTER_DEFAULT_CONFIG();
    adapter_cfg.task_stack_size = 16 * 1024;
    adapter_cfg.task_priority = 6;
    adapter_cfg.task_core_id = 1;
    adapter_cfg.tick_period_ms = 1;
    adapter_cfg.task_min_delay_ms = 1;
    adapter_cfg.task_max_delay_ms = 10;
    adapter_cfg.stack_in_psram = false;
    ESP_ERROR_CHECK(esp_lv_adapter_init(&adapter_cfg));

    /* 2. Initialize QSPI bus for CO5300 at 40 MHz (full-screen max_transfer_sz for safety) */
    const size_t max_transfer_sz = AMOLED_H_RES * AMOLED_V_RES * sizeof(uint16_t);
    const spi_bus_config_t buscfg = CO5300_PANEL_BUS_QSPI_CONFIG(
        BSP_LCD_PCLK,
        BSP_LCD_DATA0,
        BSP_LCD_DATA1,
        BSP_LCD_DATA2,
        BSP_LCD_DATA3,
        max_transfer_sz);
    ESP_ERROR_CHECK(spi_bus_initialize(BSP_LCD_SPI_NUM, &buscfg, SPI_DMA_CH_AUTO));

    esp_lcd_panel_io_spi_config_t io_config = CO5300_PANEL_IO_QSPI_CONFIG(BSP_LCD_CS, NULL, NULL);
    io_config.pclk_hz = AMOLED_QSPI_PCLK_HZ;
    io_config.trans_queue_depth = CONFIG_BSP_LCD_TRANS_QUEUE_DEPTH;
    ESP_ERROR_CHECK(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)BSP_LCD_SPI_NUM, &io_config, &s_io_handle));

    co5300_vendor_config_t vendor_config = {
        .init_cmds = s_co5300_init_cmds,
        .init_cmds_size = sizeof(s_co5300_init_cmds) / sizeof(s_co5300_init_cmds[0]),
        .flags = {
            .use_qspi_interface = 1,
        },
    };

    const esp_lcd_panel_dev_config_t panel_config = {
        .reset_gpio_num = BSP_LCD_RST,
        .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB,
        .bits_per_pixel = 16,
        .vendor_config = &vendor_config,
    };
    ESP_ERROR_CHECK(esp_lcd_new_panel_co5300(s_io_handle, &panel_config, &s_panel_handle));
    ESP_ERROR_CHECK(esp_lcd_panel_set_gap(s_panel_handle, 0x06, 0));
    ESP_ERROR_CHECK(esp_lcd_panel_reset(s_panel_handle));
    ESP_ERROR_CHECK(esp_lcd_panel_init(s_panel_handle));
    ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off(s_panel_handle, true));

    /* 3. Register display with double-buffered internal DMA SRAM draw strips */
    esp_lv_adapter_display_config_t disp_cfg = {
        .panel = s_panel_handle,
        .panel_io = s_io_handle,
        .profile = {
            .interface = ESP_LV_ADAPTER_PANEL_IF_OTHER,
            .rotation = ESP_LV_ADAPTER_ROTATE_0,
            .hor_res = AMOLED_H_RES,
            .ver_res = AMOLED_V_RES,
            .buffer_height = AMOLED_DRAW_BUF_LINES,
            .use_psram = false, /* Keep draw buffers in internal DMA SRAM for max speed */
            .enable_ppa_accel = false,
            .require_double_buffer = true,
            .mono_layout = ESP_LV_ADAPTER_MONO_LAYOUT_NONE,
        },
        .tear_avoid_mode = ESP_LV_ADAPTER_TEAR_AVOID_MODE_NONE,
        .te_sync = ESP_LV_ADAPTER_TE_SYNC_DISABLED(),
    };

    s_disp = esp_lv_adapter_register_display(&disp_cfg);
    if (!s_disp) {
        ESP_LOGE(TAG, "Failed to register LVGL display");
        return NULL;
    }

    ESP_ERROR_CHECK(esp_lv_adapter_set_area_rounder_cb(s_disp, co5300_area_rounder_cb, NULL));
    ESP_ERROR_CHECK(esp_lv_adapter_fps_stats_enable(s_disp, true));

    /* 4. Initialize CST9217 capacitive touch over 400 kHz I2C */
    ESP_ERROR_CHECK(bsp_i2c_init());
    i2c_master_bus_handle_t i2c_bus = bsp_i2c_get_handle();

    esp_lcd_panel_io_handle_t tp_io_handle = NULL;
    esp_lcd_panel_io_i2c_config_t tp_io_config = ESP_LCD_TOUCH_IO_I2C_CST9217_CONFIG();
    tp_io_config.scl_speed_hz = CONFIG_BSP_I2C_CLK_SPEED_HZ;
    ESP_ERROR_CHECK(esp_lcd_new_panel_io_i2c(i2c_bus, &tp_io_config, &tp_io_handle));

    const esp_lcd_touch_config_t tp_cfg = {
        .x_max = AMOLED_H_RES,
        .y_max = AMOLED_V_RES,
        .rst_gpio_num = BSP_LCD_TOUCH_RST,
        .int_gpio_num = BSP_LCD_TOUCH_INT,
        .levels = {
            .reset = 0,
            .interrupt = 0,
        },
        .flags = {
            .swap_xy = 0,
            .mirror_x = 1,
            .mirror_y = 1,
        },
    };
    ESP_ERROR_CHECK(esp_lcd_touch_new_i2c_cst9217(tp_io_handle, &tp_cfg, &s_tp_handle));

    const esp_lv_adapter_touch_config_t touch_cfg = ESP_LV_ADAPTER_TOUCH_DEFAULT_CONFIG(s_disp, s_tp_handle);
    if (!esp_lv_adapter_register_touch(&touch_cfg)) {
        ESP_LOGW(TAG, "Touch registration failed; continuing without touch");
    }

    ESP_ERROR_CHECK(display_fast_set_brightness(90));
    ESP_ERROR_CHECK(esp_lv_adapter_start());

    ESP_LOGI(TAG, "Fast AMOLED pipeline started: %dx%d, QSPI %d MHz, %d-line x2 internal DMA SRAM buffers",
             AMOLED_H_RES, AMOLED_V_RES, AMOLED_QSPI_PCLK_HZ / 1000000, AMOLED_DRAW_BUF_LINES);

    return s_disp;
}
