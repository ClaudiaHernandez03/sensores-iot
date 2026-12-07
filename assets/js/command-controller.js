/**
 * @file command-controller.js
 * @description Controlador de seguridad (FSM determinista) para el módulo de sensores IoT.
 * No accede al DOM ni a la red: el envío real se inyecta con `onDispatchCommand` (DIP).
 *
 * Estados:
 * - `LOCAL`: modo local (predeterminado). Evalúa y muestra, NUNCA transmite.
 * - `DESARMADO`: modo red, sin autorización de transmitir.
 * - `ESPERANDO_NEUTRAL`: habilitación mantenida; falta observar la postura neutral para armar.
 * - `ARMADO`: autorizado a transmitir un único movimiento activo a la vez.
 * - `ENVIANDO`: petición en curso (bloquea ráfagas).
 * - `ERROR`: falló una orden DETENER; exige intervención manual.
 *
 * Reglas:
 * - Arma solo con: modo red + habilitación mantenida + comunicación (API y WSS) + neutral observado.
 * - Desarma (y solicita STOP si hay canal API) al soltar la habilitación, ocultar la pantalla,
 *   perder datos/sensores, recibir datos inválidos, perder comunicación o fallar una petición.
 * - Tras un desarme forzado hay que soltar y volver a mantener la habilitación (sin rearmado automático).
 * - Un solo movimiento activo: cambiar de movimiento exige STOP previo. Neutral/conflicto => STOP inmediato.
 * - STOP es prioritario: no espera a peticiones en curso; si un movimiento en vuelo se confirma
 *   después de un STOP, se reenvía STOP.
 * - Suspensión de orientación durante el reconocimiento de sacudida y neutral obligatorio después.
 * - Sin cola ni reproducción de órdenes al reconectar.
 * - El watchdog y la temporización de motores deben ejecutarse en hardware: este módulo NO afirma
 *   detención física.
 */

import { APP_CONFIG } from './config.js';

export const SYSTEM_STATES = Object.freeze({
  LOCAL: 'LOCAL',
  DESARMADO: 'DESARMADO',
  ESPERANDO_NEUTRAL: 'ESPERANDO_NEUTRAL',
  ARMADO: 'ARMADO',
  ENVIANDO: 'ENVIANDO',
  ERROR: 'ERROR'
});

const RETRY_COOLDOWN_MS = 1000;

export class CommandController {
  /**
   * @param {object} options
   * @param {(command: object, isEmergency: boolean) => Promise<boolean>|boolean} options.onDispatchCommand
   * @param {(state: string, meta?: object) => void} [options.onStateChange]
   * @param {(telemetry: object) => void} [options.onTelemetry]
   * @param {(logMsg: string, tag?: string) => void} [options.onLog]
   * @param {object} [options.thresholds]
   */
  constructor({
    onDispatchCommand,
    onStateChange = null,
    onTelemetry = null,
    onLog = null,
    thresholds = APP_CONFIG.SENSOR_THRESHOLDS,
    requireNeutralBetweenMoves = false
  }) {
    if (typeof onDispatchCommand !== 'function') {
      throw new Error('CommandController requiere un callback onDispatchCommand válido.');
    }

    this.onDispatchCommand = onDispatchCommand;
    this.onStateChange = onStateChange;
    this.onTelemetry = onTelemetry;
    this.onLog = onLog;
    this.requireNeutralBetweenMoves = Boolean(requireNeutralBetweenMoves);

    this.confirmDurationMs = thresholds.STABILITY_MS;
    this.pulseMs = thresholds.SHAKE_PULSE_MS;
    this.lossTimeoutMs = APP_CONFIG.SENSOR_LOSS_TIMEOUT_MS;

    // Estado inicial seguro: desarmado y en modo local
    this.state = SYSTEM_STATES.LOCAL;
    this.isLocalMode = true;

    this.enableHeld = false;
    this.armBlocked = false;      // Tras desarme forzado: soltar y volver a mantener
    this.requireNeutral = true;   // Neutral obligatorio antes de actuar
    this.connectivity = { api: false, ws: false };

    this.candidateCommand = null;
    this.candidateSince = 0;
    this.activeMovement = null;   // Único movimiento activo (null = detenido)
    this.lastDispatchedCommand = null;
    this.pulse = null;            // { endsAt } pulso simulado de brazo
    this._localActive = null;     // Vista previa estabilizada en Modo Local
    this._localCandidate = null;
    this._localCandidateSince = 0;
    this._localPulse = null;
    this._localRequireNeutral = false;
    this.isSending = false;
    this._stopPromise = null;
    this.stopEpoch = 0;
    this.lastSignalTime = null;
    this.lastFailureAt = -Infinity;
    this.catalogStop = APP_CONFIG.CATALOG.STOP;
  }

