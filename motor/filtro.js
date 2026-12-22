'use strict';
/* Segundo filtro: mira el recorte de cada detección y aparta las que no parecen una señal
   (semáforos, ruedas, pilotos, cielo…). No borra ninguna: quedan en resultados.json con
   apartada: true y el panel las enseña en su propio grupo, desde donde se recuperan.
   Dos redes preentrenadas (ImageNet, sin reentrenar) resumen el recorte en números, y una regresión
   logística entrenada con las 735 detecciones que revisó Israel (22/12/2026) decide.
   Medido en recorridos que no había visto: aparta 190 de 290 falsas y 8 de 445 señales.
   Las que el motor identificó con alguna etiqueta no se apartan nunca.
   El recorte se reduce igual que al entrenar (bicúbica con suavizado, como Pillow): con otra
   reducción los números cambian y el umbral no vale. */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'modelos');
const N = 224, FONDO = [124, 116, 104], MEDIA = [0.485, 0.456, 0.406], DESV = [0.229, 0.224, 0.225];

function pesosBicubica(ent, sal) {
  const esc = ent / sal, f = Math.max(1, esc), sop = 2 * f, a = -0.5, out = [];
  const k = x => { x = Math.abs(x); return x < 1 ? ((a + 2) * x - (a + 3)) * x * x + 1 : x < 2 ? (((x - 5) * x + 8) * x - 4) * a : 0; };
  for (let i = 0; i < sal; i++) {
    const c = (i + 0.5) * esc, x0 = Math.max(0, Math.trunc(c - sop + 0.5)), x1 = Math.min(ent, Math.trunc(c + sop + 0.5));
    const w = []; let t = 0;
    for (let x = x0; x < x1; x++) { const v = k((x - c + 0.5) / f); w.push(v); t += v; }
    out.push({ x0, w: w.map(v => v / t) });
  }
  return out;
}
const a8 = v => v <= 0 ? 0 : v >= 255 ? 255 : Math.floor(v + 0.5);

// RGBA de w×h → RGB de nw×nh, primero en horizontal y luego en vertical
function reducir(d, w, h, nw, nh) {
  const px = pesosBicubica(w, nw), py = pesosBicubica(h, nh), m = new Uint8Array(nw * h * 3), o = new Uint8Array(nw * nh * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < nw; x++) for (let c = 0; c < 3; c++) {
    const p = px[x]; let s = 0;
    for (let i = 0; i < p.w.length; i++) s += p.w[i] * d[(y * w + p.x0 + i) * 4 + c];
    m[(y * nw + x) * 3 + c] = a8(s);
  }
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) for (let c = 0; c < 3; c++) {
    const p = py[y]; let s = 0;
    for (let i = 0; i < p.w.length; i++) s += p.w[i] * m[((p.x0 + i) * nw + x) * 3 + c];
    o[(y * nw + x) * 3 + c] = a8(s);
  }
  return o;
}

// Entrada de las redes: el recorte centrado en 224×224 y su espejo (2×3×224×224)
function entrada(d, w, h) {
  const k = N / Math.max(w, h), nw = Math.max(1, Math.round(w * k)), nh = Math.max(1, Math.round(h * k));
  const r = reducir(d, w, h, nw, nh), ox = Math.floor((N - nw) / 2), oy = Math.floor((N - nh) / 2), P = N * N, t = new Float32Array(6 * P);
  for (let c = 0; c < 3; c++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const dentro = x >= ox && x < ox + nw && y >= oy && y < oy + nh;
    const v = ((dentro ? r[((y - oy) * nw + x - ox) * 3 + c] : FONDO[c]) / 255 - MEDIA[c]) / DESV[c];
    t[c * P + y * N + x] = v;
    t[(3 + c) * P + y * N + (N - 1 - x)] = v;
  }
  return t;
}

// Datos de la detección que acompañan a la imagen, en el orden de «meta» en filtro.json
function datos(s) {
  const [, , w, h] = s.bbox;
  return [Math.log(Math.max(w * h, 1)), Math.log(Math.max(w, 1) / Math.max(h, 1)), Math.log(s.vecesVista || 1), s.calidad || 0, s.posibleLuz ? 1 : 0, s.etiquetaModelo ? 1 : 0];
}
function logistica(pesos, sesgo, x) {
  if (x.length !== pesos.length) throw new Error(`el filtro espera ${pesos.length} valores y hay ${x.length}`);
  let z = sesgo; for (let i = 0; i < x.length; i++) z += pesos[i] * x[i];
  return 1 / (1 + Math.exp(-z));
}
const seAparta = (p, s, umbral) => p < umbral && !s.codigo && !s.etiquetaModelo;

async function abrir({ hilos } = {}) {
  const ort = require('onnxruntime-node');
  const cfg = JSON.parse(fs.readFileSync(path.join(DIR, 'filtro.json'), 'utf8')), redes = [];
  for (const r of cfg.redes) redes.push(Object.assign({}, r, { ses: await ort.InferenceSession.create(path.join(DIR, r.modelo), { executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads: hilos || 4, interOpNumThreads: 1 }) }));
  return {
    umbral: cfg.umbral, entrenado: cfg.entrenado,
    // Probabilidad (0-1) de que el recorte sea una señal
    async puntuar(jpg, s) {
      const { createCanvas, loadImage } = require('@napi-rs/canvas');
      const im = await loadImage(jpg), x = createCanvas(im.width, im.height).getContext('2d');
      x.drawImage(im, 0, 0);
      const t = new ort.Tensor('float32', entrada(x.getImageData(0, 0, im.width, im.height).data, im.width, im.height), [2, 3, N, N]), m = datos(s);
      let p = 0;
      for (const r of redes) {
        const e = (await r.ses.run({ x: t })).e.data, n = e.length / 2, v = new Float64Array(n + m.length);
        for (let i = 0; i < n; i++) v[i] = (e[i] + e[n + i]) / 2;
        v.set(m, n);
        p += logistica(r.pesos, r.sesgo, v) / redes.length;
      }
      return p;
    },
    async cerrar() { for (const r of redes) await r.ses.release(); },
  };
}

// c: { salida, hilos, log }. Añade a cada señal pSenal y apartada. Si algo falla, no se aparta nada de más.
async function marcar(senales, c) {
  const st = { apartadas: 0 };
  let f;
  try { f = await abrir(c); } catch (e) { c.log('warn', 'filtro de falsas no disponible: ' + e.message); st.error = e.message; return st; }
  st.umbral = +f.umbral.toFixed(4); st.entrenado = f.entrenado;
  try {
    for (const s of senales) {
      try {
        const p = await f.puntuar(fs.readFileSync(path.join(c.salida, s.recorte)), s);
        s.pSenal = +p.toFixed(3);
        s.apartada = seAparta(p, s, f.umbral);
        if (s.apartada) st.apartadas++;
      } catch (e) { c.log('warn', 'filtro ' + s.id + ': ' + e.message); }
    }
  } finally { await f.cerrar(); }
  return st;
}

module.exports = { marcar, abrir, seAparta, datos, entrada, reducir, logistica };
