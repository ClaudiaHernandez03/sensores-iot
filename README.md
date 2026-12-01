# Práctica 5.2: Electrónica Sensorial para IoT

**Aplicación web móvil independiente para el control virtual de la Excavadora IoT CAT-320 mediante giroscopio (`DeviceOrientationEvent`) y acelerómetro (`DeviceMotionEvent`), comunicada con FastAPI, Amazon RDS MySQL y WebSockets (WSS) en AWS.**

* **Desarrolladora:** Claudia America Hernandez Jimenez (`L21200607`)
* **Asignatura:** Internet de las Cosas (IoT) · 2026
* **Vehículo de pruebas:** Excavadora IoT CAT-320 (`id_vehiculo: 1`, ESP8266 — *sin hardware conectado en esta práctica*)
* **Backend AWS:** `https://vehiculo-iot-api.duckdns.org` (Swagger: `/docs`, OpenAPI: `/openapi.json`)
* **WebSocket AWS:** `wss://vehiculo-iot-api.duckdns.org/ws/vehiculos/1`
* **Autenticación:** Esquema abierto sin `x-api-key`, consistente con los frontends existentes (Prácticas 4.1 y 5.1)

---

## 1. Arquitectura y Flujo

La aplicación aplica separación estricta de responsabilidades (**SOLID**: SRP, OCP, DIP). Los motores de interpretación (`orientation-engine.js`, `shake-engine.js`) y el controlador de seguridad (`command-controller.js`) son **puros e independientes del DOM y de la red**.

```text
Teléfono (deviceorientation / devicemotion)
   │
   ▼
sensor-manager.js (HTTPS, permisos iOS, pantalla, tara neutral, filtro EMA, eje vertical del mundo)
   ├──► orientation-engine.js (Beta, Gamma, Alpha circular, zona muerta, histéresis, conflictos)
   └──► shake-engine.js       (Aceleración vertical + frenado 100–300 ms, bloqueo 800 ms)
           │
           ▼
command-controller.js (FSM: LOCAL / DESARMADO / ESPERANDO_NEUTRAL / ARMADO / ENVIANDO / ERROR)
   │   ├── Habilitación mantenida + neutral obligatorio + 1 movimiento activo + STOP prioritario
   ▼
app.js (orquestación, catálogo dinámico RDS, trazabilidad Gesto → Solicitud → HTTP → WSS)
   ├──► api-client.js (Fetch + AbortController, GET /health, GET /comandos, POST /movimientos, POST /detener)
   ├──► ws-client.js  (WSS nativo, reconexión exponencial, filtrado por vehículo/tipo y correlación)
   └──► ui.js         (Bootstrap 5, teléfono 3D, brújula relativa, indicadores API/WSS/RDS, consola textContent)
```

---

## 2. Árbol de Archivos

```text
practica-5-2-sensores-iot/
├── .gitignore
├── index.html
├── README.md
├── assets/
│   ├── css/
│   │   └── styles.css
│   ├── icons/
│   │   └── favicon.svg
│   └── js/
│       ├── config.js
│       ├── api-client.js
│       ├── ws-client.js
│       ├── sensor-manager.js
│       ├── orientation-engine.js
│       ├── shake-engine.js
│       ├── command-controller.js
│       ├── ui.js
│       └── app.js
├── docs/
│   └── GUIA_PRUEBAS_MOVIL.md
└── tests/
    ├── stage2.test.mjs
    └── stage3_4.test.mjs
```

---

## 3. Tecnologías

* **HTML5** semántico y accesible (`aria-pressed`, `aria-live`, `role="status"`, `role="log"`).
* **CSS3** móvil-first con representación 3D del teléfono y brújula SVG relativa.
* **Bootstrap 5.3.3** (vía CDN, sin frameworks JS adicionales).
* **JavaScript ES6+** modular nativo (`type="module"`).
* **Node.js `node:test`** nativo para pruebas automatizadas (cero dependencias externas).

---

## 4. Instalación y Ejecución Local

