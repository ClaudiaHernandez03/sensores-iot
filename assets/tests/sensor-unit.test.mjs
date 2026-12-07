/**
 * Pruebas unitarias de sensores y controlador (node:test, sin dependencias).
 * Ejecutar: node --test assets/tests/sensor-unit.test.mjs
 * Todas usan muestras sintéticas y tiempo simulado; no tocan red, API ni hardware.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { APP_CONFIG } from '../js/config.js';
import { OrientationEngine, GESTURES, updateDirection } from '../js/orientation-engine.js';
import { ShakeEngine } from '../js/shake-engine.js';
import { CommandController, SYSTEM_STATES } from '../js/command-controller.js';
import { SensorManager, circularAngleDiff } from '../js/sensor-manager.js';

const C = APP_CONFIG.CATALOG;

/* ============================ ORIENTATION ENGINE ============================ */

const ori = (o, input) => o.evaluate({ orientation: { alpha: 0, beta: 0, gamma: 0, ...input } });

test('OR-01 neutral exacto => NEUTRAL sin comando', () => {
  const r = ori(new OrientationEngine(), {});
  assert.equal(r.isNeutral, true);
  assert.equal(r.activeCommand, null);
  assert.equal(r.gesture, GESTURES.NEUTRAL);
});

test('OR-02 ruido dentro de zona muerta (±9° orugas, ±14° cabina) => NEUTRAL', () => {
  const o = new OrientationEngine();
  for (const input of [{ beta: 9 }, { beta: -9 }, { gamma: 9 }, { gamma: -9 }, { alpha: 14 }, { alpha: -14 }]) {
    const r = ori(o, input);
    assert.equal(r.isNeutral, true, JSON.stringify(input));
    assert.equal(r.activeCommand, null);
  }
});

test('OR-03 beta adelante/atrás => AVANZAR(9) / RETROCEDER(11)', () => {
  const o = new OrientationEngine();
  assert.equal(ori(o, { beta: 12 }).activeCommand.codigo, 9);
  assert.equal(ori(o, { beta: 0 }).isNeutral, true);
  assert.equal(ori(o, { beta: -12 }).activeCommand.codigo, 11);
});

test('OR-04 gamma derecha/izquierda => GIRAR DERECHA(4) / IZQUIERDA(2)', () => {
  const o = new OrientationEngine();
  assert.equal(ori(o, { gamma: 12 }).activeCommand.codigo, 4);
  ori(o, {});
  assert.equal(ori(o, { gamma: -12 }).activeCommand.codigo, 2);
});

test('OR-05 alpha cabina => TORRE IZQ(10) / DER(12), umbral 15°', () => {
  const o = new OrientationEngine();
  assert.equal(ori(o, { alpha: 16 }).activeCommand.codigo, 10);
  ori(o, {});
  assert.equal(ori(o, { alpha: -16 }).activeCommand.codigo, 12);
});

test('OR-06 el umbral exacto (10°) activa el eje', () => {
  assert.equal(ori(new OrientationEngine(), { beta: 10 }).activeCommand.codigo, 9);
});

test('OR-07 histéresis: entra a 10°, mantiene a 9°, sale bajo 8°; 9.5° no activa desde neutral', () => {
  const o = new OrientationEngine();
  assert.equal(ori(o, { beta: 9.5 }).isNeutral, true);
  assert.equal(ori(o, { beta: 10.5 }).activeCommand.codigo, 9);
  assert.equal(ori(o, { beta: 9 }).activeCommand.codigo, 9);
  assert.equal(ori(o, { beta: 8.1 }).activeCommand.codigo, 9);
  assert.equal(ori(o, { beta: 7.9 }).isNeutral, true);
  assert.equal(updateDirection(1, -10, 10, 2), -1);
});

test('OR-08 conflicto (beta+gamma, o con alpha) => sin comando, conflict=true', () => {
  const o = new OrientationEngine();
  const r = ori(o, { beta: 15, gamma: 15 });
  assert.equal(r.conflict, true);
  assert.equal(r.activeCommand, null);
  assert.equal(r.isNeutral, false);
  assert.equal(ori(new OrientationEngine(), { beta: 15, alpha: 20 }).conflict, true);
});

