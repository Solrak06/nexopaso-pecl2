# Firmware del ESP32

Código en [`firmware/`](../firmware). Compila con PlatformIO (Arduino framework, core ESP32 2.0.17).
Ocupa ~1,6 MB de flash y ~20 % de RAM; por eso usa la partición `huge_app` (3 MB). Con la de serie no cabe.

## Cómo está organizado

| Fichero | Qué hace |
|---|---|
| `src/main.cpp` | `setup()` y `loop()`: máquina de estados, LEDs, órdenes de la web, consola serie |
| `src/sensors.cpp` | Lectura y filtrado de HC-SR04, LDR, barrera IR y RC522 |
| `src/actuators.cpp` | Servo con movimiento suave, LEDs con PWM, patrones del zumbador |
| `src/net.cpp` | Tarea de red: Wi-Fi, validaciones, telemetría, órdenes, cola de eventos |
| `src/outbox.cpp` | Cola de eventos guardada en flash (NVS) |
| `src/beacon.cpp` | Anuncio BLE de la estación |
| `include/pins.h` | Conexionado |
| `include/settings.h` | Frecuencias, tiempos y constantes |
| `include/secrets.h` | Wi-Fi, servidor y clave del torno (no se sube a GitHub) |

### Dos núcleos, dos tareas

El ESP32 tiene dos núcleos y los usamos así:

- **Núcleo 1 – `loop()`**: lee sensores, ejecuta la máquina de estados y mueve actuadores. Da una vuelta cada ~5–30 ms.
- **Núcleo 0 – tarea `net`**: todo lo que habla con el servidor.

Se pasan información por **colas de FreeRTOS** (`qValReq`, `qValResp`, `qCmd`, `qAck`) y una foto del estado protegida con un mutex (`snapshot`). La idea es que una petición HTTP lenta (hasta 2 s) **nunca** deje de leer la barrera IR mientras alguien está cruzando.

## Inicialización (`setup`)

1. Puerto serie a 115200.
2. Colas y mutex de FreeRTOS.
3. Contador de arranques en NVS (sirve para fechar eventos guardados de un arranque anterior).
4. Cola de eventos: recupera lo que quedara pendiente en flash.
5. Actuadores: servo a 0° (cerrado), PWM de los LEDs a 5 kHz/10 bits, zumbador apagado.
6. Sensores: pines del HC-SR04, ADC (atenuación 11 dB, 0–3,3 V) de la barrera IR y de la LDR con su primera lectura, SPI y comprobación del RC522.
7. Anuncio BLE `NXP:<estación>`.
8. Evento `REINICIO` en la cola.
9. Arranca la tarea de red: conecta al Wi-Fi, pide hora por NTP y pide la configuración al servidor.

## Adquisición de datos

| Sensor | Frecuencia | Dato y unidad | Filtrado | Lectura incorrecta |
|---|---|---|---|---|
| HC-SR04 | 1 disparo cada 60 ms (~16 Hz) | distancia en **cm** (`tiempo_eco_µs / 58`) | **Mediana** de las últimas 5 lecturas (quita picos sueltos) | Sin eco en 25 ms → `NAN` ("nadie delante"). Valores < 2 cm o > 400 cm se descartan. ~10 s seguidos sin eco → sensor marcado como dudoso |
| LDR (GPIO 36) | cada 200 ms (media de 8 muestras) | tensión en **mV** → **lux aproximados** con la curva típica de la LDR (R = R₁₀·(lux/10)^−γ, R₁₀ = 10 kΩ, γ = 0,7) | **Media móvil exponencial** (α = 0,3). Día/noche: **histéresis** (noche < 2000 mV, día > 2300 mV) + **antirrebote** de 2 s | Si la LDR se suelta la tensión cae a 0 → se toma como noche y la luz guía queda encendida (lado seguro). No es un luxómetro: los lux sirven para el brillo y la gráfica |
| Barrera IR (GPIO 35) | cada vuelta del `loop` (y otra vez tras leer el RC522 y el HC-SR04) | ADC 0–4095 → cortado / libre | Media de 4 muestras; **histéresis** (cortado < 600, libre > 1200) + **antirrebote**: el cambio tiene que durar 50 ms | Un solo receptor no distingue "cortado" de "roto"; si se queda cortado más de `beam_stuck_ms` se genera incidencia |
| RC522 | busca tarjeta cada 100 ms | UID en hex, p. ej. `DE:AD:BE:EF` | La misma tarjeta no se vuelve a validar hasta pasados 2,5 s | Cada 5 s se lee el registro de versión; si da 0x00/0xFF se reinicia el lector. Si sigue sin responder → estado `ERROR` (no deja pasar) |

