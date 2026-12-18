#include "qmi8658.h"

#include <math.h>
#include <string.h>

#include "bsp/esp32_s3_touch_amoled_1_75.h"
#include "driver/i2c_master.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static const char *TAG = "qmi8658";

#define QMI8658_ADDR_PRIMARY    0x6B
#define QMI8658_ADDR_ALT        0x6A

#define QMI8658_REG_WHO_AM_I    0x00
#define QMI8658_REG_REVISION    0x01
#define QMI8658_REG_CTRL1       0x02
#define QMI8658_REG_CTRL2       0x03
#define QMI8658_REG_CTRL3       0x04
#define QMI8658_REG_CTRL5       0x06
#define QMI8658_REG_CTRL7       0x08
#define QMI8658_REG_AX_L        0x35

/* Accel +/-4g => 8192 LSB/g; Gyro +/-512 dps => 64 LSB/(deg/s) */
#define ACCEL_LSB_PER_G         8192.0f
#define GYRO_LSB_PER_DPS        64.0f

static i2c_master_dev_handle_t s_dev = NULL;
static portMUX_TYPE s_spinlock = portMUX_INITIALIZER_UNLOCKED;
static qmi8658_state_t s_state = {0};

static esp_err_t qmi_write_reg(uint8_t reg, uint8_t val)
{
    uint8_t buf[2] = {reg, val};
    return i2c_master_transmit(s_dev, buf, sizeof(buf), 50);
}

static esp_err_t qmi_read_regs(uint8_t reg, uint8_t *out, size_t len)
{
    return i2c_master_transmit_receive(s_dev, &reg, 1, out, len, 50);
}

static void qmi8658_task(void *arg)
{
    (void)arg;
    float filt_ax = 0.0f, filt_ay = 0.0f, filt_az = 1.0f;
    float filt_gx = 0.0f, filt_gy = 0.0f, filt_gz = 0.0f;
    float base_ax = 0.0f, base_ay = 0.0f;
    bool calibrated = false;
    float shake = 0.0f;
    int log_div = 0;

    while (1) {
        uint8_t raw[12] = {0};
        if (qmi_read_regs(QMI8658_REG_AX_L, raw, sizeof(raw)) == ESP_OK) {
            int16_t rax = (int16_t)((raw[1] << 8) | raw[0]);
            int16_t ray = (int16_t)((raw[3] << 8) | raw[2]);
            int16_t raz = (int16_t)((raw[5] << 8) | raw[4]);
            int16_t rgx = (int16_t)((raw[7] << 8) | raw[6]);
            int16_t rgy = (int16_t)((raw[9] << 8) | raw[8]);
            int16_t rgz = (int16_t)((raw[11] << 8) | raw[10]);

            float ax = (float)rax / ACCEL_LSB_PER_G;
            float ay = (float)ray / ACCEL_LSB_PER_G;
            float az = (float)raz / ACCEL_LSB_PER_G;
            float gx = (float)rgx / GYRO_LSB_PER_DPS;
            float gy = (float)rgy / GYRO_LSB_PER_DPS;
            float gz = (float)rgz / GYRO_LSB_PER_DPS;

            if (!calibrated) {
                filt_ax = ax; filt_ay = ay; filt_az = az;
                base_ax = ax; base_ay = ay;
                calibrated = true;
                ESP_LOGI(TAG, "Initial gravity: ax=%.2f ay=%.2f az=%.2f", ax, ay, az);
            } else {
                /* Low-pass filter for buttery-smooth tilt without jitter */
                const float alpha_a = 0.22f;
                const float alpha_g = 0.35f;
                filt_ax += (ax - filt_ax) * alpha_a;
                filt_ay += (ay - filt_ay) * alpha_a;
                filt_az += (az - filt_az) * alpha_a;
                filt_gx += (gx - filt_gx) * alpha_g;
                filt_gy += (gy - filt_gy) * alpha_g;
                filt_gz += (gz - filt_gz) * alpha_g;

                /* Very slow drift recentering so whatever resting angle you hold it at feels centered */
                base_ax += (filt_ax - base_ax) * 0.008f;
                base_ay += (filt_ay - base_ay) * 0.008f;
            }

            /* Shake detection from dynamic linear accel + rapid gyro spin */
            float mag = sqrtf(ax * ax + ay * ay + az * az);
            float dyn = fabsf(mag - 1.0f);
            float gmag = sqrtf(gx * gx + gy * gy + gz * gz) / 250.0f;
            float impulse = fmaxf(0.0f, dyn - 0.38f) * 1.8f + fmaxf(0.0f, gmag - 0.85f) * 0.9f;
            shake = fminf(1.5f, shake * 0.90f + impulse);

            /* Normalized tilt relative to gentle holding baseline */
            float tx = (filt_ax - base_ax) * 1.9f;
            float ty = (filt_ay - base_ay) * 1.9f;
            if (tx < -1.0f) tx = -1.0f;
            if (tx >  1.0f) tx =  1.0f;
            if (ty < -1.0f) ty = -1.0f;
            if (ty >  1.0f) ty =  1.0f;

            portENTER_CRITICAL(&s_spinlock);
            s_state.present = true;
            s_state.tilt_x = tx;
            s_state.tilt_y = ty;
            s_state.ax = filt_ax;
            s_state.ay = filt_ay;
            s_state.az = filt_az;
            s_state.gx = filt_gx;
            s_state.gy = filt_gy;
            s_state.gz = filt_gz;
            s_state.shake = shake;
            portEXIT_CRITICAL(&s_spinlock);

            if (++log_div == 50) { /* Log once ~1s after start, then quiet */
                ESP_LOGI(TAG, "Live IMU sample: a=(%.2f, %.2f, %.2f)g  g=(%.1f, %.1f, %.1f)dps",
                         filt_ax, filt_ay, filt_az, filt_gx, filt_gy, filt_gz);
            }
        }
        vTaskDelay(pdMS_TO_TICKS(20)); /* 50 Hz */
    }
}

