/**
 * Pruebas de integración de sensores, red y UI (node:test, sin dependencias).
 * Ejecutar: node --test assets/tests/sensor-integration.test.mjs
 * Cubre: catálogo dinámico RDS, controles táctiles, errores de API, eventos WSS,
 * estados de interfaz (textContent/XSS), permisos denegados, datos nulos/atrasados,
 * cambio de orientación de pantalla, pérdida/recuperación de conexión y flujo completo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.__DISABLE_AUTO_BOOT__ = true;

import {
  APP_CONFIG,
  extractCommandList,
  resolveCatalogFromRds,
  missingRequiredCommands
} from '../js/config.js';
import { WS_STATES, classifyWsEvent, correlateWsEvent } from '../js/ws-client.js';
import { SensorManager, SENSOR_STATUS } from '../js/sensor-manager.js';
import { SYSTEM_STATES } from '../js/command-controller.js';
import { UiManager } from '../js/ui.js';
import { createApp } from '../js/app.js';

/* ============================ FAKES LIGEROS ============================ */

function makeFakeElement(id = '') {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const el = {
    id,
    textContent: '',
    checked: false,
    disabled: false,
    hidden: false,
    value: '0',
    scrollTop: 0,
    scrollHeight: 0,
    style: {},
    childNodes: [],
    get firstChild() { return this.childNodes[0] || null; },
    get className() { return Array.from(classes).join(' '); },
    set className(v) {
      classes.clear();
      for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c);
    },
    classList: {
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) classes.add(name);
        else classes.delete(name);
      },
      contains(name) { return classes.has(name); }
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    appendChild(child) { this.childNodes.push(child); return child; },
    removeChild(child) {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) this.childNodes.splice(i, 1);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    emit(type, evt = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(evt);
    }
  };
  return el;
}

function makeFakeDocument() {
  const elements = new Map();
  const docListeners = new Map();
  const ids = [
    'ind-api', 'ind-wss', 'ind-rds', 'ind-sensors',
    'ui-mode-badge', 'ui-fsm-badge', 'ui-safety-note', 'catalog-info',
    'chk-local', 'btn-sensors', 'btn-calibrate', 'btn-hold', 'btn-stop',
    'btn-manual-SPEED', 'btn-manual-SOUND', 'btn-manual-DEMO', 'btn-manual-LIGHT',
    'sim-panel', 'sim-alpha', 'sim-beta', 'sim-gamma', 'sim-shake-up', 'sim-shake-down',
    'phone-body', 'compass-needle', 'neutral-lamp', 'neutral-text',
    'val-alpha', 'val-beta', 'val-gamma', 'val-ax', 'val-ay', 'val-az', 'val-vert', 'val-cal',
    'val-raw-ori', 'val-neutral-ori', 'val-rel-raw', 'val-axis',
    'val-gesture', 'val-command', 'val-request', 'val-http', 'val-wss', 'val-wss-corr',
    'console-log'
  ];
  for (const id of ids) elements.set(id, makeFakeElement(id));

  return {
    hidden: false,
    elements,
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return makeFakeElement(tag); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    emit(type, evt = {}) {
      for (const fn of [...(docListeners.get(type) || [])]) fn(evt);
    }
  };
}

function makeRdsCatalogPayload(offset = 100) {
  return {
    resultados: [
      { id_comando: offset + 1, codigo: 1, nombre: 'Mover brazo arriba', activo: 1 },
      { id_comando: offset + 2, codigo: 2, nombre: 'Girar izquierda', activo: 1 },
      { id_comando: offset + 3, codigo: 3, nombre: 'Mover brazo abajo', activo: 1 },
      { id_comando: offset + 4, codigo: 4, nombre: 'Girar derecha', activo: 1 },
      { id_comando: offset + 5, codigo: 5, nombre: 'Velocidad', activo: 1 },
      { id_comando: offset + 6, codigo: 6, nombre: 'Sonido', activo: 1 },
      { id_comando: offset + 7, codigo: 7, nombre: 'Demo', activo: 1 },
      { id_comando: offset + 8, codigo: 8, nombre: 'Luz', activo: 1 },
      { id_comando: offset + 9, codigo: 9, nombre: 'Avanzar', activo: 1 },
      { id_comando: offset + 10, codigo: 10, nombre: 'Girar torre izquierda', activo: 1 },
      { id_comando: offset + 11, codigo: 11, nombre: 'Retroceder', activo: 1 },
      { id_comando: offset + 12, codigo: 12, nombre: 'Girar torre derecha', activo: 1 }
    ]
  };
}

