# Cómo poner en marcha NexoPaso en tu ordenador

Guía para el equipo: qué hay que instalar, qué ficheros hay que crear y qué comandos escribir para que funcione en otro PC.

Hay dos formas de probarlo:

- **A. Sin la placa:** servidor + web + simulador del torno. Sirve en cualquier casa y no hace falta tocar el firmware.
- **B. Con el ESP32:** lo mismo, pero con la maqueta de verdad. Hay que poner los datos de tu Wi-Fi y tu IP en el firmware.

> El servidor y el ESP32 tienen que estar en la **misma red Wi-Fi**. Si la maqueta está en otra casa, usa la opción A.

---

## 1. Instalar los programas

| Programa | Para qué | Dónde |
|---|---|---|
| Git | Descargar el repositorio | https://git-scm.com |
| Docker Desktop (recomendado) o Node.js 22.13+ | Arrancar el servidor | https://www.docker.com / https://nodejs.org |
| Python 3 | Simulador y subir el firmware | https://www.python.org (marcar "Add to PATH") |

Docker Desktop en Windows suele pedir **reiniciar el ordenador** después de instalarlo.

## 2. Descargar el repositorio

```
git clone https://github.com/Solrak06/nexopaso-pecl2.git
cd nexopaso-pecl2
```

Si ya lo tenías descargado, actualízalo con `git pull`.

## 3. Crear el fichero `.env` (claves del servidor)

El `.env` **no está en GitHub** (tiene claves). Cada uno se lo crea a partir del ejemplo:

```
copy .env.example .env
```

Ábrelo con el Bloc de notas y cambia como mínimo esta línea por una clave inventada:

```
DEVICE_KEY=pon-aqui-tu-clave
```

| Clave | Qué es | ¿Cambiarla? |
|---|---|---|
| `DEVICE_ID` | Nombre del torno (`torno-01`) | No |
| `DEVICE_KEY` | Contraseña del torno. Tiene que ser la misma en el simulador o en `secrets.h` | **Sí** |
| `STATION_ID` | Nombre de la estación (`EST-ALCALA-01`) | No |
| `ADMIN_USER` / `ADMIN_PASSWORD` | Usuario de la web (`admin` / `nexopaso`) | Opcional |
| `SEED_DEMO` | Crea tarjetas de prueba la primera vez | Dejar en `true` |

## 4. Arrancar el servidor

**Con Docker** (desde la carpeta `nexopaso-pecl2`):

```
docker compose up -d --build
```

Para pararlo: `docker compose down`. Para borrar también la base de datos: `docker compose down -v`.

**Sin Docker**, con Node:

```
cd backend
npm install
npm run dev
```

Deja esa terminal abierta mientras lo uses.

En Windows también se puede hacer todo con el script `arrancar_demo.ps1`, que comprueba la IP y arranca el servidor solo:

```
powershell -ExecutionPolicy Bypass -File arrancar_demo.ps1
```

## 5. Abrir la web

Abre **http://localhost:8080** y entra con `admin` / `nexopaso` (o lo que pusieras en el `.env`).

Hasta que no se conecte un torno (simulador o ESP32), la web dirá "ESP32 no encontrado". Es normal.

---

## Opción A: probar con el simulador (sin placa)

En **otra terminal**, desde la carpeta `nexopaso-pecl2`:

```
cd simulator
python simulador_torno.py --key pon-aqui-tu-clave --demo
```

- `--key` tiene que ser la misma `DEVICE_KEY` del `.env`.
- `--demo` repite escenarios solo (tarjeta válida, rechazada, sin pasar, colarse...).
- Sin `--demo` puedes escribir órdenes a mano: `t DE:AD:BE:EF` (pasar tarjeta), `p` (cruzar), `b` (bloquear el haz).
- No hace falta instalar nada con pip: solo usa librerías de Python.

En la web verás el torno conectado y cómo se llenan el Panel y los Accesos.

Tarjetas de prueba que se crean solas: `DE:AD:BE:EF` (válida), `CA:FE:00:01` (abono caducado), `0B:10:C0:DE` (bloqueada), `FA:CE:B0:0C` (sin abono).

---

## Opción B: probar con el ESP32

### B1. Saber la IP del ordenador

```
ipconfig
```

Apunta la **Dirección IPv4** del adaptador **Wi-Fi** (por ejemplo `192.168.1.37`). No uses la de "vEthernet" ni la de Docker.

### B2. Crear `firmware/include/secrets.h`

Tampoco está en GitHub. Créalo a partir del ejemplo:

```
copy firmware\include\secrets.example.h firmware\include\secrets.h
```

Y rellénalo con los datos de **tu** red:

```c
#define WIFI_SSID     "nombre-de-tu-wifi"
#define WIFI_PASSWORD "contraseña-de-tu-wifi"
#define SERVER_URL    "http://192.168.1.37:8080"   // tu IP del paso B1, con :8080
#define DEVICE_ID     "torno-01"
#define DEVICE_KEY    "pon-aqui-tu-clave"          // la misma que en el .env
#define STATION_ID    "EST-ALCALA-01"
#define USE_TLS 0
```

Cuidado:

- La red tiene que ser de **2,4 GHz** (el ESP32 no ve las de 5 GHz).
- **No vale eduroam** ni redes con usuario. Si no hay otra, usa el hotspot del móvil y conecta también el PC a ese hotspot.
- Si cambias de red o de IP, hay que cambiar `secrets.h` y volver a subir el firmware.

### B3. Abrir el puerto 8080 en el firewall

Una sola vez, en PowerShell **como administrador**:

```
New-NetFirewallRule -DisplayName "NexoPaso 8080" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow
```

### B4. Subir el firmware

Conecta el ESP32 por USB. Si Windows no lo detecta (no aparece un puerto COM en el Administrador de dispositivos), instala el driver **CH340** (buscar "CH341SER" en la web de WCH).

```
pip install platformio
cd firmware
python -m platformio run -t upload
```

Si hay varios puertos COM, indica el tuyo: `python -m platformio run -t upload --upload-port COM6`.

Para ver lo que dice la placa (Wi-Fi, tarjetas leídas, estado):

```
python -m platformio device monitor -b 115200
```

En el monitor se puede escribir `s` para ver el estado de todos los sensores.

### B5. Comprobar

En la web tiene que salir **"ESP32 conectado"** y, en el Panel, la sección **Módulos detectados** dice qué sensores están respondiendo. Las tarjetas nuevas que acerques aparecen en la pestaña **Tarjetas** para darlas de alta.

---

## Si algo falla

| Problema | Qué mirar |
|---|---|
| La web no abre | ¿Está el servidor arrancado (paso 4)? ¿Usas `http://` y el puerto `8080`? |
| "ESP32 no encontrado" con el simulador | La `--key` no coincide con `DEVICE_KEY` del `.env` |
| "ESP32 no encontrado" con la placa | IP de `SERVER_URL` mal, PC y ESP32 en redes distintas, o falta la regla del firewall |
| `docker` no funciona | Abrir Docker Desktop y esperar a que arranque (o reiniciar el PC tras instalarlo). Si no, usar Node |
| La placa no aparece en COM | Driver CH340 o cable USB que solo carga (probar otro cable) |
| Un sensor sale en rojo en "Módulos detectados" | Revisar su cableado con la tabla de pines de `firmware/include/pins.h` |

## Antes de subir cambios a GitHub

```
git pull
git add <ficheros que has cambiado>
git commit -m "qué has cambiado"
git push
```

**Nunca** subas `.env` ni `firmware/include/secrets.h` (ya están en el `.gitignore`, no los fuerces con `git add -f`).
