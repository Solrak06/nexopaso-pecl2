// Base de datos SQLite. Usamos el módulo node:sqlite que trae Node (desde la 22.13)
// para no tener que compilar nada nativo dentro del contenedor.
// El fichero vive en un volumen de Docker, así que los datos no se pierden al reiniciar.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Config } from "./config.js";
import { DEFAULT_CONFIG } from "./deviceConfig.js";
import { hashPassword } from "./auth.js";

export type DB = DatabaseSync;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- Usuarios de la aplicación web (administradores y consulta)
CREATE TABLE IF NOT EXISTS web_users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','viewer')),
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES web_users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

-- Viajeros de prueba (solo un alias, nada de datos personales reales)
CREATE TABLE IF NOT EXISTS travellers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  alias      TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cards (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  uid          TEXT NOT NULL UNIQUE,
  traveller_id INTEGER NOT NULL REFERENCES travellers(id) ON DELETE CASCADE,
  status       TEXT NOT NULL CHECK (status IN ('activa','bloqueada')),
  created_at   INTEGER NOT NULL
);

-- Abonos ficticios asociados a una tarjeta
CREATE TABLE IF NOT EXISTS passes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id    INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  valid_from INTEGER NOT NULL,
  valid_to   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id           TEXT PRIMARY KEY,
  station_id   TEXT NOT NULL,
  name         TEXT NOT NULL,
  config_json  TEXT NOT NULL,
  config_version INTEGER NOT NULL DEFAULT 1,
  last_seen    INTEGER,
  last_state   TEXT,
  fw_version   TEXT
);

-- Todas las lecturas de sensores y el estado de los actuadores
CREATE TABLE IF NOT EXISTS telemetry (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id      TEXT NOT NULL,
  ts             INTEGER NOT NULL,
  state          TEXT NOT NULL,
  mode           TEXT,
  distance_cm    REAL,
  lux            REAL,
  beam_blocked   INTEGER,
  gate_open      INTEGER,
  gate_angle     INTEGER,
  led_green      INTEGER,
  led_red        INTEGER,
  led_guide      INTEGER,
  brightness     INTEGER,
  buzzer         INTEGER,
  rssi           INTEGER,
  pending_events INTEGER,
  sensor_flags   TEXT
);
CREATE INDEX IF NOT EXISTS idx_telemetry_dev_ts ON telemetry(device_id, ts);

-- Cada intento de validación (aceptado o no). Sirve para el historial y para dar de alta tarjetas desconocidas.
CREATE TABLE IF NOT EXISTS validations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id   TEXT NOT NULL,
  request_id  TEXT NOT NULL,
  uid         TEXT NOT NULL,
  card_id     INTEGER,
  result      TEXT NOT NULL CHECK (result IN ('permitido','denegado')),
  reason      TEXT NOT NULL,
  auth_id     TEXT,
  created_at  INTEGER NOT NULL,
  UNIQUE (device_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_validations_ts ON validations(created_at);

-- Autorizaciones temporales de paso (una por validación aceptada, de un solo uso)
CREATE TABLE IF NOT EXISTS authorizations (
  id           TEXT PRIMARY KEY,
  card_id      INTEGER NOT NULL,
  device_id    TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  consumed_at  INTEGER,
  cancelled_at INTEGER
);

-- Eventos que manda el torno: entradas, cancelaciones e incidencias
CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,
  device_id   TEXT NOT NULL,
  type        TEXT NOT NULL,
  auth_id     TEXT,
  card_id     INTEGER,
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  status      TEXT NOT NULL,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(occurred_at);
-- Garantiza a nivel de base de datos que una autorización solo genera UNA entrada
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_one_entry
  ON events(auth_id) WHERE type = 'ENTRADA' AND status = 'registrado';

-- Órdenes enviadas desde la web al torno
CREATE TABLE IF NOT EXISTS commands (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id    TEXT NOT NULL,
  type         TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('pendiente','enviada','ejecutada','rechazada','caducada')),
  sent_at      INTEGER,
  acked_at     INTEGER,
  result_json  TEXT
);
CREATE INDEX IF NOT EXISTS idx_commands_dev_status ON commands(device_id, status);
`;

export function openDb(cfg: Config): DB {
  if (cfg.dbPath !== ":memory:") mkdirSync(dirname(cfg.dbPath), { recursive: true });
  const db = new DatabaseSync(cfg.dbPath);
  db.exec(SCHEMA);
  seed(db, cfg);
  return db;
}

/** Ejecuta varias sentencias como una única transacción. */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

const DAY = 24 * 3600 * 1000;

function seed(db: DB, cfg: Config) {
  const now = Date.now();

  // El torno de la maqueta
  db.prepare(
    `INSERT OR IGNORE INTO devices (id, station_id, name, config_json) VALUES (?, ?, ?, ?)`
  ).run(cfg.deviceId, cfg.stationId, "Torno de la maqueta", JSON.stringify(DEFAULT_CONFIG));

  // Administrador inicial (la contraseña sale del .env)
  const admin = db.prepare(`SELECT id FROM web_users WHERE username = ?`).get(cfg.adminUser);
  if (!admin) {
    db.prepare(`INSERT INTO web_users (username, password_hash, role, created_at) VALUES (?, ?, 'admin', ?)`).run(
      cfg.adminUser,
      hashPassword(cfg.adminPassword),
      now
    );
  }

  if (!cfg.seedDemo) return;
  const any = db.prepare(`SELECT COUNT(*) AS n FROM travellers`).get() as { n: number };
  if (any.n > 0) return;

  // Datos de prueba: uno de cada caso para poder enseñarlos en la demo y con el simulador.
  const demo: Array<{ alias: string; uid: string; status: "activa" | "bloqueada"; pass?: [number, number] }> = [
    { alias: "Viajera Ana (abono vigente)", uid: "DE:AD:BE:EF", status: "activa", pass: [-5, 30] },
    { alias: "Viajero Luis (abono caducado)", uid: "CA:FE:00:01", status: "activa", pass: [-60, -1] },
    { alias: "Viajera Marta (tarjeta bloqueada)", uid: "0B:10:C0:DE", status: "bloqueada", pass: [-5, 30] },
    { alias: "Viajero Pablo (sin abono)", uid: "FA:CE:B0:0C", status: "activa" },
  ];
  tx(db, () => {
    for (const d of demo) {
      const t = db.prepare(`INSERT INTO travellers (alias, created_at) VALUES (?, ?)`).run(d.alias, now);
      const c = db
        .prepare(`INSERT INTO cards (uid, traveller_id, status, created_at) VALUES (?, ?, ?, ?)`)
        .run(d.uid, Number(t.lastInsertRowid), d.status, now);
      if (d.pass) {
        db.prepare(`INSERT INTO passes (card_id, name, valid_from, valid_to) VALUES (?, ?, ?, ?)`).run(
          Number(c.lastInsertRowid),
          "Abono mensual (prueba)",
          now + d.pass[0] * DAY,
          now + d.pass[1] * DAY
        );
      }
    }
  });
}
