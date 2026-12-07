/**
 * @file orientation-engine.js
 * @description Motor PURO de interpretación de orientación (sin DOM, sin red) para control sensorial IoT.
 *
 * Entrada: ángulos RELATIVOS al neutral `{ alpha, beta, gamma }` en grados (ya calibrados por
 * `sensor-manager.js`, con diferencia circular en alpha).
 *
 * Mapeo (el signo `+` es configurable con `signs` y DEBE verificarse en un teléfono real):
 * - beta  `+` => AVANZAR     | beta  `-` => RETROCEDER           (zona muerta orugas)
 * - gamma `+` => GIRAR DER.  | gamma `-` => GIRAR IZQ. (orugas)  (zona muerta orugas)
 * - alpha `+` => TORRE IZQ.  | alpha `-` => TORRE DER. (cabina)  (zona muerta cabina)
 * - Neutral => sin comando (el controlador lo traduce a DETENER)
 * - Más de un eje activo (conflicto) => sin comando (DETENER)
 *
 * Histéresis: se entra a un eje al alcanzar la zona muerta y se sale al bajar de
 * (zona muerta - hysteresisDeg), evitando oscilaciones en el borde.
 */

import { APP_CONFIG } from './config.js';

export const GESTURES = Object.freeze({
  NEUTRAL: 'NEUTRAL',
  CONFLICT: 'CONFLICTO',
  NO_SIGNAL: 'SIN_SENAL',
  INVALID: 'DATOS_INVALIDOS',
  FORWARD: 'AVANZAR',
  BACKWARD: 'RETROCEDER',
  TRACKS_LEFT: 'GIRO_ORUGAS_IZQUIERDA',
  TRACKS_RIGHT: 'GIRO_ORUGAS_DERECHA',
  CABIN_LEFT: 'GIRO_CABINA_IZQUIERDA',
  CABIN_RIGHT: 'GIRO_CABINA_DERECHA'
});

/**
 * Actualiza la dirección (-1, 0, +1) de un eje aplicando histéresis.
 * @param {number} prev Dirección previa
 * @param {number} value Valor relativo con signo ya aplicado (grados)
 * @param {number} deadzone Zona muerta de entrada (grados)
 * @param {number} hysteresis Margen de salida (grados)
 * @returns {-1|0|1}
 */
export function updateDirection(prev, value, deadzone, hysteresis) {
  const exitLevel = Math.max(deadzone - hysteresis, 0);
  if (prev > 0) {
    if (value <= -deadzone) return -1;
    return value >= exitLevel ? 1 : 0;
  }
  if (prev < 0) {
    if (value >= deadzone) return 1;
    return value <= -exitLevel ? -1 : 0;
  }
  if (value >= deadzone) return 1;
  if (value <= -deadzone) return -1;
  return 0;
}

export class OrientationEngine {
  /**
   * @param {object} [options]
   * @param {object} [options.catalog] Catálogo de comandos (inyectable, p. ej. el resuelto desde RDS)
   * @param {object} [options.thresholds] Umbrales (por defecto APP_CONFIG.SENSOR_THRESHOLDS)
   * @param {number} [options.hysteresisDeg=2]
   * @param {{beta:number,gamma:number,alpha:number}} [options.signs]
   */
  constructor({
    catalog = APP_CONFIG.CATALOG,
    thresholds = APP_CONFIG.SENSOR_THRESHOLDS,
    hysteresisDeg = 2,
    signs = { beta: 1, gamma: 1, alpha: 1 }
  } = {}) {
    this.catalog = catalog;
    this.thresholds = thresholds;
    this.hysteresisDeg = hysteresisDeg;
    this.signs = { beta: 1, gamma: 1, alpha: 1, ...signs };
    this.dominanceRatio = thresholds.AXIS_DOMINANCE_RATIO ?? 1.6;
    this.directions = { beta: 0, gamma: 0, alpha: 0 };
  }

  setCatalog(catalog) {
    this.catalog = catalog;
  }

  reset() {
    this.directions = { beta: 0, gamma: 0, alpha: 0 };
  }

