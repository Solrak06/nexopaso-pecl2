// Constantes del firmware: frecuencias de muestreo, tiempos y valores por defecto.
// Los umbrales que se pueden cambiar desde la web están en DeviceConfig (shared.h).
#pragma once

#define FW_VERSION "1.0.0"

// ---- Frecuencias de adquisición
#define US_PERIOD_MS          60     // HC-SR04: un disparo cada 60 ms (lo mínimo que recomienda el fabricante) ≈ 16 Hz
#define US_TIMEOUT_US         25000  // eco máximo ≈ 4,3 m; si no vuelve, "sin eco"
#define US_MEDIAN_N           5      // mediana de las últimas 5 lecturas para quitar picos
#define US_FAULT_AFTER        170    // ≈10 s seguidos sin eco -> marcamos el sensor como dudoso

#define LIGHT_PERIOD_MS       500    // BH1750: 2 lecturas por segundo
#define LIGHT_EMA_ALPHA       0.3f   // filtro de media móvil exponencial
#define LIGHT_FAULT_AFTER     5      // 5 errores seguidos -> sensor en fallo, brillo por defecto
#define LIGHT_DEFAULT_BRIGHT  70     // % de brillo si no hay sensor de luz

#define BEAM_DEBOUNCE_MS      50     // el haz tiene que estar estable 50 ms para cambiar de estado

#define RFID_POLL_MS          100    // se mira si hay tarjeta 10 veces por segundo
#define RFID_SAME_CARD_MS     2500   // la misma tarjeta no se vuelve a validar hasta pasados 2,5 s
#define RFID_HEALTH_MS        5000   // cada 5 s se comprueba que el lector responde

// ---- Tiempos de la máquina de estados
#define REJECT_SHOW_MS        1500   // tiempo con la luz roja tras un rechazo
#define CLOSE_SETTLE_MS       600    // margen para que el servo termine de cerrar
#define BOOT_NET_WAIT_MS      10000  // si al arrancar no hay red en 10 s -> SIN_RED
#define NET_LOST_AFTER_MS     4000   // sin poder hablar con el servidor durante 4 s -> SIN_RED
#define IDENTIFY_MS           3000   // parpadeo de la orden "identify"

// ---- Red
#define HTTP_TIMEOUT_MS       2000   // objetivo RNF01: respuesta en menos de 2 s
#define TELEMETRY_PERIOD_MS   2000   // telemetría cada 2 s (y al momento si cambia el estado)
#define COMMAND_POLL_MS       1000   // se preguntan las órdenes pendientes cada segundo
#define OUTBOX_FLUSH_MS       1000   // se intenta vaciar la cola de eventos cada segundo
#define OUTBOX_CAPACITY       32     // eventos guardados en flash si no hay red
#define WIFI_RETRY_MS         5000

// ---- Servo
#define SERVO_CLOSED_DEG      0
#define SERVO_OPEN_DEG        90
#define SERVO_STEP_DEG        3      // movimiento suave: 3° cada 15 ms (≈0,45 s para abrir)
#define SERVO_STEP_MS         15

// ---- Bluetooth (anuncio de la estación para el móvil)
#define BLE_ENABLED           1
