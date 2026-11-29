#include "beacon.h"
#include "settings.h"
#include <Arduino.h>

#if BLE_ENABLED
#include <BLEDevice.h>
#include <BLEAdvertising.h>
#endif

namespace beacon {

void begin(const char *stationId) {
#if BLE_ENABLED
  // Nombre corto "NXP:<estación>": la web lo busca con el prefijo "NXP:" (Web Bluetooth)
  String name = String("NXP:") + stationId;
  BLEDevice::init(name.c_str());
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  BLEAdvertisementData data;
  data.setFlags(0x06);  // general discoverable, sin BR/EDR
  data.setName(name.c_str());
  adv->setAdvertisementData(data);
  adv->setScanResponse(false);
  adv->setMinInterval(0x320);  // 500 ms: suficiente para detectar la estación y gasta poco
  adv->setMaxInterval(0x640);  // 1 s
  adv->start();
  Serial.printf("[ble] anunciando %s\n", name.c_str());
#else
  (void)stationId;
#endif
}

}  // namespace beacon
