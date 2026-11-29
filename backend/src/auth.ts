// Autenticación: contraseñas con scrypt (con sal), sesiones con token aleatorio
// y comprobación de la clave del dispositivo en tiempo constante.

import { randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import type { DB } from "./db.js";
import type { Config } from "./config.js";

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [alg, saltHex, hashHex] = stored.split("$");
  if (alg !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const got = scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  return timingSafeEqual(expected, got);
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export interface WebUser {
  id: number;
  username: string;
  role: "admin" | "viewer";
}

declare module "express-serve-static-core" {
  interface Request {
    user?: WebUser;
    deviceId?: string;
  }
}

export function createSession(db: DB, cfg: Config, userId: number): string {
  const token = randomBytes(32).toString("hex");
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`).run(
    sha256(token),
    userId,
    Date.now() + cfg.sessionHours * 3600 * 1000
  );
  return token;
}

export function userFromToken(db: DB, token: string | undefined): WebUser | undefined {
  if (!token) return undefined;
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.role FROM sessions s JOIN web_users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`
    )
    .get(sha256(token), Date.now()) as WebUser | undefined;
  return row;
}

function bearer(req: Request): string | undefined {
  const h = req.header("authorization");
  if (h?.startsWith("Bearer ")) return h.slice(7);
  // EventSource (SSE) no deja mandar cabeceras, así que también aceptamos ?token=
  if (typeof req.query.token === "string") return req.query.token;
  return undefined;
}

export function requireUser(db: DB) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = userFromToken(db, bearer(req));
    if (!user) return res.status(401).json({ error: "Tienes que iniciar sesión" });
    req.user = user;
    next();
  };
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "Solo un administrador puede hacer esto" });
  next();
}

/** El ESP32 se identifica con X-Device-Id y X-Device-Key en cada petición. */
export function requireDevice(cfg: Config) {
  return (req: Request, res: Response, next: NextFunction) => {
    const id = req.header("x-device-id") ?? "";
    const key = req.header("x-device-key") ?? "";
    if (id !== cfg.deviceId || !safeEqual(key, cfg.deviceKey)) {
      return res.status(401).json({ error: "Dispositivo no autorizado" });
    }
    req.deviceId = id;
    next();
  };
}

/** Limitador muy simple de intentos de login por IP (contra fuerza bruta). */
export function loginLimiter(maxPerMinute = 8) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip ?? "?";
    const now = Date.now();
    const list = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= maxPerMinute) {
      return res.status(429).json({ error: "Demasiados intentos, espera un minuto" });
    }
    list.push(now);
    hits.set(ip, list);
    next();
  };
}
