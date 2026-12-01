// Датчик двери А-Смены: Xiaomi MCCGQ02HL → BLE → ESP32 → Wi-Fi/HTTPS → функция door-sensor.
//
// Декодер BLE (decodeFrame) — проверенный, логика не менялась. Добавлено (помечено «[А-Смена]»):
//   • события «открыта / закрыта / не закрыта / сброс» ставятся в очередь (до 32 штук);
//   • очередь отправляется пачками по HTTPS, при обрыве — повторы с паузой 2 → 60 с;
//   • сигнал «на связи» раз в 5 минут (уровень Wi-Fi, батарея, когда слышали датчик);
//   • у каждого события свой ID (загрузка + номер) — сервер отсекает повторы.
//
// Секреты — только в secrets.h (скопируйте secrets.example.h). service_role здесь не нужен и не используется.
// Плата: ESP32 (Arduino core 3.x), библиотека NimBLE-Arduino 2.x.

#include <NimBLEDevice.h>
#include <mbedtls/ccm.h>
#include <cstring>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <esp_random.h>

#include "secrets.h"
#include "root_ca.h"

// [А-Смена] Значения — из secrets.h.
const char* SENSOR_MAC = SECRET_SENSOR_MAC;
const char* BIND_KEY = SECRET_BIND_KEY;

static const char* INGEST_URL = "https://wpwuxcxmtvdxftqrrxuu.supabase.co/functions/v1/door-sensor/ingest";
static const char* FW_VERSION = "door-1.0";
static const uint32_t HEARTBEAT_MS = 5UL * 60UL * 1000UL;

uint8_t sensorMac[6];
uint8_t bindKey[16];

NimBLEScan* scanner = nullptr;
bool settingsOK = false;
bool haveCounter = false;
uint32_t lastCounter = 0;

// ─── [А-Смена] Очередь событий ───────────────────────────────────────

struct DoorEvent {
  uint32_t seq;
  uint32_t atMs;
  uint32_t counter;
  uint8_t kind;  // 0 open, 1 closed, 2 left_open, 3 reset
};

static const char* KIND_NAMES[] = { "open", "closed", "left_open", "reset" };
static const int QUEUE_CAP = 32;
static DoorEvent queueBuf[QUEUE_CAP];
static int qHead = 0, qCount = 0;
static uint32_t nextSeq = 1;
static uint32_t droppedEvents = 0;
static portMUX_TYPE qMux = portMUX_INITIALIZER_UNLOCKED;

static char bootId[9];
static volatile uint32_t lastSensorMs = 0;
static volatile bool sensorHeard = false;
static volatile int lastBattery = -1;

// Вызывается из задачи BLE — только быстрые операции под блокировкой.
void pushEvent(uint8_t kind, uint32_t counter) {
  portENTER_CRITICAL(&qMux);
  if (qCount == QUEUE_CAP) {  // очередь полна — теряем самое старое, но считаем потерю
    qHead = (qHead + 1) % QUEUE_CAP;
    qCount--;
    droppedEvents++;
  }
  DoorEvent& e = queueBuf[(qHead + qCount) % QUEUE_CAP];
  e.seq = nextSeq++;
  e.atMs = millis();
  e.counter = counter;
  e.kind = kind;
  qCount++;
  portEXIT_CRITICAL(&qMux);
}

