'use strict';
// Pruebas sin dependencias: node tests/run.js
// Carga los scripts clásicos de js/ con fs + vm en un contexto con stubs mínimos.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');

// ── Stubs ──
let imageDataCalls = [];
function fakeCanvas() {
  const c = { width: 300, height: 150 };
  const ctx = {
    imageSmoothingQuality: 'low',
    drawImage() {},
    getImageData(x, y, w, h) { imageDataCalls.push([w, h]); return { data: new Uint8ClampedArray(Math.max(0, w) * Math.max(0, h) * 4) }; },
  };
  c.getContext = () => ctx;
  return c;
}
const Geo = { getPos: () => null };
const sandbox = {
  console,
  document: { createElement: () => fakeCanvas() },
  Logger: { info() {}, warn() {}, error() {} },
  Geo,
  navigator: {},
  URL, URLSearchParams,
};
sandbox.window = sandbox;
const ctx = vm.createContext(sandbox);

function load(rel) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
}
const get = expr => vm.runInContext(expr, ctx);

['js/catalog.js', 'js/config.js', 'js/detection/classMapper.js', 'js/detection/signTracker.js',
 'js/evaluation/parameters.js'].forEach(load);
// Learning y DB se sustituyen por stubs mínimos para probar EvaluationEngine
vm.runInContext('const Learning = { adjustAll:(t,v)=>v }; const DB = {};', ctx);
load('js/evaluation/evaluationEngine.js');

const SignTracker = get('SignTracker');
const ClassMapper = get('ClassMapper');
const EvaluationEngine = get('EvaluationEngine');
const Catalog = get('Catalog');
const SIGN_CATALOG = get('SIGN_CATALOG');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}

const AW = 480, AH = 270;
const small = () => ({ width: AW, height: AH, getContext: fakeCanvas().getContext });
const full = () => { const c = fakeCanvas(); c.width = 1920; c.height = 1080; return c; };
// Detección con centro (cx,cy) y ancho wr normalizados (bbox en coords del canvas reducido)
function det(cx, cy, wr, extra = {}) {
  const w = wr * AW, h = w;
  return Object.assign({ bbox: [cx * AW - w / 2, cy * AH - h / 2, w, h], score: 0.8, color: 'gray' }, extra);
}
function feed(dets, now) { SignTracker.update(dets, small(), AW, AH, full(), now); }

console.log('SignTracker');
test('dos señales distintas en la misma zona separadas 60 s → 2 tracks', () => {
  SignTracker.reset(); SignTracker.setMinSize(0.012);
  let t = 1000;
  for (let i = 0; i < 4; i++, t += 100) feed([det(0.5, 0.5, 0.1)], t);
  t += 60000;
  for (let i = 0; i < 4; i++, t += 100) feed([det(0.5, 0.5, 0.1)], t);
  assert.strictEqual(SignTracker.getActiveCount(), 2);
  assert.strictEqual(SignTracker.getBestSigns().length, 2);
});

test('señal que cruza el encuadre de derecha a izquierda creciendo → 1 track con 10 apariciones', () => {
  SignTracker.reset();
  for (let i = 0; i < 10; i++) {
    const cx = 0.9 - 0.8 * (i / 9);         // 0.9 → 0.1
    const wr = 0.05 + 0.10 * (i / 9);       // creciendo
    feed([det(cx, 0.5, wr)], 5000 + i * 100);
  }
  assert.strictEqual(SignTracker.getActiveCount(), 1);
  const best = SignTracker.getBestSigns();
  assert.strictEqual(best.length, 1);
  assert.strictEqual(best[0].timesDetected, 10);
});

test('a 3 fps, señal que cruza de 0,05 a 0,95 en 1,2 s → 1 track con 4 apariciones', () => {
  SignTracker.reset();
  for (let i = 0; i < 4; i++) feed([det(0.05 + 0.75 * (i * 0.333), 0.4, 0.06)], 1000 + i * 333);
  assert.strictEqual(SignTracker.getActiveCount(), 1);
  assert.strictEqual(SignTracker.getBestSigns()[0].timesDetected, 4);
});

test('a 3 fps, dos señales separadas 0,2 moviéndose en paralelo → 2 tracks sin cruzarse', () => {
  SignTracker.reset();
  // Tamaños distintos (0,05 y 0,08) para detectar un cruce: cada pista debe conservar el suyo
  for (let i = 0; i < 4; i++) {
    const x = 0.3 + 0.15 * i;
    feed([det(x, 0.4, 0.05), det(x + 0.2, 0.4, 0.08)], 1000 + i * 333);
  }
  assert.strictEqual(SignTracker.getActiveCount(), 2);
  const b = SignTracker.getBestSigns();
  assert.ok(b.every(s => s.timesDetected === 4));
  const ws = Array.from(b, s => Math.round(s.bbox[2])).sort((p, q) => p - q);
  assert.deepStrictEqual(ws, [96, 154]);
});

