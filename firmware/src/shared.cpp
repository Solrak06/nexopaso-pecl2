#include "shared.h"
#include <esp_random.h>

const char *stateName(State s) {
  switch (s) {
    case State::ARRANQUE: return "ARRANQUE";
    case State::REPOSO: return "REPOSO";
    case State::VALIDANDO: return "VALIDANDO";
    case State::AUTORIZADO: return "AUTORIZADO";
    case State::PASANDO: return "PASANDO";
    case State::CERRANDO: return "CERRANDO";
    case State::RECHAZADO: return "RECHAZADO";
    case State::SIN_RED: return "SIN_RED";
    case State::BLOQUEADO: return "BLOQUEADO";
    case State::MANTENIMIENTO: return "MANTENIMIENTO";
    case State::EMERGENCIA: return "EMERGENCIA";
    case State::ERROR_SENSOR: return "ERROR";
  }
  return "ERROR";
}

const char *modeName(Mode m) {
  switch (m) {
    case Mode::AUTO: return "auto";
    case Mode::BLOQUEADO: return "bloqueado";
    case Mode::MANTENIMIENTO: return "mantenimiento";
    case Mode::EMERGENCIA: return "emergencia";
  }
  return "auto";
}

bool parseMode(const char *s, Mode &out) {
  if (!s) return false;
  if (!strcmp(s, "auto")) out = Mode::AUTO;
  else if (!strcmp(s, "bloqueado")) out = Mode::BLOQUEADO;
  else if (!strcmp(s, "mantenimiento")) out = Mode::MANTENIMIENTO;
  else if (!strcmp(s, "emergencia")) out = Mode::EMERGENCIA;
  else return false;
  return true;
}

void randomHex(char *out, size_t nBytes) {
  static const char *H = "0123456789abcdef";
  for (size_t i = 0; i < nBytes; i++) {
    uint8_t b = esp_random() & 0xFF;
    out[2 * i] = H[b >> 4];
    out[2 * i + 1] = H[b & 0x0F];
  }
  out[2 * nBytes] = '\0';
}
