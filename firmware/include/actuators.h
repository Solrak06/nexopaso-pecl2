// Control de actuadores: servo de la barrera, LEDs con brillo (PWM) y zumbador.
// Todo es no bloqueante: se piden cosas y update() las va haciendo.
#pragma once
#include <Arduino.h>

namespace actuators {

enum class Beep : uint8_t { OK, ERROR, AVISO };

void begin();
void update(uint32_t now);

void openGate();
void closeGate();
bool gateOpen();         // posición pedida (abierta/cerrada)
bool gateMoving();
uint8_t gateAngle();     // ángulo actual del servo

void setLeds(bool green, bool red, bool guide);
void setBrightness(uint8_t percent);
uint8_t brightness();
bool ledGreen();
bool ledRed();
bool ledGuide();

void beep(Beep pattern);
bool buzzerOn();

}  // namespace actuators
