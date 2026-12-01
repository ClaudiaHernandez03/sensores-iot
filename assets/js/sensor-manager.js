/**
 * @file sensor-manager.js
 * @description Gestor de sensores inerciales móviles (`deviceorientation` y `devicemotion`)
 * para la Práctica 5.2: Electrónica Sensorial para IoT.
 *
 * Corrección de estabilidad:
 * - Diferencia directa por eje respecto al neutral calibrado (sin acoplamiento matricial
 *   entre `alpha` horizontal y `gamma` cuando el teléfono se sostiene inclinado ~45°).
 * - Diferencia circular para `alpha` (cruce 359° <-> 0°) y normalización de pantalla.
 * - Separación explícita entre lecturas RAW (`rawOrientation`, `relativeRaw`) y filtradas (`orientation`).
 * - Emisión desacoplada por fuente (`source: 'orientation' | 'motion' | 'stale' | 'simulated'`)
 *   para evitar procesar el doble de eventos y no re-alimentar aceleraciones viejas al motor de sacudidas.
 * - Filtro EMA suave y rechazo de picos anómalos de gimbal lock.
 * - Estimación de gravedad desde orientación (no filtro lento) y medición de velocidad angular
 *   para descartar inclinaciones como falsas sacudidas.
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

const DEG = Math.PI / 180;
const GRAVITY_MS2 = 9.81;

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
 * Reasigna los ángulos (beta, gamma) según la orientación de la pantalla (0, 90, 180, 270).
 * @param {{alpha:number,beta:number,gamma:number}} raw
 * @param {number} screenAngleDeg
 * @returns {{alpha:number,beta:number,gamma:number}}
 */
export function remapForScreen(raw, screenAngleDeg = 0) {
  const angle = ((Number(screenAngleDeg) % 360) + 360) % 360;
  if (angle === 90) return { alpha: raw.alpha, beta: -raw.gamma, gamma: raw.beta };
  if (angle === 270) return { alpha: raw.alpha, beta: raw.gamma, gamma: -raw.beta };
  if (angle === 180) return { alpha: raw.alpha, beta: -raw.beta, gamma: -raw.gamma };
  return { alpha: raw.alpha, beta: raw.beta, gamma: raw.gamma };
}

/**
 * Calcula la orientación relativa eje por eje respecto al neutral calibrado:
 * - alpha: diferencia circular (evita salto 359° <-> 0° y no contamina gamma al sostener el teléfono a 45°).
 * - beta y gamma: diferencia directa normalizada a [-180, 180].
 * @param {{alpha:number,beta:number,gamma:number}} neutral
 * @param {{alpha:number,beta:number,gamma:number}} current
 * @returns {{alpha:number,beta:number,gamma:number}}
 */
export function relativeOrientation(neutral, current) {
  const round2 = (v) => Math.round(v * 100) / 100 + 0;
  return {
    alpha: round2(circularAngleDiff(current.alpha, neutral.alpha)),
    beta: round2(normalizeAngle180(current.beta - neutral.beta)),
    gamma: round2(normalizeAngle180(current.gamma - neutral.gamma))
  };
}

/**
 * Vector unitario “arriba” del mundo expresado en el marco del dispositivo (marco natural).
 * Reposo plano (beta=0, gamma=0) => (0, 0, 1).
 * @param {number} betaDeg
 * @param {number} gammaDeg
 * @returns {{x:number,y:number,z:number}}
 */
export function upVectorFromOrientation(betaDeg = 0, gammaDeg = 0) {
  const b = (Number(betaDeg) || 0) * DEG;
  const g = (Number(gammaDeg) || 0) * DEG;
  return {
    x: -Math.sin(g),
    y: Math.sin(b) * Math.cos(g),
    z: Math.cos(b) * Math.cos(g)
  };
}

/**
 * Proyecta un vector de aceleración lineal del marco del teléfono `(ax, ay, az)`
 * al eje vertical del mundo (Z-up) usando `beta` y `gamma` en grados.
 * @returns {number} Aceleración vertical en el marco del mundo (m/s²)
 */
export function projectToWorldVertical(ax, ay, az, betaDeg = 0, gammaDeg = 0) {
  const u = upVectorFromOrientation(betaDeg, gammaDeg);
  return ax * u.x + ay * u.y + az * u.z;
}

