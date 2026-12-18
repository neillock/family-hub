#pragma once
#include "lvgl.h"

#ifdef __cplusplus
extern "C" {
#endif

#define SANTA_BG_SIZE         506
#define SANTA_OVERSCAN        20

#define SANTA_EYE_MASK_X      189
#define SANTA_EYE_MASK_Y      193
#define SANTA_EYE_MASK_W      132
#define SANTA_EYE_MASK_H      40

#define SANTA_EYE_L_CX        223
#define SANTA_EYE_L_CY        213
#define SANTA_EYE_R_CX        284
#define SANTA_EYE_R_CY        212
#define SANTA_IRIS_SIZE       18

#define SANTA_MOUTH_X         186
#define SANTA_MOUTH_Y         226
#define SANTA_MOUTH_W         134
#define SANTA_MOUTH_H         66

#define SANTA_BROW_X          187
#define SANTA_BROW_Y          164
#define SANTA_BROW_W          134
#define SANTA_BROW_H          38

extern const lv_image_dsc_t santa_bg_img;
extern const lv_image_dsc_t santa_eye_mask_img;
extern const lv_image_dsc_t santa_iris_img;
extern const lv_image_dsc_t santa_mouth_smile_img;
extern const lv_image_dsc_t santa_mouth_smirk_img;
extern const lv_image_dsc_t santa_brows_up_img;
extern const lv_image_dsc_t santa_brows_curious_img;

#ifdef __cplusplus
}
#endif