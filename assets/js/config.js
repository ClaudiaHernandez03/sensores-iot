/**
 * @file config.js
 * @description Configuración centralizada para la Práctica 5.2: Electrónica Sensorial para IoT.
 * Contratos reales de AWS (FastAPI + Amazon RDS MySQL + WSS) reutilizados de 4.1 / 5.1.
 * Publicación prevista en GitHub Pages (HTTPS) sin API Key en frontend.
 */

export const APP_CONFIG = Object.freeze({
  PROJECT_NAME: 'Electrónica Sensorial para IoT · Práctica 5.2',
  DEVELOPER_NAME: 'Claudia America Hernandez Jimenez',
  DEVELOPER_ID: 'L21200607',
  ACADEMIC_YEAR: 2026,
  APP_VERSION: '0.1.0',
  COMMAND_ORIGIN: 'MOBILE_SENSOR_APP',

  // 1. Infraestructura AWS existente
  API_BASE_URL: 'https://vehiculo-iot-api.duckdns.org',
  WS_BASE_URL: 'wss://vehiculo-iot-api.duckdns.org',
  SWAGGER_URL: 'https://vehiculo-iot-api.duckdns.org/docs',
  OPENAPI_URL: 'https://vehiculo-iot-api.duckdns.org/openapi.json',

  // 2. Vehículo de pruebas asignado
  VEHICLE_ID: 1,
  VEHICLE_DEFAULTS: Object.freeze({
    id_vehiculo: 1,
    nombre: 'Excavadora IoT',
    modelo: 'CAT-320',
    microcontrolador: 'ESP8266',
    descripcion: 'Excavadora IoT con 12 movimientos'
  }),

  // 3. Contratos de Endpoints REST y WebSocket
  ENDPOINTS: Object.freeze({
    HEALTH: '/health',
    VEHICULO_DETALLE: (id = 1) => `/api/vehiculos/${encodeURIComponent(id)}`,
    VEHICULO_COMANDOS: (id = 1) => `/api/vehiculos/${encodeURIComponent(id)}/comandos`,
    VEHICULO_ESTADO: (id = 1) => `/api/vehiculos/${encodeURIComponent(id)}/estado`,
    VEHICULO_HISTORIAL: (id = 1) => `/api/vehiculos/${encodeURIComponent(id)}/historial`,
    MOVIMIENTOS: '/api/movimientos',
    VEHICULO_DETENER: (id = 1) => `/api/vehiculos/${encodeURIComponent(id)}/detener`,
    WS_VEHICULO: (id = 1) => `/ws/vehiculos/${encodeURIComponent(id)}`
  }),

  // 4. Catálogo real de comandos de la Excavadora IoT
  CATALOG: Object.freeze({
    ARM_UP:       { id_comando: 1,  codigo: 1,  nombre: 'Mover brazo arriba',    tipo: 'mecanismo' },
    TURN_LEFT:    { id_comando: 2,  codigo: 2,  nombre: 'Girar izquierda',       tipo: 'desplazamiento' },
    ARM_DOWN:     { id_comando: 3,  codigo: 3,  nombre: 'Mover brazo abajo',     tipo: 'mecanismo' },
    TURN_RIGHT:   { id_comando: 4,  codigo: 4,  nombre: 'Girar derecha',         tipo: 'desplazamiento' },
    SPEED:        { id_comando: 5,  codigo: 5,  nombre: 'Velocidad',             tipo: 'auxiliar' },
    SOUND:        { id_comando: 6,  codigo: 6,  nombre: 'Sonido',                tipo: 'mecanismo' },
    DEMO:         { id_comando: 7,  codigo: 7,  nombre: 'Demo',                  tipo: 'secuencia' },
    LIGHT:        { id_comando: 8,  codigo: 8,  nombre: 'Luz',                   tipo: 'mecanismo' },
    FORWARD:      { id_comando: 9,  codigo: 9,  nombre: 'Avanzar',               tipo: 'desplazamiento' },
    TURRET_LEFT:  { id_comando: 10, codigo: 10, nombre: 'Girar torre izquierda', tipo: 'mecanismo' },
    BACKWARD:     { id_comando: 11, codigo: 11, nombre: 'Retroceder',            tipo: 'desplazamiento' },
    TURRET_RIGHT: { id_comando: 12, codigo: 12, nombre: 'Girar torre derecha',   tipo: 'mecanismo' },
    STOP:         { id_comando: 13, codigo: 0,  nombre: 'Detener',               tipo: 'seguridad' }
  }),

  // 5. Parámetros de Seguridad, Red y Temporización
  SENSOR_CONFIRM_MS: 250,
  SENSOR_LOSS_TIMEOUT_MS: 350,
  HTTP_TIMEOUT_MS: 6000,
  HEALTH_POLL_INTERVAL_MS: 20000,
  WS_RECONNECT_BASE_MS: 1500,
  WS_RECONNECT_MAX_MS: 15000,

  // 6. Umbrales independientes ajustables por movimiento (Prompt Maestro 5.2)
  SENSOR_THRESHOLDS: Object.freeze({
    TRACKS_DEADZONE_DEG: 10,     // Zona muerta general orugas (compatibilidad)
    BETA_DEADZONE_DEG: 10,       // Umbral independiente Beta (Avanzar / Retroceder)
    GAMMA_DEADZONE_DEG: 10,      // Umbral independiente Gamma (Giro orugas izq / der)
    CABIN_DEADZONE_DEG: 15,      // Zona muerta general cabina (compatibilidad)
    ALPHA_DEADZONE_DEG: 15,      // Umbral independiente Alpha (Giro cabina izq / der)
    STABILITY_MS: 250,           // Estabilidad antes de disparar movimiento
    SHAKE_THRESHOLD_MS2: 5,       // Umbral de primera fase de sacudida vertical (m/s²)
    SHAKE_BRAKE_THRESHOLD_MS2: 2, // Umbral de frenado en sentido opuesto (más suave en mano real)
    SHAKE_WINDOW_MIN_MS: 100,    // Ventana mínima de frenado (ms)
    SHAKE_WINDOW_MAX_MS: 300,    // Ventana máxima de frenado (ms)
    SHAKE_LOCKOUT_MS: 800,       // Bloqueo anti-doble conteo (ms)
    SHAKE_PULSE_MS: 500,         // Pulso simulado de brazo (ms)
    NOISE_FILTER_ALPHA: 0.25,     // Factor EMA para suavizado de ruido sin retraso excesivo
    HYSTERESIS_DEG: 3,            // Histéresis de salida de cada eje (evita parpadeo en el borde)
    AXIS_DOMINANCE_RATIO: 1.5,    // Un eje domina si supera 1.5x al segundo (si no, conflicto real)
    SHAKE_MAX_ROTATION_DEG_S: 220 // Giro máximo (°/s) tolerado al detectar sacudida (permite flexión natural de muñeca)
  }),

  // 6.B Ajuste de sensibilidad vertical para elevación/bajada corta (5 a 10 cm rápidos) en teléfono real
  MOBILE_SHAKE_THRESHOLDS: Object.freeze({
    SHAKE_SIGN: -1,                // Signo invertido respecto a rawA: arriba => Mover brazo arriba (#1); abajo => Mover brazo abajo (#3)
    SHAKE_THRESHOLD_MS2: 1.8,      // Capta siempre la PRIMERA fase (impulso inicial) y no el frenado final
    SHAKE_BRAKE_THRESHOLD_MS2: 1.5,// Frenado en sentido contrario al detener el movimiento corto
    SHAKE_WINDOW_MIN_MS: 45,       // Permite frenado rápido de movimientos cortos (50-100 ms)
    SHAKE_WINDOW_MAX_MS: 380,      // Ventana máxima para completar el frenado
    SHAKE_LOCKOUT_MS: 1500,        // Bloqueo anti-rebote para mantener estabilidad tras el gesto
    SHAKE_PULSE_MS: 1400,          // Retención visible y estable del comando de brazo (1.4 s)
    SHAKE_MAX_ROTATION_DEG_S: 260  // Tolerancia de flexión de muñeca al subir/bajar de golpe
  }),

  // 7. Signos del mapeo (+1 / -1). VALORES INICIALES SIN VERIFICAR EN TELÉFONO REAL.
  //    beta -1: avanzar = borde superior alejándose del usuario (beta decrece respecto al neutral).
  //    gamma +1: inclinar a la derecha = girar a la derecha.
  //    alpha +1: giro antihorario (a la izquierda) = torre izquierda.
  SENSOR_SIGNS: Object.freeze({ beta: -1, gamma: 1, alpha: 1 }),

  // 8. Claves del catálogo que deben existir en RDS para poder armar el sistema
  REQUIRED_MOVEMENT_KEYS: Object.freeze([
    'ARM_UP', 'TURN_LEFT', 'ARM_DOWN', 'TURN_RIGHT',
    'FORWARD', 'TURRET_LEFT', 'BACKWARD', 'TURRET_RIGHT'
  ]),

  // 9. Controles táctiles (mecanismos restantes) -> clave del catálogo
  MANUAL_CONTROLS: Object.freeze({ SPEED: 'SPEED', SOUND: 'SOUND', DEMO: 'DEMO', LIGHT: 'LIGHT' }),

  // 10. Tipos de evento WSS que la aplicación reconoce (el resto se ignora y se registra)
  WS_EVENT_TYPES: Object.freeze([
    'estado_inicial', 'estado_inicial_global', 'movimiento_individual', 'detener',
    'estado_actualizado', 'historial_registrado', 'detencion_confirmada',
    'demo_inicio', 'demo_paso', 'demo_fin', 'demo_cancelada',
    'identificado', 'pong', 'error'
  ])
});

