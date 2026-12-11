#!/usr/bin/env python3
"""
Simulador del torno NexoPaso.

Hace exactamente lo mismo que el firmware del ESP32 (misma máquina de estados y misma API),
pero en el ordenador. Sirve para:
  - probar el servidor y la web sin tener el hardware montado,
  - la demo, si falta alguna pieza (por ejemplo la barrera IR),
  - comprobar los casos raros (caída de red, haz bloqueado, etc.) sin pelearse con cables.

Solo usa la librería estándar de Python (no hay que instalar nada).

Uso:
    python simulador_torno.py                      # modo interactivo
    python simulador_torno.py --demo               # repite escenarios automáticos sin parar
    python simulador_torno.py --url http://192.168.1.50:8080 --key MI_CLAVE

Órdenes en modo interactivo (escribe y pulsa Enter):
    t DE:AD:BE:EF      acercar una tarjeta (abono vigente en los datos de prueba)
    t CA:FE:00:01      tarjeta con abono caducado
    t 0B:10:C0:DE      tarjeta bloqueada
    t 11:22:33:44      tarjeta que no está dada de alta
    a                  alguien se acerca (la distancia baja a 15 cm unos segundos)
    p                  alguien cruza (corta el haz IR medio segundo)
    bloquear           alguien se queda en medio del paso (haz cortado 12 s)
    luz 30             cambia la luz ambiente (lux). Por debajo de ~18 lux es de noche: luz guía encendida
    red off / red on   simula que se cae / vuelve el Wi-Fi
    demo               lanza una ronda de escenarios
    estado             muestra el estado interno
    salir
"""

import argparse
import json
import random
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid

DARK_BELOW_LUX = 18      # como LIGHT_DARK_BELOW_MV (2000 mV) del firmware
DAY_ABOVE_LUX = 33       # como LIGHT_DAY_ABOVE_MV (2300 mV)
LIGHT_DEBOUNCE_S = 2.0   # como LIGHT_DEBOUNCE_MS

FW_VERSION = "sim-1.0"

DEFAULT_CONFIG = {
    "mode": "auto", "approach_cm": 25, "approach_exit_cm": 35, "pass_window_ms": 5000,
    "lux_low": 50, "lux_high": 500, "brightness_min": 15, "brightness_max": 100,
    "buzzer_enabled": True, "beam_stuck_ms": 8000,
}

TELEMETRY_PERIOD = 2.0     # s, igual que el ESP32
COMMAND_POLL_PERIOD = 1.0  # s
HTTP_TIMEOUT = 2.0         # s, objetivo RNF01


def now_ms():
    return int(time.time() * 1000)


class NetError(Exception):
    pass


class Api:
    """Cliente HTTP con las mismas cabeceras que manda el ESP32."""

    def __init__(self, base, device_id, key):
        self.base = base.rstrip("/")
        self.headers = {"Content-Type": "application/json", "X-Device-Id": device_id, "X-Device-Key": key}
        self.offline = False  # para simular caída de red

    def call(self, method, path, body=None):
        if self.offline:
            raise NetError("red caída (simulada)")
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=self.headers)
        try:
            with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
                return r.status, json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read() or b"null")
            except ValueError:
                return e.code, None
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
            raise NetError(str(e)) from e


