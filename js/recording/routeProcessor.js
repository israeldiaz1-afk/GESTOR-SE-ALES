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
  function createAnalyser(W, H) {
    const full = document.createElement('canvas');
    full.width = W; full.height = H;
    const ctx = full.getContext('2d', { willReadFrequently: true });
    const tiles = RouteLog.tileLayout(W, H);
    const tile = document.createElement('canvas');
    tile.width = tile.height = tiles[0].s;
    const tctx = tile.getContext('2d');
    SignTracker.reset();
    let infMs = 0;
    const an = {
      canvas: full, ctx, tiles, samples: 0,
      msPerSample: () => an.samples ? infMs / an.samples : 0,
      async analyse(t) {
        const a0 = performance.now();
        let dets = [];
        for (const o of tiles) {
          tctx.drawImage(full, o.x, o.y, o.s, o.s, 0, 0, o.s, o.s);
          const raw = await FastDetector.detect(tile);
          for (const d of raw) dets.push({ bbox: [d.bbox[0] + o.x, d.bbox[1] + o.y, d.bbox[2], d.bbox[3]], score: d.score });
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

  // Tras analizar todo: quita luces encendidas, identifica cada pista y la sitúa con el GPS
  async function finalize(gps, onIdentify) {
    const t1 = performance.now();
    let best = SignTracker.getBestSigns();
    const before = best.length;
    best = best.filter(s => {
      try {
        const c = s.crop;
        const f = RouteLog.lightFeatures(c.getContext('2d').getImageData(0, 0, c.width, c.height).data, c.width, c.height);
        return !RouteLog.isLight(f);
      } catch { return true; }
    });
    const lights = before - best.length;
    best = await Detector.identifySigns(best, onIdentify);
    for (const s of best) {
      const tv = (s.bestT ?? s.ts) / 1000;
      s.tVideo = tv;
      s.gps = RouteLog.positionAt(gps || [], tv);
    }
    return { signs: best, stats: { lights, idS: (performance.now() - t1) / 1000 } };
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

  return { run, createAnalyser, finalize, STEP_S, RATE };
})();
