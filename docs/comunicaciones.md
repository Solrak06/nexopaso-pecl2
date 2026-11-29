# Comunicaciones

## Quién habla con quién

```
 Tarjeta ──RFID 13,56 MHz──▶ RC522 ──SPI──▶ ┐
 HC-SR04 ──TRIG/ECHO────────────────────▶   │
 BH1750 ──I²C───────────────────────────▶   ├─ ESP32 ──Wi-Fi 2,4 GHz + HTTP/JSON──▶ Servidor (Docker) ◀──HTTP + SSE── Navegador
 Barrera IR ──GPIO──────────────────────▶   │    │                                       │
 Servo / LEDs / zumbador ◀──PWM/GPIO────    ┘    └──BLE (anuncio "NXP:<estación>")──▶ móvil/portátil (Web Bluetooth)
                                                                                         └── SQLite (volumen persistente)
```

| Enlace | Tecnología | Qué viaja |
|---|---|---|
| ESP32 ↔ servidor | Wi-Fi + HTTP (o HTTPS) + JSON, API REST | Validaciones, eventos, telemetría, órdenes y sus ACK |
| Navegador ↔ servidor | HTTP + JSON para consultar y mandar órdenes; **Server-Sent Events** para recibir en directo | Todo lo que se ve en la web |
| ESP32 → móviles | BLE advertising | Solo el nombre de la estación. Nunca datos personales ni UIDs |
| Servidor ↔ base de datos | SQLite dentro del contenedor | Solo el servidor accede; ni el ESP32 ni la web la tocan |

## Cómo se establece

1. El ESP32 se conecta al Wi-Fi (`WIFI_SSID`). Si se cae, reintenta cada 5 s.
2. Pide la hora por NTP (si el aula lo bloquea no pasa nada: los eventos se fechan con "hace X ms").
3. `GET /api/device/config` para saber el modo y los umbrales.
4. A partir de ahí, la tarea de red hace su ronda cada 20 ms y manda lo que toque.

Cada petición del ESP32 lleva dos cabeceras: `X-Device-Id` y `X-Device-Key`. El servidor compara la clave en tiempo constante. Sin clave correcta, `401`.

## Frecuencias

| Mensaje | Cuándo | Por qué |
|---|---|---|
| Validación | Cada vez que se acerca una tarjeta | Tiene prioridad sobre todo lo demás |
| Telemetría | Cada **2 s**, y **al momento** si cambia el estado | Suficiente para las gráficas sin saturar; el cambio de estado se ve sin esperar |
| Consulta de órdenes | Cada **1 s** | Una orden de la web tarda como mucho ~1 s en llegar |
| Envío de eventos | En cuanto hay alguno; reintento cada **1 s** | Lotes de hasta 10 al vaciar la cola tras una caída |
| ACK de órdenes | Justo después de ejecutarlas | La web enseña la respuesta y la latencia |
| Web (SSE) | En cuanto el servidor recibe algo | Sin recargar la página |

## Estructura de los mensajes

### Validación
```http
POST /api/device/validate
{ "request_id": "a3f09c2e11b04d7a", "uid": "DE:AD:BE:EF" }
```
```json
{ "request_id": "a3f09c2e11b04d7a", "result": "permitido", "reason": "OK",
  "message": "Acceso permitido", "auth_id": "0b6c…", "expires_in_ms": 8000 }
```
Motivos de rechazo: `NO_REGISTRADA`, `BLOQUEADA`, `CADUCADA`, `SIN_TITULO`, `FUERA_DE_SERVICIO`, `UID_INVALIDO`.

### Eventos (uno o un lote)
```http
POST /api/device/events
{ "events": [
  { "event_id": "9eb7ab68c1d24e0f8a11b2c3", "type": "ENTRADA", "auth_id": "0b6c…", "age_ms": 5400,
    "detail": { "offline": true } },
  { "event_id": "f0d71a9b…", "type": "INCIDENCIA", "age_ms": 1200, "detail": { "kind": "PASO_SIN_AUTORIZACION" } }
]}
```
```json
{ "results": [ { "event_id": "9eb7…", "status": "registrado" },
               { "event_id": "f0d7…", "status": "registrado" } ] }
```
Tipos: `ENTRADA`, `CANCELADA`, `INCIDENCIA`, `PASO_LIBRE`, `REINICIO`. Estados de respuesta: `registrado`, `duplicado` (ya lo tenía), `rechazado` (con `reason`).