esp_err_t qmi8658_start(void)
{
    esp_err_t err = bsp_i2c_init();
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "BSP I2C init failed: %s", esp_err_to_name(err));
        return err;
    }

    i2c_master_bus_handle_t bus = bsp_i2c_get_handle();
    if (!bus) {
        ESP_LOGW(TAG, "No I2C bus handle available");
        return ESP_ERR_INVALID_STATE;
    }

    const uint8_t addrs[2] = {QMI8658_ADDR_PRIMARY, QMI8658_ADDR_ALT};
    uint8_t found_addr = 0;

    for (int i = 0; i < 2; i++) {
        if (i2c_master_probe(bus, addrs[i], 50) == ESP_OK) {
            found_addr = addrs[i];
            break;
        }
    }

    if (found_addr == 0) {
        ESP_LOGW(TAG, "QMI8658 not found at 0x6B or 0x6A");
        return ESP_ERR_NOT_FOUND;
    }

    i2c_device_config_t dev_cfg = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = found_addr,
        .scl_speed_hz = CONFIG_BSP_I2C_CLK_SPEED_HZ,
    };
    err = i2c_master_bus_add_device(bus, &dev_cfg, &s_dev);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Failed to add QMI8658 I2C device: %s", esp_err_to_name(err));
        return err;
    }

    uint8_t who = 0, rev = 0;
    if (qmi_read_regs(QMI8658_REG_WHO_AM_I, &who, 1) != ESP_OK || who != 0x05) {
        ESP_LOGW(TAG, "Unexpected QMI8658 WHO_AM_I=0x%02X at 0x%02X", who, found_addr);
        return ESP_ERR_INVALID_RESPONSE;
    }
    qmi_read_regs(QMI8658_REG_REVISION, &rev, 1);

    /* Configure QMI8658: auto-inc, +/-4g @ 250Hz, +/-512dps @ 250Hz, LPF on, enable Accel+Gyro */
    ESP_ERROR_CHECK(qmi_write_reg(QMI8658_REG_CTRL1, 0x60));
    ESP_ERROR_CHECK(qmi_write_reg(QMI8658_REG_CTRL2, 0x15)); /* +/-4g, 250 Hz */
    ESP_ERROR_CHECK(qmi_write_reg(QMI8658_REG_CTRL3, 0x55)); /* +/-512 dps, 250 Hz */
    ESP_ERROR_CHECK(qmi_write_reg(QMI8658_REG_CTRL5, 0x11)); /* Enable accel + gyro LPF */
    ESP_ERROR_CHECK(qmi_write_reg(QMI8658_REG_CTRL7, 0x03)); /* Enable accel + gyro */

    ESP_LOGI(TAG, "QMI8658 6-axis IMU ready at 0x%02X (WHO_AM_I=0x%02X, REV=0x%02X)",
             found_addr, who, rev);

    /* Pin IMU polling task to Core 0 so LVGL rendering on Core 1 stays 100% uninterrupted */
    xTaskCreatePinnedToCore(qmi8658_task, "qmi8658", 3072, NULL, 4, NULL, 0);
    return ESP_OK;
}

void qmi8658_get_state(qmi8658_state_t *out)
{
    if (!out) return;
    portENTER_CRITICAL(&s_spinlock);
    *out = s_state;
    portEXIT_CRITICAL(&s_spinlock);
}
