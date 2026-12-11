# Montaje del sistema físico

## Material

| Componente | Para qué | Alimentación |
|---|---|---|
| ESP32 DevKit (WROOM-32) | Cerebro del torno: sensores, actuadores, Wi-Fi y BLE | USB o 5 V de la fuente |
| Lector RFID RC522 + tarjetas MIFARE | Identificar la tarjeta | **3,3 V** |
| Barrera IR: LED emisor IR + fotodiodo receptor IR + resistencia de 1 MΩ | Saber si alguien ha cruzado de verdad | 3,3 V |
| HC-SR04 | Distancia: saber si alguien se acerca | 5 V |
| LDR (fotorresistencia, tipo GL5528) + resistencia de 10 kΩ | Luz ambiente: brillo de los LEDs y luz guía de noche | 3,3 V |
| Servo SG90 | Mover el brazo de la barrera | 5 V de la **fuente externa** |
| LED verde, rojo y blanco + 3 resistencias de 330 Ω | Señalizar el estado | GPIO (3,3 V) |
| Zumbador activo + transistor NPN (2N2222/BC337) + 1 kΩ | Avisos sonoros | 5 V a través del transistor |
| Fuente 5 V / 2 A, condensador 470–1000 µF, 100 nF | Alimentación estable del servo | — |
| Resistencias 1 kΩ y 1,8 kΩ | Divisor de tensión del ECHO | — |

## Conexionado

| Componente | Pin del módulo | ESP32 | Notas |
|---|---|---|---|
| RC522 | SDA (SS) | GPIO 21 | En modo SPI el pin "SDA" del módulo hace de SS |
| | SCK | GPIO 18 | |
| | MOSI | GPIO 23 | |
| | MISO | GPIO 19 | |
| | RST | GPIO 22 | |
| | 3.3V / GND | 3V3 / GND | **No conectarlo a 5 V** |
| LDR | una pata | 3V3 | Sin polaridad. **A 3,3 V, nunca a 5 V** |
| | otra pata | GPIO 36 (VP) | Y de ese mismo punto, 10 kΩ a GND (divisor). Lectura analógica: más luz = más tensión |
| Barrera IR (receptor) | cátodo (pata corta) | 3V3 | Fotodiodo en inversa |
| | ánodo (pata larga) | GPIO 35 | Y de ese mismo punto, **1 MΩ** a GND. Lectura analógica: haz libre ≈ 2000, cortado ≈ 0 |
| Barrera IR (emisor) | LED IR | 3V3 / GPIO con su resistencia | Enfrentado y alineado con el receptor (se ve morado con la cámara del móvil) |
| HC-SR04 | TRIG | GPIO 32 | 3,3 V basta para disparar |
| | ECHO | GPIO 34 **por divisor** | ECHO → 1 kΩ → GPIO34 → 1,8 kΩ → GND (≈3,2 V) |
| | VCC / GND | 5 V / GND | |
| Servo SG90 | Señal (naranja) | GPIO 25 | |
| | + (rojo) / − (marrón) | 5 V fuente / GND común | Condensador grande entre 5 V y GND cerca del servo |
| LED verde | ánodo | GPIO 26 → 330 Ω | cátodo a GND |
| LED rojo | ánodo | GPIO 33 → 330 Ω | |
| LED guía (blanco) | ánodo | GPIO 13 → 330 Ω | |
| Zumbador | − | colector del NPN | GPIO 14 → 1 kΩ → base; emisor a GND; + del zumbador a 5 V |

## Cosas a tener en cuenta (características eléctricas del ESP32)

- **Los GPIO del ESP32 son de 3,3 V y no toleran 5 V.** Por eso el ECHO del HC-SR04 va con divisor, y el RC522, la LDR y el receptor IR se alimentan a 3,3 V.
- **Corriente por GPIO**: unos 20 mA como mucho recomendable. Los LEDs con 330 Ω se quedan en ~4 mA. El zumbador va por transistor para no cargar el pin.
- **El servo no se alimenta del ESP32.** En cada movimiento pide picos de varios cientos de mA y reiniciaría la placa. Va a la fuente de 5 V con masa común y un condensador de 470–1000 µF. Además, el firmware lo mueve en pasos de 3° para suavizar el pico.
- **Entradas analógicas en ADC1**: la barrera IR (GPIO 35) y la LDR (GPIO 36) van en pines del ADC1 porque el ADC2 deja de funcionar con el Wi-Fi encendido. Los umbrales se calibran desde la consola serie (`a` para el haz, `l` para la LDR) y se cambian en `include/settings.h`.
- **GPIO 34, 35 y 36 son solo entrada** (perfectos para el ECHO y los dos sensores analógicos). Hemos evitado los pines de arranque (0, 2, 12, 15) para que la placa arranque bien con todo conectado.
- **Masa común**: GND de la fuente, del ESP32 y de todos los módulos unidos.

## Simulación

Si falta algún componente, hay dos opciones:

1. **Simulador del torno** ([`simulator/`](../simulator)): hace todo lo del ESP32 en el ordenador.
2. **Consola serie del firmware**: con el ESP32 conectado, desde el monitor serie `t <uid>` hace como si se acercara una tarjeta, `p` como si alguien cruzara, `b` deja el haz cortado. Así se prueba la placa real sin lector o sin barrera. `a` y `l` sacan 20 lecturas del haz IR y de la LDR para ajustar los umbrales.

Para el esquema del circuito se puede usar Fritzing o Wokwi (<https://wokwi.com/projects/new/esp32>) con la tabla de arriba.
