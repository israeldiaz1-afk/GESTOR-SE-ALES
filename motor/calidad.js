'use strict';
/* Calidad de la imagen de cada señal: decide si el recorte vale y, si no, busca otro fotograma.
   - medir(): lado de la señal en píxeles del vídeo y nitidez (detalle) de lo que hay en su caja.
   - evaluar(): vale / no vale y por qué (pequeña, movida).
   - buscarMejor(): sigue la señal en el vídeo fotograma a fotograma, hacia delante y hacia atrás
     desde el recorte actual, y devuelve el mejor fotograma del tramo en que se ve.
   - filtrar(): lo anterior para todas las señales de un recorrido; las que siguen mal se quedan
     marcadas con imagenInsuficiente, nunca se quitan.
   Los umbrales salen de 339 señales revisadas a mano (22/12/2026): con lado < 80 o nitidez < 300
   caen 79 de las 118 «revisar» y 11 de las 221 «bien». Miden la imagen, no el estado de la señal. */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { FFMPEG, lectorFotogramas } = require('./video');

const LADO_OBJETIVO = 140;   // por debajo se busca otro fotograma (a partir de aquí, solo el 4-5 % acabó en «revisar»)
const LADO_MINIMO = 80;      // si tras buscar no llega a esto, imagen insuficiente
const NITIDEZ_MINIMA = 300;  // por debajo, movida o emborronada (varianza del Laplaciano, ver nitidezRecorte)
const S_NITIDEZ = 64;
const S_DETALLE = 128;       // tamaño para comparar fotogramas de la misma señal: una pequeña ampliada o una movida pierden detalle

const TRAMO_S = 0.5;         // el vídeo se lee por tramos cortos y solo la zona de la señal
const MAX_ADELANTE_S = 3, MAX_ATRAS_S = 3;
const PERDIDA_S = 0.4;       // sin verla este tiempo, se deja de seguir
const MEJORA_MIN = 1.1;      // el fotograma nuevo tiene que ser al menos un 10 % mejor

const lado = b => Math.sqrt(Math.max(0, b[2] * b[3]));

// Zona [x, y, w, h] de una imagen RGBA reducida o ampliada a S×S en gris: media de los píxeles
// que caen en cada celda al reducir, interpolación bilineal al ampliar
function grisA(img, bbox, S) {
  const { data, width: W, height: H } = img;
  const x0 = Math.max(0, bbox[0]), y0 = Math.max(0, bbox[1]);
  const w = Math.min(W, bbox[0] + bbox[2]) - x0, h = Math.min(H, bbox[1] + bbox[3]) - y0;
  const out = new Float32Array(S * S);
  if (w < 2 || h < 2) return out;
  const g = (x, y) => { const i = (y * W + x) * 4; return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]; };
  const bil = (fx, fy) => {
    fx = Math.min(Math.max(fx, 0), W - 1); fy = Math.min(Math.max(fy, 0), H - 1);
    const xa = Math.floor(fx), ya = Math.floor(fy), xb = Math.min(W - 1, xa + 1), yb = Math.min(H - 1, ya + 1), u = fx - xa, v = fy - ya;
    return (g(xa, ya) * (1 - u) + g(xb, ya) * u) * (1 - v) + (g(xa, yb) * (1 - u) + g(xb, yb) * u) * v;
  };
  const kx = w / S, ky = h / S, nx = Math.max(1, Math.ceil(kx)), ny = Math.max(1, Math.ceil(ky));
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
    let sum = 0;
    for (let b = 0; b < ny; b++) for (let a = 0; a < nx; a++) sum += bil(x0 + (i + (a + 0.5) / nx) * kx - 0.5, y0 + (j + (b + 0.5) / ny) * ky - 0.5);
    out[j * S + i] = sum / (nx * ny);
  }
  return out;
}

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

