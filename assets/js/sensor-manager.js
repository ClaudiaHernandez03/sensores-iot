/**
 * @file sensor-manager.js
 * @description Gestor de sensores inerciales móviles (`deviceorientation` y `devicemotion`)
 * para la Práctica 5.2: Electrónica Sensorial para IoT.
 *
 * Arquitectura matemática validada:
 * 1. Convierte `(alpha, beta, gamma)` W3C (orden intrínseco Z-X'-Y'') + `screen.orientation.angle`
 *    en un cuaternión unitario `q` libre de bloqueo cardán (gimbal lock en beta = ±90°).
 * 2. Al calibrar guarda `qNeutral` y la referencia `neutral` (diferenciando calibración FÍSICA
 *    vs SIMULADA; cuando los sensores físicos están activos el simulador queda bloqueado).
 * 3. Calcula la rotación relativa en el marco horizontal del usuario (`H0`) mediante descomposición
 *    Swing-Twist sobre el eje vertical del mundo `Z_w`:
 *    - `alpha`: giro horizontal puro alrededor de `Z_w` (cabina izq/der, sin acoplarse con inclinación).
 *    - `beta`: inclinación adelante/atrás sobre el eje transversal horizontal `Right0` (continua incluso >90°).
 *    - `gamma`: inclinación izquierda/derecha sobre el eje frontal horizontal `Forward0`.
 * 4. Elimina la gravedad estática exactamente con la fila 2 de la matriz W3C
 *    `u = [-cos(β)sin(γ), sin(β), cos(β)cos(γ)]` y seguimiento lento de sesgo DC en reposo.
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

export const CALIBRATION_MODES = Object.freeze({
  NONE: 'NONE',
  PHYSICAL: 'PHYSICAL',
  SIMULATED: 'SIMULATED'
});

const DEG = Math.PI / 180;
const GRAVITY_MS2 = 9.81;

/**
 * Normaliza un ángulo en grados al rango [-180, 180].
 */
export function normalizeAngle180(deg) {
  let a = ((Number(deg) + 180) % 360 + 360) % 360 - 180;
  if (a === -180) a = 180;
  return a;
}

/**
 * Diferencia circular más corta (actual - referencia) en [-180, 180].
 */
export function circularAngleDiff(currentDeg, referenceDeg) {
  return normalizeAngle180(Number(currentDeg) - Number(referenceDeg));
}

/**
 * Rota los ejes X/Y del dispositivo al marco de la pantalla (0, 90, 180, 270).
 */
export function normalizeScreenXY(x, y, screenAngleDeg = 0) {
  const angle = ((Number(screenAngleDeg) % 360) + 360) % 360;
  if (angle === 90) return { x: -y, y: x };
  if (angle === 180) return { x: -x, y: -y };
  if (angle === 270) return { x: y, y: -x };
  return { x, y };
}

function qMul(a, b) {
  return {
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w
  };
}

function qConj(q) {
  return { w: q.w, x: -q.x, y: -q.y, z: -q.z };
}

function round2(v) {
  return Math.round(v * 100) / 100 + 0;
}

/**
 * Convierte ángulos W3C `(alpha, beta, gamma)` (rotación intrínseca Z-X'-Y'') y el ángulo
 * de pantalla `screenAngleDeg` en un cuaternión unitario pantalla -> mundo (ENU).
 */
export function eulerToQuaternion(alphaDeg = 0, betaDeg = 0, gammaDeg = 0, screenAngleDeg = 0) {
  const a = (Number(alphaDeg) || 0) * DEG * 0.5;
  const b = (Number(betaDeg) || 0) * DEG * 0.5;
  const g = (Number(gammaDeg) || 0) * DEG * 0.5;
  const ca = Math.cos(a), sa = Math.sin(a);
  const cb = Math.cos(b), sb = Math.sin(b);
  const cg = Math.cos(g), sg = Math.sin(g);

  const qWD = {
    w: ca * cb * cg - sa * sb * sg,
    x: ca * sb * cg - sa * cb * sg,
    y: ca * cb * sg + sa * sb * cg,
    z: sa * cb * cg + ca * sb * sg
  };

  const scr = (((Number(screenAngleDeg) || 0) % 360) + 360) % 360;
  if (scr === 0) return qWD;

  const half = -scr * DEG * 0.5;
  const qDS = { w: Math.cos(half), x: 0, y: 0, z: Math.sin(half) };
  return qMul(qWD, qDS);
}

