'use strict';
/* Vídeo de un recorrido: dónde está (uno o varios archivos y el GPS), cómo es (ffprobe) y sacar
   un fotograma concreto con la señal recuadrada (para la ficha de revisión). Lo usan procesar.js
   y servidor.js; no carga el detector. */
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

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
    'stream=width,height,avg_frame_rate,start_time:stream_side_data=rotation:format=duration,start_time', '-of', 'json', src], { encoding: 'utf8' });
  const j = JSON.parse(out);
  const s = j.streams[0];
  let rot = 0;
  for (const sd of s.side_data_list || []) if (sd.rotation !== undefined) rot = Number(sd.rotation);
  const swap = Math.abs(rot) % 180 === 90;
  const [fn, fd] = String(s.avg_frame_rate || '30/1').split('/').map(Number);
  const fps = fn && fd ? fn / fd : 30;
  const vStart = Number(s.start_time) || 0, fStart = Number(j.format && j.format.start_time) || 0;
  return { W: swap ? s.height : s.width, H: swap ? s.width : s.height, dur: Number(j.format && j.format.duration) || 0, rot, fps: fps > 1 && fps < 240 ? fps : 30, vStart, fStart };
}

// ffmpeg «fps=N» empieza su rejilla en el primer fotograma de vídeo redondeado al paso, no en 0:
// el fotograma k que entrega está en k·paso + este desfase, contado como cuenta «-ss» (desde el
// inicio del archivo). En los MP4 del móvil el vídeo empieza unas décimas después que el audio.
function desfaseRejilla(info, paso) { return Math.round((info.vStart || 0) / paso) * paso - (info.fStart || 0); }

// Fotograma del segundo t (el mismo que vio el análisis) con la caja [x, y, w, h] (en píxeles del vídeo ya girado) recuadrada,
// reducido a 1920 px de ancho como mucho, en JPEG. El recuadro deja un margen alrededor de la caja
// para no tapar la señal.
function fotograma(src, t, bbox, destino, { W, H, ventana = 0.125 } = {}) {
  return new Promise((resolve, reject) => {
    const filtros = [];
    if (bbox && bbox.length === 4 && W && H) {
      const grosor = Math.max(4, Math.round(Math.max(W, H) / 320));
      const m = Math.max(grosor * 2, Math.round(Math.max(bbox[2], bbox[3]) * 0.35));
      const x = Math.max(0, Math.round(bbox[0] - m)), y = Math.max(0, Math.round(bbox[1] - m));
      const w = Math.min(W - x, Math.round(bbox[2] + 2 * m)), h = Math.min(H - y, Math.round(bbox[3] + 2 * m));
      filtros.push(`drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=yellow@0.95:t=${grosor}`);
    }
    filtros.push("scale='min(1920,iw)':-2");
    const tmp = destino + '.tmp.jpg';
    // «fps=N» entrega, de cada hueco de la rejilla [t − paso/2, t + paso/2), el ÚLTIMO fotograma de
    // cámara (en vídeo de frecuencia variable no es el más cercano a t). Se hace lo mismo: se
    // decodifica ese hueco y, con -update, el JPEG se queda con el último fotograma.
    const a = Math.max(0, t - ventana / 2);
    const p = spawn(FFMPEG, ['-v', 'error', '-nostdin', '-y', '-ss', a.toFixed(4), '-i', src, '-t', (t + ventana / 2 - a).toFixed(4),
                             '-vf', filtros.join(','), '-fps_mode', 'passthrough', '-update', '1', '-q:v', '3', tmp], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    p.on('error', reject);
    p.on('close', code => {
      if (code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) { fs.renameSync(tmp, destino); resolve(destino); }
      else { try { fs.unlinkSync(tmp); } catch {} reject(new Error('ffmpeg: ' + (err.trim().split('\n').pop() || 'código ' + code))); }
    });
  });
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

module.exports = { FFMPEG, FFPROBE, localizar, fuente, sondear, fotograma, desfaseRejilla, lectorFotogramas };
