/**
 * @file sensor-manager.js
 * @description Gestor de sensores inerciales móviles (`deviceorientation` y `devicemotion`)
 * para la Práctica 5.2: Electrónica Sensorial para IoT.
 *
 * Características:
 * - Verificación de contexto seguro (HTTPS) y disponibilidad de APIs.
 * - Solicitud explícita de permisos en iOS (`requestPermission`) desde gesto de usuario.
 * - Manejo de lecturas `null`, denegación de permisos y detección de datos atrasados.
 * - Normalización según orientación de pantalla (`screen.orientation.angle`).
 * - Captura de postura neutral (tara) con diferencia circular para `alpha` (cruce 359°/0°).
 * - Filtro de ruido paso bajo (EMA) y proyección de aceleración al eje vertical del mundo.
 * - Retiro limpio de listeners al desactivar y soporte de simulación local para escritorio.
 */

import { APP_CONFIG } from './config.js';

export const SENSOR_STATUS = Object.freeze({
  IDLE: 'INACTIVO',
  REQUESTING: 'SOLICITANDO_PERMISO',
  ACTIVE: 'ACTIVO',
  DENIED: 'PERMISO_DENEGADO',
  UNAVAILABLE: 'NO_DISPONIBLE',
  ERROR: 'ERROR'
});

/**
 * Normaliza un ángulo en grados al rango [-180, 180].
 * @param {number} deg
 * @returns {number}
 */
export function normalizeAngle180(deg) {
  let a = ((Number(deg) + 180) % 360 + 360) % 360 - 180;
  if (a === -180) a = 180;
  return a;
}

/**
 * Calcula la diferencia circular más corta (actual - referencia) en [-180, 180].
 * Maneja correctamente el cruce 359° <-> 0°.
 * @param {number} currentDeg
 * @param {number} referenceDeg
 * @returns {number}
 */
export function circularAngleDiff(currentDeg, referenceDeg) {
  return normalizeAngle180(Number(currentDeg) - Number(referenceDeg));
}

/**
 * Rota los ejes X/Y de aceleración del dispositivo según el ángulo de pantalla.
 * @param {number} x
 * @param {number} y
 * @param {number} screenAngleDeg 0, 90, 180 o 270
 * @returns {{ x: number, y: number }}
 */
export function normalizeScreenXY(x, y, screenAngleDeg = 0) {
  const angle = ((Number(screenAngleDeg) % 360) + 360) % 360;
  if (angle === 90) return { x: -y, y: x };
  if (angle === 180) return { x: -x, y: -y };
  if (angle === 270) return { x: y, y: -x };
  return { x, y };
}

/**
 * Proyecta el vector de aceleración lineal del marco del teléfono `(ax, ay, az)`
 * al eje vertical del mundo (Z-up) usando `beta` y `gamma` en grados.
 * @param {number} ax
 * @param {number} ay
 * @param {number} az
 * @param {number} betaDeg
 * @param {number} gammaDeg
 * @returns {number} Aceleración vertical en el marco del mundo (m/s²)
 */
export function projectToWorldVertical(ax, ay, az, betaDeg = 0, gammaDeg = 0) {
  const deg2rad = Math.PI / 180;
  const b = (Number(betaDeg) || 0) * deg2rad;
  const g = (Number(gammaDeg) || 0) * deg2rad;

  // Vector unitario vertical del mundo expresado en el marco local del dispositivo:
  // En reposo plano (beta=0, gamma=0): (0, 0, 1) -> devuelve az.
  const gx = -Math.sin(g);
  const gy = Math.sin(b) * Math.cos(g);
  const gz = Math.cos(b) * Math.cos(g);

  return ax * gx + ay * gy + az * gz;
}

export class SensorManager {
  /**
   * @param {object} [options]
   * @param {(reading: object) => void} [options.onReading]
   * @param {(status: string, meta?: object) => void} [options.onStatusChange]
   * @param {(msg: string, tag?: string) => void} [options.onLog]
   * @param {number} [options.filterAlpha=APP_CONFIG.SENSOR_THRESHOLDS.NOISE_FILTER_ALPHA]
   */
  constructor({
    onReading = null,
    onStatusChange = null,
    onLog = null,
    onScreenChange = null,
    filterAlpha = APP_CONFIG.SENSOR_THRESHOLDS.NOISE_FILTER_ALPHA
  } = {}) {
    this.onReading = onReading;
    this.onStatusChange = onStatusChange;
    this.onLog = onLog;
    this.onScreenChange = onScreenChange;
    this.filterAlpha = filterAlpha;

    this.status = SENSOR_STATUS.IDLE;
    this.isActive = false;
    this.isSimulated = false;

    this.neutral = null; // { alpha, beta, gamma }
    this.lastRawOrientation = null;
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };
    this.gravityEstimate = { x: 0, y: 0, z: 9.81, initialized: false };

