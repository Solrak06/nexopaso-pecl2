// ============================================================================
//  NexoPaso — firmware del torno (ESP32)
//  PECL2 · Computación Ubicua · Universidad de Alcalá · 2026/27
//
//  Núcleo 1 (este fichero, loop()): sensores, máquina de estados y actuadores.
//  Núcleo 0 (net.cpp): Wi-Fi y todas las peticiones HTTP al servidor.
//  Se comunican por colas de FreeRTOS, así una petición lenta nunca deja
//  sin leer la barrera IR mientras alguien está cruzando.
// ============================================================================

#include <Arduino.h>
#include <Preferences.h>
#include "pins.h"
#include "settings.h"
#include "secrets.h"
#include "shared.h"
#include "sensors.h"
#include "actuators.h"
#include "outbox.h"
#include "net.h"
#include "beacon.h"

using actuators::Beep;

// ---------------------------------------------------------------- compartido con la tarea de red
QueueHandle_t qValReq, qValResp, qCmd, qAck;
SemaphoreHandle_t snapMutex;
Snapshot snapshot{};
volatile bool forceTelemetry = true;
volatile bool netOnline = false;
volatile uint32_t netLastOkMs = 0;

// ---------------------------------------------------------------- estado del torno
static DeviceConfig cfg;              // valores por defecto hasta que llegue la del servidor
static uint32_t cfgVersion = 0;
static bool cfgReceived = false;

static State state = State::ARRANQUE;
static uint32_t stateSince = 0;

static char authId[40] = "";          // autorización de paso en curso
static uint32_t passDeadline = 0;     // hasta cuándo puede cruzar
static char pendingRequest[17] = "";  // request_id de la validación que esperamos
static uint32_t validateStartedAt = 0;

static bool someoneNear = false;
static bool unauthReported = false;   // incidencia de "paso sin validar" ya apuntada para este corte
static bool stuckReported = false;    // incidencia de "haz bloqueado" ya apuntada
static bool rfidFaultReported = false;
static uint32_t identifyUntil = 0;
static bool identifying = false;      // orden "identify" en curso
static bool pendingTelemetry = true;  // se pasa a forceTelemetry DESPUÉS de actualizar la foto
static uint32_t passStartedAt = 0;    // cuándo empezó a cruzar (hora del evento ENTRADA)

// Últimas órdenes ejecutadas: si el servidor reentrega una (porque se perdió el ACK),
// se contesta lo mismo sin volver a ejecutarla.
static CommandAck ackCache[16];
static uint8_t ackCacheNext = 0;

// ============================================================================
static void setState(State s) {
  if (s == state) return;
  Serial.printf("[estado] %s -> %s\n", stateName(state), stateName(s));
  state = s;
  stateSince = millis();
  pendingTelemetry = true;  // que la web se entere al momento (tras actualizar la foto)
}

// Pitido que respeta la configuración (la orden "beep" de la web llama a actuators::beep directamente)
static void sound(Beep b) {
  if (cfg.buzzer_enabled) actuators::beep(b);
}

static bool midPass() {
  return state == State::VALIDANDO || state == State::AUTORIZADO || state == State::PASANDO ||
         state == State::CERRANDO;
}

// Vuelve al estado de reposo que toque según el modo.
static void enterIdle() {
  authId[0] = '\0';
  pendingRequest[0] = '\0';
  // Nunca se baja la barrera encima de alguien: si el haz está cortado, esperamos en CERRANDO
  if (cfg.mode != Mode::EMERGENCIA && actuators::gateOpen() && sensors::beamBlocked()) {
    setState(State::CERRANDO);
    return;
  }
  switch (cfg.mode) {
    case Mode::BLOQUEADO:
      actuators::closeGate();
      setState(State::BLOQUEADO);
      break;
    case Mode::MANTENIMIENTO:
      setState(State::MANTENIMIENTO);  // la barrera se queda como esté; se mueve desde la web
      break;
    case Mode::EMERGENCIA:
      actuators::openGate();
      setState(State::EMERGENCIA);
      break;
    case Mode::AUTO:
      actuators::closeGate();
      setState(sensors::rfidOk() ? State::REPOSO : State::ERROR_SENSOR);
      break;
  }
}

