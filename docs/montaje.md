# Montaje del sistema físico

## Material

| Componente | Para qué | Alimentación |
|---|---|---|
| ESP32 DevKit (WROOM-32) | Cerebro del torno: sensores, actuadores, Wi-Fi y BLE | USB o 5 V de la fuente |
| Lector RFID RC522 + tarjetas MIFARE | Identificar la tarjeta | **3,3 V** |
| Barrera IR (emisor + receptor) o módulo FC-51 | Saber si alguien ha cruzado de verdad | 3,3–5 V |
| HC-SR04 | Distancia: saber si alguien se acerca | 5 V |
| BH1750 (GY-302) | Luz ambiente para ajustar el brillo | 3,3 V |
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
| BH1750 | SDA / SCL | GPIO 16 / GPIO 17 | I²C. ADDR a GND → dirección 0x23 |
| | VCC / GND | 3V3 / GND | |
| Barrera IR (receptor) | OUT | GPIO 27 | Pull-up interno a 3,3 V. Haz cortado = nivel bajo. Si el receptor lleva su propio pull-up a 5 V, quitadlo o usad divisor |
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

- **Los GPIO del ESP32 son de 3,3 V y no toleran 5 V.** Por eso el ECHO del HC-SR04 va con divisor, y el RC522 y el BH1750 se alimentan a 3,3 V.
- **Corriente por GPIO**: unos 20 mA como mucho recomendable. Los LEDs con 330 Ω se quedan en ~4 mA. El zumbador va por transistor para no cargar el pin.
- **El servo no se alimenta del ESP32.** En cada movimiento pide picos de varios cientos de mA y reiniciaría la placa. Va a la fuente de 5 V con masa común y un condensador de 470–1000 µF. Además, el firmware lo mueve en pasos de 3° para suavizar el pico.
- **GPIO 34 es solo entrada** (perfecto para el ECHO). Hemos evitado los pines de arranque (0, 2, 12, 15) para que la placa arranque bien con todo conectado.
- **Masa común**: GND de la fuente, del ESP32 y de todos los módulos unidos.

## Simulación

Si falta algún componente, hay dos opciones:

1. **Simulador del torno** ([`simulator/`](../simulator)): hace todo lo del ESP32 en el ordenador.
2. **Consola serie del firmware**: con el ESP32 conectado, desde el monitor serie `t <uid>` hace como si se acercara una tarjeta, `p` como si alguien cruzara, `b` deja el haz cortado. Así se prueba la placa real sin lector o sin barrera.

Para el esquema del circuito se puede usar Fritzing o Wokwi (<https://wokwi.com/projects/new/esp32>) con la tabla de arriba.
