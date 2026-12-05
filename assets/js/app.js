/**
 * @file app.js
 * @description Orquestador principal de la Práctica 5.2: Electrónica Sensorial para IoT.
 * Integra `config.js`, `api-client.js`, `ws-client.js`, `sensor-manager.js`,
 * `orientation-engine.js`, `shake-engine.js`, `command-controller.js` y `ui.js`.
 *
 * Reglas clave:
 * - Inicia siempre desarmado y en modo local.
 * - Consulta dinámicamente el catálogo real desde RDS (`GET /api/vehiculos/1/comandos`).
 * - Diferencia explícitamente: gesto, solicitud, aceptación HTTP y evento WSS.
 * - No atribuye movimiento ni detención física al resultado HTTP o evento WSS.
 * - No permite uso del simulador de escritorio en modo red.
 */

import {
  APP_CONFIG,
  extractCommandList,
  resolveCatalogFromRds,
  missingRequiredCommands
} from './config.js';
import { ApiClient } from './api-client.js';
import { WsClient, WS_STATES, classifyWsEvent, correlateWsEvent } from './ws-client.js';
import { CommandController, SYSTEM_STATES } from './command-controller.js';
import { SensorManager, SENSOR_STATUS } from './sensor-manager.js';
import { OrientationEngine } from './orientation-engine.js';
import { ShakeEngine } from './shake-engine.js';
import { UiManager } from './ui.js';

/**
 * Combina dos evaluaciones de sacudida cuando varias muestras llegan mientras el controlador
 * está ocupado: una sacudida DETECTADA no se pierde, pero la pérdida de señal o los datos
 * inválidos más recientes siempre prevalecen (seguridad).
 */
export function mergeShakeEval(previous, latest) {
  if (!previous) return latest;
  if (!latest.hasSignal || latest.invalid) return latest;
  return previous.detected ? previous : latest;
}

export class SensorIoTApp {
  /**
   * Permite inyectar dependencias para pruebas automatizadas (DIP).
   */
  constructor({
    apiClient = null,
    wsClient = null,
    sensorManager = null,
    orientationEngine = null,
    shakeEngine = null,
    ui = null,
    win = globalThis.window,
    doc = globalThis.document,
    nowMs = () => performance.now(),
    nowEpochMs = () => Date.now()
  } = {}) {
    this.win = win;
    this.doc = doc;
    this.nowMs = nowMs;
    this.nowEpochMs = nowEpochMs;

    this.catalog = APP_CONFIG.CATALOG;
    this.catalogReady = false;
    this.lastReading = null;
    this.lastRequest = null;
    this.healthTimerId = null;
    this.pulseTimerId = null;
    this._updating = false;
    this._pending = null;
    this._lastUiRenderAt = -Infinity;
    this._lastOrientationEval = null;
    this._lastShakeEval = null;

    this.ui = ui || new UiManager({ document: doc });

    this.orientationEngine = orientationEngine || new OrientationEngine({
      catalog: this.catalog,
      thresholds: APP_CONFIG.SENSOR_THRESHOLDS,
      hysteresisDeg: APP_CONFIG.SENSOR_THRESHOLDS.HYSTERESIS_DEG,
      signs: APP_CONFIG.SENSOR_SIGNS
    });

    this.shakeEngine = shakeEngine || new ShakeEngine({
      catalog: this.catalog,
      thresholds: APP_CONFIG.MOBILE_SHAKE_THRESHOLDS
    });

    this.apiClient = apiClient || new ApiClient({
      onLog: (msg, tag) => this.ui.log(msg, tag)
    });

    this.controller = new CommandController({
      onDispatchCommand: (cmd, isEmergency) => this._dispatchCommand(cmd, isEmergency),
      onStateChange: (state) => this._onFsmChange(state),
      onTelemetry: (evaluation) => this._onTelemetry(evaluation),
      onLog: (msg, tag) => this.ui.log(msg, tag),
      thresholds: {
        ...APP_CONFIG.SENSOR_THRESHOLDS,
        SHAKE_PULSE_MS: APP_CONFIG.MOBILE_SHAKE_THRESHOLDS.SHAKE_PULSE_MS
      },
      requireNeutralBetweenMoves: true
    });

    this.wsClient = wsClient || new WsClient({
      vehicleId: APP_CONFIG.VEHICLE_ID,
      onStateChange: (state, meta) => this._onWsStateChange(state, meta),
      onEvent: (event) => this._onWsEvent(event),
      onLog: (msg, tag) => this.ui.log(msg, tag)
    });

    this.sensorManager = sensorManager || new SensorManager({
      onReading: (reading) => this._onSensorReading(reading),
      onStatusChange: (status, meta) => this._onSensorStatusChange(status, meta),
      onScreenChange: () => this._onScreenOrientationChange(),
      onLog: (msg, tag) => this.ui.log(msg, tag)
    });

    this._boundVisibility = () => {
      if (this.doc?.hidden) {
        this.controller.handleVisibilityLoss('PANTALLA_OCULTA');
      }
    };
    this._boundPageHide = () => {
      this.controller.handleVisibilityLoss('PAGINA_OCULTA');
    };
  }