La hora del evento va como `ts` (milisegundos epoch, si hay NTP) o como `age_ms` (cuánto hace que pasó). Así el servidor sabe cuándo ocurrió de verdad aunque llegue tarde.

### Telemetría
```http
POST /api/device/telemetry
{ "state": "REPOSO", "mode": "auto", "fw": "1.0.0",
  "distance_cm": 114.8, "lux": 312.4, "beam_blocked": false,
  "gate_open": false, "gate_angle": 0,
  "led_green": false, "led_red": false, "led_guide": false, "brightness": 62, "buzzer": false,
  "rssi": -61, "pending_events": 0,
  "sensor_flags": { "rfid": true, "distance": true, "light": true, "beam": true } }
```
```json
{ "ok": true, "config_version": 7, "server_time": 1795980998681 }
```
Si `config_version` no coincide con la que tiene el ESP32, vuelve a pedir la configuración. Es una red de seguridad por si se perdió una orden `set_config`.

`distance_cm` y `lux` van a `null` si la lectura no es válida. El servidor también guarda como `null` cualquier valor fuera de rango físico.

### Órdenes
```http
GET /api/device/commands
```
```json
{ "commands": [ { "id": 41, "type": "set_config", "payload": { "version": 7, "config": { "mode": "mantenimiento", "approach_cm": 25 } } },
                { "id": 42, "type": "open_gate", "payload": {} } ] }
```
```http
POST /api/device/commands/42/ack
{ "ok": true, "result": { "gate_open": true } }
```
o, si no se puede:
```json
{ "ok": false, "error": "hay algo cortando el haz, no cierro" }
```

Ciclo de vida de una orden en el servidor: `pendiente → enviada → ejecutada | rechazada`, o `caducada` si nadie la recoge en 30 s. Así una orden vieja nunca se ejecuta tarde.

## Gestión de errores de comunicación

| Problema | Qué pasa |
|---|---|
| El servidor no contesta en 2 s | Petición fallida. En una validación → `SIN_RED`, no se abre |
| Se cae el Wi-Fi | La tarea de red contesta "error de red" al momento a cualquier validación y reintenta la conexión cada 5 s |
| Se cae la red **después** de autorizar | El paso se completa en local. El evento `ENTRADA` se queda en la cola en flash y se manda al volver. El servidor lo acepta si ocurrió dentro de la ventana (+3 s de margen) |
| Se reinicia el ESP32 con eventos pendientes | Siguen en la flash. Se mandan con `detail.reboot = true` |
| Se repite un evento (se perdió la respuesta) | El servidor responde `duplicado` y no crea otro registro (`event_id` único) |
| Se repite una validación | Misma `request_id` → misma respuesta y misma autorización |
| Se pierde un ACK | El servidor reentrega la orden a los 5 s; el ESP32 la reconoce y reconfirma sin repetir la acción |
| Respuesta que llega tarde | Se ignora si su `request_id` ya no es el que se espera |
| JSON mal formado o clave mala | `400` / `401`. El ESP32 descarta los lotes que el servidor rechaza con 4xx (reintentarlos no sirve) |
| La web pierde la conexión en directo | El navegador reconecta solo (SSE `retry: 3000`) y además refresca el estado cada 5 s |

## HTTPS (opcional)

1. En el `.env`, `SERVER_HOST=<IP del PC>`.
2. `docker compose --profile https up -d --build` → la web queda en `https://IP:8443`.
3. Sacar el certificado raíz de Caddy:
   `docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .`
4. Pegarlo en `ROOT_CA_PEM` de `secrets.h`, poner `USE_TLS 1` y `SERVER_URL "https://IP:8443"`.

El firmware valida el certificado (`setCACert`), **nunca** usa `setInsecure()`. Con TLS cada petición tarda más por el handshake y la tarea de red necesita más pila (16 KB, ya está configurado).
