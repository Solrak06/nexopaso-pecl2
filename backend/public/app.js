// Aplicación web de NexoPaso. JavaScript sin frameworks: pide datos a la API,
// escucha el canal en directo (SSE) y manda órdenes al torno.
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

// ---------------------------------------------------------------- estado local
let token = null;
let me = null;
let config = null;
let sensorChart = null;
let hourlyChart = null;
let rangeMin = 5;
let actFilter = "all";
let stream = null;
let lastStatus = null;

try { token = localStorage.getItem("nexopaso_token"); } catch { /* navegador sin almacenamiento */ }

// ---------------------------------------------------------------- utilidades
function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const hhmmss = (t) => new Date(t).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const hhmm = (t) => new Date(t).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
const fecha = (t) => new Date(t).toLocaleString("es-ES", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
function hace(t) {
  if (!t) return "nunca";
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 5) return "ahora mismo";
  if (s < 60) return `hace ${s} s`;
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  return fecha(t);
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), 3500);
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) { logout(false); throw new Error("Sesión caducada"); }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Error ${res.status}`);
  return data;
}

// ---------------------------------------------------------------- textos de estados
const STATES = {
  ARRANQUE: ["", "Arrancando", "El ESP32 se está iniciando."],
  REPOSO: ["", "En reposo", "Esperando a que llegue alguien."],
  VALIDANDO: ["warn", "Validando", "Comprobando la tarjeta con el servidor…"],
  AUTORIZADO: ["ok", "Puede pasar", "Tarjeta válida. Barrera abierta, esperando a que cruce."],
  PASANDO: ["ok", "Pasando", "La barrera IR detecta a la persona cruzando."],
  CERRANDO: ["info", "Cerrando", "Paso completado, la barrera vuelve a su sitio."],
  RECHAZADO: ["bad", "Acceso denegado", "La tarjeta no vale (mira Accesos para ver el motivo)."],
  SIN_RED: ["warn", "Sin conexión", "El torno no llega al servidor. No deja pasar a nadie nuevo."],
  BLOQUEADO: ["bad", "Bloqueado", "Modo bloqueado desde la web: no pasa nadie."],
  MANTENIMIENTO: ["violet", "Mantenimiento", "No valida tarjetas. La barrera se controla desde la web."],
  EMERGENCIA: ["bad", "Emergencia", "Barrera abierta para evacuar. Los pasos se registran como paso libre."],
  ERROR: ["bad", "Fallo", "Un sensor importante no responde. El torno no deja pasar."],
};
const MODE_TXT = { auto: "automático", bloqueado: "bloqueado", mantenimiento: "mantenimiento", emergencia: "emergencia" };
const MODE_CLS = { auto: "ok", bloqueado: "bad", mantenimiento: "violet", emergencia: "bad" };

// ---------------------------------------------------------------- login
async function login(ev) {
  ev.preventDefault();
  const f = new FormData(ev.target);
  $("#login-error").textContent = "";
  try {
    const r = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: f.get("username"), password: f.get("password") }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error);
    token = data.token;
    try { localStorage.setItem("nexopaso_token", token); } catch { /* sin almacenamiento */ }
    start();
  } catch (e) {
    $("#login-error").textContent = e.message;
  }
}

function logout(callApi = true) {
  if (callApi && token) fetch("/api/auth/logout", { method: "POST", headers: { authorization: `Bearer ${token}` } }).catch(() => {});
  token = null;
  try { localStorage.removeItem("nexopaso_token"); } catch { /* nada */ }
  if (stream) stream.close();
  $("#app").classList.add("hidden");
  $("#login").classList.remove("hidden");
}

// ---------------------------------------------------------------- arranque
async function start() {
  try {
    me = await api("GET", "/api/me");
  } catch {
    return logout(false);
  }
  $("#login").classList.add("hidden");
  $("#app").classList.remove("hidden");
  $("#who").textContent = `${me.username} (${me.role === "admin" ? "admin" : "consulta"})`;
  const isAdmin = me.role === "admin";
  $$(".admin-only").forEach((el) => el.classList.toggle("hidden", !isAdmin));
  $(".viewer-note").classList.toggle("hidden", isAdmin);

  initCharts();
  await Promise.all([loadStatus(), loadSeries(), loadHourly(), loadCommands(), loadActivity(), loadCards()]);
  openStream();
}

function openStream() {
  if (stream) stream.close();
  stream = new EventSource(`/api/stream?token=${encodeURIComponent(token)}`);
  stream.addEventListener("telemetry", (e) => onTelemetry(JSON.parse(e.data)));
  stream.addEventListener("activity", () => { loadActivity(); loadStatus(); loadHourly(); loadCards(); });
  stream.addEventListener("command", (e) => onCommand(JSON.parse(e.data)));
  stream.addEventListener("config", (e) => { const d = JSON.parse(e.data); config = d.config; renderConfig(); });
  stream.addEventListener("status", (e) => renderStatus(JSON.parse(e.data)));
}

// Por si se pierde algún mensaje en directo, refrescamos el estado cada 5 s.
setInterval(() => { if (token && !$("#app").classList.contains("hidden")) loadStatus().catch(() => {}); }, 5000);

// ---------------------------------------------------------------- estado
async function loadStatus() {
  renderStatus(await api("GET", "/api/status"));
}

function renderStatus(s) {
  lastStatus = s;
  config = s.config;
  const on = s.device.online;
  const op = $("#online-pill");
  op.className = `pill ${on ? "ok" : "bad"}`;
  op.textContent = on ? "ESP32 conectado" : "ESP32 desconectado";
  renderConfig();
  $("#station").textContent = s.device.station_id;
  $("#last-seen").textContent = hace(s.device.last_seen);
  $("#c-in").textContent = s.today.entradas;
  $("#c-rej").textContent = s.today.rechazos;
  $("#c-can").textContent = s.today.cancelaciones;
  $("#c-inc").textContent = s.today.incidencias;
  $("#project-sub").textContent = s.project.course;
  $("#p-name").textContent = s.project.name;
  $("#p-sub").textContent = s.project.subtitle;
  $("#p-course").textContent = s.project.course;
  $("#p-team").innerHTML = s.project.team.map((n) => `<li>${esc(n)}</li>`).join("");
  $("#p-device").textContent = s.device.fw_version ? `${s.device.id} · ${s.device.station_id} · firmware ${s.device.fw_version} · config v${s.config_version}` : `${s.device.id} · ${s.device.station_id} · todavía no se ha conectado`;
  if (on && s.last_telemetry) renderTelemetry(s.last_telemetry, true);
  else renderOffline();
}

function renderHero(state, online) {
  const hero = $("#hero");
  if (!online) {
    hero.className = "hero bad";
    $("#hero-state").textContent = "ESP32 no encontrado";
    $("#hero-text").textContent = lastStatus?.device.last_seen
      ? `No llegan datos del torno desde ${hace(lastStatus.device.last_seen)}. Comprueba que el ESP32 está encendido (USB o fuente) y conectado al Wi-Fi.`
      : "Todavía no ha llegado nada del ESP32. Enciéndelo (USB o fuente) o lanza el simulador.";
    return;
  }
  const [cls, title, text] = STATES[state] ?? ["", state, ""];
  hero.className = `hero ${cls}`;
  $("#hero-state").textContent = title;
  $("#hero-text").textContent = text;
}

function onTelemetry(t) {
  renderTelemetry(t, true);
  $("#last-seen").textContent = "ahora mismo";
  if (lastStatus) lastStatus.device.last_seen = t.ts;
  const op = $("#online-pill");
  op.className = "pill ok";
  op.textContent = "ESP32 conectado";
  pushPoint(t);
}

// Qué módulos responden, para ver de un vistazo lo que falta por conectar
let beamVisto = false;
function renderModulos(t) {
  const f = t?.sensor_flags || {};
  if (t?.beam_blocked) beamVisto = true;
  const filas = t ? [
    ["ESP32 y Wi-Fi", "ok", t.rssi == null ? "conectado" : `conectado · ${t.rssi} dBm`],
    ["Lector RFID (RC522)", f.rfid === false ? "bad" : "ok", f.rfid === false ? "no responde" : "detectado"],
    ["Distancia (HC-SR04)", f.distance === false || t.distance_cm == null ? "bad" : "ok", f.distance === false || t.distance_cm == null ? "sin eco: revisar cableado" : "midiendo"],
    ["Luz (BH1750)", f.light === false || t.lux == null ? "bad" : "ok", f.light === false || t.lux == null ? "no responde" : "midiendo"],
    ["Sensor de paso (IR)", beamVisto ? "ok" : "warn", beamVisto ? "detectado" : "sin comprobar: pasa la mano por delante"],
  ] : [["ESP32", "bad", "no encontrado"]];
  $("#modulos").innerHTML = filas.map(([n, c, d]) => `<li class="${c}"><b>${esc(n)}</b><span>${esc(d)}</span></li>`).join("");
}

function renderTelemetry(t, online) {
  renderHero(t.state, online);
  renderModulos(t);
  const flags = t.sensor_flags || {};
  const dist = t.distance_cm;
  $("#v-dist").textContent = dist == null ? "—" : Math.round(dist);
  $("#v-dist-foot").textContent = flags.distance === false ? "⚠ lectura no válida" : dist == null ? "sin eco" : (config && dist < config.approach_cm ? "alguien se acerca" : "nadie cerca");
  $("#v-lux").textContent = t.lux == null ? "—" : Math.round(t.lux);
  $("#v-lux-foot").textContent = flags.light === false ? "⚠ sensor sin respuesta" : t.lux == null ? "—" : t.lux < (config?.lux_low ?? 50) ? "poca luz" : t.lux > (config?.lux_high ?? 500) ? "mucha luz" : "luz normal";
  $("#v-beam").textContent = t.beam_blocked == null ? "—" : t.beam_blocked ? "CORTADO" : "libre";
  $("#v-beam").style.color = t.beam_blocked ? "var(--warn)" : "";
  const rfidOk = flags.rfid !== false;
  $("#v-rfid").textContent = rfidOk ? "OK" : "FALLO";
  $("#v-rfid").style.color = rfidOk ? "" : "var(--bad)";
  $("#a-gate").textContent = t.gate_open == null ? "—" : t.gate_open ? "Abierta" : "Cerrada";
  $("#a-gate-foot").textContent = t.gate_angle == null ? "" : `servo a ${t.gate_angle}°`;
  $("#a-green").classList.toggle("on", !!t.led_green);
  $("#a-red").classList.toggle("on", !!t.led_red);
  $("#a-guide").classList.toggle("on", !!t.led_guide);
  $("#a-buzz").classList.toggle("on", !!t.buzzer);
  $("#a-bright").textContent = t.brightness == null ? "brillo —" : `brillo ${t.brightness}%`;
  $("#rssi").textContent = t.rssi == null ? "—" : `${t.rssi} dBm`;
  $("#queue").textContent = t.pending_events ?? "—";
}

// Sin conexión: nada de enseñar las últimas lecturas como si fueran actuales
function renderOffline() {
  renderHero(null, false);
  renderModulos(null);
  for (const id of ["#v-dist", "#v-lux", "#v-beam", "#v-rfid", "#a-gate", "#rssi", "#queue"]) {
    $(id).textContent = "—";
    $(id).style.color = "";
  }
  for (const id of ["#v-dist-foot", "#v-lux-foot", "#a-gate-foot"]) $(id).textContent = "sin conexión";
  $("#v-rfid-foot").textContent = "sin conexión";
  $("#a-bright").textContent = "brillo —";
  for (const id of ["#a-green", "#a-red", "#a-guide", "#a-buzz"]) $(id).classList.remove("on");
}

// ---------------------------------------------------------------- gráficas
function css(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

function initCharts() {
  if (sensorChart) return;
  Chart.defaults.color = css("--muted");
  Chart.defaults.borderColor = css("--line");
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  sensorChart = new Chart($("#chart-sensors"), {
    type: "line",
    data: {
      labels: [],
      datasets: [
        { label: "Distancia (cm)", data: [], borderColor: css("--chart-a"), backgroundColor: css("--chart-a"), yAxisID: "y", tension: .25, pointRadius: 0, borderWidth: 2, spanGaps: true },
        { label: "Luz (lux)", data: [], borderColor: css("--chart-b"), backgroundColor: css("--chart-b"), yAxisID: "y1", tension: .25, pointRadius: 0, borderWidth: 2, spanGaps: true },
        { label: "Haz cortado", data: [], borderColor: "#dc2626", backgroundColor: "rgba(220,38,38,.12)", yAxisID: "y2", stepped: true, fill: true, pointRadius: 0, borderWidth: 1 },
      ],
    },
    options: {
      animation: false, maintainAspectRatio: false, interaction: { mode: "index", intersect: false },
      scales: {
        x: { ticks: { maxTicksLimit: 8, maxRotation: 0 } },
        y: { position: "left", title: { display: true, text: "cm" }, min: 0 },
        y1: { position: "right", title: { display: true, text: "lux" }, min: 0, grid: { drawOnChartArea: false } },
        y2: { display: false, min: 0, max: 1 },
      },
      plugins: { legend: { position: "bottom" } },
    },
  });
  hourlyChart = new Chart($("#chart-hourly"), {
    type: "bar",
    data: { labels: [], datasets: [
      { label: "Entradas", data: [], backgroundColor: "#18794e", borderRadius: 2 },
      { label: "Rechazos", data: [], backgroundColor: "#c42b2b", borderRadius: 2 },
    ] },
    options: { animation: false, maintainAspectRatio: false, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }, plugins: { legend: { position: "bottom" } } },
  });
}

async function loadSeries() {
  const rows = await api("GET", `/api/telemetry?minutes=${rangeMin}`);
  const c = sensorChart.data;
  c.labels = rows.map((r) => (rangeMin > 60 ? hhmm(r.ts) : hhmmss(r.ts)));
  c.datasets[0].data = rows.map((r) => r.distance_cm);
  c.datasets[1].data = rows.map((r) => r.lux);
  c.datasets[2].data = rows.map((r) => r.beam_blocked);
  sensorChart.update();
}

function pushPoint(t) {
  if (!sensorChart || rangeMin > 15) return; // en rangos largos la serie viene agrupada; se refresca al cambiar
  const c = sensorChart.data;
  c.labels.push(hhmmss(t.ts));
  c.datasets[0].data.push(t.distance_cm);
  c.datasets[1].data.push(t.lux);
  c.datasets[2].data.push(t.beam_blocked);
  const max = (rangeMin * 60) / 2; // un punto cada ~2 s
  while (c.labels.length > max) { c.labels.shift(); c.datasets.forEach((d) => d.data.shift()); }
  sensorChart.update("none");
}

async function loadHourly() {
  const rows = await api("GET", "/api/stats/hourly?hours=12");
  hourlyChart.data.labels = rows.map((r) => hhmm(r.hour));
  hourlyChart.data.datasets[0].data = rows.map((r) => r.entradas);
  hourlyChart.data.datasets[1].data = rows.map((r) => r.rechazos);
  hourlyChart.update();
}

// ---------------------------------------------------------------- control
function renderConfig() {
  if (!config) return;
  const mp = $("#mode-pill");
  mp.className = `pill ${MODE_CLS[config.mode] ?? ""}`;
  mp.textContent = `modo ${MODE_TXT[config.mode] ?? config.mode}`;
  $$("#modes button").forEach((b) => b.classList.toggle("on", b.dataset.mode === config.mode));
  const isAdmin = me?.role === "admin";
  $$("#modes button").forEach((b) => (b.disabled = !isAdmin));
  $$("[data-cmd]").forEach((b) => {
    const manual = b.dataset.cmd === "open_gate" || b.dataset.cmd === "close_gate";
    b.disabled = !isAdmin || (manual && config.mode !== "mantenimiento");
  });
  const f = $("#cfg-form");
  if (document.activeElement && f.contains(document.activeElement)) return; // no pisar lo que está escribiendo
  f.approach_cm.value = config.approach_cm;
  f.approach_exit_cm.value = config.approach_exit_cm;
  f.pass_window_s.value = config.pass_window_ms / 1000;
  f.lux_low.value = config.lux_low;
  f.lux_high.value = config.lux_high;
  f.brightness_min.value = config.brightness_min;
  f.brightness_max.value = config.brightness_max;
  f.beam_stuck_s.value = config.beam_stuck_ms / 1000;
  f.buzzer_enabled.checked = config.buzzer_enabled;
  $$("input, button", f).forEach((el) => (el.disabled = !isAdmin));
}

async function setMode(mode) {
  if (mode === config?.mode) return;
  if (mode === "emergencia" && !confirm("¿Poner el torno en EMERGENCIA? La barrera se quedará abierta.")) return;
  if (mode === "bloqueado" && !confirm("¿Bloquear el torno? Nadie podrá pasar.")) return;
  try {
    await api("PUT", "/api/config", { mode });
    toast(`Orden enviada: modo ${MODE_TXT[mode]}`);
  } catch (e) { toast(e.message); }
}

async function sendCommand(btn) {
  const body = { type: btn.dataset.cmd };
  if (btn.dataset.pattern) body.payload = { pattern: btn.dataset.pattern };
  try {
    const c = await api("POST", "/api/commands", body);
    toast(`Orden #${c.id} enviada, esperando al ESP32…`);
  } catch (e) { toast(e.message); }
}

