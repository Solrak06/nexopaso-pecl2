# Pruebas

## Lo que ya está comprobado

| Qué | Cómo | Resultado |
|---|---|---|
| API del servidor | `cd backend && npm test` (12 pruebas automáticas, `node --test`) | 12/12 OK |
| Flujo completo sin hardware | Servidor + `simulador_torno.py --demo` + web abierta | Entradas, rechazos, cancelaciones, caída de red y paso sin validar se ven en la web en directo |
| Orden web → torno → respuesta | Botón "Pitido OK" con el simulador conectado | Orden `ejecutada` en ~0,1 s con la respuesta del torno |
| Firmware compila | PlatformIO, `esp32dev`, core 2.0.17 | OK sin avisos: RAM 19,7 %, flash 1,64 MB de 3 MB. Con `USE_TLS 1` también compila (1,76 MB) |
| Revisión de la lógica del firmware | Revisión independiente del código (concurrencia, temporizadores, máquina de estados) | 9 fallos encontrados y corregidos, entre ellos: barrera que podía bajar sobre alguien que se mete mientras cierra, y eventos borrados ante un 401 |
| Persistencia | Reiniciar el servidor con la misma base de datos | Los datos siguen ahí |

**Falta**: probar el firmware en el ESP32 real con el montaje. La tabla de abajo es la lista para hacerlo.

## Pruebas automáticas del servidor

| Prueba | Requisito |
|---|---|
| Un dispositivo con clave incorrecta recibe 401 | Seguridad |
| Cada tipo de tarjeta da su motivo (vigente, caducada, bloqueada, sin abono, desconocida, UID inválido) | RF01, RF02 |
| La misma `request_id` devuelve la misma respuesta | Reintentos del ESP32 |
| Una autorización da **una** entrada aunque se reenvíe el evento o se mande otro | RF05, RF07 |
| Una autorización cancelada ya no sirve | RF06 |
| Una entrada que llega tarde desde la cola se acepta si pasó dentro de la ventana, y se rechaza si no | RF14 |
| Lote de eventos e incidencias | RF14 |
| La telemetría se guarda y los valores imposibles quedan como `null` | Tratamiento de errores |
| Abrir a mano solo en mantenimiento; ciclo pendiente → enviada → ejecutada; fuera de "auto" no se valida a nadie | Control |
| Umbrales incoherentes (histéresis al revés, campos inventados) se rechazan | Control |
| Sin sesión no se ve nada; un usuario de consulta no puede mandar órdenes | RNF05 |
| Una tarjeta desconocida aparece para darla de alta y después funciona | Gestión |

## Pruebas con el montaje (para hacer en el laboratorio)

Marcad cada una cuando funcione y apuntad lo que mida. Para las fotos de la memoria, mejor hacerlas aquí.

| # | Prueba | Cómo | Qué debería pasar | ✔ |
|---|---|---|---|---|
| T01 | Lectura de tarjetas | Acercar cada tarjeta; dejarla encima 5 s | UID correcto en el monitor serie; dejarla encima **no** valida varias veces | |
| T02 | Motivos | Tarjeta vigente, caducada, bloqueada y desconocida | Solo la vigente abre; en la web, cada rechazo con su motivo | |
| T03 | Paso completo | Validar y cruzar 20 veces | 20 entradas en Accesos, ni una de más | |
| T04 | Valida y no pasa | Validar 10 veces sin cruzar | 10 "validó y no pasó", 0 entradas | |
| T05 | Colarse | Cortar el haz sin validar | Incidencia "Alguien cruzó sin validar" + pitido de error | |
| T06 | Proximidad | Acercar la mano por debajo de 25 cm y alejarla | LED blanco se enciende y se apaga, sin parpadeos en el límite | |
| T07 | Luz | Tapar la LDR / iluminarla con la linterna del móvil | El brillo de los LEDs baja / sube (se ve en la web). Tapada, a los ~2 s la luz guía se enciende **aunque no haya nadie cerca**; destapada, se apaga a los ~2 s | |
| T08 | Sin red antes | Apagar el router o el servidor y acercar una tarjeta | No abre, LED rojo parpadeando, estado `SIN_RED` | |
| T09 | Sin red después | Validar, desconectar el servidor, cruzar, reconectar | La entrada aparece en la web al volver, marcada "desde la cola local" | |
| T10 | Reinicio | Desenchufar el ESP32 con eventos en cola y volver a enchufar | Los eventos llegan igual | |
| T11 | Órdenes | Desde la web: pitido, parpadear LEDs, modo mantenimiento, abrir/cerrar | Se ve/oye en la maqueta y la orden sale `ejecutada` | |
| T12 | No cerrar encima | Mantenimiento, cortar el haz y pulsar "Cerrar barrera" | Orden `rechazada`: "hay algo cortando el haz" | |
| T13 | Emergencia | Poner modo emergencia | Barrera abierta, verde parpadeando, los pasos salen como "paso libre" | |
| T14 | Umbrales | Cambiar la aproximación a 10 cm desde la web | La guía ya no se enciende a 20 cm | |
| T15 | Servo | Abrir y cerrar 20 veces seguidas | El ESP32 no se reinicia (si se reinicia: revisar fuente y condensador) | |
| T16 | Tiempos | Cronometrar tarjeta → luz verde, y entrada → aparece en la web | Objetivo: < 2 s (RNF01) y < 5 s (RNF02). Apuntad lo medido | |