test('a 3 fps, señal nueva que aparece donde se fue otra mucho más grande → 2 tracks', () => {
  SignTracker.reset();
  for (let i = 0; i < 3; i++) feed([det(0.8, 0.4, 0.2)], 1000 + i * 333);
  feed([det(0.6, 0.4, 0.04)], 2000);
  assert.strictEqual(SignTracker.getActiveCount(), 2);
});

test('dos señales simultáneas en lados opuestos → 2 tracks', () => {
  SignTracker.reset();
  for (let i = 0; i < 5; i++) feed([det(0.15, 0.5, 0.08), det(0.85, 0.5, 0.08)], 100 + i * 100);
  assert.strictEqual(SignTracker.getActiveCount(), 2);
  assert.strictEqual(SignTracker.getBestSigns().length, 2);
});

test('una detección aislada (1 aparición) no sale en getBestSigns() por defecto', () => {
  SignTracker.reset();
  feed([det(0.5, 0.5, 0.1)], 100);
  assert.strictEqual(SignTracker.getActiveCount(), 1);
  assert.strictEqual(SignTracker.getBestSigns().length, 0);
  assert.strictEqual(SignTracker.getBestSigns(1).length, 1);
});

test('setMinHits cambia el mínimo por defecto', () => {
  SignTracker.reset();
  feed([det(0.5, 0.5, 0.1)], 100);
  SignTracker.setMinHits(1);
  assert.strictEqual(SignTracker.getBestSigns().length, 1);
  SignTracker.setMinHits(3);
});

test('classId distinto no se fusiona; undefined casa con undefined', () => {
  SignTracker.reset();
  for (let i = 0; i < 3; i++) feed([det(0.5, 0.5, 0.1, { classId: 1 }), det(0.5, 0.5, 0.1, { classId: 2 })], i * 100);
  assert.strictEqual(SignTracker.getActiveCount(), 2);
  SignTracker.reset();
  for (let i = 0; i < 3; i++) feed([det(0.5, 0.5, 0.1)], i * 100);
  assert.strictEqual(SignTracker.getActiveCount(), 1);
});

test('una detección por track y frame (dos detecciones solapadas → 2 tracks)', () => {
  SignTracker.reset();
  feed([det(0.5, 0.5, 0.1)], 0);
  feed([det(0.5, 0.5, 0.1), det(0.52, 0.5, 0.1)], 100);
  assert.strictEqual(SignTracker.getActiveCount(), 2);
});

test('bbox en coordenadas completas, sourceW/H y recorte con margen 15 % (máx. 640 px)', () => {
  SignTracker.reset();
  // bbox 40×40 en 480 px → 160×160 en 1920 px; con margen 208×208
  const d = { bbox: [100, 100, 40, 40], score: 0.9 };
  for (let i = 0; i < 3; i++) feed([d], i * 100);
  const s = SignTracker.getBestSigns()[0];
  assert.deepStrictEqual(Array.from(s.bbox), [400, 400, 160, 160]);
  assert.strictEqual(s.sourceW, 1920);
  assert.strictEqual(s.sourceH, 1080);
  assert.strictEqual(s.crop.width, 208);
  assert.strictEqual(s.crop.height, 208);
  // ventana de identificación 640×640 a resolución nativa, con la caja dentro
  assert.strictEqual(s.idWin.width, 640);
  assert.strictEqual(s.idWin.height, 640);
  assert.deepStrictEqual(Array.from(s.idBox), [240, 240, 160, 160]);
  // bbox grande: lado mayor limitado a 640 conservando proporción
  SignTracker.reset();
  const big = { bbox: [100, 50, 200, 100], score: 0.9 };
  for (let i = 0; i < 3; i++) feed([big], i * 100);
  const c = SignTracker.getBestSigns()[0].crop;
  assert.strictEqual(Math.max(c.width, c.height), 640);
  assert.ok(Math.abs(c.width / c.height - (800 * 1.3) / (400 * 1.3)) < 0.02);
});

