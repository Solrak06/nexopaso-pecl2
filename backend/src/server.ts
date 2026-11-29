// Punto de entrada: abre la base de datos, arranca el servidor HTTP y
// lanza las tareas de mantenimiento (caducar órdenes, avisar si el torno se desconecta, limpiar telemetría vieja).

import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { createApp, statusSnapshot } from "./app.js";
import { expireCommands } from "./commands.js";
import { purgeOldTelemetry } from "./telemetry.js";
import { broadcast } from "./sse.js";

const cfg = loadConfig();
if (cfg.deviceKey === "cambia-esta-clave") {
  console.warn("[aviso] DEVICE_KEY tiene el valor por defecto. Cámbiala en el .env antes de usarlo en serio.");
}
const db = openDb(cfg);
const app = createApp(db, cfg);

const server = app.listen(cfg.port, () => {
  console.log(`NexoPaso escuchando en http://0.0.0.0:${cfg.port}  (BD: ${cfg.dbPath}, torno: ${cfg.deviceId})`);
});

// Cada 3 s: caduca órdenes viejas y, si el torno cambia de en línea a desconectado, avisa a la web.
let wasOnline: boolean | null = null;
setInterval(() => {
  try {
    expireCommands(db);
    const s = statusSnapshot(db, cfg);
    if (s.device.online !== wasOnline) {
      wasOnline = s.device.online;
      broadcast("status", s);
    }
  } catch (e) {
    console.error("Error en la tarea periódica", e);
  }
}, 3000).unref();

setInterval(() => purgeOldTelemetry(db, cfg.telemetryRetentionDays), 3600_000).unref();

function shutdown() {
  console.log("Cerrando…");
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