export class SensorManager {
  /**
   * @param {object} [options]
   * @param {(reading: object) => void} [options.onReading]
   * @param {(status: string, meta?: object) => void} [options.onStatusChange]
   * @param {(msg: string, tag?: string) => void} [options.onLog]
   * @param {(info: object) => void} [options.onScreenChange]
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

    this.neutral = null; // { alpha, beta, gamma } en marco de pantalla actual
    this.lastRawOrientation = null; // crudos del sensor (marco natural)
    this.lastScreenOrientation = null; // remapeados al marco de pantalla
    this.lastRelativeRaw = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };

    this._gravityDotMean = null;
    this._prevRel = null;
    this._prevRelAt = null;
    this._estimatedRateDegS = 0;
    this._eventRateDegS = 0;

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
    this.lastScreenOrientation = null;
    this.lastRelativeRaw = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };
    this._gravityDotMean = null;
    this._prevRel = null;
    this._prevRelAt = null;
    this._estimatedRateDegS = 0;
    this._eventRateDegS = 0;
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
   * Captura la postura actual (remapeada al marco de pantalla) como punto neutral (tara).
   * @returns {boolean}
   */
  calibrateNeutral() {
    const ref = this.lastScreenOrientation || this.lastRawOrientation;
    if (!ref) {
      this._log('No hay lecturas válidas aún para calibrar el punto neutral.', 'warn');
      return false;
    }
    this.neutral = { ...ref };
    this.lastRelativeRaw = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this._prevRel = null;
    this._prevRelAt = null;
    this._estimatedRateDegS = 0;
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
    this._eventRateDegS = 0;
    this._estimatedRateDegS = 0;

    if (!this.neutral) {
      this.neutral = { alpha: 0, beta: 0, gamma: 0 };
    }
    this.lastRawOrientation = { alpha, beta, gamma };
    this.lastScreenOrientation = { alpha, beta, gamma };
    const rel = relativeOrientation(this.neutral, this.lastScreenOrientation);
    this.lastRelativeRaw = rel;
    this.filteredOrientation = { ...rel };
    const worldVertical = projectToWorldVertical(ax, ay, az, beta, gamma);
    this.filteredAccel = { x: ax, y: ay, z: az, worldVertical };

    this._emitReading(now, 'simulated');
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

    const raw = { alpha: Number(event.alpha), beta: Number(event.beta), gamma: Number(event.gamma) };
    const mapped = remapForScreen(raw, this._getScreenAngle());
    this.lastRawOrientation = raw;
    this.lastScreenOrientation = mapped;

    // Sin calibración explícita no hay valores relativos: se reporta isCalibrated=false
    if (!this.neutral) {
      this._emitReading(now, 'orientation');
      return;
    }

    const rel = relativeOrientation(this.neutral, mapped);

    // Rechazo de picos anómalos (ej. salto de gimbal lock > 75° en una sola muestra < 60 ms)
    if (this._prevRel && this._prevRelAt !== null) {
      const dt = now - this._prevRelAt;
      if (dt > 0 && dt < 60) {
        const jumpGamma = Math.abs(rel.gamma - this._prevRel.gamma);
        const jumpAlpha = Math.abs(circularAngleDiff(rel.alpha, this._prevRel.alpha));
        if (jumpGamma > 75 || jumpAlpha > 75) {
          return;
        }
      }
      if (dt > 0 && dt < 500) {
        const d = Math.hypot(
          circularAngleDiff(rel.alpha, this._prevRel.alpha),
          rel.beta - this._prevRel.beta,
          rel.gamma - this._prevRel.gamma
        );
        this._estimatedRateDegS = 0.6 * this._estimatedRateDegS + 0.4 * (d / (dt / 1000));
      }
    }

    this._prevRel = rel;
    this._prevRelAt = now;
    this.lastRelativeRaw = rel;

    const k = this.filterAlpha;
    const f = this.filteredOrientation;
    this.filteredOrientation = {
      alpha: f.alpha + k * circularAngleDiff(rel.alpha, f.alpha),
      beta: f.beta + k * (rel.beta - f.beta),
      gamma: f.gamma + k * (rel.gamma - f.gamma)
    };

    this._emitReading(now, 'orientation');
  }

