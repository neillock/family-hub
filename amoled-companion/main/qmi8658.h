#pragma once

#include <stdbool.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    bool present;
    /* Smoothed normalized tilt in [-1.0, +1.0] (derived from accelerometer gravity projection) */
    float tilt_x;
    float tilt_y;
    /* Raw acceleration in g (used for snow-globe gravity & steam buoyancy) */
    float ax;
    float ay;
    float az;
    /* Angular velocity in deg/s (used for snappy head/eye turn response) */
    float gx;
    float gy;
    float gz;
    /* Decaying shake intensity [0.0 .. 1.0+] */
    float shake;
} qmi8658_state_t;

/**
 * @brief Probe & initialize the onboard QMI8658 6-axis IMU on the shared BSP I2C bus,
 *        and start a lightweight Core-0 polling task (~50 Hz).
 */
esp_err_t qmi8658_start(void);

/**
 * @brief Read the latest smoothed IMU state (lock-free, safe to call at 60 Hz from LVGL).
 */
void qmi8658_get_state(qmi8658_state_t *out);

#ifdef __cplusplus
}
#endif
