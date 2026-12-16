'use strict';
/* Procesado de un recorrido grabado (fase 1).
   Lectura SECUENCIAL del vídeo: se reproduce y, cada STEP_S segundos de vídeo,
   requestVideoFrameCallback entrega el fotograma; se pausa, se analiza y se sigue.
   Sin búsquedas: en el A56 buscar cuesta 230 ms por fotograma y reproducir entrega 24/s.
   El detector rápido (480) mira el fotograma COMPLETO en teselas cuadradas (en vertical,
   2 de 1080), en vez de reducirlo entero a 270×480 como en directo.
   El seguimiento usa el tiempo del vídeo; al terminar, cada pista se identifica con su
   ventana de 640 px y se sitúa con el GPS interpolado (posición del vehículo, aproximada). */
const RouteProcessor = (() => {
  const STEP_S = 0.125;   // 8 análisis por segundo de vídeo
  const RATE = 3;         // velocidad de reproducción entre análisis

  const once = (el, ev, ms = 15000) => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`tiempo agotado esperando ${ev}`)), ms);
    el.addEventListener(ev, () => { clearTimeout(t); res(); }, { once: true });
  });
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Los MP4 de MediaRecorder pueden no traer duración: se obtiene saltando al final
  async function _duration(v) {
    if (Number.isFinite(v.duration) && v.duration > 0) return v.duration;
    v.currentTime = 1e7;
    await once(v, 'seeked').catch(() => {});
    const d = v.duration;
    v.currentTime = 0;
    await once(v, 'seeked').catch(() => {});
    return Number.isFinite(d) ? d : 0;
  }

  /* Analizador de fotogramas compartido por la app (vídeo en pantalla) y el motor de PC (ffmpeg).
     Quien lo usa dibuja el fotograma en an.ctx (W×H) y llama a an.analyse(t) con t en segundos. */
  // opts.fine: lado de una segunda rejilla de teselas más pequeñas (p. ej. 540) para que el
  // detector vea las señales lejanas casi a resolución nativa. Solo en el motor del PC.
  function createAnalyser(W, H, opts = {}) {
    const full = document.createElement('canvas');
    full.width = W; full.height = H;
    const ctx = full.getContext('2d', { willReadFrequently: true });
    const tiles = RouteLog.tileLayout(W, H).map(t => Object.assign({ fine: false }, t));
    if (opts.fine && opts.fine < Math.min(W, H)) for (const t of RouteLog.tileGrid(W, H, opts.fine)) tiles.push(Object.assign({ fine: true }, t));
    const canv = {};
    const tileCanvas = sz => {
      if (!canv[sz]) { const c = document.createElement('canvas'); c.width = c.height = sz; canv[sz] = { c, x: c.getContext('2d') }; }
      return canv[sz];
    };
    const EDGE = 3;
    SignTracker.reset();
    let infMs = 0;
    const an = {
      canvas: full, ctx, tiles, samples: 0,
      msPerSample: () => an.samples ? infMs / an.samples : 0,
      async analyse(t) {
        const a0 = performance.now();
        let dets = [];
        for (const o of tiles) {
          const tc = tileCanvas(o.s);
          tc.x.drawImage(full, o.x, o.y, o.s, o.s, 0, 0, o.s, o.s);
          const raw = await FastDetector.detect(tc.c);
          for (const d of raw) {
            const [bx, by, bw, bh] = d.bbox;
            // En la rejilla fina, una caja que toca un borde interior está cortada: ya la ve
            // la tesela vecina (si es pequeña) o la rejilla gruesa (si es grande)
            if (o.fine && ((bx < EDGE && o.x > 0) || (by < EDGE && o.y > 0) ||
                           (bx + bw > o.s - EDGE && o.x + o.s < W) || (by + bh > o.s - EDGE && o.y + o.s < H))) continue;
            dets.push({ bbox: [bx + o.x, by + o.y, bw, bh], score: d.score });
          }
        }
        dets = RouteLog.mergeDetections(dets).map((d, i) => ({
          id: `p${an.samples}_${i}`, signType: 'SEÑAL', category: 'sin_identificar',
          confidence: d.score, score: d.score, bbox: d.bbox, sourceW: W, sourceH: H,
          dominantColor: 'gray', color: '#f5c518', isHorizontal: false, pendingId: true,
          ts: Math.round(t * 1000), gps: null,
        }));
        if (dets.length) SignTracker.update(dets, full, W, H, full, t * 1000);
        an.samples++; infMs += performance.now() - a0;
        return dets;
      },
    };
    return an;
  }

  // Quita las luces encendidas (pilotos, semáforos), identifica y sitúa con el GPS
  async function _identify(best, gps, onIdentify, keepWindows) {
    const before = best.length;
    const lightSigns = [];   // las descartadas, con sus medidas, para poder revisarlas
    best = best.filter(s => {
      try {
        const c = s.crop;
        const f = RouteLog.lightFeatures(c.getContext('2d').getImageData(0, 0, c.width, c.height).data, c.width, c.height);
        if (!RouteLog.isLight(f)) return true;
        s.lightFeatures = f; s.tVideo = (s.bestT ?? s.ts) / 1000;
        lightSigns.push(s);
        return false;
      } catch { return true; }
    });
    const lights = before - best.length;
    best = await Detector.identifySigns(best, onIdentify, { keepWindows });
    for (const s of best) {
      const tv = (s.bestT ?? s.ts) / 1000;
      s.tVideo = tv;
      s.gps = RouteLog.positionAt(gps || [], tv);
    }
    return { best, lights, lightSigns };
  }

  // Tras analizar todo: identifica todas las pistas (móvil)
  async function finalize(gps, onIdentify) {
    const t1 = performance.now();
    const r = await _identify(SignTracker.getBestSigns(), gps, onIdentify, false);
    return { signs: r.best, stats: { lights: r.lights, idS: (performance.now() - t1) / 1000 } };
  }

  /* Procesado largo (motor del PC): cada pista se identifica en cuanto se cierra y se suelta
     su memoria. Llamar a closeTracks(tSegundos) tras cada análisis y closeTracks(Infinity) al final.
     onSign(señal) recibe cada señal ya identificada (con su recorte) para guardarla; onLight, si se
     da, cada pista descartada como luz encendida (con su recorte y s.lightFeatures). */
  function createCloser(gps, onSign, onLight) {
    const st = { lights: 0, signs: 0, idMs: 0 };
    return {
      stats: st,
      async closeTracks(t) {
        const now = t === Infinity ? Infinity : t * 1000;
        const closed = SignTracker.takeClosed(now);
        if (closed.length) {
          const t1 = performance.now();
          const r = await _identify(closed, gps, null, true);
          st.lights += r.lights; st.signs += r.best.length; st.idMs += performance.now() - t1;
          for (const s of r.best) await onSign(s);
          if (onLight) for (const s of r.lightSigns) await onLight(s);
        }
        if (now !== Infinity) SignTracker.pruneClosed(now);
      },
    };
  }

  /* opts: { video (elemento <video> visible), blob, gps (registro), ctl ({paused, cancelled}),
             onProgress({t, dur, tracks, signs, samples, msPerSample}), onFrame(dets, W, H) } */
  async function run(opts) {
    const { video: v, blob, gps = [], ctl = {}, onProgress, onFrame } = opts;
    const step = opts.stepS || STEP_S;
    if (!Detector.hasFastDetector()) throw new Error('Falta el detector rápido (models/model_detector.onnx)');

    const url = URL.createObjectURL(blob);
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.src = url;
    try {
      await once(v, 'loadedmetadata');
      const dur = await _duration(v);
      const W = v.videoWidth, H = v.videoHeight;
      const an = createAnalyser(W, H);
      const t0 = performance.now();
      let next = 0, lastT = 0;
      const analyse = async (t) => {
        an.ctx.drawImage(v, 0, 0, W, H);
        const dets = await an.analyse(t);
        if (onFrame) { try { onFrame(dets, W, H); } catch {} }
      };

      await new Promise((resolve, reject) => {
        // play() devuelve una promesa que se rechaza con AbortError si se pausa antes de
        // que arranque (lo hacemos a propósito en cada fotograma analizado): no es un error
        const play = () => v.play().catch(e => { if (e && e.name !== 'AbortError') reject(e); });
        let busy = false, done = false, ended = false;
        const finish = () => { if (done) return; done = true; v.pause(); resolve(); };
        v.addEventListener('ended', () => { ended = true; if (!busy) finish(); }, { once: true });
        v.addEventListener('error', () => reject(new Error('No se pudo leer el vídeo')), { once: true });
        const onVF = async (_now, md) => {
          if (done) return;
          if (ctl.cancelled) return finish();
          const t = md.mediaTime;
          if (t + 0.001 < next) { v.requestVideoFrameCallback(onVF); return; }
          busy = true;
          v.pause();
          try { await analyse(t); } catch (e) { Logger.warn('procesado:', e); }
          lastT = t;
          while (next <= t) next += step;
          if (onProgress) {
            try { onProgress({ t, dur, tracks: SignTracker.getActiveCount(), signs: SignTracker.getBestSigns().length,
                               samples: an.samples, msPerSample: an.msPerSample(), wallS: (performance.now() - t0) / 1000 }); } catch {}
          }
          while (ctl.paused && !ctl.cancelled) await sleep(200);
          busy = false;
          if (ctl.cancelled || ended || (dur && t >= dur - 0.02)) return finish();
          v.requestVideoFrameCallback(onVF);
          v.playbackRate = opts.rate || RATE;
          play();
        };
        v.playbackRate = opts.rate || RATE;
        v.requestVideoFrameCallback(onVF);
        play();
      });

      const stats = { dur, samples: an.samples, msPerSample: an.msPerSample(), tiles: an.tiles.length,
                      wallS: (performance.now() - t0) / 1000, lastT, cancelled: !!ctl.cancelled };
      if (ctl.cancelled) return { signs: [], stats };
      const fin = await finalize(gps, opts.onIdentify);
      Object.assign(stats, fin.stats);
      return { signs: fin.signs, stats };
    } finally {
      v.removeAttribute('src');
      try { v.load(); } catch {}
      URL.revokeObjectURL(url);
    }
  }

  return { run, createAnalyser, finalize, createCloser, STEP_S, RATE };
})();