class Torno:
    def __init__(self, api: Api, verbose=True):
        self.api = api
        self.verbose = verbose
        self.lock = threading.RLock()
        self.config = dict(DEFAULT_CONFIG)
        self.config_version = 0
        # "Sensores"
        self.distance_cm = 120.0
        self.lux = 300.0
        self.dark = False        # día/noche, como la LDR del firmware (histéresis + antirrebote de 2 s)
        self.dark_raw = False
        self.dark_raw_since = 0.0
        self.beam_blocked = False
        self.rfid_ok = True
        # "Actuadores"
        self.gate_open = False
        self.led_green = self.led_red = self.led_guide = self.buzzer = False
        self.brightness = 60
        # Máquina de estados
        self.state = "ARRANQUE"
        self.state_since = time.time()
        self.auth_id = None
        self.pass_deadline = 0.0
        self.beam_since = None
        self.stuck_reported = False
        self.someone_near = False
        self.outbox = []  # eventos pendientes de enviar (en el ESP32 está en la flash, NVS)
        self.done_cmds = {}  # id -> respuesta, para no ejecutar dos veces la misma orden
        self.pending_card = None
        self.unauth_reported = False
        self.identify_until = 0.0
        self.last_tel = 0.0
        self.last_poll = 0.0
        self.last_flush = 0.0
        self.force_tel = True

    # ------------------------------------------------------------ utilidades
    def log(self, msg):
        if self.verbose:
            print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)

    def set_state(self, s):
        if s != self.state:
            self.log(f"estado {self.state} -> {s}")
            self.state = s
            self.state_since = time.time()
            self.force_tel = True

    def beep(self, pattern):
        if not self.config["buzzer_enabled"]:
            return
        self.buzzer = True
        self.force_tel = True
        dur = {"ok": 0.15, "error": 0.5, "aviso": 0.3}.get(pattern, 0.2)
        threading.Timer(dur, self._buzz_off).start()

    def _buzz_off(self):
        self.buzzer = False

    def queue_event(self, type_, auth_id=None, detail=None):
        ev = {"event_id": uuid.uuid4().hex[:24], "type": type_, "created": time.time()}
        if auth_id:
            ev["auth_id"] = auth_id
        if detail:
            ev["detail"] = detail
        self.outbox.append(ev)
        self.log(f"evento {type_} en cola ({len(self.outbox)} pendientes)")
        self.last_flush = 0  # intentar mandarlo ya

    # ------------------------------------------------------------ entradas "físicas"
    def present_card(self, uid):
        with self.lock:
            self.pending_card = uid

    def approach(self, secs=4):
        with self.lock:
            self.distance_cm = random.uniform(12, 18)
        threading.Timer(secs, self._leave).start()

    def _leave(self):
        with self.lock:
            self.distance_cm = random.uniform(80, 150)

    def cross(self, secs=0.6):
        with self.lock:
            self.beam_blocked = True
        threading.Timer(secs, self._beam_free).start()

    def _beam_free(self):
        with self.lock:
            self.beam_blocked = False

    # ------------------------------------------------------------ red
    def fetch_config(self):
        st, body = self.api.call("GET", "/api/device/config")
        if st == 200:
            self.apply_config(body["config"], body["version"])

    def apply_config(self, cfg, version):
        old_mode = self.config.get("mode")
        self.config = {**DEFAULT_CONFIG, **cfg}
        self.config_version = version
        self.log(f"configuración v{version} aplicada (modo {self.config['mode']})")
        if self.config["mode"] != old_mode:
            self.apply_mode()

    def apply_mode(self):
        """Cambio de modo. No se corta un paso a medias, salvo emergencia."""
        m = self.config["mode"]
        if m == "emergencia":
            self.gate_open = True
            self.set_state("EMERGENCIA")
        elif self.state in ("AUTORIZADO", "PASANDO", "CERRANDO", "VALIDANDO"):
            self.log(f"modo {m} se aplicará al terminar el paso en curso")
        else:
            self.enter_idle()

    def enter_idle(self):
        m = self.config["mode"]
        self.auth_id = None
        if m == "bloqueado":
            self.gate_open = False
            self.set_state("BLOQUEADO")
        elif m == "mantenimiento":
            self.set_state("MANTENIMIENTO")
        elif m == "emergencia":
            self.gate_open = True
            self.set_state("EMERGENCIA")
        else:
            self.gate_open = False
            self.set_state("REPOSO")

    def send_telemetry(self):
        body = {
            "state": self.state, "mode": self.config["mode"], "fw": FW_VERSION,
            "distance_cm": round(self.distance_cm, 1), "lux": round(self.lux, 1),
            "beam_blocked": self.beam_blocked, "gate_open": self.gate_open, "gate_angle": 90 if self.gate_open else 0,
            "led_green": self.led_green, "led_red": self.led_red, "led_guide": self.led_guide,
            "brightness": self.brightness, "buzzer": self.buzzer, "rssi": random.randint(-70, -48),
            "pending_events": len(self.outbox),
            "sensor_flags": {"rfid": self.rfid_ok, "distance": True, "light": True, "beam": True},
        }
        st, resp = self.api.call("POST", "/api/device/telemetry", body)
        if st == 200 and resp.get("config_version") != self.config_version:
            self.fetch_config()

    def poll_commands(self):
        st, resp = self.api.call("GET", "/api/device/commands")
        if st != 200:
            return
        for c in resp.get("commands", []):
            cid = c["id"]
            if cid in self.done_cmds:  # reentrega: no repetir la acción, solo reconfirmar
                ok, result, err = self.done_cmds[cid]
            else:
                ok, result, err = self.execute(c)
                self.done_cmds[cid] = (ok, result, err)
                if len(self.done_cmds) > 30:
                    self.done_cmds.pop(next(iter(self.done_cmds)))
            body = {"ok": ok, "result": result}
            if err:
                body["error"] = err
            self.api.call("POST", f"/api/device/commands/{cid}/ack", body)

    def execute(self, c):
        t, p = c["type"], c.get("payload") or {}
        self.log(f"orden #{c['id']} {t} {p if p else ''}")
        if t == "set_config":
            self.apply_config(p["config"], p["version"])
            return True, {"version": p["version"], "mode": self.config["mode"], "state": self.state}, None
        if t == "beep":
            if not self.config["buzzer_enabled"]:
                return False, None, "el zumbador está desactivado en la configuración"
            self.beep(p.get("pattern", "aviso"))
            return True, {"pattern": p.get("pattern")}, None
        if t == "identify":
            self.identify_until = time.time() + 3
            return True, {"blink_s": 3}, None
        if t in ("open_gate", "close_gate"):
            if self.config["mode"] != "mantenimiento":
                return False, None, "solo se mueve a mano en modo mantenimiento"
            if t == "close_gate" and self.beam_blocked:
                return False, None, "hay algo cortando el haz, no cierro"
            self.gate_open = t == "open_gate"
            self.force_tel = True
            return True, {"gate_open": self.gate_open}, None
        return False, None, "orden desconocida"

    def flush_outbox(self):
        if not self.outbox:
            return
        batch = self.outbox[:10]
        payload = []
        for ev in batch:
            e = {k: v for k, v in ev.items() if k != "created"}
            e["age_ms"] = int((time.time() - ev["created"]) * 1000)
            if e["age_ms"] > 3000:
                e.setdefault("detail", {})["offline"] = True
            payload.append(e)
        st, resp = self.api.call("POST", "/api/device/events", {"events": payload})
        if st == 200:
            # Se quitan los aceptados, duplicados y rechazados (no tiene sentido reintentar un rechazo)
            n = len(resp.get("results", []))
            for r in resp.get("results", []):
                self.log(f"servidor: evento {r.get('event_id', '?')[:8]}… {r.get('status', r.get('error'))}"
                         + (f" ({r['reason']})" if r.get("reason") else ""))
            del self.outbox[:n]
        elif st in (400, 413):  # igual que el ESP32: un 401/404 no borra eventos
            self.log(f"lote rechazado ({st}), se descarta")
            del self.outbox[: len(batch)]

    # ------------------------------------------------------------ bucle principal
    def step(self):
        with self.lock:
            now = time.time()
            cfg = self.config

            # Proximidad con histéresis
            if not self.someone_near and self.distance_cm < cfg["approach_cm"]:
                self.someone_near = True
            elif self.someone_near and self.distance_cm > cfg["approach_exit_cm"]:
                self.someone_near = False

            # Brillo según la luz (lineal entre lux_low y lux_high)
            lo, hi = cfg["lux_low"], cfg["lux_high"]
            f = min(max((self.lux - lo) / max(hi - lo, 1), 0), 1)
            self.brightness = round(cfg["brightness_min"] + f * (cfg["brightness_max"] - cfg["brightness_min"]))

            # Día/noche: mismos umbrales que el firmware (2000 / 2300 mV en la LDR ≈ 18 / 33 lux)
            raw = self.dark_raw
            if self.lux < DARK_BELOW_LUX: raw = True
            elif self.lux > DAY_ABOVE_LUX: raw = False
            if raw != self.dark_raw:
                self.dark_raw, self.dark_raw_since = raw, now
            if self.dark_raw != self.dark and now - self.dark_raw_since >= LIGHT_DEBOUNCE_S:
                self.dark = self.dark_raw

            # Seguimiento del haz
            if self.beam_blocked and self.beam_since is None:
                self.beam_since = now
            if not self.beam_blocked:
                self.beam_since = None
                self.stuck_reported = False
                self.unauth_reported = False

            card, self.pending_card = self.pending_card, None
            s = self.state

            if s in ("ARRANQUE",):
                try:
                    self.fetch_config()
                    self.queue_event("REINICIO", detail={"fw": FW_VERSION})
                    self.enter_idle()
                except NetError:
                    self.set_state("SIN_RED")

            elif s == "REPOSO":
                if card:
                    self.set_state("VALIDANDO")
                    self.validate(card)
                elif self.beam_blocked and not self.unauth_reported and now - (self.beam_since or now) > 0.1:
                    self.unauth_reported = True
                    self.log("¡alguien cruza sin validar!")
                    self.queue_event("INCIDENCIA", detail={"kind": "PASO_SIN_AUTORIZACION"})
                    self.beep("error")

            elif s == "RECHAZADO":
                if now - self.state_since > 1.5:
                    self.enter_idle()

            elif s == "AUTORIZADO":
                if self.beam_blocked:
                    self.set_state("PASANDO")
                elif now > self.pass_deadline:
                    self.log("no ha cruzado a tiempo: se cancela la autorización")
                    self.queue_event("CANCELADA", auth_id=self.auth_id)
                    self.auth_id = None
                    self.set_state("CERRANDO")

            elif s == "PASANDO":
                if not self.beam_blocked:
                    self.queue_event("ENTRADA", auth_id=self.auth_id)
                    self.auth_id = None
                    self.set_state("CERRANDO")
                elif not self.stuck_reported and now - self.beam_since > cfg["beam_stuck_ms"] / 1000:
                    self.stuck_reported = True
                    self.queue_event("INCIDENCIA", detail={"kind": "HAZ_BLOQUEADO"})
                    self.beep("aviso")

            elif s == "CERRANDO":
                if self.beam_blocked:
                    pass  # nunca cerramos encima de alguien
                elif self.gate_open:
                    self.gate_open = False
                    self.state_since = now
                elif now - self.state_since > 0.6:
                    self.enter_idle()

            elif s == "SIN_RED":
                if card:
                    self.log("tarjeta leída sin red: no se puede validar")
                    self.beep("error")

            elif s == "EMERGENCIA":
                self.gate_open = True
                if self.beam_blocked and not self.unauth_reported:
                    self.unauth_reported = True
                    self.queue_event("PASO_LIBRE")

            elif s == "MANTENIMIENTO":
                if card:
                    self.log("en mantenimiento no se validan tarjetas")

            elif s == "BLOQUEADO":
                self.gate_open = False

            # LEDs según el estado
            blink = int(now * 4) % 2 == 0
            st = self.state
            self.led_green = st in ("AUTORIZADO", "PASANDO") or (st == "EMERGENCIA" and blink)
            self.led_red = st in ("RECHAZADO", "BLOQUEADO") or (st == "SIN_RED" and blink)
            # Luz guía: en reposo, si alguien se acerca o, de noche, siempre (sin mirar la distancia)
            self.led_guide = st == "REPOSO" and (self.someone_near or self.dark)
            if now < self.identify_until:
                self.led_green = self.led_red = self.led_guide = blink

        # Red (fuera del lock: las llamadas pueden tardar)
        self.network_tasks()

    def validate(self, uid):
        rid = uuid.uuid4().hex[:16]
        self.log(f"tarjeta {uid}: preguntando al servidor…")
        try:
            st, r = self.api.call("POST", "/api/device/validate", {"request_id": rid, "uid": uid})
        except NetError as e:
            self.log(f"sin respuesta del servidor ({e})")
            self.beep("aviso")
            self.set_state("SIN_RED")
            return
        if st != 200:
            self.log(f"respuesta rara del servidor: {st} {r}")
            self.set_state("RECHAZADO")
            return
        if r["result"] == "permitido":
            self.log("permitido ✔ abriendo barrera")
            self.auth_id = r["auth_id"]
            window = min(self.config["pass_window_ms"], r.get("expires_in_ms", 8000)) / 1000
            self.pass_deadline = time.time() + window
            self.gate_open = True
            self.beep("ok")
            self.set_state("AUTORIZADO")
        else:
            self.log(f"denegado ✘ {r['reason']}: {r['message']}")
            self.beep("error")
            self.set_state("RECHAZADO")

    def network_tasks(self):
        now = time.time()
        try:
            if self.force_tel or now - self.last_tel >= TELEMETRY_PERIOD:
                self.force_tel = False
                self.last_tel = now
                self.send_telemetry()
                if self.state == "SIN_RED":
                    self.log("conexión recuperada")
                    with self.lock:
                        self.enter_idle()
            if now - self.last_poll >= COMMAND_POLL_PERIOD:
                self.last_poll = now
                self.poll_commands()
            if self.outbox and now - self.last_flush >= 1.0:
                self.last_flush = now
                self.flush_outbox()
        except NetError:
            with self.lock:
                if self.state in ("REPOSO", "RECHAZADO", "ARRANQUE"):
                    self.set_state("SIN_RED")