async function saveConfig(ev) {
  ev.preventDefault();
  const f = ev.target;
  const patch = {
    approach_cm: Number(f.approach_cm.value),
    approach_exit_cm: Number(f.approach_exit_cm.value),
    pass_window_ms: Math.round(Number(f.pass_window_s.value) * 1000),
    lux_low: Number(f.lux_low.value),
    lux_high: Number(f.lux_high.value),
    brightness_min: Number(f.brightness_min.value),
    brightness_max: Number(f.brightness_max.value),
    beam_stuck_ms: Math.round(Number(f.beam_stuck_s.value) * 1000),
    buzzer_enabled: f.buzzer_enabled.checked,
  };
  $("#cfg-msg").textContent = "";
  try {
    const c = await api("PUT", "/api/config", patch);
    $("#cfg-msg").textContent = `Guardado (v${c.payload.version}). Enviado al torno como orden #${c.id}.`;
    document.activeElement?.blur();
  } catch (e) {
    $("#cfg-msg").textContent = e.message;
  }
}

const CMD_TXT = { open_gate: "Abrir barrera", close_gate: "Cerrar barrera", beep: "Pitido", identify: "Parpadear LEDs", set_config: "Configuración" };
const CMD_CLS = { pendiente: "", enviada: "info", ejecutada: "ok", rechazada: "bad", caducada: "warn" };
let commands = [];

