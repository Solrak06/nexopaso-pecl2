// Órdenes de la web al torno. Flujo:
//   web -> POST /api/commands -> fila "pendiente"
//   ESP32 -> GET /api/device/commands (cada segundo) -> pasa a "enviada"
//   ESP32 la ejecuta -> POST /api/device/commands/:id/ack -> "ejecutada" o "rechazada"
// Si nadie la recoge a tiempo pasa a "caducada", así una orden vieja nunca se ejecuta tarde.

import type { DB } from "./db.js";
import { tx } from "./db.js";
import type { Config } from "./config.js";
import { getDeviceConfig } from "./access.js";
import { mergeConfig, type DeviceConfig } from "./deviceConfig.js";
import { broadcast } from "./sse.js";

export const COMMAND_TYPES = ["open_gate", "close_gate", "beep", "identify", "set_config"] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];

export interface CommandRow {
  id: number;
  device_id: string;
  type: CommandType;
  payload_json: string;
  created_by: string;
  created_at: number;
  expires_at: number;
  status: string;
  sent_at: number | null;
  acked_at: number | null;
  result_json: string | null;
}

export function publicCommand(r: CommandRow) {
  return {
    id: r.id,
    type: r.type,
    payload: JSON.parse(r.payload_json),
    created_by: r.created_by,
    created_at: r.created_at,
    expires_at: r.expires_at,
    status: r.status,
    sent_at: r.sent_at,
    acked_at: r.acked_at,
    result: r.result_json ? JSON.parse(r.result_json) : null,
  };
}

function insertCommand(db: DB, cfg: Config, deviceId: string, type: CommandType, payload: object, by: string): CommandRow {
  const now = Date.now();
  const r = db
    .prepare(
      `INSERT INTO commands (device_id, type, payload_json, created_by, created_at, expires_at, status)
       VALUES (?, ?, ?, ?, ?, ?, 'pendiente')`
    )
    .run(deviceId, type, JSON.stringify(payload), by, now, now + cfg.commandTtlMs);
  return db.prepare(`SELECT * FROM commands WHERE id = ?`).get(Number(r.lastInsertRowid)) as unknown as CommandRow;
}

/** Crea una orden desde la web. Las comprobaciones de seguridad se hacen aquí Y otra vez en el ESP32. */
export function createCommand(
  db: DB,
  cfg: Config,
  deviceId: string,
  body: { type?: unknown; payload?: unknown },
  by: string
): { status: number; body: unknown } {
  const type = body.type as CommandType;
  if (!COMMAND_TYPES.includes(type)) return { status: 400, body: { error: "Tipo de orden no válido" } };
  const payload = (body.payload && typeof body.payload === "object" ? body.payload : {}) as Record<string, unknown>;

  if (type === "set_config") return updateConfig(db, cfg, deviceId, payload, by);

  const { config } = getDeviceConfig(db, deviceId);
  if ((type === "open_gate" || type === "close_gate") && config.mode !== "mantenimiento") {
    return {
      status: 409,
      body: { error: "Para abrir o cerrar la barrera a mano el torno tiene que estar en modo mantenimiento" },
    };
  }
  let clean: object = {};
  if (type === "beep") {
    const pattern = payload.pattern ?? "aviso";
    if (!["ok", "error", "aviso"].includes(String(pattern))) return { status: 400, body: { error: "Patrón de pitido no válido" } };
    clean = { pattern };
  }
  const row = insertCommand(db, cfg, deviceId, type, clean, by);
  broadcast("command", publicCommand(row));
  return { status: 201, body: publicCommand(row) };
}

/** Cambia la configuración guardada y manda una orden set_config con la configuración completa. */
export function updateConfig(
  db: DB,
  cfg: Config,
  deviceId: string,
  patch: unknown,
  by: string
): { status: number; body: unknown } {
  const current = getDeviceConfig(db, deviceId);
  const merged = mergeConfig(current.config, patch);
  if (merged.error) return { status: 400, body: { error: merged.error } };
  const config = merged.config as DeviceConfig;

  const row = tx(db, () => {
    const version = current.version + 1;
    db.prepare(`UPDATE devices SET config_json = ?, config_version = ? WHERE id = ?`).run(
      JSON.stringify(config),
      version,
      deviceId
    );
    // Una set_config nueva deja sin sentido las anteriores que aún no se habían entregado
    db.prepare(
      `UPDATE commands SET status = 'caducada', result_json = '{"motivo":"sustituida por una configuración más nueva"}'
       WHERE device_id = ? AND type = 'set_config' AND status = 'pendiente'`
    ).run(deviceId);
    return insertCommand(db, cfg, deviceId, "set_config", { version, config }, by);
  });
  broadcast("config", { config, version: current.version + 1 });
  broadcast("command", publicCommand(row));
  return { status: 201, body: publicCommand(row) };
}

export function expireCommands(db: DB) {
  const r = db
    .prepare(
      `UPDATE commands SET status = 'caducada' WHERE status IN ('pendiente','enviada') AND expires_at < ? RETURNING *`
    )
    .all(Date.now()) as unknown as CommandRow[];
  for (const c of r) broadcast("command", publicCommand(c));
}

/** Lo que pide el ESP32 cada segundo. Reentrega las que se mandaron y no confirmó (por si se perdió la respuesta). */
export function takeCommands(db: DB, cfg: Config, deviceId: string) {
  expireCommands(db);
  const now = Date.now();
  const rows = tx(db, () => {
    const list = db
      .prepare(
        `SELECT * FROM commands WHERE device_id = ?
           AND (status = 'pendiente' OR (status = 'enviada' AND sent_at < ?))
         ORDER BY id LIMIT 10`
      )
      .all(deviceId, now - cfg.commandRedeliverMs) as unknown as CommandRow[];
    const mark = db.prepare(`UPDATE commands SET status = 'enviada', sent_at = ? WHERE id = ?`);
    for (const c of list) mark.run(now, c.id);
    return list.map((c) => ({ ...c, status: "enviada", sent_at: now }));
  });
  for (const c of rows) broadcast("command", publicCommand(c));
  return rows.map((c) => ({ id: c.id, type: c.type, payload: JSON.parse(c.payload_json) }));
}

export function ackCommand(db: DB, deviceId: string, id: number, body: { ok?: unknown; result?: unknown; error?: unknown }) {
  const row = db.prepare(`SELECT * FROM commands WHERE id = ? AND device_id = ?`).get(id, deviceId) as
    | CommandRow
    | undefined;
  if (!row) return { status: 404, body: { error: "Orden desconocida" } };
  // Un ACK repetido no cambia nada
  if (row.status === "ejecutada" || row.status === "rechazada") return { status: 200, body: { status: row.status } };

  const ok = body.ok === true;
  const result = { ok, result: body.result ?? null, error: typeof body.error === "string" ? body.error.slice(0, 200) : undefined };
  db.prepare(`UPDATE commands SET status = ?, acked_at = ?, result_json = ? WHERE id = ?`).run(
    ok ? "ejecutada" : "rechazada",
    Date.now(),
    JSON.stringify(result),
    id
  );
  const updated = db.prepare(`SELECT * FROM commands WHERE id = ?`).get(id) as unknown as CommandRow;
  broadcast("command", publicCommand(updated));
  return { status: 200, body: { status: updated.status } };
}
