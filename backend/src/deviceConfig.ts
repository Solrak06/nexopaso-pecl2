// Configuración que el servidor le manda al torno (umbrales y modo).
// La web la cambia y el ESP32 la recibe como una orden "set_config".

export const MODES = ["auto", "bloqueado", "mantenimiento", "emergencia"] as const;
export type Mode = (typeof MODES)[number];

export interface DeviceConfig {
  /** auto: funcionamiento normal. bloqueado: no deja pasar a nadie.
   *  mantenimiento: permite abrir/cerrar a mano desde la web.
   *  emergencia: barrera abierta para evacuar, no se valida nada. */
  mode: Mode;
  /** Distancia (cm) por debajo de la cual consideramos que alguien se acerca. */
  approach_cm: number;
  /** Distancia (cm) por encima de la cual damos por hecho que se ha ido (histéresis). */
  approach_exit_cm: number;
  /** Tiempo (ms) que tiene el usuario para cruzar después de que se abra la barrera. */
  pass_window_ms: number;
  /** Por debajo de estos lux, brillo mínimo. */
  lux_low: number;
  /** Por encima de estos lux, brillo máximo. */
  lux_high: number;
  /** Brillo mínimo y máximo de los LEDs en %. */
  brightness_min: number;
  brightness_max: number;
  /** Si el zumbador suena o no. */
  buzzer_enabled: boolean;
  /** Si el haz sigue cortado más de esto (ms) se genera una incidencia. */
  beam_stuck_ms: number;
}

export const DEFAULT_CONFIG: DeviceConfig = {
  mode: "auto",
  approach_cm: 25,
  approach_exit_cm: 35,
  pass_window_ms: 5000,
  lux_low: 50,
  lux_high: 500,
  brightness_min: 15,
  brightness_max: 100,
  buzzer_enabled: true,
  beam_stuck_ms: 8000,
};

type Range = [number, number];
const RANGES: Record<string, Range> = {
  approach_cm: [5, 200],
  approach_exit_cm: [6, 250],
  pass_window_ms: [2000, 20000],
  lux_low: [0, 5000],
  lux_high: [1, 20000],
  brightness_min: [0, 100],
  brightness_max: [1, 100],
  beam_stuck_ms: [2000, 60000],
};

/** Mezcla la configuración actual con los cambios que llegan de la web y comprueba que todo tenga sentido.
 *  Devuelve el error en texto si algo no cuadra, para enseñárselo al usuario tal cual. */
export function mergeConfig(current: DeviceConfig, patch: unknown): { config?: DeviceConfig; error?: string } {
  if (typeof patch !== "object" || patch === null) return { error: "La configuración tiene que ser un objeto" };
  const p = patch as Record<string, unknown>;
  const next: DeviceConfig = { ...current };

  for (const [key, value] of Object.entries(p)) {
    if (key === "mode") {
      if (!MODES.includes(value as Mode)) return { error: `Modo no válido: ${String(value)}` };
      next.mode = value as Mode;
    } else if (key === "buzzer_enabled") {
      if (typeof value !== "boolean") return { error: "buzzer_enabled tiene que ser true o false" };
      next.buzzer_enabled = value;
    } else if (key in RANGES) {
      const n = Number(value);
      const [min, max] = RANGES[key];
      if (!Number.isFinite(n) || n < min || n > max) return { error: `${key} tiene que estar entre ${min} y ${max}` };
      (next as unknown as Record<string, number>)[key] = Math.round(n);
    } else {
      return { error: `Campo desconocido: ${key}` };
    }
  }

  if (next.approach_exit_cm <= next.approach_cm)
    return { error: "La distancia de salida tiene que ser mayor que la de aproximación (histéresis)" };
  if (next.lux_high <= next.lux_low) return { error: "lux_high tiene que ser mayor que lux_low" };
  if (next.brightness_max < next.brightness_min) return { error: "El brillo máximo no puede ser menor que el mínimo" };
  return { config: next };
}