// Configuración nueva (orden de la web o pedida al arrancar)
static bool applyConfig(const DeviceConfig &c, uint32_t version) {
  Mode old = cfg.mode;
  bool first = !cfgReceived;
  cfg = c;
  cfgVersion = version;
  cfgReceived = true;
  Serial.printf("[config] v%u, modo %s\n", (unsigned)version, modeName(cfg.mode));
  bool deferred = false;
  if (first || cfg.mode != old) {
    if (cfg.mode == Mode::EMERGENCIA) {
      // La emergencia no espera a nada: se abre ya. Pero lo que estaba pasando queda apuntado.
      if (state == State::PASANDO) outbox::push("ENTRADA", authId, nullptr, passStartedAt);
      else if (state == State::AUTORIZADO) outbox::push("CANCELADA", authId);
      actuators::openGate();
      authId[0] = '\0';
      setState(State::EMERGENCIA);
    } else if (midPass()) {
      deferred = true;  // no se corta un paso a medias; se aplica al volver a reposo
      Serial.println("[config] el cambio de modo se aplicará al terminar el paso en curso");
    } else if (state != State::SIN_RED || first) {
      enterIdle();
    }
  }
  return deferred;
}

// ---------------------------------------------------------------- órdenes de la web
static void sendAck(const CommandAck &a) {
  ackCache[ackCacheNext] = a;
  ackCacheNext = (ackCacheNext + 1) % 16;
  xQueueSend(qAck, &a, 0);
}

static void handleCommand(const Command &c) {
  if (c.type == CmdType::APPLY_CONFIG) {  // interna, sin ACK
    if (c.cfg_version != cfgVersion || !cfgReceived) applyConfig(c.cfg, c.cfg_version);
    return;
  }
  for (const CommandAck &a : ackCache) {
    if (a.id == c.id && c.id > 0) {  // ya ejecutada: solo reconfirmar
      xQueueSend(qAck, &a, 0);
      return;
    }
  }

  CommandAck a{};
  a.id = c.id;
  switch (c.type) {
    case CmdType::SET_CONFIG: {
      if (cfgReceived && c.cfg_version < cfgVersion) {  // llegó tarde: ya tenemos una más nueva
        a.ok = true;
        snprintf(a.result, sizeof(a.result), "{\"ignored\":\"version antigua\",\"current\":%u}", (unsigned)cfgVersion);
        break;
      }
      bool deferred = applyConfig(c.cfg, c.cfg_version);
      a.ok = true;
      snprintf(a.result, sizeof(a.result), "{\"version\":%u,\"mode\":\"%s\",\"state\":\"%s\",\"deferred\":%s}",
               (unsigned)c.cfg_version, modeName(cfg.mode), stateName(state), deferred ? "true" : "false");
      break;
    }
    case CmdType::OPEN_GATE:
    case CmdType::CLOSE_GATE: {
      // Doble comprobación: el servidor ya lo mira, pero el que mueve el servo es el ESP32
      bool open = c.type == CmdType::OPEN_GATE;
      if (cfg.mode != Mode::MANTENIMIENTO) {
        strlcpy(a.error, "solo se mueve a mano en modo mantenimiento", sizeof(a.error));
      } else if (!open && sensors::beamBlocked()) {
        strlcpy(a.error, "hay algo cortando el haz, no cierro", sizeof(a.error));
      } else {
        open ? actuators::openGate() : actuators::closeGate();
        pendingTelemetry = true;
        a.ok = true;
        snprintf(a.result, sizeof(a.result), "{\"gate_open\":%s}", open ? "true" : "false");
      }
      break;
    }
    case CmdType::BEEP: {
      if (!cfg.buzzer_enabled) {
        strlcpy(a.error, "el zumbador está desactivado en la configuración", sizeof(a.error));
        break;
      }
      Beep b = !strcmp(c.pattern, "ok") ? Beep::OK : !strcmp(c.pattern, "error") ? Beep::ERROR : Beep::AVISO;
      actuators::beep(b);
      a.ok = true;
      snprintf(a.result, sizeof(a.result), "{\"pattern\":\"%s\"}", c.pattern);
      break;
    }
    case CmdType::IDENTIFY:
      identifyUntil = millis() + IDENTIFY_MS;
      identifying = true;
      a.ok = true;
      snprintf(a.result, sizeof(a.result), "{\"blink_ms\":%d}", IDENTIFY_MS);
      break;
    default:
      strlcpy(a.error, "orden desconocida", sizeof(a.error));
  }
  Serial.printf("[orden] #%d -> %s %s\n", (int)a.id, a.ok ? "OK" : "RECHAZADA", a.ok ? a.result : a.error);
  sendAck(a);
}