console.log('ClassMapper / catálogo');
const labels = JSON.parse(fs.readFileSync(path.join(ROOT, 'models/labels.json'), 'utf8'));
test('hay 55 etiquetas y todas tienen entrada en el catálogo', () => {
  assert.strictEqual(labels.length, 55);
  for (const l of labels) assert.ok(Catalog.MODEL_LABEL_TO_SIGN[l], 'falta ' + l);
  assert.strictEqual(Object.keys(Catalog.MODEL_LABEL_TO_SIGN).length, 55);
});
test('forb_speed_over_30 → R-301 valor 30', () => {
  const m = ClassMapper.map({ label: 'forb_speed_over_30', score: 0.9 });
  assert.strictEqual(m.codigo, 'R-301');
  assert.strictEqual(m.valor, 30);
  assert.strictEqual(m.signType, 'R-301_30');
  assert.strictEqual(m.modelLabel, 'forb_speed_over_30');
  assert.strictEqual(m.category, 'velocidad');
});
test('prio_priority_road → R-3', () => {
  const m = ClassMapper.map({ label: 'prio_priority_road' });
  assert.strictEqual(m.codigo, 'R-3');
  assert.strictEqual(m.signType, 'R-3');
});
test('forb_ahead (sin código) → MODEL:forb_ahead', () => {
  const m = ClassMapper.map({ label: 'forb_ahead' });
  assert.strictEqual(m.codigo, null);
  assert.strictEqual(m.signType, 'MODEL:forb_ahead');
  assert.strictEqual(m.revisar, true);
});
test('claves signType únicas para etiquetas distintas', () => {
  const seen = new Map();
  for (const l of labels) {
    const k = ClassMapper.map({ label: l }).signType;
    assert.ok(!seen.has(k), `colisión ${k}: ${seen.get(k)} y ${l}`);
    seen.set(k, l);
  }
  assert.strictEqual(ClassMapper.map({ label: 'mand_left' }).signType, 'R-400_izquierda');
  assert.strictEqual(ClassMapper.map({ label: 'mand_pass_left_right' }).signType, 'R-401_ambos');
  assert.strictEqual(ClassMapper.map({ label: 'forb_weight_over_3.5t' }).signType, 'R-107_3.5');
});
test('SIGN_CATALOG contiene todas las claves, UNKNOWN y H_*', () => {
  for (const l of labels) assert.ok(SIGN_CATALOG[ClassMapper.map({ label: l }).signType], l);
  assert.ok(SIGN_CATALOG.UNKNOWN && SIGN_CATALOG.H_PASO && SIGN_CATALOG.H_CENTRO && SIGN_CATALOG.H_STOP);
  assert.strictEqual(SIGN_CATALOG['R-301_50'].valor, 50);
});

console.log('EvaluationEngine');
test('propose analiza el crop completo y calcula el área con sourceW×sourceH', () => {
  imageDataCalls = [];
  const crop = { width: 208, height: 208, getContext: fakeCanvas().getContext };
  const d = { signType: 'R-3', category: 'prioridad', confidence: 0.8, bbox: [400, 400, 192, 108], sourceW: 1920, sourceH: 1080, crop };
  const r = EvaluationEngine.propose(d, fakeCanvas());
  assert.deepStrictEqual(imageDataCalls[0], [208, 208]);
  assert.ok(r.values && typeof r.rating === 'number');
  // 192*108/(1920*1080)=0.01 → ni <0.005 ni >0.05: visibilidad = base (conf 0.8 → cl 4 → 5)
  assert.strictEqual(r.values.visibilidad, 5);
});

// ── Detector (bucle de vídeo): parar, reanudar e identificar ──
// Contexto propio con stubs de ONNX: la inferencia del detector rápido se
// resuelve a mano para simular una inferencia lenta en curso.
const dctx = vm.createContext({
  console, setTimeout, clearTimeout, performance,
  document: { createElement: () => fakeCanvas() },
  Logger: { info() {}, warn(...a) { console.log('    aviso:', ...a); }, error() {} },
  Geo, navigator: {}, ImageUtils: { cropToCanvas: () => fakeCanvas() },
});
vm.runInContext('var window = this;', dctx);
['js/catalog.js', 'js/config.js', 'js/detection/classMapper.js', 'js/detection/signTracker.js']
  .forEach(rel => vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), dctx, { filename: rel }));