function makeFakeApi({
  healthOk = true,
  catalogRes = null,
  moveHandler = null,
  stopHandler = null
} = {}) {
  const calls = [];
  let aborted = 0;
  return {
    calls,
    get aborted() { return aborted; },
    async checkHealth() {
      calls.push({ method: 'GET', path: '/health' });
      return healthOk
        ? { ok: true, status: 200, data: { ok: true }, latencyMs: 12 }
        : { ok: false, status: 0, error: 'Fallo de red', latencyMs: 5 };
    },
    async getCommands(vehicleId) {
      calls.push({ method: 'GET', path: `/api/vehiculos/${vehicleId}/comandos` });
      return catalogRes || { ok: true, status: 200, data: makeRdsCatalogPayload(100), latencyMs: 18 };
    },
    async sendMovement(commandId, vehicleId) {
      calls.push({ method: 'POST', path: '/api/movimientos', commandId, vehicleId });
      if (moveHandler) return moveHandler(commandId, vehicleId);
      return { ok: true, status: 201, data: { ok: true }, latencyMs: 25 };
    },
    async stopVehicle(vehicleId) {
      calls.push({ method: 'POST', path: `/api/vehiculos/${vehicleId}/detener`, vehicleId });
      if (stopHandler) return stopHandler(vehicleId);
      return { ok: true, status: 200, data: { ok: true }, latencyMs: 15 };
    },
    abortPending() { aborted += 1; }
  };
}

function makeFakeWs() {
  let stateCb = null;
  let eventCb = null;
  return {
    connected: false,
    attach(onStateChange, onEvent) {
      stateCb = onStateChange;
      eventCb = onEvent;
    },
    connect() { this.connected = true; },
    disconnect() { this.connected = false; },
    async emitState(state) { if (stateCb) await stateCb(state); },
    emitEvent(evt) { if (eventCb) eventCb(evt); }
  };
}

function makeFakeSensorManager() {
  const sm = {
    isActive: false,
    isSimulated: false,
    neutral: null,
    lastRawOrientation: null,
    onReading: null,
    onStatusChange: null,
    onScreenChange: null,
    async start() {
      this.isActive = true;
      this.isSimulated = false;
      this.onStatusChange?.(SENSOR_STATUS.ACTIVE);
      return true;
    },
    stop() {
      this.isActive = false;
      this.isSimulated = false;
      this.onStatusChange?.(SENSOR_STATUS.IDLE);
    },
    calibrateNeutral() {
      this.neutral = { alpha: 0, beta: 0, gamma: 0 };
      return true;
    },
    clearSimulation() {
      this.isSimulated = false;
      this.neutral = null;
    },
    injectSimulatedReading({ alpha = 0, beta = 0, gamma = 0, ax = 0, ay = 0, az = 0 } = {}) {
      this.isSimulated = true;
      this.lastRawOrientation = { alpha, beta, gamma };
      this.onReading?.({
        timestampMs: 1000,
        hasSignal: true,
        isCalibrated: true,
        isSimulated: true,
        orientation: { alpha, beta, gamma },
        acceleration: { x: ax, y: ay, z: az, worldVertical: az }
      });
    },
    async emitRealReading(timestampMs, { alpha = 0, beta = 0, gamma = 0, az = 0, hasSignal = true } = {}) {
      await this.onReading?.({
        timestampMs,
        hasSignal,
        isCalibrated: Boolean(this.neutral),
        isSimulated: false,
        orientation: { alpha, beta, gamma },
        acceleration: { x: 0, y: 0, z: az, worldVertical: az }
      });
    },
    async emitScreenChange() {
      this.neutral = null;
      await this.onScreenChange?.({ angle: 90, hadNeutral: true });
    }
  };
  return sm;
}

async function setupApp(opts = {}) {
  const doc = makeFakeDocument();
  const win = makeFakeElement('window');
  const api = opts.api || makeFakeApi();
  const ws = makeFakeWs();
  const sm = opts.sm || makeFakeSensorManager();
  let fakeNow = 1000;
  let fakeEpoch = 1700000000000;

  const app = createApp({
    apiClient: api,
    wsClient: ws,
    sensorManager: sm,
    ui: new UiManager({ document: doc, now: () => new Date(fakeEpoch) }),
    win,
    doc,
    nowMs: () => fakeNow,
    nowEpochMs: () => fakeEpoch
  });

  // Conectar callbacks de los mocks a la instancia de app
  ws.attach(
    (s) => app._onWsStateChange(s),
    (e) => app._onWsEvent(e)
  );
  sm.onReading = (r) => app._onSensorReading(r);
  sm.onStatusChange = (s, m) => app._onSensorStatusChange(s, m);
  sm.onScreenChange = () => app._onScreenOrientationChange();

  await app.init({ enablePolling: false });
  return {
    app, doc, win, api, ws, sm,
    setNow: (v) => { fakeNow = v; },
    setEpoch: (v) => { fakeEpoch = v; }
  };
}

/* ============================ CATÁLOGO DINÁMICO ============================ */

test('CAT-01 extractCommandList soporta { resultados: [...] } de FastAPI y arreglo directo', () => {
  const payload = makeRdsCatalogPayload(200);
  assert.equal(extractCommandList(payload).length, 12);
  assert.equal(extractCommandList(payload.resultados).length, 12);
  assert.deepEqual(extractCommandList(null), []);
});

test('CAT-02 resolveCatalogFromRds usa id_comando dinámico, ignora inactivos y marca faltantes', () => {
  const list = [
    { id_comando: 509, codigo: 9, nombre: 'Avanzar RDS', activo: 1 },
    { id_comando: 511, codigo: 11, nombre: 'Retroceder', activo: 0 } // inactivo
  ];
  const resolved = resolveCatalogFromRds(list);
  assert.equal(resolved.FORWARD.id_comando, 509);
  assert.equal(resolved.FORWARD.disponible, true);
  assert.equal(resolved.BACKWARD.disponible, false);
  assert.equal(resolved.STOP.disponible, true);
  assert.ok(missingRequiredCommands(resolved).includes('BACKWARD'));
});

