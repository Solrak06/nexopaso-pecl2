// Copia este fichero como "secrets.h" (en esta misma carpeta) y pon vuestros datos.
// secrets.h está en el .gitignore para que no se suba la contraseña del Wi-Fi a GitHub.
#pragma once

#define WIFI_SSID     "nombre-de-la-red"
#define WIFI_PASSWORD "contraseña-de-la-red"

// IP del ordenador donde corre el Docker con el servidor (misma red que el ESP32)
#define SERVER_URL    "http://192.168.1.50:8080"

// Tienen que coincidir con DEVICE_ID y DEVICE_KEY del fichero .env del servidor
#define DEVICE_ID     "torno-01"
#define DEVICE_KEY    "cambia-esta-clave"

// Nombre de la estación que se anuncia por Bluetooth
#define STATION_ID    "EST-ALCALA-01"

// HTTPS (opcional). Si lo activáis, SERVER_URL tiene que empezar por https:// y hay que pegar
// aquí el certificado raíz de la CA (ver docs/comunicaciones.md, apartado HTTPS).
#define USE_TLS 0
static const char ROOT_CA_PEM[] = R"PEM(
-----BEGIN CERTIFICATE-----
...pega aquí el certificado raíz...
-----END CERTIFICATE-----
)PEM";