/**
 * Extrae las diferencias angulares desacopladas `{ alpha, beta, gamma }` entre `qNeutral` y `qCurrent`
 * usando descomposición Swing-Twist sobre el eje vertical del mundo `Z_w` proyectada al rumbo inicial:
 * - `alpha`: rotación horizontal pura (izquierda `+`, derecha `-`).
 * - `beta`: inclinación sobre eje transversal horizontal (adelante `-`, atrás `+`).
 * - `gamma`: inclinación sobre eje frontal horizontal (izquierda `-`, derecha `+`).
 */
export function quaternionRelativeAngles(qNeutral, qCurrent) {
  // Rumbo horizontal inicial del eje derecho de la pantalla en el mundo (East, North)
  const x0x = 1 - 2 * (qNeutral.y * qNeutral.y + qNeutral.z * qNeutral.z);
  const x0y = 2 * (qNeutral.x * qNeutral.y + qNeutral.w * qNeutral.z);
  let yaw0;
  if (Math.hypot(x0x, x0y) >= 0.2) {
    yaw0 = Math.atan2(x0y, x0x);
  } else {
    // Respaldo libre de singularidad si se calibró con el eje X vertical (gamma ≈ ±90°)
    const y0x = 2 * (qNeutral.x * qNeutral.y - qNeutral.w * qNeutral.z);
    const y0y = 1 - 2 * (qNeutral.x * qNeutral.x + qNeutral.z * qNeutral.z);
    yaw0 = Math.atan2(y0y, y0x) - Math.PI * 0.5;
  }

  let qw = qMul(qCurrent, qConj(qNeutral));
  if (qw.w < 0) {
    qw = { w: -qw.w, x: -qw.x, y: -qw.y, z: -qw.z };
  }

  // Twist alrededor de Z_w (giro horizontal de cabina)
  const twistNorm = Math.hypot(qw.w, qw.z);
  const qt = twistNorm > 1e-8
    ? { w: qw.w / twistNorm, x: 0, y: 0, z: qw.z / twistNorm }
    : { w: 1, x: 0, y: 0, z: 0 };
  const dAlpha = (2 * Math.atan2(qt.z, qt.w)) / DEG;

  // Swing horizontal puro (inclinación respecto a gravedad, independiente del giro de cabina)
  const qs = qMul(qw, qConj(qt));
  const sinHalf = Math.hypot(qs.x, qs.y);
  const scale = sinHalf < 1e-8 ? 2 / DEG : ((2 * Math.atan2(sinHalf, qs.w)) / sinHalf) / DEG;
  const wx = qs.x * scale;
  const wy = qs.y * scale;

  const c = Math.cos(yaw0);
  const s = Math.sin(yaw0);
  const dBeta = wx * c + wy * s;
  const dGamma = -wx * s + wy * c;

  return {
    alpha: round2(normalizeAngle180(dAlpha)),
    beta: round2(dBeta),
    gamma: round2(dGamma)
  };
}

/**
 * Calcula la orientación relativa `{ alpha, beta, gamma }` a partir de dos posturas Euler W3C.
 */
export function relativeOrientation(neutral, current, screenAngleDeg = 0) {
  const q0 = eulerToQuaternion(neutral.alpha, neutral.beta, neutral.gamma, screenAngleDeg);
  const q1 = eulerToQuaternion(current.alpha, current.beta, current.gamma, screenAngleDeg);
  return quaternionRelativeAngles(q0, q1);
}

/**
 * Vector unitario exacto “arriba” del mundo (`Z_w`) expresado en el marco natural del dispositivo
 * (fila 2 de la matriz de rotación W3C `R = Rz(α)·Rx(β)·Ry(γ)`):
 * `u = [-cos(β)·sin(γ), sin(β), cos(β)·cos(γ)]`.
 */
