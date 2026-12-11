// Lectura y filtrado de los sensores. Ninguna función bloquea más de ~25 ms.
#pragma once
#include <Arduino.h>

namespace sensors {

void begin();
void update(uint32_t now);  // llamar en cada vuelta del loop

// ---- Distancia (HC-SR04)
float distanceCm();          // mediana filtrada; NAN si no hay eco
bool distanceOk();           // false si lleva mucho tiempo sin eco (posible cable suelto)

// ---- Luz (LDR en divisor, analógica)
bool isDark();               // true si es de noche / hay poca luz (histéresis + antirrebote)
float lightMv();             // tensión filtrada en el pin de la LDR (para calibrar umbrales)
float lux();                 // lux aproximados a partir de la curva típica de la LDR
bool lightOk();

// ---- Barrera IR de paso
bool beamBlocked();          // estado sin rebotes
uint32_t beamChangedAt();    // millis() del último cambio estable
bool beamOk();
int beamAdc();               // última lectura cruda del ADC (0-4095), para calibrar umbrales
void pollBeam(uint32_t now);  // vuelve a muestrear el haz (llamar tras operaciones que tardan)

// ---- Lector RFID (RC522)
bool rfidOk();
// Devuelve true si hay una tarjeta NUEVA (no la misma de hace un momento) y deja su UID en uid ("DE:AD:BE:EF")
bool readCard(char *uid, size_t len, uint32_t now);

// ---- Pruebas sin hardware (desde el monitor serie, ver main.cpp)
void injectCard(const char *uid);           // como si se acercara esa tarjeta
void forceBeam(int8_t v, uint32_t ms = 0);  // -1 sensor real, 0 libre, 1 cortado (ms > 0: solo ese tiempo)

}  // namespace sensors