/**
 * Construye la URL HTTPS para un endpoint REST en AWS (compatible con GitHub Pages y localhost).
 * @param {string} path Ruta relativa del endpoint
 * @returns {string} URL HTTPS completa
 */
export function buildApiUrl(path) {
  const cleanPath = String(path || '').startsWith('/') ? path : `/${path}`;
  const cleanBase = APP_CONFIG.API_BASE_URL.replace(/\/+$/, '');
  return `${cleanBase}${cleanPath}`;
}

/**
 * Construye la URL WSS para el canal WebSocket del vehículo.
 * @param {number} [vehicleId=APP_CONFIG.VEHICLE_ID] Identificador del vehículo
 * @returns {string} URL completa WSS
 */
export function buildWsUrl(vehicleId = APP_CONFIG.VEHICLE_ID) {
  const cleanBase = APP_CONFIG.WS_BASE_URL.replace(/\/+$/, '');
  const wsPath = APP_CONFIG.ENDPOINTS.WS_VEHICULO(vehicleId);
  return `${cleanBase}${wsPath}`;
}

/**
 * Extrae la lista de comandos de la respuesta real de `GET /api/vehiculos/{id}/comandos`.
 * El backend (igual que consume CONTROL 4.1) responde con la lista en `resultados`;
 * se acepta también un arreglo directo por tolerancia.
 * @param {unknown} data Cuerpo JSON de la respuesta
 * @returns {Array<object>}
 */