  /**
   * Inicializa la interfaz, listeners globales, conexión WSS y verificación inicial de API/RDS.
   */
  async init({ enablePolling = true } = {}) {
    this.ui.bind({
      onToggleSensors: () => this.toggleSensors(),
      onCalibrate: () => this.calibrate(),
      onModeChange: (isLocal) => this.setMode(isLocal),
      onEnableHold: (held) => this.setEnableHeld(held),
      onStop: (source) => this.triggerStop(source),
      onManual: (key) => this.triggerManualControl(key),
      onSimulatorChange: (angles) => this.handleSimulatorOrientation(angles),
      onSimulatedShake: (dir) => this.handleSimulatedShake(dir)
    });

    this.ui.setLocalMode(true);
    this.ui.setFsm(SYSTEM_STATES.LOCAL);
    this.ui.setIndicator('api', 'unknown', 'Sin verificar');
    this.ui.setIndicator('wss', 'unknown', 'Sin verificar');
    this.ui.setIndicator('rds', 'unknown', 'Sin verificar');
    this.ui.setIndicator('sensors', 'unknown', 'Inactivo');
    this._syncManualButtons();

    this.doc?.addEventListener?.('visibilitychange', this._boundVisibility);
    this.win?.addEventListener?.('pagehide', this._boundPageHide);

    this.ui.log('Aplicación 5.2 iniciada en MODO LOCAL y DESARMADA.', 'info');

    this.wsClient.connect();
    await this.refreshInfrastructure();

    if (enablePolling) {
      this.healthTimerId = setInterval(() => {
        this.checkApiHealth();
      }, APP_CONFIG.HEALTH_POLL_INTERVAL_MS);
    }
  }

  /** Limpieza de timers y listeners (útil en pruebas y cierre). */
  destroy() {
    if (this.healthTimerId) {
      clearInterval(this.healthTimerId);
      this.healthTimerId = null;
    }
    if (this.pulseTimerId) {
      clearTimeout(this.pulseTimerId);
      this.pulseTimerId = null;
    }
    this.doc?.removeEventListener?.('visibilitychange', this._boundVisibility);
    this.win?.removeEventListener?.('pagehide', this._boundPageHide);
    this.sensorManager.stop();
    this.wsClient.disconnect();
  }

  // ------------------------------------------------------------ Infraestructura REST y Catálogo RDS

  async refreshInfrastructure() {
    await this.checkApiHealth();
    await this.loadCatalogFromRds();
  }

  async checkApiHealth() {
    const res = await this.apiClient.checkHealth();
    if (res.ok) {
      this.ui.setIndicator('api', 'ok', `OK (${res.latencyMs} ms)`);
      await this.controller.setConnectivity({ api: true });
    } else {
      this.ui.setIndicator('api', 'error', res.status ? `HTTP ${res.status}` : 'Sin conexión');
      this.ui.log(`API /health falló: ${res.error || 'Error de red'}`, 'error');
      await this.controller.setConnectivity({ api: false });
    }
    return res.ok;
  }

