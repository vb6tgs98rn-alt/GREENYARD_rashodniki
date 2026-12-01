// Скопируйте этот файл в secrets.h (в той же папке) и заполните на своём компьютере.
// secrets.h не попадает в репозиторий (.gitignore). Никому его не пересылайте.
#pragma once

#define SECRET_WIFI_SSID    "ИМЯ_СЕТИ_WIFI"
#define SECRET_WIFI_PASS    "ПАРОЛЬ_WIFI"

// MAC датчика и BLE-ключ (32 шестнадцатеричных символа) — как в проверенном скетче.
#define SECRET_SENSOR_MAC   "AA:BB:CC:DD:EE:FF"
#define SECRET_BIND_KEY     "PUT_YOUR_BLE_KEY_HERE"

// Токен устройства из приложения: квартира → «Датчик двери» → «Подключить датчик».
#define SECRET_DEVICE_TOKEN "ds_..."
