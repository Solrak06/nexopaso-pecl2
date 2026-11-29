// Server-Sent Events: la web se queda escuchando y el servidor le empuja
// la telemetría, los accesos y el estado de las órdenes en cuanto llegan.

import type { Response } from "express";

const clients = new Set<Response>();

export function addClient(res: Response) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("retry: 3000\n\n");
  clients.add(res);
  res.on("close", () => clients.delete(res));
}

export function broadcast(type: string, data: unknown) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) c.write(msg);
}

// Latido para que proxies y navegadores no corten la conexión por inactividad
setInterval(() => {
  for (const c of clients) c.write(": ping\n\n");
}, 20_000).unref();
