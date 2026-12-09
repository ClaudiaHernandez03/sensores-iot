# Control Sensorial IoT para Teleoperación Móvil

Aplicación web móvil modular para el control de un vehículo IoT mediante sensores inerciales del navegador (`DeviceOrientationEvent` y `DeviceMotionEvent`), con comunicación en tiempo real sobre HTTPS (REST) y WebSockets seguros (WSS).

* **Despliegue público:** https://claudiahernandez03.github.io/sensores-iot/
* **Backend REST:** `https://vehiculo-iot-api.duckdns.org` (Documentación: `/docs`, OpenAPI: `/openapi.json`)
* **Canal WebSocket:** `wss://vehiculo-iot-api.duckdns.org/ws/vehiculos/1`

---

## 1. Capacidades del Sistema

* **Interpretación de orientación 3D sin *gimbal lock*:** Desacoplamiento de ejes mediante cuaterniones (*Swing-Twist*) y compensación de rotación de pantalla.
* **Detección de sacudida vertical:** Reconocimiento de elevación y descenso breve con filtrado de rotaciones rápidas y bloqueo anti-rebote.
* **Control de seguridad determinista (FSM):** Estados `LOCAL`, `DESARMADO`, `ESPERANDO_NEUTRAL`, `ARMADO`, `ENVIANDO` y `ERROR`.
* **Protección contra movimientos involuntarios:** Botón de habilitación mantenida (hombre muerto), postura neutral obligatoria, histéresis por eje, dominancia de eje, desarme automático por pérdida de visibilidad/señal/red y parada prioritaria (`DETENER`).
* **Catálogo dinámico:** Resolución de `id_comando` vigente desde el backend manteniendo la trazabilidad `Gesto → Solicitud HTTP → Respuesta → Evento WSS`.
* **Simulador local de escritorio:** Permite validar gestos en **Modo Local** sin transmitir peticiones de red.

---

## 2. Arquitectura y Flujo

La arquitectura separa los motores matemáticos puros (`orientation-engine.js`, `shake-engine.js`) y la máquina de estados (`command-controller.js`) de la capa de red y del DOM:

```text
Sensores móviles (deviceorientation / devicemotion)
   │
   ▼
sensor-manager.js (HTTPS, permisos iOS, pantalla, tara neutral, filtro EMA, vector vertical)
   ├──► orientation-engine.js (Beta, Gamma, Alpha circular, zona muerta, histéresis, conflictos)
   └──► shake-engine.js       (Aceleración vertical + frenado, bloqueo anti-rebote)
           │
           ▼
command-controller.js (FSM: LOCAL / DESARMADO / ESPERANDO_NEUTRAL / ARMADO / ENVIANDO / ERROR)
   │   ├── Habilitación mantenida + neutral obligatorio + 1 movimiento activo + STOP prioritario
   ▼
app.js (orquestación, catálogo dinámico, trazabilidad y temporización de pulsos)
   ├──► api-client.js (Fetch + AbortController, /health, /comandos, /movimientos, /detener)
   ├──► ws-client.js  (WSS nativo, reconexión exponencial, filtrado por vehículo y correlación)
   └──► ui.js         (Bootstrap 5, modelo 3D CSS, brújula SVG, indicadores y consola segura)
```

---

## 3. Tecnologías Utilizadas

* **HTML5** semántico y accesible (`aria-pressed`, `aria-live`, `role="status"`, `role="log"`).
* **CSS3** *mobile-first* con vista única responsiva (`100dvh`), indicador 3D de orientación y brújula SVG.
* **Bootstrap 5.3.3** (vía CDN, sin frameworks JavaScript externos).
* **JavaScript ES6+** modular nativo (`type="module"`), sin paso de compilación ni dependencias de producción.
* **Node.js `node:test`** y `node:assert/strict` para pruebas unitarias y de integración.

---

## 4. Estructura del Proyecto

```text
sensores-iot/
├── .gitignore
├── index.html                          # Punto de entrada mínimo para GitHub Pages
├── README.md
└── assets/
    ├── css/
    │   └── styles.css                  # Estilos de la interfaz responsiva
    ├── docs/
    │   └── mobile-testing.md           # Guía de calibración móvil y correlación WSS
    ├── icons/
    │   └── favicon.svg                 # Icono vectorial de la aplicación
    ├── js/
    │   ├── api-client.js               # Cliente HTTP REST con AbortController
    │   ├── app.js                      # Orquestador principal
    │   ├── command-controller.js       # Máquina de estados finitos y seguridad
    │   ├── config.js                   # URLs, catálogo, umbrales y utilidades
    │   ├── orientation-engine.js       # Motor puro de inclinación y giro
    │   ├── sensor-manager.js           # Captura W3C, cuaterniones y filtrado EMA
    │   ├── shake-engine.js             # Motor puro de sacudida vertical
    │   ├── ui.js                       # Renderizado DOM seguro (textContent)
    │   └── ws-client.js                # Cliente WebSocket y correlación de eventos
    └── tests/
        ├── sensor-unit.test.mjs        # Pruebas unitarias (45 casos)
        └── sensor-integration.test.mjs # Pruebas de integración y estabilidad (27 casos)
```

---

## 5. Requisitos

* Navegador móvil moderno con soporte para `DeviceOrientationEvent` y `DeviceMotionEvent` sobre **HTTPS** (o `localhost` en desarrollo).
* Node.js 18+ (únicamente para ejecutar la suite de pruebas automatizadas).
* Servidor estático HTTP/HTTPS para ejecución local (por ejemplo Python 3 o cualquier servidor de archivos estáticos).

---