async function loadCommands() {
  commands = await api("GET", "/api/commands?limit=30");
  renderCommands();
}
function onCommand(c) {
  const i = commands.findIndex((x) => x.id === c.id);
  if (i >= 0) commands[i] = c; else commands.unshift(c);
  commands = commands.slice(0, 30);
  renderCommands();
  if (c.status === "ejecutada") toast(`El torno confirma: ${CMD_TXT[c.type] ?? c.type} ✔`);
  if (c.status === "rechazada") toast(`El torno rechazó «${CMD_TXT[c.type] ?? c.type}»: ${c.result?.error ?? "sin motivo"}`);
}
function cmdDetail(c) {
  if (c.type === "set_config") return `v${c.payload.version} · modo ${c.payload.config?.mode}`;
  if (c.type === "beep") return c.payload.pattern;
  return "";
}
function renderCommands() {
  const tb = $("#cmd-table tbody");
  if (!commands.length) { tb.innerHTML = `<tr><td colspan="6" class="empty">Todavía no se ha mandado ninguna orden.</td></tr>`; return; }
  tb.innerHTML = commands.map((c) => {
    const res = c.result ? (c.result.ok ? (c.result.result ? JSON.stringify(c.result.result) : "ok") : (c.result.error || c.result.motivo || "")) : "";
    const lat = c.acked_at ? ` (${((c.acked_at - c.created_at) / 1000).toFixed(1)} s)` : "";
    return `<tr><td>${c.id}</td><td>${esc(CMD_TXT[c.type] ?? c.type)} <span class="muted">${esc(cmdDetail(c))}</span></td>
      <td>${esc(c.created_by)}</td><td>${hhmmss(c.created_at)}</td>
      <td><span class="tag ${CMD_CLS[c.status] ?? ""}">${esc(c.status)}</span>${lat}</td><td class="mono">${esc(res)}</td></tr>`;
  }).join("");
}