  /**
   * @param {object} input
   * @param {{alpha:number,beta:number,gamma:number}} input.orientation Ángulos relativos (°)
   * @param {boolean} [input.hasSignal=true]
   * @returns {{
   *   hasSignal: boolean, invalid: boolean, isNeutral: boolean, conflict: boolean,
   *   gesture: string, activeCommand: object|null,
   *   directions: {beta:number,gamma:number,alpha:number}, relative: object|null
   * }}
   */
  evaluate({ orientation, hasSignal = true } = {}) {
    const base = {
      hasSignal: false,
      invalid: false,
      isNeutral: false,
      conflict: false,
      dominantAxis: 'SIN_SENAL',
      gesture: GESTURES.NO_SIGNAL,
      activeCommand: null,
      directions: { beta: 0, gamma: 0, alpha: 0 },
      relative: null
    };

    if (!hasSignal) {
      this.reset();
      return base;
    }

    const { alpha, beta, gamma } = orientation || {};
    if (![alpha, beta, gamma].every((v) => typeof v === 'number' && Number.isFinite(v))) {
      this.reset();
      return { ...base, invalid: true, dominantAxis: 'INVALIDO', gesture: GESTURES.INVALID };
    }

    const t = this.thresholds;
    const dzBeta = t.BETA_DEADZONE_DEG ?? t.TRACKS_DEADZONE_DEG;
    const dzGamma = t.GAMMA_DEADZONE_DEG ?? t.TRACKS_DEADZONE_DEG;
    const dzAlpha = t.ALPHA_DEADZONE_DEG ?? t.CABIN_DEADZONE_DEG;

    this.directions = {
      beta: updateDirection(this.directions.beta, beta * this.signs.beta, dzBeta, this.hysteresisDeg),
      gamma: updateDirection(this.directions.gamma, gamma * this.signs.gamma, dzGamma, this.hysteresisDeg),
      alpha: updateDirection(this.directions.alpha, alpha * this.signs.alpha, dzAlpha, this.hysteresisDeg)
    };

    const d = this.directions;
    const activeKeys = ['beta', 'gamma', 'alpha'].filter((key) => d[key] !== 0);
    const result = {
      ...base,
      hasSignal: true,
      directions: { ...d },
      relative: { alpha, beta, gamma }
    };

    if (activeKeys.length === 0) {
      return { ...result, isNeutral: true, dominantAxis: 'NEUTRAL', gesture: GESTURES.NEUTRAL };
    }

    let axis = activeKeys[0];
    if (activeKeys.length > 1) {
      const deadzoneOf = (key) => (key === 'alpha' ? dzAlpha : (key === 'gamma' ? dzGamma : dzBeta));
      const magnitude = (key) => Math.abs({ alpha, beta, gamma }[key]) / deadzoneOf(key);
      const ranked = activeKeys
        .map((key) => ({ key, m: magnitude(key) }))
        .sort((a, b) => b.m - a.m);
      if (ranked[0].m < this.dominanceRatio * ranked[1].m) {
        return { ...result, conflict: true, dominantAxis: 'CONFLICTO', gesture: GESTURES.CONFLICT };
      }
      axis = ranked[0].key;
    }

    const c = this.catalog;
    if (axis === 'beta') {
      return d.beta > 0
        ? { ...result, dominantAxis: 'BETA', gesture: GESTURES.FORWARD, activeCommand: c.FORWARD }
        : { ...result, dominantAxis: 'BETA', gesture: GESTURES.BACKWARD, activeCommand: c.BACKWARD };
    }
    if (axis === 'gamma') {
      return d.gamma > 0
        ? { ...result, dominantAxis: 'GAMMA', gesture: GESTURES.TRACKS_RIGHT, activeCommand: c.TURN_RIGHT }
        : { ...result, dominantAxis: 'GAMMA', gesture: GESTURES.TRACKS_LEFT, activeCommand: c.TURN_LEFT };
    }
    return d.alpha > 0
      ? { ...result, dominantAxis: 'ALPHA', gesture: GESTURES.CABIN_LEFT, activeCommand: c.TURRET_LEFT }
      : { ...result, dominantAxis: 'ALPHA', gesture: GESTURES.CABIN_RIGHT, activeCommand: c.TURRET_RIGHT };
  }
}