// Detalle en la dirección que menos tiene: el barrido borra los bordes verticales pero deja nítidos
// los horizontales, y midiendo todo junto una señal movida pasa por buena
function detalleMinimo(gris, S) {
  let ax = 0, qx = 0, ay = 0, qy = 0, n = 0;
  for (let y = 1; y < S - 1; y++) for (let x = 1; x < S - 1; x++) {
    const i = y * S + x, c = 2 * gris[i];
    const dx = gris[i - 1] + gris[i + 1] - c, dy = gris[i - S] + gris[i + S] - c;
    ax += dx; qx += dx * dx; ay += dy; qy += dy * dy; n++;
  }
  return Math.min(qx / n - (ax / n) ** 2, qy / n - (ay / n) ** 2);
}

// ¿Es la misma señal? Correlación de las dos miniaturas en gris, admitiendo que la caja baile un poco
function parecido(a, b, S) {
  let mejor = -1;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let y = Math.max(0, -dy); y < Math.min(S, S - dy); y++) for (let x = Math.max(0, -dx); x < Math.min(S, S - dx); x++) {
      const p = a[y * S + x], q = b[(y + dy) * S + x + dx];
      n++; sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q;
    }
    const va = saa - sa * sa / n, vb = sbb - sb * sb / n;
    const c = va > 1 && vb > 1 ? (sab - sa * sb / n) / Math.sqrt(va * vb) : 0;
    if (c > mejor) mejor = c;
  }
  return mejor;
}
const S_MINI = 24, PARECIDO_MIN = 0.4;

function medir(img, bbox) {
  return { lado: lado(bbox), detalle: detalleMinimo(grisA(img, bbox, S_DETALLE), S_DETALLE) };
}

// Nitidez del recorte guardado (JPEG), sin su margen. Se mide igual que al calibrar el umbral:
// un drawImage a 64×64 con el suavizado por defecto; con otra reducción el umbral no vale.
async function nitidezRecorte(jpg, bbox, W, H) {
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const im = await loadImage(jpg), b = cajaEnRecorte(bbox, W, H, im.width, im.height).map(Math.round), S = S_NITIDEZ;
  const x = createCanvas(S, S).getContext('2d');
  x.drawImage(im, b[0], b[1], Math.max(1, b[2]), Math.max(1, b[3]), 0, 0, S, S);
  return varLaplaciano(grisA({ data: x.getImageData(0, 0, S, S).data, width: S, height: S }, [0, 0, S, S], S), S);
}

// ok: la imagen llega al objetivo; insuficiente: no llega ni al mínimo (si no hay otra mejor)
function evaluar(m) {
  const motivos = [];
  if (m.lado < LADO_MINIMO) motivos.push('pequena');
  if (m.nitidez < NITIDEZ_MINIMA) motivos.push('movida');
  return { ok: !motivos.length && m.lado >= LADO_OBJETIVO, insuficiente: motivos.length > 0, motivos };
}

// Nota para comparar fotogramas de la MISMA señal (entre señales distintas no significa nada). El
// tamaño cuenta hasta llegar al objetivo; a partir de ahí manda el detalle: al acercarse más, el
// barrido crece más deprisa que la señal
function nota(m) { return Math.sqrt(Math.max(0, m.detalle)) * Math.min(m.lado, LADO_OBJETIVO); }

// Caja de la señal dentro de su recorte guardado (el recorte lleva margen y puede estar reducido)
function cajaEnRecorte(bbox, W, H, cw, ch, margen = 0.15) {
  const [x, y, w, h] = bbox;
  const x0 = Math.max(0, Math.floor(x - w * margen)), y0 = Math.max(0, Math.floor(y - h * margen));
  const x1 = Math.min(W, Math.ceil(x + w * (1 + margen))), y1 = Math.min(H, Math.ceil(y + h * (1 + margen)));
  const kx = cw / Math.max(1, x1 - x0), ky = ch / Math.max(1, y1 - y0);
  return [(x - x0) * kx, (y - y0) * ky, w * kx, h * ky];
}

const mover = (b, v, dt) => {   // caja prevista dt segundos después: el centro se mueve y el lado crece
  const k = Math.min(1.5, Math.max(0.6, 1 + v.k * dt));
  const cx = b[0] + b[2] / 2 + v.x * dt, cy = b[1] + b[3] / 2 + v.y * dt;
  return [cx - b[2] * k / 2, cy - b[3] * k / 2, b[2] * k, b[3] * k];
};