// ---------------------------------------------------------------- accesos
const EV_TXT = {
  permitido: ["ok", "Validación OK"], denegado: ["bad", "Rechazo"],
  ENTRADA: ["ok", "Entrada"], CANCELADA: ["warn", "Validó y no pasó"], INCIDENCIA: ["bad", "Incidencia"],
  PASO_LIBRE: ["info", "Paso libre (emergencia)"], REINICIO: ["", "Reinicio del ESP32"],
};
const INC_TXT = {
  PASO_SIN_AUTORIZACION: "Alguien cruzó sin validar", HAZ_BLOQUEADO: "El haz se quedó cortado demasiado tiempo",
  SENSOR_FALLO: "Fallo de sensor", COLA_LLENA: "Cola local llena",
};
let activity = [];

async function loadActivity() {
  activity = await api("GET", "/api/activity?limit=150");
  renderActivity();
}
function renderActivity() {
  const rows = activity.filter((a) => {
    if (actFilter === "ok") return a.type === "ENTRADA" && a.status === "registrado";
    if (actFilter === "bad") return a.type === "denegado";
    if (actFilter === "inc") return a.type === "INCIDENCIA" || (a.kind === "evento" && a.status === "rechazado");
    return true;
  });
  const tb = $("#act-table tbody");
  if (!rows.length) { tb.innerHTML = `<tr><td colspan="5" class="empty">Nada por aquí todavía.</td></tr>`; return; }
  tb.innerHTML = rows.map((a) => {
    const [cls, txt] = EV_TXT[a.type] ?? ["", a.type];
    let det = "";
    if (a.kind === "validacion") det = a.message ?? a.status;
    else if (a.type === "INCIDENCIA") det = INC_TXT[a.detail?.kind] ?? a.detail?.kind ?? "";
    else if (a.status === "rechazado") det = `No contada: ${a.detail?.motivo_rechazo ?? ""}`;
    else if (a.status === "registrado" && a.type === "ENTRADA") det = "Paso confirmado por la barrera IR";
    else if (a.type === "CANCELADA") det = "Se acabó la ventana de paso sin cruzar: no cuenta como viaje";
    else if (a.type === "PASO_LIBRE") det = "Paso durante el modo emergencia";
    else if (a.type === "REINICIO") det = `Firmware ${a.detail?.fw ?? "?"}`;
    if (a.detail?.offline) det += " · llegó desde la cola local (sin red)";
    return `<tr><td>${fecha(a.ts)}</td><td><span class="tag ${cls}">${esc(txt)}</span></td><td class="mono">${esc(a.uid ?? "—")}</td><td>${esc(a.alias ?? "—")}</td><td>${esc(det)}</td></tr>`;
  }).join("");
}

