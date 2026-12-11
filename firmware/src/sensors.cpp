#include "sensors.h"
#include <SPI.h>
#include <MFRC522.h>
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

// ================================================================ LDR (fotorresistencia)
// Divisor 3,3 V -> LDR -> GPIO 36 -> 10 kΩ -> GND: con más luz baja la resistencia de la LDR y sube la tensión.
// Día/noche: dos umbrales con histéresis + antirrebote (una sombra de alguien que pasa no cambia nada).
// Lux: estimación con la curva típica de la LDR (R = R10 · (lux/10)^-γ). Vale para el brillo y la gráfica,
// no es una medida calibrada.
static float lightMvValue = NAN;
static float luxValue = NAN;
static bool darkStable = false, darkRaw = false;
static uint32_t darkRawSince = 0, lightLast = 0;

static float readLightMv() {
  uint32_t mv = 0;
  for (int i = 0; i < 8; i++) mv += analogReadMilliVolts(PIN_LIGHT);
  return mv / 8.0f;
}

static float mvToLux(float mv) {
  if (mv < 5) return 0;          // LDR casi abierta: oscuridad total (o desconectada)
  if (mv > 3290) return 100000;  // LDR casi en corto: muchísima luz
  float rLdr = LIGHT_DIVIDER_OHMS * (3300.0f - mv) / mv;
  return 10.0f * powf(LDR_R10_OHMS / rLdr, 1.0f / LDR_GAMMA);
}

static void updateLight(uint32_t now) {
  if (lightLast && now - lightLast < LIGHT_PERIOD_MS) return;
  lightLast = now;
  float mv = readLightMv();
  lightMvValue = isnan(lightMvValue) ? mv : LIGHT_EMA_ALPHA * mv + (1 - LIGHT_EMA_ALPHA) * lightMvValue;
  luxValue = mvToLux(lightMvValue);

  bool r = darkRaw;
  if (lightMvValue < LIGHT_DARK_BELOW_MV) r = true;
  else if (lightMvValue > LIGHT_DAY_ABOVE_MV) r = false;
  if (r != darkRaw) {
    darkRaw = r;
    darkRawSince = now;
  }
  if (darkRaw != darkStable && now - darkRawSince >= LIGHT_DEBOUNCE_MS) {
    darkStable = darkRaw;
    Serial.printf("[luz] %s (%.0f mV, ~%.0f lux)\n", darkStable ? "NOCHE / poca luz" : "día", lightMvValue, luxValue);
  }
}

bool isDark() { return darkStable; }
float lightMv() { return lightMvValue; }
float lux() { return luxValue; }
// Si la LDR se suelta la tensión cae a 0 y se interpreta como noche: la luz guía queda encendida (lado seguro)
bool lightOk() { return true; }

// ================================================================ Barrera IR
static bool beamStable = false;
static int beamAdcLast = -1;        // última lectura del ADC (diagnóstico)
static bool beamRaw = false;
static uint32_t beamRawSince = 0, beamStableSince = 0;

static int8_t beamForced = -1;      // simulación por consola
static uint32_t beamForcedUntil = 0;

void forceBeam(int8_t v, uint32_t ms) {
  beamForced = v;
  beamForcedUntil = ms ? millis() + ms : 0;
}

static bool readBeamRaw() {
  if (beamForced >= 0) return beamForced == 1;
  // El receptor tiene 1 MΩ a GND: fuente de alta impedancia y ruidosa. Promediamos 4 muestras.
  int v = 0;
  for (int i = 0; i < 4; i++) v += analogRead(PIN_BEAM);
  v /= 4;
  beamAdcLast = v;
  if (v < BEAM_ADC_BLOCKED_BELOW) return true;   // cortado
  if (v > BEAM_ADC_FREE_ABOVE) return false;     // libre
  return beamRaw;                                // zona intermedia: mantiene el estado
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
int beamAdc() { return beamAdcLast; }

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
  pinMode(PIN_BEAM, INPUT);  // sin pull-up: el receptor lleva su propia resistencia de 1 MΩ a GND
  analogSetPinAttenuation(PIN_BEAM, ADC_11db);  // rango completo 0-3,3 V
  beamRaw = beamStable = readBeamRaw();

  analogSetPinAttenuation(PIN_LIGHT, ADC_11db);  // rango completo 0-3,3 V
  updateLight(millis());
  darkRaw = darkStable = lightMvValue < LIGHT_DARK_BELOW_MV;
  darkRawSince = millis();

  SPI.begin(PIN_SPI_SCK, PIN_SPI_MISO, PIN_SPI_MOSI, PIN_RFID_SS);
  rfidReset();
  delay(50);
  rfidHealthy = rfidCheck();
  Serial.printf("[sensores] RC522 %s, luz %s (%.0f mV), haz %s (ADC %d)\n", rfidHealthy ? "OK" : "NO RESPONDE",
                darkStable ? "NOCHE" : "día", lightMvValue, beamStable ? "CORTADO" : "libre", beamAdcLast);
}

void update(uint32_t now) {
  updateBeam(now);
  updateUltrasonic(now);
  updateBeam(now);  // otra vez: pulseIn puede haber tardado hasta 25 ms
  updateLight(now);
  updateRfidHealth(now);
}

}  // namespace sensors