vm.runInContext(`
  var fastQueue = [];   // resolvers pendientes de FastDetector.detect
  var yoloCalls = 0;
  var yoloNext = null;  // respuesta del identificador para la próxima llamada (si no, R-301 50 con 0,9)
  var yoloSeq = [];     // respuestas para las siguientes llamadas, en orden
  const FastDetector = { load: async () => {}, isAvailable: () => true,
    detect: () => new Promise(r => fastQueue.push(r)) };
  const YoloDetector = { load: async () => {}, isAvailable: () => true, isReady: () => true,
    detect: async () => { yoloCalls++; if (yoloSeq.length) return yoloSeq.shift(); if (yoloNext) { const r = yoloNext; yoloNext = null; return r; }
      return [{ label: 'forb_speed_over_50', score: 0.9, bbox: [0,0,10,10], classId: 1 }]; } };
  const ObjectDetector = { load: async () => {}, isReady: () => true, detect: () => [] };
`, dctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/detection/detector.js'), 'utf8'), dctx, { filename: 'js/detection/detector.js' });
const D = vm.runInContext('Detector', dctx);
const DTracker = vm.runInContext('SignTracker', dctx);
const fastQueue = () => vm.runInContext('fastQueue', dctx);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fakeVideo = { readyState: 4, paused: false, videoWidth: 1920, videoHeight: 1080 };
// Resuelve la inferencia pendiente con una señal en el centro
function resolveFast() {
  const q = fastQueue(); const r = q.shift();
  if (r) r([{ bbox: [220, 115, 40, 40], score: 0.9 }]);
  return !!r;
}
async function waitPending(ms = 2000) {
  const t = Date.now();
  while (fastQueue().length === 0) { if (Date.now() - t > ms) throw new Error('sin inferencia'); await sleep(10); }
}

const asyncTests = [];
function atest(name, fn) { asyncTests.push([name, fn]); }

atest('reanudar tras pausa (reset:false) conserva las señales; reset:true las borra', async () => {
  await D.init();
  let frames = 0;
  D.startLoop(fakeVideo, () => { frames++; }, { reset: true });
  for (let i = 0; i < 4; i++) { await waitPending(); resolveFast(); await sleep(5); }
  D.stopLoop(); await D.whenIdle();
  const n = DTracker.getBestSigns().length;
  assert.strictEqual(n, 1);
  D.startLoop(fakeVideo, () => {}, { reset: false });
  assert.strictEqual(DTracker.getBestSigns().length, 1, 'la pausa no debe borrar señales');
  D.stopLoop(); await sleep(5);
  for (const r of fastQueue().splice(0)) r([]);
  D.startLoop(fakeVideo, () => {}, { reset: true });
  assert.strictEqual(DTracker.getBestSigns().length, 0);
  D.stopLoop(); for (const r of fastQueue().splice(0)) r([]); await D.whenIdle();
});

atest('stopLoop: whenIdle espera la inferencia en curso y su resultado se descarta', async () => {
  let frames = 0;
  D.startLoop(fakeVideo, () => { frames++; }, { reset: true });
  await waitPending();
  D.stopLoop();                       // parar con la inferencia a medias
  let idle = false; const w = D.whenIdle().then(() => { idle = true; });
  await sleep(20);
  assert.strictEqual(idle, false, 'whenIdle no debe resolver con inferencia en curso');
  resolveFast(); await w;
  assert.strictEqual(frames, 0, 'tras parar no se llama a onFrame');
  assert.strictEqual(DTracker.getBestSigns(1).length, 0, 'tras parar no se alimenta el tracker');
  await sleep(700);
  assert.strictEqual(fastQueue().length, 0, 'el bucle parado no lanza más inferencias');
});

atest('identifySigns informa del avance y deja el código oficial', async () => {
  const crop = fakeCanvas();
  const signs = [{ id: 1, crop }, { id: 2, crop }];
  const prog = [];
  const out = await D.identifySigns(signs, (d, n) => prog.push(`${d}/${n}`));
  assert.deepStrictEqual(prog, ['0/2', '1/2', '2/2']);
  assert.strictEqual(out[0].codigo, 'R-301');
  assert.strictEqual(out[0].valor, 50);
});

atest('identifySigns con ventana: solo cuenta la detección que cubre la señal', async () => {
  const win = fakeCanvas(); win.width = 640; win.height = 640;
  vm.runInContext(`yoloNext = [
    { label: 'prio_stop', score: 0.95, bbox: [500, 500, 60, 60], classId: 40 },
    { label: 'prio_give_way', score: 0.7, bbox: [298, 302, 44, 40], classId: 38 }]`, dctx);
  const out = await D.identifySigns([{ id: 1, crop: fakeCanvas(), idWin: win, idBox: [300, 300, 40, 40] }]);
  assert.strictEqual(out[0].codigo, 'R-1');
  assert.strictEqual(out[0].idWin, null, 'la ventana se libera tras identificar');
});

atest('identifySigns con score < 0,5: sin código, para revisar y con sugerencia', async () => {
  const win = fakeCanvas(); win.width = 640; win.height = 640;
  vm.runInContext(`yoloNext = [{ label: 'forb_speed_over_30', score: 0.42, bbox: [300, 300, 40, 40], classId: 8 }]`, dctx);
  const out = await D.identifySigns([{ id: 1, crop: fakeCanvas(), idWin: win, idBox: [300, 300, 40, 40], signType: 'SEÑAL' }]);
  assert.strictEqual(out[0].codigo, null);
  assert.strictEqual(out[0].revisar, true);
  assert.strictEqual(out[0].signType, 'SEÑAL');
  assert.strictEqual(out[0].modelLabel, 'forb_speed_over_30');
  assert.ok(out[0].etiqueta.includes('¿'));
});

atest('identifySigns con 3 ventanas: gana la etiqueta con mayoría; sin mayoría, sin código', async () => {
  const w = () => { const c = fakeCanvas(); c.width = 640; c.height = 640; return { canvas: c, box: [300, 300, 40, 40] }; };
  const d = (label, score) => `[{ label: '${label}', score: ${score}, bbox: [300, 300, 40, 40], classId: 1 }]`;
  vm.runInContext(`yoloSeq = [${d('prio_give_way', 0.95)}, ${d('prio_stop', 0.9)}, ${d('prio_stop', 0.8)}]`, dctx);
  let out = await D.identifySigns([{ id: 1, crop: fakeCanvas(), idWins: [w(), w(), w()] }]);
  assert.strictEqual(out[0].codigo, 'R-2');
  assert.strictEqual(out[0].votos.ventanas, 3);
  vm.runInContext(`yoloSeq = [${d('warn_cyclists', 0.6)}, ${d('warn_speed_bumper', 0.55)}, ${d('warn_tram', 0.66)}]`, dctx);
  out = await D.identifySigns([{ id: 2, crop: fakeCanvas(), idWins: [w(), w(), w()], signType: 'SEÑAL' }]);
  assert.strictEqual(out[0].codigo, null, 'tres etiquetas distintas: sin código');
  assert.strictEqual(out[0].revisar, true);
});

// ── Grabación de recorridos (fase 1) ──
console.log('Grabación');
load('js/recording/routeLog.js');
const RouteLog = get('RouteLog');

test('pickMime: prefiere MP4 H.264 y cae a WebM', () => {
  assert.strictEqual(RouteLog.pickMime(() => true), 'video/mp4;codecs=avc1.640028');
  assert.strictEqual(RouteLog.pickMime(t => t.startsWith('video/webm')), 'video/webm;codecs=vp9');
  assert.strictEqual(RouteLog.pickMime(() => false), '');
  assert.strictEqual(RouteLog.pickMime(() => { throw new Error('x'); }), '');
  assert.strictEqual(RouteLog.extFor('video/mp4;codecs=avc1'), 'mp4');
  assert.strictEqual(RouteLog.extFor('video/webm;codecs=vp8'), 'webm');
});

test('gpsSample: tiempo de vídeo con la marca del fijo, no con la llegada', () => {
  const t0 = 1765530000000;
  const pos = { timestamp: t0 + 2500, coords: { latitude: 41.65, longitude: -0.88, accuracy: 5.8, heading: NaN, speed: 8.3 } };
  const g = RouteLog.gpsSample(pos, t0, t0 + 2673);
  assert.strictEqual(g.t, 2.5);
  assert.strictEqual(g.retraso, 173);
  assert.strictEqual(g.rumbo, null);
  assert.strictEqual(g.vel, 8.3);
  assert.strictEqual(g.lat, 41.65);
  // Posición anterior al inicio del vídeo: tiempo negativo
  assert.strictEqual(RouteLog.gpsSample({ timestamp: t0 - 1200, coords: pos.coords }, t0).t, -1.2);
});

test('summarize: número, intervalo, precisión y retraso medios', () => {
  const gps = [0.5, 1.0, 1.5, 2.0].map((t, i) => ({ t, acc: 4 + i, retraso: 150 + 10 * i }));
  const s = RouteLog.summarize(gps);
  assert.strictEqual(s.n, 4);
  assert.strictEqual(s.primero, 0.5);
  assert.strictEqual(s.intervalo, 0.5);
  assert.strictEqual(s.precision, 5.5);
  assert.strictEqual(s.retraso, 165);
  assert.strictEqual(RouteLog.summarize([]).n, 0);
});

test('routeId, formatos y espacio', () => {
  assert.strictEqual(RouteLog.routeId(new Date(2026, 11, 12, 10, 48, 31)), '2026-12-12_10-48-31');
  assert.strictEqual(RouteLog.formatDuration(145), '02:25');
  assert.strictEqual(RouteLog.formatDuration(3725), '1:02:05');
  assert.strictEqual(RouteLog.formatBytes(30.1e6), '30 MB');
  assert.strictEqual(RouteLog.formatBytes(3.6e9), '3,60 GB');
  // 10,8 GB libres a 8 Mbps, con 300 MB de margen: unos 175 min
  assert.strictEqual(RouteLog.minutesLeft(10.8e9), 175);
  assert.strictEqual(RouteLog.minutesLeft(100e6), 0);
});

test('trozos de vídeo: nombres ordenables y reconocibles', () => {
  assert.strictEqual(RouteLog.segmentName(3, 'mp4'), 'video-0003.mp4');
  assert.ok(RouteLog.isSegment('video-0012.webm'));
  assert.ok(!RouteLog.isSegment('gps.json'));
  const names = [12, 2, 0, 10].map(i => RouteLog.segmentName(i, 'mp4')).sort();
  assert.deepStrictEqual(names, ['video-0000.mp4', 'video-0002.mp4', 'video-0010.mp4', 'video-0012.mp4']);
});

test('tileLayout: vertical 1080×1920 → 2 teselas de 1080 con solape', () => {
  const J = x => JSON.parse(JSON.stringify(x));
  const t = J(RouteLog.tileLayout(1080, 1920));
  assert.deepStrictEqual(t, [{ x: 0, y: 0, s: 1080 }, { x: 0, y: 840, s: 1080 }]);
  const h = J(RouteLog.tileLayout(1920, 1080));
  assert.deepStrictEqual(h, [{ x: 0, y: 0, s: 1080 }, { x: 840, y: 0, s: 1080 }]);
  assert.strictEqual(RouteLog.tileLayout(720, 720).length, 1);
  // Cubren todo el lado largo
  const v = RouteLog.tileLayout(1080, 3000);
  assert.strictEqual(v[0].y, 0);
  assert.strictEqual(v[v.length - 1].y + 1080, 3000);
});

test('mergeDetections: quita duplicados del solape y la caja cortada por el borde', () => {
  const out = RouteLog.mergeDetections([
    { bbox: [100, 900, 60, 60], score: 0.8 },   // tesela 1
    { bbox: [101, 901, 60, 60], score: 0.7 },   // la misma en tesela 2
    { bbox: [500, 1070, 50, 10], score: 0.6 },  // cortada por el borde de la tesela 1
    { bbox: [500, 1060, 50, 50], score: 0.75 }, // entera en la tesela 2
    { bbox: [700, 300, 40, 40], score: 0.5 },   // otra señal
  ]);
  assert.strictEqual(out.length, 3);
  assert.deepStrictEqual(Array.from(out, d => d.score), [0.8, 0.75, 0.5]);
});

test('positionAt: interpola con el desfase y descarta las posiciones de red', () => {
  const gps = [
    { t: 9, lat: 41.0, lon: -0.9, acc: 8 },
    { t: 10, lat: 41.001, lon: -0.9, acc: 9 },
    { t: 10.5, lat: 42, lon: 0, acc: 110 },     // posición de red: fuera
    { t: 11, lat: 41.002, lon: -0.9, acc: 10 },
  ];
  // vídeo 11,6 s → GPS 10,5 s → a medio camino entre 10 y 11
  const p = RouteLog.positionAt(gps, 11.6);
  assert.ok(Math.abs(p.lat - 41.0015) < 1e-9);
  assert.strictEqual(p.acc, 10);
  assert.strictEqual(p.aprox, true);
  assert.strictEqual(RouteLog.positionAt(gps, 11.6, 0).lat, 41.002);
  assert.strictEqual(RouteLog.positionAt(gps, 30), null);   // muy lejos del último
  assert.strictEqual(RouteLog.positionAt([], 5), null);
});

test('isLight: piloto rojo encendido fuera; STOP al sol y señal blanca dentro', () => {
  // Imagen 20×20 de un color, con un bloque central opcional de otro
  const img = (bg, fg, frac) => {
    const w = 20, h = 20, d = new Uint8ClampedArray(w * h * 4);
    const k = Math.round(20 * Math.sqrt(frac)), a = (20 - k) >> 1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const c = (x >= a && x < a + k && y >= a && y < a + k) ? fg : bg, i = (y * w + x) * 4;
      d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = 255;
    }
    return RouteLog.lightFeatures(d, w, h, 0);
  };
  const dark = [40, 40, 45], redLit = [255, 40, 30], white = [240, 240, 240], redSign = [200, 30, 40], greenLit = [40, 255, 190];
  assert.ok(RouteLog.isLight(img(dark, redLit, 0.3)));               // piloto
  assert.ok(RouteLog.isLight(img(dark, greenLit, 0.2)));             // semáforo verde
  assert.ok(!RouteLog.isLight(img(redSign, white, 0.3)));            // STOP: rojo no tan brillante, letras blancas
  assert.ok(!RouteLog.isLight(img(redLit, white, 0.3)));             // rojo brillante pero con blanco: señal
  assert.ok(!RouteLog.isLight(img([30, 60, 160], white, 0.3)));      // azul con blanco
  assert.ok(!RouteLog.isLight(img([230, 190, 40], dark, 0.2)));      // amarillo de obras: no es rojo
});