    this.lastOrientationAt = 0;
    this.lastMotionAt = 0;
    this.staleCheckTimer = null;

    this._boundOrientation = this._handleOrientation.bind(this);
    this._boundMotion = this._handleMotion.bind(this);
    this._boundScreenChange = this._handleScreenChange.bind(this);
    this._screenTarget = null;
  }

  /**
   * Verifica soporte de navegador y contexto seguro HTTPS.
   */
  checkAvailability() {
    const isSecure = typeof window !== 'undefined' && (
      window.isSecureContext ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1'
    );
    const hasOrientation = typeof window !== 'undefined' && 'DeviceOrientationEvent' in window;
    const hasMotion = typeof window !== 'undefined' && 'DeviceMotionEvent' in window;
    return { isSecure, hasOrientation, hasMotion };
  }

  /**
   * Solicita permisos (iOS 13+) desde un evento de usuario y activa listeners.
   * @returns {Promise<boolean>}
   */
  async start() {
    if (this.isActive) return true;

    const { isSecure, hasOrientation, hasMotion } = this.checkAvailability();
    if (!isSecure) {
      this._setStatus(SENSOR_STATUS.UNAVAILABLE, { reason: 'Se requiere HTTPS para acceder a sensores.' });
      this._log('Contexto no seguro: los sensores móviles requieren HTTPS.', 'error');
      return false;
    }

    if (!hasOrientation && !hasMotion) {
      this._setStatus(SENSOR_STATUS.UNAVAILABLE, { reason: 'El navegador no soporta sensores inerciales.' });
      this._log('DeviceOrientation/DeviceMotion no disponibles en este navegador.', 'warn');
      return false;
    }

    this._setStatus(SENSOR_STATUS.REQUESTING);

    try {
      if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
        const perm = await DeviceOrientationEvent.requestPermission();
        if (perm !== 'granted') {
          this._setStatus(SENSOR_STATUS.DENIED, { sensor: 'orientation' });
          this._log('Permiso de orientación denegado por el usuario.', 'error');
          return false;
        }
      }

      if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
        const perm = await DeviceMotionEvent.requestPermission();
        if (perm !== 'granted') {
          this._setStatus(SENSOR_STATUS.DENIED, { sensor: 'motion' });
          this._log('Permiso de movimiento/acelerómetro denegado por el usuario.', 'error');
          return false;
        }
      }
    } catch (err) {
      this._setStatus(SENSOR_STATUS.ERROR, { error: err.message });
      this._log(`Error solicitando permisos de sensores: ${err.message}`, 'error');
      return false;
    }

    this.isSimulated = false;
    this.isActive = true;
    this.neutral = null; // La calibración es SIEMPRE explícita (calibrateNeutral)
    this.lastRawOrientation = null;
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };
    this.gravityEstimate = { x: 0, y: 0, z: 9.81, initialized: false };
    this.lastOrientationAt = performance.now();
    this.lastMotionAt = performance.now();

    window.addEventListener('deviceorientation', this._boundOrientation, true);
    window.addEventListener('devicemotion', this._boundMotion, true);

    this._screenTarget =
      (window.screen && window.screen.orientation && typeof window.screen.orientation.addEventListener === 'function')
        ? window.screen.orientation
        : window;
    this._screenEventName = this._screenTarget === window ? 'orientationchange' : 'change';
    this._screenTarget.addEventListener(this._screenEventName, this._boundScreenChange);

    this.staleCheckTimer = setInterval(() => this._checkStaleData(), 150);
    this._setStatus(SENSOR_STATUS.ACTIVE);
    this._log('Sensores inerciales activados. Realiza una calibración neutral.', 'success');
    return true;
  }

  /**
   * Detiene la captura y retira los listeners del navegador.
   */
  stop() {
    if (typeof window !== 'undefined') {
      window.removeEventListener('deviceorientation', this._boundOrientation, true);
      window.removeEventListener('devicemotion', this._boundMotion, true);
      if (this._screenTarget) {
        this._screenTarget.removeEventListener(this._screenEventName, this._boundScreenChange);
        this._screenTarget = null;
      }
    }
    if (this.staleCheckTimer) {
      clearInterval(this.staleCheckTimer);
      this.staleCheckTimer = null;
    }
    this.isActive = false;
    this.isSimulated = false;
    this._setStatus(SENSOR_STATUS.IDLE);
    this._log('Sensores desactivados y listeners retirados.', 'info');
  }

  /**
   * Captura la postura actual como punto neutral (tara).
   * @returns {boolean}
   */
  calibrateNeutral() {
    if (!this.lastRawOrientation) {
      this._log('No hay lecturas válidas aún para calibrar el punto neutral.', 'warn');
      return false;
    }
    this.neutral = { ...this.lastRawOrientation };
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this._log(
      `Neutral calibrado (α=${this.neutral.alpha.toFixed(1)}°, β=${this.neutral.beta.toFixed(1)}°, γ=${this.neutral.gamma.toFixed(1)}°).`,
      'success'
    );
    return true;
  }

  /**
   * Permite inyectar lecturas sintéticas en modo simulador local (solo escritorio).
   */
  injectSimulatedReading({ alpha = 0, beta = 0, gamma = 0, ax = 0, ay = 0, az = 0 } = {}) {
    this.isSimulated = true;
    const now = performance.now();
    this.lastOrientationAt = now;
    this.lastMotionAt = now;

    if (!this.neutral) {
      this.neutral = { alpha: 0, beta: 0, gamma: 0 };
    }
    this.lastRawOrientation = { alpha, beta, gamma };
    this.filteredOrientation = {
      alpha: circularAngleDiff(alpha, this.neutral.alpha),
      beta: normalizeAngle180(beta - this.neutral.beta),
      gamma: normalizeAngle180(gamma - this.neutral.gamma)
    };
    const worldVertical = projectToWorldVertical(ax, ay, az, beta, gamma);
    this.filteredAccel = { x: ax, y: ay, z: az, worldVertical };

    this._emitReading(now, true);
  }

  _getScreenAngle() {
    if (typeof window === 'undefined') return 0;
    if (window.screen?.orientation && typeof window.screen.orientation.angle === 'number') {
      return window.screen.orientation.angle;
    }
    return typeof window.orientation === 'number' ? window.orientation : 0;
  }

  _handleOrientation(event) {
    if (!this.isActive) return;
    if (
      event.alpha === null || event.beta === null || event.gamma === null ||
      !Number.isFinite(event.alpha) || !Number.isFinite(event.beta) || !Number.isFinite(event.gamma)
    ) {
      return; // Lectura nula/inválida: no refresca la frescura de la orientación
    }

    const now = performance.now();
    this.lastOrientationAt = now;

    const screenAngle = this._getScreenAngle();
    let beta = Number(event.beta);
    let gamma = Number(event.gamma);
    const alpha = Number(event.alpha);

    if (screenAngle === 90) {
      [beta, gamma] = [-gamma, beta];
    } else if (screenAngle === 270 || screenAngle === -90) {
      [beta, gamma] = [gamma, -beta];
    } else if (screenAngle === 180) {
      beta = -beta;
      gamma = -gamma;
    }

    this.lastRawOrientation = { alpha, beta, gamma };

    // Sin calibración explícita no hay valores relativos: se reporta isCalibrated=false
    if (!this.neutral) {
      this._emitReading(now);
      return;
    }

    const relAlpha = circularAngleDiff(alpha, this.neutral.alpha);
    const relBeta = normalizeAngle180(beta - this.neutral.beta);
    const relGamma = normalizeAngle180(gamma - this.neutral.gamma);

    const k = this.filterAlpha;
    this.filteredOrientation = {
      alpha: this.filteredOrientation.alpha + k * circularAngleDiff(relAlpha, this.filteredOrientation.alpha),
      beta: this.filteredOrientation.beta + k * (relBeta - this.filteredOrientation.beta),
      gamma: this.filteredOrientation.gamma + k * (relGamma - this.filteredOrientation.gamma)
    };

    this._emitReading(now, true);
  }

  _handleMotion(event) {
    if (!this.isActive) return;
    const now = performance.now();

    let rawX = null;
    let rawY = null;
    let rawZ = null;

    if (
      event.acceleration &&
      Number.isFinite(event.acceleration.x) &&
      Number.isFinite(event.acceleration.y) &&
      Number.isFinite(event.acceleration.z)
    ) {
      rawX = Number(event.acceleration.x);
      rawY = Number(event.acceleration.y);
      rawZ = Number(event.acceleration.z);
    } else if (
      event.accelerationIncludingGravity &&
      Number.isFinite(event.accelerationIncludingGravity.x) &&
      Number.isFinite(event.accelerationIncludingGravity.y) &&
      Number.isFinite(event.accelerationIncludingGravity.z)
    ) {
      const gx = Number(event.accelerationIncludingGravity.x);
      const gy = Number(event.accelerationIncludingGravity.y);
      const gz = Number(event.accelerationIncludingGravity.z);

      if (!this.gravityEstimate.initialized) {
        this.gravityEstimate = { x: gx, y: gy, z: gz, initialized: true };
      } else {
        const alphaG = 0.8;
        this.gravityEstimate.x = alphaG * this.gravityEstimate.x + (1 - alphaG) * gx;
        this.gravityEstimate.y = alphaG * this.gravityEstimate.y + (1 - alphaG) * gy;
        this.gravityEstimate.z = alphaG * this.gravityEstimate.z + (1 - alphaG) * gz;
      }

      rawX = gx - this.gravityEstimate.x;
      rawY = gy - this.gravityEstimate.y;
      rawZ = gz - this.gravityEstimate.z;
    }

    if (rawX === null || rawY === null || rawZ === null) {
      return; // Datos nulos/no numéricos: NO refrescan la frescura del acelerómetro
    }
    this.lastMotionAt = now;

    const rotated = normalizeScreenXY(rawX, rawY, this._getScreenAngle());
    const beta = this.lastRawOrientation?.beta ?? 0;
    const gamma = this.lastRawOrientation?.gamma ?? 0;
    const worldVertical = projectToWorldVertical(rotated.x, rotated.y, rawZ, beta, gamma);

    const k = 0.5;
    this.filteredAccel = {
      x: this.filteredAccel.x + k * (rotated.x - this.filteredAccel.x),
      y: this.filteredAccel.y + k * (rotated.y - this.filteredAccel.y),
      z: this.filteredAccel.z + k * (rawZ - this.filteredAccel.z),
      worldVertical: this.filteredAccel.worldVertical + k * (worldVertical - this.filteredAccel.worldVertical)
    };

    this._emitReading(now, true);
  }

  _checkStaleData() {
    if (!this.isActive || this.isSimulated) return;
    const now = performance.now();
    const limit = APP_CONFIG.SENSOR_LOSS_TIMEOUT_MS;
    if (now - this.lastOrientationAt > limit || now - this.lastMotionAt > limit) {
      this._emitReading(now);
    }
  }

  /**
   * Un cambio de orientación de pantalla invalida el neutral capturado (los ejes se reasignan):
   * se descarta la calibración y se avisa para que el controlador desarme.
   */
  _handleScreenChange() {
    if (!this.isActive) return;
    const hadNeutral = Boolean(this.neutral);
    this.neutral = null;
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };
    this._log('Cambio de orientación de pantalla: calibración descartada, recalibra el neutral.', 'warn');
    if (typeof this.onScreenChange === 'function') {
      this.onScreenChange({ angle: this._getScreenAngle(), hadNeutral });
    }
    this._emitReading(performance.now());
  }

  /** Sale del modo simulado y descarta su calibración. */
  clearSimulation() {
    this.isSimulated = false;
    this.neutral = null;
    this.lastRawOrientation = null;
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };
  }

  _emitReading(timestampMs) {
    if (typeof this.onReading !== 'function') return;
    const limit = APP_CONFIG.SENSOR_LOSS_TIMEOUT_MS;
    const orientationAge = timestampMs - this.lastOrientationAt;
    const motionAge = timestampMs - this.lastMotionAt;
    const fresh = this.isSimulated || (orientationAge <= limit && motionAge <= limit);
    this.onReading({
      timestampMs,
      hasSignal: fresh,
      isCalibrated: Boolean(this.neutral),
      isSimulated: this.isSimulated,
      orientationAgeMs: this.isSimulated ? 0 : orientationAge,
      motionAgeMs: this.isSimulated ? 0 : motionAge,
      screenAngle: this._getScreenAngle(),
      orientation: { ...this.filteredOrientation },
      rawOrientation: this.lastRawOrientation ? { ...this.lastRawOrientation } : null,
      acceleration: { ...this.filteredAccel }
    });
  }

  _setStatus(newStatus, meta = {}) {
    this.status = newStatus;
    if (typeof this.onStatusChange === 'function') {
      this.onStatusChange(this.status, meta);
    }
  }

  _log(message, tag = 'sensor') {
    if (typeof this.onLog === 'function') {
      this.onLog(message, tag);
    }
  }
}