  setCatalogStop(stopCommand) {
    if (stopCommand) this.catalogStop = stopCommand;
  }

  // ---------------------------------------------------------------- estado

  setState(newState, meta = {}) {
    if (this.state === newState) return;
    const oldState = this.state;
    this.state = newState;
    this.log(`Transición de estado: ${oldState} -> ${newState}`, 'info');
    if (typeof this.onStateChange === 'function') {
      this.onStateChange(this.state, meta);
    }
  }

  isLive() {
    return (
      this.state === SYSTEM_STATES.ARMADO ||
      this.state === SYSTEM_STATES.ENVIANDO ||
      this.state === SYSTEM_STATES.ESPERANDO_NEUTRAL
    );
  }

  connectivityOk() {
    return this.connectivity.api === true && this.connectivity.ws === true;
  }

  getSnapshot() {
    return {
      state: this.state,
      isLocalMode: this.isLocalMode,
      enableHeld: this.enableHeld,
      armBlocked: this.armBlocked,
      requireNeutral: this.requireNeutral,
      activeMovement: this.activeMovement,
      pulseActive: this.pulse !== null,
      connectivity: { ...this.connectivity }
    };
  }

  // ---------------------------------------------------------------- entradas externas

  /**
   * Cambia entre modo local y modo red. Pasar a local con el sistema activo solicita STOP antes.
   */
  async setLocalMode(isLocal) {
    if (isLocal) {
      if (!this.isLocalMode) {
        await this.forceDisarm('CAMBIO_A_MODO_LOCAL');
      }
      this.isLocalMode = true;
      this.setState(SYSTEM_STATES.LOCAL);
      this.log('Modo Simulación Local activado (no se envían peticiones a AWS).', 'warn');
    } else {
      this.isLocalMode = false;
      this.activeMovement = null;
      this.pulse = null;
      this.armBlocked = this.enableHeld;
      this.requireNeutral = true;
      this.setState(SYSTEM_STATES.DESARMADO);
      this.log('Modo Red seleccionado. Mantén la habilitación en neutral para armar.', 'warn');
    }
  }

  /**
   * Habilitación mantenida (botón de presión continua).
   * @param {boolean} held
   * @returns {Promise<boolean>} true si el sistema quedó en espera de neutral/armado
   */
  async setEnableHeld(held) {
    this.enableHeld = Boolean(held);

    if (!held) {
      this._localActive = null;
      this._localCandidate = null;
      this._localPulse = null;
      this._localRequireNeutral = true;
      if (this.isLive()) {
        await this.forceDisarm('HABILITACION_SOLTADA');
      } else if (this.isLocalMode) {
        this.log('[LOCAL] Habilitación soltada -> lectura pausada y Detener [Cod: 0].', 'info');
      }
      if (this.state === SYSTEM_STATES.ERROR) {
        this.setState(this.isLocalMode ? SYSTEM_STATES.LOCAL : SYSTEM_STATES.DESARMADO);
      }
      this.armBlocked = false;
      return false;
    }

    if (this.isLocalMode) {
      this._localActive = null;
      this._localCandidate = null;
      this._localPulse = null;
      this._localRequireNeutral = true;
      this.log('[LOCAL] Habilitación mantenida activa (lectura de ejes habilitada, sin envíos a AWS).', 'info');
      return false;
    }
    if (this.armBlocked) {
      this.log('Desarme previo: suelta y vuelve a mantener la habilitación.', 'warn');
      return false;
    }
    if (!this.connectivityOk()) {
      this.log('No se puede armar: API y/o WSS sin verificar o desconectados.', 'warn');
      return false;
    }
    if (this.state === SYSTEM_STATES.DESARMADO) {
      this.requireNeutral = true;
      this.lastSignalTime = null;
      this.setState(SYSTEM_STATES.ESPERANDO_NEUTRAL);
      this.log('Habilitación mantenida. Coloca el teléfono en neutral para armar.', 'info');
      return true;
    }
    return this.isLive();
  }