test('tileGrid: rejilla fina de 600 en 1080×1920 → 2×4 teselas que cubren todo', () => {
  const g = RouteLog.tileGrid(1080, 1920, 600);
  assert.strictEqual(g.length, 8);
  assert.ok(g.every(t => t.s === 600 && t.x >= 0 && t.y >= 0 && t.x + 600 <= 1080 && t.y + 600 <= 1920));
  assert.strictEqual(Math.max(...g.map(t => t.x + t.s)), 1080);
  assert.strictEqual(Math.max(...g.map(t => t.y + t.s)), 1920);
});
test('fixedInImage: la caja del capó repetida todo el recorrido se descarta; señales y cajas pequeñas no', () => {
  const capo = (id, t, dx = 0) => ({ id, t, bbox: [130 + dx, 1740, 275, 180], conCodigo: false });
  const items = [
    capo('a', 4), capo('b', 44, -5), capo('c', 79, 3), capo('d', 99, -10),
    { id: 'stop', t: 60, bbox: [140, 1735, 270, 185], conCodigo: true },        // misma zona pero con código
    { id: 'p1', t: 5, bbox: [700, 930, 30, 30], conCodigo: false },              // lejanas, junto al punto de fuga
    { id: 'p2', t: 50, bbox: [702, 931, 30, 30], conCodigo: false },
    { id: 'p3', t: 90, bbox: [701, 929, 30, 30], conCodigo: false },
    { id: 'x1', t: 10, bbox: [410, 1362, 76, 54], conCodigo: false },            // solo dos veces
    { id: 'x2', t: 30, bbox: [412, 1362, 76, 53], conCodigo: false },
    { id: 'y1', t: 10, bbox: [600, 500, 80, 80], conCodigo: false },             // tres veces pero en 4 s
    { id: 'y2', t: 12, bbox: [600, 500, 80, 80], conCodigo: false },
    { id: 'y3', t: 14, bbox: [600, 500, 80, 80], conCodigo: false },
  ];
  assert.strictEqual(JSON.stringify(RouteLog.fixedInImage(items).sort()), '["a","b","c","d"]');
});
test('nearFixed: caja sin etiqueta en la zona del salpicadero fuera; señal con etiqueta o lejos, no', () => {
  const fijas = [[130, 1740, 275, 180], [140, 1735, 270, 185]];
  const items = [
    { id: 'a', bbox: [160, 1700, 300, 200], conCodigo: false },   // movida pero solapa
    { id: 'b', bbox: [150, 1745, 260, 175], conCodigo: true },    // con etiqueta: se queda
    { id: 'c', bbox: [700, 900, 60, 60], conCodigo: false },      // lejos
  ];
  assert.strictEqual(JSON.stringify(RouteLog.nearFixed(items, fijas)), '["a"]');
  // con la altura del fotograma: lo que cae en la franja del salpicadero, aunque no solape
  const fijas4k = [[0, 3560, 300, 280], [800, 3526, 420, 314]];
  const otros = [{ id: 'hueco', bbox: [552, 3624, 361, 216], conCodigo: false }, { id: 'senal', bbox: [900, 2000, 80, 80], conCodigo: false }];
  assert.strictEqual(JSON.stringify(RouteLog.nearFixed(otros, fijas4k, { H: 3840 })), '["hueco"]');
});
test('tooWide e isDoubtful: salpicadero fuera; vista 3 veces sin etiqueta = dudosa', () => {
  assert.ok(RouteLog.tooWide([-1, 1439, 963, 481], 1080));
  assert.ok(!RouteLog.tooWide([0, 564, 128, 166], 1080));
  assert.ok(RouteLog.isDoubtful(3, null));
  assert.ok(!RouteLog.isDoubtful(3, 'prio_stop'));
  assert.ok(!RouteLog.isDoubtful(4, null));
});
test('SignTracker con 3 votos: guarda ventanas de fotogramas separados para votar', () => {
  SignTracker.reset(); SignTracker.setMinSize(0.012); SignTracker.setIdVotes(3);
  let t = 1000;
  for (let i = 0; i < 10; i++, t += 125) feed([det(0.3 + i * 0.01, 0.5, 0.05 + i * 0.004)], t);
  const s = SignTracker.getBestSigns()[0];
  assert.ok(s.idWins && s.idWins.length === 3, 'ventanas: ' + (s.idWins && s.idWins.length));
  SignTracker.setIdVotes(1);
  SignTracker.reset();
  for (let i = 0; i < 5; i++, t += 125) feed([det(0.5, 0.5, 0.1)], t);
  assert.strictEqual(SignTracker.getBestSigns()[0].idWins, null);
});

