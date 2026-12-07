# RoadSign Evaluator — guía para Claude Code

PWA de Israel (ingeniero de tráfico municipal, Zaragoza) para inventariar y evaluar señales de tráfico desde el móvil con IA local. Producción: https://gestor-se-ales.pages.dev (Cloudflare Pages, despliegue automático desde `main`). Móvil de pruebas: Samsung A56 con Chrome.

## Reglas

- Stack fijo: HTML, CSS y JS vanilla. Scripts clásicos (IIFE globales) cargados en orden desde `index.html`. Sin módulos ES, sin bundler, sin dependencias npm en la app.
- Coste 0. Nada que requiera pagar; si algo depende de un plan gratuito con límites, avisar.
- Nunca trabajar en `main`: una rama por fase o cambio. Cloudflare crea una vista previa por rama (`https://<rama>.gestor-se-ales.pages.dev`). Se une a `main` solo tras probar en el A56.
- Códigos de señal: solo los de `js/catalog.js`, que sigue el catálogo oficial del Reglamento General de Circulación (versión consolidada, BOE 17/06/2025). No inventar códigos; las entradas con `revisar: true` están pendientes de verificar.
- No presentar estimaciones como medidas: la retrorreflexión desde foto es un índice relativo; altura y distancia lateral son aproximadas.
- Antes de cerrar un cambio: `node tests/run.js` y `node --check` sobre los JS tocados. Si cambias JS o CSS, añade el archivo a `ASSETS` de `sw.js` si es nuevo y sube la versión de caché.
- Comentarios y textos de interfaz en español. No añadir funciones que no se han pedido.
- Documentos que aporte Israel (PDF, DOCX, XLSX): convertir a Markdown con MarkItDown antes de leerlos.

## Arquitectura

Vídeo: cámara (ideal 1920×1080) → canvas a resolución completa + canvas reducido de análisis (480 px) → detector rápido → `SignTracker` (asociación con caducidad, mejor fotograma, recorte desde el canvas completo) → al evaluar, identificación del recorte con el modelo de 55 clases → `ClassMapper` + `catalog.js` → propuesta de evaluación → validación o corrección del inspector → IndexedDB → exportación.

| Archivo | Función |
| --- | --- |
| `js/camera.js` | getUserMedia, cámara trasera |
| `js/detection/detector.js` | Bucle de vídeo, detección de foto, identificación |
| `js/detection/fastDetector.js` | YOLOv8n 1 clase, entrada 480, `models/model_detector.onnx` (FP32) |
| `js/detection/yoloDetector.js` | YOLOv8s 55 clases, entrada 640, `models/model.onnx` (INT8 dinámico); carga ONNX Runtime |
| `js/detection/signTracker.js` | Seguimiento y selección del mejor recorte |
| `js/catalog.js`, `js/detection/classMapper.js` | Etiqueta del modelo → código oficial, valor, categoría |
| `js/evaluation/*` | 9 parámetros ponderados, propuesta por reglas, aprendizaje por correcciones |
| `js/db.js` | IndexedDB `roadsign_db` |
| `js/utils/export.js` | CSV, JSON, KML, HTML |
| `sw.js` | Caché de la app y caché de modelos (cache-first) |
| `vendor/ort/` | ONNX Runtime Web 1.20.1 local, WASM multihilo (COOP/COEP en `_headers`) |
| `colab/` | Cuadernos de entrenamiento (Kaggle con GPU gratuita) |
| `tests/run.js` | Pruebas en Node sin dependencias |

Diagnóstico en el móvil: añadir `?debug` a la URL muestra el panel 🐞 (chrome://inspect por USB no funciona en el equipo de Israel). WebGL se descartó por cuelgues; solo WASM.

## Hoja de ruta

0. Datos fiables (seguimiento, recortes, catálogo oficial, Wake Lock, offline).
1. Grabar en ruta (vídeo + GPS/rumbo con el mismo reloj) y procesar después en el móvil; inferencia en Web Worker.
2. Inventario: señal física + inspecciones, deduplicación por código y radio de 10–15 m, revisión en tarjetas, mapa, GeoJSON y dataset YOLO.
3. Modelos propios: clasificador de recortes con señales urbanas de Zaragoza, cuantización QDQ, prueba de WebGPU.
4. Estado visible (color CIELAB, pintadas, ocultación, inclinación), protocolo nocturno, acción por señal.
5. Opcional: app nativa.

Cada fase se valida con el vídeo de referencia (señales contadas a mano) antes de unirla a `main`.
