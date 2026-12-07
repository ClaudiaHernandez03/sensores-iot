/**
 * @file ui.js
 * @description Capa de vista del módulo sensorial IoT (Bootstrap 5 + DOM). NO contiene lógica de control:
 * solo pinta estados y reenvía acciones del usuario mediante handlers (DIP).
 *
 * Seguridad: todo texto dinámico (incluidos mensajes remotos del servidor y de WSS) se asigna con
 * `textContent`; nunca se usa `innerHTML`.
 *
 * El documento se inyecta (`document`) para poder probar la vista sin navegador.
 */

import { APP_CONFIG } from './config.js';

export const LEVEL_CLASS = Object.freeze({
  ok: 'text-bg-success',
  warn: 'text-bg-warning',
  error: 'text-bg-danger',
  unknown: 'text-bg-secondary',
  info: 'text-bg-primary'
});

export const FSM_LEVEL = Object.freeze({
  LOCAL: 'info',
  DESARMADO: 'unknown',
  ESPERANDO_NEUTRAL: 'warn',
  ARMADO: 'ok',
  ENVIANDO: 'ok',
  ERROR: 'error'
});

const LOG_TAG_CLASS = Object.freeze({
  info: 'log-info',
  success: 'log-success',
  warn: 'log-warn',
  error: 'log-error',
  stop: 'log-stop',
  ws: 'log-ws',
  sensor: 'log-sensor',
  http: 'log-http'
});

export function formatDeg(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)}°` : '—';
}

export function formatAccel(value) {
  return Number.isFinite(value) ? `${value.toFixed(2)} m/s²` : '—';
}

export function formatClock(date = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}.${p(date.getMilliseconds(), 3)}`;
}

export class UiManager {
  /**
   * @param {object} [options]
   * @param {Document} [options.document]
   * @param {number} [options.maxLogLines=200]
   * @param {() => Date} [options.now]
   */
  constructor({ document: doc = globalThis.document, maxLogLines = 200, now = () => new Date() } = {}) {
    this.doc = doc;
    this.maxLogLines = maxLogLines;
    this.now = now;
    this.handlers = {};
    this.cache = new Map();
  }

  el(id) {
    if (!this.cache.has(id)) {
      this.cache.set(id, this.doc?.getElementById ? this.doc.getElementById(id) : null);
    }
    return this.cache.get(id);
  }

  setText(id, text) {
    const node = this.el(id);
    if (node) node.textContent = String(text);
  }

  setBadge(id, level, text) {
    const node = this.el(id);
    if (!node) return;
    node.className = `badge ${LEVEL_CLASS[level] || LEVEL_CLASS.unknown}`;
    node.textContent = String(text);
  }

  // ------------------------------------------------------------ enlace de acciones

  /**
   * Registra los listeners de la interfaz y los conecta con los handlers de la aplicación.
   * @param {object} handlers
   */
  bind(handlers = {}) {
    this.handlers = handlers;
    const call = (name, ...args) => {
      if (typeof this.handlers[name] === 'function') this.handlers[name](...args);
    };

    this.el('btn-sensors')?.addEventListener('click', () => call('onToggleSensors'));
    this.el('btn-calibrate')?.addEventListener('click', () => call('onCalibrate'));
    this.el('chk-local')?.addEventListener('change', (e) => call('onModeChange', Boolean(e.target?.checked)));
    this.el('btn-stop')?.addEventListener('click', () => call('onStop', 'BOTON_DETENER'));

    for (const key of Object.keys(APP_CONFIG.MANUAL_CONTROLS)) {
      this.el(`btn-manual-${key}`)?.addEventListener('click', () => call('onManual', key));
    }

    // Habilitación mantenida: robusta en pantalla táctil móvil (no se suelta al inclinar/sacudir)
    const hold = this.el('btn-hold');
    if (hold) {
      let activePointerId = null;
      const hasCaptureApi = typeof hold.setPointerCapture === 'function';

      const press = (e) => {
        e?.preventDefault?.();
        if (activePointerId !== null && e?.pointerId !== undefined && e.pointerId !== activePointerId) {
          return;
        }
        activePointerId = e?.pointerId ?? 'mouse';
        try { hold.setPointerCapture?.(e?.pointerId); } catch { /* sin captura */ }
        call('onEnableHold', true);
      };

      const release = (e) => {
        if (activePointerId !== null && e?.pointerId !== undefined && e.pointerId !== activePointerId) {
          return;
        }
        activePointerId = null;
        call('onEnableHold', false);
      };

      hold.addEventListener('pointerdown', press);
      hold.addEventListener('pointerup', release);
      hold.addEventListener('pointercancel', release);
      hold.addEventListener('lostpointercapture', release);
      hold.addEventListener('touchstart', (e) => e?.preventDefault?.(), { passive: false });
      if (!hasCaptureApi) {
        hold.addEventListener('pointerleave', release);
      }
      hold.addEventListener('blur', () => {
        activePointerId = null;
        call('onEnableHold', false);
      });
      hold.addEventListener('contextmenu', (e) => e?.preventDefault?.());
      hold.addEventListener('keydown', (e) => {
        if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
          e.preventDefault?.();
          call('onEnableHold', true);
        }
      });
      hold.addEventListener('keyup', (e) => {
        if (e.key === ' ' || e.key === 'Enter') call('onEnableHold', false);
      });
    }