  _handleMotion(event) {
    if (!this.isActive) return;
    const now = performance.now();

    const raw = this.lastRawOrientation || { alpha: 0, beta: 0, gamma: 0 };
    const finite3 = (v) => v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

    let lin = null;
    let worldVertical = null;

    if (finite3(event.acceleration)) {
      lin = { x: Number(event.acceleration.x), y: Number(event.acceleration.y), z: Number(event.acceleration.z) };
      worldVertical = projectToWorldVertical(lin.x, lin.y, lin.z, raw.beta, raw.gamma);
    } else if (finite3(event.accelerationIncludingGravity)) {
      const a = event.accelerationIncludingGravity;
      const u = upVectorFromOrientation(raw.beta, raw.gamma);
      const dot = a.x * u.x + a.y * u.y + a.z * u.z;
      this._gravityDotMean = this._gravityDotMean === null ? dot : 0.98 * this._gravityDotMean + 0.02 * dot;
      const s = this._gravityDotMean >= 0 ? 1 : -1;
      lin = {
        x: s * a.x - GRAVITY_MS2 * u.x,
        y: s * a.y - GRAVITY_MS2 * u.y,
        z: s * a.z - GRAVITY_MS2 * u.z
      };
      worldVertical = s * dot - GRAVITY_MS2;
    }

    if (!lin) {
      return; // Datos nulos/no numéricos: NO refrescan la frescura del acelerómetro
    }
    this.lastMotionAt = now;

    const rr = event.rotationRate;
    this._eventRateDegS =
      rr && Number.isFinite(rr.alpha) && Number.isFinite(rr.beta) && Number.isFinite(rr.gamma)
        ? Math.hypot(rr.alpha, rr.beta, rr.gamma)
        : 0;

    const shown = normalizeScreenXY(lin.x, lin.y, this._getScreenAngle());
    const k = 0.45;
    const f = this.filteredAccel;
    this.filteredAccel = {
      x: f.x + k * (shown.x - f.x),
      y: f.y + k * (shown.y - f.y),
      z: f.z + k * (lin.z - f.z),
      worldVertical: f.worldVertical + k * (worldVertical - f.worldVertical)
    };

    this._emitReading(now, 'motion');
  }

  _checkStaleData() {
    if (!this.isActive || this.isSimulated) return;
    const now = performance.now();
    const limit = APP_CONFIG.SENSOR_LOSS_TIMEOUT_MS;
    if (now - this.lastOrientationAt > limit || now - this.lastMotionAt > limit) {
      this._emitReading(now, 'stale');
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
    this.lastScreenOrientation = null;
    this.lastRelativeRaw = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };
    this._prevRel = null;
    this._prevRelAt = null;
    this._log('Cambio de orientación de pantalla: calibración descartada, recalibra el neutral.', 'warn');
    if (typeof this.onScreenChange === 'function') {
      this.onScreenChange({ angle: this._getScreenAngle(), hadNeutral });
    }
    this._emitReading(performance.now(), 'stale');
  }

  /** Sale del modo simulado y descarta su calibración. */
  clearSimulation() {
    this.isSimulated = false;
    this.neutral = null;
    this.lastRawOrientation = null;
    this.lastScreenOrientation = null;
    this.lastRelativeRaw = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };
  }

  _emitReading(timestampMs, source = 'orientation') {
    if (typeof this.onReading !== 'function') return;
    const limit = APP_CONFIG.SENSOR_LOSS_TIMEOUT_MS;
    const orientationAge = timestampMs - this.lastOrientationAt;
    const motionAge = timestampMs - this.lastMotionAt;
    const fresh = this.isSimulated || (orientationAge <= limit && motionAge <= limit);
    this.onReading({
      timestampMs,
      source,
      hasSignal: fresh,
      isCalibrated: Boolean(this.neutral),
      isSimulated: this.isSimulated,
      orientationAgeMs: this.isSimulated ? 0 : orientationAge,
      motionAgeMs: this.isSimulated ? 0 : motionAge,
      screenAngle: this._getScreenAngle(),
      rotationRateDegS: this.isSimulated ? 0 : Math.max(this._eventRateDegS, this._estimatedRateDegS),
      orientation: { ...this.filteredOrientation },
      relativeRaw: { ...this.lastRelativeRaw },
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
