'use strict';
/* ═══════════════════════════════════════════════════════════
   SIGNTRACKER.JS — Seguimiento y selección de mejor imagen
   Durante la grabación de vídeo, agrupa las detecciones que
   corresponden a la MISMA señal física (IoU / distancia respecto a
   la posición predicha del track, solo con tracks vistos hace menos
   de TRACK_TTL) y conserva solo el MEJOR fotograma de cada una.

   "Mejor" = mayor puntuación de calidad, que combina:
     - Tamaño de la caja (señal más cercana = más píxeles = mejor)
     - Nitidez / enfoque (varianza del Laplaciano del recorte)
     - Centrado (señales centradas suelen estar mejor capturadas)
     - Confianza del detector

   Al pulsar "Evaluar", se devuelven los mejores recortes para
   calificar cada señal sobre su imagen óptima, no el último frame.
   ═══════════════════════════════════════════════════════════ */
const SignTracker = (() => {
  // Cada track: { id, classId, label, color, bestCrop, bestScore, bestBboxFull,
  //               sourceW, sourceH, hist, lastSeen, firstSeen, count, ... }
  let _tracks = [];
  let _nextId = 1;

  const TRACK_TTL = 1500;     // ms: solo los tracks vistos hace menos de esto reciben detecciones
  const IOU_MIN = 0.1;        // IoU mínimo caja predicha vs detección
  const DIST_MAX = 0.12;      // alternativa: distancia de centros normalizada mínima admitida
  // Puerta de asociación que crece con el tiempo transcurrido y con el tamaño de la señal.
  // A 2-3 fps (A56) una señal en fachada cruza media imagen entre dos inferencias: con una
  // distancia fija de 0,12 se partía en pistas de 1 aparición y se descartaba entera.
  //   puerta = max(DIST_MAX, SIZE_K·lado) + V·dt   (dt en s, limitada a GATE_MAX)
  // V es la velocidad de imagen que se admite sin error de predicción: alta si la pista
  // aún no tiene velocidad estimada (1 aparición), baja si ya la tiene (la predicción
  // absorbe el movimiento y solo hay que tolerar aceleraciones).
  const SIZE_K = 1.5;         // la puerta nunca es menor que 1,5 veces el lado de la caja
  const V_NEW = 0.8;          // ancho de imagen por segundo admitido sin velocidad estimada
  const V_TRACK = 0.3;        // ídem con velocidad estimada
  const GATE_MAX = 0.4;       // tope de la puerta (fracción de la imagen)
  const SIZE_RATIO = 2.5;     // el lado no puede crecer ni encoger más que esto entre apariciones
  const HIST_N = 4;           // apariciones recientes para estimar la velocidad
  const MAX_CROP_SIDE = 640;  // lado mayor máximo del recorte guardado (px); en 4K las señales cercanas pasan de 384
  const CROP_MARGIN = 0.15;   // margen por cada lado respecto al bbox
  const ID_WIN = 640;         // lado de la ventana a resolución nativa para identificar (entrada del modelo de 55 clases)

  let _minHits = 3;           // apariciones mínimas para que salga en getBestSigns
  // Ventanas de identificación por pista: 1 = solo la del mejor fotograma (móvil).
  // En el PC se guardan más (de fotogramas separados al menos VOTE_GAP ms) para votar.
  let _idVotes = 1;
  const VOTE_GAP = 250;
  // Ventanas descartadas que se reutilizan (crear y tirar lienzos de 640×640 en cada
  // fotograma dispara la memoria en el motor del PC: el recolector los libera tarde)
  const _pool = [];
  function _drop(c) {
    if (!c || !c.width) return;
    if (_pool.length < 48) _pool.push(c);
    else { try { c.width = 0; c.height = 0; } catch {} }
  }

  // OPTIMIZACIÓN: canvas de nitidez reutilizable (singleton, se usa y descarta)
  const SIZE_JUMP = 1.6;   // cambio de lado entre dos detecciones seguidas que se considera salto
  let _sharpCanvas = null;
  let _sharpCtx = null;

  function reset() {
    _pool.length = 0;
    _tracks = [];
    _nextId = 1;
  }

  // Tamaño mínimo relativo: señales más pequeñas que esto (lejanas) se ignoran.
  // Una señal que ocupa menos del 1.2% del ancho del frame está demasiado lejos
  // para evaluarla con calidad. Ajustable.
  let _minSizeRatio = 0.012;
  function setMinSize(ratio) { _minSizeRatio = ratio; }
  function setMinHits(n) { _minHits = Math.max(1, Math.round(n) || 1); }
  function setIdVotes(n) { _idVotes = Math.max(1, Math.min(8, Math.round(n) || 1)); }

  // IoU de dos cajas [x,y,w,h]
  function _iou(a, b) {
    const ix = Math.max(0, Math.min(a[0]+a[2], b[0]+b[2]) - Math.max(a[0], b[0]));
    const iy = Math.max(0, Math.min(a[1]+a[3], b[1]+b[3]) - Math.max(a[1], b[1]));
    const i = ix * iy;
    const u = a[2]*a[3] + b[2]*b[3] - i;
    return u > 0 ? i / u : 0;
  }

  // Caja predicha (normalizada) del track en el instante now: última posición
  // + velocidad media de las últimas apariciones.
  function _predict(t, now) {
    const h = t.hist;
    const last = h[h.length - 1];
    let vx = 0, vy = 0;
    if (h.length >= 2) {
      const first = h[0];
      const dt = last.t - first.t;
      if (dt > 0) { vx = (last.cx - first.cx) / dt; vy = (last.cy - first.cy) / dt; }
    }
    const dtp = Math.max(0, Math.min(now - last.t, TRACK_TTL));
    const cx = last.cx + vx * dtp, cy = last.cy + vy * dtp;
    return { box: [cx - last.w/2, cy - last.h/2, last.w, last.h], cx, cy };
  }

  // Procesa las detecciones de un frame.
  // detections: [{bbox:[x,y,w,h] (en coords del canvas reducido), score, classId, ...}]
  // frameCanvas: canvas reducido de análisis (aW×aH), sobre el que se mide la calidad
  // fullCanvas: frame a resolución completa, de donde se extrae el recorte (opcional)
  // now: instante en ms (opcional; por defecto Date.now(), para poder simular en pruebas)
  function update(detections, frameCanvas, frameW, frameH, fullCanvas, now) {
    if (now === undefined || now === null) now = Date.now();
    const full = fullCanvas || frameCanvas;
    const fullW = (full && full.width)  || frameW;
    const fullH = (full && full.height) || frameH;
    const kx = fullW / frameW, ky = fullH / frameH;

    // Preparar detecciones válidas (filtro de tamaño: descartar señales lejanas)
    const dets = [];
    for (const det of detections) {
      const [x, y, w, h] = det.bbox;
      if (w / frameW < _minSizeRatio) continue;
      dets.push({
        det,
        norm: [x/frameW, y/frameH, w/frameW, h/frameH],
        cx: (x + w/2) / frameW, cy: (y + h/2) / frameH,
      });
    }

    // Pistas cerradas con menos apariciones que el mínimo: no se evaluarán, liberar su ventana
    for (const t of _tracks) {
      if (t.idWin && t.count < _minHits && (now - t.lastSeen) >= TRACK_TTL) {
        _drop(t.idWin); t.idWin = null;
        if (t.extraWins) { t.extraWins.forEach(e => _drop(e.canvas)); t.extraWins = null; }
      }
    }

    // Candidatos: tracks vivos (vistos hace menos de TRACK_TTL), misma clase
    const live = _tracks.filter(t => (now - t.lastSeen) < TRACK_TTL);
    const preds = new Map(live.map(t => [t, _predict(t, now)]));
    const pairs = [];
    for (let di = 0; di < dets.length; di++) {
      const d = dets[di];
      for (const t of live) {
        if (t.classId !== d.det.classId) continue;   // undefined casa con undefined
        const p = preds.get(t);
        const iou = _iou(p.box, d.norm);
        let score = -1;
        if (iou >= IOU_MIN) {
          score = iou;
        } else {
          const last = t.hist[t.hist.length - 1];
          const side = Math.max(last.w, last.h);
          const dSide = Math.max(d.norm[2], d.norm[3]);
          const ratio = side > 0 ? dSide / side : 1;
          if (ratio <= SIZE_RATIO && ratio >= 1 / SIZE_RATIO) {
            const dt = Math.max(0, Math.min(now - last.t, TRACK_TTL)) / 1000;
            const v = t.hist.length >= 2 ? V_TRACK : V_NEW;
            const gate = Math.min(GATE_MAX, Math.max(DIST_MAX, SIZE_K * side) + v * dt);
            const dist = Math.hypot(p.cx - d.cx, p.cy - d.cy);
            if (dist < gate) { score = 0.1 * (1 - dist / gate) * 0.999; pairs.push({ t, di, score, dist }); }
          }
          continue;
        }
        if (score >= 0) pairs.push({ t, di, score });
      }
    }

    // Asignación: primero las coincidencias por solape (IoU), de forma voraz; después las
    // de distancia, buscando la combinación con más parejas y menor distancia total. Con la
    // puerta amplia, el voraz podía cruzar dos señales que se mueven juntas.
    const usedT = new Set(), usedD = new Set();
    const assigned = new Map(); // di → track
    pairs.sort((a, b) => b.score - a.score);
    for (const p of pairs) {
      if (p.score < IOU_MIN || usedT.has(p.t) || usedD.has(p.di)) continue;
      usedT.add(p.t); usedD.add(p.di);
      assigned.set(p.di, p.t);
    }
    const rest = pairs.filter(p => p.score < IOU_MIN && !usedT.has(p.t) && !usedD.has(p.di));
    for (const [di, t] of _bestMatching(rest)) assigned.set(di, t);
    for (let di = 0; di < dets.length; di++) {
      const { det, norm, cx, cy } = dets[di];
      const quality = _computeQuality(det, frameCanvas, frameW, frameH);
      const histEntry = { t: now, cx, cy, w: norm[2], h: norm[3] };
      const bboxFull = [det.bbox[0]*kx, det.bbox[1]*ky, det.bbox[2]*kx, det.bbox[3]*ky];

      let t = assigned.get(di);
      if (t) {
        t.hist.push(histEntry);
        if (t.hist.length > HIST_N) t.hist.shift();
        t.lastSeen = now;
        t.count++;
        // ¿Es mejor fotograma que el guardado? Si la caja cambia de tamaño de golpe respecto a la
        // anterior, probablemente el seguimiento ha saltado a otro objeto: no vale como mejor.
        const prev = t.hist.length > 1 ? t.hist[t.hist.length - 2] : null;
        const salto = prev && prev.w * prev.h > 0 ? Math.sqrt((norm[2] * norm[3]) / (prev.w * prev.h)) : 1;
        if (quality > t.bestScore && salto < SIZE_JUMP && salto > 1 / SIZE_JUMP) _setBest(t, det, quality, bboxFull, full, fullW, fullH, now);
        else if (_idVotes > 1) _addExtra(t, quality, now, () => _extractWindow(full, bboxFull, fullW, fullH));
      } else {
        t = {
          id: _nextId++,
          classId: det.classId,
          label: det.label,
          color: det.color,
          signType: det.signType,
          category: det.category,
          codigo: det.codigo, valor: det.valor, etiqueta: det.etiqueta,
          modelLabel: det.modelLabel, revisar: det.revisar,
          isHorizontal: det.isHorizontal,
          hist: [histEntry],
          lastSeen: now,
          firstSeen: now,
          count: 1,
          gps: det.gps || (window.Geo ? Geo.getPos() : null),
        };
        _setBest(t, det, quality, bboxFull, full, fullW, fullH, now);
        _tracks.push(t);
      }
    }
  }

  // Emparejamiento detección↔pista por distancia: máximo número de parejas y, a igualdad,
  // menor distancia total. Búsqueda exhaustiva si hay pocas parejas candidatas (lo normal);
  // si hay muchas, voraz por distancia.
  function _bestMatching(rest) {
    const out = new Map();
    if (rest.length === 0) return out;
    const byD = new Map();
    for (const p of rest) { if (!byD.has(p.di)) byD.set(p.di, []); byD.get(p.di).push(p); }
    const ds = [...byD.keys()];
    if (rest.length > 24 || ds.length > 8) {
      const usedT = new Set(), usedD = new Set();
      for (const p of [...rest].sort((a, b) => a.dist - b.dist)) {
        if (usedT.has(p.t) || usedD.has(p.di)) continue;
        usedT.add(p.t); usedD.add(p.di); out.set(p.di, p.t);
      }
      return out;
    }
    let best = { n: -1, cost: Infinity, sel: [] };
    const used = new Set(), sel = [];
    const dfs = (i, n, cost) => {
      if (n + (ds.length - i) < best.n) return;
      if (i === ds.length) {
        if (n > best.n || (n === best.n && cost < best.cost)) best = { n, cost, sel: [...sel] };
        return;
      }
      for (const p of byD.get(ds[i])) {
        if (used.has(p.t)) continue;
        used.add(p.t); sel.push(p);
        dfs(i + 1, n + 1, cost + p.dist);
        sel.pop(); used.delete(p.t);
      }
      dfs(i + 1, n, cost); // esta detección sin pareja
    };
    dfs(0, 0, 0);
    for (const p of best.sel) out.set(p.di, p.t);
    return out;
  }

  // Guarda una ventana más para votar: como mucho una por tramo de VOTE_GAP ms (fotogramas
  // casi iguales no aportan), nunca del tramo del mejor fotograma, y las K-1 de más calidad
  function _addExtra(t, q, now, make) {
    const ex = t.extraWins || (t.extraWins = []);
    const max = _idVotes - 1;
    const b = Math.floor(now / VOTE_GAP);
    const reject = () => { if (typeof make !== 'function') _drop(make.canvas); };
    if (b === Math.floor((t.bestT ?? -1e9) / VOTE_GAP)) return reject();
    const same = ex.findIndex(e => e.b === b);
    if (same >= 0) {
      if (ex[same].q >= q) return reject();
      _drop(ex.splice(same, 1)[0].canvas);
    } else if (ex.length >= max) {
      let mi = 0; for (let i = 1; i < ex.length; i++) if (ex[i].q < ex[mi].q) mi = i;
      if (ex[mi].q >= q) return reject();
      _drop(ex.splice(mi, 1)[0].canvas);
    }
    const w = typeof make === 'function' ? make() : make;
    ex.push({ canvas: w.canvas, box: w.box, q, t: now, b });
  }

  function _setBest(t, det, quality, bboxFull, full, fullW, fullH, now) {
    // La mejor anterior pasa a ser una ventana más para votar
    const old = _idVotes > 1 && t.idWin ? { canvas: t.idWin, box: t.idBox, q: t.bestScore, t: t.bestT } : null;
    if (!old && t.idWin) _drop(t.idWin);
    t.bestScore = quality;
    t.bestT = now;              // instante del mejor fotograma (en procesado, ms de vídeo)
    t.bestBboxFull = bboxFull;
    t.sourceW = fullW;
    t.sourceH = fullH;
    t.confidence = det.score;
    t.bestCrop = _extractCrop(full, bboxFull, fullW, fullH);
    const w = _extractWindow(full, bboxFull, fullW, fullH);
    t.idWin = w.canvas; t.idBox = w.box;
    if (t.extraWins) { const bb = Math.floor(now / VOTE_GAP); t.extraWins = t.extraWins.filter(e => e.b !== bb || (_drop(e.canvas), false)); }
    if (old) _addExtra(t, old.q, old.t, { canvas: old.canvas, box: old.box });
  }

  // Ventana para IDENTIFICAR: cuadrado de ID_WIN px del fotograma completo, a resolución
  // nativa, centrado en la señal y desplazado para no salirse. Si la caja es grande, el lado
  // es el de la caja más un 30 %. El modelo de 55 clases se entrenó con escenas, no con
  // recortes ajustados ampliados: con contexto alrededor la reconoce mucho mejor.
  // Devuelve también la caja de la señal en coordenadas de la ventana.
  function _extractWindow(fullCanvas, bboxFull, fullW, fullH) {
    const [x, y, w, h] = bboxFull;
    let S = Math.max(ID_WIN, Math.ceil(Math.max(w, h) * 1.3));
    S = Math.min(S, Math.max(fullW, fullH));
    const sw = Math.min(S, fullW), sh = Math.min(S, fullH);
    const cx = x + w / 2, cy = y + h / 2;
    const x0 = Math.round(Math.min(Math.max(0, cx - sw / 2), fullW - sw));
    const y0 = Math.round(Math.min(Math.max(0, cy - sh / 2), fullH - sh));
    const pi = _pool.findIndex(c => c.width === sw && c.height === sh);
    const out = pi >= 0 ? _pool.splice(pi, 1)[0] : document.createElement('canvas');
    if (pi < 0) { out.width = sw; out.height = sh; }
    try { out.getContext('2d').drawImage(fullCanvas, x0, y0, sw, sh, 0, 0, sw, sh); } catch {}
    return { canvas: out, box: [x - x0, y - y0, w, h] };
  }

  // Puntuación de calidad de una detección [0..1+]
  function _computeQuality(det, frameCanvas, frameW, frameH) {
    const [x, y, w, h] = det.bbox;

    // 1. Tamaño en píxeles reales (más grande = más cerca = más detalle). Antes se medía como
    //    fracción del fotograma y en 1080×1920 una señal no pasaba de 0,03: el tamaño no contaba
    //    y ganaban los fotogramas lejanos.
    const side = Math.sqrt(Math.max(0, w * h));
    const sizeScore = Math.min(side / 160, 1.0);

    // 2. Bordes: una caja pegada al borde suele estar cortada o movida al pasar por el lado
    const m = 0.01;
    const atEdge = x <= frameW * m || y <= frameH * m || x + w >= frameW * (1 - m) || y + h >= frameH * (1 - m);
    const edgeScore = atEdge ? 0.3 : 1;

    // 3. Nitidez (varianza de Laplaciano sobre el recorte)
    const sharpness = _estimateSharpness(frameCanvas, det.bbox);

    // 4. Confianza del detector
    const confScore = det.score;

    // Combinación ponderada: tamaño y nitidez pesan parecido (grande pero movida no sirve;
    // nítida pero diminuta tampoco)
    return sizeScore * 0.40 + sharpness * 0.35 + confScore * 0.15 + edgeScore * 0.10;
  }

  // Estima nitidez con varianza del Laplaciano sobre una versión reducida del recorte
  function _estimateSharpness(frameCanvas, bbox) {
    try {
      const [x, y, w, h] = bbox.map(Math.round);
      if (w < 8 || h < 8) return 0;

      const S = 32; // analizar a 32×32 para velocidad
      // OPTIMIZACIÓN: reutilizar el canvas de nitidez
      if (!_sharpCanvas) {
        _sharpCanvas = document.createElement('canvas');
        _sharpCanvas.width = S; _sharpCanvas.height = S;
        _sharpCtx = _sharpCanvas.getContext('2d', { willReadFrequently: true });
      }
      const tctx = _sharpCtx;
      tctx.drawImage(frameCanvas,
        Math.max(0, x), Math.max(0, y),
        Math.min(w, frameCanvas.width - x), Math.min(h, frameCanvas.height - y),
        0, 0, S, S);
      const data = tctx.getImageData(0, 0, S, S).data;

      // Convertir a gris
      const gray = new Float32Array(S * S);
      for (let i = 0; i < S*S; i++) {
        gray[i] = 0.299*data[i*4] + 0.587*data[i*4+1] + 0.114*data[i*4+2];
      }

      // Laplaciano 3×3 y varianza
      let sum = 0, sumSq = 0, n = 0;
      for (let yy = 1; yy < S-1; yy++) {
        for (let xx = 1; xx < S-1; xx++) {
          const i = yy*S + xx;
          const lap = -4*gray[i] + gray[i-1] + gray[i+1] + gray[i-S] + gray[i+S];
          sum += lap; sumSq += lap*lap; n++;
        }
      }
      if (n === 0) return 0;
      const mean = sum / n;
      const variance = sumSq/n - mean*mean;
      // Normalizar: varianzas típicas 0-2000 → 0..1
      return Math.min(variance / 800, 1.0);
    } catch {
      return 0.5; // valor neutro si falla
    }
  }

  // Extrae el recorte desde el frame a resolución completa: bbox con margen del 15 %
  // por cada lado (recortado a los límites), conservando la proporción y con el
  // lado mayor como máximo MAX_CROP_SIDE px (sin ampliar).
  function _extractCrop(fullCanvas, bboxFull, fullW, fullH) {
    const [x, y, w, h] = bboxFull;
    const x0 = Math.max(0, Math.floor(x - w * CROP_MARGIN));
    const y0 = Math.max(0, Math.floor(y - h * CROP_MARGIN));
    const x1 = Math.min(fullW, Math.ceil(x + w * (1 + CROP_MARGIN)));
    const y1 = Math.min(fullH, Math.ceil(y + h * (1 + CROP_MARGIN)));
    const cw = Math.max(1, x1 - x0), ch = Math.max(1, y1 - y0);
    const s = Math.min(1, MAX_CROP_SIDE / Math.max(cw, ch));
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(cw * s));
    out.height = Math.max(1, Math.round(ch * s));
    try {
      const ctx = out.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(fullCanvas, x0, y0, cw, ch, 0, 0, out.width, out.height);
    } catch {}
    return out;
  }

  // Devuelve los tracks vistos hace menos de TRACK_TTL. No elimina nada:
  // los tracks cerrados se conservan para la evaluación final.
  function pruneStale(now) {
    if (now === undefined || now === null) now = Date.now();
    return _tracks.filter(t => (now - t.lastSeen) < TRACK_TTL);
  }

  // Devuelve todas las señales detectadas con su mejor imagen, ordenadas por
  // calidad. Filtra las vistas pocas veces (ruido): por defecto _minHits (3).
  function _signOf(t) {
    return {
      id: `track_${t.id}`,
      signType: t.signType,
      category: t.category,
      label: t.label,
      classId: t.classId,
      color: t.color,
      codigo: t.codigo, valor: t.valor, etiqueta: t.etiqueta,
      modelLabel: t.modelLabel, revisar: t.revisar,
      bbox: t.bestBboxFull,          // coordenadas del frame completo
      sourceW: t.sourceW,
      sourceH: t.sourceH,
      crop: t.bestCrop,
      idWin: t.idWin, idBox: t.idBox,
      idWins: _idVotes > 1 && t.idWin ? [{ canvas: t.idWin, box: t.idBox }, ...(t.extraWins || []).map(e => ({ canvas: e.canvas, box: e.box }))] : null,
      confidence: t.confidence,
      qualityScore: t.bestScore,
      isHorizontal: t.isHorizontal,
      timesDetected: t.count,
      gps: t.gps,
      ts: t.firstSeen,
      bestT: t.bestT,
      lastSeen: t.lastSeen,
      lastHist: t.hist.slice(-2).map(h => Object.assign({}, h)),   // últimas posiciones (normalizadas)
    };
  }

  function getBestSigns(minCount = _minHits) {
    return _tracks
      .filter(t => t.count >= minCount && !t.taken)
      .sort((a, b) => b.bestScore - a.bestScore)
      .map(_signOf);
  }

  /* Procesado largo (motor del PC): entrega las pistas ya cerradas (sin verse desde hace
     TRACK_TTL, o todas con now = Infinity) con al menos minHits apariciones, una sola vez, y
     suelta sus lienzos para que la memoria no crezca con la duración del recorrido. */
  function takeClosed(now, minCount = _minHits) {
    const out = [];
    for (const t of _tracks) {
      if (t.taken || t.count < minCount || (now - t.lastSeen) < TRACK_TTL) continue;
      out.push(_signOf(t));
      t.taken = true;
      t.idWin = null; t.extraWins = null; t.bestCrop = null;
    }
    return out;
  }

  // Tras takeClosed: quita las pistas cerradas (ya no pueden recibir detecciones) (motor del PC)
  function pruneClosed(now) {
    _tracks = _tracks.filter(t => (now - t.lastSeen) < TRACK_TTL);
  }

  function getActiveCount() { return _tracks.length; }

  // Libera las ventanas de identificación (tras identificar ya no hacen falta)
  function releaseWindows() { for (const t of _tracks) { t.idWin = null; t.extraWins = null; } _pool.length = 0; }

  // Para el motor del PC: puntuar una detección y sacar su recorte con las mismas reglas
  const qualityOf = (det, canvas) => _computeQuality(det, canvas, canvas.width, canvas.height);
  const cropOf = (canvas, bboxFull) => _extractCrop(canvas, bboxFull, canvas.width, canvas.height);

  return { reset, update, pruneStale, getBestSigns, takeClosed, pruneClosed, getActiveCount, setMinSize, setMinHits, setIdVotes, releaseWindows,
           qualityOf, cropOf };
})();
