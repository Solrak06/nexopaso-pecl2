#include "outbox.h"
#include <Preferences.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <sys/time.h>
#include "settings.h"
#include "shared.h"

namespace outbox {

static Preferences prefs;
static SemaphoreHandle_t mtx;
static uint8_t head = 0;   // índice del más antiguo
static uint8_t n = 0;      // cuántos hay
static uint32_t boot = 0;

static void slotKey(uint8_t i, char *key) { snprintf(key, 6, "s%u", i); }

// Cabeza y número en una sola escritura de flash (menos tiempo bloqueado)
static void saveIndex() { prefs.putUShort("hn", (uint16_t)head | ((uint16_t)n << 8)); }

void begin(uint32_t bootId) {
  mtx = xSemaphoreCreateMutex();
  boot = bootId;
  prefs.begin("outbox", false);
  uint16_t hn = prefs.getUShort("hn", 0);
  head = (hn & 0xFF) % OUTBOX_CAPACITY;
  n = min<uint8_t>(hn >> 8, OUTBOX_CAPACITY);
  Serial.printf("[cola] %u eventos pendientes de un arranque anterior\n", n);
}

static uint64_t epochMs() {
  struct timeval tv;
  gettimeofday(&tv, nullptr);
  if (tv.tv_sec < 1700000000) return 0;  // sin hora NTP todavía
  return (uint64_t)tv.tv_sec * 1000ULL + tv.tv_usec / 1000;
}

bool push(const char *type, const char *authId, const char *kind, uint32_t createdMs) {
  StoredEvent e{};
  randomHex(e.event_id, 12);
  strlcpy(e.type, type, sizeof(e.type));
  if (authId) strlcpy(e.auth_id, authId, sizeof(e.auth_id));
  if (kind) strlcpy(e.kind, kind, sizeof(e.kind));
  e.boot_id = boot;
  uint32_t now = millis();
  e.created_ms = createdMs ? createdMs : now;
  e.epoch_ms = epochMs();
  if (e.epoch_ms) e.epoch_ms -= (now - e.created_ms);

  bool ok = false;
  xSemaphoreTake(mtx, portMAX_DELAY);
  if (n < OUTBOX_CAPACITY) {
    char key[6];
    slotKey((head + n) % OUTBOX_CAPACITY, key);
    prefs.putBytes(key, &e, sizeof(e));
    n++;
    saveIndex();
    ok = true;
  }
  xSemaphoreGive(mtx);
  Serial.printf("[cola] %s %s (%u pendientes)\n", ok ? "+" : "LLENA, se pierde", type, n);
  return ok;
}

size_t peek(StoredEvent *out, size_t max) {
  xSemaphoreTake(mtx, portMAX_DELAY);
  size_t k = min<size_t>(max, n);
  for (size_t i = 0; i < k; i++) {
    char key[6];
    slotKey((head + i) % OUTBOX_CAPACITY, key);
    if (prefs.getBytes(key, &out[i], sizeof(StoredEvent)) != sizeof(StoredEvent)) {
      memset(&out[i], 0, sizeof(StoredEvent));  // hueco corrupto: se mandará y el servidor lo rechazará
    }
  }
  xSemaphoreGive(mtx);
  return k;
}

void pop(size_t k) {
  xSemaphoreTake(mtx, portMAX_DELAY);
  k = min<size_t>(k, n);
  head = (head + k) % OUTBOX_CAPACITY;
  n -= k;
  saveIndex();
  xSemaphoreGive(mtx);
}

size_t count() { return n; }
bool full() { return n >= OUTBOX_CAPACITY; }
uint32_t bootId() { return boot; }

}  // namespace outbox
