#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#include "lvgl.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Display geometry for Waveshare ESP32-S3-Touch-AMOLED-1.75C */
#define AMOLED_H_RES              466
#define AMOLED_V_RES              466

/* 40 MHz QSPI: max rated speed for ESP32-S3 GPIO Matrix pins (GPIO 38, 4-7) */
#define AMOLED_QSPI_PCLK_HZ       (40 * 1000 * 1000)

/* Double-buffered 16-line strips in fast internal DMA SRAM (~14.9 KB x 2),
 * leaving ample internal DMA RAM for Wi-Fi + QSPI DMA. */
#define AMOLED_DRAW_BUF_LINES     16

/**
 * @brief Start the high-FPS CO5300 AMOLED + CST9217 touch + LVGL pipeline.
 *
 * Improvements over default BSP:
 *  - 80 MHz QSPI bus clock (vs 40 MHz default)
 *  - Double-buffered partial draw strips in internal DMA SRAM (vs PSRAM)
 *  - LVGL worker pinned to Core 1 with 1 ms tick & low sleep latency
 *  - Real-time FPS statistics enabled via esp_lvgl_adapter
 */
lv_display_t *display_fast_start(void);

/**
 * @brief Set AMOLED hardware brightness via CO5300 register 0x51 (0-100%).
 */
esp_err_t display_fast_set_brightness(int percent);

/**
 * @brief Get current brightness percentage (0-100%).
 */
int display_fast_get_brightness(void);

/**
 * @brief Put the AMOLED panel to sleep (Display Off, 0% light) or wake it immediately.
 */
esp_err_t display_fast_set_sleep(bool sleep);

/**
 * @brief Return true if the display is currently in sleep mode.
 */
bool display_fast_is_asleep(void);

/**
 * @brief Thread-safe LVGL lock/unlock wrappers.
 */
esp_err_t display_fast_lock(int32_t timeout_ms);
void display_fast_unlock(void);

/**
 * @brief Get live FPS measured by esp_lvgl_adapter.
 */
uint32_t display_fast_get_fps(void);

#ifdef __cplusplus
}
#endif