// ---------------------------------------------------------------- tarjetas
async function loadCards() {
  const [cards, unknown] = await Promise.all([api("GET", "/api/cards"), api("GET", "/api/cards/unknown")]);
  const isAdmin = me?.role === "admin";
  const now = Date.now();
  const tb = $("#cards-table tbody");
  tb.innerHTML = cards.map((c) => {
    const abono = !c.valid_to ? `<span class="tag">sin abono</span>` : c.vigente ? `<span class="tag ok">vigente hasta ${new Date(c.valid_to).toLocaleDateString("es-ES")}</span>` : `<span class="tag bad">caducado${c.valid_to < now ? " el " + new Date(c.valid_to).toLocaleDateString("es-ES") : ""}</span>`;
    const est = c.status === "activa" ? `<span class="tag ok">activa</span>` : `<span class="tag bad">bloqueada</span>`;
    const acts = isAdmin ? `
      <button class="btn small" data-card="${c.id}" data-act="${c.status === "activa" ? "block" : "unblock"}">${c.status === "activa" ? "Bloquear" : "Desbloquear"}</button>
      <button class="btn small" data-card="${c.id}" data-act="renew">+30 días</button>
      <button class="btn small" data-card="${c.id}" data-act="expire" title="Para la demo">Caducar</button>
      <button class="btn small danger" data-card="${c.id}" data-act="delete">Borrar</button>` : "";
    return `<tr><td class="mono">${esc(c.uid)}</td><td>${esc(c.alias)}</td><td>${est}</td><td>${abono}</td><td>${c.last_entry ? fecha(c.last_entry) : "—"}</td><td class="actions">${acts}</td></tr>`;
  }).join("") || `<tr><td colspan="6" class="empty">No hay tarjetas.</td></tr>`;

  $("#unknown-box").classList.toggle("hidden", !unknown.length || !isAdmin);
  $("#unknown-table tbody").innerHTML = unknown.map((u) => `
    <tr><td class="mono">${esc(u.uid)}</td><td class="muted">${u.attempts} intento(s), ${hace(u.last_seen)}</td>
      <td><input placeholder="Alias" data-alias="${esc(u.uid)}"></td>
      <td><button class="btn small primary" data-register="${esc(u.uid)}">Dar de alta (30 días)</button></td></tr>`).join("");
}