Todas las lecturas se mandan al servidor como telemetría cada 2 s (y al momento si cambia el estado). Ver [comunicaciones.md](comunicaciones.md).

## Interpretación de los datos

- **Umbral con histéresis (proximidad)**: alguien "se acerca" cuando la distancia baja de `approach_cm` (25 cm) y "se va" cuando sube de `approach_exit_cm` (35 cm). Con un solo umbral la luz de guía parpadearía si alguien se queda justo en el límite.
- **Interpolación (luz → brillo)**: por debajo de `lux_low` brillo mínimo, por encima de `lux_high` brillo máximo, y en medio una recta.
- **Umbral con histéresis (día/noche)**: con poca luz (LDR < 2000 mV durante 2 s) es "de noche" y la luz guía se queda encendida en reposo aunque no haya nadie; vuelve a "día" por encima de 2300 mV. La sombra de alguien que pasa no dura lo bastante para cambiarlo.
- **Detección de eventos (haz IR)**: un paso es *haz libre → cortado → libre*.
- **Combinación de sensores**: la entrada solo se apunta si hay **autorización vigente** (lector + servidor) **y** el haz ha hecho el ciclo completo. Si se corta el haz sin autorización → incidencia `PASO_SIN_AUTORIZACION`. Si hay autorización pero el haz no se corta en la ventana → `CANCELADA`.
- **Cambios de contexto**: modo (lo cambia la web), estado de la red y salud de los sensores cambian el estado de la máquina.

## Máquina de estados

| Estado | Qué significa | LEDs | Pasa a… |
|---|---|---|---|
| `ARRANQUE` | Esperando la configuración del servidor | — | según el modo; `SIN_RED` si no hay red en 10 s |
| `REPOSO` | Esperando viajero | blanco si alguien se acerca **o si es de noche** | `VALIDANDO` (tarjeta), `SIN_RED`, `ERROR` |
| `VALIDANDO` | Preguntando al servidor | blanco parpadeando | `AUTORIZADO`, `RECHAZADO`, `SIN_RED` |
| `AUTORIZADO` | Barrera abierta, esperando a que cruce | verde | `PASANDO` (haz cortado), `CERRANDO` (se acaba la ventana → `CANCELADA`) |
| `PASANDO` | Cruzando | verde | `CERRANDO` cuando el haz queda libre → `ENTRADA` |
| `CERRANDO` | Bajando la barrera | — | reposo; **no cierra mientras el haz esté cortado** |
| `RECHAZADO` | Tarjeta no válida (1,5 s) | rojo | reposo |
| `SIN_RED` | No llega al servidor: no abre a nadie | rojo parpadeando | reposo cuando vuelve la red |
| `BLOQUEADO` | Modo bloqueado desde la web | rojo fijo | según el modo |
| `MANTENIMIENTO` | No valida; barrera manual desde la web | blanco lento, verde si está abierta | según el modo |
| `EMERGENCIA` | Barrera abierta para evacuar; los pasos se apuntan como `PASO_LIBRE` | verde parpadeando | según el modo |
| `ERROR` | El lector RFID no responde | rojo parpadeando | reposo cuando vuelve a responder |

## Actuadores

| Actuador | Se activa cuando… | Cómo se controla | Tipo de control |
|---|---|---|---|
| Servo (barrera) | Autorización válida; modo emergencia; orden manual en mantenimiento | `ESP32Servo`, 50 Hz, pulsos de 500–2400 µs. Pasos de 3° cada 15 ms | Automático + manual (mixto) |
| LED verde | Autorizado / pasando / emergencia | PWM, brillo según la luz | Automático |
| LED rojo | Rechazado / bloqueado / sin red / error | PWM | Automático |
| LED blanco (guía) | En reposo: alguien se acerca, o es de noche / hay poca luz (siempre, sin mirar la distancia) | PWM | Automático |
| Zumbador | OK (1 pitido corto), error (2 pitidos), aviso (1 largo). Orden `beep` de la web | Digital a través de transistor; patrones no bloqueantes | Automático + manual |
| Todos los LEDs | Orden `identify` de la web: parpadean 3 s | — | Manual |