  async loadCatalogFromRds() {
    const res = await this.apiClient.getCommands(APP_CONFIG.VEHICLE_ID);
    if (!res.ok) {
      this.catalogReady = false;
      this.ui.setIndicator('rds', 'error', res.status === 503 ? 'RDS no disponible (503)' : 'Sin verificar');
      this.ui.setCatalogInfo('Catálogo: no verificado en RDS', 'warn');
      this.ui.log(`No se pudo consultar catálogo RDS: ${res.error || 'Error'}`, 'warn');
      this._syncManualButtons();
      return false;
    }

    const list = extractCommandList(res.data);
    const resolved = resolveCatalogFromRds(list);
    const missing = missingRequiredCommands(resolved);

    this.catalog = resolved;
    this.orientationEngine.setCatalog(resolved);
    this.shakeEngine.setCatalog(resolved);
    this.controller.setCatalogStop(resolved.STOP);

    if (list.length === 0 || missing.length > 0) {
      this.catalogReady = false;
      this.ui.setIndicator('rds', 'warn', 'RDS parcial');
      this.ui.setCatalogInfo(`Catálogo incompleto (faltan: ${missing.join(', ')})`, 'warn');
      this.ui.log(`Catálogo RDS incompleto. Faltan comandos obligatorios: ${missing.join(', ')}`, 'warn');
    } else {
      this.catalogReady = true;
      this.ui.setIndicator('rds', 'ok', `Verificado (${list.length} cmd)`);
      this.ui.setCatalogInfo(`Catálogo RDS vigente (${list.length} activos)`, 'ok');
      this.ui.log(`Catálogo dinámico cargado desde RDS (${list.length} comandos).`, 'success');
    }

    this._syncManualButtons();
    return this.catalogReady;
  }

  // ------------------------------------------------------------ Sensores y Simulador Local

  async toggleSensors() {
    if (this.sensorManager.isActive) {
      this.sensorManager.stop();
      this.orientationEngine.reset();
      this.shakeEngine.reset();
      this._lastOrientationEval = null;
      this._lastShakeEval = null;
      await this.controller.forceDisarm('SENSORES_DESACTIVADOS');
      this.ui.setSensorButton(false);
      this.ui.setSimulatorVisible(this.controller.isLocalMode);
      this.ui.setBadge('val-cal', 'unknown', 'Sin calibrar');
      return false;
    }

    this.sensorManager.clearSimulation();
    const started = await this.sensorManager.start();
    this.ui.setSensorButton(started);
    if (started) {
      // Ocultar simulador de escritorio cuando hay sensores físicos activos para evitar toques accidentales
      this.ui.setSimulatorVisible(false);
      this.ui.setBadge('val-cal', 'warn', 'Falta calibrar neutral');
    }
    return started;
  }

  calibrate() {
    const ok = this.sensorManager.calibrateNeutral();
    if (ok) {
      this.orientationEngine.reset();
      this.shakeEngine.reset();
      this._lastOrientationEval = null;
      this._lastShakeEval = null;
      if (this.sensorManager.isSimulated) {
        this.ui.setBadge('val-cal', 'info', 'Calibrado (simulado)');
      } else {
        this.ui.setBadge('val-cal', 'ok', 'Calibrado (físico)');
      }
    }
    return ok;
  }

  async setMode(isLocal) {
    if (!isLocal && this.sensorManager.isSimulated) {
      this.sensorManager.clearSimulation();
      this.orientationEngine.reset();
      this.shakeEngine.reset();
      this._lastOrientationEval = null;
      this._lastShakeEval = null;
      this.ui.setBadge('val-cal', 'unknown', 'Sin calibrar');
      this.ui.log('Simulador de escritorio desactivado al pasar a Modo Red.', 'info');
    }
    await this.controller.setLocalMode(Boolean(isLocal));
    this.ui.setLocalMode(this.controller.isLocalMode);
    if (this.sensorManager.isActive) {
      this.ui.setSimulatorVisible(false);
    }
    this._syncManualButtons();
  }

