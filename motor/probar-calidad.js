#!/usr/bin/env node
'use strict';
/* Prueba del filtro de calidad sobre recorridos YA procesados, sin tocar sus resultados: para cada
   señal pedida busca otro fotograma en el vídeo y guarda el recorte de antes y el de después.
   Uso: node --expose-gc probar-calidad.js <recorrido> --resultados <carpeta con resultados.json> --salida <carpeta>
          [--senales track_5,track_9 | --revision revision.json [--estado revisar]] [--hilos N]
   Deja en --salida: prueba_<recorrido>.json y <recorrido>_<señal>_antes.jpg / _despues.jpg */
const fs = require('fs');
const path = require('path');
const { crearEntorno } = require('./entorno');
const { localizar, fuente, sondear, desfaseRejilla } = require('./video');
const Calidad = require('./calidad');

const argv = process.argv.slice(2);
const arg = n => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : undefined; };

(async () => {
  const entrada = argv[0], dirRes = arg('resultados'), salida = arg('salida');
  if (!entrada || !dirRes || !salida) { console.log('Uso: ver la cabecera de probar-calidad.js'); process.exit(1); }
  const res = JSON.parse(fs.readFileSync(path.join(dirRes, 'resultados.json'), 'utf8'));
  let ids = arg('senales') ? arg('senales').split(',') : null;
  if (!ids && arg('revision')) {
    const rev = JSON.parse(fs.readFileSync(arg('revision'), 'utf8'));
    if (rev.procesado !== res.procesado) throw new Error('la revisión es de otro proceso del recorrido');
    ids = Object.keys(rev.senales).filter(k => rev.senales[k].estado === (arg('estado') || 'revisar'));
  }
  const senales = res.senales.filter(s => !ids || ids.includes(String(s.id)));
  const rec = localizar(entrada), src = fuente(rec.videos), info = sondear(src);
  const env = crearEntorno({ hilos: Number(arg('hilos')) || 0, log: (n, m) => { if (n !== 'info') console.error(`[${n}] ${m}`); } });
  await env.get('Detector').init(() => {});
  const c = { src, W: info.W, H: info.H, dur: info.dur, fps: info.fps, env, FastDetector: env.get('FastDetector'), SignTracker: env.get('SignTracker') };
  fs.mkdirSync(salida, { recursive: true });
  const out = [];
  for (const s of senales) {
    const t0 = Date.now(), base = path.join(salida, `${res.recorrido}_${s.id}`);
    // Resultados de antes del 17/12: tVideo contaba desde la rejilla del análisis
    const t = s.tVideo + (!res.tiempoReal && !s.recorteMejorado ? desfaseRejilla(info, (res.stats && res.stats.pasoS) || 0.125) : 0);
    const fila = { id: s.id, tAntes: t };
    try {
      const jpg = fs.readFileSync(path.join(dirRes, s.recorte));
      const antes = { lado: Calidad.medir({ data: [], width: 0, height: 0 }, s.bbox).lado, nitidez: await Calidad.nitidezRecorte(jpg, s.bbox, info.W, info.H) };
      fila.antes = Object.assign({}, antes, Calidad.evaluar(antes));
      fs.writeFileSync(base + '_antes.jpg', jpg);
      if (!fila.antes.ok) {
        const r = await Calidad.buscarMejor({ tVideo: t, bbox: s.bbox }, c);
        Object.assign(fila, { seguidos: r.seguidos, desde: r.desde, hasta: r.hasta });
        if (r.mejor) {
          const j2 = await r.mejor.crop.encode('jpeg', 92);
          const m = { lado: r.mejor.medida.lado, nitidez: await Calidad.nitidezRecorte(j2, r.mejor.bbox, info.W, info.H) };
          fila.despues = Object.assign({ t: r.mejor.t, bbox: r.mejor.bbox.map(Math.round) }, m, Calidad.evaluar(m));
          fs.writeFileSync(base + '_despues.jpg', j2);
        }
      }
    } catch (e) { fila.error = e.message; }
    fila.ms = Date.now() - t0;
    out.push(fila);
    const f = m => m ? `${Math.round(m.lado)} px, nitidez ${Math.round(m.nitidez)}${m.insuficiente ? ' INSUFICIENTE' : m.ok ? ' ok' : ''}` : '—';
    console.log(`${s.id}: antes ${f(fila.antes)} → después ${f(fila.despues)} · ${fila.seguidos || 0} fotogramas en ${(fila.ms / 1000).toFixed(1)} s${fila.error ? ' · ERROR ' + fila.error : ''}`);
    fs.writeFileSync(path.join(salida, `prueba_${res.recorrido}.json`), JSON.stringify(out, null, 1));   // tras cada señal, por si se corta
  }
})().catch(e => { console.error('Error:', e.message); process.exit(1); });
