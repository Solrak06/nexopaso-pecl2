#include "sensors.h"
#include <SPI.h>
#include <Wire.h>
#include <MFRC522.h>
#include <BH1750.h>
#include "pins.h"
#include "settings.h"

namespace sensors {

// ================================================================ HC-SR04
static float usSamples[US_MEDIAN_N];
static uint8_t usCount = 0, usIdx = 0;
static uint32_t usLast = 0;
static uint16_t usNoEcho = 0;
static float usValue = NAN;

static float median(float *v, uint8_t n) {
  float t[US_MEDIAN_N];
  memcpy(t, v, n * sizeof(float));
  for (uint8_t i = 1; i < n; i++)  // ordenación por inserción (n = 5)
    for (uint8_t j = i; j > 0 && t[j - 1] > t[j]; j--) std::swap(t[j - 1], t[j]);
  return t[n / 2];
}

static void updateUltrasonic(uint32_t now) {
  if (now - usLast < US_PERIOD_MS) return;
  usLast = now;
  digitalWrite(PIN_US_TRIG, LOW);
  delayMicroseconds(2);
  digitalWrite(PIN_US_TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(PIN_US_TRIG, LOW);
  unsigned long us = pulseIn(PIN_US_ECHO, HIGH, US_TIMEOUT_US);
  if (us == 0) {  // sin eco: no hay nada delante en ~4 m (o el sensor está desconectado)
    if (usNoEcho < 0xFFFF) usNoEcho++;
    if (usNoEcho > 3) usValue = NAN;
    return;
  }
  usNoEcho = 0;
  float cm = us / 58.0f;  // ida y vuelta a 343 m/s
  if (cm < 2.0f || cm > 400.0f) return;  // fuera del rango físico del sensor: se descarta
  usSamples[usIdx] = cm;
  usIdx = (usIdx + 1) % US_MEDIAN_N;
  if (usCount < US_MEDIAN_N) usCount++;
  usValue = median(usSamples, usCount);
}

float distanceCm() { return usValue; }
bool distanceOk() { return usNoEcho < US_FAULT_AFTER; }

// ================================================================ BH1750
static BH1750 light;
static bool lightStarted = false;
static uint8_t lightErrors = 0;
static float luxValue = NAN;
static uint32_t lightLast = 0, lightRetry = 0;

static void updateLight(uint32_t now) {
  if (!lightStarted) {
    if (now - lightRetry > 10000 || lightRetry == 0) {  // reintento cada 10 s
      lightRetry = now;
      lightStarted = light.begin(BH1750::CONTINUOUS_HIGH_RES_MODE);
      if (!lightStarted) lightErrors = LIGHT_FAULT_AFTER;
    }
    return;
  }
  if (now - lightLast < LIGHT_PERIOD_MS) return;
  lightLast = now;
  float l = light.readLightLevel();  // -1 / -2 si falla la lectura I2C
  if (l < 0 || l > 65535) {
    if (++lightErrors >= LIGHT_FAULT_AFTER) {
      luxValue = NAN;
      lightStarted = false;  // se intentará reiniciar
    }
    return;
  }
  lightErrors = 0;
  luxValue = isnan(luxValue) ? l : LIGHT_EMA_ALPHA * l + (1 - LIGHT_EMA_ALPHA) * luxValue;
}

float lux() { return luxValue; }
bool lightOk() { return lightErrors < LIGHT_FAULT_AFTER; }

// ================================================================ Barrera IR
static volatile uint32_t beamEdges = 0;
static bool beamStable = false;
static bool beamRaw = false;
static uint32_t beamRawSince = 0, beamStableSince = 0;

static void IRAM_ATTR onBeamEdge() { beamEdges++; }  // cuenta flancos (diagnóstico)

static int8_t beamForced = -1;      // simulación por consola
static uint32_t beamForcedUntil = 0;

void forceBeam(int8_t v, uint32_t ms) {
  beamForced = v;
  beamForcedUntil = ms ? millis() + ms : 0;
}

static bool readBeamRaw() {
  if (beamForced >= 0) return beamForced == 1;
  int v = digitalRead(PIN_BEAM);
  return BEAM_ACTIVE_LOW ? v == LOW : v == HIGH;
}

static void updateBeam(uint32_t now) {
  if (beamForcedUntil && (int32_t)(now - beamForcedUntil) >= 0) {
    beamForced = -1;
    beamForcedUntil = 0;
  }
  bool r = readBeamRaw();
  if (r != beamRaw) {
    beamRaw = r;
    beamRawSince = now;
  }
  // Solo aceptamos el cambio si se mantiene BEAM_DEBOUNCE_MS (filtra rebotes y reflejos)
  if (beamRaw != beamStable && now - beamRawSince >= BEAM_DEBOUNCE_MS) {
    beamStable = beamRaw;
    beamStableSince = now;
  }
}

void pollBeam(uint32_t now) { updateBeam(now); }

bool beamBlocked() { return beamStable; }
uint32_t beamChangedAt() { return beamStableSince; }
bool beamOk() { return true; }  // con un solo receptor no podemos distinguir "cortado" de "roto"

// ================================================================ RC522
static MFRC522 rfid(PIN_RFID_SS, PIN_RFID_RST);
static bool rfidHealthy = false;
static uint32_t rfidLastPoll = 0, rfidLastHealth = 0;
static char lastUid[32] = "";
static uint32_t lastUidAt = 0;
static char injected[32] = "";
static bool rfidSimulated = false;  // se activa al inyectar una tarjeta por consola

void injectCard(const char *uid) {
  strlcpy(injected, uid, sizeof(injected));
  rfidSimulated = true;
}

// Los RC522 clónicos (sobre todo el "MINI") dejan de ver tarjetas nuevas tras una lectura aunque el chip
// sigue contestando: se reinician tras cada lectura y cada RFID_HEALTH_MS si no ha habido ninguna.
static void rfidReset() {
  rfid.PCD_Init();
}

static bool rfidCheck() {
  byte v = rfid.PCD_ReadRegister(MFRC522::VersionReg);
  // 0x91/0x92 son los originales; los clones dan 0x88, 0x12, 0xB2… Solo 0x00/0xFF indican que no responde.
  return v != 0x00 && v != 0xFF;
}

static void updateRfidHealth(uint32_t now) {
  if (now - rfidLastHealth < RFID_HEALTH_MS) return;
  rfidLastHealth = now;
  if (now - lastUidAt > RFID_HEALTH_MS) rfidReset();  // por si se ha quedado "sordo"
  rfidHealthy = rfidCheck();
  if (!rfidHealthy) {  // a veces el RC522 se cuelga: lo reiniciamos
    rfidReset();
    rfidHealthy = rfidCheck();
  }
}

bool rfidOk() { return rfidHealthy || rfidSimulated; }

bool readCard(char *uid, size_t len, uint32_t now) {
  if (injected[0]) {
    strlcpy(uid, injected, len);
    injected[0] = '\0';
    return true;
  }
  if (!rfidHealthy || now - rfidLastPoll < RFID_POLL_MS) return false;
  rfidLastPoll = now;
  bool present = rfid.PICC_IsNewCardPresent();
  updateBeam(millis());  // esta llamada tarda ~25 ms sin tarjeta
  if (!present) return false;
  if (!rfid.PICC_ReadCardSerial()) {
    Serial.println("[rfid] tarjeta detectada pero no se ha podido leer el UID");
    return false;
  }

  char buf[32];
  size_t p = 0;
  for (byte i = 0; i < rfid.uid.size && p + 3 < sizeof(buf); i++) {
    p += snprintf(buf + p, sizeof(buf) - p, i ? ":%02X" : "%02X", rfid.uid.uidByte[i]);
  }
  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();
  rfidReset();

  // Si se deja la tarjeta encima no se vuelve a validar cada 100 ms
  if (!strcmp(buf, lastUid) && now - lastUidAt < RFID_SAME_CARD_MS) {
    lastUidAt = now;
    return false;
  }
  strlcpy(lastUid, buf, sizeof(lastUid));
  lastUidAt = now;
  strlcpy(uid, buf, len);
  return true;
}

// ================================================================
void begin() {
  pinMode(PIN_US_TRIG, OUTPUT);
  pinMode(PIN_US_ECHO, INPUT);
  pinMode(PIN_BEAM, INPUT);  // sin pull-up: el receptor lleva su propia resistencia de 100k a GND
  attachInterrupt(digitalPinToInterrupt(PIN_BEAM), onBeamEdge, CHANGE);
  beamRaw = beamStable = readBeamRaw();

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  updateLight(millis());

  SPI.begin(PIN_SPI_SCK, PIN_SPI_MISO, PIN_SPI_MOSI, PIN_RFID_SS);
  rfidReset();
  delay(50);
  rfidHealthy = rfidCheck();
  Serial.printf("[sensores] RC522 %s, BH1750 %s, haz %s\n", rfidHealthy ? "OK" : "NO RESPONDE",
                lightStarted ? "OK" : "NO RESPONDE", beamStable ? "CORTADO" : "libre");
}

void update(uint32_t now) {
  updateBeam(now);
  updateUltrasonic(now);
  updateBeam(now);  // otra vez: pulseIn puede haber tardado hasta 25 ms
  updateLight(now);
  updateRfidHealth(now);
}

}  // namespace sensors