  async setEnableHeld(held) {
    const isHeld = Boolean(held);
    if (isHeld) {
      if (!this.controller.isLocalMode) {
        if (!this.catalogReady) {
          this.ui.log('No se puede armar: el catálogo vigente de RDS no está verificado.', 'warn');
          this.ui.setHold(false);
          return false;
        }
        if (!this.sensorManager.isActive || this.sensorManager.isSimulated) {
          this.ui.log('No se puede armar: activa los sensores físicos del dispositivo.', 'warn');
          this.ui.setHold(false);
          return false;
        }
        if (!this.sensorManager.neutral || this.sensorManager.calibrationMode === 'SIMULATED') {
          this.ui.log('No se puede armar: realiza primero la calibración física neutral.', 'warn');
          this.ui.setHold(false);
          return false;
        }
      } else if (this.sensorManager.isActive && !this.sensorManager.neutral) {
        this.ui.log('Calibra primero la posición neutral antes de mantener habilitado.', 'warn');
        this.ui.setHold(false);
        return false;
      }
    }

    this.ui.setHold(isHeld);
    if (!isHeld) {
      this._clearPulseTimer();
      this.orientationEngine.reset();
      this.shakeEngine.reset();
      this._lastOrientationEval = null;
      this._lastShakeEval = null;
    }

    const result = await this.controller.setEnableHeld(isHeld);
    if (!isHeld) {
      this.ui.renderPausedReading(this.lastReading);
      this.ui.setCommand(this.controller.isLocalMode ? '[LOCAL] Detener (#0)' : 'Detenido (#0)');
    } else if (this.controller.isLocalMode) {
      this.ui.setFsm('LOCAL · HABILITADO');
    }
    if (!isHeld && this.controller.isLocalMode) {
      this.ui.setFsm(SYSTEM_STATES.LOCAL);
    }
    this._syncManualButtons();
    return result;
  }

  async triggerStop(source = 'BOTON_DETENER') {
    this._clearPulseTimer();
    this.ui.setHold(false);
    const ok = await this.controller.triggerEmergencyStop(source);
    this.ui.setCommand('Detener (0)');
    this._syncManualButtons();
    return ok;
  }

  async triggerManualControl(key) {
    const cmd = this.catalog?.[key];
    const now = this.nowMs();
    const res = await this.controller.requestManualCommand(cmd, now);
    if (res.ok && res.simulated) {
      this.ui.setCommand(`[LOCAL] ${cmd.nombre} (#${cmd.codigo})`);
      this.ui.setRequest('Simulación local (sin HTTP)');
      this.ui.setHttp('Modo local', 'info');
    } else if (res.ok) {
      this.ui.setCommand(`${cmd.nombre} (#${cmd.codigo})`);
      this._schedulePulseEnd();
    }
    this._syncManualButtons();
    return res;
  }

  handleSimulatorOrientation({ alpha = 0, beta = 0, gamma = 0 } = {}) {
    if (!this.controller.isLocalMode || this.sensorManager.isActive) {
      this.ui.log('Simulador bloqueado (modo red o sensores físicos activos).', 'warn');
      return;
    }
    this.sensorManager.injectSimulatedReading({ alpha, beta, gamma, ax: 0, ay: 0, az: 0 });
  }

  handleSimulatedShake(direction = 'UP') {
    if (!this.controller.isLocalMode || this.sensorManager.isActive) {
      this.ui.log('Simulador bloqueado (modo red o sensores físicos activos).', 'warn');
      return;
    }
    const shakeSign = this.shakeEngine?.thresholds?.SHAKE_SIGN ?? 1;
    const peak = (direction === 'DOWN' ? -8 : 8) * shakeSign;
    const base = this.sensorManager.lastRelativeRaw || { alpha: 0, beta: 0, gamma: 0 };
    const t0 = this.nowMs();
    this._evaluateAndFeed(
      { ...base },
      { x: 0, y: 0, z: peak, worldVertical: peak },
      t0
    );
    this._evaluateAndFeed(
      { ...base },
      { x: 0, y: 0, z: -peak, worldVertical: -peak },
      t0 + 150
    );
  }

  _evaluateAndFeed(orientation, acceleration, timestampMs) {
    const reading = {
      timestampMs,
      source: 'simulated',
      hasSignal: true,
      isCalibrated: true,
      isSimulated: true,
      calibrationMode: 'SIMULATED',
      orientation,
      relativeRaw: orientation,
      rawOrientation: null,
      acceleration
    };
    this._onSensorReading(reading);
  }