// ---------------------------------------------------------------- consola serie (pruebas y calibración)
//   t DE:AD:BE:EF   -> como si se acercara esa tarjeta
//   p               -> alguien cruza (haz cortado 600 ms)
//   b               -> haz cortado fijo / sensor real (alterna)
//   s               -> estado (con la lectura cruda del haz y de la LDR)
//   a               -> calibrar la barrera IR: 20 lecturas del ADC en 2 s
//   l               -> calibrar la LDR: 20 lecturas en mV / lux aprox. en 2 s
static void serialConsole() {
  static char line[48];
  static uint8_t len = 0;
  while (Serial.available()) {
    char ch = Serial.read();
    if (ch != '\n' && ch != '\r') {
      if (len < sizeof(line) - 1) line[len++] = ch;
      continue;
    }
    if (!len) continue;
    line[len] = '\0';
    len = 0;
    static bool beamHeld = false;
    if (line[0] == 't' && line[1] == ' ') {
      sensors::injectCard(line + 2);
      Serial.printf("[consola] tarjeta %s\n", line + 2);
    } else if (!strcmp(line, "p")) {
      sensors::forceBeam(1, 600);
      Serial.println("[consola] cruzando…");
    } else if (!strcmp(line, "b")) {
      beamHeld = !beamHeld;
      sensors::forceBeam(beamHeld ? 1 : -1);
      Serial.printf("[consola] haz %s\n", beamHeld ? "CORTADO fijo" : "real");
    } else if (!strcmp(line, "s")) {
      Serial.printf("[consola] estado %s, modo %s, cfg v%u, red %s, cola %u, dist %.1f cm, luz %s (%.0f mV, ~%.0f lux), haz %s (ADC %d)\n",
                    stateName(state), modeName(cfg.mode), (unsigned)cfgVersion, netOnline ? "OK" : "NO",
                    (unsigned)outbox::count(), sensors::distanceCm(), sensors::isDark() ? "NOCHE" : "día", sensors::lightMv(), sensors::lux(),
                    sensors::beamBlocked() ? "cortado" : "libre", sensors::beamAdc());
    } else if (!strcmp(line, "a")) {
      // Calibración: 20 lecturas del haz en 2 s. Prueba con el haz libre y luego tapándolo.
      for (int i = 0; i < 20; i++) {
        sensors::pollBeam(millis());
        Serial.printf("[consola] haz ADC %4d -> %s\n", sensors::beamAdc(), sensors::beamBlocked() ? "cortado" : "libre");
        delay(100);
      }
    } else if (!strcmp(line, "l")) {
      // Calibración de la LDR: 20 lecturas en 2 s. Prueba con luz normal y luego tapándola.
      for (int i = 0; i < 20; i++) {
        sensors::update(millis());
        Serial.printf("[consola] luz %4.0f mV (~%.0f lux) -> %s\n", sensors::lightMv(), sensors::lux(),
                      sensors::isDark() ? "NOCHE" : "día");
        delay(100);
      }
    } else {
      Serial.println("[consola] órdenes: t <uid> | p | b | s | a | l");
    }
  }
}