export function extractCommandList(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.resultados)) return data.resultados;
  return [];
}

/**
 * Resuelve el catálogo vigente a partir de los comandos devueltos por RDS.
 * - Cada entrada toma `id_comando`, `codigo` y `nombre` reales de RDS.
 * - Una entrada ausente o inactiva en RDS queda con `disponible: false` (nunca se asume su id).
 * - DETENER no depende del catálogo: se envía por `POST /api/vehiculos/{id}/detener`.
 * @param {Array<object>} rdsCommands Lista ya extraída
 * @returns {Record<string, object>} Catálogo indexado por clave simbólica
 */
export function resolveCatalogFromRds(rdsCommands = []) {
  const byCode = new Map();
  for (const item of Array.isArray(rdsCommands) ? rdsCommands : []) {
    const code = Number(item?.codigo);
    const id = Number(item?.id_comando);
    if (Number.isInteger(code) && code > 0 && Number.isInteger(id) && id > 0 && Number(item.activo) !== 0) {
      byCode.set(code, item);
    }
  }

  const resolved = {};
  for (const [key, fallback] of Object.entries(APP_CONFIG.CATALOG)) {
    if (fallback.codigo === 0) {
      resolved[key] = { ...fallback, disponible: true };
      continue;
    }
    const live = byCode.get(Number(fallback.codigo));
    resolved[key] = live
      ? {
          id_comando: Number(live.id_comando),
          codigo: Number(live.codigo),
          nombre: String(live.nombre || fallback.nombre),
          tipo: fallback.tipo,
          disponible: true
        }
      : { ...fallback, disponible: false };
  }
  return Object.freeze(resolved);
}

/**
 * Claves de movimiento obligatorias que faltan en un catálogo resuelto.
 * @param {Record<string, object>} catalog
 * @returns {string[]}
 */
export function missingRequiredCommands(catalog) {
  return APP_CONFIG.REQUIRED_MOVEMENT_KEYS.filter((key) => !catalog?.[key] || catalog[key].disponible !== true);
}

