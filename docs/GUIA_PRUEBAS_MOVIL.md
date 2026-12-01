# Guía de Pruebas en Teléfono Real y Correlación WSS — Práctica 5.2

## 1. Requisitos previos

1. Abrir la aplicación desde **GitHub Pages (HTTPS)**: `https://claudiahernandez03.github.io/sensores-iot/`.
2. Verificar en el encabezado los 4 indicadores iniciales:
   * **API:** `OK (...)` tras `GET /health`.
   * **RDS:** `Verificado (12 cmd)` tras `GET /api/vehiculos/1/comandos`.
   * **WSS:** `Conectado` al canal `wss://vehiculo-iot-api.duckdns.org/ws/vehiculos/1`.
   * **Sensores:** `Inactivo` hasta presionar **Activar sensores**.
3. Mantener el vehículo físico **desconectado** durante estas pruebas.

## 2. Calibración y verificación de signos en Modo Local

1. Con **Modo local** activado (estado predeterminado), presiona **Activar sensores** (en iOS Safari acepta el diálogo de permiso).
2. Sostén el teléfono en postura cómoda de reposo y presiona **Calibrar neutral**.
3. Comprueba los gestos en pantalla sin enviar peticiones a AWS:
   * Inclinar hacia delante (`Beta`) → `AVANZAR` (`#9`).
   * Inclinar hacia atrás (`Beta`) → `RETROCEDER` (`#11`).
   * Inclinar a izquierda / derecha (`Gamma`) → `GIRAR IZQUIERDA` (`#2`) / `GIRAR DERECHA` (`#4`).
   * Girar el teléfono en plano horizontal (`Alpha`) → `GIRAR TORRE IZQUIERDA` (`#10`) / `DERECHA` (`#12`).
   * Sacudida vertical breve hacia arriba / abajo → `MOVER BRAZO ARRIBA` (`#1`) / `ABAJO` (`#3`).
   * Volver a postura neutral → `DETENER` (`#0`).
4. Si algún eje resulta invertido en tu dispositivo, ajusta únicamente `APP_CONFIG.SENSOR_SIGNS` en `assets/js/config.js`.

## 3. Prueba en Modo Red con cliente WSS externo (Postman)

1. Abre una conexión WebSocket independiente en Postman hacia `wss://vehiculo-iot-api.duckdns.org/ws/vehiculos/1` y confirma la recepción de `estado_inicial`.
2. En el teléfono, desactiva **Modo local** (pasa a `DESARMADO`).
3. Mantén presionado **MANTENER PARA HABILITAR CONTROL** en posición neutral hasta que el estado cambie a `ARMADO`.
4. Ejecuta cada gesto y valida en paralelo:
   * **Teléfono:** `Gesto` → `Solicitud enviada` → `HTTP 201 Aceptado` → `Último evento WSS` + `Correlacionado`.
   * **Postman:** recepción en tiempo real del JSON `movimiento_individual` (o `detener`) con `id_vehiculo: 1`, `codigo`, `id_comando`, `orden_id` y `timestamp`.
5. Suelta el botón de habilitación o presiona **DETENER PRIORITARIO** y verifica que el sistema pase a `DESARMADO` y publique el evento `detener` (`codigo: 0`).
