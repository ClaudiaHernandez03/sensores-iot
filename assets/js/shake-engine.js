/**
 * @file shake-engine.js
 * @description Motor PURO de detección de sacudida vertical (sin DOM, sin red) para control sensorial IoT.
 *
 * Entrada: aceleración vertical del mundo (`worldVertical`, m/s², positiva hacia arriba, sin gravedad)
 * y tiempo monotónico `nowMs`.
 *
 * Algoritmo (máquina de estados IDLE -> ACCEL -> disparo):
 * 1. IDLE: una muestra con |a| >= umbral inicia la PRIMERA FASE (dirección = signo de a).
 * 2. ACCEL: se espera el FRENADO (muestra con signo opuesto y |a| >= umbral) dentro de la ventana
 *    [SHAKE_WINDOW_MIN_MS, SHAKE_WINDOW_MAX_MS] medida desde el inicio de la primera fase.
 *    - Frenado antes de la ventana mínima: se ignora (rebote).
 *    - Ventana máxima excedida sin frenado: se descarta el gesto (sin comando).
 * 3. Disparo: primera fase hacia arriba => BRAZO ARRIBA; hacia abajo => BRAZO ABAJO.
 * 4. Bloqueo SHAKE_LOCKOUT_MS tras el disparo: el frenado/rebote no se cuenta como un gesto nuevo.
 *
 * `recognizing` es true mientras dura la primera fase: el controlador suspende la orientación.
 * `detected` es true SOLO en la muestra en que se dispara (evento de un solo uso).
 */

import { APP_CONFIG } from './config.js';

const PHASE = Object.freeze({ IDLE: 'IDLE', ACCEL: 'ACCEL' });

export class ShakeEngine {
  /**
   * @param {object} [options]
   * @param {object} [options.catalog]
   * @param {object} [options.thresholds]
   */
  constructor({ catalog = APP_CONFIG.CATALOG, thresholds = APP_CONFIG.SENSOR_THRESHOLDS } = {}) {
    this.catalog = catalog;
    this.thresholds = thresholds;
    this.lockedUntil = -Infinity;
    this._clearPhase();
  }

  setCatalog(catalog) {
    this.catalog = catalog;
  }

  _clearPhase() {
    this.phase = PHASE.IDLE;
    this.dir = 0;
    this.startMs = 0;
    this.peak = 0;
  }

  /** Reinicia el reconocimiento y el bloqueo. */
  reset() {
    this._clearPhase();
    this.lockedUntil = -Infinity;
  }

  /**
   * @param {object} input
   * @param {{worldVertical:number}} input.acceleration
   * @param {boolean} [input.hasSignal=true]
   * @param {number} input.nowMs Tiempo monotónico (performance.now())
   * @returns {{
   *   hasSignal: boolean, invalid: boolean, recognizing: boolean, detected: boolean,
   *   direction: 'UP'|'DOWN'|null, activeCommand: object|null, lockedOut: boolean, peak: number
   * }}
   */
  evaluate({ acceleration, hasSignal = true, nowMs, rotationRateDegS = 0 } = {}) {
    const base = {
      hasSignal: false,
      invalid: false,
      recognizing: false,
      detected: false,
      direction: null,
      activeCommand: null,
      lockedOut: false,
      rotationRejected: false,
      peak: 0
    };

    if (!hasSignal) {
      this._clearPhase();
      return base;
    }

    const rawA = acceleration?.worldVertical;
    if (typeof rawA !== 'number' || !Number.isFinite(rawA) || typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
      this._clearPhase();
      return { ...base, invalid: true };
    }
    const a = rawA * (this.thresholds.SHAKE_SIGN ?? 1);

    const out = { ...base, hasSignal: true };
    const t = this.thresholds;

    if (nowMs < this.lockedUntil) {
      this._clearPhase();
      return { ...out, lockedOut: true };
    }

    // Una inclinación/giro del teléfono NO es una sacudida vertical: si el teléfono está girando
    // más rápido que el máximo tolerado, se descarta el reconocimiento en curso.
    const rotation = Number.isFinite(rotationRateDegS) ? rotationRateDegS : 0;
    if (rotation > (t.SHAKE_MAX_ROTATION_DEG_S ?? Infinity)) {
      this._clearPhase();
      return { ...out, rotationRejected: true };
    }

    const strong = Math.abs(a) >= t.SHAKE_THRESHOLD_MS2;
    const brakeThreshold = t.SHAKE_BRAKE_THRESHOLD_MS2 ?? (t.SHAKE_THRESHOLD_MS2 * 0.4);
    const isBrake = Math.abs(a) >= brakeThreshold && Math.sign(a) === -this.dir;

    if (this.phase === PHASE.ACCEL) {
      const elapsed = nowMs - this.startMs;
      if (elapsed > t.SHAKE_WINDOW_MAX_MS) {
        this._clearPhase(); // Sin frenado dentro de la ventana: gesto descartado
      } else {
        if (isBrake) {
          if (elapsed >= t.SHAKE_WINDOW_MIN_MS) {
            const direction = this.dir > 0 ? 'UP' : 'DOWN';
            const peak = this.peak;
            this.lockedUntil = nowMs + t.SHAKE_LOCKOUT_MS;
            this._clearPhase();
            return {
              ...out,
              detected: true,
              direction,
              peak,
              activeCommand: direction === 'UP' ? this.catalog.ARM_UP : this.catalog.ARM_DOWN
            };
          }
          // Frenado demasiado pronto: se ignora (rebote)
        } else if (strong && Math.sign(a) === this.dir) {
          this.peak = Math.max(this.peak, Math.abs(a));
        }
        return {
          ...out,
          recognizing: true,
          direction: this.dir > 0 ? 'UP' : 'DOWN',
          peak: this.peak
        };
      }
    }

    if (strong) {
      this.phase = PHASE.ACCEL;
      this.dir = Math.sign(a);
      this.startMs = nowMs;
      this.peak = Math.abs(a);
      return { ...out, recognizing: true, direction: this.dir > 0 ? 'UP' : 'DOWN', peak: this.peak };
    }

    return out;
  }
}
