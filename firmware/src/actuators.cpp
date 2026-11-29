#include "actuators.h"
#include <ESP32Servo.h>
#include "pins.h"
#include "settings.h"

namespace actuators {

// ================================================================ Servo
static Servo servo;
static int currentDeg = SERVO_CLOSED_DEG;
static int targetDeg = SERVO_CLOSED_DEG;
static uint32_t lastStep = 0;

void openGate() { targetDeg = SERVO_OPEN_DEG; }
void closeGate() { targetDeg = SERVO_CLOSED_DEG; }
bool gateOpen() { return targetDeg == SERVO_OPEN_DEG; }
bool gateMoving() { return currentDeg != targetDeg; }
uint8_t gateAngle() { return (uint8_t)currentDeg; }

static void updateServo(uint32_t now) {
  if (currentDeg == targetDeg || now - lastStep < SERVO_STEP_MS) return;
  lastStep = now;
  // Movimiento suave en pasos pequeños: menos tirón y menos pico de corriente en la fuente
  if (currentDeg < targetDeg) currentDeg = min(currentDeg + SERVO_STEP_DEG, targetDeg);
  else currentDeg = max(currentDeg - SERVO_STEP_DEG, targetDeg);
  servo.write(currentDeg);
}

// ================================================================ LEDs
// Usamos ESP32PWM (de la misma librería que el servo) para que no se pisen los canales LEDC.
static ESP32PWM pwmGreen, pwmRed, pwmGuide;
static bool onGreen = false, onRed = false, onGuide = false;
static uint8_t bright = 60;

static void applyLeds() {
  float duty = bright / 100.0f;
  pwmGreen.writeScaled(onGreen ? duty : 0);
  pwmRed.writeScaled(onRed ? duty : 0);
  pwmGuide.writeScaled(onGuide ? duty : 0);
}

void setLeds(bool green, bool red, bool guide) {
  if (green == onGreen && red == onRed && guide == onGuide) return;
  onGreen = green;
  onRed = red;
  onGuide = guide;
  applyLeds();
}

void setBrightness(uint8_t percent) {
  percent = constrain(percent, 0, 100);
  if (percent == bright) return;
  bright = percent;
  applyLeds();
}

uint8_t brightness() { return bright; }
bool ledGreen() { return onGreen; }
bool ledRed() { return onRed; }
bool ledGuide() { return onGuide; }

// ================================================================ Zumbador (activo)
// Un patrón es una lista de duraciones: encendido, apagado, encendido…
static const uint16_t PAT_OK[] = {120};
static const uint16_t PAT_ERROR[] = {150, 100, 150};
static const uint16_t PAT_AVISO[] = {300};
static const uint16_t *pat = nullptr;
static uint8_t patLen = 0, patIdx = 0;
static uint32_t patStepAt = 0;
static bool buzz = false;

static void buzzerWrite(bool on) {
  buzz = on;
  digitalWrite(PIN_BUZZER, (on == (bool)BUZZER_ACTIVE_HIGH) ? HIGH : LOW);
}

void beep(Beep p) {
  switch (p) {
    case Beep::OK: pat = PAT_OK; patLen = 1; break;
    case Beep::ERROR: pat = PAT_ERROR; patLen = 3; break;
    case Beep::AVISO: pat = PAT_AVISO; patLen = 1; break;
  }
  patIdx = 0;
  patStepAt = millis();
  buzzerWrite(true);
}

bool buzzerOn() { return buzz; }

static void updateBuzzer(uint32_t now) {
  if (!pat) return;
  if (now - patStepAt < pat[patIdx]) return;
  patStepAt = now;
  patIdx++;
  if (patIdx >= patLen) {
    pat = nullptr;
    buzzerWrite(false);
    return;
  }
  buzzerWrite(patIdx % 2 == 0);  // índices pares = sonar, impares = silencio
}

// ================================================================
void begin() {
  ESP32PWM::allocateTimer(0);
  ESP32PWM::allocateTimer(1);
  servo.setPeriodHertz(50);
  servo.attach(PIN_SERVO, 500, 2400);
  servo.write(currentDeg);

  pwmGreen.attachPin(PIN_LED_GREEN, 5000, 10);
  pwmRed.attachPin(PIN_LED_RED, 5000, 10);
  pwmGuide.attachPin(PIN_LED_GUIDE, 5000, 10);
  applyLeds();

  pinMode(PIN_BUZZER, OUTPUT);
  buzzerWrite(false);
}

void update(uint32_t now) {
  updateServo(now);
  updateBuzzer(now);
}

}  // namespace actuators
