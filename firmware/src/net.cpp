#include "net.h"
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include "secrets.h"
#include "settings.h"
#include "shared.h"
#include "outbox.h"
#if USE_TLS
#include <WiFiClientSecure.h>
#endif

namespace net {

static bool needConfig = true;
static void doValidate(const ValidationRequest &req);

// Atiende una validación pendiente. Se llama entre petición y petición para que
// una tarjeta nunca espere detrás de la telemetría o de las órdenes.
static void pumpValidation() {
  ValidationRequest req;
  if (xQueueReceive(qValReq, &req, 0) == pdTRUE) doValidate(req);
}

// ---------------------------------------------------------------- HTTP
// Devuelve el código HTTP, o un número <= 0 si no hubo respuesta (red caída, timeout…).
static int request(const char *method, const String &path, const String &body, JsonDocument *resp) {
#if USE_TLS
  WiFiClientSecure client;
  client.setCACert(ROOT_CA_PEM);  // se valida el certificado del servidor: nunca setInsecure()
#else
  WiFiClient client;
#endif
  HTTPClient http;
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(client, String(SERVER_URL) + path)) return -100;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Id", DEVICE_ID);
  http.addHeader("X-Device-Key", DEVICE_KEY);

  int code = strcmp(method, "GET") == 0 ? http.GET() : http.POST(body);
  if (code > 0 && resp) {
    DeserializationError err = deserializeJson(*resp, http.getString());
    if (err) resp->clear();
  }
  http.end();

  if (code > 0 && code < 500) {
    netOnline = true;
    netLastOkMs = millis();
  } else {
    netOnline = false;
  }
  return code;
}

// ---------------------------------------------------------------- configuración
static void parseConfig(JsonObjectConst o, DeviceConfig &c) {
  Mode m;
  if (parseMode(o["mode"] | "auto", m)) c.mode = m;
  c.approach_cm = o["approach_cm"] | c.approach_cm;
  c.approach_exit_cm = o["approach_exit_cm"] | c.approach_exit_cm;
  c.pass_window_ms = o["pass_window_ms"] | c.pass_window_ms;
  c.lux_low = o["lux_low"] | c.lux_low;
  c.lux_high = o["lux_high"] | c.lux_high;
  c.brightness_min = o["brightness_min"] | c.brightness_min;
  c.brightness_max = o["brightness_max"] | c.brightness_max;
  c.buzzer_enabled = o["buzzer_enabled"] | c.buzzer_enabled;
  c.beam_stuck_ms = o["beam_stuck_ms"] | c.beam_stuck_ms;
}

static void fetchConfig() {
  JsonDocument doc;
  if (request("GET", "/api/device/config", "", &doc) != 200) return;
  // Si la respuesta vino vacía o rota, mejor no tocar nada que aplicar "auto" por defecto
  if (!doc["config"].is<JsonObjectConst>() || (doc["version"] | 0) == 0) return;
  Command c{};
  c.id = 0;  // orden interna, sin ACK
  c.type = CmdType::APPLY_CONFIG;
  c.cfg_version = doc["version"] | 0;
  parseConfig(doc["config"].as<JsonObjectConst>(), c.cfg);
  if (xQueueSend(qCmd, &c, 0) == pdTRUE) needConfig = false;
}

// ---------------------------------------------------------------- validación
static void doValidate(const ValidationRequest &req) {
  ValidationResponse r{};
  strlcpy(r.request_id, req.request_id, sizeof(r.request_id));

  JsonDocument body;
  body["request_id"] = req.request_id;
  body["uid"] = req.uid;
  String out;
  serializeJson(body, out);

  JsonDocument resp;
  int code = request("POST", "/api/device/validate", out, &resp);
  if (code <= 0 || code >= 500) {
    r.network_error = true;
  } else if (code != 200) {
    r.allowed = false;
    strlcpy(r.reason, "ERROR_SERVIDOR", sizeof(r.reason));
  } else {
    r.allowed = strcmp(resp["result"] | "", "permitido") == 0;
    strlcpy(r.reason, resp["reason"] | "?", sizeof(r.reason));
    strlcpy(r.auth_id, resp["auth_id"] | "", sizeof(r.auth_id));
    r.expires_in_ms = resp["expires_in_ms"] | 0;
  }
  xQueueOverwrite(qValResp, &r);
}