# ---------------------------------------------------------------- escenarios de demo
def demo_round(t: Torno, pause=3.0):
    def say(m):
        print(f"\n=== {m} ===", flush=True)

    say("1. Alguien se acerca (se enciende la guía) y pasa con abono vigente")
    t.approach(); time.sleep(1.5)
    t.present_card("DE:AD:BE:EF"); time.sleep(1.5)
    t.cross(); time.sleep(pause)

    say("2. Abono caducado: no se abre")
    t.approach(); time.sleep(1)
    t.present_card("CA:FE:00:01"); time.sleep(pause)

    say("3. Tarjeta desconocida (aparece en la pestaña Tarjetas para darla de alta)")
    t.present_card("11:22:33:44"); time.sleep(pause)

    say("4. Valida pero no cruza: se cancela al acabar la ventana")
    t.present_card("DE:AD:BE:EF")
    time.sleep(t.config["pass_window_ms"] / 1000 + 2.5)

    say("5. Se cae la red justo después de autorizar: entra igual y el evento se manda luego")
    t.present_card("DE:AD:BE:EF"); time.sleep(1.2)
    t.api.offline = True
    t.cross(); time.sleep(4)
    t.api.offline = False; time.sleep(pause)

    say("6. Alguien se cuela sin validar")
    t.cross(); time.sleep(pause)

    say("7. Anochece: baja la luz, baja el brillo y la luz guía se queda encendida sin nadie cerca")
    for lux in (300, 150, 60, 10):
        t.lux = lux; time.sleep(1)
    time.sleep(4)
    t.lux = 300


