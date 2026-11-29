// Lógica de acceso: validar tarjetas, emitir autorizaciones temporales y
// registrar los eventos que manda el torno (entradas, cancelaciones, incidencias).

import { randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import { tx } from "./db.js";
import type { Config } from "./config.js";
import type { DeviceConfig } from "./deviceConfig.js";

export const REASONS: Record<string, string> = {
  OK: "Acceso permitido",
  NO_REGISTRADA: "La tarjeta no está registrada",
  BLOQUEADA: "La tarjeta está bloqueada",
  CADUCADA: "El abono ha caducado",
  SIN_TITULO: "La tarjeta no tiene ningún abono",
  FUERA_DE_SERVICIO: "El torno no está en funcionamiento normal",
  UID_INVALIDO: "No se ha podido leer bien la tarjeta",
};

/** Pasa "de ad be ef", "DEADBEEF" o "DE:AD:BE:EF" a "DE:AD:BE:EF". Devuelve null si no tiene pinta de UID. */
export function normalizeUid(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const hex = raw.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  // Las tarjetas MIFARE tienen UID de 4, 7 o 10 bytes
  if (![8, 14, 20].includes(hex.length)) return null;
  return hex.match(/../g)!.join(":");
}

export function getDeviceConfig(db: DB, deviceId: string): { config: DeviceConfig; version: number } {
  const row = db.prepare(`SELECT config_json, config_version FROM devices WHERE id = ?`).get(deviceId) as
    | { config_json: string; config_version: number }
    | undefined;
  if (!row) throw new Error(`Dispositivo desconocido: ${deviceId}`);
  return { config: JSON.parse(row.config_json), version: row.config_version };
}

export interface ValidationResponse {
  request_id: string;
  result: "permitido" | "denegado";
  reason: string;
  message: string;
  auth_id?: string;
  expires_in_ms?: number;
}

export function validateCard(
  db: DB,
  cfg: Config,
  deviceId: string,
  body: { request_id?: unknown; uid?: unknown }
): { status: number; body: ValidationResponse | { error: string } } {
  const requestId = typeof body.request_id === "string" ? body.request_id.slice(0, 64) : "";
  if (requestId.length < 4) return { status: 400, body: { error: "Falta request_id" } };

  return tx(db, () => {
    // Si el ESP32 repite la misma petición (porque no le llegó la respuesta), devolvemos lo mismo.
    const prev = db
      .prepare(`SELECT result, reason, auth_id, created_at FROM validations WHERE device_id = ? AND request_id = ?`)
      .get(deviceId, requestId) as
      | { result: "permitido" | "denegado"; reason: string; auth_id: string | null; created_at: number }
      | undefined;
    if (prev) {
      const resp: ValidationResponse = {
        request_id: requestId,
        result: prev.result,
        reason: prev.reason,
        message: REASONS[prev.reason] ?? prev.reason,
      };
      if (prev.auth_id) {
        resp.auth_id = prev.auth_id;
        resp.expires_in_ms = Math.max(0, prev.created_at + cfg.authTtlMs - Date.now());
      }
      return { status: 200, body: resp };
    }

    const now = Date.now();
    const uid = normalizeUid(body.uid);
    let reason = "OK";
    let cardId: number | null = null;

    const { config } = getDeviceConfig(db, deviceId);
    if (!uid) {
      reason = "UID_INVALIDO";
    } else if (config.mode !== "auto") {
      reason = "FUERA_DE_SERVICIO";
    } else {
      const card = db.prepare(`SELECT id, status FROM cards WHERE uid = ?`).get(uid) as
        | { id: number; status: string }
        | undefined;
      if (!card) {
        reason = "NO_REGISTRADA";
      } else {
        cardId = card.id;
        if (card.status !== "activa") {
          reason = "BLOQUEADA";
        } else {
          // ¿Tiene algún abono? ¿Alguno vigente ahora mismo? (la hora la pone el servidor, no el ESP32)
          const passes = db
            .prepare(`SELECT valid_from, valid_to FROM passes WHERE card_id = ?`)
            .all(card.id) as Array<{ valid_from: number; valid_to: number }>;
          if (passes.length === 0) reason = "SIN_TITULO";
          else if (!passes.some((p) => p.valid_from <= now && now <= p.valid_to)) reason = "CADUCADA";
        }
      }
    }

    const allowed = reason === "OK";
    let authId: string | undefined;
    if (allowed) {
      authId = randomUUID();
      db.prepare(
        `INSERT INTO authorizations (id, card_id, device_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`
      ).run(authId, cardId, deviceId, now, now + cfg.authTtlMs);
    }
    db.prepare(
      `INSERT INTO validations (device_id, request_id, uid, card_id, result, reason, auth_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(deviceId, requestId, uid ?? String(body.uid ?? "").slice(0, 40), cardId, allowed ? "permitido" : "denegado", reason, authId ?? null, now);

    const resp: ValidationResponse = {
      request_id: requestId,
      result: allowed ? "permitido" : "denegado",
      reason,
      message: REASONS[reason],
    };
    if (authId) {
      resp.auth_id = authId;
      resp.expires_in_ms = cfg.authTtlMs;
    }
    return { status: 200, body: resp };
  });
}

export const EVENT_TYPES = ["ENTRADA", "CANCELADA", "INCIDENCIA", "PASO_LIBRE", "REINICIO"] as const;

export interface EventResult {
  event_id: string;
  status: "registrado" | "rechazado" | "duplicado";
  reason?: string;
}

/**
 * Guarda un evento del torno. Es idempotente: si el ESP32 reenvía el mismo event_id
 * (porque se cortó la red antes de recibir la respuesta) no se crea otro registro.
 * Un evento "rechazado" también se guarda, para que quede constancia, pero no cuenta como entrada.
 */
export function recordEvent(
  db: DB,
  cfg: Config,
  deviceId: string,
  ev: { event_id?: unknown; type?: unknown; auth_id?: unknown; ts?: unknown; age_ms?: unknown; detail?: unknown }
): { status: number; body: EventResult | { error: string } } {
  const eventId = typeof ev.event_id === "string" ? ev.event_id : "";
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(eventId)) return { status: 400, body: { error: "event_id no válido" } };
  const type = ev.type as (typeof EVENT_TYPES)[number];
  if (!EVENT_TYPES.includes(type)) return { status: 400, body: { error: "Tipo de evento no válido" } };
  const authId = typeof ev.auth_id === "string" && ev.auth_id ? ev.auth_id : null;
  const detail = ev.detail && typeof ev.detail === "object" ? JSON.stringify(ev.detail).slice(0, 2000) : null;

  const now = Date.now();
  // Hora del evento: si el ESP32 tiene hora (NTP) la usamos; si no, nos dice hace cuánto pasó.
  let occurredAt = now;
  const ts = Number(ev.ts);
  const age = Number(ev.age_ms);
  if (Number.isFinite(ts) && ts > 1_600_000_000_000 && ts <= now + 60_000) occurredAt = ts;
  else if (Number.isFinite(age) && age >= 0 && age < 7 * 24 * 3600 * 1000) occurredAt = now - age;

  return tx(db, () => {
    const prev = db.prepare(`SELECT status FROM events WHERE id = ?`).get(eventId) as { status: string } | undefined;
    if (prev) return { status: 200, body: { event_id: eventId, status: "duplicado" as const } };

    let status: "registrado" | "rechazado" = "registrado";
    let reason: string | undefined;
    let cardId: number | null = null;

    if (type === "ENTRADA" || type === "CANCELADA") {
      const auth = authId
        ? (db.prepare(`SELECT * FROM authorizations WHERE id = ? AND device_id = ?`).get(authId, deviceId) as
            | { card_id: number; expires_at: number; consumed_at: number | null; cancelled_at: number | null }
            | undefined)
        : undefined;
      if (!auth) {
        status = "rechazado";
        reason = "AUTORIZACION_DESCONOCIDA";
      } else {
        cardId = auth.card_id;
        if (auth.consumed_at) {
          status = "rechazado";
          reason = "AUTORIZACION_YA_USADA";
        } else if (auth.cancelled_at) {
          status = "rechazado";
          reason = "AUTORIZACION_CANCELADA";
        } else if (type === "ENTRADA" && occurredAt > auth.expires_at + cfg.authGraceMs) {
          status = "rechazado";
          reason = "FUERA_DE_VENTANA";
        } else if (type === "ENTRADA") {
          // Consumo de la autorización: solo una entrada por autorización
          const r = db
            .prepare(`UPDATE authorizations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND cancelled_at IS NULL`)
            .run(now, authId);
          if (r.changes !== 1) {
            status = "rechazado";
            reason = "AUTORIZACION_YA_USADA";
          }
        } else {
          db.prepare(`UPDATE authorizations SET cancelled_at = ? WHERE id = ? AND consumed_at IS NULL`).run(now, authId);
        }
      }
    }

    const detailOut = reason ? JSON.stringify({ ...(detail ? JSON.parse(detail) : {}), motivo_rechazo: reason }) : detail;
    db.prepare(
      `INSERT INTO events (id, device_id, type, auth_id, card_id, occurred_at, received_at, status, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(eventId, deviceId, type, authId, cardId, occurredAt, now, status, detailOut);

    return { status: 200, body: { event_id: eventId, status, reason } };
  });
}