// De las detecciones de un fotograma, la que continúa la caja prevista (null si ninguna encaja)
function elegir(dets, prevista, seguro) {
  const L = lado(prevista), cx = prevista[0] + prevista[2] / 2, cy = prevista[1] + prevista[3] / 2;
  const puerta = L * (seguro ? 0.6 : 1.1) + 6;
  let mejor = null, dm = Infinity;
  for (const d of dets) {
    const r = lado(d.bbox) / L;
    if (r > 1.5 || r < 0.67) continue;
    const dist = Math.hypot(d.bbox[0] + d.bbox[2] / 2 - cx, d.bbox[1] + d.bbox[3] / 2 - cy) + L * Math.abs(Math.log(r));
    if (dist < puerta && dist < dm) { dm = dist; mejor = d; }
  }
  return mejor;
}

// Zona del fotograma que hay que leer para seguir la señal durante el tramo (par, dentro de la imagen)
function zonaTramo(b, v, dt, W, H) {
  const f = mover(b, v, dt), L = Math.max(lado(b), lado(f)), m = Math.max(160, 2.5 * L);
  const x0 = Math.max(0, Math.floor((Math.min(b[0], f[0]) - m) / 2) * 2), y0 = Math.max(0, Math.floor((Math.min(b[1], f[1]) - m) / 2) * 2);
  const x1 = Math.min(W, Math.ceil((Math.max(b[0] + b[2], f[0] + f[2]) + m) / 2) * 2), y1 = Math.min(H, Math.ceil((Math.max(b[1] + b[3], f[1] + f[3]) + m) / 2) * 2);
  if (x1 - x0 < 64 || y1 - y0 < 64) return null;
  return { x: x0, y: y0, w: (x1 - x0) & ~1, h: (y1 - y0) & ~1 };
}