test('OR-09 datos inválidos (NaN, undefined, string) => invalid y sin señal', () => {
  const o = new OrientationEngine();
  for (const bad of [{ beta: NaN }, { gamma: undefined }, { alpha: '5' }, { beta: Infinity }]) {
    const r = ori(o, bad);
    assert.equal(r.invalid, true, JSON.stringify(bad));
    assert.equal(r.hasSignal, false);
    assert.equal(r.activeCommand, null);
  }
  assert.equal(o.evaluate({}).invalid, true);
});

test('OR-10 ausencia de datos (hasSignal=false) => sin señal y reinicia histéresis', () => {
  const o = new OrientationEngine();
  ori(o, { beta: 15 });
  const r = o.evaluate({ orientation: { alpha: 0, beta: 15, gamma: 0 }, hasSignal: false });
  assert.equal(r.hasSignal, false);
  assert.equal(r.activeCommand, null);
  assert.deepEqual(o.directions, { beta: 0, gamma: 0, alpha: 0 });
});

test('OR-11 cruce circular 359°/0°: neutral 350°, alpha 5° => +15° => TORRE IZQ; 4° => neutral', () => {
  const sm = new SensorManager();
  sm.neutral = { alpha: 350, beta: 0, gamma: 0 };
  let got;
  sm.onReading = (r) => { got = r; };
  const o = new OrientationEngine();

  sm.injectSimulatedReading({ alpha: 5, beta: 0, gamma: 0 });
  assert.equal(got.orientation.alpha, 15);
  assert.equal(o.evaluate({ orientation: got.orientation }).activeCommand.codigo, 10);

  // +14° con el eje ya activo: la histéresis (salida < 13°) lo mantiene
  sm.injectSimulatedReading({ alpha: 4, beta: 0, gamma: 0 });
  assert.equal(got.orientation.alpha, 14);
  assert.equal(o.evaluate({ orientation: got.orientation }).activeCommand.codigo, 10);

  // +12° (< 13°) => sale a neutral
  sm.injectSimulatedReading({ alpha: 2, beta: 0, gamma: 0 });
  assert.equal(o.evaluate({ orientation: got.orientation }).isNeutral, true);

  // +14° desde neutral (motor nuevo) => no activa (umbral 15°)
  sm.injectSimulatedReading({ alpha: 4, beta: 0, gamma: 0 });
  assert.equal(new OrientationEngine().evaluate({ orientation: got.orientation }).isNeutral, true);

  assert.equal(circularAngleDiff(359, 1), -2);
  assert.equal(circularAngleDiff(1, 359), 2);
});

test('OR-12 el catálogo es inyectable (ids resueltos desde RDS)', () => {
  const custom = { ...C, FORWARD: { ...C.FORWARD, id_comando: 99 } };
  const o = new OrientationEngine({ catalog: custom });
  assert.equal(ori(o, { beta: 20 }).activeCommand.id_comando, 99);
});

/* ================================ SHAKE ENGINE ================================ */

const sh = (e, az, t, extra = {}) => e.evaluate({ acceleration: { worldVertical: az }, nowMs: t, ...extra });

test('SH-01 sacudida hacia ARRIBA (+, luego frenado −) => BRAZO ARRIBA(1) una sola vez', () => {
  const e = new ShakeEngine();
  assert.equal(sh(e, 7, 0).recognizing, true);
  assert.equal(sh(e, 7, 50).detected, false);
  const r = sh(e, -7, 120);
  assert.equal(r.detected, true);
  assert.equal(r.direction, 'UP');
  assert.equal(r.activeCommand.codigo, 1);
  assert.equal(r.recognizing, false);
});

test('SH-02 sacudida hacia ABAJO (−, luego +) => BRAZO ABAJO(3)', () => {
  const e = new ShakeEngine();
  sh(e, -7, 0);
  const r = sh(e, 7, 150);
  assert.equal(r.detected, true);
  assert.equal(r.activeCommand.codigo, 3);
  assert.equal(r.direction, 'DOWN');
});

test('SH-03 bajo el umbral (4 m/s²) no reconoce nada', () => {
  const e = new ShakeEngine();
  for (let t = 0; t < 500; t += 20) {
    const r = sh(e, t % 40 === 0 ? 4 : -4, t);
    assert.equal(r.recognizing, false);
    assert.equal(r.detected, false);
  }
});

