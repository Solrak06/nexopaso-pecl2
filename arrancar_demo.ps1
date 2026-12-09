# Arranque para la demo: comprueba la IP del portátil contra secrets.h y levanta el servidor.
# Uso: clic derecho -> "Ejecutar con PowerShell", o:  powershell -ExecutionPolicy Bypass -File arrancar_demo.ps1
$raiz = $PSScriptRoot
$secrets = Join-Path $raiz "firmware\include\secrets.h"

# 1) IP actual del Wi-Fi
$ip = (Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias "Wi-Fi*" -ErrorAction SilentlyContinue |
       Where-Object { $_.IPAddress -notlike "169.254*" } | Select-Object -First 1).IPAddress
$red = (Get-NetConnectionProfile -ErrorAction SilentlyContinue | Select-Object -First 1).Name
Write-Host "Wi-Fi conectado a: $red"
Write-Host "IP del portátil:    $ip"

# 2) IP que tiene grabada el ESP32
$url = (Select-String -Path $secrets -Pattern '#define\s+SERVER_URL\s+"([^"]+)"').Matches.Groups[1].Value
$ipEsp = ([uri]$url).Host
Write-Host "El ESP32 busca:     $url"
if (-not $ip) {
  Write-Host "`nNO hay Wi-Fi: conecta el portátil al hotspot del móvil y vuelve a ejecutar." -ForegroundColor Red
  exit 1
}
if ($ip -ne $ipEsp) {
  Write-Host "`nATENCIÓN: la IP ha cambiado ($ipEsp -> $ip)." -ForegroundColor Yellow
  Write-Host "Hay que poner SERVER_URL ""http://$($ip):8080"" en firmware\include\secrets.h y volver a subir el firmware." -ForegroundColor Yellow
} else {
  Write-Host "`nIP correcta: el ESP32 encontrará el servidor." -ForegroundColor Green
}

# 3) Servidor: Docker si está disponible, si no con Node directamente
docker info *> $null
if ($LASTEXITCODE -eq 0) {
  Write-Host "`nArrancando con Docker..."
  Set-Location $raiz; docker compose up -d --build
  Write-Host "Web: http://localhost:8080   (desde otro dispositivo: http://$($ip):8080)"
} else {
  Write-Host "`nDocker no está disponible: arranco con Node (deja esta ventana abierta)."
  Get-Content (Join-Path $raiz ".env") | Where-Object { $_ -match '^\s*[^#].*=' } | ForEach-Object {
    $k, $v = $_ -split '=', 2; Set-Item -Path "env:$($k.Trim())" -Value $v.Trim()
  }
  $env:PORT = "8080"
  Write-Host "Web: http://localhost:8080   (desde otro dispositivo: http://$($ip):8080)"
  Set-Location (Join-Path $raiz "backend")
  node --disable-warning=ExperimentalWarning build/src/server.js
}