## 6. Configuración y Ejecución

No requiere instalación de paquetes ni proceso de *build*.

1. Servir la raíz del repositorio con un servidor estático local:
   ```powershell
   python -m http.server 8080
   ```
2. Abrir `http://localhost:8080` en el navegador. Por defecto inicia en **Modo Local** para pruebas seguras sin red.
3. Para pruebas en teléfono móvil real sobre HTTPS, consultar la guía en [assets/docs/mobile-testing.md](assets/docs/mobile-testing.md).

---

## 7. Configuración de Sensores Móviles

Los umbrales y parámetros de filtrado están centralizados en [assets/js/config.js](assets/js/config.js):

* **Orientación (`SENSOR_THRESHOLDS`):**
  * `BETA_DEADZONE_DEG`: `10°` (avance / retroceso).
  * `GAMMA_DEADZONE_DEG`: `10°` (giro de orugas izquierda / derecha).
  * `ALPHA_DEADZONE_DEG`: `15°` (giro de torre / cabina).
  * `HYSTERESIS_DEG`: `3°` | `STABILITY_MS`: `250 ms` | `NOISE_FILTER_ALPHA`: `0.25`.
  * `AXIS_DOMINANCE_RATIO`: `1.5` | `SENSOR_LOSS_TIMEOUT_MS`: `350 ms`.
* **Sacudida vertical (`MOBILE_SHAKE_THRESHOLDS`):**
  * `SHAKE_SIGN`: `-1` (arriba = subir brazo, abajo = bajar brazo).
  * `SHAKE_THRESHOLD_MS2`: `1.8 m/s²` | `SHAKE_BRAKE_THRESHOLD_MS2`: `1.5 m/s²`.
  * `SHAKE_WINDOW_MIN_MS`: `45 ms` | `SHAKE_WINDOW_MAX_MS`: `380 ms`.
  * `SHAKE_LOCKOUT_MS`: `1500 ms` | `SHAKE_PULSE_MS`: `1400 ms` | `SHAKE_MAX_ROTATION_DEG_S`: `260°/s`.
* **Signos de orientación (`SENSOR_SIGNS`):** `{ beta: -1, gamma: 1, alpha: 1 }`.

### Mapeo de Gestos y Controles

| Entrada / Sensor | Comando | Código | Canal |
| :--- | :--- | :---: | :--- |
| **Beta hacia delante / atrás** | Avanzar / Retroceder | `1` / `2` | `POST /api/movimientos` |
| **Gamma izquierda / derecha** | Girar izquierda / derecha | `3` / `4` | `POST /api/movimientos` |
| **Alpha izquierda / derecha** | Girar torre izquierda / derecha | `7` / `8` | `POST /api/movimientos` |
| **Sacudida vertical arriba / abajo** | Mover brazo arriba / abajo | `5` / `6` | `POST /api/movimientos` (pulso + `DETENER`) |
| **Postura neutral o conflicto** | Detener | `0` | `POST /api/vehiculos/1/detener` |
| **Botones táctiles** | Velocidad, Luz, Sonido, Demo | `9`, `10`, `11`, `12` | `POST /api/movimientos` (solo `ARMADO`) |

---

## 8. Comunicación con API y WebSocket

* **Diagnóstico API:** `GET /health` confirma disponibilidad del servicio FastAPI.
* **Catálogo dinámico:** `GET /api/vehiculos/1/comandos` obtiene los `id_comando` activos desde base de datos; si falla o falta un comando requerido, el armado en Modo Red permanece bloqueado.
* **Despacho de movimientos:** `POST /api/movimientos` con `{ id_vehiculo: 1, id_comando, origen: "MOBILE_SENSOR_APP" }`.
* **Parada prioritaria:** `POST /api/vehiculos/1/detener` con `{ origen: "MOBILE_SENSOR_APP", esperar_confirmacion_ms: 120 }`.
* **WebSocket:** `wss://vehiculo-iot-api.duckdns.org/ws/vehiculos/1` recibe eventos en tiempo real (`estado_inicial`, `movimiento_individual`, `detener`, `detencion_confirmada`, entre otros) y los correlaciona con la última solicitud HTTP enviada.

---

## 9. Ejecución de Pruebas

Ejecutar todas las pruebas automatizadas (72 pruebas en total, sin dependencias externas):

```powershell
node --test assets/tests/sensor-unit.test.mjs assets/tests/sensor-integration.test.mjs
```

* **`assets/tests/sensor-unit.test.mjs` (45 pruebas):** Motores puros de orientación y sacudida, histéresis, conflictos, datos inválidos, cruce circular `359°/0°` y máquina de estados `CommandController`.
* **`assets/tests/sensor-integration.test.mjs` (27 pruebas):** Resolución dinámica de catálogo, correlación WSS, permisos iOS, contexto HTTPS, rotación de pantalla, cuaterniones sin *gimbal lock*, controles táctiles, signos de brazo, pulsos y sanitización DOM.

---

## 10. Consideraciones de Seguridad

* **Contexto seguro obligatorio:** Los navegadores móviles restringen `deviceorientation` y `devicemotion` a orígenes HTTPS o `localhost`.
* **Sin secretos en cliente:** El frontend no almacena credenciales, tokens privados ni conexiones directas a base de datos.
* **Prevención XSS:** Toda actualización de consola, telemetría y mensajes remotos utiliza exclusivamente `textContent`.
* **Confirmación física:** Una respuesta HTTP `200`/`201` o un evento WebSocket emitido por el servidor indica aceptación lógica en backend, no confirmación física de actuadores; antes de operar hardware real debe existir un *watchdog* físico en el microcontrolador.