test('SH-04 frenado antes de 100 ms se ignora (rebote)', () => {
  const e = new ShakeEngine();
  sh(e, 7, 0);
  assert.equal(sh(e, -7, 60).detected, false);
  assert.equal(sh(e, -7, 130).detected, true);
});

test('SH-05 frenado después de 300 ms: gesto descartado, sin comando', () => {
  const e = new ShakeEngine();
  sh(e, 7, 0);
  assert.equal(sh(e, 7, 200).recognizing, true);
  const late = sh(e, -7, 350);
  assert.equal(late.detected, false);
  assert.equal(late.activeCommand, null);
});

test('SH-06 sin doble conteo: bloqueo 800 ms; un nuevo gesto después sí se detecta', () => {
  const e = new ShakeEngine();
  sh(e, 7, 0);
  assert.equal(sh(e, -7, 120).detected, true);
  const rebound = [[200, 7], [250, -7], [400, 7], [500, -7], [900, 7], [919, -7]];
  for (const [t, a] of rebound) {
    const r = sh(e, a, t);
    assert.equal(r.detected, false, `t=${t}`);
    assert.equal(r.lockedOut, true);
  }
  sh(e, 7, 1000);
  assert.equal(sh(e, -7, 1120).detected, true);
});

test('SH-07 ausencia de datos => sin señal y reinicia la fase', () => {
  const e = new ShakeEngine();
  sh(e, 7, 0);
  const r = e.evaluate({ acceleration: { worldVertical: 7 }, nowMs: 50, hasSignal: false });
  assert.equal(r.hasSignal, false);
  assert.equal(r.recognizing, false);
  assert.equal(sh(e, -7, 130).detected, false);
});

test('SH-08 datos inválidos (NaN, sin tiempo) => invalid', () => {
  const e = new ShakeEngine();
  assert.equal(sh(e, NaN, 0).invalid, true);
  assert.equal(e.evaluate({ acceleration: { worldVertical: 7 } }).invalid, true);
  assert.equal(e.evaluate({}).invalid, true);
});

/* ============================= COMMAND CONTROLLER ============================= */

function makeRig({ handler } = {}) {
  const calls = [];
  const logs = [];
  const rig = {
    calls,
    logs,
    handler: handler || (() => true),
    orientation: new OrientationEngine(),
    shake: new ShakeEngine()
  };
  rig.ctrl = new CommandController({
    onDispatchCommand: (cmd, emergency) => {
      calls.push({ codigo: cmd.codigo, emergency });
      return rig.handler(cmd, emergency);
    },
    onLog: (m) => logs.push(m)
  });
  rig.tick = async (t, { alpha = 0, beta = 0, gamma = 0, az = 0, signal = true } = {}) => {
    const o = rig.orientation.evaluate({ orientation: { alpha, beta, gamma }, hasSignal: signal });
    const s = rig.shake.evaluate({ acceleration: { worldVertical: az }, hasSignal: signal, nowMs: t });
    await rig.ctrl.update({ orientation: o, shake: s }, t);
  };
  rig.codes = () => calls.map((c) => c.codigo);
  return rig;
}

async function armedRig(opts) {
  const rig = makeRig(opts);
  await rig.ctrl.setLocalMode(false);
  await rig.ctrl.setConnectivity({ api: true, ws: true });
  await rig.ctrl.setEnableHeld(true);
  await rig.tick(0);
  assert.equal(rig.ctrl.state, SYSTEM_STATES.ARMADO);
  return rig;
}

async function hold(rig, from, to, input, step = 50) {
  for (let t = from; t <= to; t += step) await rig.tick(t, input);
}

test('CT-01 inicia en LOCAL, desarmado: no transmite aunque haya habilitación y gestos', async () => {
  const rig = makeRig();
  assert.equal(rig.ctrl.state, SYSTEM_STATES.LOCAL);
  assert.equal(rig.ctrl.isLocalMode, true);
  await rig.ctrl.setConnectivity({ api: true, ws: true });
  assert.equal(await rig.ctrl.setEnableHeld(true), false);
  await hold(rig, 0, 1000, { beta: 20 });
  assert.deepEqual(rig.calls, []);
});

