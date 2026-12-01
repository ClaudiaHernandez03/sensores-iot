/**
 * @file ws-client.js
 * @description Cliente WebSocket seguro para recibir eventos en tiempo real desde AWS.
 * Conecta hacia `wss://vehiculo-iot-api.duckdns.org/ws/vehiculos/1`.
 */

import { APP_CONFIG, buildWsUrl } from './config.js';

export const WS_STATES = Object.freeze({
  ONLINE: 'ONLINE',
  CONNECTING: 'CONNECTING',
  DISCONNECTED: 'DISCONNECTED'
});

export class WsClient {
  /**
   * @param {object} [options]
   * @param {number} [options.vehicleId=APP_CONFIG.VEHICLE_ID]
   * @param {(state: string, meta?: object) => void} [options.onStateChange]
   * @param {(event: object) => void} [options.onEvent]
   * @param {(logMsg: string, tag?: string) => void} [options.onLog]
   */
  constructor({ vehicleId = APP_CONFIG.VEHICLE_ID, onStateChange = null, onEvent = null, onLog = null } = {}) {
    this.vehicleId = vehicleId;
    this.onStateChange = onStateChange;
    this.onEvent = onEvent;
    this.onLog = onLog;

    this.socket = null;
    this.state = WS_STATES.DISCONNECTED;
    this.reconnectAttempts = 0;
    this.reconnectTimerId = null;
    this.manualClose = false;
  }

  /**
   * Inicia la conexión WSS hacia el backend.
   */
  connect() {
    this.clearReconnectTimer();
    this.manualClose = false;

    if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const wsUrl = buildWsUrl(this.vehicleId);
    this.updateState(WS_STATES.CONNECTING, { url: wsUrl, attempt: this.reconnectAttempts + 1 });
    this.log(`Conectando a WSS: ${wsUrl}...`, 'ws');

    try {
      this.socket = new WebSocket(wsUrl);
    } catch (err) {
      this.updateState(WS_STATES.DISCONNECTED, { reason: err.message });
      this.scheduleReconnect();
      return;
    }

    this.socket.addEventListener('open', () => {
      this.reconnectAttempts = 0;
      this.updateState(WS_STATES.ONLINE, { url: wsUrl });
      this.log('Canal WebSocket WSS establecido con éxito con AWS.', 'ws');
    });

    this.socket.addEventListener('message', (event) => {
      this.handleMessage(event.data);
    });

    this.socket.addEventListener('error', () => {
      this.log('Error en canal WebSocket WSS.', 'error');
    });

    this.socket.addEventListener('close', (event) => {
      this.socket = null;
      this.updateState(WS_STATES.DISCONNECTED, { code: event.code, wasClean: event.wasClean });
      this.log(`WebSocket cerrado [Código: ${event.code}].`, 'ws');
      if (!this.manualClose) {
        this.scheduleReconnect();
      }
    });
  }

