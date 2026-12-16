'use strict';
const CACHE = 'roadsign-v2.13.6';
// Caché aparte para modelos y runtime ONNX (grandes): cache-first, se llenan al pedirlos
const MODELS_CACHE = 'roadsign-models-v1';
// Modelos, etiquetas y motor ONNX: se descargan en la instalación para que la IA
// funcione sin conexión desde la primera vez. Solo se bajan si aún no están.
const MODEL_ASSETS = [
  './models/model.onnx',
  './models/model_detector.onnx',
  './models/labels.json',
  './vendor/ort/ort.min.js',
  './vendor/ort/ort-wasm-simd-threaded.mjs',
  './vendor/ort/ort-wasm-simd-threaded.wasm',
];
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/main.css',
  './css/components.css',
  './css/detection.css',
  './css/evaluation.css',
  './css/responsive.css',
  './js/catalog.js',
  './js/config.js',
  './js/utils/debugPanel.js',
  './js/utils/logger.js',
  './js/utils/geo.js',
  './js/utils/image.js',
  './js/utils/export.js',
  './js/db.js',
  './js/evaluation/parameters.js',
  './js/evaluation/learning.js',
  './js/evaluation/evaluationEngine.js',
  './js/detection/objectDetector.js',
  './js/detection/signDetector.js',
  './js/detection/markingDetector.js',
  './js/detection/classMapper.js',
  './js/detection/yoloDetector.js',
  './js/detection/fastDetector.js',
  './js/detection/signTracker.js',
  './js/detection/detector.js',
  './js/camera.js',
  './js/recording/routeLog.js',
  './js/recording/routeStore.js',
  './js/recording/routeProcessor.js',
  './js/recording/routeSender.js',
  './js/ui/screens.js',
  './js/ui/detection-ui.js',
  './js/ui/evaluation-ui.js',
  './js/ui/export-ui.js',
  './js/ui/imageViewer.js',
  './js/ui/record-ui.js',
  './js/app.js',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => {
        // Intentar cachear cada asset individualmente para no fallar todo si uno da 404
        return Promise.allSettled(ASSETS.map(url => c.add(url)));
      })
      .then(() => caches.open(MODELS_CACHE))
      .then(mc => Promise.allSettled(MODEL_ASSETS.map(async url => {
        if (await mc.match(url)) return;          // ya descargado en una versión anterior
        const res = await fetch(url, { cache: 'reload' });
        if (res.ok && res.status === 200) await mc.put(url, res);
      })))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== MODELS_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // No interceptar recursos externos (CDN de ONNX Runtime, etc.)
  if (url.origin !== self.location.origin) return;

  // HEAD (la app comprueba así si existen los modelos): responder desde la caché
  // si hay copia, para que sin conexión no se den por ausentes.
  if (e.request.method === 'HEAD') {
    e.respondWith(
      caches.match(url.href, { ignoreSearch: true }).then(cached =>
        cached
          ? new Response(null, { status: 200, headers: cached.headers })
          : fetch(e.request)
      )
    );
    return;
  }

  // Solo interceptar GET
  if (e.request.method !== 'GET') return;

  // Abrir la app (también la instalada o con ?debug): servir index desde la caché.
  // Otras páginas (por ejemplo tools/) van a la red; solo sin conexión se cae a la app.
  if (e.request.mode === 'navigate') {
    e.respondWith(
      caches.match(e.request, { ignoreSearch: true })
        .then(cached => cached || fetch(e.request)
          .catch(() => caches.match('./', { ignoreSearch: true })))
    );
    return;
  }

  // Modelos y runtime ONNX (.onnx, .wasm, .mjs): cache-first en su propia caché.
  // No se precachean en install: se guardan la primera vez que se piden.
  if (/\.(onnx|wasm|mjs)$/.test(url.pathname)) {
    e.respondWith(
      caches.open(MODELS_CACHE).then(c =>
        c.match(e.request).then(cached => {
          if (cached) return cached;
          return fetch(e.request).then(res => {
            if (res.ok && res.status === 200) c.put(e.request, res.clone());
            return res;
          });
        })
      )
    );
    return;
  }

  e.respondWith(
    caches.match(e.request).then(cached => {
      if (cached) return cached;
      return fetch(e.request).then(res => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
        }
        return res;
      }).catch(() => cached); // fallback a caché si offline
    })
  );
});
