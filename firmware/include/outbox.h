// Cola de eventos pendientes de mandar al servidor, guardada en la flash (NVS).
// Si se va la red o se reinicia el ESP32, los eventos no se pierden (RF14).
// Es segura entre hilos: la usa el bucle principal (mete) y la tarea de red (saca).
#pragma once
#include <Arduino.h>

struct StoredEvent {
  char event_id[25];
  char type[12];       // ENTRADA, CANCELADA, INCIDENCIA, PASO_LIBRE, REINICIO
  char auth_id[40];
  char kind[24];       // para INCIDENCIA: PASO_SIN_AUTORIZACION, HAZ_BLOQUEADO, SENSOR_FALLO…
  uint32_t boot_id;    // arranque en el que se creó (para saber si created_ms sigue valiendo)
  uint32_t created_ms; // millis() al crearlo
  uint64_t epoch_ms;   // hora real si había NTP, 0 si no
};

namespace outbox {

void begin(uint32_t bootId);
// createdMs: millis() en que ocurrió de verdad (0 = ahora)
bool push(const char *type, const char *authId = nullptr, const char *kind = nullptr, uint32_t createdMs = 0);
size_t peek(StoredEvent *out, size_t max);  // copia los más antiguos sin quitarlos
void pop(size_t n);                          // quita los n más antiguos (ya confirmados)
size_t count();
bool full();
uint32_t bootId();

}  // namespace outbox
