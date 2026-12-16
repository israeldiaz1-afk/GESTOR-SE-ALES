#!/usr/bin/env node
'use strict';
/* Motor de proceso de recorridos en el PC.
   Uso:
     node procesar.js <recorrido> [--salida <carpeta>] [--paso 0.125] [--hilos N]
   <recorrido> puede ser:
     - el vídeo descargado de la app (recorrido_<id>.mp4); el GPS se busca al lado (recorrido_<id>_gps.json)
     - una carpeta con video-0000.mp4, video-0001.mp4… (trozos tal cual los guarda la app) y gps.json
   Salida (por defecto <recorrido>_resultado/): resultados.json y recortes/<id>.jpg.
   Hace lo mismo que «Procesar» en el móvil (mismos scripts de js/): ffmpeg decodifica el vídeo
   a 8 fotogramas por segundo, el detector rápido mira el fotograma en teselas, el seguimiento
   agrupa cada señal, se marcan las posibles luces encendidas, se identifica con la ventana de 640
   y se sitúa con el GPS del vehículo (posición aproximada). */
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { crearEntorno } = require('./entorno');

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) o[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    else o._.push(a);
  }
  return o;
}

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';

// Localiza vídeo(s) y GPS del recorrido
function localizar(entrada) {
  const st = fs.statSync(entrada);
  if (st.isDirectory()) {
    const trozos = fs.readdirSync(entrada).filter(f => /^video-\d{4}\.(mp4|webm)$/.test(f)).sort();
    let videos = trozos.map(f => path.join(entrada, f));
    if (!videos.length) videos = fs.readdirSync(entrada).filter(f => /\.(mp4|webm)$/i.test(f)).sort().slice(0, 1).map(f => path.join(entrada, f));
    if (!videos.length) throw new Error('No hay vídeo en ' + entrada);
    const g = ['gps.json', ...fs.readdirSync(entrada).filter(f => /_gps\.json$/.test(f))].map(f => path.join(entrada, f)).find(f => fs.existsSync(f));
    const id = fs.existsSync(path.join(entrada, 'meta.json')) ? (JSON.parse(fs.readFileSync(path.join(entrada, 'meta.json'), 'utf8')).id || path.basename(entrada)) : path.basename(entrada);
    return { videos, gpsFile: g || null, id, base: entrada.replace(/[\\/]+$/, '') };
  }
  const dir = path.dirname(entrada), name = path.basename(entrada).replace(/\.(mp4|webm)$/i, '');
  const g = path.join(dir, name + '_gps.json');
  return { videos: [entrada], gpsFile: fs.existsSync(g) ? g : null, id: name.replace(/^recorrido_/, ''), base: path.join(dir, name) };
}

// Los trozos son pedazos consecutivos de un mismo MP4 fragmentado: se leen unidos (concat: de bytes)
function fuente(videos) { return videos.length === 1 ? videos[0] : 'concat:' + videos.join('|'); }

function sondear(src) {
  const out = execFileSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=width,height,avg_frame_rate:stream_side_data=rotation:format=duration', '-of', 'json', src], { encoding: 'utf8' });
  const j = JSON.parse(out);
  const s = j.streams[0];
  let rot = 0;
  for (const sd of s.side_data_list || []) if (sd.rotation !== undefined) rot = Number(sd.rotation);
  const swap = Math.abs(rot) % 180 === 90;
  const [fn, fd] = String(s.avg_frame_rate || '30/1').split('/').map(Number);
  const fps = fn && fd ? fn / fd : 30;
  return { W: swap ? s.height : s.width, H: swap ? s.width : s.height, dur: Number(j.format && j.format.duration) || 0, rot, fps: fps > 1 && fps < 240 ? fps : 30 };
}

// Lee fotogramas RGBA de tamaño fijo de la salida de ffmpeg, uno a uno y con contrapresión
function lectorFotogramas(stream, size) {
  let bufs = [], len = 0, ended = false, waiter = null, error = null;
  stream.on('data', d => { bufs.push(d); len += d.length; if (len >= size * 2) stream.pause(); if (waiter) { const w = waiter; waiter = null; w(); } });
  stream.on('end', () => { ended = true; if (waiter) { const w = waiter; waiter = null; w(); } });
  stream.on('error', e => { error = e; if (waiter) { const w = waiter; waiter = null; w(); } });
  return async function siguiente() {
    while (len < size && !ended && !error) { stream.resume(); await new Promise(r => { waiter = r; }); }
    if (error) throw error;
    if (len < size) return null;
    const all = bufs.length === 1 ? bufs[0] : Buffer.concat(bufs, len);
    const frame = all.subarray(0, size);
    const rest = all.subarray(size);
    const copy = Buffer.from(frame);   // el resto puede reutilizar memoria
    bufs = rest.length ? [Buffer.from(rest)] : []; len = rest.length;
    if (len < size * 2) stream.resume();
    return copy;
  };
}