// ---------------------------------------------------------------- telemetría
static void sendTelemetry() {
  Snapshot s;
  xSemaphoreTake(snapMutex, portMAX_DELAY);
  s = snapshot;
  xSemaphoreGive(snapMutex);

  JsonDocument d;
  d["state"] = stateName(s.state);
  d["mode"] = modeName(s.mode);
  d["fw"] = FW_VERSION;
  if (isnan(s.distance_cm)) d["distance_cm"] = nullptr; else d["distance_cm"] = roundf(s.distance_cm * 10) / 10;
  if (isnan(s.lux)) d["lux"] = nullptr; else d["lux"] = roundf(s.lux * 10) / 10;
  d["beam_blocked"] = s.beam_blocked;
  d["gate_open"] = s.gate_open;
  d["gate_angle"] = s.gate_angle;
  d["led_green"] = s.led_green;
  d["led_red"] = s.led_red;
  d["led_guide"] = s.led_guide;
  d["brightness"] = s.brightness;
  d["buzzer"] = s.buzzer;
  d["rssi"] = WiFi.RSSI();
  d["pending_events"] = outbox::count();
  JsonObject f = d["sensor_flags"].to<JsonObject>();
  f["rfid"] = s.ok_rfid;
  f["distance"] = s.ok_distance;
  f["light"] = s.ok_light;
  f["beam"] = true;
  String out;
  serializeJson(d, out);

  JsonDocument resp;
  if (request("POST", "/api/device/telemetry", out, &resp) == 200) {
    uint32_t v = resp["config_version"] | 0;
    if (v != 0 && v != s.applied_cfg_version) needConfig = true;  // la web cambió algo y no nos ha llegado
  }
}

// ---------------------------------------------------------------- órdenes
static CmdType parseType(const char *t) {
  if (!strcmp(t, "open_gate")) return CmdType::OPEN_GATE;
  if (!strcmp(t, "close_gate")) return CmdType::CLOSE_GATE;
  if (!strcmp(t, "beep")) return CmdType::BEEP;
  if (!strcmp(t, "identify")) return CmdType::IDENTIFY;
  if (!strcmp(t, "set_config")) return CmdType::SET_CONFIG;
  return CmdType::UNKNOWN;
}

static void pollCommands() {
  JsonDocument resp;
  if (request("GET", "/api/device/commands", "", &resp) != 200) return;
  for (JsonObjectConst o : resp["commands"].as<JsonArrayConst>()) {
    Command c{};
    c.id = o["id"] | -1;
    c.type = parseType(o["type"] | "");
    JsonObjectConst p = o["payload"].as<JsonObjectConst>();
    strlcpy(c.pattern, p["pattern"] | "aviso", sizeof(c.pattern));
    if (c.type == CmdType::SET_CONFIG) {
      c.cfg_version = p["version"] | 0;
      parseConfig(p["config"].as<JsonObjectConst>(), c.cfg);
    }
    // Si la cola está llena no pasa nada: el servidor la vuelve a entregar a los 5 s
    xQueueSend(qCmd, &c, 0);
  }
}

static void sendAck(const CommandAck &a) {
  JsonDocument d;
  d["ok"] = a.ok;
  if (a.result[0]) d["result"] = serialized(a.result);
  if (a.error[0]) d["error"] = a.error;
  String out;
  serializeJson(d, out);
  request("POST", String("/api/device/commands/") + a.id + "/ack", out, nullptr);
  // Si el ACK se pierde, el servidor reentrega la orden y main contesta con el resultado guardado
}

