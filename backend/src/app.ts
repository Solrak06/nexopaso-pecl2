// Rutas HTTP. Hay dos "clientes":
//  - el ESP32, bajo /api/device/*, que se identifica con su clave
//  - la aplicación web, bajo /api/*, que usa sesión de usuario

import express, { type Request, type Response } from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import type { Config } from "./config.js";
import type { DB } from "./db.js";
import {
  createSession,
  loginLimiter,
  requireAdmin,
  requireDevice,
  requireUser,
  sha256,
  verifyPassword,
} from "./auth.js";
import { addClient, broadcast } from "./sse.js";
import { getDeviceConfig, normalizeUid, recordEvent, REASONS, validateCard } from "./access.js";
import { ackCommand, createCommand, expireCommands, publicCommand, takeCommands, updateConfig, type CommandRow } from "./commands.js";
import { storeTelemetry, telemetrySeries } from "./telemetry.js";

const here = dirname(fileURLToPath(import.meta.url));
// build/src -> backend/public
const PUBLIC_DIR = join(here, "..", "..", "public");
const require = createRequire(import.meta.url);

const DAY = 24 * 3600 * 1000;

export function createApp(db: DB, cfg: Config) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");
  app.use(express.json({ limit: "64kb" }));

  // Cabeceras de seguridad básicas para la web
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  app.get("/api/health", (_req, res) => res.json({ ok: true, time: Date.now() }));

  // ------------------------------------------------------------------ ESP32
  const device = express.Router();
  device.use(requireDevice(cfg));

  device.get("/config", (req, res) => {
    const { config, version } = getDeviceConfig(db, req.deviceId!);
    res.json({ version, config, station_id: cfg.stationId, server_time: Date.now() });
  });

  device.post("/validate", (req, res) => {
    const r = validateCard(db, cfg, req.deviceId!, req.body ?? {});
    if (r.status === 200) broadcast("activity", { at: Date.now() });
    res.status(r.status).json(r.body);
  });

  // Acepta un evento suelto o un lote {events:[...]} (cuando vacía la cola tras recuperar la red)
  device.post("/events", (req, res) => {
    const body = req.body ?? {};
    const list: unknown[] = Array.isArray(body.events) ? body.events.slice(0, 50) : [body];
    const results = list.map((ev) => recordEvent(db, cfg, req.deviceId!, (ev ?? {}) as Record<string, unknown>));
    if (results.some((r) => r.status === 200)) broadcast("activity", { at: Date.now() });
    if (!Array.isArray(body.events)) return res.status(results[0].status).json(results[0].body);
    res.json({ results: results.map((r) => r.body) });
  });

  device.post("/telemetry", (req, res) => {
    const r = storeTelemetry(db, req.deviceId!, req.body ?? {});
    res.status(r.status).json(r.body);
  });

  device.get("/commands", (req, res) => res.json({ commands: takeCommands(db, cfg, req.deviceId!) }));

  device.post("/commands/:id/ack", (req, res) => {
    const r = ackCommand(db, req.deviceId!, Number(req.params.id), req.body ?? {});
    res.status(r.status).json(r.body);
  });

  app.use("/api/device", device);

  // ------------------------------------------------------------------ Web
  app.post("/api/auth/login", loginLimiter(), (req, res) => {
    const { username, password } = req.body ?? {};
    const u = db.prepare(`SELECT id, username, role, password_hash FROM web_users WHERE username = ?`).get(
      String(username ?? "")
    ) as { id: number; username: string; role: string; password_hash: string } | undefined;
    if (!u || !verifyPassword(String(password ?? ""), u.password_hash)) {
      return res.status(401).json({ error: "Usuario o contraseña incorrectos" });
    }
    const token = createSession(db, cfg, u.id);
    res.json({ token, user: { username: u.username, role: u.role } });
  });

  const web = express.Router();
  web.use(requireUser(db));

  web.post("/auth/logout", (req, res) => {
    const h = req.header("authorization")?.slice(7) ?? "";
    db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(sha256(h));
    res.json({ ok: true });
  });

  web.get("/me", (req, res) => res.json(req.user));

  web.get("/stream", (_req, res) => addClient(res));

  web.get("/status", (_req, res) => res.json(statusSnapshot(db, cfg)));

  web.get("/telemetry", (req, res) => {
    res.json(telemetrySeries(db, cfg.deviceId, Number(req.query.minutes ?? 10)));
  });

  web.get("/stats/hourly", (req, res) => {
    const hours = Math.min(Math.max(Number(req.query.hours ?? 12), 1), 72);
    const from = Math.floor((Date.now() - (hours - 1) * 3600_000) / 3600_000) * 3600_000;
    const entradas = db
      .prepare(
        `SELECT (occurred_at / 3600000) * 3600000 AS h, COUNT(*) AS n FROM events
         WHERE type = 'ENTRADA' AND status = 'registrado' AND occurred_at >= ? GROUP BY 1`
      )
      .all(from) as Array<{ h: number; n: number }>;
    const rechazos = db
      .prepare(
        `SELECT (created_at / 3600000) * 3600000 AS h, COUNT(*) AS n FROM validations
         WHERE result = 'denegado' AND created_at >= ? GROUP BY 1`
      )
      .all(from) as Array<{ h: number; n: number }>;
    const out = [];
    for (let h = from; h <= Date.now(); h += 3600_000) {
      out.push({
        hour: h,
        entradas: entradas.find((e) => e.h === h)?.n ?? 0,
        rechazos: rechazos.find((e) => e.h === h)?.n ?? 0,
      });
    }
    res.json(out);
  });

  web.get("/activity", (req, res) => res.json(activityFeed(db, Math.min(Number(req.query.limit ?? 100), 500))));

  web.get("/commands", (req, res) => {
    expireCommands(db);
    const rows = db
      .prepare(`SELECT * FROM commands WHERE device_id = ? ORDER BY id DESC LIMIT ?`)
      .all(cfg.deviceId, Math.min(Number(req.query.limit ?? 30), 200)) as unknown as CommandRow[];
    res.json(rows.map(publicCommand));
  });

  web.post("/commands", requireAdmin, (req, res) => {
    const r = createCommand(db, cfg, cfg.deviceId, req.body ?? {}, req.user!.username);
    res.status(r.status).json(r.body);
  });

  web.get("/config", (_req, res) => res.json(getDeviceConfig(db, cfg.deviceId)));

  web.put("/config", requireAdmin, (req, res) => {
    const r = updateConfig(db, cfg, cfg.deviceId, req.body ?? {}, req.user!.username);
    res.status(r.status).json(r.body);
  });

  // ---- Tarjetas de prueba
  web.get("/cards", (_req, res) => {
    const now = Date.now();
    const rows = db
      .prepare(
        `SELECT c.id, c.uid, c.status, t.alias,
           (SELECT MAX(valid_to) FROM passes p WHERE p.card_id = c.id) AS valid_to,
           (SELECT COUNT(*) FROM passes p WHERE p.card_id = c.id AND p.valid_from <= ? AND p.valid_to >= ?) AS vigente,
           (SELECT MAX(occurred_at) FROM events e WHERE e.card_id = c.id AND e.type = 'ENTRADA' AND e.status = 'registrado') AS last_entry
         FROM cards c JOIN travellers t ON t.id = c.traveller_id ORDER BY c.id`
      )
      .all(now, now);
    res.json(rows);
  });

  web.get("/cards/unknown", (_req, res) => {
    const rows = db
      .prepare(
        `SELECT uid, MAX(created_at) AS last_seen, COUNT(*) AS attempts FROM validations
         WHERE reason = 'NO_REGISTRADA' AND uid NOT IN (SELECT uid FROM cards)
         GROUP BY uid ORDER BY last_seen DESC LIMIT 20`
      )
      .all();
    res.json(rows);
  });

  web.post("/cards", requireAdmin, (req, res) => {
    const uid = normalizeUid(req.body?.uid);
    const alias = String(req.body?.alias ?? "").trim().slice(0, 60);
    const days = Number(req.body?.pass_days ?? 30);
    if (!uid) return res.status(400).json({ error: "UID no válido (tienen que ser 4, 7 o 10 bytes en hexadecimal)" });
    if (!alias) return res.status(400).json({ error: "Pon un alias para el viajero" });
    if (!Number.isFinite(days) || days < 0 || days > 365) return res.status(400).json({ error: "Días de abono entre 0 y 365" });
    if (db.prepare(`SELECT 1 FROM cards WHERE uid = ?`).get(uid)) return res.status(409).json({ error: "Esa tarjeta ya está dada de alta" });
    const now = Date.now();
    db.exec("BEGIN");
    try {
      const t = db.prepare(`INSERT INTO travellers (alias, created_at) VALUES (?, ?)`).run(alias, now);
      const c = db
        .prepare(`INSERT INTO cards (uid, traveller_id, status, created_at) VALUES (?, ?, 'activa', ?)`)
        .run(uid, Number(t.lastInsertRowid), now);
      if (days > 0) {
        db.prepare(`INSERT INTO passes (card_id, name, valid_from, valid_to) VALUES (?, 'Abono (prueba)', ?, ?)`).run(
          Number(c.lastInsertRowid),
          now,
          now + days * DAY
        );
      }
      db.exec("COMMIT");
      res.status(201).json({ id: Number(c.lastInsertRowid), uid });
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  });

  web.patch("/cards/:id", requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (!db.prepare(`SELECT 1 FROM cards WHERE id = ?`).get(id)) return res.status(404).json({ error: "No existe esa tarjeta" });
    const { status, renew_days, expire } = req.body ?? {};
    if (status !== undefined) {
      if (!["activa", "bloqueada"].includes(status)) return res.status(400).json({ error: "Estado no válido" });
      db.prepare(`UPDATE cards SET status = ? WHERE id = ?`).run(status, id);
    }
    if (renew_days !== undefined) {
      const d = Number(renew_days);
      if (!Number.isFinite(d) || d < 1 || d > 365) return res.status(400).json({ error: "Días entre 1 y 365" });
      const now = Date.now();
      db.prepare(`INSERT INTO passes (card_id, name, valid_from, valid_to) VALUES (?, 'Renovación (prueba)', ?, ?)`).run(id, now, now + d * DAY);
    }
    if (expire === true) {
      // Para la demo: deja el abono caducado al instante
      db.prepare(`UPDATE passes SET valid_to = ? WHERE card_id = ? AND valid_to > ?`).run(Date.now() - 1000, id, Date.now());
    }
    res.json({ ok: true });
  });

  web.delete("/cards/:id", requireAdmin, (req, res) => {
    const c = db.prepare(`SELECT traveller_id FROM cards WHERE id = ?`).get(Number(req.params.id)) as { traveller_id: number } | undefined;
    if (!c) return res.status(404).json({ error: "No existe esa tarjeta" });
    db.prepare(`DELETE FROM travellers WHERE id = ?`).run(c.traveller_id);
    res.json({ ok: true });
  });

  app.use("/api", web);

  // ------------------------------------------------------------------ Estáticos
  // Chart.js se sirve desde node_modules: la web funciona aunque el aula no tenga internet
  const chartUmd = join(dirname(require.resolve("chart.js")), "chart.umd.js");
  app.get("/vendor/chart.umd.js", (_req, res) => res.sendFile(chartUmd));
  app.use(express.static(PUBLIC_DIR));

  app.use("/api", (_req: Request, res: Response) => res.status(404).json({ error: "No encontrado" }));
  // Cualquier error no controlado: 500 sin filtrar detalles internos
  app.use((err: unknown, _req: Request, res: Response, _next: unknown) => {
    console.error(err);
    const status = (err as { status?: number })?.status;
    if (status === 400) return res.status(400).json({ error: "JSON mal formado" });
    res.status(500).json({ error: "Error interno del servidor" });
  });

  return app;
}

