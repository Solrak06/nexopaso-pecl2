# API del servidor

Base: `http://IP-DEL-PC:8080`. Todo es JSON.

## Para el ESP32 (`/api/device/*`)

Cabeceras obligatorias: `X-Device-Id` y `X-Device-Key` (las del `.env`).

| Método | Ruta | Para qué |
|---|---|---|
| GET | `/api/device/config` | Modo, umbrales y versión de la configuración |
| POST | `/api/device/validate` | Validar una tarjeta → autorización temporal |
| POST | `/api/device/events` | Uno o un lote de eventos (`{events:[…]}`), idempotente por `event_id` |
| POST | `/api/device/telemetry` | Lecturas de sensores y estado de actuadores |
| GET | `/api/device/commands` | Órdenes pendientes (pasan a "enviada") |
| POST | `/api/device/commands/:id/ack` | Resultado de una orden |

Ejemplos de cada mensaje en [comunicaciones.md](comunicaciones.md).

## Para la web (`/api/*`)

Primero `POST /api/auth/login` con `{username, password}` → `{token}`. Después, cabecera `Authorization: Bearer <token>`.
Roles: `admin` (todo) y `viewer` (solo consulta).

| Método | Ruta | Rol | Para qué |
|---|---|---|---|
| POST | `/api/auth/login` | — | Iniciar sesión (máx. 8 intentos/min por IP) |
| POST | `/api/auth/logout` | cualquiera | Cerrar sesión |
| GET | `/api/me` | cualquiera | Quién soy |
| GET | `/api/status` | cualquiera | Proyecto, torno (en línea, estado), configuración, última telemetría, contadores de hoy |
| GET | `/api/telemetry?minutes=10` | cualquiera | Serie para las gráficas (agrupada si el rango es grande) |
| GET | `/api/stats/hourly?hours=12` | cualquiera | Entradas y rechazos por hora |
| GET | `/api/activity?limit=100` | cualquiera | Validaciones + eventos, lo más nuevo primero |
| GET | `/api/commands` | cualquiera | Historial de órdenes |
| POST | `/api/commands` | admin | Nueva orden: `{type: "open_gate" | "close_gate" | "beep" | "identify", payload}` |
| GET | `/api/config` | cualquiera | Configuración actual |
| PUT | `/api/config` | admin | Cambiar modo/umbrales → se guarda y se manda `set_config` al torno |
| GET | `/api/cards` | cualquiera | Tarjetas de prueba con su abono |
| GET | `/api/cards/unknown` | cualquiera | UIDs leídos que no están dados de alta |
| POST | `/api/cards` | admin | Alta `{uid, alias, pass_days}` |
| PATCH | `/api/cards/:id` | admin | `{status}`, `{renew_days}` o `{expire: true}` |
| DELETE | `/api/cards/:id` | admin | Borrar tarjeta y viajero |
| GET | `/api/stream?token=…` | cualquiera | Server-Sent Events: `telemetry`, `activity`, `command`, `config`, `status` |
| GET | `/api/health` | — | Comprobación de que el servidor está vivo |

## Base de datos (SQLite)

| Tabla | Qué guarda |
|---|---|
| `telemetry` | **Todas** las lecturas de sensores y el estado de los actuadores (cada 2 s). Se borran a los 30 días |
| `validations` | Cada intento de validación, aceptado o no, con su motivo |
| `authorizations` | Autorizaciones temporales: creada, caduca, consumida, cancelada |
| `events` | Entradas, cancelaciones, incidencias, pasos libres y reinicios |
| `commands` | **Todas** las órdenes de la web con quién la mandó, estado y respuesta del ESP32 |
| `devices` | El torno: configuración actual y su versión, última conexión |
| `travellers`, `cards`, `passes` | Viajeros (solo alias), tarjetas y abonos de prueba |
| `web_users`, `sessions` | Usuarios de la web (contraseña con scrypt) y sesiones (solo el hash del token) |

Un índice único parcial (`events(auth_id) WHERE type='ENTRADA' AND status='registrado'`) garantiza, a nivel de base de datos, que una autorización solo genera una entrada.
