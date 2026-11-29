// Pruebas de la API con el runner que trae Node (node --test).
// Cada bloque comprueba un requisito de la PECL1 (RF/RNF) contra el servidor de verdad con BD en memoria.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { createApp } from "../src/app.js";

process.env.DB_PATH = ":memory:";
process.env.DEVICE_KEY = "clave-de-test";
process.env.ADMIN_PASSWORD = "test-admin";
process.env.AUTH_TTL_MS = "1500";
process.env.AUTH_GRACE_MS = "500";

const cfg = loadConfig();
const db = openDb(cfg);
let server: Server;
let base = "";
let token = "";

const DEV = { "x-device-id": cfg.deviceId, "x-device-key": cfg.deviceKey, "content-type": "application/json" };

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const dev = (m: string, p: string, b?: unknown) => call(m, p, b, DEV);
const web = (m: string, p: string, b?: unknown) => call(m, p, b, { authorization: `Bearer ${token}` });

let seq = 0;
const rid = () => `req-${Date.now()}-${seq++}`;
const eid = () => `evt${Date.now()}x${seq++}`;

before(async () => {
  server = createApp(db, cfg).listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const r = await call("POST", "/api/auth/login", { username: "admin", password: "test-admin" });
  token = r.body.token;
});
after(() => server.close());

test("el dispositivo sin clave correcta no entra", async () => {
  const r = await call("POST", "/api/device/validate", { request_id: rid(), uid: "DE:AD:BE:EF" }, {
    "x-device-id": cfg.deviceId,
    "x-device-key": "mala",
  });
  assert.equal(r.status, 401);
});

test("RF01/RF02: cada tipo de tarjeta da su motivo", async () => {
  const casos: Array<[string, string, string]> = [
    ["de ad be ef", "permitido", "OK"],
    ["CA:FE:00:01", "denegado", "CADUCADA"],
    ["0B10C0DE", "denegado", "BLOQUEADA"],
    ["FA:CE:B0:0C", "denegado", "SIN_TITULO"],
    ["11:22:33:44", "denegado", "NO_REGISTRADA"],
    ["123", "denegado", "UID_INVALIDO"],
  ];
  for (const [uid, result, reason] of casos) {
    const r = await dev("POST", "/api/device/validate", { request_id: rid(), uid });
    assert.equal(r.status, 200);
    assert.equal(r.body.result, result, uid);
    assert.equal(r.body.reason, reason, uid);
    assert.equal(Boolean(r.body.auth_id), result === "permitido");
  }
});

test("la misma request_id devuelve la misma respuesta (reintento del ESP32)", async () => {
  const id = rid();
  const a = await dev("POST", "/api/device/validate", { request_id: id, uid: "DE:AD:BE:EF" });
  const b = await dev("POST", "/api/device/validate", { request_id: id, uid: "DE:AD:BE:EF" });
  assert.equal(a.body.auth_id, b.body.auth_id);
});

