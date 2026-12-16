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
   agrupa cada señal, se descartan las luces encendidas, se identifica con la ventana de 640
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
    'stream=width,height:stream_side_data=rotation:format=duration', '-of', 'json', src], { encoding: 'utf8' });
  const j = JSON.parse(out);
  const s = j.streams[0];
  let rot = 0;
  for (const sd of s.side_data_list || []) if (sd.rotation !== undefined) rot = Number(sd.rotation);
  const swap = Math.abs(rot) % 180 === 90;
  return { W: swap ? s.height : s.width, H: swap ? s.width : s.height, dur: Number(j.format && j.format.duration) || 0, rot };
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
  const { W, H, dur } = sondear(src);
  const size = W * H * 4;
  console.log(`Recorrido ${rec.id}: ${rec.videos.length} archivo(s), ${W}×${H}, ${fmt(dur)}, GPS ${gps.length} puntos, ${env.threads} hilos`);

  const fina = opts.fina === undefined ? 0 : Number(opts.fina) || 0;
  const votos = opts.votos === undefined ? 1 : Number(opts.votos) || 1;
  SignTracker.setIdVotes(votos);
  const an = RouteProcessor.createAnalyser(W, H, { fine: fina });
  // Cada señal se identifica y se guarda en cuanto sale de la imagen: la memoria no crece con la duración
  fs.mkdirSync(path.join(salida, 'recortes'), { recursive: true });
  const senales = [], luces = [];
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
    });
  }, async (s) => {
    // Descartadas como luz: se guardan aparte para poder comprobar que lo eran
    const crop = `recortes/luz_${s.id}.jpg`;
    try { fs.writeFileSync(path.join(salida, crop), await s.crop.encode('jpeg', 85)); } catch (e) { log('warn', 'recorte luz ' + s.id + ': ' + e.message); }
    s.crop = null;
    const f = s.lightFeatures || {};
    luces.push({ id: s.id, tVideo: +Number(s.tVideo).toFixed(2), vecesVista: s.timesDetected, bbox: (s.bbox || []).map(Math.round), recorte: crop,
                 rojo: +(f.red || 0).toFixed(3), verde: +(f.green || 0).toFixed(3), blanco: +(f.white || 0).toFixed(3), azul: +(f.blue || 0).toFixed(3) });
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
  const fijas = new Set(RouteLog.fixedInImage(senales.map(s => ({ id: s.id, bbox: s.bbox, t: s.tVideo, conCodigo: !!s.codigo }))));
  for (const s of senales) if (!s.codigo && RouteLog.tooWide(s.bbox, W)) fijas.add(s.id);
  const descartadasFijas = senales.filter(s => fijas.has(s.id)).map(s => ({ id: s.id, tVideo: s.tVideo, bbox: s.bbox, recorte: s.recorte }));
  if (fijas.size) { for (let i = senales.length - 1; i >= 0; i--) if (fijas.has(senales[i].id)) senales.splice(i, 1); log('info', `${fijas.size} cajas fijas en la imagen descartadas`); }
  // Dudosas: vistas muy pocas veces y sin etiqueta del modelo. Se quedan, marcadas para revisarlas primero
  for (const s of senales) s.dudosa = RouteLog.isDoubtful(s.vecesVista, s.etiquetaModelo);
  const dudosas = senales.filter(s => s.dudosa).length;
  const resultado = {
    version: 1, motor: 'pc', appVersion: APP_CONFIG && APP_CONFIG.version, recorrido: rec.id,
    procesado: new Date().toISOString(),
    nota: 'gps = posición aproximada del vehículo en el mejor fotograma, no de la señal',
    video: { archivos: rec.videos.map(v => path.basename(v)), ancho: W, alto: H, duracion: dur },
    stats: { analisis: an.samples, pasoS: paso, msPorAnalisis: Math.round(an.msPerSample()), analisisS: Math.round(analisisS),
             identificacionS: Math.round(fin.stats.idS), lucesDescartadas: fin.stats.lights, fijasDescartadas: descartadasFijas.length, dudosas, senales: senales.length,
             hilos: env.threads, teselas: an.tiles.length, teselaFina: fina || null, votos },
    senales,
    descartadasFijas,
    descartadasLuces: luces.sort((a, b) => a.tVideo - b.tVideo),
  };
  fs.writeFileSync(path.join(salida, 'resultados.json'), JSON.stringify(resultado, null, 1));
  if (opts.json) console.log(JSON.stringify({ fin: true, senales: senales.length, conCodigo: senales.filter(s => s.identificada).length, luces: fin.stats.lights, fijas: descartadasFijas.length, dudosas }));
  console.log(`Hecho en ${fmt((Date.now() - t0) / 1000)}: ${senales.length} señales (${fin.stats.lights} luces descartadas), ${senales.filter(s => s.identificada).length} con código. Resultado en ${salida}`);
  return resultado;
}

if (require.main === module) {
  const a = args(process.argv.slice(2));
  if (!a._[0]) { console.log('Uso: node procesar.js <vídeo o carpeta del recorrido> [--salida carpeta] [--paso 0.125] [--fina 540] [--votos 3] [--hilos N]'); process.exit(1); }
  procesar(a._[0], a).catch(e => { console.error('Error:', e.message); process.exit(1); });
}

module.exports = { procesar, localizar };