No requiere instalar paquetes ni compilación.

1. Sirve la carpeta con un servidor estático local (por ejemplo, desde `practica-5-2-sensores-iot/`):
   ```powershell
   python -m http.server 8080
   ```
2. Abre `http://localhost:8080` en el navegador (el simulador de escritorio funciona en **Modo Local** sin transmitir a AWS).
3. Para ejecutar todas las pruebas automatizadas:
   ```powershell
   node --test tests/stage2.test.mjs tests/stage3_4.test.mjs
   ```

---

## 5. Configuración y Contratos Reales

Centralizados en [assets/js/config.js](assets/js/config.js):

* **Diagnóstico API:** `GET /health` *(solo confirma que FastAPI responde; no valida MySQL RDS)*.
* **Catálogo dinámico RDS:** `GET /api/vehiculos/1/comandos` *(extrae `resultados[]` y actualiza los `id_comando` vigentes; si falla o falta un movimiento obligatorio, bloquea el armado en Modo Red y muestra el indicador RDS como error/parcial)*.
* **Envío de movimientos:** `POST /api/movimientos` con `{ id_vehiculo: 1, id_comando, origen: "MOBILE_SENSOR_APP" }`.
* **Parada prioritaria:** `POST /api/vehiculos/1/detener` con `{ origen: "MOBILE_SENSOR_APP", esperar_confirmacion_ms: 120 }`.
* **WebSocket:** `wss://vehiculo-iot-api.duckdns.org/ws/vehiculos/1` (filtra por `id_vehiculo` y tipo de evento reconocido; correlaciona por `codigo`, `id_comando`, `origen` y `timestamp`).

---

## 6. Tabla de Gestos, Movimientos y Controles

| Entrada / Sensor | Comando IoT | Código | Canal |
| :--- | :--- | :---: | :--- |
| **Beta hacia delante** | Avanzar | `9` | `POST /api/movimientos` |
| **Beta hacia atrás** | Retroceder | `11` | `POST /api/movimientos` |
| **Gamma izquierda / derecha** | Girar izquierda / derecha (orugas) | `2` / `4` | `POST /api/movimientos` |
| **Alpha izquierda / derecha** | Girar torre izquierda / derecha (cabina) | `10` / `12` | `POST /api/movimientos` |
| **Sacudida vertical arriba / abajo** | Mover brazo arriba / abajo | `1` / `3` | `POST /api/movimientos` (pulso 500 ms + `DETENER`) |
| **Posición neutral o conflicto** | **Detener** | `0` | `POST /api/vehiculos/1/detener` |
| **Botones táctiles** | Velocidad, Sonido, Demo, Luz | `5`, `6`, `7`, `8` | `POST /api/movimientos` (solo si está `ARMADO`) |

---

## 7. Parámetros de Sensibilidad (ajustables en `config.js`)

| Parámetro | Valor inicial | Propósito |
| :--- | :---: | :--- |
| `TRACKS_DEADZONE_DEG` | `10°` | Zona muerta para Beta y Gamma (orugas) |
| `CABIN_DEADZONE_DEG` | `15°` | Zona muerta para Alpha (cabina/torre) |
| `hysteresisDeg` | `2°` | Histéresis de salida en `OrientationEngine` |
| `STABILITY_MS` | `250 ms` | Permanencia mínima antes de emitir un movimiento |
| `SHAKE_THRESHOLD_MS2` | `5 m/s²` | Umbral mínimo de aceleración vertical y frenado |
| `SHAKE_WINDOW_MIN_MS` / `MAX_MS` | `100–300 ms` | Ventana válida entre primera fase y frenado |
| `SHAKE_LOCKOUT_MS` | `800 ms` | Bloqueo posterior para evitar doble conteo |
| `SHAKE_PULSE_MS` | `500 ms` | Duración del pulso simulado del brazo / controles táctiles |
| `SENSOR_LOSS_TIMEOUT_MS` | `350 ms` | Tolerancia antes de desarmar por pérdida de señal |
| `NOISE_FILTER_ALPHA` | `0.35` | Factor del filtro paso bajo EMA |