export function upVectorFromOrientation(betaDeg = 0, gammaDeg = 0) {
  const b = (Number(betaDeg) || 0) * DEG;
  const g = (Number(gammaDeg) || 0) * DEG;
  return {
    x: -Math.cos(b) * Math.sin(g),
    y: Math.sin(b),
    z: Math.cos(b) * Math.cos(g)
  };
}

/**
 * Proyecta un vector de aceleración lineal `(ax, ay, az)` del dispositivo al eje vertical del mundo.
 */
export function projectToWorldVertical(ax, ay, az, betaDeg = 0, gammaDeg = 0) {
  const u = upVectorFromOrientation(betaDeg, gammaDeg);
  return ax * u.x + ay * u.y + az * u.z;
}

export class SensorManager {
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
    this.calibrationMode = CALIBRATION_MODES.NONE;

    this.neutral = null; // { alpha, beta, gamma } de referencia
    this.neutralQuat = null; // cuaternión unitario de referencia
    this.lastRawOrientation = null; // lecturas físicas crudas del dispositivo
    this.lastRelativeRaw = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };
    this.accelSource = 'none';

    this._hasRealLinearAccel = false;
    this._gravityBase = null;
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

    // Limpiar cualquier rastro previo de simulación
    this.isSimulated = false;
    this.isActive = true;
    this.calibrationMode = CALIBRATION_MODES.NONE;
    this.neutral = null;
    this.neutralQuat = null;
    this.lastRawOrientation = null;
    this.lastRelativeRaw = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };
    this.accelSource = 'none';
    this._hasRealLinearAccel = false;
    this._gravityBase = null;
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
    this._log('Sensores físicos activados (simulador bloqueado). Presiona Calibrar neutral.', 'success');
    return true;
  }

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
    this.calibrationMode = CALIBRATION_MODES.NONE;
    this.neutral = null;
    this.neutralQuat = null;
    this._setStatus(SENSOR_STATUS.IDLE);
    this._log('Sensores desactivados y listeners retirados.', 'info');
  }

  /**
   * Captura la postura física actual del teléfono como orientación neutral.
   */
  calibrateNeutral() {
    if (!this.lastRawOrientation) {
      this._log('No hay lecturas físicas válidas aún para calibrar el punto neutral.', 'warn');
      return false;
    }
    const screenAngle = this._getScreenAngle();
    this.isSimulated = false;
    this.calibrationMode = CALIBRATION_MODES.PHYSICAL;
    this.neutral = { ...this.lastRawOrientation };
    this.neutralQuat = eulerToQuaternion(
      this.neutral.alpha,
      this.neutral.beta,
      this.neutral.gamma,
      screenAngle
    );
    this.lastRelativeRaw = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this._prevRel = null;
    this._prevRelAt = null;
    this._estimatedRateDegS = 0;
    this._log(
      `Neutral FÍSICO calibrado (α=${this.neutral.alpha.toFixed(1)}°, β=${this.neutral.beta.toFixed(1)}°, γ=${this.neutral.gamma.toFixed(1)}°).`,
      'success'
    );
    this._emitReading(performance.now(), 'orientation');
    return true;
  }

  /**
   * Inyecta lecturas sintéticas únicamente cuando los sensores físicos NO están activos.
   */
  injectSimulatedReading({ alpha = 0, beta = 0, gamma = 0, ax = 0, ay = 0, az = 0 } = {}) {
    if (this.isActive) {
      return false; // Nunca contaminar sensores físicos activos con valores simulados
    }
    this.isSimulated = true;
    this.calibrationMode = CALIBRATION_MODES.SIMULATED;
    const now = performance.now();
    this.lastOrientationAt = now;
    this.lastMotionAt = now;
    this._eventRateDegS = 0;
    this._estimatedRateDegS = 0;

    if (!this.neutral) {
      this.neutral = { alpha: 0, beta: 0, gamma: 0 };
    }
    const q0 = eulerToQuaternion(this.neutral.alpha, this.neutral.beta, this.neutral.gamma, 0);
    const q1 = eulerToQuaternion(alpha, beta, gamma, 0);
    const rel = quaternionRelativeAngles(q0, q1);
    this.neutralQuat = q0;
    this.lastRelativeRaw = rel;
    this.filteredOrientation = { ...rel };
    const worldVertical = projectToWorldVertical(ax, ay, az, beta, gamma);
    this.filteredAccel = { x: ax, y: ay, z: az, worldVertical };
    this.accelSource = 'simulated';

    this._emitReading(now, 'simulated');
    return true;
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
      return;
    }

    // Si existía estado simulado residual, descartarlo de inmediato ante lecturas físicas reales
    if (this.isSimulated || this.calibrationMode === CALIBRATION_MODES.SIMULATED) {
      this.isSimulated = false;
      this.calibrationMode = CALIBRATION_MODES.NONE;
      this.neutral = null;
      this.neutralQuat = null;
    }

    const now = performance.now();
    this.lastOrientationAt = now;

    const raw = {
      alpha: Number(event.alpha),
      beta: Number(event.beta),
      gamma: Number(event.gamma)
    };
    this.lastRawOrientation = raw;

    if (!this.neutral) {
      this._emitReading(now, 'orientation');
      return;
    }

    const screenAngle = this._getScreenAngle();
    if (!this.neutralQuat) {
      this.neutralQuat = eulerToQuaternion(this.neutral.alpha, this.neutral.beta, this.neutral.gamma, screenAngle);
    }

    const qCurrent = eulerToQuaternion(raw.alpha, raw.beta, raw.gamma, screenAngle);
    const rel = quaternionRelativeAngles(this.neutralQuat, qCurrent);

    if (this._prevRel && this._prevRelAt !== null) {
      const dt = now - this._prevRelAt;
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
    const nextAlpha = f.alpha + k * circularAngleDiff(rel.alpha, f.alpha);
    const nextBeta = f.beta + k * (rel.beta - f.beta);
    const nextGamma = f.gamma + k * (rel.gamma - f.gamma);

    this.filteredOrientation = {
      alpha: round2(normalizeAngle180(nextAlpha)),
      beta: round2(nextBeta),
      gamma: round2(nextGamma)
    };

    this._emitReading(now, 'orientation');
  }

  _handleMotion(event) {
    if (!this.isActive) return;
    const now = performance.now();

    const raw = this.lastRawOrientation || { alpha: 0, beta: 0, gamma: 0 };
    const finite3 = (v) => v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

    const rr = event.rotationRate;
    this._eventRateDegS =
      rr && Number.isFinite(rr.alpha) && Number.isFinite(rr.beta) && Number.isFinite(rr.gamma)
        ? Math.hypot(rr.alpha, rr.beta, rr.gamma)
        : 0;
    const rotRate = Math.max(this._eventRateDegS, this._estimatedRateDegS);

    let lin = null;
    let worldVertical = null;

    const hasNonZeroLinear =
      finite3(event.acceleration) &&
      (Math.abs(event.acceleration.x) > 1e-4 ||
        Math.abs(event.acceleration.y) > 1e-4 ||
        Math.abs(event.acceleration.z) > 1e-4);

    if (hasNonZeroLinear) {
      this._hasRealLinearAccel = true;
    }

    if (finite3(event.acceleration) && (this._hasRealLinearAccel || !finite3(event.accelerationIncludingGravity))) {
      lin = {
        x: Number(event.acceleration.x),
        y: Number(event.acceleration.y),
        z: Number(event.acceleration.z)
      };
      worldVertical = projectToWorldVertical(lin.x, lin.y, lin.z, raw.beta, raw.gamma);
      this.accelSource = 'linear';
    } else if (finite3(event.accelerationIncludingGravity)) {
      // Eliminación exacta de gravedad proyectando sobre el vector vertical verdadero W3C
      const a = event.accelerationIncludingGravity;
      const u = upVectorFromOrientation(raw.beta, raw.gamma);
      const dot = a.x * u.x + a.y * u.y + a.z * u.z;

      if (this._gravityBase === null) {
        this._gravityBase = dot;
      } else if (Math.abs(dot - this._gravityBase) < 2.5 && rotRate < 40) {
        // Seguir lentamente el valor de reposo del acelerómetro sin absorber sacudidas reales
        this._gravityBase = 0.95 * this._gravityBase + 0.05 * dot;
      }

      const s = this._gravityBase >= 0 ? 1 : -1;
      const gMag = Math.abs(this._gravityBase) || GRAVITY_MS2;
      lin = {
        x: s * a.x - gMag * u.x,
        y: s * a.y - gMag * u.y,
        z: s * a.z - gMag * u.z
      };
      worldVertical = s * dot - gMag;
      this.accelSource = 'gravity_compensated';
    }

    if (!lin) {
      return;
    }

    if (this.isSimulated || this.calibrationMode === CALIBRATION_MODES.SIMULATED) {
      this.isSimulated = false;
      this.calibrationMode = CALIBRATION_MODES.NONE;
      this.neutral = null;
      this.neutralQuat = null;
    }

    this.lastMotionAt = now;

    const shown = normalizeScreenXY(lin.x, lin.y, this._getScreenAngle());
    const k = 0.55;
    const kw = 0.78; // Menos amortiguación en el eje vertical para captar picos breves de sacudida
    const f = this.filteredAccel;
    const fx = f.x + k * (shown.x - f.x);
    const fy = f.y + k * (shown.y - f.y);
    const fz = f.z + k * (lin.z - f.z);
    const fw = f.worldVertical + kw * (worldVertical - f.worldVertical);

    // Suprimir micro-vibraciones en reposo (< 0.30 m/s²) sin afectar sacudidas reales (≥ 5 m/s²)
    this.filteredAccel = {
      x: Math.abs(fx) < 0.25 ? 0 : round2(fx),
      y: Math.abs(fy) < 0.25 ? 0 : round2(fy),
      z: Math.abs(fz) < 0.25 ? 0 : round2(fz),
      worldVertical: Math.abs(fw) < 0.3 ? 0 : round2(fw)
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

  _handleScreenChange() {
    if (!this.isActive) return;
    const hadNeutral = Boolean(this.neutral);
    this.neutral = null;
    this.neutralQuat = null;
    this.calibrationMode = CALIBRATION_MODES.NONE;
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

  clearSimulation() {
    this.isSimulated = false;
    if (this.calibrationMode === CALIBRATION_MODES.SIMULATED) {
      this.calibrationMode = CALIBRATION_MODES.NONE;
      this.neutral = null;
      this.neutralQuat = null;
    }
    this.lastRelativeRaw = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredOrientation = { alpha: 0, beta: 0, gamma: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 0, worldVertical: 0 };
    this.accelSource = 'none';
  }

  _emitReading(timestampMs, source = 'orientation') {
    if (typeof this.onReading !== 'function') return;
    const limit = APP_CONFIG.SENSOR_LOSS_TIMEOUT_MS;
    const orientationAge = timestampMs - this.lastOrientationAt;
    const motionAge = timestampMs - this.lastMotionAt;
    const fresh = this.isSimulated || (orientationAge <= limit && motionAge <= limit);
    const calMode = this.neutral
      ? (this.isSimulated ? CALIBRATION_MODES.SIMULATED : CALIBRATION_MODES.PHYSICAL)
      : CALIBRATION_MODES.NONE;

    this.onReading({
      timestampMs,
      source,
      hasSignal: fresh,
      isCalibrated: calMode !== CALIBRATION_MODES.NONE,
      isSimulated: this.isSimulated,
      calibrationMode: calMode,
      accelSource: this.accelSource,
      orientationAgeMs: this.isSimulated ? 0 : orientationAge,
      motionAgeMs: this.isSimulated ? 0 : motionAge,
      screenAngle: this._getScreenAngle(),
      rotationRateDegS: this.isSimulated ? 0 : Math.max(this._eventRateDegS, this._estimatedRateDegS),
      orientation: { ...this.filteredOrientation },
      relativeRaw: { ...this.lastRelativeRaw },
      neutralOrientation: this.neutral ? { ...this.neutral } : null,
      // Nunca exponer valores simulados como si fueran lecturas físicas RAW
      rawOrientation: !this.isSimulated && this.lastRawOrientation ? { ...this.lastRawOrientation } : null,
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