test("RF05/RF07: una autorización da UNA entrada aunque se reenvíe el evento", async () => {
  const v = await dev("POST", "/api/device/validate", { request_id: rid(), uid: "DE:AD:BE:EF" });
  const ev = { event_id: eid(), type: "ENTRADA", auth_id: v.body.auth_id };
  const r1 = await dev("POST", "/api/device/events", ev);
  const r2 = await dev("POST", "/api/device/events", ev); // mismo event_id: duplicado
  const r3 = await dev("POST", "/api/device/events", { ...ev, event_id: eid() }); // otro evento con la misma auth
  assert.equal(r1.body.status, "registrado");
  assert.equal(r2.body.status, "duplicado");
  assert.equal(r3.body.status, "rechazado");
  assert.equal(r3.body.reason, "AUTORIZACION_YA_USADA");
  const n = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE auth_id = ? AND type='ENTRADA' AND status='registrado'`).get(v.body.auth_id) as { n: number };
  assert.equal(n.n, 1);
});

test("RF06: una autorización cancelada ya no sirve para entrar", async () => {
  const v = await dev("POST", "/api/device/validate", { request_id: rid(), uid: "DE:AD:BE:EF" });
  await dev("POST", "/api/device/events", { event_id: eid(), type: "CANCELADA", auth_id: v.body.auth_id });
  const r = await dev("POST", "/api/device/events", { event_id: eid(), type: "ENTRADA", auth_id: v.body.auth_id });
  assert.equal(r.body.status, "rechazado");
  assert.equal(r.body.reason, "AUTORIZACION_CANCELADA");
});

test("RF14: entrada que llega tarde desde la cola local se acepta si pasó dentro de la ventana", async () => {
  const v = await dev("POST", "/api/device/validate", { request_id: rid(), uid: "DE:AD:BE:EF" });
  await new Promise((r) => setTimeout(r, 2200)); // la autorización ya caducó en el servidor…
  // …pero el ESP32 dice que el paso ocurrió hace 2 s, dentro de la ventana
  const ok = await dev("POST", "/api/device/events", { event_id: eid(), type: "ENTRADA", auth_id: v.body.auth_id, age_ms: 1900 });
  assert.equal(ok.body.status, "registrado");
  const v2 = await dev("POST", "/api/device/validate", { request_id: rid(), uid: "DE:AD:BE:EF" });
  await new Promise((r) => setTimeout(r, 2200));
  const late = await dev("POST", "/api/device/events", { event_id: eid(), type: "ENTRADA", auth_id: v2.body.auth_id, age_ms: 0 });
  assert.equal(late.body.status, "rechazado");
  assert.equal(late.body.reason, "FUERA_DE_VENTANA");
});

test("lote de eventos (vaciado de cola) e incidencias", async () => {
  const r = await dev("POST", "/api/device/events", {
    events: [
      { event_id: eid(), type: "INCIDENCIA", detail: { kind: "PASO_SIN_AUTORIZACION" } },
      { event_id: eid(), type: "REINICIO" },
      { event_id: "x", type: "ENTRADA" },
    ],
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.results[0].status, "registrado");
  assert.equal(r.body.results[1].status, "registrado");
  assert.ok(r.body.results[2].error);
});

test("telemetría se guarda, valores imposibles quedan como null", async () => {
  const r = await dev("POST", "/api/device/telemetry", {
    state: "REPOSO", mode: "auto", distance_cm: 999, lux: 320.5, beam_blocked: false, gate_open: false,
    gate_angle: 0, led_green: false, led_red: false, led_guide: true, brightness: 60, buzzer: false, rssi: -61,
  });
  assert.equal(r.status, 200);
  assert.equal(typeof r.body.config_version, "number");
  const last = db.prepare(`SELECT * FROM telemetry ORDER BY id DESC LIMIT 1`).get() as Record<string, unknown>;
  assert.equal(last.distance_cm, null);
  assert.equal(last.lux, 320.5);
  const s = await web("GET", "/api/status");
  assert.equal(s.body.device.online, true);
});

test("órdenes: abrir a mano solo en mantenimiento; ciclo pendiente→enviada→ejecutada", async () => {
  const no = await web("POST", "/api/commands", { type: "open_gate" });
  assert.equal(no.status, 409);

  const cfgRes = await web("PUT", "/api/config", { mode: "mantenimiento" });
  assert.equal(cfgRes.status, 201);
  assert.equal(cfgRes.body.type, "set_config");

  const open = await web("POST", "/api/commands", { type: "open_gate" });
  assert.equal(open.status, 201);

  const got = await dev("GET", "/api/device/commands");
  const types = got.body.commands.map((c: { type: string }) => c.type);
  assert.deepEqual(types, ["set_config", "open_gate"]);
  assert.equal(got.body.commands[0].payload.config.mode, "mantenimiento");

  // no se vuelven a entregar inmediatamente
  const again = await dev("GET", "/api/device/commands");
  assert.equal(again.body.commands.length, 0);

  for (const c of got.body.commands) {
    const a = await dev("POST", `/api/device/commands/${c.id}/ack`, { ok: true, result: { state: "MANTENIMIENTO" } });
    assert.equal(a.body.status, "ejecutada");
  }
  const list = await web("GET", "/api/commands");
  assert.equal(list.body[0].status, "ejecutada");

  // con el torno fuera de "auto" no se valida a nadie
  const v = await dev("POST", "/api/device/validate", { request_id: rid(), uid: "DE:AD:BE:EF" });
  assert.equal(v.body.reason, "FUERA_DE_SERVICIO");
  await web("PUT", "/api/config", { mode: "auto" });
});

test("umbrales incoherentes se rechazan", async () => {
  const r = await web("PUT", "/api/config", { approach_cm: 40, approach_exit_cm: 30 });
  assert.equal(r.status, 400);
  const r2 = await web("PUT", "/api/config", { inventado: 1 });
  assert.equal(r2.status, 400);
});

test("RNF05: sin sesión no se ve nada y un viewer no puede mandar órdenes", async () => {
  const anon = await call("GET", "/api/status");
  assert.equal(anon.status, 401);
  db.prepare(`INSERT INTO web_users (username, password_hash, role, created_at) VALUES ('lector', ?, 'viewer', 0)`).run(
    (await import("../src/auth.js")).hashPassword("lector")
  );
  const l = await call("POST", "/api/auth/login", { username: "lector", password: "lector" });
  const r = await call("POST", "/api/commands", { type: "beep" }, { authorization: `Bearer ${l.body.token}` });
  assert.equal(r.status, 403);
});

test("alta de una tarjeta desconocida desde la web", async () => {
  await dev("POST", "/api/device/validate", { request_id: rid(), uid: "AA BB CC DD" });
  const unk = await web("GET", "/api/cards/unknown");
  assert.ok(unk.body.some((u: { uid: string }) => u.uid === "AA:BB:CC:DD"));
  const add = await web("POST", "/api/cards", { uid: "aabbccdd", alias: "Tarjeta de David", pass_days: 30 });
  assert.equal(add.status, 201);
  const v = await dev("POST", "/api/device/validate", { request_id: rid(), uid: "AA:BB:CC:DD" });
  assert.equal(v.body.result, "permitido");
});