// ============================================================================
void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.printf("\n=== NexoPaso torno %s · firmware %s ===\n", DEVICE_ID, FW_VERSION);

  qValReq = xQueueCreate(1, sizeof(ValidationRequest));
  qValResp = xQueueCreate(1, sizeof(ValidationResponse));
  qCmd = xQueueCreate(8, sizeof(Command));
  qAck = xQueueCreate(8, sizeof(CommandAck));
  snapMutex = xSemaphoreCreateMutex();

  // Contador de arranques: sirve para saber si la hora relativa de un evento guardado sigue valiendo
  Preferences sys;
  sys.begin("sys", false);
  uint32_t boot = sys.getUInt("boot", 0) + 1;
  sys.putUInt("boot", boot);
  sys.end();

  outbox::begin(boot);
  actuators::begin();
  sensors::begin();
  beacon::begin(STATION_ID);
  outbox::push("REINICIO");
  net::begin();
  stateSince = millis();
}

void loop() {
  const uint32_t now = millis();
  sensors::update(now);
  actuators::update(now);
  serialConsole();

  // ---- Proximidad con histéresis (no parpadea si alguien está justo en el umbral)
  float d = sensors::distanceCm();
  if (!someoneNear && !isnan(d) && d < cfg.approach_cm) someoneNear = true;
  else if (someoneNear && (isnan(d) || d > cfg.approach_exit_cm)) someoneNear = false;

  // ---- Brillo según la luz: lineal entre lux_low (brillo mínimo) y lux_high (máximo)
  float lx = sensors::lux();
  uint8_t bright = LIGHT_DEFAULT_BRIGHT;
  if (!isnan(lx)) {
    float f = (lx - cfg.lux_low) / float(max<int>(cfg.lux_high - cfg.lux_low, 1));
    f = constrain(f, 0.0f, 1.0f);
    bright = cfg.brightness_min + f * (cfg.brightness_max - cfg.brightness_min);
  }
  actuators::setBrightness(bright);

  // ---- Haz IR
  const bool beam = sensors::beamBlocked();
  const uint32_t beamFor = beam ? now - sensors::beamChangedAt() : 0;
  if (!beam) {
    unauthReported = false;
    stuckReported = false;
  }

  // ---- Tarjeta
  char uid[32];
  const bool card = sensors::readCard(uid, sizeof(uid), now);
  sensors::pollBeam(millis());  // el RC522 puede tardar ~25 ms: no perdemos un corte corto
  if (card) Serial.printf("[rfid] tarjeta %s\n", uid);

  // ---- Órdenes que han llegado de la web
  Command cmd;
  while (xQueueReceive(qCmd, &cmd, 0) == pdTRUE) handleCommand(cmd);

  // ======================================================== máquina de estados
  switch (state) {
    case State::ARRANQUE:
      if (cfgReceived) enterIdle();
      else if (now - stateSince > BOOT_NET_WAIT_MS) setState(State::SIN_RED);
      break;

    case State::REPOSO: {
      if (!sensors::rfidOk()) {
        if (!rfidFaultReported) outbox::push("INCIDENCIA", nullptr, "SENSOR_FALLO");
        rfidFaultReported = true;
        setState(State::ERROR_SENSOR);
        break;
      }
      if (!netOnline && now - netLastOkMs > NET_LOST_AFTER_MS) {
        setState(State::SIN_RED);
        break;
      }
      if (card) {
        if (outbox::full()) {  // antes que perder eventos ya ocurridos, no dejamos pasar a nadie más
          sound(Beep::ERROR);
          setState(State::RECHAZADO);
          break;
        }
        ValidationRequest r{};
        randomHex(r.request_id, 8);
        strlcpy(r.uid, uid, sizeof(r.uid));
        strlcpy(pendingRequest, r.request_id, sizeof(pendingRequest));
        xQueueReset(qValResp);
        xQueueOverwrite(qValReq, &r);
        validateStartedAt = now;
        setState(State::VALIDANDO);
        break;
      }
      // Alguien cruza sin haber validado
      if (beam && beamFor > 100 && !unauthReported) {
        unauthReported = true;
        Serial.println("[aviso] paso sin autorización");
        outbox::push("INCIDENCIA", nullptr, "PASO_SIN_AUTORIZACION");
        sound(Beep::ERROR);
      }
      break;
    }

    case State::VALIDANDO: {
      ValidationResponse r;
      if (xQueueReceive(qValResp, &r, 0) == pdTRUE) {
        if (strcmp(r.request_id, pendingRequest) != 0) break;  // respuesta de otra petición: se ignora
        pendingRequest[0] = '\0';
        if (r.network_error) {
          Serial.println("[validar] sin respuesta del servidor");
          sound(Beep::AVISO);
          setState(State::SIN_RED);
        } else if (r.allowed) {
          strlcpy(authId, r.auth_id, sizeof(authId));
          // La autorización del servidor empezó a contar antes de que nos llegara la respuesta:
          // descontamos lo que ha tardado la validación para no pasarnos de su ventana.
          uint32_t window = cfg.pass_window_ms;
          uint32_t elapsed = now - validateStartedAt;
          if (r.expires_in_ms) {
            uint32_t remaining = r.expires_in_ms > elapsed ? r.expires_in_ms - elapsed : 0;
            if (remaining < window) window = remaining;
          }
          passDeadline = now + window;
          actuators::openGate();
          sound(Beep::OK);
          setState(State::AUTORIZADO);
        } else {
          Serial.printf("[validar] denegado: %s\n", r.reason);
          sound(Beep::ERROR);
          setState(State::RECHAZADO);
        }
      } else if (now - validateStartedAt > 3 * HTTP_TIMEOUT_MS + 500) {
        // La respuesta no llega. Si llegara tarde se ignora porque ya no coincide el request_id
        pendingRequest[0] = '\0';
        sound(Beep::AVISO);
        setState(State::SIN_RED);
      }
      break;
    }

    case State::RECHAZADO:
      if (now - stateSince > REJECT_SHOW_MS) enterIdle();
      break;

    case State::AUTORIZADO:
      if (beam) {
        passStartedAt = now - beamFor;  // el corte empezó un poco antes (antirrebote)
        setState(State::PASANDO);
      } else if ((int32_t)(now - passDeadline) > 0) {
        Serial.println("[paso] no ha cruzado a tiempo: se cancela");
        outbox::push("CANCELADA", authId);
        authId[0] = '\0';
        setState(State::CERRANDO);
      }
      break;

    case State::PASANDO:
      if (!beam) {
        // Haz libre otra vez tras cortarse: la persona ha cruzado. AHORA se apunta la entrada.
        outbox::push("ENTRADA", authId, nullptr, passStartedAt);
        authId[0] = '\0';
        setState(State::CERRANDO);
      } else if (!stuckReported && beamFor > cfg.beam_stuck_ms) {
        stuckReported = true;
        outbox::push("INCIDENCIA", nullptr, "HAZ_BLOQUEADO");
        sound(Beep::AVISO);
      }
      break;

    case State::CERRANDO:
      if (beam) {  // nunca se cierra con algo en medio
        if (!stuckReported && beamFor > cfg.beam_stuck_ms) {
          stuckReported = true;
          outbox::push("INCIDENCIA", nullptr, "HAZ_BLOQUEADO");
          sound(Beep::AVISO);
        }
        break;
      }
      if (actuators::gateOpen()) {
        actuators::closeGate();
        stateSince = now;
      } else if (!actuators::gateMoving() && now - stateSince > CLOSE_SETTLE_MS) {
        enterIdle();
      }
      break;

    case State::SIN_RED:
      if (card) sound(Beep::ERROR);  // sin servidor no se puede validar: no se abre
      if (beam && beamFor > 100 && !unauthReported) {
        unauthReported = true;
        outbox::push("INCIDENCIA", nullptr, "PASO_SIN_AUTORIZACION");
      }
      if (netOnline) {
        Serial.println("[red] conexión recuperada");
        if (cfgReceived) enterIdle();
        else setState(State::ARRANQUE);
      }
      break;

    case State::BLOQUEADO:
      if (card) sound(Beep::ERROR);
      if (beam && beamFor > 100 && !unauthReported) {
        unauthReported = true;
        outbox::push("INCIDENCIA", nullptr, "PASO_SIN_AUTORIZACION");
        sound(Beep::ERROR);
      }
      break;

    case State::MANTENIMIENTO:
      if (card) sound(Beep::AVISO);  // en mantenimiento no se valida
      break;

    case State::EMERGENCIA:
      actuators::openGate();
      if (beam && beamFor > 100 && !unauthReported) {
        unauthReported = true;
        outbox::push("PASO_LIBRE");
      }
      break;

    case State::ERROR_SENSOR:
      if (sensors::rfidOk()) {
        rfidFaultReported = false;
        enterIdle();
      }
      break;
  }

  // ======================================================== seguridad de la barrera
  // Si alguien se mete MIENTRAS la barrera está bajando, se vuelve a abrir y se espera a que salga.
  if (sensors::beamBlocked() && actuators::gateMoving() && !actuators::gateOpen()) {
    actuators::openGate();
    Serial.println("[seguridad] algo en el paso mientras cerraba: reabro");
    if (state != State::MANTENIMIENTO && state != State::CERRANDO) setState(State::CERRANDO);
  }

  // ======================================================== LEDs según el estado
  const bool blink = (now / 250) % 2;
  bool g = state == State::AUTORIZADO || state == State::PASANDO ||
           (state == State::EMERGENCIA && blink) || (state == State::MANTENIMIENTO && actuators::gateOpen());
  bool r = state == State::RECHAZADO || state == State::BLOQUEADO ||
           ((state == State::SIN_RED || state == State::ERROR_SENSOR) && blink);
  // Luz guía: en reposo se enciende al acercarse alguien o, de noche, siempre (sin mirar la distancia)
  bool w = (state == State::REPOSO && (someoneNear || sensors::isDark())) || (state == State::VALIDANDO && blink) ||
           (state == State::MANTENIMIENTO && (now / 1000) % 2);
  if (identifying && (int32_t)(identifyUntil - now) <= 0) identifying = false;
  if (identifying) g = r = w = blink;  // orden "identify": parpadeo de todo
  actuators::setLeds(g, r, w);

  // ======================================================== foto para la telemetría
  xSemaphoreTake(snapMutex, portMAX_DELAY);
  snapshot.state = state;
  snapshot.mode = cfg.mode;
  snapshot.distance_cm = d;
  snapshot.lux = lx;
  snapshot.beam_blocked = beam;
  snapshot.gate_open = actuators::gateOpen();
  snapshot.gate_angle = actuators::gateAngle();
  snapshot.led_green = actuators::ledGreen();
  snapshot.led_red = actuators::ledRed();
  snapshot.led_guide = actuators::ledGuide();
  snapshot.brightness = actuators::brightness();
  snapshot.buzzer = actuators::buzzerOn();
  snapshot.ok_rfid = sensors::rfidOk();
  snapshot.ok_distance = sensors::distanceOk();
  snapshot.ok_light = sensors::lightOk();
  snapshot.applied_cfg_version = cfgVersion;
  xSemaphoreGive(snapMutex);
  if (pendingTelemetry) {  // ahora sí: la foto ya tiene el estado nuevo
    pendingTelemetry = false;
    forceTelemetry = true;
  }

  vTaskDelay(pdMS_TO_TICKS(5));
}