load('js/recording/routeSender.js');
const RouteSender = get('RouteSender');
console.log('Envío al PC');
test('parseLink: enlace del PC con #t= → dirección y clave', () => {
  const c = RouteSender.parseLink(' https://pc-x.tail1.ts.net:10000/#t=AbC_1-2 ');
  assert.strictEqual(c.url, 'https://pc-x.tail1.ts.net:10000/');
  assert.strictEqual(c.token, 'AbC_1-2');
  assert.strictEqual(RouteSender.parseLink('https://pc/sub/index.html?t=K').url, 'https://pc/sub/');
  assert.strictEqual(RouteSender.parseLink('https://pc/'), null);
  assert.strictEqual(RouteSender.parseLink('no es un enlace'), null);
  assert.strictEqual(RouteSender.parseLink('ftp://pc/#t=K'), null);
});
test('parseAppHash: #motor=<pc>&t=<clave> de la página del PC', () => {
  const c = RouteSender.parseAppHash('#motor=' + encodeURIComponent('https://pc:10000/') + '&t=' + encodeURIComponent('a+b/c'));
  assert.strictEqual(c.url, 'https://pc:10000/');
  assert.strictEqual(c.token, 'a+b/c');
  assert.strictEqual(RouteSender.parseAppHash('#t=x'), null);
});