/* ============================ EVENTOS WSS ============================ */

test('WSS-01 classifyWsEvent filtra por tipo reconocido e id_vehiculo', () => {
  assert.equal(classifyWsEvent({ tipo: 'movimiento_individual', id_vehiculo: 1 }, 1).accepted, true);
  assert.equal(classifyWsEvent({ tipo: 'movimiento_individual', id_vehiculo: 2 }, 1).reason, 'OTRO_VEHICULO');
  assert.equal(classifyWsEvent({ tipo: 'desconocido', id_vehiculo: 1 }, 1).reason, 'TIPO_NO_RECONOCIDO');
  assert.equal(classifyWsEvent(null, 1).reason, 'FORMATO_INVALIDO');
});

test('WSS-02 correlateWsEvent correlaciona por código, id_comando, origen y hora', () => {
  const req = {
    codigo: 9,
    id_comando: 109,
    origen: APP_CONFIG.COMMAND_ORIGIN,
    sentAtEpochMs: Date.parse('2026-11-30T20:00:00.000Z')
  };
  const evt = {
    tipo: 'movimiento_individual',
    id_vehiculo: 1,
    id_comando: 109,
    codigo: 9,
    origen: APP_CONFIG.COMMAND_ORIGIN,
    timestamp: '2026-11-30T20:00:00.120Z'
  };
  const corr = correlateWsEvent(evt, req);
  assert.equal(corr.correlated, true);
  assert.deepEqual(corr.matchedBy, ['codigo', 'id_comando', 'origen', 'hora']);
  assert.equal(corr.deltaMs, 120);

  // Otro origen no correlaciona
  assert.equal(correlateWsEvent({ ...evt, origen: 'OTRA_APP' }, req).correlated, false);
});

/* ============================ SENSOR MANAGER (PERMISOS / NULOS / ATRASADOS / PANTALLA) ============================ */

test('SM-01 permisos denegados en iOS => estado PERMISO_DENEGADO y start() devuelve false', async () => {
  const origWin = globalThis.window;
  const origOrient = globalThis.DeviceOrientationEvent;
  const origMotion = globalThis.DeviceMotionEvent;

  globalThis.window = { isSecureContext: true, location: { hostname: 'example.github.io' }, DeviceOrientationEvent: {}, DeviceMotionEvent: {} };
  globalThis.DeviceOrientationEvent = { requestPermission: async () => 'denied' };
  globalThis.DeviceMotionEvent = { requestPermission: async () => 'granted' };

  try {
    const statuses = [];
    const sm = new SensorManager({ onStatusChange: (s) => statuses.push(s) });
    const ok = await sm.start();
    assert.equal(ok, false);
    assert.equal(sm.status, SENSOR_STATUS.DENIED);
    assert.ok(statuses.includes(SENSOR_STATUS.DENIED));
  } finally {
    globalThis.window = origWin;
    globalThis.DeviceOrientationEvent = origOrient;
    globalThis.DeviceMotionEvent = origMotion;
  }
});

test('SM-02 contexto no HTTPS => estado NO_DISPONIBLE', async () => {
  const origWin = globalThis.window;
  globalThis.window = { isSecureContext: false, location: { hostname: '192.168.1.50' } };
  try {
    const sm = new SensorManager();
    const ok = await sm.start();
    assert.equal(ok, false);
    assert.equal(sm.status, SENSOR_STATUS.UNAVAILABLE);
  } finally {
    globalThis.window = origWin;
  }
});

test('SM-03 datos nulos no refrescan frescura; datos atrasados reportan hasSignal=false', () => {
  const readings = [];
  const sm = new SensorManager({ onReading: (r) => readings.push(r) });
  sm.isActive = true;
  sm.neutral = { alpha: 0, beta: 0, gamma: 0 };

  const oldTs = performance.now() - (APP_CONFIG.SENSOR_LOSS_TIMEOUT_MS + 200);
  sm.lastOrientationAt = oldTs;
  sm.lastMotionAt = oldTs;

  // Lectura nula no debe refrescar timestamps ni emitir
  sm._handleOrientation({ alpha: null, beta: null, gamma: null });
  sm._handleMotion({ acceleration: { x: null, y: null, z: null } });
  assert.equal(readings.length, 0);

  // _checkStaleData detecta atraso y emite hasSignal=false
  sm._checkStaleData();
  assert.equal(readings.length, 1);
  assert.equal(readings[0].hasSignal, false);
});

test('SM-04 cambio de orientación de pantalla descarta calibración y notifica callback', () => {
  let screenCalled = false;
  const sm = new SensorManager({ onScreenChange: () => { screenCalled = true; } });
  sm.isActive = true;
  sm.neutral = { alpha: 10, beta: 20, gamma: 0 };

  sm._handleScreenChange();
  assert.equal(screenCalled, true);
  assert.equal(sm.neutral, null);
});

/* ============================ INTEGRACIÓN APP + UI + REST + WSS ============================ */

