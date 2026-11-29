// Anuncio Bluetooth LE con el identificador de la estación.
// Solo informa ("estás en la estación X"); nunca sirve para abrir ni para registrar un paso (RF12).
#pragma once

namespace beacon {
void begin(const char *stationId);
}
