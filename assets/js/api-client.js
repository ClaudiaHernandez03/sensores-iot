/**
 * @file api-client.js
 * @description Cliente HTTP REST modular para interactuar con la API FastAPI en AWS.
 * Reutiliza el esquema sin x-api-key de las prácticas 4.1 y 5.1, con AbortController y timeouts.
 */

import { APP_CONFIG, buildApiUrl } from './config.js';

export class ApiClient {
  /**
   * @param {object} [options]
   * @param {number} [options.timeoutMs=APP_CONFIG.HTTP_TIMEOUT_MS]
   * @param {(status: string, meta?: object) => void} [options.onStatusChange]
   * @param {(logMsg: string, tag?: string) => void} [options.onLog]
   */
  constructor({ timeoutMs = APP_CONFIG.HTTP_TIMEOUT_MS, onStatusChange = null, onLog = null } = {}) {
    this.timeoutMs = timeoutMs;
    this.onStatusChange = onStatusChange;
    this.onLog = onLog;
    this.activeController = null;
  }

  /**
   * Petición genérica con control de timeout y parseo JSON.
   */
  async request(endpoint, options = {}) {
    const url = buildApiUrl(endpoint);
    const controller = new AbortController();
    this.activeController = controller;

    const timeoutMs = options.timeoutMs || this.timeoutMs;
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    const startTime = performance.now();

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          ...(options.headers || {})
        }
      });

      clearTimeout(timeoutId);
      const latencyMs = Math.round(performance.now() - startTime);

      let payload = null;
      const text = await response.text();
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
        payload = { raw: text };
      }

      if (!response.ok) {
        const errorDetail = payload?.detail || payload?.mensaje || `HTTP ${response.status} ${response.statusText}`;
        return {
          ok: false,
          status: response.status,
          data: payload,
          error: errorDetail,
          latencyMs
        };
      }

      return {
        ok: true,
        status: response.status,
        data: payload,
        latencyMs
      };
    } catch (error) {
      clearTimeout(timeoutId);
      const latencyMs = Math.round(performance.now() - startTime);

      let errorMessage = error.message;
      if (error.name === 'AbortError') {
        errorMessage = `Tiempo de espera agotado (${timeoutMs} ms) al contactar API AWS.`;
      }

      return {
        ok: false,
        status: 0,
        error: errorMessage,
        latencyMs
      };
    } finally {
      this.activeController = null;
    }
  }

  /**
   * Verifica que el proceso FastAPI esté en línea (`GET /health`).
   * Nota: no valida la disponibilidad de MySQL RDS.
   */
  async checkHealth() {
    return this.request(APP_CONFIG.ENDPOINTS.HEALTH, { method: 'GET', timeoutMs: 4000 });
  }

  /**
   * Consulta el detalle del vehículo en RDS (`GET /api/vehiculos/{id}`).
   */
  async getVehicle(vehicleId = APP_CONFIG.VEHICLE_ID) {
    return this.request(APP_CONFIG.ENDPOINTS.VEHICULO_DETALLE(vehicleId), { method: 'GET' });
  }

  /**
   * Consulta el catálogo real de comandos en RDS (`GET /api/vehiculos/{id}/comandos`).
   */
  async getCommands(vehicleId = APP_CONFIG.VEHICLE_ID) {
    return this.request(APP_CONFIG.ENDPOINTS.VEHICULO_COMANDOS(vehicleId), { method: 'GET' });
  }

  /**
   * Consulta el estado actual del vehículo en RDS (`GET /api/vehiculos/{id}/estado`).
   */
  async getVehicleState(vehicleId = APP_CONFIG.VEHICLE_ID) {
    return this.request(APP_CONFIG.ENDPOINTS.VEHICULO_ESTADO(vehicleId), { method: 'GET' });
  }

  /**
   * Consulta el historial reciente en RDS (`GET /api/vehiculos/{id}/historial`).
   */
  async getVehicleHistory(vehicleId = APP_CONFIG.VEHICLE_ID) {
    return this.request(APP_CONFIG.ENDPOINTS.VEHICULO_HISTORIAL(vehicleId), { method: 'GET' });
  }

  /**
   * Envía un movimiento individual (`POST /api/movimientos`).
   *
   * @param {number} commandId Identificador numérico `id_comando` en RDS
   * @param {number} [vehicleId=APP_CONFIG.VEHICLE_ID]
   */
  async sendMovement(commandId, vehicleId = APP_CONFIG.VEHICLE_ID) {
    if (!commandId || commandId <= 0) {
      throw new Error(`ID de comando inválido: ${commandId}`);
    }

    const payload = {
      id_vehiculo: Number(vehicleId),
      id_comando: Number(commandId),
      origen: APP_CONFIG.COMMAND_ORIGIN
    };

    return this.request(APP_CONFIG.ENDPOINTS.MOVIMIENTOS, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  /**
   * Envía orden prioritaria de DETENER (`POST /api/vehiculos/{id}/detener`).
   *
   * @param {number} [vehicleId=APP_CONFIG.VEHICLE_ID]
   */
  async stopVehicle(vehicleId = APP_CONFIG.VEHICLE_ID) {
    const payload = {
      origen: APP_CONFIG.COMMAND_ORIGIN,
      esperar_confirmacion_ms: 120
    };

    return this.request(APP_CONFIG.ENDPOINTS.VEHICULO_DETENER(vehicleId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 4000
    });
  }

  /**
   * Aborta cualquier petición HTTP en curso.
   */
  abortPending() {
    if (this.activeController) {
      try {
        this.activeController.abort();
      } catch {
        // Ignorar
      }
      this.activeController = null;
    }
  }
}