test('INT-01 inicia desarmada y en modo local; UI refleja indicadores reales sin inventar estados', async () => {
  const { app, doc } = await setupApp();
  assert.equal(app.controller.state, SYSTEM_STATES.LOCAL);
  assert.equal(app.controller.isLocalMode, true);
  assert.equal(doc.getElementById('ui-fsm-badge').textContent, 'LOCAL');
  assert.equal(doc.getElementById('ind-api').textContent.startsWith('OK'), true);
  assert.equal(doc.getElementById('ind-rds').textContent.startsWith('Verificado'), true);
  assert.equal(doc.getElementById('ind-wss').textContent, 'Sin verificar');
  assert.equal(doc.getElementById('sim-panel').hidden, false);
  app.destroy();
});

test('INT-02 fallo RDS (HTTP 503): ind-rds muestra error y bloquea armado en modo red', async () => {
  const api = makeFakeApi({
    catalogRes: { ok: false, status: 503, error: 'Amazon RDS no disponible', latencyMs: 40 }
  });
  const { app, doc, ws, sm } = await setupApp({ api });
  await ws.emitState(WS_STATES.ONLINE);
  await app.toggleSensors();
  app.calibrate();
  await app.setMode(false);

  assert.equal(doc.getElementById('ind-rds').textContent, 'RDS no disponible (503)');
  const armed = await app.setEnableHeld(true);
  assert.equal(armed, false);
  assert.equal(app.controller.state, SYSTEM_STATES.DESARMADO);
  assert.equal(sm.isActive, true);
  app.destroy();
});

test('INT-03 flujo completo: catálogo dinámico RDS -> armado -> beta adelante -> POST id_comando 109 -> WSS -> soltar -> DETENER', async () => {
  const { app, doc, api, ws, sm, setEpoch } = await setupApp();
  await ws.emitState(WS_STATES.ONLINE);
  await app.toggleSensors();
  app.calibrate();
  await app.setMode(false);
  assert.equal(doc.getElementById('sim-panel').hidden, true);

  // Armar con habilitación mantenida y lectura neutral
  assert.equal(await app.setEnableHeld(true), true);
  await sm.emitRealReading(1000, { alpha: 0, beta: 0, gamma: 0 });
  assert.equal(app.controller.state, SYSTEM_STATES.ARMADO);

  // Beta negativo (SENSOR_SIGNS.beta = -1) => AVANZAR (id_comando dinámico 109)
  setEpoch(Date.parse('2026-11-30T20:10:00.000Z'));
  await sm.emitRealReading(1100, { beta: -20 });
  await sm.emitRealReading(1360, { beta: -20 });

  const moveCalls = api.calls.filter((c) => c.path === '/api/movimientos');
  assert.equal(moveCalls.length, 1);
  assert.equal(moveCalls[0].commandId, 109);
  assert.equal(doc.getElementById('val-http').textContent.includes('HTTP 201 Aceptado'), true);

  // Evento WSS correlacionado
  ws.emitEvent({
    tipo: 'movimiento_individual',
    id_vehiculo: 1,
    id_comando: 109,
    comando: 'Avanzar',
    codigo: 9,
    orden_id: 500,
    origen: APP_CONFIG.COMMAND_ORIGIN,
    timestamp: '2026-11-30T20:10:00.090Z'
  });
  assert.equal(doc.getElementById('val-wss').textContent.includes('orden=500'), true);
  assert.equal(doc.getElementById('val-wss-corr').textContent.includes('Correlacionado'), true);

  // Soltar habilitación => desarma y envía DETENER
  await app.setEnableHeld(false);
  const stopCalls = api.calls.filter((c) => c.path === '/api/vehiculos/1/detener');
  assert.equal(stopCalls.length, 1);
  assert.equal(app.controller.state, SYSTEM_STATES.DESARMADO);
  app.destroy();
});

test('INT-04 controles táctiles: simulados en LOCAL; en RED exigen ARMADO y usan id_comando dinámico', async () => {
  const { app, api, ws, sm } = await setupApp();

  // En modo local: simula sin llamar a la API
  const localRes = await app.triggerManualControl('LIGHT');
  assert.equal(localRes.ok, true);
  assert.equal(localRes.simulated, true);
  assert.equal(api.calls.filter((c) => c.method === 'POST').length, 0);

  // En modo red desarmado: rechazado
  await ws.emitState(WS_STATES.ONLINE);
  await app.toggleSensors();
  app.calibrate();
  await app.setMode(false);
  const disarmedRes = await app.triggerManualControl('LIGHT');
  assert.equal(disarmedRes.ok, false);
  assert.equal(disarmedRes.reason, 'NO_ARMADO');

  // En modo red armado: envía id_comando dinámico 108 (Luz)
  await app.setEnableHeld(true);
  await sm.emitRealReading(1000, {});
  const armedRes = await app.triggerManualControl('LIGHT');
  assert.equal(armedRes.ok, true);
  const postCalls = api.calls.filter((c) => c.path === '/api/movimientos');
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].commandId, 108);

  // Segundo control táctil simultáneo rechazado (un solo movimiento activo)
  const secondRes = await app.triggerManualControl('SOUND');
  assert.equal(secondRes.ok, false);
  assert.equal(secondRes.reason, 'MOVIMIENTO_ACTIVO');
  app.destroy();
});