    // Simulador de escritorio (solo local; la app ignora entradas en modo red)
    const simChange = () => call('onSimulatorChange', {
      alpha: Number(this.el('sim-alpha')?.value ?? 0),
      beta: Number(this.el('sim-beta')?.value ?? 0),
      gamma: Number(this.el('sim-gamma')?.value ?? 0)
    });
    for (const id of ['sim-alpha', 'sim-beta', 'sim-gamma']) {
      this.el(id)?.addEventListener('input', simChange);
    }
    this.el('sim-shake-up')?.addEventListener('click', () => call('onSimulatedShake', 'UP'));
    this.el('sim-shake-down')?.addEventListener('click', () => call('onSimulatedShake', 'DOWN'));

    // Atajo de emergencia: Escape = DETENER
    this.doc?.addEventListener?.('keydown', (e) => {
      if (e.key === 'Escape') call('onStop', 'TECLA_ESCAPE');
    });
  }

  // ------------------------------------------------------------ estados

  setLocalMode(isLocal) {
    this.setBadge('ui-mode-badge', isLocal ? 'info' : 'warn', isLocal ? 'MODO LOCAL (simulación)' : 'MODO RED (conectado)');
    const chk = this.el('chk-local');
    if (chk) chk.checked = Boolean(isLocal);
    const sim = this.el('sim-panel');
    if (sim) sim.hidden = !isLocal;
    this.setText('ui-safety-note', isLocal
      ? 'Modo local: nada se envía a AWS. Los gestos solo se muestran.'
      : 'Modo red: mantén la habilitación en neutral para armar. Al soltar, el sistema se desarma.');
  }

  setFsm(state) {
    this.setBadge('ui-fsm-badge', FSM_LEVEL[state] || 'unknown', state);
    const hold = this.el('btn-hold');
    if (hold) hold.setAttribute('aria-pressed', state === 'ARMADO' || state === 'ENVIANDO' ? 'true' : 'false');
  }

  /**
   * @param {'api'|'wss'|'rds'|'sensors'} name
   * @param {'ok'|'warn'|'error'|'unknown'} level
   * @param {string} text
   */
  setIndicator(name, level, text) {
    this.setBadge(`ind-${name}`, level, text);
  }

  setSensorButton(active) {
    const btn = this.el('btn-sensors');
    if (!btn) return;
    btn.textContent = active ? 'Desactivar sensores' : 'Activar sensores';
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }

  setHold(held) {
    const btn = this.el('btn-hold');
    if (!btn) return;
    const isHeld = Boolean(held);
    btn.classList.toggle('is-held', isHeld);
    btn.setAttribute('aria-pressed', isHeld ? 'true' : 'false');
    btn.textContent = isHeld
      ? 'CONTROL HABILITADO (SUELTA PARA DETENER)'
      : 'MANTENER PARA HABILITAR CONTROL';
  }

  /**
   * Muestra los ejes en pausa (0.0°) cuando el botón de habilitación NO está presionado,
   * conservando visible el estado de calibración física y RAW para diagnóstico.
   */
  renderPausedReading(reading) {
    const raw = reading?.rawOrientation || null;
    const neu = reading?.neutralOrientation || null;

    this.setText('val-alpha', '0.0°');
    this.setText('val-beta', '0.0°');
    this.setText('val-gamma', '0.0°');
    this.setText('val-ax', '0.00 m/s²');
    this.setText('val-ay', '0.00 m/s²');
    this.setText('val-az', '0.00 m/s²');
    this.setText('val-vert', '0.00 m/s²');
    this.setText('val-rel-raw', 'En pausa (mantén habilitado)');

    if (reading?.isSimulated) {
      this.setText('val-raw-ori', 'Simulado (sin sensor físico)');
    } else if (raw && Number.isFinite(raw.alpha)) {
      this.setText('val-raw-ori', `${formatDeg(raw.alpha)} / ${formatDeg(raw.beta)} / ${formatDeg(raw.gamma)}`);
    }

    if (neu && Number.isFinite(neu.alpha)) {
      const tag = reading?.isSimulated ? ' (sim)' : '';
      this.setText('val-neutral-ori', `${formatDeg(neu.alpha)} / ${formatDeg(neu.beta)} / ${formatDeg(neu.gamma)}${tag}`);
    } else {
      this.setText('val-neutral-ori', 'Sin calibrar');
    }

    if (reading?.isCalibrated) {
      if (reading.isSimulated || reading.calibrationMode === 'SIMULATED') {
        this.setBadge('val-cal', 'info', 'Calibrado (simulado)');
      } else {
        this.setBadge('val-cal', 'ok', 'Calibrado (físico)');
      }
    }

    const phone = this.el('phone-body');
    if (phone) phone.style.transform = 'rotateX(0deg) rotateY(0deg) rotateZ(0deg)';
    const needle = this.el('compass-needle');
    if (needle) needle.setAttribute('transform', 'rotate(0 60 60)');

    const lamp = this.el('neutral-lamp');
    if (lamp) lamp.className = 'neutral-lamp is-nosignal';
    this.setText('neutral-text', 'Pausado (sin pulsar)');
    this.setBadge('val-axis', 'unknown', 'INHABILITADO');
    this.setText('val-gesture', 'MANTÉN PULSADO');
  }

  setCatalogInfo(text, level = 'unknown') {
    this.setBadge('catalog-info', level, text);
  }

  /**
   * Habilita/deshabilita los controles táctiles según disponibilidad en el catálogo y estado.
   * @param {Record<string, boolean>} availability clave de catálogo -> disponible
   * @param {boolean} enabled
   */
  setManualAvailability(availability = {}, enabled = true) {
    for (const key of Object.keys(APP_CONFIG.MANUAL_CONTROLS)) {
      const btn = this.el(`btn-manual-${key}`);
      if (!btn) continue;
      btn.disabled = !(enabled && availability[key] === true);
    }
  }

  setSimulatorVisible(visible) {
    const sim = this.el('sim-panel');
    if (sim) sim.hidden = !visible;
  }

  // ------------------------------------------------------------ lecturas

  renderReading(reading) {
    const o = reading?.orientation || {};
    const relRaw = reading?.relativeRaw || {};
    const raw = reading?.rawOrientation || null;
    const neu = reading?.neutralOrientation || null;
    const a = reading?.acceleration || {};

    this.setText('val-alpha', formatDeg(o.alpha));
    this.setText('val-beta', formatDeg(o.beta));
    this.setText('val-gamma', formatDeg(o.gamma));
    this.setText('val-ax', formatAccel(a.x));
    this.setText('val-ay', formatAccel(a.y));
    this.setText('val-az', formatAccel(a.z));
    this.setText('val-vert', formatAccel(a.worldVertical));

    if (reading?.isSimulated) {
      this.setText('val-raw-ori', 'Simulado (sin sensor físico)');
    } else if (raw && Number.isFinite(raw.alpha)) {
      this.setText('val-raw-ori', `${formatDeg(raw.alpha)} / ${formatDeg(raw.beta)} / ${formatDeg(raw.gamma)}`);
    } else {
      this.setText('val-raw-ori', 'Sin lectura física');
    }

    if (neu && Number.isFinite(neu.alpha)) {
      const tag = reading?.isSimulated ? ' (sim)' : '';
      this.setText('val-neutral-ori', `${formatDeg(neu.alpha)} / ${formatDeg(neu.beta)} / ${formatDeg(neu.gamma)}${tag}`);
    } else {
      this.setText('val-neutral-ori', 'Sin calibrar');
    }

    if (reading?.isCalibrated && Number.isFinite(relRaw.alpha)) {
      this.setText('val-rel-raw', `${formatDeg(relRaw.alpha)} / ${formatDeg(relRaw.beta)} / ${formatDeg(relRaw.gamma)}`);
    } else {
      this.setText('val-rel-raw', '—');
    }

    if (reading?.isCalibrated) {
      if (reading.isSimulated || reading.calibrationMode === 'SIMULATED') {
        this.setBadge('val-cal', 'info', 'Calibrado (simulado)');
      } else {
        this.setBadge('val-cal', 'ok', 'Calibrado (físico)');
      }
    } else {
      this.setBadge('val-cal', 'unknown', 'Sin calibrar');
    }

    const phone = this.el('phone-body');
    if (phone && reading?.isCalibrated && reading.hasSignal) {
      phone.style.transform = `rotateX(${(-o.beta).toFixed(1)}deg) rotateY(${o.gamma.toFixed(1)}deg) rotateZ(${(-o.alpha).toFixed(1)}deg)`;
    }
    const needle = this.el('compass-needle');
    if (needle && reading?.isCalibrated && Number.isFinite(o.alpha)) {
      needle.setAttribute('transform', `rotate(${(-o.alpha).toFixed(1)} 60 60)`);
    }
  }

  /**
   * @param {object} evaluation Resultado de `CommandController.resolveExclusiveEvaluation`
   */
  renderEvaluation(evaluation) {
    const lamp = this.el('neutral-lamp');
    if (lamp) {
      lamp.className = `neutral-lamp ${evaluation.isNeutral ? 'is-neutral' : evaluation.hasSignal ? 'is-active' : 'is-nosignal'}`;
    }
    let neutralText = 'Sin señal';
    if (evaluation.invalid) neutralText = 'Datos inválidos';
    else if (evaluation.hasSignal) neutralText = evaluation.isNeutral ? 'Neutral' : 'Fuera de neutral';
    this.setText('neutral-text', neutralText);
    this.setText('val-gesture', evaluation.gesture || '—');

    const axis = evaluation.dominantAxis || '—';
    const axisLevel = axis === 'CONFLICTO' || axis === 'INVALIDO'
      ? 'error'
      : (axis === 'NEUTRAL' ? 'ok' : (axis === 'SIN_SENAL' ? 'unknown' : 'info'));
    this.setBadge('val-axis', axisLevel, axis);
  }

  setCommand(text) {
    this.setText('val-command', text);
  }

  setRequest(text) {
    this.setText('val-request', text);
  }

  /** Resultado HTTP de la última solicitud (aceptación del backend, no movimiento físico). */
  setHttp(text, level = 'unknown') {
    this.setBadge('val-http', level, text);
  }

  setWsEvent(text) {
    this.setText('val-wss', text);
  }

  setWsCorrelation(text) {
    this.setText('val-wss-corr', text);
  }

  // ------------------------------------------------------------ consola

  log(message, tag = 'info') {
    const box = this.el('console-log');
    if (!box || !this.doc?.createElement) return;
    const line = this.doc.createElement('div');
    line.className = `log-line ${LOG_TAG_CLASS[tag] || LOG_TAG_CLASS.info}`;
    line.textContent = `${formatClock(this.now())} [${tag}] ${message}`;
    box.appendChild(line);
    while (box.childNodes.length > this.maxLogLines) {
      box.removeChild(box.firstChild);
    }
    box.scrollTop = box.scrollHeight;
  }
}
