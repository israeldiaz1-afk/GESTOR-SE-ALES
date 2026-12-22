'use strict';
/* Calidad de la imagen de cada señal: mide el recorte guardado (lado de la señal en píxeles del
   vídeo y nitidez) y marca con imagenInsuficiente las que salen pequeñas o movidas. No quita ninguna.
   Los umbrales salen de 339 señales revisadas a mano (22/12/2026): con lado < 80 o nitidez < 300
   caen 79 de las 118 «revisar» y 11 de las 221 «bien». Miden la imagen, no el estado de la señal.
   Buscar otro fotograma en el resto del vídeo se probó con 30 «revisar» y solo mejoró 1: la señal
   sale de la imagen enseguida y el recorte guardado ya era de los mejores. El intento está en
   5fa21b5, con un fallo: arranca unas centésimas fuera del fotograma del recorte y pierde la señal. */
const fs = require('fs');
const path = require('path');

const LADO_MINIMO = 80;      // por debajo, imagen insuficiente
const NITIDEZ_MINIMA = 300;  // por debajo, movida o emborronada (varianza del Laplaciano, ver nitidezRecorte)
const S_NITIDEZ = 64;
const lado = b => Math.sqrt(Math.max(0, b[2] * b[3]));

function varLaplaciano(gris, S) {
  let sum = 0, sq = 0, n = 0;
  for (let y = 1; y < S - 1; y++) for (let x = 1; x < S - 1; x++) {
    const i = y * S + x;
    const l = -4 * gris[i] + gris[i - 1] + gris[i + 1] + gris[i - S] + gris[i + S];
    sum += l; sq += l * l; n++;
  }
  const m = sum / n;
  return sq / n - m * m;
}

// Nitidez del recorte guardado (JPEG), sin su margen. Se mide igual que al calibrar el umbral:
// un drawImage a 64×64 con el suavizado por defecto; con otra reducción el umbral no vale.
async function nitidezRecorte(jpg, bbox, W, H) {
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const im = await loadImage(jpg), b = cajaEnRecorte(bbox, W, H, im.width, im.height).map(Math.round), S = S_NITIDEZ;
  const x = createCanvas(S, S).getContext('2d');
  x.drawImage(im, b[0], b[1], Math.max(1, b[2]), Math.max(1, b[3]), 0, 0, S, S);
  const d = x.getImageData(0, 0, S, S).data, gris = new Float32Array(S * S);
  for (let i = 0; i < S * S; i++) gris[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  return varLaplaciano(gris, S);
}

function evaluar(m) {
  const motivos = [];
  if (m.lado < LADO_MINIMO) motivos.push('pequena');
  if (m.nitidez < NITIDEZ_MINIMA) motivos.push('movida');
  return { insuficiente: motivos.length > 0, motivos };
}

// Caja de la señal dentro de su recorte guardado (el recorte lleva margen y puede estar reducido)
function cajaEnRecorte(bbox, W, H, cw, ch, margen = 0.15) {
  const [x, y, w, h] = bbox;
  const x0 = Math.max(0, Math.floor(x - w * margen)), y0 = Math.max(0, Math.floor(y - h * margen));
  const x1 = Math.min(W, Math.ceil(x + w * (1 + margen))), y1 = Math.min(H, Math.ceil(y + h * (1 + margen)));
  const kx = cw / Math.max(1, x1 - x0), ky = ch / Math.max(1, y1 - y0);
  return [(x - x0) * kx, (y - y0) * ky, w * kx, h * ky];
}

// c: { W, H, salida, log }. Añade a cada señal imagen { lado, nitidez, motivos } e imagenInsuficiente
async function marcar(senales, c) {
  const st = { insuficientes: 0, ladoMinimo: LADO_MINIMO, nitidezMinima: NITIDEZ_MINIMA };
  for (const s of senales) {
    try {
      const m = { lado: lado(s.bbox), nitidez: await nitidezRecorte(fs.readFileSync(path.join(c.salida, s.recorte)), s.bbox, c.W, c.H) };
      const e = evaluar(m);
      s.imagen = { lado: Math.round(m.lado), nitidez: Math.round(m.nitidez), motivos: e.motivos.length ? e.motivos : undefined };
      s.imagenInsuficiente = e.insuficiente;
      if (e.insuficiente) st.insuficientes++;
    } catch (e) { c.log('warn', 'calidad ' + s.id + ': ' + e.message); }
  }
  return st;
}

module.exports = { nitidezRecorte, evaluar, cajaEnRecorte, varLaplaciano, marcar, LADO_MINIMO, NITIDEZ_MINIMA };