test('INT-05 cambio de orientación de pantalla desarma, solicita STOP y exige recalibrar', async () => {
  const { app, doc, api, ws, sm } = await setupApp();
  await ws.emitState(WS_STATES.ONLINE);
  await app.toggleSensors();
  app.calibrate();
  await app.setMode(false);
  await app.setEnableHeld(true);
  await sm.emitRealReading(1000, {});
  assert.equal(app.controller.state, SYSTEM_STATES.ARMADO);

  await sm.emitScreenChange();
  assert.equal(app.controller.state, SYSTEM_STATES.DESARMADO);
  assert.equal(doc.getElementById('val-cal').textContent, 'Recalibrar');
  assert.equal(api.calls.filter((c) => c.path === '/api/vehiculos/1/detener').length, 1);
  app.destroy();
});

test('INT-06 pérdida y recuperación de WSS: desarma con STOP y NO reproduce comandos al reconectar', async () => {
  const { app, api, ws, sm } = await setupApp();
  await ws.emitState(WS_STATES.ONLINE);
  await app.toggleSensors();
  app.calibrate();
  await app.setMode(false);
  await app.setEnableHeld(true);
  await sm.emitRealReading(1000, {});

  await ws.emitState(WS_STATES.DISCONNECTED);
  assert.equal(app.controller.state, SYSTEM_STATES.DESARMADO);
  assert.equal(api.calls.filter((c) => c.path === '/api/vehiculos/1/detener').length, 1);

  const countBefore = api.calls.length;
  await ws.emitState(WS_STATES.ONLINE);
  await sm.emitRealReading(2000, { beta: -25 });
  await sm.emitRealReading(2400, { beta: -25 });
  assert.equal(api.calls.length, countBefore);
  assert.equal(app.controller.state, SYSTEM_STATES.DESARMADO);
  app.destroy();
});

test('INT-07 fallo HTTP 503 al enviar movimiento desarma y pide STOP; consola usa textContent seguro', async () => {
  const api = makeFakeApi({
    moveHandler: () => ({ ok: false, status: 503, error: '<script>alert(1)</script> RDS error', latencyMs: 30 })
  });
  const { app, doc, ws, sm } = await setupApp({ api });
  await ws.emitState(WS_STATES.ONLINE);
  await app.toggleSensors();
  app.calibrate();
  await app.setMode(false);
  await app.setEnableHeld(true);
  await sm.emitRealReading(1000, {});
  await sm.emitRealReading(1100, { beta: -20 });
  await sm.emitRealReading(1400, { beta: -20 });

  assert.equal(app.controller.state, SYSTEM_STATES.DESARMADO);
  assert.equal(api.calls.filter((c) => c.path === '/api/vehiculos/1/detener').length, 1);

  // Verificar que el mensaje remoto se renderizó vía textContent y sin innerHTML
  const lines = doc.getElementById('console-log').childNodes.map((n) => n.textContent);
  assert.ok(lines.some((l) => l.includes('<script>alert(1)</script>')));
  assert.equal(doc.getElementById('console-log').innerHTML, undefined);
  app.destroy();
});

test('INT-08 simulador de escritorio bloqueado en modo red (no inyecta ni transmite)', async () => {
  const { app, api, ws, sm } = await setupApp();
  await ws.emitState(WS_STATES.ONLINE);
  await app.toggleSensors();
  app.calibrate();
  await app.setMode(false);

  app.handleSimulatorOrientation({ beta: -30 });
  app.handleSimulatedShake('UP');
  assert.equal(sm.isSimulated, false);
  assert.equal(api.calls.filter((c) => c.method === 'POST').length, 0);
  app.destroy();
});

/* ============================ ESTABILIDAD EN TELÉFONO REAL ============================ */

import { relativeOrientation } from '../js/sensor-manager.js';
import { OrientationEngine } from '../js/orientation-engine.js';
import { ShakeEngine } from '../js/shake-engine.js';

test('STB-01 giro horizontal (alpha +30°) sosteniendo teléfono a beta=45° NO contamina gamma ni genera conflicto', () => {
  const rel = relativeOrientation(
    { alpha: 350, beta: 45, gamma: 0 },
    { alpha: 20, beta: 45, gamma: 0 }
  );
  assert.equal(rel.alpha, 30);
  assert.equal(rel.beta, 0);
  assert.equal(rel.gamma, 0);

  const oe = new OrientationEngine({ signs: APP_CONFIG.SENSOR_SIGNS });
  const ev = oe.evaluate({ orientation: rel });
  assert.equal(ev.conflict, false);
  assert.equal(ev.activeCommand.codigo, 10); // Girar torre izquierda
});

test('STB-02 eje dominante evita falsos conflictos por ligera inclinación natural de la mano', () => {
  const oe = new OrientationEngine({ signs: APP_CONFIG.SENSOR_SIGNS });
  // Beta -25° (2.5x zona muerta) con ligero gamma +11° (1.1x) => domina Beta (AVANZAR)
  const dom = oe.evaluate({ orientation: { alpha: 0, beta: -25, gamma: 11 } });
  assert.equal(dom.conflict, false);
  assert.equal(dom.activeCommand.codigo, 9);

  // Dos ejes comparables (beta -15°, gamma +15°) => conflicto real => STOP
  const oe2 = new OrientationEngine({ signs: APP_CONFIG.SENSOR_SIGNS });
  const conf = oe2.evaluate({ orientation: { alpha: 0, beta: -15, gamma: 15 } });
  assert.equal(conf.conflict, true);
  assert.equal(conf.activeCommand, null);
});