int hexDigit(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

bool parseKey() {
  if (strlen(BIND_KEY) != 32) return false;

  for (int i = 0; i < 16; i++) {
    int a = hexDigit(BIND_KEY[i * 2]);
    int b = hexDigit(BIND_KEY[i * 2 + 1]);

    if (a < 0 || b < 0) return false;
    bindKey[i] = (a << 4) | b;
  }

  return true;
}

bool parseMac() {
  if (strlen(SENSOR_MAC) != 17) return false;

  for (int i = 0; i < 6; i++) {
    int pos = i * 3;
    int a = hexDigit(SENSOR_MAC[pos]);
    int b = hexDigit(SENSOR_MAC[pos + 1]);

    if (a < 0 || b < 0) return false;
    if (i < 5 && SENSOR_MAC[pos + 2] != ':') return false;

    sensorMac[i] = (a << 4) | b;
  }

  return true;
}

void decodeFrame(const uint8_t* raw, size_t size) {
  if (size < 5) return;

  uint16_t product = raw[2] | (uint16_t(raw[3]) << 8);
  if (product != 0x098B) return;

  uint8_t flags = raw[0];
  if (!(flags & 0x40) || !(flags & 0x08)) return;

  size_t offset = 5;
  if (flags & 0x10) offset += 6;
  if (flags & 0x20) offset += 1;

  if (size <= offset + 7) return;

  size_t length = size - offset - 7;
  if (length > 64) return;

  uint8_t nonce[12];
  for (int i = 0; i < 6; i++) {
    nonce[i] = sensorMac[5 - i];
  }

  memcpy(nonce + 6, raw + 2, 3);
  memcpy(nonce + 9, raw + size - 7, 3);

  uint8_t plain[64];
  const uint8_t aad = 0x11;

  mbedtls_ccm_context ctx;
  mbedtls_ccm_init(&ctx);

  int result = mbedtls_ccm_setkey(
    &ctx, MBEDTLS_CIPHER_ID_AES, bindKey, 128
  );

  if (result == 0) {
    result = mbedtls_ccm_auth_decrypt(
      &ctx,
      length,
      nonce, sizeof(nonce),
      &aad, 1,
      raw + offset,
      plain,
      raw + size - 4, 4
    );
  }

  mbedtls_ccm_free(&ctx);

  if (result != 0) {
    Serial.println("DECRYPT FAILED - check BLE KEY");
    return;
  }

  // [А-Смена] Расшифрованный пакет — датчик точно на связи.
  lastSensorMs = millis();
  sensorHeard = true;

  uint32_t counter =
    uint32_t(raw[4]) |
    (uint32_t(raw[size - 7]) << 8) |
    (uint32_t(raw[size - 6]) << 16) |
    (uint32_t(raw[size - 5]) << 24);

  if (haveCounter && counter == lastCounter) return;

  haveCounter = true;
  lastCounter = counter;

  Serial.println("DECRYPT OK");

  size_t pos = 0;
  while (pos + 3 <= length) {
    uint16_t id = plain[pos] | (uint16_t(plain[pos + 1]) << 8);
    uint8_t len = plain[pos + 2];
    pos += 3;

    if (len == 0 || pos + len > length) break;

    if ((id == 0x0019 || id == 0x1019) && len == 1) {
      switch (plain[pos]) {
        case 0:
          Serial.println("DOOR: OPEN");
          pushEvent(0, counter);  // [А-Смена]
          break;
        case 1:
          Serial.println("DOOR: CLOSED");
          pushEvent(1, counter);  // [А-Смена]
          break;
        case 2:
          Serial.println("DOOR: LEFT OPEN");
          pushEvent(2, counter);  // [А-Смена]
          break;
        case 3:
          Serial.println("SENSOR: RESET");
          pushEvent(3, counter);  // [А-Смена]
          break;
        default:
          Serial.printf("DOOR: UNKNOWN %u\n", plain[pos]);
      }
    } else if ((id == 0x100A || id == 0x4803) && len == 1) {
      Serial.printf("BATTERY: %u %%\n", plain[pos]);
      lastBattery = plain[pos];  // [А-Смена] уходит с сигналом «на связи»
    } else {
      Serial.printf("OTHER EVENT: 0x%04X\n", id);
    }

    pos += len;
  }
}

class SensorScanCallbacks : public NimBLEScanCallbacks {
  void onResult(const NimBLEAdvertisedDevice* device) override {
    String address = device->getAddress().toString().c_str();
    if (!address.equalsIgnoreCase(SENSOR_MAC)) return;

    for (uint8_t i = 0; i < device->getServiceDataCount(); i++) {
      if (device->getServiceDataUUID(i) != NimBLEUUID(uint16_t(0xFE95))) {
        continue;
      }

      auto data = device->getServiceData(i);
      decodeFrame(
        reinterpret_cast<const uint8_t*>(data.data()),
        data.size()
      );
    }
  }
};

SensorScanCallbacks scanCallbacks;

// ─── [А-Смена] Wi-Fi и отправка ──────────────────────────────────────

static WiFiClientSecure tls;
static uint32_t lastWifiTry = 0;
static uint32_t lastHeartbeat = 0;
static uint32_t nextSendAt = 0;
static uint32_t backoffMs = 2000;
static uint32_t lastOkMs = 0;
static bool tokenRejected = false;

void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  uint32_t now = millis();
  if (lastWifiTry != 0 && now - lastWifiTry < 15000) return;
  lastWifiTry = now;
  Serial.println("WIFI: connecting...");
  WiFi.disconnect();
  WiFi.begin(SECRET_WIFI_SSID, SECRET_WIFI_PASS);
}

// Собирает JSON: до 10 событий из начала очереди. Возвращает число взятых событий.
int buildBody(String& body) {
  DoorEvent batch[10];
  int n = 0;
  uint32_t dropped;
  portENTER_CRITICAL(&qMux);
  n = qCount < 10 ? qCount : 10;
  for (int i = 0; i < n; i++) batch[i] = queueBuf[(qHead + i) % QUEUE_CAP];
  dropped = droppedEvents;
  portEXIT_CRITICAL(&qMux);

  uint32_t now = millis();
  body.reserve(160 + n * 110);
  body = "{\"boot\":\"";
  body += bootId;
  body += "\",\"fw\":\"";
  body += FW_VERSION;
  body += "\",\"rssi\":";
  body += String(WiFi.RSSI());
  if (lastBattery >= 0) { body += ",\"battery\":"; body += String(lastBattery); }
  if (sensorHeard) { body += ",\"sensor_age_ms\":"; body += String(now - lastSensorMs); }
  body += ",\"dropped\":";
  body += String(dropped);
  body += ",\"events\":[";
  for (int i = 0; i < n; i++) {
    if (i) body += ",";
    body += "{\"uid\":\"";
    body += bootId;
    body += "-";
    body += String(batch[i].seq);
    body += "\",\"kind\":\"";
    body += KIND_NAMES[batch[i].kind];
    body += "\",\"counter\":";
    body += String(batch[i].counter);
    body += ",\"age_ms\":";
    body += String(now - batch[i].atMs);
    body += "}";
  }
  body += "]}";
  return n;
}