// ---------------------------------------------------------------- cola de eventos
static void flushOutbox() {
  static StoredEvent batch[10];
  size_t k = outbox::peek(batch, 10);
  if (!k) return;
  JsonDocument d;
  JsonArray arr = d["events"].to<JsonArray>();
  uint32_t now = millis();
  for (size_t i = 0; i < k; i++) {
    const StoredEvent &e = batch[i];
    JsonObject o = arr.add<JsonObject>();
    o["event_id"] = e.event_id;
    o["type"] = e.type;
    if (e.auth_id[0]) o["auth_id"] = e.auth_id;
    bool sameBoot = e.boot_id == outbox::bootId();
    uint32_t age = sameBoot ? now - e.created_ms : 0;
    if (e.epoch_ms) o["ts"] = e.epoch_ms;
    else if (sameBoot) o["age_ms"] = age;
    JsonObject det = o["detail"].to<JsonObject>();
    if (e.kind[0]) det["kind"] = e.kind;
    if (!strcmp(e.type, "REINICIO")) det["fw"] = FW_VERSION;
    if (!sameBoot) det["reboot"] = true;
    if (!sameBoot || age > 3000) det["offline"] = true;
  }
  String out;
  serializeJson(d, out);
  JsonDocument resp;
  int code = request("POST", "/api/device/events", out, &resp);
  if (code == 200) {
    // Registrados, duplicados y rechazados se quitan: reintentar un rechazo no tiene sentido
    outbox::pop(resp["results"].size());
  } else if (code == 400 || code == 413) {
    // Lote mal formado o demasiado grande: reintentarlo no sirve. 401/403/404/429 NO se descartan:
    // suelen ser una clave cambiada o el servidor mal configurado, y los eventos tienen que llegar.
    Serial.printf("[red] el servidor no acepta el lote (%d), se descarta\n", code);
    outbox::pop(k);
  } else if (code > 0) {
    Serial.printf("[red] eventos no enviados (%d), se reintentará\n", code);
  }
}

// ---------------------------------------------------------------- bucle de la tarea
static void task(void *) {
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  bool ntpStarted = false;
  uint32_t lastTel = 0, lastPoll = 0, lastFlush = 0, lastWifiTry = millis();

  for (;;) {
    uint32_t now = millis();
    ValidationRequest req;

    if (WiFi.status() != WL_CONNECTED) {
      netOnline = false;
      // Una tarjeta leída sin Wi-Fi se contesta al momento como "error de red"
      if (xQueueReceive(qValReq, &req, 0) == pdTRUE) {
        ValidationResponse r{};
        strlcpy(r.request_id, req.request_id, sizeof(r.request_id));
        r.network_error = true;
        xQueueOverwrite(qValResp, &r);
      }
      if (now - lastWifiTry > WIFI_RETRY_MS) {
        lastWifiTry = now;
        Serial.println("[red] reconectando Wi-Fi…");
        WiFi.disconnect();
        WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
      }
      vTaskDelay(pdMS_TO_TICKS(50));
      continue;
    }

    if (!ntpStarted) {
      ntpStarted = true;
      configTime(0, 0, "pool.ntp.org", "time.google.com");  // si el aula bloquea NTP se usa age_ms
      Serial.printf("[red] Wi-Fi OK, IP %s, RSSI %d dBm\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
    }

    // 1) Lo primero, las validaciones: hay una persona esperando
    if (xQueueReceive(qValReq, &req, 0) == pdTRUE) doValidate(req);

    // 2) Confirmaciones de órdenes ya ejecutadas
    CommandAck ack;
    while (xQueueReceive(qAck, &ack, 0) == pdTRUE) {
      sendAck(ack);
      pumpValidation();
    }

    // 3) Configuración (al arrancar o si la versión no coincide)
    if (needConfig) {
      fetchConfig();
      pumpValidation();
    }

    // 4) Telemetría periódica o inmediata si cambió el estado
    if (forceTelemetry || now - lastTel >= TELEMETRY_PERIOD_MS) {
      forceTelemetry = false;
      lastTel = now;
      sendTelemetry();
      pumpValidation();
    }

    // 5) ¿Hay órdenes nuevas de la web?
    if (now - lastPoll >= COMMAND_POLL_MS) {
      lastPoll = now;
      pollCommands();
      pumpValidation();
    }

    // 6) Vaciar la cola de eventos
    if (outbox::count() && now - lastFlush >= OUTBOX_FLUSH_MS) {
      lastFlush = now;
      flushOutbox();
    }

    vTaskDelay(pdMS_TO_TICKS(20));
  }
}

void begin() {
  // Pila: HTTPClient + ArduinoJson necesitan unos 8-10 KB; el handshake TLS bastante más
  xTaskCreatePinnedToCore(task, "net", USE_TLS ? 16384 : 10240, nullptr, 1, nullptr, 0);
}

}  // namespace net
