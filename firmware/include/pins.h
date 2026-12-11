// Conexionado del ESP32 DevKit (WROOM-32). Revisadlo contra la serigrafía de vuestra placa antes de cablear.
//
//  Componente        Pin ESP32         Notas
//  ---------------   ---------------   -----------------------------------------------------------
//  RC522 (SPI)       SCK 18, MISO 19,  Alimentar a 3,3 V (¡NO a 5 V!). El pin "SDA" del módulo es el SS.
//                    MOSI 23, SS 21,
//                    RST 22
//  LDR               GPIO 36 (VP)      Divisor: 3,3 V -> LDR -> GPIO 36 -> 10 kΩ -> GND. Analógico (ADC1).
//                                      Más luz = más tensión. ¡A 3,3 V, nunca a 5 V! GPIO 36 es solo entrada.
//  Barrera IR        GPIO 35 (ADC1)    Receptor: 3,3 V -> fotodiodo IR (cátodo arriba) -> GPIO 35 -> 1 MΩ -> GND.
//                                      Emisor: LED IR enfrente, con su resistencia. Analógico (ADC1).
//                                      Haz libre = tensión alta; cortado = tensión baja. GPIO 35 es solo entrada.
//  HC-SR04           TRIG 32, ECHO 34  Se alimenta a 5 V, así que ECHO saca 5 V: DIVISOR 1 kΩ + 1,8 kΩ
//                                      (ECHO -> 1k -> GPIO34 -> 1,8k -> GND) ≈ 3,2 V. GPIO34 es solo entrada.
//  Servo SG90        GPIO 25           Alimentación de la FUENTE de 5 V externa, no del pin 5V del ESP32.
//                                      Masa común con el ESP32. Condensador de 470-1000 µF en la alimentación.
//  LED verde         GPIO 26           Con resistencia de 330 Ω en serie.
//  LED rojo          GPIO 33           Con resistencia de 330 Ω en serie.
//  LED guía (blanco) GPIO 13           Con resistencia de 330 Ω en serie.
//  Zumbador activo   GPIO 14           A través de transistor NPN (2N2222/BC337): GPIO -> 1 kΩ -> base,
//                                      emisor a GND, zumbador entre 5 V y colector.

#pragma once

#define PIN_RFID_SS     21
#define PIN_RFID_RST    22
#define PIN_SPI_SCK     18
#define PIN_SPI_MISO    19
#define PIN_SPI_MOSI    23

// Los dos sensores analógicos van en ADC1: el ADC2 no funciona con el Wi-Fi encendido
#define PIN_LIGHT       36  // VP
#define PIN_BEAM        35

#define PIN_US_TRIG     32
#define PIN_US_ECHO     34

#define PIN_SERVO       25
#define PIN_LED_GREEN   26
#define PIN_LED_RED     33
#define PIN_LED_GUIDE   13
#define PIN_BUZZER      14
#define BUZZER_ACTIVE_HIGH 1