void dropFromQueue(int n) {
  portENTER_CRITICAL(&qMux);
  if (n > qCount) n = qCount;
  qHead = (qHead + n) % QUEUE_CAP;
  qCount -= n;
  portEXIT_CRITICAL(&qMux);
}

void sendIfNeeded() {
  uint32_t now = millis();
  int pending;
  portENTER_CRITICAL(&qMux);
  pending = qCount;
  portEXIT_CRITICAL(&qMux);

  bool hbDue = lastHeartbeat == 0 || now - lastHeartbeat >= HEARTBEAT_MS;
  if (pending == 0 && !hbDue) return;
  if (int32_t(now - nextSendAt) < 0) return;
  if (WiFi.status() != WL_CONNECTED) return;

  String body;
  int n = buildBody(body);

  HTTPClient http;
  http.setTimeout(10000);
  http.setConnectTimeout(8000);
  if (!http.begin(tls, INGEST_URL)) {
    Serial.println("HTTP: begin failed");
    nextSendAt = now + backoffMs;
    backoffMs = backoffMs < 60000 ? backoffMs * 2 : 60000;
    return;
  }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-token", SECRET_DEVICE_TOKEN);
  int code = http.POST(body);
  http.end();

  if (code == 200) {
    dropFromQueue(n);
    lastHeartbeat = millis();
    lastOkMs = lastHeartbeat;
    backoffMs = 2000;
    nextSendAt = 0;
    if (n) Serial.printf("SENT: %d event(s)\n", n);
  } else if (code == 400) {
    // Сервер отклонил данные — повтор не поможет. Убираем пачку, чтобы не застрять.
    Serial.println("SERVER: 400 bad request, batch dropped");
    dropFromQueue(n);
    lastHeartbeat = millis();
  } else if (code == 401) {
    if (!tokenRejected) Serial.println("SERVER: 401 - device token rejected (revoked?)");
    tokenRejected = true;
    nextSendAt = now + 10UL * 60UL * 1000UL;  // токен отозван — пробуем раз в 10 минут
  } else {
    if (code < 0) Serial.printf("HTTP/TLS ERROR %d (%s)\n", code, HTTPClient::errorToString(code).c_str());
    else Serial.printf("SERVER: %d, retry in %lu ms\n", code, (unsigned long)backoffMs);
    nextSendAt = now + backoffMs;
    backoffMs = backoffMs < 60000 ? backoffMs * 2 : 60000;
  }
}

void setup() {
  Serial.begin(115200);
  delay(1000);

  settingsOK = parseMac() && parseKey();

  if (!settingsOK) {
    Serial.println("SETTINGS ERROR: check MAC and 32-character BLE KEY");
    return;
  }

  // [А-Смена] ID загрузки: события после перезагрузки не путаются со старыми.
  snprintf(bootId, sizeof(bootId), "%08lx", (unsigned long)esp_random());

  // [А-Смена] Wi-Fi. Энергосбережение модема не отключаем — оно нужно для совместной работы с BLE.
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  tls.setCACert(ROOT_CAS);
  ensureWifi();

  NimBLEDevice::init("");

  scanner = NimBLEDevice::getScan();
  scanner->setScanCallbacks(&scanCallbacks, true);
  scanner->setActiveScan(false);
  scanner->setInterval(100);
  scanner->setWindow(100);
  scanner->setMaxResults(0);

  scanner->start(0);
  Serial.println("Scanning and decoding...");
}

void loop() {
  if (settingsOK && scanner != nullptr && !scanner->isScanning()) {
    scanner->start(0);
  }

  // [А-Смена]
  if (settingsOK) {
    ensureWifi();
    sendIfNeeded();
    // Долго нет успешной отправки и очередь пуста — перезагрузка как последнее средство.
    int pending;
    portENTER_CRITICAL(&qMux);
    pending = qCount;
    portEXIT_CRITICAL(&qMux);
    if (pending == 0 && lastOkMs != 0 && millis() - lastOkMs > 30UL * 60UL * 1000UL) {
      Serial.println("NO SERVER FOR 30 MIN - restarting");
      delay(200);
      ESP.restart();
    }
  }

  delay(100);
}