  /**
   * Actualiza la disponibilidad de comunicación. Perderla con el sistema activo desarma.
   * Al recuperarla NO se reproduce ninguna orden.
   */
  async setConnectivity({ api, ws } = {}) {
    const prev = { ...this.connectivity };
    if (typeof api === 'boolean') this.connectivity.api = api;
    if (typeof ws === 'boolean') this.connectivity.ws = ws;

    const lost = (prev.api && !this.connectivity.api) || (prev.ws && !this.connectivity.ws);
    if (lost && this.isLive()) {
      await this.forceDisarm('COMUNICACION_PERDIDA');
    }
  }

  /** Pantalla oculta / pestaña en segundo plano / pérdida de foco. */
  async handleVisibilityLoss(reason = 'PANTALLA_OCULTA') {
    if (this.isLive() || this.activeMovement) {
      await this.forceDisarm(reason);
    }
  }

  // ---------------------------------------------------------------- evaluación

  /**
   * Combina orientación y sacudida de forma exclusiva (un solo comando o ninguno).
   * La orientación se suspende mientras se reconoce o dispara una sacudida.
   */
  resolveExclusiveEvaluation(orientationEval = {}, shakeEval = {}) {
    const hasSignal = Boolean(orientationEval.hasSignal && shakeEval.hasSignal);
    const invalid = Boolean(orientationEval.invalid || shakeEval.invalid);
    const recognizing = Boolean(shakeEval.recognizing);
    const detected = Boolean(shakeEval.detected && shakeEval.activeCommand);
    const conflict = Boolean(orientationEval.conflict);
    const suspended = recognizing || detected;

    return {
      hasSignal: hasSignal && !invalid,
      invalid,
      recognizing,
      shakeCommand: detected ? shakeEval.activeCommand : null,
      conflict,
      dominantAxis: suspended ? 'SACUDIDA_Z' : (orientationEval.dominantAxis || 'SIN_SENAL'),
      isNeutral: Boolean(orientationEval.isNeutral) && !suspended,
      activeCommand: suspended || conflict ? null : orientationEval.activeCommand || null,
      gesture: detected
        ? (shakeEval.direction === 'UP' ? 'SUBIR_BRAZO' : 'BAJAR_BRAZO')
        : (recognizing ? 'SACUDIDA' : (orientationEval.gesture || 'SIN_SENAL'))
    };
  }

  /**
   * Estabiliza la vista previa en Modo Local con las mismas reglas de estabilidad (250 ms),
   * pulso de sacudida (500 ms) y neutral obligatorio, sin emitir peticiones de red.
   */
  _updateLocalPreview(evaluation, nowMs) {
    if (!this.enableHeld || !evaluation.hasSignal || evaluation.invalid) {
      this._localActive = null;
      this._localCandidate = null;
      this._localPulse = null;
      this._localRequireNeutral = true;
      return null;
    }

    if (this._localPulse) {
      if (nowMs < this._localPulse.endsAt) {
        return this._localPulse.cmd;
      }
      this._localPulse = null;
      this._localActive = null;
      this._localCandidate = null;
      this._localRequireNeutral = true;
    }

    if (evaluation.recognizing) {
      this._localCandidate = null;
      this._localActive = null;
      this._localRequireNeutral = true;
      return null;
    }

    if (evaluation.shakeCommand) {
      this._localCandidate = null;
      this._localActive = evaluation.shakeCommand;
      this._localPulse = { cmd: evaluation.shakeCommand, endsAt: nowMs + this.pulseMs };
      this._localRequireNeutral = true;
      return evaluation.shakeCommand;
    }

    if (this._localRequireNeutral) {
      if (evaluation.isNeutral) {
        this._localRequireNeutral = false;
        this._localCandidate = null;
      }
      return null;
    }

    const target = evaluation.activeCommand;
    if (!target) {
      this._localCandidate = null;
      this._localActive = null;
      return null;
    }

    if (this._localActive && target.codigo !== this._localActive.codigo) {
      this._localActive = null;
      this._localCandidate = null;
      if (this.requireNeutralBetweenMoves) {
        this._localRequireNeutral = true;
      }
      return null;
    }

    if (this._localActive && target.codigo === this._localActive.codigo) {
      return this._localActive;
    }

    if (!this._localCandidate || this._localCandidate.codigo !== target.codigo) {
      this._localCandidate = target;
      this._localCandidateSince = nowMs;
      return null;
    }

    if (nowMs - this._localCandidateSince >= this.confirmDurationMs) {
      this._localActive = target;
      return this._localActive;
    }

    return null;
  }