test('STB-03 giro extremo (> 220°/s) rechaza sacudida falsa, pero flexión natural (140°/s) sí permite sacudida', () => {
  const se = new ShakeEngine();
  const rejected = se.evaluate({
    acceleration: { worldVertical: 7.5 },
    hasSignal: true,
    nowMs: 100,
    rotationRateDegS: 260
  });
  assert.equal(rejected.rotationRejected, true);
  assert.equal(rejected.recognizing, false);

  const acceptedStart = se.evaluate({
    acceleration: { worldVertical: 7.5 },
    hasSignal: true,
    nowMs: 200,
    rotationRateDegS: 140
  });
  assert.equal(acceptedStart.recognizing, true);
  const acceptedEnd = se.evaluate({
    acceleration: { worldVertical: -7.5 },
    hasSignal: true,
    nowMs: 340,
    rotationRateDegS: 140
  });
  assert.equal(acceptedEnd.detected, true);
  assert.equal(acceptedEnd.activeCommand.codigo, 1);
});

test('STB-04 eventos puros de orientación NO re-evalúan aceleración vieja en ShakeEngine', async () => {
  const { app, ws, sm } = await setupApp();
  await ws.emitState(WS_STATES.ONLINE);
  await app.toggleSensors();
  app.calibrate();
  await app.setMode(false);
  await app.setEnableHeld(true);
  await sm.emitRealReading(1000, {});

  // Evento puro de orientación con az residual > 5 no debe disparar ShakeEngine
  await app._onSensorReading({
    timestampMs: 1100,
    source: 'orientation',
    hasSignal: true,
    isCalibrated: true,
    isSimulated: false,
    rotationRateDegS: 0,
    orientation: { alpha: 0, beta: 0, gamma: 0 },
    acceleration: { x: 0, y: 0, z: 8, worldVertical: 8 }
  });
  assert.equal(app.shakeEngine.phase, 'IDLE');
  app.destroy();
});

import {
  eulerToQuaternion,
  quaternionRelativeAngles,
  upVectorFromOrientation,
  CALIBRATION_MODES
} from '../js/sensor-manager.js';

test('STB-05 cuaterniones sin gimbal lock al cruzar beta=90° (vertical)', () => {
  const rel = relativeOrientation(
    { alpha: 15, beta: 80, gamma: 0 },
    { alpha: 15, beta: 105, gamma: 0 }
  );
  assert.equal(rel.alpha, 0);
  assert.equal(rel.beta, 25);
  assert.equal(rel.gamma, 0);

  const oe = new OrientationEngine({ signs: APP_CONFIG.SENSOR_SIGNS });
  const ev = oe.evaluate({ orientation: rel });
  assert.equal(ev.activeCommand.codigo, 11); // Retroceder sin salto de 180° en alpha/gamma
});

test('STB-06 los 6 movimientos de orientación desde postura inclinada (beta=45°) son ortogonales', () => {
  const q0 = eulerToQuaternion(350, 45, 0, 0);
  const oe = new OrientationEngine({ signs: APP_CONFIG.SENSOR_SIGNS });

  // 1. Inclinar adelante (beta relativo -20°) => Avanzar (9)
  const rFwd = relativeOrientation({ alpha: 350, beta: 45, gamma: 0 }, { alpha: 350, beta: 25, gamma: 0 });
  assert.deepEqual(rFwd, { alpha: 0, beta: -20, gamma: 0 });
  assert.equal(oe.evaluate({ orientation: rFwd }).activeCommand.codigo, 9);
  oe.reset();

  // 2. Inclinar atrás (beta relativo +20°) => Retroceder (11)
  const rBack = relativeOrientation({ alpha: 350, beta: 45, gamma: 0 }, { alpha: 350, beta: 65, gamma: 0 });
  assert.deepEqual(rBack, { alpha: 0, beta: 20, gamma: 0 });
  assert.equal(oe.evaluate({ orientation: rBack }).activeCommand.codigo, 11);
  oe.reset();

  // 3. Giro cabina izquierda (+25° horizontal) => Torre izquierda (10)
  const rCabL = quaternionRelativeAngles(q0, eulerToQuaternion(15, 45, 0, 0));
  assert.deepEqual(rCabL, { alpha: 25, beta: 0, gamma: 0 });
  assert.equal(oe.evaluate({ orientation: rCabL }).activeCommand.codigo, 10);
  oe.reset();

  // 4. Giro cabina derecha (-25° horizontal) => Torre derecha (12)
  const rCabR = quaternionRelativeAngles(q0, eulerToQuaternion(325, 45, 0, 0));
  assert.deepEqual(rCabR, { alpha: -25, beta: 0, gamma: 0 });
  assert.equal(oe.evaluate({ orientation: rCabR }).activeCommand.codigo, 12);
});