  /**
   * Envía heartbeat `ping` si el socket está abierto.
   */
  sendPing() {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ tipo: 'ping' }));
      return true;
    }
    return false;
  }

  /**
   * Procesa la trama JSON recibida desde el WebSocket.
   */
  handleMessage(rawData) {
    if (!rawData || typeof rawData !== 'string') return;
    try {
      const parsed = JSON.parse(rawData);
      this.log(`Evento WSS recibido: ${parsed.tipo || parsed.evento || 'mensaje'}`, 'ws');
      if (typeof this.onEvent === 'function') {
        this.onEvent(parsed);
      }
    } catch {
      // Ignorar datos que no sean JSON válido
    }
  }

  /**
   * Cierra manualmente el WebSocket.
   */
  disconnect() {
    this.manualClose = true;
    this.clearReconnectTimer();
    if (this.socket) {
      try {
        this.socket.close(1000, 'Cierre solicitado por cliente');
      } catch {
        // Ignorar
      }
      this.socket = null;
    }
    this.updateState(WS_STATES.DISCONNECTED, { reason: 'Desconexión manual' });
  }

  /**
   * Programa reconexión con espera exponencial acotada.
   */
  scheduleReconnect() {
    this.clearReconnectTimer();
    this.reconnectAttempts += 1;
    const delayMs = Math.min(
      APP_CONFIG.WS_RECONNECT_BASE_MS * Math.pow(1.5, this.reconnectAttempts - 1),
      APP_CONFIG.WS_RECONNECT_MAX_MS
    );
    this.log(`Reintentando conexión WSS en ${(delayMs / 1000).toFixed(1)}s (Intento ${this.reconnectAttempts})...`, 'ws');
    this.reconnectTimerId = setTimeout(() => {
      this.connect();
    }, delayMs);
  }

  clearReconnectTimer() {
    if (this.reconnectTimerId) {
      clearTimeout(this.reconnectTimerId);
      this.reconnectTimerId = null;
    }
  }

  updateState(newState, meta = {}) {
    this.state = newState;
    if (typeof this.onStateChange === 'function') {
      this.onStateChange(this.state, meta);
    }
  }

  log(msg, tag = 'ws') {
    if (typeof this.onLog === 'function') {
      this.onLog(msg, tag);
    }
  }
}

/**
 * Filtra un evento WSS por formato, tipo reconocido y vehículo.
 * Función pura (sin DOM ni red).
 * @param {unknown} event Mensaje ya parseado
 * @param {number} [vehicleId=APP_CONFIG.VEHICLE_ID]
 * @returns {{ accepted: boolean, reason: string|null, type: string|null }}
 */
export function classifyWsEvent(event, vehicleId = APP_CONFIG.VEHICLE_ID) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { accepted: false, reason: 'FORMATO_INVALIDO', type: null };
  }
  const type = typeof event.tipo === 'string' ? event.tipo : (typeof event.evento === 'string' ? event.evento : null);
  if (!type || !APP_CONFIG.WS_EVENT_TYPES.includes(type)) {
    return { accepted: false, reason: 'TIPO_NO_RECONOCIDO', type };
  }
  if (event.id_vehiculo !== undefined && event.id_vehiculo !== null && Number(event.id_vehiculo) !== Number(vehicleId)) {
    return { accepted: false, reason: 'OTRO_VEHICULO', type };
  }
  return { accepted: true, reason: null, type };
}

/**
 * Correlaciona un evento WSS con la última solicitud HTTP enviada por esta aplicación.
 * La correlación es por código (y `id_comando` si ambos existen) y `origen`;
 * la diferencia horaria es solo informativa (relojes de servidor y teléfono pueden diferir).
 * Un evento correlacionado confirma que el backend lo publicó; NO prueba movimiento físico.
 * @param {object} event Evento WSS aceptado
 * @param {{codigo:number, id_comando?:number, origen:string, sentAtEpochMs?:number}|null} request
 * @returns {{ correlated: boolean, matchedBy: string[], deltaMs: number|null }}
 */
export function correlateWsEvent(event, request) {
  const none = { correlated: false, matchedBy: [], deltaMs: null };
  if (!event || !request) return none;
  if (event.tipo !== 'movimiento_individual' && event.tipo !== 'detener') return none;

  const matchedBy = [];
  if (event.codigo === undefined || Number(event.codigo) !== Number(request.codigo)) return none;
  matchedBy.push('codigo');
  if (event.id_comando !== undefined && request.id_comando !== undefined) {
    if (Number(event.id_comando) !== Number(request.id_comando)) return none;
    matchedBy.push('id_comando');
  }
  if (event.origen !== undefined) {
    if (event.origen !== request.origen) return none;
    matchedBy.push('origen');
  }

  let deltaMs = null;
  const eventMs = Date.parse(event.timestamp);
  if (Number.isFinite(eventMs) && Number.isFinite(request.sentAtEpochMs)) {
    deltaMs = Math.round(eventMs - request.sentAtEpochMs);
    matchedBy.push('hora');
  }
  return { correlated: true, matchedBy, deltaMs };
}
