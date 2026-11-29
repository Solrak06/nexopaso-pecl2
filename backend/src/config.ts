// Configuración del servidor. Todo sale de variables de entorno (ver .env.example)
// para no meter contraseñas ni claves en el código.

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`La variable ${name} no es un número: ${v}`);
  return n;
}

function str(name: string, def: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? def : v;
}

export interface Config {
  port: number;
  dbPath: string;
  deviceId: string;
  deviceKey: string;
  stationId: string;
  adminUser: string;
  adminPassword: string;
  /** Tiempo de vida de una autorización de paso (ms). Debe ser algo mayor que la ventana de paso del ESP32. */
  authTtlMs: number;
  /** Margen extra para aceptar una ENTRADA que llega tarde porque estaba en la cola local (sin red). */
  authGraceMs: number;
  /** Tiempo que una orden puede esperar a que el ESP32 la recoja antes de caducar. */
  commandTtlMs: number;
  /** Si una orden se entregó y no llega el ACK en este tiempo, se vuelve a entregar. */
  commandRedeliverMs: number;
  /** El torno se considera "en línea" si mandó telemetría hace menos de esto. */
  onlineWindowMs: number;
  telemetryRetentionDays: number;
  sessionHours: number;
  seedDemo: boolean;
}

export function loadConfig(): Config {
  return {
    port: num("PORT", 8080),
    dbPath: str("DB_PATH", "./data/nexopaso.db"),
    deviceId: str("DEVICE_ID", "torno-01"),
    deviceKey: str("DEVICE_KEY", "cambia-esta-clave"),
    stationId: str("STATION_ID", "EST-ALCALA-01"),
    adminUser: str("ADMIN_USER", "admin"),
    adminPassword: str("ADMIN_PASSWORD", "nexopaso"),
    authTtlMs: num("AUTH_TTL_MS", 8000),
    authGraceMs: num("AUTH_GRACE_MS", 3000),
    commandTtlMs: num("COMMAND_TTL_MS", 30000),
    commandRedeliverMs: num("COMMAND_REDELIVER_MS", 5000),
    onlineWindowMs: num("ONLINE_WINDOW_MS", 7000),
    telemetryRetentionDays: num("TELEMETRY_RETENTION_DAYS", 30),
    sessionHours: num("SESSION_HOURS", 12),
    seedDemo: str("SEED_DEMO", "true") === "true",
  };
}