### Órdenes de la web

La tarea de red pregunta cada segundo `GET /api/device/commands`, mete cada orden en `qCmd` y el `loop()` la ejecuta y contesta con un ACK (`ok`, `error`, `result`).

| Orden | Qué hace | Comprobaciones en el ESP32 |
|---|---|---|
| `set_config` | Aplica modo y umbrales | Si hay un paso a medias, el cambio de modo espera a que termine (salvo emergencia, que es inmediata) |
| `open_gate` / `close_gate` | Mueve la barrera | Solo en modo mantenimiento. **No cierra si el haz está cortado** |
| `beep` | Pitido `ok` / `error` / `aviso` | Se rechaza si el zumbador está desactivado |
| `identify` | Parpadeo de todos los LEDs 3 s | — |

### Cómo evitamos estados incorrectos

- **Doble comprobación**: el servidor rechaza abrir a mano si no está en mantenimiento, y el ESP32 lo vuelve a comprobar antes de mover el servo.
- **Nunca se baja la barrera con alguien en medio** (haz cortado), ni al terminar un paso ni por orden de la web. Y si alguien se mete *mientras* está bajando, se vuelve a abrir y se espera a que salga.
- **Configuraciones viejas**: una `set_config` con versión menor que la aplicada se confirma pero no se aplica (no hay vuelta atrás si llega tarde). Una configuración vacía o rota tampoco se aplica.
- **Emergencia a mitad de paso**: se abre al momento, pero antes se apunta lo que estaba pasando (entrada o cancelación).
- **Hora de la entrada**: es el momento en que empezó a cruzar, no cuando terminó; y la ventana de paso descuenta lo que tardó la validación, para que el servidor no la rechace por llegar tarde.
- **Una autorización = una entrada**: el `auth_id` se borra en cuanto se usa; el servidor además lo marca como consumido.
- **Respuestas viejas**: cada validación lleva un `request_id`; si llega una respuesta que no es la que esperamos (tarde, de otra tarjeta), se ignora.
- **Órdenes repetidas**: se guardan las 16 últimas ejecutadas. Si el servidor reentrega una (porque se perdió el ACK), se reconfirma sin volver a ejecutarla.
- **Sin red no se abre**: si el servidor no contesta, el torno no deja pasar a nadie nuevo y lo dice con un patrón distinto al de "tarjeta rechazada".
- **Cola llena**: si hay 32 eventos sin mandar, se rechazan nuevos accesos antes que perder registros. Los eventos solo se descartan si el servidor dice que el lote está mal formado (400/413); con una clave incorrecta (401) se guardan y se reintentan.
- **Las validaciones van primero**: la tarea de red mira si hay una tarjeta esperando entre cada petición (telemetría, órdenes, cola), no solo al principio de la vuelta.

## Consola serie (pruebas y calibración)

Desde el monitor serie (115200):

| Orden | Efecto |
|---|---|
| `t DE:AD:BE:EF` | Como si se acercara esa tarjeta |
| `p` | Alguien cruza (haz cortado 600 ms) |
| `b` | Haz cortado fijo / volver al sensor real |
| `s` | Estado, modo, red, cola, distancia, luz (día/noche, mV y lux aprox.) y haz (con la lectura del ADC) |
| `a` | Calibrar la barrera IR: 20 lecturas del ADC en 2 s (probar con el haz libre y cortado) |
| `l` | Calibrar la LDR: 20 lecturas en mV y lux en 2 s (probar con luz normal y tapada) |

## Compilar

### PlatformIO (recomendado)
Abrir `firmware/` en VS Code con la extensión PlatformIO, crear `include/secrets.h` a partir de `secrets.example.h`, y *Build* / *Upload*. Las librerías se bajan solas.

### Compilar con Arduino IDE
1. Gestor de placas: *esp32* de Espressif, versión **2.0.17**.
2. Librerías: MFRC522 (1.4.11), ESP32Servo (3.0.6), ArduinoJson (7.4.2).
3. Crear una carpeta `NexoPaso` y copiar dentro **todos** los `.h` de `include/` y los `.cpp` de `src/`. Renombrar `main.cpp` a `NexoPaso.ino`.
4. Placa *ESP32 Dev Module* y **Partition Scheme: Huge APP (3MB No OTA/1MB SPIFFS)**.