def main():
    ap = argparse.ArgumentParser(description="Simulador del torno NexoPaso")
    ap.add_argument("--url", default="http://localhost:8080")
    ap.add_argument("--device", default="torno-01")
    ap.add_argument("--key", default="cambia-esta-clave", help="DEVICE_KEY del .env del servidor")
    ap.add_argument("--demo", action="store_true", help="repetir escenarios automáticos sin parar")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()

    t = Torno(Api(args.url, args.device, args.key), verbose=not args.quiet)
    stop = threading.Event()

    def loop():
        while not stop.is_set():
            try:
                t.step()
            except Exception as e:  # que el simulador no se caiga por un fallo puntual
                t.log(f"error inesperado: {e}")
            time.sleep(0.05)

    threading.Thread(target=loop, daemon=True).start()
    print(f"Simulador conectado a {args.url} como {args.device}. Escribe 'ayuda' para ver las órdenes.", flush=True)

    if args.demo:
        try:
            while True:
                demo_round(t)
        except KeyboardInterrupt:
            return

    for line in sys.stdin:
        parts = line.strip().split()
        if not parts:
            continue
        cmd, rest = parts[0].lower(), parts[1:]
        if cmd in ("salir", "exit", "q"):
            break
        elif cmd in ("t", "tarjeta") and rest:
            t.present_card(" ".join(rest))
        elif cmd in ("a", "acercar"):
            t.approach()
        elif cmd in ("p", "pasar", "cruzar"):
            t.cross()
        elif cmd == "bloquear":
            t.cross(12)
        elif cmd == "luz" and rest:
            t.lux = float(rest[0])
        elif cmd == "red" and rest:
            t.api.offline = rest[0] == "off"
            print("red", "CAÍDA" if t.api.offline else "OK")
        elif cmd == "demo":
            threading.Thread(target=demo_round, args=(t,), daemon=True).start()
        elif cmd == "estado":
            print(json.dumps({"estado": t.state, "modo": t.config["mode"], "cola": len(t.outbox),
                              "barrera_abierta": t.gate_open, "distancia": t.distance_cm, "lux": t.lux, "noche": t.dark}, indent=2))
        else:
            print(__doc__.split("Órdenes en modo interactivo")[1])
    stop.set()


if __name__ == "__main__":
    main()