  // ------------------------------------------------------------ Callbacks internos

  _onSensorReading(reading) {
    this.lastReading = reading;
    const now = reading.timestampMs ?? this.nowMs();

    // REGLA CRÍTICA DE HOMBRE MUERTO:
    // Si es lectura de sensores físicos (no simulador de escritorio) y NO se mantiene presionado
    // el botón de habilitación (`enableHeld === false`), NO se lee ni activa ningún eje ni comando.
    if (!reading.isSimulated && !this.controller.enableHeld) {
      this.orientationEngine.reset();
      this.shakeEngine.reset();
      this._lastOrientationEval = null;
      this._lastShakeEval = null;
      if (now - this._lastUiRenderAt >= 80) {
        this._lastUiRenderAt = now;
        this.ui.renderPausedReading(reading);
        this.ui.setCommand(this.controller.isLocalMode ? '[LOCAL] Detener (#0)' : 'Detenido (#0)');
      }
      return Promise.resolve();
    }

    // En sensores reales (~60-120 Hz), limitar el repintado DOM a ~16 Hz (60 ms) para fluidez móvil
    if (reading.isSimulated || now - this._lastUiRenderAt >= 60) {
      this._lastUiRenderAt = now;
      this.ui.renderReading(reading);
    }

    const usable = Boolean(reading.hasSignal && reading.isCalibrated);
    const source = reading.source; // 'orientation' | 'motion' | 'stale' | 'simulated' | undefined

    let oEval;
    if (source === 'motion' && this._lastOrientationEval && usable) {
      oEval = this._lastOrientationEval;
    } else {
      oEval = this.orientationEngine.evaluate({
        orientation: reading.orientation,
        hasSignal: usable
      });
      this._lastOrientationEval = oEval;
    }

    let sEval;
    if (source === 'orientation' && usable) {
      // No re-alimentar aceleración vieja al motor de sacudidas en eventos puros de orientación
      sEval = this._lastShakeEval
        ? { ...this._lastShakeEval, hasSignal: true, detected: false, activeCommand: null }
        : { hasSignal: true, invalid: false, recognizing: false, detected: false, activeCommand: null };
    } else {
      sEval = this.shakeEngine.evaluate({
        acceleration: reading.acceleration,
        hasSignal: usable,
        nowMs: now,
        rotationRateDegS: reading.rotationRateDegS
      });
      this._lastShakeEval = sEval;
    }

    return this._enqueueUpdate({ orientation: oEval, shake: sEval }, now);
  }

  /**
   * Serializa `controller.update`: los sensores emiten ~120 muestras/s y una solicitud HTTP tarda
   * decenas de ms; sin serializar, varias actualizaciones concurrentes duplicaban DETENER/movimientos.
   * Mientras hay una en curso solo se conserva la más reciente (la sacudida detectada no se pierde).
   */
  _enqueueUpdate(inputs, timestampMs) {
    return new Promise((resolve) => {
      if (this._updating) {
        const prev = this._pending;
        this._pending = {
          orientation: inputs.orientation,
          shake: prev ? mergeShakeEval(prev.shake, inputs.shake) : inputs.shake,
          ts: timestampMs,
          resolvers: prev ? [...prev.resolvers, resolve] : [resolve]
        };
        return;
      }
      this._runUpdate({ ...inputs, ts: timestampMs, resolvers: [resolve] });
    });
  }

  async _runUpdate(job) {
    this._updating = true;
    try {
      await this.controller.update({ orientation: job.orientation, shake: job.shake }, job.ts);
      if (this.controller.pulse || this.controller._localPulse) {
        this._schedulePulseEnd();
      }
    } catch (err) {
      this.ui.log(`Error en el ciclo de control: ${err?.message || err}`, 'error');
    } finally {
      this._updating = false;
      for (const done of job.resolvers) done();
      const next = this._pending;
      this._pending = null;
      if (next) this._runUpdate(next);
    }
  }

