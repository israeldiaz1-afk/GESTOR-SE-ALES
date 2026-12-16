'use strict';
/* ═══════════════════════════════════════════════════════════
   DETECTOR.JS — Orquestador unificado de detección
   - Si YoloDetector está disponible → usa la red neuronal
   - Si no → usa ObjectDetector (color+forma) como fallback
   - En modo vídeo, alimenta el SignTracker para elegir la
     mejor imagen de cada señal durante la grabación
   ═══════════════════════════════════════════════════════════ */
const Detector = (() => {
  let _running = false, _loopId = null;
  let _fps = 0, _fcount = 0, _fts = 0;
  let _offscreen = null;
  let _fullCanvas = null; // frame a resolución completa (reutilizable) para los recortes
  let _useYolo = false;
  let _useFast = false;  // detector rápido de 1 clase disponible
  let _sweepMode = false;
  let _mode = 'idle'; // 'video' | 'photo' | 'idle'
  let _busy = false;  // evita solapar inferencias asíncronas
  let _gen = 0;       // generación del bucle: un bucle antiguo no sigue tras parar/reanudar
  let _idleWaiters = []; // promesas que esperan a que termine la inferencia en curso

  async function init(onProgress) {
    // Cargar YOLO de 55 clases (identificador preciso)
    await YoloDetector.load(onProgress);
    _useYolo = YoloDetector.isAvailable();

    // Cargar el detector RÁPIDO de 1 clase (para vídeo)
    await FastDetector.load(onProgress);
    _useFast = FastDetector.isAvailable();

    // Cargar siempre el detector de color como respaldo
    await ObjectDetector.load(() => {});

    Logger.info(`Detector listo. Identificador: ${_useYolo ? 'YOLO 55 clases' : 'color'} | Detector rápido vídeo: ${_useFast ? 'SÍ (nano)' : 'no'}`);
  }

  function getEngine() { return _useYolo ? 'yolo' : 'color'; }
  function hasFastDetector() { return _useFast; }
  function isReady()   { return YoloDetector.isReady() && ObjectDetector.isReady(); }

  // Detección sobre un frame estático (modo foto). Async por YOLO.
  // withCrop=true genera el recorte (necesario en foto/evaluación)
  async function detectFrame(canvas, withCrop = true) {
    if (!canvas || !canvas.width) return [];
    try {
      if (_useYolo) {
        const raw = await YoloDetector.detect(canvas);
        return raw.map(d => {
          const mapped = ClassMapper.map(d);
          return _enrich(mapped, canvas, withCrop);
        });
      } else {
        // Fallback color (síncrono)
        const raw = ObjectDetector.detect(canvas);
        return raw.map(pred => {
          const [x,y,w,h] = pred.bbox;
          const crop = withCrop ? ImageUtils.cropToCanvas(canvas, [x,y,w,h], 96) : null;
          const cls = SignDetector.classifyFromColorDetection(pred, crop || canvas);
          return {
            id: `d${Date.now()}${Math.random().toString(36).slice(2,4)}`,
            ...cls,
            bbox: pred.bbox,
            sourceW: canvas.width, sourceH: canvas.height,
            dominantColor: pred.color, color: pred.color,
            isHorizontal: false, crop,
            score: pred.score, confidence: cls.confidence,
            ts: Date.now(), gps: Geo.getPos(),
          };
        });
      }
    } catch(e) {
      Logger.warn('detectFrame:', e);
      return [];
    }
  }

  // Enriquece una detección YOLO mapeada con crop (opcional), ids, gps
  function _enrich(det, canvas, withCrop = true) {
    const [x,y,w,h] = det.bbox;
    const crop = withCrop ? ImageUtils.cropToCanvas(canvas, [x,y,w,h], 96) : null;
    return {
      id: `d${Date.now()}${Math.random().toString(36).slice(2,4)}`,
      signType: det.signType,
      category: det.category,
      confidence: det.score,
      score: det.score,
      codigo: det.codigo, valor: det.valor, etiqueta: det.etiqueta,
      modelLabel: det.modelLabel, revisar: det.revisar,
      bbox: det.bbox,
      sourceW: canvas.width,
      sourceH: canvas.height,
      dominantColor: det.color,
      color: det.color,
      classId: det.classId,
      label: det.label,
      isHorizontal: det.category === 'horizontal',
      crop,
      ts: Date.now(),
      gps: Geo.getPos(),
    };
  }

  // Detección RÁPIDA para vídeo: localiza señales (sin clasificar).
  // Usa el modelo nano de 1 clase si está; si no, cae al de 55 clases.
  async function detectFast(canvas) {
    if (!canvas || !canvas.width) return [];
    try {
      if (_useFast) {
        const raw = await FastDetector.detect(canvas);
        // Formato uniforme: señal genérica sin tipo (se identifica luego)
        return raw.map(d => ({
          id: `f${Date.now()}${Math.random().toString(36).slice(2,4)}`,
          signType: 'SEÑAL',          // genérico; se identifica al evaluar
          category: 'sin_identificar',
          confidence: d.score,
          score: d.score,
          bbox: d.bbox,
          sourceW: canvas.width, sourceH: canvas.height,
          dominantColor: 'gray', color: '#f5c518',
          isHorizontal: false,
          pendingId: true,            // marca: pendiente de identificar
          ts: Date.now(), gps: Geo.getPos(),
        }));
      }
      // Sin modelo rápido: usar el de 55 clases (más lento pero ya identifica)
      return await detectFrame(canvas, false);
    } catch(e) {
      Logger.warn('detectFast:', e);
      return [];
    }
  }

  // IDENTIFICACIÓN para el procesado: toma las mejores imágenes capturadas
  // y las pasa por el modelo de 55 clases para saber QUÉ señal es cada una.
  // signs: array de getBestSigns() del tracker (cada uno con .crop).
  // onProgress(hechas, total) permite mostrar el avance en pantalla.
  // Score mínimo para asignar código; por debajo la señal queda sin código y para revisar,
  // con la etiqueta del modelo solo como sugerencia. Mejor sin código que con uno erróneo.
  const ID_MIN_SCORE = 0.5;
  const ID_MIN_OVERLAP = 0.3; // fracción de la caja de la señal cubierta por la detección

  function _overlap(d, box) {
    const [x, y, w, h] = d, [bx, by, bw, bh] = box;
    const ix = Math.max(0, Math.min(x + w, bx + bw) - Math.max(x, bx));
    const iy = Math.max(0, Math.min(y + h, by + bh) - Math.max(y, by));
    return bw * bh > 0 ? (ix * iy) / (bw * bh) : 0;
  }

  async function identifySigns(signs, onProgress, opts = {}) {
    if (!_useYolo) return signs; // sin identificador, devolver tal cual
    const out = [];
    for (const s of signs) {
      if (onProgress) { try { onProgress(out.length, signs.length); } catch {} }
      let identified = { ...s };
      try {
        // Preferir la ventana a resolución nativa (con contexto); si no hay, el recorte.
        // Con varias ventanas (motor del PC) se identifica en cada una y se vota: gana la
        // etiqueta con más puntuación sumada, y su confianza es la mejor de sus votos.
        const wins = (s.idWins && s.idWins.length > 1) ? s.idWins
                   : (s.idWin && s.idWin.width && s.idBox) ? [{ canvas: s.idWin, box: s.idBox }]
                   : (s.crop && s.crop.width) ? [{ canvas: s.crop, box: null }] : [];
        const votes = new Map();
        for (const w of wins) {
          let r = await YoloDetector.detect(w.canvas, 0.25, 0.45);
          // En la ventana puede haber otras señales: solo las que cubren la caja de esta
          if (w.box) r = r.filter(d => _overlap(d.bbox, w.box) > ID_MIN_OVERLAP);
          if (!r.length) continue;
          r.sort((a, b) => b.score - a.score);
          const v = votes.get(r[0].label) || { det: r[0], sum: 0, n: 0 };
          v.sum += r[0].score; v.n++;
          if (r[0].score > v.det.score) v.det = r[0];
          votes.set(r[0].label, v);
        }
        if (wins.length > 1) identified.votos = { ventanas: wins.length, etiquetas: [...votes].map(([l, v]) => `${l}×${v.n}`).join(' ') };
        const ranked = [...votes.values()].sort((a, b) => b.sum - a.sum);
        const raw = ranked.map(v => v.det);
        // Con varias ventanas, el código solo se da si la etiqueta ganadora sale en al menos la
        // mitad de ellas; si no, la señal queda para revisar con la sugerencia (mejor sin código
        // que con uno equivocado)
        let mayoria = wins.length < 2 || (ranked[0] && ranked[0].n >= Math.ceil(wins.length / 2));
        // Límites de velocidad: si alguna ventana lee otra cifra, no se da código (un 50 por un 80
        // es un dato peor que ninguno)
        const VEL = /^forb_speed_over_\d+$/;
        if (ranked[0] && VEL.test(ranked[0].det.label) && ranked.some(v => v !== ranked[0] && VEL.test(v.det.label))) mayoria = false;
        {
          if (raw.length > 0) {
            const mapped = ClassMapper.map(raw[0]);
            identified.modelLabel = mapped.modelLabel;
            identified.confidence = raw[0].score;
            if (raw[0].score >= ID_MIN_SCORE && mayoria) {
              identified.signType   = mapped.signType;
              identified.category   = mapped.category;
              identified.color      = mapped.color;
              identified.label      = mapped.label;
              identified.codigo     = mapped.codigo;
              identified.valor      = mapped.valor;
              identified.etiqueta   = mapped.etiqueta;
              identified.revisar    = mapped.revisar;
              identified.pendingId  = false;
            } else {
              identified.codigo   = null;
              identified.valor    = null;
              identified.etiqueta = `Sin identificar (¿${mapped.etiqueta}?)`;
              identified.revisar  = true;
            }
          }
        }
      } catch(e) { Logger.warn('identify:', e); }
      // La ventana ya no hace falta: liberar memoria
      identified.idWin = null; identified.idWins = null;
      if (s.idWin) s.idWin = null;
      s.idWins = null;
      out.push(identified);
    }
    if (onProgress) { try { onProgress(out.length, signs.length); } catch {} }
    if (!opts.keepWindows) { try { SignTracker.releaseWindows(); } catch {} }
    return out;
  }

  // Loop de detección en vídeo. onFrame(detections) para dibujar.
  // opts.reset=false reanuda sin borrar las señales ya seguidas (pausa → seguir).
  function startLoop(videoEl, onFrame, opts = {}) {
    stopLoop();
    const gen = ++_gen;
    _running = true;
    _mode = 'video';
    _fts = performance.now();
    _fcount = 0;
    if (opts.reset !== false) SignTracker.reset();

    if (!_offscreen) _offscreen = document.createElement('canvas');
    if (!_fullCanvas) _fullCanvas = document.createElement('canvas');
    const offCtx = _offscreen.getContext('2d', { willReadFrequently: true });
    const fullCtx = _fullCanvas.getContext('2d');

    // OPTIMIZACIÓN: resolución de análisis reducida en móvil.
    // No hace falta procesar el frame a resolución completa de la cámara;
    // 480px de ancho es suficiente para detectar señales y mucho más rápido.
    const ANALYSIS_W = 480;

    // Throttling adaptativo. Con el detector RÁPIDO (nano 480, 1 clase) podemos
    // ir mucho más rápido. Con el de 55 clases (fallback) vamos más lento.
    const fastMode = _useFast;
    let interval = fastMode ? 100 : (_useYolo ? 800 : 200);
    const MIN_INTERVAL = fastMode ? 60 : (_useYolo ? 500 : 150);
    const MAX_INTERVAL = fastMode ? 800 : 2500;
    const REST_AFTER = fastMode ? 30 : (_useYolo ? 250 : 0);

    // Diagnóstico (?debug): cada 5 s, tamaño efectivo que ve el detector, ms por inferencia y fps
    const DEBUG = typeof location !== 'undefined' && String(location.search || '').includes('debug');
    let dbgT = performance.now(), dbgN = 0, dbgMs = 0;

    const loop = async () => {
      if (!_running || gen !== _gen) return;

      if (!_busy && videoEl.readyState >= 2 && !videoEl.paused && videoEl.videoWidth > 0) {
        _busy = true;
        const t0 = performance.now();
        try {
          const vW = videoEl.videoWidth, vH = videoEl.videoHeight;
          // 1) Frame a resolución completa (de aquí salen los recortes de calidad)
          if (_fullCanvas.width !== vW || _fullCanvas.height !== vH) {
            _fullCanvas.width = vW; _fullCanvas.height = vH;
          }
          fullCtx.drawImage(videoEl, 0, 0, vW, vH);

          // 2) Canvas reducido de análisis a partir del completo (mantiene aspect ratio)
          const scale = Math.min(ANALYSIS_W / vW, 1);
          const aW = Math.round(vW * scale);
          const aH = Math.round(vH * scale);
          if (_offscreen.width !== aW || _offscreen.height !== aH) {
            _offscreen.width = aW; _offscreen.height = aH;
          }
          offCtx.drawImage(_fullCanvas, 0, 0, vW, vH, 0, 0, aW, aH);

          // En vídeo usamos el DETECTOR RÁPIDO (solo localiza, no clasifica)
          const dets = await detectFast(_offscreen);

          // Si se paró el bucle durante la inferencia, descartar este fotograma
          if (!_running || gen !== _gen) { _setIdle(); return; }

          // Alimentar el tracker (que guarda el mejor recorte solo cuando mejora)
          if (dets.length > 0) {
            SignTracker.update(dets, _offscreen, aW, aH, _fullCanvas);
          }

          onFrame(dets);

          // FPS
          _fcount++;
          const now = performance.now();
          if (now - _fts >= 1000) {
            _fps = Math.round(_fcount * 1000 / (now - _fts));
            _fcount = 0; _fts = now;
          }

          if (DEBUG) {
            dbgN++; dbgMs += performance.now() - t0;
            const nowD = performance.now();
            if (nowD - dbgT >= 5000) {
              const S = 480, k = Math.min(S / aW, S / aH);
              Logger.info(`Vídeo: cámara ${vW}×${vH}, análisis ${aW}×${aH}, el detector ve ${Math.round(aW*k)}×${Math.round(aH*k)} de ${S}×${S} | ${Math.round(dbgMs / dbgN)} ms por fotograma | ${(dbgN * 1000 / (nowD - dbgT)).toFixed(1)} fps`);
              dbgT = nowD; dbgN = 0; dbgMs = 0;
            }
          }

          // Ajuste adaptativo: el intervalo se basa en lo que tardó la inferencia
          // más un descanso fijo, para no encadenar inferencias sin respiro
          const elapsed = performance.now() - t0;
          interval = Math.min(
            Math.max(Math.round(elapsed) + REST_AFTER, MIN_INTERVAL),
            MAX_INTERVAL
          );
        } catch(e) {
          Logger.warn('loop:', e);
        }
        _setIdle();
      }

      if (!_running || gen !== _gen) return;
      _loopId = setTimeout(loop, interval);
    };

    _loopId = setTimeout(loop, 500);
  }

  function stopLoop() {
    _running = false;
    _mode = 'idle';
    if (_loopId) { clearTimeout(_loopId); _loopId = null; }
  }

  function _setIdle() {
    _busy = false;
    const w = _idleWaiters; _idleWaiters = [];
    w.forEach(fn => fn());
  }

  // Resuelve cuando no queda ninguna inferencia del bucle en curso (máx. timeoutMs).
  // Evita lanzar la identificación mientras el detector rápido sigue ocupando ONNX.
  function whenIdle(timeoutMs = 5000) {
    if (!_busy) return Promise.resolve();
    return new Promise(res => {
      const t = setTimeout(res, timeoutMs);
      _idleWaiters.push(() => { clearTimeout(t); res(); });
    });
  }

  // Devuelve las mejores señales capturadas durante el vídeo
  function getBestSigns() {
    return SignTracker.getBestSigns(); // mínimo de apariciones por defecto del tracker
  }

  function getFPS() { return _fps; }

  return {
    init, detectFrame, detectFast, identifySigns, startLoop, stopLoop, whenIdle,
    getBestSigns, getFPS, isReady, getEngine, hasFastDetector,
    setSweepMode: (v) => { _sweepMode = v; },
  };
})();