const fmt = s => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

// Repasa a ritmo completo de vídeo el último tramo de cada señal (desde un poco antes de la última
// vez que se vio hasta un poco después) y se queda con el fotograma de mejor calidad: busca la señal
// con el detector rápido solo en una zona alrededor de donde se espera, según su movimiento.
async function refinarRecortes(senales, c) {
  const { src, W, H, dur, fps, env, SignTracker, FastDetector, RouteLog, gps, salida } = c;
  const size = W * H * 4;
  const full = env.createCanvas(W, H), fctx = full.getContext('2d');
  let mejoradas = 0;
  const iou = (a, b) => {
    const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
    const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1); return i / (a[2] * a[3] + b[2] * b[3] - i || 1);
  };
  for (const s of senales) {
    const h = s._ref && s._ref.hist;
    if (!h || !h.length) continue;
    const last = h[h.length - 1], prev = h.length > 1 ? h[h.length - 2] : null;
    const tl = last.t / 1000;
    const a = Math.max(0, tl - 0.3), b = Math.min(dur || tl + 0.15, tl + 0.15);
    if (b <= a) continue;
    const dtp = prev ? Math.max(0.03, (last.t - prev.t) / 1000) : 1;
    const v = prev ? { cx: (last.cx - prev.cx) / dtp, cy: (last.cy - prev.cy) / dtp, w: (last.w - prev.w) / dtp, h: (last.h - prev.h) / dtp } : { cx: 0, cy: 0, w: 0, h: 0 };
    // Los fotogramas llegan de uno en uno (en 4K cada uno ocupa 33 MB: no se guardan todos)
    const p = spawn(FFMPEG, ['-v', 'error', '-nostdin', '-ss', a.toFixed(3), '-i', src, '-t', (b - a).toFixed(3), '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const leer = lectorFotogramas(p.stdout, size);
    let mejor = null;
    for (let k = 0; ; k++) {
      let buf;
      try { buf = await leer(); } catch (e) { c.log('warn', 'repaso ' + s.id + ': ' + e.message); break; }
      if (!buf) break;
      const tk = a + (k + 0.5) / fps;
      const d = Math.max(-0.3, Math.min(0.2, tk - tl));
      const pw = Math.max(0.004, last.w + v.w * d) * W, ph = Math.max(0.004, last.h + v.h * d) * H;
      const pcx = (last.cx + v.cx * d) * W, pcy = (last.cy + v.cy * d) * H;
      const esp = [pcx - pw / 2, pcy - ph / 2, pw, ph];
      const R = Math.round(Math.min(Math.min(W, H), Math.max(256, Math.max(pw, ph) * 4)));
      const rx = Math.round(Math.min(Math.max(0, pcx - R / 2), W - R)), ry = Math.round(Math.min(Math.max(0, pcy - R / 2), H - R));
      fctx.putImageData(new env.ImageData(new Uint8ClampedArray(buf.buffer, buf.byteOffset, size), W, H), 0, 0);
      const zona = env.createCanvas(R, R);
      zona.getContext('2d').drawImage(full, rx, ry, R, R, 0, 0, R, R);
      let dets = [];
      try { dets = await FastDetector.detect(zona); } catch { continue; }
      // La misma señal: solapa bien con la caja esperada y tiene un tamaño parecido (si no, puede
      // ser otra señal del mismo poste o de al lado)
      let elegida = null, mejorIou = 0.25;
      for (const dd of dets) {
        const bb = [dd.bbox[0] + rx, dd.bbox[1] + ry, dd.bbox[2], dd.bbox[3]];
        const lado = Math.sqrt((bb[2] * bb[3]) / (pw * ph));
        const crece = Math.sqrt((bb[2] * bb[3]) / (last.w * W * last.h * H));
        if (lado > 1.6 || lado < 0.6 || crece > 2.2) continue;
        const o = iou(bb, esp);
        if (o > mejorIou) { mejorIou = o; elegida = { bbox: bb, score: dd.score }; }
      }
      if (!elegida) continue;
      const q = SignTracker.qualityOf(elegida, full);
      if (q > (mejor ? mejor.q : s._ref.q)) {
        mejor = { q, t: tk, bbox: elegida.bbox, crop: SignTracker.cropOf(full, elegida.bbox) };
      }
    }
    if (mejor) {
      try { fs.writeFileSync(path.join(salida, s.recorte), await mejor.crop.encode('jpeg', 92)); } catch (e) { c.log('warn', 'recorte ' + s.id + ': ' + e.message); continue; }
      s.bbox = mejor.bbox.map(Math.round); s.calidad = +mejor.q.toFixed(3); s.tVideo = +mejor.t.toFixed(2);
      s.gps = RouteLog.positionAt(gps || [], mejor.t); s.recorteMejorado = true;
      mejoradas++;
    }
    if (global.gc) global.gc();
  }
  return mejoradas;
}

async function procesar(entrada, opts = {}) {
  const paso = Number(opts.paso) || 0.125;
  const rec = localizar(entrada);
  const salida = opts.salida || rec.base + '_resultado';
  const log = opts.log || ((nivel, m) => { if (nivel !== 'info') console.error(`[${nivel}] ${m}`); });
  const env = crearEntorno({ hilos: Number(opts.hilos) || 0, log });
  const Detector = env.get('Detector'), RouteProcessor = env.get('RouteProcessor'), SignTracker = env.get('SignTracker'), RouteLog = env.get('RouteLog');
  const APP_CONFIG = env.get('APP_CONFIG');

  await Detector.init(() => {});
  if (!Detector.hasFastDetector()) throw new Error('No se pudo cargar models/model_detector.onnx');

  const gdoc = rec.gpsFile ? JSON.parse(fs.readFileSync(rec.gpsFile, 'utf8')) : null;
  const gps = (gdoc && gdoc.gps) || [];
  const src = fuente(rec.videos);
  const { W, H, dur, fps } = sondear(src);
  const size = W * H * 4;
  console.log(`Recorrido ${rec.id}: ${rec.videos.length} archivo(s), ${W}×${H}, ${fmt(dur)}, GPS ${gps.length} puntos, ${env.threads} hilos`);

  const fina = opts.fina === undefined ? 0 : Number(opts.fina) || 0;
  const votos = opts.votos === undefined ? 1 : Number(opts.votos) || 1;
  SignTracker.setIdVotes(votos);
  const an = RouteProcessor.createAnalyser(W, H, { fine: fina });
  // Cada señal se identifica y se guarda en cuanto sale de la imagen: la memoria no crece con la duración
  fs.mkdirSync(path.join(salida, 'recortes'), { recursive: true });
  const senales = [];
  const closer = RouteProcessor.createCloser(gps, async (s) => {
    const crop = `recortes/${s.id}.jpg`;
    try { fs.writeFileSync(path.join(salida, crop), await s.crop.encode('jpeg', 92)); } catch (e) { log('warn', 'recorte ' + s.id + ': ' + e.message); }
    s.crop = null;
    senales.push({
      id: s.id, codigo: s.codigo || null, valor: s.valor ?? null, etiqueta: s.etiqueta || null,
      categoria: s.category || null, etiquetaModelo: s.modelLabel || null,
      confianzaId: s.modelLabel && s.confidence != null ? +Number(s.confidence).toFixed(3) : null,
      identificada: s.pendingId === false, revisar: !!s.revisar || s.pendingId !== false,
      tVideo: +Number(s.tVideo).toFixed(2), vecesVista: s.timesDetected, calidad: +Number(s.qualityScore || 0).toFixed(3),
      bbox: (s.bbox || []).map(Math.round), gps: s.gps, recorte: crop, votos: s.votos || undefined,
      _ref: { q: s.qualityScore || 0, hist: s.lastHist || [] },
    });
  }, async (s) => {
    // Parece una luz encendida (semáforo, piloto): no se descarta, porque a veces es una señal al
    // sol (una R-308 con el aro rojo brillante). Se queda marcada para revisarla; sin identificar.
    const crop = `recortes/${s.id}.jpg`;
    try { fs.writeFileSync(path.join(salida, crop), await s.crop.encode('jpeg', 92)); } catch (e) { log('warn', 'recorte ' + s.id + ': ' + e.message); }
    s.crop = null; s.idWin = null; s.idWins = null;
    const f = s.lightFeatures || {};
    senales.push({
      id: s.id, codigo: null, valor: null, etiqueta: null, categoria: null, etiquetaModelo: null, confianzaId: null,
      identificada: false, revisar: true, posibleLuz: true,
      luz: { rojo: +(f.red || 0).toFixed(3), verde: +(f.green || 0).toFixed(3), blanco: +(f.white || 0).toFixed(3), azul: +(f.blue || 0).toFixed(3) },
      tVideo: +Number(s.tVideo).toFixed(2), vecesVista: s.timesDetected, calidad: +Number(s.qualityScore || 0).toFixed(3),
      bbox: (s.bbox || []).map(Math.round), gps: RouteLog.positionAt(gps || [], s.tVideo), recorte: crop,
      _ref: { q: s.qualityScore || 0, hist: s.lastHist || [] },
    });
  });
  const posibles = () => closer.stats.signs + SignTracker.getActiveCount();
  const ff = spawn(FFMPEG, ['-v', 'error', '-nostdin', '-i', src, '-vf', `fps=${1 / paso}`, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
                   { stdio: ['ignore', 'pipe', 'pipe'] });
  let ffErr = '';
  ff.stderr.on('data', d => { ffErr += d; });
  const siguiente = lectorFotogramas(ff.stdout, size);

  const t0 = Date.now();
  let k = 0, lastPrint = 0;
  for (;;) {
    const buf = await siguiente();
    if (!buf) break;
    const t = k * paso;
    an.ctx.putImageData(new env.ImageData(new Uint8ClampedArray(buf.buffer, buf.byteOffset, size), W, H), 0, 0);
    try { await an.analyse(t); await closer.closeTracks(t); } catch (e) { log('warn', 'análisis ' + t + ': ' + e.message); }
    // Los lienzos y píxeles temporales viven fuera del montón de JS y el recolector no los ve:
    // con --expose-gc se fuerza una recogida de vez en cuando (sus finalizadores van en el siguiente turno)
    if (global.gc && k % 8 === 0) { global.gc(); await new Promise(r => setImmediate(r)); }
    if (global.gc && k % 16 === 0) global.gc();
    k++;
    if (opts.json && k % 16 === 0) console.log(JSON.stringify({ progreso: dur ? Math.min(1, t / dur) : 0, t, dur, posibles: posibles(), ms: Math.round(an.msPerSample()), wall: (Date.now() - t0) / 1000 }));
    if (Date.now() - lastPrint > 5000) {
      lastPrint = Date.now();
      const wall = (Date.now() - t0) / 1000;
      const left = dur > t ? (dur - t) * wall / Math.max(t, 0.1) : 0;
      console.log(`  ${fmt(t)} de ${fmt(dur)} · ${posibles()} posibles señales · ${Math.round(an.msPerSample())} ms por fotograma · quedan unos ${fmt(left)}`);
    }
  }
  await new Promise(r => ff.exitCode !== null ? r() : ff.on('close', r));
  if (ff.exitCode) throw new Error('ffmpeg falló: ' + ffErr.slice(-500));
  if (ffErr.trim()) log('warn', 'ffmpeg: ' + ffErr.trim().split('\n').slice(-3).join(' | '));
  const analisisS = (Date.now() - t0) / 1000;

  await closer.closeTracks(Infinity);
  const fin = { stats: { lights: closer.stats.lights, idS: closer.stats.idMs / 1000 } };
  senales.sort((a, b) => a.tVideo - b.tVideo);
  // Fuera lo que está fijo en la imagen (capó, salpicadero, reflejos): se repite en el mismo sitio todo el
  // recorrido, o es una caja de más de media imagen de ancho
  const fijas = new Set(RouteLog.fixedInImage(senales.map(s => ({ id: s.id, bbox: s.bbox, t: s.tVideo, conCodigo: !!s.codigo || !!s.etiquetaModelo }))));
  for (const s of senales) if (!s.codigo && RouteLog.tooWide(s.bbox, W)) fijas.add(s.id);
  // Y las que caen en el mismo sitio que esas (el salpicadero se mueve un poco con los baches)
  if (fijas.size) {
    const cajas = senales.filter(s => fijas.has(s.id)).map(s => s.bbox);
    for (const id of RouteLog.nearFixed(senales.filter(s => !fijas.has(s.id)).map(s => ({ id: s.id, bbox: s.bbox, conCodigo: !!s.codigo || !!s.etiquetaModelo })), cajas, { H })) fijas.add(id);
  }
  const descartadasFijas = senales.filter(s => fijas.has(s.id)).map(s => ({ id: s.id, tVideo: s.tVideo, bbox: s.bbox, recorte: s.recorte }));
  if (fijas.size) { for (let i = senales.length - 1; i >= 0; i--) if (fijas.has(senales[i].id)) senales.splice(i, 1); log('info', `${fijas.size} cajas fijas en la imagen descartadas`); }
  // Dudosas: vistas muy pocas veces y sin etiqueta del modelo. Se quedan, marcadas para revisarlas primero
  for (const s of senales) s.dudosa = !s.posibleLuz && RouteLog.isDoubtful(s.vecesVista, s.etiquetaModelo);
  // (después de quitar las fijas, que se buscan con la caja del seguimiento, sin repasar)
  // Mejor fotograma: se repasan TODOS los fotogramas del vídeo en el último tramo de cada señal
  // (cuando está más cerca), no solo los analizados, y se cambia el recorte si sale uno mejor
  let refinadas = 0, refinarS = 0;
  if (opts.refinar !== false) {
    if (rec.videos.length === 1) {
      const r0 = Date.now();
      refinadas = await refinarRecortes(senales, { src, W, H, dur, fps, env, SignTracker, FastDetector: env.get('FastDetector'), RouteLog, gps, salida, log });
      refinarS = Math.round((Date.now() - r0) / 1000);
      console.log(`Recortes mejorados en ${refinadas} de ${senales.length} señales (${fmt(refinarS)})`);
    } else log('info', 'recorrido en varios archivos: sin repaso de fotogramas');
  }
  for (const s of senales) delete s._ref;
  // El repaso puede agrandar una caja del salpicadero: se vuelve a mirar la anchura
  for (let i = senales.length - 1; i >= 0; i--) {
    const s = senales[i];
    if (!s.codigo && RouteLog.tooWide(s.bbox, W)) { descartadasFijas.push({ id: s.id, tVideo: s.tVideo, bbox: s.bbox, recorte: s.recorte }); senales.splice(i, 1); }
  }
  const dudosas = senales.filter(s => s.dudosa).length;
  const resultado = {
    version: 1, motor: 'pc', appVersion: APP_CONFIG && APP_CONFIG.version, recorrido: rec.id,
    procesado: new Date().toISOString(),
    nota: 'gps = posición aproximada del vehículo en el mejor fotograma, no de la señal',
    video: { archivos: rec.videos.map(v => path.basename(v)), ancho: W, alto: H, duracion: dur },
    stats: { analisis: an.samples, pasoS: paso, msPorAnalisis: Math.round(an.msPerSample()), analisisS: Math.round(analisisS),
             identificacionS: Math.round(fin.stats.idS), posiblesLuces: senales.filter(s => s.posibleLuz).length, fijasDescartadas: descartadasFijas.length, dudosas, recortesMejorados: refinadas, repasoS: refinarS, senales: senales.length,
             hilos: env.threads, teselas: an.tiles.length, teselaFina: fina || null, votos },
    senales,
    descartadasFijas,
  };
  fs.writeFileSync(path.join(salida, 'resultados.json'), JSON.stringify(resultado, null, 1));
  if (opts.json) console.log(JSON.stringify({ fin: true, senales: senales.length, conCodigo: senales.filter(s => s.identificada).length, luces: senales.filter(s => s.posibleLuz).length, fijas: descartadasFijas.length, dudosas }));
  console.log(`Hecho en ${fmt((Date.now() - t0) / 1000)}: ${senales.length} señales (${senales.filter(s => s.posibleLuz).length} posibles luces marcadas), ${senales.filter(s => s.identificada).length} con código. Resultado en ${salida}`);
  return resultado;
}

if (require.main === module) {
  const a = args(process.argv.slice(2));
  if (!a._[0]) { console.log('Uso: node procesar.js <vídeo o carpeta del recorrido> [--salida carpeta] [--paso 0.125] [--fina 540] [--votos 3] [--hilos N] [--sin-repaso]'); process.exit(1); }
  if (a['sin-repaso']) a.refinar = false;
  procesar(a._[0], a).catch(e => { console.error('Error:', e.message); process.exit(1); });
}

module.exports = { procesar, localizar };