  /**
   * Procesa un ciclo de lectura.
   * @param {{orientation: object, shake: object}} inputs Resultados de los motores puros
   * @param {number} [nowMs=performance.now()] Tiempo monotónico
   */
  async update({ orientation = {}, shake = {} } = {}, nowMs = performance.now()) {
    const evaluation = this.resolveExclusiveEvaluation(orientation, shake);

    if (this.isLocalMode) {
      evaluation.localCommand = this._updateLocalPreview(evaluation, nowMs);
    }

    if (typeof this.onTelemetry === 'function') {
      this.onTelemetry(evaluation);
    }

    if (this.lastSignalTime === null) this.lastSignalTime = nowMs;

    // LOCAL / DESARMADO / ERROR: solo evaluar, nunca transmitir
    if (!this.isLive()) {
      if (evaluation.hasSignal) this.lastSignalTime = nowMs;
      return;
    }

    if (!this.connectivityOk()) {
      await this.forceDisarm('COMUNICACION_PERDIDA');
      return;
    }

    if (evaluation.invalid) {
      await this.forceDisarm('DATOS_INVALIDOS');
      return;
    }

    if (!evaluation.hasSignal) {
      if (nowMs - this.lastSignalTime > this.lossTimeoutMs) {
        await this.forceDisarm('PERDIDA_DE_SENSORES');
      }
      return; // Dentro de la tolerancia: no se despacha nada
    }
    this.lastSignalTime = nowMs;

    // Armado: exige neutral observado
    if (this.state === SYSTEM_STATES.ESPERANDO_NEUTRAL) {
      if (evaluation.isNeutral) {
        this.requireNeutral = false;
        this.candidateCommand = null;
        this.setState(SYSTEM_STATES.ARMADO);
        this.log('SISTEMA ARMADO: neutral confirmado.', 'success');
      }
      return;
    }

    // Pulso simulado de brazo en curso: orientación suspendida
    if (this.pulse) {
      if (nowMs >= this.pulse.endsAt) {
        this.pulse = null;
        this.requireNeutral = true;
        this.candidateCommand = null;
        await this.dispatch(this.catalogStop, true);
      }
      return;
    }

    // Reconocimiento de sacudida: suspender orientación y detener cualquier movimiento
    if (evaluation.recognizing) {
      this.candidateCommand = null;
      this.requireNeutral = true;
      if (this.activeMovement) {
        await this.triggerEmergencyStop('SACUDIDA_EN_RECONOCIMIENTO');
      }
      return;
    }

    // Sacudida confirmada: pulso del brazo (un solo comando)
    if (evaluation.shakeCommand) {
      this.candidateCommand = null;
      this.requireNeutral = true;
      if (this.activeMovement) {
        await this.triggerEmergencyStop('SACUDIDA_CON_MOVIMIENTO_ACTIVO');
        return;
      }
      if (this.isSending) return;
      this.pulse = { endsAt: nowMs + this.pulseMs };
      const ok = await this.dispatch(evaluation.shakeCommand, false);
      if (!ok) this.pulse = null;
      return;
    }

    // Neutral obligatorio tras sacudida o rearmado
    if (this.requireNeutral) {
      if (evaluation.isNeutral) {
        this.requireNeutral = false;
        this.candidateCommand = null;
        this.log('Neutral confirmado: orientación rehabilitada.', 'info');
      }
      return;
    }

    const target = evaluation.activeCommand;

    // Neutral o conflicto => STOP inmediato (solo si hay movimiento activo)
    if (!target) {
      this.candidateCommand = null;
      if (this.activeMovement) {
        await this.triggerEmergencyStop(evaluation.conflict ? 'CONFLICTO_DE_GESTOS' : 'NEUTRAL');
      }
      return;
    }

    // Un solo movimiento activo: cambiar de movimiento exige STOP previo (y neutral si está activo)
    if (this.activeMovement && target.codigo !== this.activeMovement.codigo) {
      this.candidateCommand = null;
      if (this.requireNeutralBetweenMoves) {
        this.requireNeutral = true;
      }
      await this.triggerEmergencyStop('CAMBIO_DE_MOVIMIENTO');
      return;
    }

    // Ya activo: no duplicar
    if (this.activeMovement && target.codigo === this.activeMovement.codigo) {
      return;
    }

    if (this.isSending) return;

    // Filtro de estabilidad antes de iniciar un movimiento
    if (!this.candidateCommand || this.candidateCommand.codigo !== target.codigo) {
      this.candidateCommand = target;
      this.candidateSince = nowMs;
      return;
    }

    if (nowMs - this.candidateSince >= this.confirmDurationMs && nowMs - this.lastFailureAt >= RETRY_COOLDOWN_MS) {
      await this.dispatch(target, false);
    }
  }