test('STB-07 gravedad estática con teléfono inclinado en beta=45° y gamma=25° da worldVertical = 0 m/s²', () => {
  let latest = null;
  const sm = new SensorManager({ onReading: (r) => { latest = r; } });
  sm.isActive = true;
  sm._handleOrientation({ alpha: 30, beta: 45, gamma: 25 });
  sm.calibrateNeutral();

  // Vector de reacción gravitatoria exacto en reposo (9.81 * u)
  const u = upVectorFromOrientation(45, 25);
  sm._handleMotion({
    acceleration: null,
    accelerationIncludingGravity: { x: 9.81 * u.x, y: 9.81 * u.y, z: 9.81 * u.z },
    rotationRate: { alpha: 0, beta: 0, gamma: 0 }
  });

  assert.ok(latest);
  assert.equal(latest.accelSource, 'gravity_compensated');
  assert.equal(latest.acceleration.worldVertical, 0);
});

test('STB-08 separación estricta entre calibración simulada y calibración física', () => {
  const readings = [];
  const sm = new SensorManager({ onReading: (r) => readings.push(r) });

  // En modo simulado: calibrationMode SIMULATED y rawOrientation es null
  assert.equal(sm.injectSimulatedReading({ alpha: 10, beta: -15, gamma: 0 }), true);
  const simReading = readings.at(-1);
  assert.equal(simReading.isSimulated, true);
  assert.equal(simReading.calibrationMode, CALIBRATION_MODES.SIMULATED);
  assert.equal(simReading.rawOrientation, null);

  // Al activar sensores físicos: simulador queda bloqueado y calibración previa simulada se limpia
  sm.isActive = true;
  assert.equal(sm.injectSimulatedReading({ alpha: 30, beta: 30, gamma: 30 }), false);
  sm._handleOrientation({ alpha: 100, beta: 40, gamma: 2 });
  assert.equal(sm.isSimulated, false);
  assert.equal(sm.calibrationMode, CALIBRATION_MODES.NONE);

  // Al calibrar físicamente: calibrationMode PHYSICAL y expone rawOrientation real
  assert.equal(sm.calibrateNeutral(), true);
  const physReading = readings.at(-1);
  assert.equal(physReading.isSimulated, false);
  assert.equal(physReading.calibrationMode, CALIBRATION_MODES.PHYSICAL);
  assert.deepEqual(physReading.rawOrientation, { alpha: 100, beta: 40, gamma: 2 });
});

test('STB-09 neutral obligatorio antes de cambiar de movimiento en la aplicación real', async () => {
  const { app, api, ws, sm } = await setupApp();
  await ws.emitState(WS_STATES.ONLINE);
  await app.toggleSensors();
  app.calibrate();
  await app.setMode(false);
  await app.setEnableHeld(true);
  await sm.emitRealReading(1000, {});

  // 1. Activar AVANZAR (beta -20° mantenido >= 250 ms)
  await sm.emitRealReading(1050, { beta: -20 });
  await sm.emitRealReading(1350, { beta: -20 });
  assert.equal(api.calls.filter((c) => c.path === '/api/movimientos').length, 1);

  // 2. Pasar directo a gamma +20° SIN pasar por neutral => emite DETENER y NO activa giro
  await sm.emitRealReading(1400, { beta: 0, gamma: 20 });
  await sm.emitRealReading(1750, { beta: 0, gamma: 20 });
  assert.equal(api.calls.filter((c) => c.path === '/api/vehiculos/1/detener').length, 1);
  assert.equal(api.calls.filter((c) => c.path === '/api/movimientos').length, 1);

  // 3. Regresar a neutral y luego inclinar gamma +20° => ahora sí envía GIRAR DERECHA (104)
  await sm.emitRealReading(1800, { beta: 0, gamma: 0 });
  await sm.emitRealReading(1850, { beta: 0, gamma: 20 });
  await sm.emitRealReading(2150, { beta: 0, gamma: 20 });
  const moves = api.calls.filter((c) => c.path === '/api/movimientos');
  assert.equal(moves.length, 2);
  assert.equal(moves[1].commandId, 104);
  app.destroy();
});

test('STB-10 Modo Local exige mantener habilitado, aplica estabilidad de 250 ms y pulso de 500 ms', async () => {
  const { app, doc, sm } = await setupApp();
  await app.toggleSensors();
  app.calibrate();

  // 1. SIN presionar el botón de habilitación: mover o sacudir el teléfono NO lee ejes ni activa comandos
  await sm.emitRealReading(900, { beta: -30, gamma: 20, alpha: 25, az: 9 });
  await sm.emitRealReading(1250, { beta: -30, gamma: 20, alpha: 25, az: -9 });
  assert.equal(doc.getElementById('val-alpha').textContent, '0.0°');
  assert.equal(doc.getElementById('val-beta').textContent, '0.0°');
  assert.equal(doc.getElementById('val-gamma').textContent, '0.0°');
  assert.equal(doc.getElementById('val-axis').textContent, 'INHABILITADO');
  assert.equal(doc.getElementById('val-command').textContent, '[LOCAL] Detener (#0)');

  // 2. Al MANTENER presionado el botón: exige neutral inicial y luego aplica estabilidad de 250 ms
  await app.setEnableHeld(true);
  await sm.emitRealReading(1300, {}); // confirma neutral inicial

  // Inclinación breve (< 250 ms) en Modo Local NO cambia el comando interpretado
  await sm.emitRealReading(1400, { beta: -20 });
  assert.equal(doc.getElementById('val-command').textContent, '[LOCAL] Detener (#0)');

  // Al cumplir 250 ms estables sí muestra Avanzar
  await sm.emitRealReading(1660, { beta: -20 });
  assert.equal(doc.getElementById('val-command').textContent, '[LOCAL] Avanzar (#9)');

  // Volver a neutral y disparar sacudida arriba (con SHAKE_SIGN=-1: impulso -, frenado +) => retenido durante el pulso estable de 1400 ms
  await sm.emitRealReading(1700, {});
  await sm.emitRealReading(1800, { az: -3.0 });
  await sm.emitRealReading(1950, { az: 2.0 });
  assert.equal(doc.getElementById('val-command').textContent, '[LOCAL] Mover brazo arriba (#1)');

  await sm.emitRealReading(2700, {}); // +750 ms dentro del pulso de 1400 ms: sigue estable y visible
  assert.equal(doc.getElementById('val-command').textContent, '[LOCAL] Mover brazo arriba (#1)');

  // 3. Al SOLTAR el botón de habilitación: congela ejes en 0.0° y vuelve a Detener (#0) de inmediato
  await app.setEnableHeld(false);
  assert.equal(doc.getElementById('val-beta').textContent, '0.0°');
  assert.equal(doc.getElementById('val-axis').textContent, 'INHABILITADO');
  assert.equal(doc.getElementById('val-command').textContent, '[LOCAL] Detener (#0)');
  app.destroy();
});