async function cardAction(id, act) {
  try {
    if (act === "delete") {
      if (!confirm("¿Borrar esta tarjeta y su viajero?")) return;
      await api("DELETE", `/api/cards/${id}`);
    } else {
      const body = act === "block" ? { status: "bloqueada" } : act === "unblock" ? { status: "activa" } : act === "renew" ? { renew_days: 30 } : { expire: true };
      await api("PATCH", `/api/cards/${id}`, body);
    }
    loadCards();
  } catch (e) { toast(e.message); }
}

async function addCard(uid, alias, days) {
  try {
    await api("POST", "/api/cards", { uid, alias, pass_days: days });
    toast("Tarjeta dada de alta");
    loadCards();
    return true;
  } catch (e) { toast(e.message); return false; }
}

// ---------------------------------------------------------------- eventos de la página
$("#login-form").addEventListener("submit", login);
$("#logout").addEventListener("click", (e) => { e.preventDefault(); logout(); });
$$(".tab").forEach((t) => t.addEventListener("click", () => {
  $$(".tab").forEach((x) => x.classList.toggle("active", x === t));
  $$(".tabpage").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${t.dataset.tab}`));
}));
$("#range").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  rangeMin = Number(b.dataset.min);
  $$("#range button").forEach((x) => x.classList.toggle("on", x === b));
  loadSeries();
});
$("#act-filter").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  actFilter = b.dataset.f;
  $$("#act-filter button").forEach((x) => x.classList.toggle("on", x === b));
  renderActivity();
});
$("#modes").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) setMode(b.dataset.mode); });
$$("[data-cmd]").forEach((b) => b.addEventListener("click", () => sendCommand(b)));
$("#cfg-form").addEventListener("submit", saveConfig);
$("#cards-table").addEventListener("click", (e) => { const b = e.target.closest("[data-card]"); if (b) cardAction(b.dataset.card, b.dataset.act); });
$("#unknown-table").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-register]"); if (!b) return;
  const uid = b.dataset.register;
  const alias = $(`[data-alias="${CSS.escape(uid)}"]`).value.trim() || `Tarjeta ${uid}`;
  await addCard(uid, alias, 30);
});
$("#card-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  if (await addCard(f.uid.value, f.alias.value, Number(f.pass_days.value))) f.reset();
});

// Web Bluetooth: detecta el anuncio BLE del torno (solo Chrome/Edge, y con HTTPS o localhost)
$("#ble-btn").addEventListener("click", async () => {
  const msg = $("#ble-msg");
  if (!navigator.bluetooth) {
    msg.textContent = "Este navegador no tiene Web Bluetooth. Usa Chrome o Edge y abre la web por HTTPS (perfil https) o en localhost.";
    return;
  }
  try {
    const dev = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: "NXP:" }] });
    msg.textContent = `Estás junto a la estación ${(dev.name || "").replace(/^NXP:/, "")}`;
  } catch (e) {
    msg.textContent = e.name === "NotFoundError" ? "No se ha elegido ninguna estación." : e.message;
  }
});

if (token) start(); else $("#login").classList.remove("hidden");