  _onSensorStatusChange(status, meta = {}) {
    const map = {
      [SENSOR_STATUS.IDLE]: ['unknown', 'Inactivo'],
      [SENSOR_STATUS.REQUESTING]: ['warn', 'Solicitando permiso'],
      [SENSOR_STATUS.ACTIVE]: ['ok', 'Activos'],
      [SENSOR_STATUS.DENIED]: ['error', 'Permiso denegado'],
      [SENSOR_STATUS.UNAVAILABLE]: ['warn', 'No disponible'],
      [SENSOR_STATUS.ERROR]: ['error', meta?.error || 'Error']
    };
    const [level, text] = map[status] || ['unknown', status];
    this.ui.setIndicator('sensors', level, text);
    this.ui.setSensorButton(status === SENSOR_STATUS.ACTIVE);
  }

  async _onScreenOrientationChange() {
    this.orientationEngine.reset();
    this.shakeEngine.reset();
    this._lastOrientationEval = null;
    this._lastShakeEval = null;
    await this.controller.forceDisarm('CAMBIO_ORIENTACION_PANTALLA');
    this.ui.setText('val-cal', 'Recalibrar');
  }

  _onFsmChange(state) {
    this.ui.setFsm(state);
    this._syncManualButtons();
  }

  _onTelemetry(evaluation) {
    this.ui.renderEvaluation(evaluation);
    if (this.controller.isLocalMode) {
      const cmd = evaluation.localCommand ?? null;
      this.ui.setCommand(cmd ? `[LOCAL] ${cmd.nombre} (#${cmd.codigo})` : '[LOCAL] Detener (#0)');
    } else if (this.controller.activeMovement) {
      const m = this.controller.activeMovement;
      this.ui.setCommand(`${m.nombre} (#${m.codigo})`);
    } else {
      this.ui.setCommand('Detenido (#0)');
    }
  }

  // ------------------------------------------------------------ Despacho REST

  async _dispatchCommand(command, isEmergency) {
    const isStop = !command || command.codigo === 0;
    const sentAtEpochMs = this.nowEpochMs();

    if (isStop) {
      // No se aborta la solicitud previa: cancelarla en el cliente no garantiza cancelarla en el
      // servidor y provocaba fallos espurios. El controlador reenvía STOP si hace falta.
      this.ui.setRequest(`POST ${APP_CONFIG.ENDPOINTS.VEHICULO_DETENER(APP_CONFIG.VEHICLE_ID)}`);
      this.ui.setHttp('Enviando DETENER...', 'warn');

      this.lastRequest = {
        codigo: 0,
        origen: APP_CONFIG.COMMAND_ORIGIN,
        sentAtEpochMs
      };

      const res = await this.apiClient.stopVehicle(APP_CONFIG.VEHICLE_ID);
      if (res.ok) {
        this.ui.setHttp(`HTTP ${res.status} Aceptado (${res.latencyMs} ms)`, 'ok');
        this.ui.log(`DETENER aceptado por API (HTTP ${res.status}, ${res.latencyMs} ms). No implica confirmación física.`, 'stop');
        return true;
      }
      this.ui.setHttp(`Error DETENER (${res.status || 'red'})`, 'error');
      this.ui.log(`Fallo en DETENER: ${res.error || 'Error HTTP'}`, 'error');
      return false;
    }

    if (command.disponible === false || !command.id_comando) {
      this.ui.setHttp('Comando no disponible', 'error');
      this.ui.log(`Comando ${command.nombre} no disponible en catálogo RDS.`, 'error');
      return false;
    }

    this.ui.setRequest(`POST ${APP_CONFIG.ENDPOINTS.MOVIMIENTOS} (id:${command.id_comando}, cod:${command.codigo})`);
    this.ui.setHttp('Enviando...', 'warn');

    this.lastRequest = {
      codigo: command.codigo,
      id_comando: command.id_comando,
      origen: APP_CONFIG.COMMAND_ORIGIN,
      sentAtEpochMs
    };

    const res = await this.apiClient.sendMovement(command.id_comando, APP_CONFIG.VEHICLE_ID);
    if (res.ok) {
      this.ui.setHttp(`HTTP ${res.status} Aceptado (${res.latencyMs} ms)`, 'ok');
      this.ui.log(`Movimiento ${command.nombre} aceptado por API (HTTP ${res.status}, ${res.latencyMs} ms).`, 'http');
      return true;
    }

    this.ui.setHttp(`Error HTTP ${res.status || 'red'}`, 'error');
    this.ui.log(`Error HTTP enviando ${command.nombre}: ${res.error || 'Error'}`, 'error');
    return false;
  }

