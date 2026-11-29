// Tarea de red (FreeRTOS, núcleo 0). Se encarga de todo lo que habla con el servidor
// para que una petición lenta nunca bloquee la lectura de sensores del bucle principal (núcleo 1).
#pragma once

namespace net {
void begin();
}