test('CT-02 modo red: no arma sin comunicación API+WSS verificada', async () => {
  const rig = makeRig();
  await rig.ctrl.setLocalMode(false);
  assert.equal(await rig.ctrl.setEnableHeld(true), false);
  await rig.ctrl.setEnableHeld(false);
  await rig.ctrl.setConnectivity({ api: true, ws: false });
  assert.equal(await rig.ctrl.setEnableHeld(true), false);
  assert.equal(rig.ctrl.state, SYSTEM_STATES.DESARMADO);
});

test('CT-03 neutral obligatorio antes de armar: inclinado => ESPERANDO_NEUTRAL; neutral => ARMADO', async () => {
  const rig = makeRig();
  await rig.ctrl.setLocalMode(false);
  await rig.ctrl.setConnectivity({ api: true, ws: true });
  await rig.ctrl.setEnableHeld(true);
  assert.equal(rig.ctrl.state, SYSTEM_STATES.ESPERANDO_NEUTRAL);
  await hold(rig, 0, 1000, { beta: 20 });
  assert.equal(rig.ctrl.state, SYSTEM_STATES.ESPERANDO_NEUTRAL);
  assert.deepEqual(rig.calls, []);
  await rig.tick(1050);
  assert.equal(rig.ctrl.state, SYSTEM_STATES.ARMADO);
  assert.deepEqual(rig.calls, []);
});

test('CT-04 estabilidad 250 ms: 200 ms no envía; 250 ms envía AVANZAR una sola vez (sin duplicados)', async () => {
  const rig = await armedRig();
  await hold(rig, 50, 250, { beta: 20 }); // candidato desde t=50
  assert.deepEqual(rig.calls, []);
  await rig.tick(300, { beta: 20 });
  assert.deepEqual(rig.codes(), [9]);
  await hold(rig, 350, 2000, { beta: 20 });
  assert.deepEqual(rig.codes(), [9]);
});

test('CT-05 neutral => STOP inmediato y una sola vez', async () => {
  const rig = await armedRig();
  await hold(rig, 50, 400, { beta: 20 });
  await hold(rig, 450, 1000, {});
  assert.deepEqual(rig.codes(), [9, 0]);
  assert.equal(rig.calls[1].emergency, true);
  assert.equal(rig.ctrl.activeMovement, null);
});

test('CT-06 conflicto de gestos => STOP', async () => {
  const rig = await armedRig();
  await hold(rig, 50, 400, { beta: 20 });
  await rig.tick(450, { beta: 20, gamma: 20 });
  assert.deepEqual(rig.codes(), [9, 0]);
});

test('CT-07 un solo movimiento activo: AVANZAR -> RETROCEDER pasa por STOP', async () => {
  const rig = await armedRig();
  await hold(rig, 50, 400, { beta: 20 });
  await hold(rig, 450, 900, { beta: -20 });
  assert.deepEqual(rig.codes(), [9, 0, 11]);
  assert.equal(rig.ctrl.activeMovement.codigo, 11);
});

test('CT-08 soltar habilitación desarma y solicita STOP; luego requiere nueva pulsación', async () => {
  const rig = await armedRig();
  await hold(rig, 50, 400, { beta: 20 });
  await rig.ctrl.setEnableHeld(false);
  assert.deepEqual(rig.codes(), [9, 0]);
  assert.equal(rig.ctrl.state, SYSTEM_STATES.DESARMADO);
  assert.equal(await rig.ctrl.setEnableHeld(true), true);
  assert.equal(rig.ctrl.state, SYSTEM_STATES.ESPERANDO_NEUTRAL);
});

test('CT-09 soltar sin haber armado no emite STOP innecesario', async () => {
  const rig = makeRig();
  await rig.ctrl.setLocalMode(false);
  await rig.ctrl.setConnectivity({ api: true, ws: true });
  await rig.ctrl.setEnableHeld(true);
  await rig.ctrl.setEnableHeld(false);
  assert.deepEqual(rig.calls, []);
});