export function statusSnapshot(db: DB, cfg: Config) {
  const dev = db.prepare(`SELECT * FROM devices WHERE id = ?`).get(cfg.deviceId) as Record<string, unknown>;
  const last = db.prepare(`SELECT * FROM telemetry WHERE device_id = ? ORDER BY id DESC LIMIT 1`).get(cfg.deviceId) as
    | Record<string, unknown>
    | undefined;
  if (last?.sensor_flags) last.sensor_flags = JSON.parse(String(last.sensor_flags));
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const since = startOfDay.getTime();
  const count = (sql: string) => (db.prepare(sql).get(since) as { n: number }).n;
  const lastSeen = Number(dev.last_seen ?? 0);
  return {
    project: {
      name: "NexoPaso",
      subtitle: "Un torno de estación que explica lo que pasa",
      course: "Computación Ubicua · PECL2 · Universidad de Alcalá · 2026/27",
      team: ["Carlos Rodríguez Romero", "Luka Luraschi", "George Buta", "David Docolina Jurju"],
    },
    device: {
      id: dev.id,
      name: dev.name,
      station_id: dev.station_id,
      online: lastSeen > 0 && Date.now() - lastSeen < cfg.onlineWindowMs,
      last_seen: lastSeen || null,
      last_state: dev.last_state ?? null,
      fw_version: dev.fw_version ?? null,
    },
    config: JSON.parse(String(dev.config_json)),
    config_version: dev.config_version,
    last_telemetry: last ?? null,
    today: {
      entradas: count(`SELECT COUNT(*) AS n FROM events WHERE type='ENTRADA' AND status='registrado' AND occurred_at >= ?`),
      rechazos: count(`SELECT COUNT(*) AS n FROM validations WHERE result='denegado' AND created_at >= ?`),
      cancelaciones: count(`SELECT COUNT(*) AS n FROM events WHERE type='CANCELADA' AND occurred_at >= ?`),
      incidencias: count(`SELECT COUNT(*) AS n FROM events WHERE type='INCIDENCIA' AND occurred_at >= ?`),
    },
    pending_commands: (db
      .prepare(`SELECT COUNT(*) AS n FROM commands WHERE device_id = ? AND status IN ('pendiente','enviada')`)
      .get(cfg.deviceId) as { n: number }).n,
    server_time: Date.now(),
  };
}

/** Línea de tiempo unificada para la pestaña de Accesos: validaciones + eventos, lo más nuevo primero. */
export function activityFeed(db: DB, limit: number) {
  return db
    .prepare(
      `SELECT * FROM (
         SELECT v.created_at AS ts, 'validacion' AS kind, v.result AS type, v.reason AS status, v.uid,
                t.alias, NULL AS detail
         FROM validations v LEFT JOIN cards c ON c.id = v.card_id LEFT JOIN travellers t ON t.id = c.traveller_id
         UNION ALL
         SELECT e.occurred_at AS ts, 'evento' AS kind, e.type, e.status, c.uid, t.alias, e.detail_json AS detail
         FROM events e LEFT JOIN cards c ON c.id = e.card_id LEFT JOIN travellers t ON t.id = c.traveller_id
       ) ORDER BY ts DESC LIMIT ?`
    )
    .all(limit)
    .map((r) => {
      const row = r as Record<string, unknown>;
      return {
        ...row,
        message: row.kind === "validacion" ? REASONS[String(row.status)] ?? row.status : undefined,
        detail: row.detail ? JSON.parse(String(row.detail)) : null,
      };
    });
}