console.log('Calidad de imagen (motor)');
const Calidad = require('../motor/calidad');
// Imagen RGBA con rayas o cuadros de «paso» píxeles; barrido = media horizontal de n píxeles
function imagenPrueba(W, H, paso, barrido = 1) {
  const data = new Uint8ClampedArray(W * H * 4);
  const v = (x, y) => ((Math.floor(x / paso) + Math.floor(y / paso)) % 2 ? 220 : 30);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let s = 0; for (let k = 0; k < barrido; k++) s += v(x + k, y);
    const i = (y * W + x) * 4; data[i] = data[i + 1] = data[i + 2] = s / barrido; data[i + 3] = 255;
  }
  return { data, width: W, height: H };
}
test('evaluar: grande y nítida vale; mediana se busca; pequeña o movida es insuficiente', () => {
  const e = (lado, nitidez) => Calidad.evaluar({ lado, nitidez });
  assert.deepStrictEqual([e(170, 2000).ok, e(170, 2000).insuficiente], [true, false]);
  assert.deepStrictEqual([e(110, 2000).ok, e(110, 2000).insuficiente], [false, false]);
  assert.deepStrictEqual(e(60, 2000).motivos, ['pequena']);
  assert.deepStrictEqual(e(147, 250).motivos, ['movida']);
  assert.strictEqual(e(147, 250).ok, false);
});
test('detalle: el barrido horizontal baja la nota aunque los bordes horizontales sigan nítidos', () => {
  const b = [0, 0, 160, 160];
  const nitida = Calidad.medir(imagenPrueba(160, 160, 20), b), movida = Calidad.medir(imagenPrueba(160, 160, 20, 14), b);
  assert.ok(movida.detalle < nitida.detalle * 0.5, `${movida.detalle} / ${nitida.detalle}`);
  assert.ok(Calidad.nota(movida) < Calidad.nota(nitida));
});
test('nota: la misma señal más grande gana hasta el objetivo de tamaño', () => {
  const g = Calidad.medir(imagenPrueba(140, 140, 20), [0, 0, 140, 140]), p = Calidad.medir(imagenPrueba(49, 49, 7), [0, 0, 49, 49]);
  assert.ok(Calidad.nota(g) > 1.1 * Calidad.nota(p));
});
test('elegir: sigue la caja prevista y no salta a otra señal del poste ni a una de otro tamaño', () => {
  const prev = [100, 100, 60, 60], misma = { bbox: [108, 96, 63, 63] }, vecina = { bbox: [100, 172, 60, 60] }, grande = { bbox: [90, 90, 110, 110] };
  assert.strictEqual(Calidad.elegir([vecina, grande, misma], prev, true), misma);
  assert.strictEqual(Calidad.elegir([vecina, grande], prev, true), null);
});
test('parecido: misma imagen algo desplazada sí; otra distinta no', () => {
  const S = 24, a = Calidad.grisA(imagenPrueba(120, 120, 30), [0, 0, 100, 100], S), a2 = Calidad.grisA(imagenPrueba(120, 120, 30), [4, 3, 100, 100], S);
  const c = Calidad.grisA(imagenPrueba(120, 120, 9), [0, 0, 100, 100], S);
  assert.ok(Calidad.parecido(a, a2, S) > 0.8); assert.ok(Calidad.parecido(a, c, S) < 0.4);
});
test('cajaEnRecorte: quita el margen del 15 %, también junto al borde y con recorte reducido', () => {
  const cerca = (a, b) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 0.51, `${a} / ${b}`));
  cerca(Calidad.cajaEnRecorte([1000, 500, 100, 100], 3840, 2160, 130, 130), [15, 15, 100, 100]);
  cerca(Calidad.cajaEnRecorte([0, 500, 100, 100], 3840, 2160, 115, 130), [0, 15, 100, 100]);
  cerca(Calidad.cajaEnRecorte([1000, 500, 1000, 1000], 3840, 2160, 640, 640), [73.8, 73.8, 492.3, 492.3]);
});
test('zonaTramo: contiene la caja al principio y al final, par y dentro de la imagen', () => {
  const b = [3500, 300, 150, 150], v = { x: 900, y: -400, k: 1 }, z = Calidad.zonaTramo(b, v, 0.5, 3840, 2160);
  assert.ok(z.x >= 0 && z.y >= 0 && z.x + z.w <= 3840 && z.y + z.h <= 2160);
  assert.ok([z.x, z.y, z.w, z.h].every(n => n % 2 === 0));
  assert.ok(z.x <= 3500 && z.y <= 300 && z.y + z.h >= 450);
});

(async () => {
  console.log('Detector (vídeo)');
  for (const [name, fn] of asyncTests) {
    try { await fn(); passed++; console.log('  ok   ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
  }
  console.log(`\n${passed} correctas, ${failed} fallidas`);
  process.exit(failed ? 1 : 0);
})();