test('CT-10 pantalla oculta: desarma + STOP y exige soltar/re-mantener (sin rearmado automático)', async () => {
  const rig = await armedRig();
  await rig.ctrl.handleVisibilityLoss();
  assert.deepEqual(rig.codes(), [0]);
  assert.equal(rig.ctrl.state, SYSTEM_STATES.DESARMADO);
  assert.equal(await rig.ctrl.setEnableHeld(true), false);
  await rig.ctrl.setEnableHeld(false);
  assert.equal(await rig.ctrl.setEnableHeld(true), true);
});

test('CT-11 pérdida de sensores: tolera ≤350 ms; después desarma + STOP', async () => {
  const rig = await armedRig();
  await rig.tick(100, { signal: false });
  assert.equal(rig.ctrl.state, SYSTEM_STATES.ARMADO);
  assert.deepEqual(rig.calls, []);
  await rig.tick(400, { signal: false });
  assert.equal(rig.ctrl.state, SYSTEM_STATES.DESARMADO);
  assert.deepEqual(rig.codes(), [0]);
});

test('CT-12 datos inválidos (NaN): desarme inmediato + STOP', async () => {
  const rig = await armedRig();
  await rig.tick(50, { beta: NaN });
  assert.equal(rig.ctrl.state, SYSTEM_STATES.DESARMADO);
  assert.deepEqual(rig.codes(), [0]);
});

test('CT-13 pérdida de WSS: desarma y pide STOP porque la API sigue disponible', async () => {
  const rig = await armedRig();
  await rig.ctrl.setConnectivity({ ws: false });
  assert.equal(rig.ctrl.state, SYSTEM_STATES.DESARMADO);
  assert.deepEqual(rig.codes(), [0]);
});

test('CT-14 pérdida total de comunicación: desarma y NO intenta STOP (sin canal)', async () => {
  const rig = await armedRig();
  await rig.ctrl.setConnectivity({ api: false, ws: false });
  assert.equal(rig.ctrl.state, SYSTEM_STATES.DESARMADO);
  assert.deepEqual(rig.calls, []);
  assert.ok(rig.logs.some((m) => m.includes('STOP no solicitado')));
});

test('CT-15 sin reproducción tras reconectar: no hay órdenes ni rearmado automático', async () => {
  const rig = await armedRig();
  await hold(rig, 50, 400, { beta: 20 });
  await rig.ctrl.setConnectivity({ api: false, ws: false });
  const before = rig.calls.length;
  await rig.ctrl.setConnectivity({ api: true, ws: true });
  await hold(rig, 500, 3000, { beta: 20 });
  assert.equal(rig.calls.length, before);
  assert.equal(rig.ctrl.state, SYSTEM_STATES.DESARMADO);
});

test('CT-16 sacudida: BRAZO ARRIBA, orientación suspendida durante el pulso, STOP a los 500 ms, neutral obligatorio', async () => {
  const rig = await armedRig();
  await rig.tick(100, { az: 7 });
  await rig.tick(150, { az: 7 });
  await rig.tick(220, { az: -7 }); // detecta, pulso hasta 720
  assert.deepEqual(rig.codes(), [1]);
  await hold(rig, 250, 700, { beta: 20 });      // orientación suspendida
  assert.deepEqual(rig.codes(), [1]);
  await rig.tick(750, { beta: 20 });            // fin del pulso => STOP
  assert.deepEqual(rig.codes(), [1, 0]);
  await hold(rig, 800, 1200, { beta: 20 });     // sigue inclinado: sin neutral no hay movimiento
  assert.deepEqual(rig.codes(), [1, 0]);
  await rig.tick(1250, {});                     // neutral
  await hold(rig, 1300, 1700, { beta: 20 });
  assert.deepEqual(rig.codes(), [1, 0, 9]);
});

test('CT-17 sacudida en reconocimiento con movimiento activo => STOP inmediato', async () => {
  const rig = await armedRig();
  await hold(rig, 50, 400, { beta: 20 });
  assert.deepEqual(rig.codes(), [9]);
  await rig.tick(450, { beta: 20, az: 7 });
  assert.deepEqual(rig.codes(), [9, 0]);
});

