// Tipos compartidos entre el bucle principal (núcleo 1) y la tarea de red (núcleo 0).
// Se pasan por colas de FreeRTOS, así que son structs simples, sin String ni punteros.
#pragma once
#include <Arduino.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>

enum class State : uint8_t {
  ARRANQUE, REPOSO, VALIDANDO, AUTORIZADO, PASANDO, CERRANDO,
  RECHAZADO, SIN_RED, BLOQUEADO, MANTENIMIENTO, EMERGENCIA, ERROR_SENSOR
};
const char *stateName(State s);

enum class Mode : uint8_t { AUTO, BLOQUEADO, MANTENIMIENTO, EMERGENCIA };
const char *modeName(Mode m);
bool parseMode(const char *s, Mode &out);

// Umbrales que manda el servidor (los mismos campos que DeviceConfig en el backend)
struct DeviceConfig {
  Mode mode = Mode::AUTO;
  uint16_t approach_cm = 25;
  uint16_t approach_exit_cm = 35;
  uint16_t pass_window_ms = 5000;
  uint16_t lux_low = 50;
  uint16_t lux_high = 500;
  uint8_t brightness_min = 15;
  uint8_t brightness_max = 100;
  bool buzzer_enabled = true;
  uint16_t beam_stuck_ms = 8000;
};

// ---- main -> red: "valida esta tarjeta"
struct ValidationRequest {
  char request_id[17];
  char uid[32];
};

// ---- red -> main: respuesta del servidor
struct ValidationResponse {
  char request_id[17];
  bool network_error;   // no se pudo hablar con el servidor
  bool allowed;
  char reason[24];
  char auth_id[40];
  uint32_t expires_in_ms;
};

// ---- red -> main: orden recibida de la web
enum class CmdType : uint8_t { OPEN_GATE, CLOSE_GATE, BEEP, IDENTIFY, SET_CONFIG, APPLY_CONFIG, UNKNOWN };
struct Command {
  int32_t id;           // 0 = interna (configuración pedida al arrancar), no lleva ACK
  CmdType type;
  char pattern[8];
  uint32_t cfg_version;
  DeviceConfig cfg;
};

// ---- main -> red: resultado de ejecutar una orden
struct CommandAck {
  int32_t id;
  bool ok;
  char error[72];
  char result[96];      // JSON ya montado, p. ej. {"gate_open":true}
};

// ---- Foto del estado que la tarea de red manda como telemetría
struct Snapshot {
  State state;
  Mode mode;
  float distance_cm;    // NAN si no hay eco
  float lux;            // NAN si el sensor falla
  bool beam_blocked;
  bool gate_open;
  uint8_t gate_angle;
  bool led_green, led_red, led_guide, buzzer;
  uint8_t brightness;
  bool ok_rfid, ok_distance, ok_light;
  uint32_t applied_cfg_version;
};

// Colas y estado compartido (definidos en main.cpp)
extern QueueHandle_t qValReq;    // ValidationRequest, longitud 1
extern QueueHandle_t qValResp;   // ValidationResponse, longitud 1
extern QueueHandle_t qCmd;       // Command, longitud 8
extern QueueHandle_t qAck;       // CommandAck, longitud 8
extern SemaphoreHandle_t snapMutex;
extern Snapshot snapshot;
extern volatile bool forceTelemetry;   // main pide mandar telemetría ya (cambio de estado)
extern volatile bool netOnline;        // la última petición al servidor fue bien
extern volatile uint32_t netLastOkMs;

void randomHex(char *out, size_t nBytes);  // out tiene que tener 2*nBytes+1