  // ------------------------------------------------------------ Eventos WebSocket

  async _onWsStateChange(state) {
    if (state === WS_STATES.ONLINE) {
      this.ui.setIndicator('wss', 'ok', 'Conectado');
      await this.controller.setConnectivity({ ws: true });
    } else if (state === WS_STATES.CONNECTING) {
      this.ui.setIndicator('wss', 'warn', 'Conectando...');
    } else {
      this.ui.setIndicator('wss', 'error', 'Desconectado');
      await this.controller.setConnectivity({ ws: false });
    }
    this._syncManualButtons();
  }

  _onWsEvent(event) {
    const check = classifyWsEvent(event, APP_CONFIG.VEHICLE_ID);
    if (!check.accepted) {
      this.ui.log(`Evento WSS ignorado (${check.reason}).`, 'ws');
      return;
    }

    const label = [
      check.type,
      event.comando ? `cmd=${event.comando}` : null,
      event.codigo !== undefined ? `cod=${event.codigo}` : null,
      event.orden_id !== undefined ? `orden=${event.orden_id}` : null,
      event.timestamp ? `t=${event.timestamp}` : null
    ].filter(Boolean).join(' · ');

    this.ui.setWsEvent(label);

    const corr = correlateWsEvent(event, this.lastRequest);
    if (corr.correlated) {
      const deltaTxt = corr.deltaMs !== null ? ` · Δt=${corr.deltaMs} ms` : '';
      this.ui.setWsCorrelation(`Correlacionado (${corr.matchedBy.join(', ')}${deltaTxt})`);
    } else if (check.type === 'movimiento_individual' || check.type === 'detener') {
      this.ui.setWsCorrelation('Evento externo o sin solicitud local previa');
    }
  }

  // ------------------------------------------------------------ Utilidades internas

  _syncManualButtons() {
    const availability = {};
    for (const key of Object.keys(APP_CONFIG.MANUAL_CONTROLS)) {
      availability[key] = this.controller.isLocalMode
        ? true
        : Boolean(this.catalog?.[key] && this.catalog[key].disponible !== false);
    }
    const enabled = this.controller.isLocalMode || this.controller.state === SYSTEM_STATES.ARMADO;
    this.ui.setManualAvailability(availability, enabled);
  }

  _schedulePulseEnd() {
    this._clearPulseTimer();
    const activePulse = this.controller.pulse || this.controller._localPulse;
    const endsAt = activePulse?.endsAt;
    if (!endsAt) return;
    const delay = Math.max(10, Math.ceil(endsAt - this.nowMs()) + 15);
    this.pulseTimerId = setTimeout(() => {
      this.pulseTimerId = null;
      if (!this.controller.pulse && !this.controller._localPulse) return;
      const reading = this.lastReading || {
        timestampMs: this.nowMs(),
        source: 'orientation',
        hasSignal: true,
        isCalibrated: true,
        isSimulated: false,
        calibrationMode: 'PHYSICAL',
        orientation: { alpha: 0, beta: 0, gamma: 0 },
        acceleration: { x: 0, y: 0, z: 0, worldVertical: 0 }
      };
      this._onSensorReading({
        ...reading,
        timestampMs: this.nowMs(),
        acceleration: { x: 0, y: 0, z: 0, worldVertical: 0 }
      });
    }, delay);
  }

  _clearPulseTimer() {
    if (this.pulseTimerId) {
      clearTimeout(this.pulseTimerId);
      this.pulseTimerId = null;
    }
  }
}

export function createApp(deps = {}) {
  return new SensorIoTApp(deps);
}

// Autoarranque seguro únicamente en navegador
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !globalThis.__DISABLE_AUTO_BOOT__) {
  const boot = () => {
    const app = createApp();
    window.__IOT_SENSOR_APP__ = app;
    app.init();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