---

## 8. Pruebas Automatizadas Ejecutadas

Ejecutadas con `node --test tests/stage2.test.mjs tests/stage3_4.test.mjs` (**61 aprobadas, 0 fallidas**):

* **`tests/stage2.test.mjs` (45 pruebas):** neutral, ruido en zona muerta, los 6 ejes de orientación, histéresis, conflictos, datos inválidos/nulos, cruce circular `359°/0°`, sacudida arriba/abajo, ventana `100–300 ms`, bloqueo `800 ms`, FSM completo (inicio local/desarmado, neutral obligatorio, estabilidad `250 ms`, un solo movimiento activo, `STOP` prioritario con envío en vuelo, pérdida de sensores/WSS/API, sin reproducción al reconectar, fallo de `STOP` en estado `ERROR`).
* **`tests/stage3_4.test.mjs` (16 pruebas):** extracción y resolución dinámica del catálogo RDS (`{ resultados: [...] }`), filtrado y correlación WSS, permisos denegados iOS, contexto no HTTPS, datos nulos/atrasados, cambio de orientación de pantalla, controles táctiles (local vs. desarmado vs. armado vs. movimiento activo), fallo HTTP `503` + seguridad `textContent` sin `innerHTML`, y bloqueo del simulador en Modo Red.

---

## 9. Compatibilidad Móvil y Seguridad

* **HTTPS obligatorio:** Android Chrome y Safari iOS bloquean `deviceorientation` / `devicemotion` fuera de orígenes seguros (HTTPS / `localhost`). GitHub Pages provee HTTPS automáticamente.
* **iOS 13+ (Safari):** El botón **Activar sensores** invoca `DeviceOrientationEvent.requestPermission()` y `DeviceMotionEvent.requestPermission()` directamente desde el gesto de clic del usuario.
* **Android (Chrome/Edge):** Soporta lectura directa sobre HTTPS y normalización según `screen.orientation.angle`.
* **Seguridad:** No almacena ni expone claves AWS/RDS ni tokens; no accede a MySQL desde el navegador; sanitiza todo texto remoto con `textContent`; abortar una petición `fetch` en cliente no garantiza cancelar la ejecución en el servidor; aceptar un HTTP `200`/`201` o recibir un evento WSS **no afirma movimiento ni detención física** del ESP8266.

---

## 10. Limitaciones Conocidas

1. **Verificación de signos en teléfono físico:** `SENSOR_SIGNS` (`{ beta: -1, gamma: 1, alpha: 1 }`) debe comprobarse físicamente en un teléfono real (especialmente `alpha` y `beta` en Android vs. iOS).
2. **Sin diagnóstico RDS dedicado:** El backend solo expone `GET /health` para FastAPI; la disponibilidad de RDS se infiere consultando `GET /api/vehiculos/1/comandos`.
3. **Acelerómetro requerido para armar:** El controlador exige señal fresca de orientación y movimiento; dispositivos sin acelerómetro no podrán armarse en Modo Red.
4. **Watchdog de motores:** La temporización real y parada física ante caída total de red deben ejecutarse en el firmware del ESP8266.

---

## 11. Guía de Integración Futura con CONTROL (Práctica 4.1)

Para integrar este módulo sensorial en CONTROL (4.1) sin duplicar lógica ni modificar los contratos:

1. Reutilizar directamente `sensor-manager.js`, `orientation-engine.js`, `shake-engine.js` y `command-controller.js` como paquete independiente.
2. Inyectar en `CommandController` el despachador de CONTROL (`command.dispatcher.js`) mediante el callback `onDispatchCommand(cmd, isEmergency)` y compartir el catálogo ya cargado desde RDS (`setCatalog()`).
3. Implementar en CONTROL un **selector de fuente exclusiva** (`JOYSTICK` | `VISION_5_1` | `SENSORES_5_2`) que ejecute `DETENER` prioritario y desarme la fuente saliente antes de activar la entrante.
