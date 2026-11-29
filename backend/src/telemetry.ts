// Telemetría: lecturas de sensores y estado de actuadores que manda el ESP32 cada 2 s
// (y en cuanto cambia el estado). Se guarda todo para el histórico y las gráficas.

import type { DB } from "./db.js";
import { broadcast } from "./sse.js";

const STATES = [
  "ARRANQUE", "REPOSO", "VALIDANDO", "AUTORIZADO", "PASANDO", "CERRANDO",
  "RECHAZADO", "SIN_RED", "BLOQUEADO", "MANTENIMIENTO", "EMERGENCIA", "ERROR",
];

function numOrNull(v: unknown, min: number, max: number): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}
function boolInt(v: unknown): number | null {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v === 0 || v === 1) return v;
  return null;
}

export function storeTelemetry(db: DB, deviceId: string, t: Record<string, unknown>) {
  const state = String(t.state ?? "");
  if (!STATES.includes(state)) return { status: 400, body: { error: `Estado desconocido: ${state}` } };
  const now = Date.now();
  const row = {
    device_id: deviceId,
    ts: now,
    state,
    mode: typeof t.mode === "string" ? t.mode.slice(0, 20) : null,
    // Valores fuera de rango físico se guardan como null (lectura no válida), no como dato
    distance_cm: numOrNull(t.distance_cm, 0, 500),
    lux: numOrNull(t.lux, 0, 100000),
    beam_blocked: boolInt(t.beam_blocked),
    gate_open: boolInt(t.gate_open),
    gate_angle: numOrNull(t.gate_angle, 0, 180),
    led_green: boolInt(t.led_green),
    led_red: boolInt(t.led_red),
    led_guide: boolInt(t.led_guide),
    brightness: numOrNull(t.brightness, 0, 100),
    buzzer: boolInt(t.buzzer),
    rssi: numOrNull(t.rssi, -127, 0),
    pending_events: numOrNull(t.pending_events, 0, 10000),
    sensor_flags: t.sensor_flags && typeof t.sensor_flags === "object" ? JSON.stringify(t.sensor_flags) : null,
  };
  db.prepare(
    `INSERT INTO telemetry (device_id, ts, state, mode, distance_cm, lux, beam_blocked, gate_open, gate_angle,
       led_green, led_red, led_guide, brightness, buzzer, rssi, pending_events, sensor_flags)
     VALUES (:device_id, :ts, :state, :mode, :distance_cm, :lux, :beam_blocked, :gate_open, :gate_angle,
       :led_green, :led_red, :led_guide, :brightness, :buzzer, :rssi, :pending_events, :sensor_flags)`
  ).run(row);
  db.prepare(`UPDATE devices SET last_seen = ?, last_state = ?, fw_version = COALESCE(?, fw_version) WHERE id = ?`).run(
    now,
    state,
    typeof t.fw === "string" ? t.fw.slice(0, 30) : null,
    deviceId
  );
  broadcast("telemetry", { ...row, sensor_flags: row.sensor_flags ? JSON.parse(row.sensor_flags) : null });
  const v = db.prepare(`SELECT config_version FROM devices WHERE id = ?`).get(deviceId) as { config_version: number };
  // En la respuesta va la versión de configuración: si el ESP32 tiene otra, la vuelve a pedir.
  return { status: 200, body: { ok: true, config_version: v.config_version, server_time: now } };
}

/** Serie temporal para las gráficas. Si el rango es grande se agrupa en tramos para no mandar miles de puntos. */
export function telemetrySeries(db: DB, deviceId: string, minutes: number) {
  const m = Math.min(Math.max(minutes, 1), 24 * 60);
  const from = Date.now() - m * 60_000;
  const bucketMs = m <= 15 ? 0 : Math.ceil((m * 60_000) / 600); // como mucho ~600 puntos
  if (bucketMs === 0) {
    return db
      .prepare(
        `SELECT ts, distance_cm, lux, beam_blocked, gate_open, brightness, state FROM telemetry
         WHERE device_id = ? AND ts >= ? ORDER BY ts`
      )
      .all(deviceId, from);
  }
  return db
    .prepare(
      `SELECT (ts / ?) * ? AS ts, AVG(distance_cm) AS distance_cm, AVG(lux) AS lux,
              MAX(beam_blocked) AS beam_blocked, MAX(gate_open) AS gate_open, AVG(brightness) AS brightness
       FROM telemetry WHERE device_id = ? AND ts >= ? GROUP BY ts / ? ORDER BY 1`
    )
    .all(bucketMs, bucketMs, deviceId, from, bucketMs);
}

export function purgeOldTelemetry(db: DB, days: number) {
  db.prepare(`DELETE FROM telemetry WHERE ts < ?`).run(Date.now() - days * 24 * 3600 * 1000);
}
