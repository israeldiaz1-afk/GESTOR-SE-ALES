'use strict';
/* Carga en Node los mismos scripts de la app (js/…) dentro de un contexto vm con lo mínimo
   del navegador: canvas (@napi-rs/canvas), ONNX Runtime (onnxruntime-node) y fetch de archivos
   locales. Así el motor del PC usa el mismo detector, seguimiento, filtro de luces,
   identificación y catálogo que la app, sin copiar código. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const os = require('os');
const { createCanvas, ImageData } = require('@napi-rs/canvas');
const ortNode = require('onnxruntime-node');

const ROOT = path.join(__dirname, '..');

const SCRIPTS = [
  'js/catalog.js', 'js/config.js',
  'js/detection/classMapper.js', 'js/detection/signTracker.js',
  'js/detection/yoloDetector.js', 'js/detection/fastDetector.js', 'js/detection/detector.js',
  'js/recording/routeLog.js', 'js/recording/routeProcessor.js',
];

/* @napi-rs/canvas dibuja un lienzo en otro de forma diferida: el destino guarda una instantánea
   del lienzo de origen entero. Cada recorte o ventana que conserva el seguimiento retenía así un
   fotograma completo (8 MB) y el motor llegaba a varios GB. Aquí, si el origen es otro lienzo,
   se copian solo los píxeles de la zona (getImageData) y se dibuja desde una copia de ese tamaño. */
function lienzo(w = 300, h = 150) {
  const c = createCanvas(w, h);
  const getContext = c.getContext.bind(c);
  let wrapped = null;
  c.getContext = (...a) => {
    const ctx = getContext(...a);
    if (wrapped) return wrapped;
    const draw = ctx.drawImage.bind(ctx);
    ctx.drawImage = (src, ...r) => {
      if (!src || !src.__lienzo) return draw(src, ...r);
      let sx = 0, sy = 0, sw = src.width, sh = src.height, dx, dy, dw, dh;
      if (r.length === 2) { [dx, dy] = r; dw = sw; dh = sh; }
      else if (r.length === 4) { [dx, dy, dw, dh] = r; }
      else { [sx, sy, sw, sh, dx, dy, dw, dh] = r; }
      // Limitar la zona al origen (drawImage recorta; getImageData no)
      const x0 = Math.max(0, Math.floor(sx)), y0 = Math.max(0, Math.floor(sy));
      const x1 = Math.min(src.width, Math.ceil(sx + sw)), y1 = Math.min(src.height, Math.ceil(sy + sh));
      if (x1 <= x0 || y1 <= y0) return;
      const px = src.getContext('2d').getImageData(x0, y0, x1 - x0, y1 - y0);
      const exact = x0 === sx && y0 === sy && x1 - x0 === sw && y1 - y0 === sh && dw === sw && dh === sh &&
                    Number.isInteger(dx) && Number.isInteger(dy);
      if (exact) return ctx.putImageData(px, dx, dy);
      const tmp = createCanvas(x1 - x0, y1 - y0);
      tmp.getContext('2d').putImageData(px, 0, 0);
      const kx = dw / sw, ky = dh / sh;
      return draw(tmp, 0, 0, x1 - x0, y1 - y0, dx + (x0 - sx) * kx, dy + (y0 - sy) * ky, (x1 - x0) * kx, (y1 - y0) * ky);
    };
    wrapped = ctx;
    return ctx;
  };
  c.__lienzo = true;
  return c;
}

function crearEntorno({ hilos, log = () => {} } = {}) {
  const threads = hilos || Math.max(1, Math.min(os.cpus().length - 1, 8));
  const resolve = u => path.resolve(ROOT, String(u).replace(/^file:\/\/\/?/, '').replace(/^\.\//, ''));

  // onnxruntime-node con la misma API que ort web; las rutas relativas son del repositorio
  const ort = {
    // Los arrays creados dentro del vm son de otro «realm»: se pasa una vista del mismo buffer
    Tensor: function (type, data, dims) {
      if (ArrayBuffer.isView(data) && type === 'float32') data = new Float32Array(data.buffer, data.byteOffset, data.length);
      return new ortNode.Tensor(type, data, dims);
    },
    env: { wasm: {} },
    InferenceSession: {
      create: (url, _opts) => ortNode.InferenceSession.create(resolve(url), {
        executionProviders: ['cpu'], graphOptimizationLevel: 'all',
        intraOpNumThreads: threads, interOpNumThreads: 1, executionMode: 'sequential',
      }),
    },
  };

  const fakeFetch = async (url) => {
    const p = resolve(url);
    const ok = fs.existsSync(p);
    return { ok, status: ok ? 200 : 404,
             json: async () => JSON.parse(fs.readFileSync(p, 'utf8')),
             text: async () => fs.readFileSync(p, 'utf8') };
  };

  const sandbox = {
    console, setTimeout, clearTimeout, performance,
    document: { createElement: () => lienzo(), baseURI: 'file:///' + ROOT.replace(/\\/g, '/') + '/' },
    navigator: { hardwareConcurrency: os.cpus().length },
    fetch: fakeFetch, URL,
    Logger: { info: m => log('info', m), warn: (...a) => log('warn', a.join(' ')), error: (...a) => log('error', a.join(' ')) },
    Geo: { getPos: () => null },
    ort,
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const rel of SCRIPTS) vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
  // Detector.init carga además el detector de color, que el motor no usa
  vm.runInContext('var ObjectDetector = { load: async () => {}, isReady: () => true };', ctx);
  const get = n => vm.runInContext(n, ctx);
  return { get, ImageData, createCanvas: lienzo, threads, ROOT };
}

module.exports = { crearEntorno };