  // ---------------------------------------------------------------- despacho

  /**
   * Despacha un comando mediante el callback inyectado.
   * Una solicitud DETENER ya en curso NO se duplica: se reutiliza su resultado
   * (evita ráfagas de STOP mientras llega la respuesta de la API).
   * @returns {Promise<boolean>} éxito del envío
   */
  async dispatch(command, isEmergency = false) {
    const isStop = !command || command.codigo === 0;
    if (isStop && !this.isLocalMode) {
      if (this._stopPromise) {
        this.log('DETENER ya está en curso: no se duplica la solicitud.', 'info');
        return this._stopPromise;
      }
      const promise = this._dispatchNow(command, isEmergency);
      this._stopPromise = promise;
      try {
        return await promise;
      } finally {
        if (this._stopPromise === promise) this._stopPromise = null;
      }
    }
    return this._dispatchNow(command, isEmergency);
  }

  async _dispatchNow(command, isEmergency = false) {
    const isStop = !command || command.codigo === 0;
    const cmd = isStop ? this.catalogStop : command;

    if (this.isLocalMode) {
      this.log(`[LOCAL] ${cmd.nombre} [Cod: ${cmd.codigo}] simulado; no se envía a AWS.`, 'info');
      if (isStop) this.activeMovement = null;
      return true;
    }

    if (!isEmergency) {
      if (this.isSending || !this.connectivityOk()) return false;
    }

    if (isStop) this.stopEpoch += 1;
    const epoch = this.stopEpoch;

    if (!isEmergency) {
      this.isSending = true;
      if (this.state === SYSTEM_STATES.ARMADO) this.setState(SYSTEM_STATES.ENVIANDO);
    }

    this.log(`Despachando: ${cmd.nombre} [Cod: ${cmd.codigo}]`, isStop ? 'stop' : 'info');

    let success = false;
    try {
      success = Boolean(await this.onDispatchCommand(cmd, isEmergency || isStop));
    } catch (err) {
      this.log(`Excepción al despachar: ${err?.message || err}`, 'error');
      success = false;
    } finally {
      if (!isEmergency) this.isSending = false;
      if (this.state === SYSTEM_STATES.ENVIANDO) this.setState(SYSTEM_STATES.ARMADO);
    }

    if (success) {
      this.lastDispatchedCommand = cmd;
      if (isStop) {
        this.activeMovement = null;
      } else if (this.stopEpoch !== epoch) {
        // Se emitió un STOP mientras este movimiento estaba en vuelo: reenviar STOP por seguridad
        this.log('Movimiento confirmado después de un STOP: se reenvía STOP.', 'warn');
        this.activeMovement = null;
        this.stopEpoch += 1;
        try {
          await this.onDispatchCommand(this.catalogStop, true);
        } catch (err) {
          this.log(`Fallo al reenviar STOP: ${err?.message || err}`, 'error');
        }
      } else {
        this.activeMovement = cmd;
      }
      return true;
    }

    this.lastFailureAt = this.lastSignalTime ?? 0;
    if (isStop) {
      this.log('ERROR: la orden DETENER no fue aceptada. Verifica el vehículo y la conexión.', 'error');
      this.pulse = null;
      this.setState(SYSTEM_STATES.ERROR);
    } else {
      this.log('Error al enviar la orden; se desarma por seguridad.', 'error');
      await this.forceDisarm('FALLO_DE_ENVIO');
    }
    return false;
  }

