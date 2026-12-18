#!/usr/bin/env bash
# Portable ESP-IDF environment loader.
# Usage: source ./idf_env.sh

export IDF_PATH="${IDF_PATH:-$HOME/esp/esp-idf}"
if [[ -f "${IDF_PATH}/export.sh" ]]; then
  # shellcheck disable=SC1091
  source "${IDF_PATH}/export.sh"
else
  echo "ESP-IDF not found at ${IDF_PATH}." >&2
  echo "Install ESP-IDF v5.5+ (https://docs.espressif.com/projects/esp-idf/en/latest/esp32s3/get-started/) or set IDF_PATH." >&2
  return 1 2>/dev/null || exit 1
fi