test('CT-18 sacudida: un solo comando por gesto (rebote bloqueado)', async () => {
  const rig = await armedRig();
  await rig.tick(100, { az: 7 });
  await rig.tick(220, { az: -7 });
  await rig.tick(300, { az: 7 });
  await rig.tick(400, { az: -7 });
  await rig.tick(800, {});
  const brazo = rig.codes().filter((c) => c === 1 || c === 3);
  assert.deepEqual(brazo, [1]);
});

test('CT-19 STOP prioritario con movimiento en vuelo: no espera y reenvía STOP al confirmarse', async () => {
  let release;
  const pending = new Promise((res) => { release = res; });
  const rig = await armedRig({ handler: (cmd) => (cmd.codigo === 9 ? pending : true) });
  await hold(rig, 50, 250, { beta: 20 });
  const inFlight = rig.tick(300, { beta: 20 });   // movimiento queda pendiente
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(rig.codes(), [9]);
  await rig.ctrl.triggerEmergencyStop('PRUEBA');
  assert.deepEqual(rig.codes(), [9, 0]);          // STOP no esperó al movimiento
  release(true);
  await inFlight;
  assert.deepEqual(rig.codes(), [9, 0, 0]);       // re-STOP de seguridad
  assert.equal(rig.ctrl.activeMovement, null);
});

test('CT-20 sin ráfagas: con un envío en curso no se despacha otro movimiento', async () => {
  let release;
  const pending = new Promise((res) => { release = res; });
  const rig = await armedRig({ handler: (cmd) => (cmd.codigo === 9 ? pending : true) });
  await hold(rig, 50, 250, { beta: 20 });
  const inFlight = rig.tick(300, { beta: 20 });
  await new Promise((r) => setImmediate(r));
  await rig.tick(350, { beta: 20 });
  await rig.tick(900, { beta: 20 });
  assert.deepEqual(rig.codes(), [9]);
  release(true);
  await inFlight;
});

test('CT-21 fallo HTTP del movimiento => desarma, solicita STOP y no reintenta en ráfaga', async () => {
  const rig = await armedRig({ handler: (cmd) => cmd.codigo !== 9 });
  await hold(rig, 50, 300, { beta: 20 });
  assert.equal(rig.ctrl.state, SYSTEM_STATES.DESARMADO);
  assert.deepEqual(rig.codes(), [9, 0]);
  await hold(rig, 350, 3000, { beta: 20 });
  assert.deepEqual(rig.codes(), [9, 0]);
});

test('CT-22 fallo del STOP => estado ERROR visible (no se oculta ni simula éxito)', async () => {
  const rig = await armedRig({ handler: () => false });
  const ok = await rig.ctrl.triggerEmergencyStop('PRUEBA');
  assert.equal(ok, false);
  assert.equal(rig.ctrl.state, SYSTEM_STATES.ERROR);
  assert.ok(rig.logs.some((m) => m.includes('ERROR: la orden DETENER no fue aceptada')));
});

test('CT-23 modo local: STOP se simula sin llamar a la red', async () => {
  const rig = makeRig();
  await rig.ctrl.triggerEmergencyStop('PRUEBA');
  assert.deepEqual(rig.calls, []);
  assert.ok(rig.logs.some((m) => m.includes('[LOCAL]')));
});

test('CT-24 volver a modo local con el sistema armado solicita STOP antes de cambiar', async () => {
  const rig = await armedRig();
  await hold(rig, 50, 400, { beta: 20 });
  await rig.ctrl.setLocalMode(true);
  assert.deepEqual(rig.codes(), [9, 0]);
  assert.equal(rig.ctrl.state, SYSTEM_STATES.LOCAL);
  assert.equal(rig.ctrl.isLocalMode, true);
});

test('CT-25 telemetría: la evaluación exclusiva suspende orientación durante sacudida', () => {
  const rig = makeRig();
  const o = rig.orientation.evaluate({ orientation: { alpha: 0, beta: 20, gamma: 0 } });
  const s = rig.shake.evaluate({ acceleration: { worldVertical: 7 }, nowMs: 0 });
  const ev = rig.ctrl.resolveExclusiveEvaluation(o, s);
  assert.equal(ev.activeCommand, null);
  assert.equal(ev.recognizing, true);
  assert.equal(ev.isNeutral, false);
});
