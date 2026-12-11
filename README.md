# NexoPaso · PECL2

**Un torno de estación que explica lo que pasa.**
Prototipo de la PECL2 de Computación Ubicua (Universidad de Alcalá, curso 2026/27).

Equipo: Carlos Rodríguez Romero, Luka Luraschi, George Buta y David Docolina Jurju.

> **¿Quieres ponerlo en marcha en tu PC?** Sigue [PASOS_PARA_PROBAR.md](PASOS_PARA_PROBAR.md): instalación, claves del `.env` y `secrets.h`, y comandos paso a paso.

En la PECL1 diseñamos el sistema; aquí está todo el código para que funcione de verdad:

```
Sensores → ESP32 → procesamiento → HTTP/JSON (Wi-Fi) → servidor (Docker) → web → usuario
Usuario → web → servidor → ESP32 (consulta cada 1 s) → servo / LEDs / zumbador
```

| Carpeta | Qué hay |
|---|---|
| [`firmware/`](firmware) | Programa del ESP32 (PlatformIO / Arduino). Sensores, máquina de estados, actuadores, Wi-Fi, BLE y cola de eventos en flash. |
| [`backend/`](backend) | Servidor en Node.js + TypeScript con SQLite. API para el torno, API para la web y la propia aplicación web (`backend/public`). |
| [`simulator/`](simulator) | Simulador del torno en Python. Hace lo mismo que el ESP32 para probar sin hardware (o si falta alguna pieza el día de la demo). |
| [`docs/`](docs) | Documentación técnica: montaje, firmware, comunicaciones, API y pruebas. Lo que pide el enunciado está ahí. |
| `docker-compose.yml` | Levanta el servidor con almacenamiento persistente. |

---

## Ponerlo en marcha

### 1. Servidor (Docker)

Hace falta Docker Desktop.

```bash
cp .env.example .env        # en Windows: copy .env.example .env
# Cambiad DEVICE_KEY y ADMIN_PASSWORD en el .env
docker compose up -d --build
```

La web queda en **http://localhost:8080** (desde otro dispositivo, `http://IP-DEL-PC:8080`).
Usuario `admin`, contraseña la que pongáis en `ADMIN_PASSWORD` (por defecto `nexopaso`).

La base de datos está en el volumen `nexopaso-data`, así que aunque paréis o borréis el contenedor el histórico sigue ahí.
Para empezar de cero: `docker compose down -v`.

> **Sin Docker** (para desarrollar): `cd backend && npm install && npm run dev`. Necesita Node 22.13 o más nuevo.

### 2. Probar sin hardware: el simulador

```bash
cd simulator
python simulador_torno.py --key LA_DEVICE_KEY_DEL_ENV --demo
```

`--demo` repite escenarios automáticos (entra alguien, abono caducado, tarjeta desconocida, valida y no pasa, se cae la red, alguien se cuela, anochece…). Sin `--demo` se maneja a mano: `t DE:AD:BE:EF` acerca una tarjeta, `p` cruza, `a` se acerca alguien, `red off` corta la red, etc.

Las tarjetas de prueba que crea el servidor la primera vez:

| UID | Caso |
|---|---|
| `DE:AD:BE:EF` | Abono vigente → pasa |
| `CA:FE:00:01` | Abono caducado |
| `0B:10:C0:DE` | Tarjeta bloqueada |
| `FA:CE:B0:0C` | Sin abono |

Las tarjetas reales del kit tienen otro UID. Acercadlas una vez al lector y aparecerán en **Tarjetas → Tarjetas leídas que no están dadas de alta**, con un botón para registrarlas.

### 3. El ESP32

1. Abrid la carpeta `firmware` con VS Code + extensión PlatformIO.
2. Copiad `firmware/include/secrets.example.h` como `secrets.h` y poned el Wi-Fi, la IP del PC (`SERVER_URL`) y la misma `DEVICE_KEY` que en el `.env`.
3. *Upload* y *Monitor* (115200 baudios).

El conexionado está en [`firmware/include/pins.h`](firmware/include/pins.h) y explicado en [`docs/montaje.md`](docs/montaje.md). **Ojo con el ECHO del HC-SR04 (5 V): necesita divisor de tensión.**

Si falta algún componente, desde el monitor serie se puede simular: `t DE:AD:BE:EF` (tarjeta), `p` (alguien cruza), `b` (haz cortado fijo), `s` (estado), `a` / `l` (calibrar el haz IR / la LDR).

¿Preferís Arduino IDE? Mirad [`docs/firmware.md`](docs/firmware.md#compilar-con-arduino-ide).

---

## La aplicación web

- **Panel**: estado del torno en grande, valores actuales de los sensores, estado de los actuadores, contadores del día y gráficas (distancia, luz y haz en directo; entradas/rechazos por hora).
- **Control**: cambiar de modo (automático, bloqueado, mantenimiento, emergencia), abrir/cerrar la barrera a mano en mantenimiento, probar el zumbador y los LEDs, cambiar umbrales. Cada orden aparece en una tabla con lo que contesta el ESP32 y cuánto ha tardado.
- **Accesos**: todo lo que ha pasado (entradas confirmadas, rechazos con su motivo, gente que validó y no pasó, incidencias).
- **Tarjetas**: alta, bloqueo, renovar o caducar abonos de prueba.
- **Proyecto**: identificación del proyecto y detección de la estación por Bluetooth.

Todo llega en directo (Server-Sent Events), no hace falta recargar.

---

## Qué ha cambiado respecto a la PECL1 (y por qué)

| PECL1 | PECL2 | Motivo |
|---|---|---|
| App Android en Kotlin | Aplicación web | El enunciado de la PECL2 pide una web que funcione en cualquier navegador sin instalar nada. La web hace lo que hacía la app y además el control. |
| HTTPS obligatorio | HTTP en la red del aula por defecto; HTTPS opcional con Caddy (`--profile https`) | Meter el certificado raíz en el ESP32 complica la demo. El firmware ya soporta TLS con validación de certificado (`USE_TLS 1`), nunca `setInsecure()`. |
| La web no mandaba órdenes | Cola de órdenes: el ESP32 pregunta cada 1 s y confirma cada una (ACK) | Mantenemos HTTP/JSON (en la PECL1 descartamos MQTT) y el enunciado pide órdenes de la web al ESP32 con respuesta verificable. |
| Zumbador pasivo | Zumbador activo con transistor | Es el que hemos comprado. Los patrones se hacen con encendido/apagado. |
| Barrera IR break-beam | Barrera hecha con un LED IR y un fotodiodo con 1 MΩ, leída en analógico (GPIO 35) con dos umbrales | No encontramos la barrera a buen precio. Leerla con el ADC permite calibrar los umbrales al montaje. |
| Sensor de luz BH1750 (I²C) | LDR con divisor de 10 kΩ, leída en analógico (GPIO 36); lux aproximados | El BH1750 no respondía por I²C. La LDR basta para ajustar el brillo y decidir si es de noche (luz guía siempre encendida). |
| BLE para la app | BLE se mantiene; la web lo detecta con Web Bluetooth | Igual que antes: solo informa de la estación, nunca autoriza. |

---

## Uso de IA

Hemos usado IA generativa (Claude) como apoyo para programar el firmware, el servidor, la web y el simulador, y para redactar la documentación técnica. Los prompts van en el anexo de la memoria, como pide el enunciado. El firmware está compilado pero todavía hay que probarlo con el montaje real: lo que esté probado y lo que no está en [`docs/pruebas.md`](docs/pruebas.md).