// Fotogramas (RGBA) de una zona del vídeo entre a y b segundos, a ritmo completo.
// onFrame(buf, t) devuelve false para dejar de leer.
async function leerZona(src, a, b, z, fps, onFrame) {
  const p = spawn(FFMPEG, ['-v', 'error', '-nostdin', '-threads', '2', '-ss', a.toFixed(4), '-i', src, '-t', (b - a).toFixed(4),
    '-vf', `crop=${z.w}:${z.h}:${z.x}:${z.y}`, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '', cortado = false;
  p.stderr.on('data', d => { err = (err + d).slice(-500); });
  const fin = new Promise((res, rej) => { p.on('close', res); p.on('error', rej); });
  fin.catch(() => {});
  const leer = lectorFotogramas(p.stdout, z.w * z.h * 4);
  let n = 0;
  for (;; n++) {
    const buf = await leer();
    if (!buf) break;
    if (await onFrame(buf, a + (n + 0.5) / fps) === false) { cortado = true; p.stdout.destroy(); p.kill(); break; }
  }
  const code = await fin;
  if (code && !cortado) throw new Error('ffmpeg: ' + (err.trim().split('\n').pop() || 'código ' + code));
  return n;
}

/* s: { tVideo, bbox }. Devuelve { base, mejor, seguidos, desde, hasta }: base = medida del recorte
   actual; mejor = { t, bbox, medida, crop } o null si no hay un fotograma claramente mejor. */
async function buscarMejor(s, c) {
  const { src, W, H, dur, fps, env, FastDetector, SignTracker } = c;
  const semilla = s.bbox.slice(), t0 = s.tVideo;
  const r = { base: null, mejor: null, seguidos: 0, desde: t0, hasta: t0 };
  let mejorNota = 0, baseNota = 0, mejorVisto = null, mini0 = null;

  // Analiza un fotograma de la zona: detecta cerca de la caja prevista y actualiza el seguimiento
  async function paso(buf, t, z, st) {
    const img = { data: buf, width: z.w, height: z.h };
    if (!r.base) {   // el recorte actual, medido sobre el propio vídeo
      const b = [semilla[0] - z.x, semilla[1] - z.y, semilla[2], semilla[3]];
      r.base = medir(img, b); baseNota = nota(r.base);
      mini0 = grisA(img, b, S_MINI);
    }
    const dt = t - st.t, prev = mover(st.b, st.v, dt), L = lado(prev);
    const R = Math.round(Math.min(z.w, z.h, Math.max(256, 4 * L)));
    const rx = Math.round(Math.min(Math.max(0, prev[0] + prev[2] / 2 - z.x - R / 2), z.w - R));
    const ry = Math.round(Math.min(Math.max(0, prev[1] + prev[3] / 2 - z.y - R / 2), z.h - R));
    const lz = env.createCanvas(R, R), px = new Uint8ClampedArray(R * R * 4);
    for (let y = 0; y < R; y++) px.set(buf.subarray(((ry + y) * z.w + rx) * 4, ((ry + y) * z.w + rx + R) * 4), y * R * 4);
    lz.getContext('2d').putImageData(new env.ImageData(px, R, R), 0, 0);
    const dets = (await FastDetector.detect(lz)).map(d => ({ bbox: [d.bbox[0] + rx + z.x, d.bbox[1] + ry + z.y, d.bbox[2], d.bbox[3]], score: d.score }));
    const d = elegir(dets, prev, st.n >= 3);
    if (!d) return;
    const local = [d.bbox[0] - z.x, d.bbox[1] - z.y, d.bbox[2], d.bbox[3]];
    const mini = grisA(img, local, S_MINI);
    if (parecido(mini, st.mini || mini0, S_MINI) < PARECIDO_MIN) return;
    if (Math.abs(dt) > 1e-4 && st.n) {
      const q = st.n < 2 ? 1 : 0.5, b = st.b;
      const nx = (d.bbox[0] + d.bbox[2] / 2 - b[0] - b[2] / 2) / dt, ny = (d.bbox[1] + d.bbox[3] / 2 - b[1] - b[3] / 2) / dt, nk = (lado(d.bbox) / lado(b) - 1) / dt;
      st.v = { x: st.v.x + (nx - st.v.x) * q, y: st.v.y + (ny - st.v.y) * q, k: Math.max(-4, Math.min(4, st.v.k + (nk - st.v.k) * 0.3)) };
    }
    st.t = t; st.b = d.bbox; st.mini = mini; st.n++;
    r.seguidos++; r.desde = Math.min(r.desde, t); r.hasta = Math.max(r.hasta, t);
    const m = 0.004, borde = d.bbox[0] <= W * m || d.bbox[1] <= H * m || d.bbox[0] + d.bbox[2] >= W * (1 - m) || d.bbox[1] + d.bbox[3] >= H * (1 - m);
    st.borde = borde ? st.borde + 1 : 0;
    if (borde) return;                      // cortada por el borde: no vale
    const med = medir(img, local), n = nota(med);
    if (Math.abs(t - t0) < 0.07 && n > baseNota) { baseNota = n; r.base = med; }   // el mismo fotograma, con la caja bien puesta
    if (n > mejorNota) {
      mejorNota = n;
      // Recorte con su margen, sacado de la zona leída (el margen cabe: la zona es bastante mayor)
      const cz = env.createCanvas(z.w, z.h);
      cz.getContext('2d').putImageData(new env.ImageData(new Uint8ClampedArray(buf.buffer, buf.byteOffset, z.w * z.h * 4), z.w, z.h), 0, 0);
      mejorVisto = { t, bbox: d.bbox.slice(), medida: med, crop: SignTracker.cropOf(cz, local) };
    }
  }

  for (const dir of [1, -1]) {
    const st = { t: t0, b: semilla.slice(), v: { x: 0, y: 0, k: 0 }, n: 0, borde: 0, mini: null };
    const lim = dir > 0 ? Math.min(dur || t0 + MAX_ADELANTE_S, t0 + MAX_ADELANTE_S) : Math.max(0, t0 - MAX_ATRAS_S);
    let t = dir > 0 ? Math.max(0, t0 - 0.5 / fps) : t0;
    const sigue = () => Math.abs(t - st.t) <= PERDIDA_S && st.borde < 3 && (dir > 0 || lado(st.b) >= 0.6 * lado(semilla));
    while (sigue() && (lim - t) * dir > 0.5 / fps) {
      const f = dir > 0 ? Math.min(lim, t + TRAMO_S) : Math.max(lim, t - TRAMO_S);
      const z = zonaTramo(mover(st.b, st.v, t - st.t), st.v, f - t, W, H);
      if (!z) break;
      let ultimo = null;
      const dentro = () => {   // ¿sigue lejos del borde de la zona leída? (el borde de la imagen no cuenta)
        const b = mover(st.b, st.v, dir / fps), g = 0.5 * lado(b);
        return !((z.x > 0 && b[0] - g < z.x) || (z.y > 0 && b[1] - g < z.y) || (z.x + z.w < W - 1 && b[0] + b[2] + g > z.x + z.w) || (z.y + z.h < H - 1 && b[1] + b[3] + g > z.y + z.h));
      };
      if (dir > 0) {
        await leerZona(src, t, f, z, fps, async (buf, tk) => { await paso(buf, tk, z, st); ultimo = tk; return dentro() && st.borde < 3; });
      } else {
        // Hacia atrás: se guardan los fotogramas del tramo (solo la zona) y se recorren al revés
        const fr = [];
        await leerZona(src, f, t, z, fps, (buf, tk) => { fr.push([buf, tk]); });
        while (fr.length) { const [buf, tk] = fr.pop(); await paso(buf, tk, z, st); ultimo = tk; if (!dentro()) break; }
      }
      if (ultimo === null) break;           // fin del vídeo
      t = ultimo + dir * 0.5 / fps;
      if (global.gc) global.gc();
    }
  }
  if (mejorVisto && mejorNota > baseNota * MEJORA_MIN && mejorVisto.medida.lado >= 0.7 * r.base.lado) r.mejor = mejorVisto;
  return r;
}

async function filtrar(senales, c) {
  const st = { buscadas: 0, mejoradas: 0, insuficientes: 0, ladoObjetivo: LADO_OBJETIVO, ladoMinimo: LADO_MINIMO, nitidezMinima: NITIDEZ_MINIMA };
  for (const s of senales) {
    const archivo = path.join(c.salida, s.recorte);
    let m;
    try { m = { lado: lado(s.bbox), nitidez: await nitidezRecorte(fs.readFileSync(archivo), s.bbox, c.W, c.H) }; }
    catch (e) { c.log('warn', 'calidad ' + s.id + ': ' + e.message); continue; }
    let e = evaluar(m), buscada = false, mejorada = false;
    if (!e.ok && c.buscar) {
      buscada = true; st.buscadas++;
      try {
        const r = await buscarMejor(s, c);
        if (r.mejor) {
          const jpg = await r.mejor.crop.encode('jpeg', 92);
          m = { lado: r.mejor.medida.lado, nitidez: await nitidezRecorte(jpg, r.mejor.bbox, c.W, c.H) };
          fs.writeFileSync(archivo, jpg);
          e = evaluar(m); mejorada = true; st.mejoradas++;
          s.bbox = r.mejor.bbox.map(Math.round); s.tVideo = +r.mejor.t.toFixed(2);
          s.gps = c.RouteLog.positionAt(c.gps || [], r.mejor.t); s.recorteMejorado = true;
        }
      } catch (err) { c.log('warn', 'buscar ' + s.id + ': ' + err.message); }
    }
    s.imagen = { lado: Math.round(m.lado), nitidez: Math.round(m.nitidez), buscada, mejorada, motivos: e.motivos.length ? e.motivos : undefined };
    s.imagenInsuficiente = e.insuficiente;
    if (e.insuficiente) st.insuficientes++;
  }
  return st;
}

module.exports = { medir, detalleMinimo, nitidezRecorte, evaluar, nota, elegir, mover, zonaTramo, cajaEnRecorte, parecido, grisA, varLaplaciano, buscarMejor, filtrar,
                   LADO_OBJETIVO, LADO_MINIMO, NITIDEZ_MINIMA };