test('STB-11 Corrección de signo de brazo: arriba => ARM_UP(#1), abajo => ARM_DOWN(#3), pulso -> DETENER(#0) y WSS sin afectar otros ejes', async () => {
  const { app, doc, api, ws, sm, setNow, setEpoch } = await setupApp();
  try {
    await ws.emitState(WS_STATES.ONLINE);
    await app.toggleSensors();
    app.calibrate();
    await app.setMode(false);
    await app.setEnableHeld(true);

    const moves = () => api.calls.filter((c) => c.path === '/api/movimientos');
    const stops = () => api.calls.filter((c) => c.path === '/api/vehiculos/1/detener');

    // Neutral inicial no genera comandos
    setNow(1000);
    await sm.emitRealReading(1000, {});
    assert.equal(moves().length, 0);

    // 1. Movimiento hacia arriba (con SHAKE_SIGN=-1: primer impulso negativo, frenado positivo) => ARM_UP (#1)
    setEpoch(Date.parse('2026-12-05T20:10:00.000Z'));
    setNow(1100);
    await sm.emitRealReading(1100, { az: -3.0 });
    setNow(1220);
    await sm.emitRealReading(1220, { az: 2.0 });
    assert.equal(moves().length, 1);
    assert.equal(moves()[0].commandId, 101);
    assert.equal(doc.getElementById('val-request').textContent.includes('id:101, cod:1'), true);

    // Simular evento WebSocket recibido y correlacionado para ARM_UP
    ws.emitEvent({
      tipo: 'movimiento_individual',
      id_vehiculo: 1,
      id_comando: 101,
      codigo: 1,
      comando: 'Mover brazo arriba',
      orden_id: 601,
      origen: APP_CONFIG.COMMAND_ORIGIN,
      timestamp: '2026-12-05T20:10:00.090Z'
    });
    assert.equal(doc.getElementById('val-wss').textContent.includes('orden=601'), true);
    assert.equal(doc.getElementById('val-wss-corr').textContent.includes('Correlacionado'), true);

    // Pequeña oscilación dentro de lockout (1500 ms) no genera comando duplicado
    setNow(1350);
    await sm.emitRealReading(1350, { az: 2.2 });
    setNow(1480);
    await sm.emitRealReading(1480, { az: -2.0 });
    assert.equal(moves().length, 1);

    // Esperar fin de pulso (1400 ms + 15 ms margen) => debe enviar DETENER automáticamente (comportamiento por pulsos conservado)
    setNow(2900);
    await new Promise((r) => setTimeout(r, 1460));
    assert.equal(stops().length >= 1, true);

    // Neutral tras pulso
    await sm.emitRealReading(2900, {});

    // 2. Movimiento hacia abajo (con SHAKE_SIGN=-1: primer impulso positivo, frenado negativo) => ARM_DOWN (#3)
    setEpoch(Date.parse('2026-12-05T20:10:03.000Z'));
    setNow(3000);
    await sm.emitRealReading(3000, { az: 3.0 });
    setNow(3120);
    await sm.emitRealReading(3120, { az: -2.0 });
    assert.equal(moves().length, 2);
    assert.equal(moves()[1].commandId, 103);
    assert.equal(doc.getElementById('val-request').textContent.includes('id:103, cod:3'), true);

    ws.emitEvent({
      tipo: 'movimiento_individual',
      id_vehiculo: 1,
      id_comando: 103,
      codigo: 3,
      comando: 'Mover brazo abajo',
      orden_id: 602,
      origen: APP_CONFIG.COMMAND_ORIGIN,
      timestamp: '2026-12-05T20:10:03.090Z'
    });
    assert.equal(doc.getElementById('val-wss').textContent.includes('orden=602'), true);
    assert.equal(doc.getElementById('val-wss-corr').textContent.includes('Correlacionado'), true);
  } finally {
    app.destroy();
  }
});