  /** STOP prioritario (botón, neutral, conflicto, sacudida con movimiento activo). */
  async triggerEmergencyStop(source = 'BOTON_EMERGENCIA') {
    this.candidateCommand = null;
    this.log(`ALERTA: DETENER activado por ${source}.`, 'stop');
    return this.dispatch(this.catalogStop, true);
  }

  /**
   * Comando táctil de mecanismo (velocidad, sonido, demo, luz) como pulso simulado.
   * Respeta las mismas reglas: solo con el sistema ARMADO, un único movimiento activo,
   * sin ráfagas y sin transmitir en modo local. El pulso termina con STOP y exige neutral.
   * @returns {Promise<{ok: boolean, reason: string|null, simulated?: boolean}>}
   */
  async requestManualCommand(command, nowMs = performance.now()) {
    if (!command || command.codigo === 0 || command.disponible === false) {
      this.log('Comando táctil no disponible en el catálogo vigente de RDS.', 'warn');
      return { ok: false, reason: 'NO_DISPONIBLE' };
    }
    if (this.isLocalMode) {
      this.log(`[LOCAL] ${command.nombre} [Cod: ${command.codigo}] simulado; no se envía a AWS.`, 'info');
      return { ok: true, reason: null, simulated: true };
    }
    if (this.state !== SYSTEM_STATES.ARMADO) {
      this.log('Comando táctil rechazado: el sistema no está ARMADO.', 'warn');
      return { ok: false, reason: 'NO_ARMADO' };
    }
    if (this.activeMovement || this.pulse || this.isSending) {
      this.log('Comando táctil rechazado: ya hay un movimiento activo o un envío en curso.', 'warn');
      return { ok: false, reason: 'MOVIMIENTO_ACTIVO' };
    }
    this.candidateCommand = null;
    this.pulse = { endsAt: nowMs + this.pulseMs };
    const ok = await this.dispatch(command, false);
    if (!ok) this.pulse = null;
    return { ok, reason: ok ? null : 'FALLO_DE_ENVIO' };
  }

  /**
   * Desarma de inmediato y solicita STOP si hay un canal API disponible.
   * No habilita el rearmado automático.
   */
  async forceDisarm(reason = 'Desarme solicitado') {
    const needStop =
      !this.isLocalMode &&
      (this.state === SYSTEM_STATES.ARMADO ||
        this.state === SYSTEM_STATES.ENVIANDO ||
        this.activeMovement !== null ||
        this.pulse !== null);

    this.candidateCommand = null;
    this.pulse = null;
    this.requireNeutral = true;
    this.armBlocked = this.enableHeld;
    this.setState(this.isLocalMode ? SYSTEM_STATES.LOCAL : SYSTEM_STATES.DESARMADO, { reason });
    this.log(`Sistema desarmado: ${reason}`, 'warn');

    if (!needStop) return;
    if (this.connectivity.api) {
      await this.dispatch(this.catalogStop, true);
    } else {
      this.log('STOP no solicitado: canal API no disponible. Confía en el watchdog del hardware.', 'warn');
    }
  }

  /** Alias retrocompatible. */
  async disarmSystem(reason = 'Desarme solicitado') {
    return this.forceDisarm(reason);
  }

  log(message, tag = 'info') {
    if (typeof this.onLog === 'function') {
      this.onLog(message, tag);
    }
  }
}
