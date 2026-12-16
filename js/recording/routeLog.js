'use strict';
/* Funciones puras del modo grabación (sin APIs del navegador, se prueban en Node).
   Reloj común: el tiempo del vídeo. t0 es la hora (ms de época) del evento start
   de MediaRecorder; cada posición GPS se sitúa con su propia marca de tiempo
   (momento del fijo), no con la hora a la que llega, así se descuenta el retraso. */
const RouteLog = (() => {
  const MIMES = [
    'video/mp4;codecs=avc1.640028',
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  const BITRATE = 8000000;        // 8 Mbps en 1080p: unos 3,6 GB por hora
  const BITRATE_UHD = 30000000;   // 30 Mbps en 4K: unos 13,5 GB por hora (misma calidad por píxel, aprox.)
  // Bitrate según la resolución que da de verdad la cámara
  function bitrateFor(w, h) { return (w || 0) * (h || 0) >= 3840 * 2160 * 0.8 ? BITRATE_UHD : BITRATE; }
  const KEYFRAME_MS = 1000;      // un fotograma clave por segundo
  const SEGMENT_S = 30;           // el vídeo se guarda en trozos de 30 s (sobreviven a un cierre)
  const MIN_FREE = 300 * 1e6;     // por debajo de 300 MB libres se para la grabación

  function pickMime(isSupported) {
    return MIMES.find(t => { try { return isSupported(t); } catch { return false; } }) || '';
  }
  function extFor(mime) { return String(mime).startsWith('video/mp4') ? 'mp4' : 'webm'; }

  // Identificador legible y ordenable: 2026-12-12_10-48-31
  function routeId(date) {
    const p = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_` +
           `${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`;
  }

  // Posición GPS → muestra del registro. arrival = Date.now() al recibirla.
  function gpsSample(pos, t0, arrival) {
    const c = pos.coords;
    const r = v => (v === null || v === undefined || Number.isNaN(v)) ? null : v;
    return {
      t: Math.round(pos.timestamp - t0) / 1000,          // segundos de vídeo
      lat: c.latitude, lon: c.longitude,
      acc: r(c.accuracy),
      rumbo: r(c.heading), vel: r(c.speed),
      ts: pos.timestamp,
      retraso: arrival !== undefined ? Math.round(arrival - pos.timestamp) : null,
    };
  }

  // Resumen del registro GPS para la lista de recorridos
  function summarize(gps) {
    const out = { n: gps.length, primero: null, intervalo: null, precision: null, retraso: null };
    if (!gps.length) return out;
    out.primero = gps[0].t;
    if (gps.length > 1) out.intervalo = +((gps[gps.length - 1].t - gps[0].t) / (gps.length - 1)).toFixed(2);
    const accs = gps.map(g => g.acc).filter(a => a !== null);
    if (accs.length) out.precision = +(accs.reduce((a, b) => a + b, 0) / accs.length).toFixed(1);
    const ret = gps.map(g => g.retraso).filter(a => a !== null);
    if (ret.length) out.retraso = Math.round(ret.reduce((a, b) => a + b, 0) / ret.length);
    return out;
  }

  function formatDuration(s) {
    s = Math.max(0, Math.floor(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    const p = n => String(n).padStart(2, '0');
    return h ? `${h}:${p(m)}:${p(x)}` : `${p(m)}:${p(x)}`;
  }
  function formatBytes(b) {
    if (b >= 1e9) return `${(b / 1e9).toFixed(2).replace('.', ',')} GB`;
    return `${Math.round(b / 1e6)} MB`;
  }
  // Minutos de grabación que caben en el espacio libre (dejando el margen MIN_FREE)
  function minutesLeft(freeBytes, bps = BITRATE) {
    return Math.max(0, Math.floor((freeBytes - MIN_FREE) * 8 / bps / 60));
  }

  function segmentName(i, ext) { return `video-${String(i).padStart(4, '0')}.${ext}`; }
  function isSegment(name) { return /^video-\d{4}\.(mp4|webm)$/.test(name); }


  /* ── Procesado ── */
  // El GPS fecha cada posición algo antes de lo que se ve en el vídeo. Medido en el A56
  // (12/12/2026, 6 paradas y arranques en 2 recorridos): el vídeo va 1,1 s por detrás
  // (0,5–1,8 s). La posición en el instante v del vídeo es la del GPS en v - GPS_OFFSET_S.
  const GPS_OFFSET_S = 1.1;
  const GPS_MAX_ACC = 30;     // posiciones de red (±70–130 m) fuera
  const GPS_MAX_GAP = 3;      // s: más lejos de una posición válida, sin posición

  // Teselas cuadradas que cubren el fotograma a resolución completa. El lado es el lado
  // corto; a lo largo del lado largo se reparten con un solape mínimo (por defecto 15 %).
  // 1080×1920 → 2 teselas de 1080 en y = 0 y 840.
  function tileLayout(W, H, minOverlap = 0.15) {
    const side = Math.min(W, H), L = Math.max(W, H);
    const n = L <= side ? 1 : Math.ceil((L - side) / (side * (1 - minOverlap))) + 1;
    const out = [];
    for (let i = 0; i < n; i++) {
      const off = n === 1 ? 0 : Math.round(i * (L - side) / (n - 1));
      out.push(H >= W ? { x: 0, y: off, s: side } : { x: off, y: 0, s: side });
    }
    return out;
  }

  // Rejilla de teselas cuadradas de lado s (≤ lado menor) que cubre W×H con solape mínimo.
  // Con s menor que el fotograma el detector (480) ve la imagen casi a resolución nativa.
  function tileGrid(W, H, s, minOverlap = 0.15) {
    s = Math.min(s, W, H);
    const axis = L => {
      const n = L <= s ? 1 : Math.ceil((L - s) / (s * (1 - minOverlap))) + 1;
      return Array.from({ length: n }, (_, i) => n === 1 ? 0 : Math.round(i * (L - s) / (n - 1)));
    };
    const out = [];
    for (const y of axis(H)) for (const x of axis(W)) out.push({ x, y, s });
    return out;
  }

  // Une las detecciones de todas las teselas (cajas ya en coordenadas del fotograma).
  // En el solape la misma señal sale dos veces, a veces cortada por el borde de una
  // tesela: se queda la de más puntuación si el IoU pasa de iou o si una contiene
  // a la otra en más de `contain` de su área.
  function mergeDetections(dets, iou = 0.45, contain = 0.6) {
    const box = d => d.bbox;
    const inter = (a, b) => {
      const ix = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]));
      const iy = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
      return ix * iy;
    };
    const sorted = [...dets].sort((a, b) => b.score - a.score);
    const kept = [];
    for (const d of sorted) {
      const a = box(d);
      const dup = kept.some(k => {
        const b = box(k), i = inter(a, b);
        if (!i) return false;
        const u = a[2] * a[3] + b[2] * b[3] - i;
        return i / u > iou || i / Math.min(a[2] * a[3], b[2] * b[3]) > contain;
      });
      if (!dup) kept.push(d);
    }
    return kept;
  }

  // Posición del vehículo en el segundo v del vídeo, interpolada entre las dos posiciones
  // válidas más cercanas. Es la posición del vehículo, no la de la señal: aproximada.
  function positionAt(gps, v, offset = GPS_OFFSET_S) {
    const pts = (gps || []).filter(g => g && g.acc !== null && g.acc <= GPS_MAX_ACC &&
                                        Number.isFinite(g.lat) && Number.isFinite(g.lon))
                           .sort((a, b) => a.t - b.t);
    if (!pts.length) return null;
    const t = v - offset;
    let i = pts.findIndex(p => p.t >= t);
    let a, b;
    if (i === -1) { a = b = pts[pts.length - 1]; }
    else if (i === 0) { a = b = pts[0]; }
    else { a = pts[i - 1]; b = pts[i]; }
    const near = Math.min(Math.abs(a.t - t), Math.abs(b.t - t));
    if (near > GPS_MAX_GAP) return null;
    const k = (a === b || b.t === a.t) ? 0 : (t - a.t) / (b.t - a.t);
    return {
      lat: a.lat + (b.lat - a.lat) * k,
      lng: a.lon + (b.lon - a.lon) * k,
      acc: Math.max(a.acc, b.acc),
      rumbo: (k < 0.5 ? a.rumbo : b.rumbo) ?? null,
      aprox: true,
    };
  }


  // ── Luces encendidas (pilotos de coche, semáforos) ──
  // El detector rápido las confunde con señales. Una luz encendida tiene muchos píxeles
  // muy brillantes y saturados en rojo/ámbar o verde y casi nada de blanco; una señal roja
  // al sol tiene el borde saturado pero no tan brillante, y blanco en el interior.
  // Medido en el vídeo de referencia (12/12/2026, 56 pistas): las 24 señales reales dan
  // rojo-brillante ≤ 0,005 y verde-brillante ≤ 0,028; 16 de 17 luces superan los umbrales.
  const LIGHT_RED = 0.025, LIGHT_GREEN = 0.06, LIGHT_MAX_WHITE = 0.04;
  const LIGHT_MAX_BLUE = 0.06;   // con esta fracción de azul saturado no es una luz

  // data: RGBA (getImageData) de w×h; margin: fracción de cada borde que se ignora
  // (el recorte lleva un 15 % de margen alrededor de la caja)
  function lightFeatures(data, w, h, margin = 0.115) {
    const x0 = Math.floor(w * margin), x1 = Math.ceil(w * (1 - margin));
    const y0 = Math.floor(h * margin), y1 = Math.ceil(h * (1 - margin));
    let n = 0, red = 0, green = 0, white = 0, blue = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      const sat = mx > 0 ? d / mx : 0;
      n++;
      if (mx > 0.8 && sat < 0.2) { white++; continue; }
      if (mx <= 0.3 || sat <= 0.45) continue;
      let hue;
      if (mx === r) hue = (60 * ((g - b) / d) + 360) % 360;
      else if (mx === g) hue = 60 * ((b - r) / d) + 120;
      else hue = 60 * ((r - g) / d) + 240;
      // azul de pintura (fondo de señal), aunque no brille
      if (hue >= 200 && hue < 260) { blue++; continue; }
      // rojo y verde solo si brillan (luz encendida)
      if (mx <= 0.85) continue;
      if (hue < 30 || hue > 330) red++;
      else if (hue > 140 && hue < 200) green++;
    }
    return n ? { red: red / n, green: green / n, white: white / n, blue: blue / n } : { red: 0, green: 0, white: 0, blue: 0 };
  }
  function isLight(f) {
    // Un semáforo o un piloto no tiene azul saturado; una R-308 (aro rojo, fondo azul) sí
    return !!f && (f.red >= LIGHT_RED || f.green >= LIGHT_GREEN) && f.white < LIGHT_MAX_WHITE && !((f.blue || 0) >= LIGHT_MAX_BLUE);
  }

  /* Objetos fijos en la imagen (capó, salpicadero, reflejos en el parabrisas): la misma caja
     aparece una y otra vez en el mismo sitio a lo largo del recorrido. Una señal real no se repite
     en la misma posición de la imagen en momentos muy separados.
     items: [{ id, bbox:[x,y,w,h], t (s), conCodigo }]. Devuelve los id que hay que descartar:
     los de grupos de ≥ minGrupo cajas con IoU ≥ iou entre sí, repartidas en ≥ minSpanS segundos.
     Nunca descarta una señal con código ni cajas pequeñas (< minArea px²), porque las señales
     lejanas se amontonan cerca del punto de fuga y podrían coincidir por casualidad. */
  function fixedInImage(items, { iou = 0.5, minGrupo = 3, minSpanS = 10, minArea = 2000 } = {}) {
    const n = items.length, padre = items.map((_, i) => i);
    const raiz = i => { while (padre[i] !== i) i = padre[i] = padre[padre[i]]; return i; };
    const iouDe = (a, b) => {
      const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
      const x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
      const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
      return inter / (a[2] * a[3] + b[2] * b[3] - inter || 1);
    };
    const vale = it => it.bbox && it.bbox[2] * it.bbox[3] >= minArea;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++)
      if (vale(items[i]) && vale(items[j]) && iouDe(items[i].bbox, items[j].bbox) >= iou) padre[raiz(i)] = raiz(j);
    const grupos = new Map();
    items.forEach((it, i) => { const r = raiz(i); (grupos.get(r) || grupos.set(r, []).get(r)).push(it); });
    const fuera = [];
    for (const g of grupos.values()) {
      if (g.length < minGrupo) continue;
      const ts = g.map(x => x.t);
      if (Math.max(...ts) - Math.min(...ts) < minSpanS) continue;
      for (const x of g) if (!x.conCodigo) fuera.push(x.id);
    }
    return fuera;
  }

  /* Cajas sin código ni etiqueta que caen donde ya se encontraron cajas fijas (el salpicadero
     se mueve algo con los baches o cambia de tamaño y no siempre forma grupo por sí sola).
     Devuelve los id de items que solapan (IoU ≥ iou, o ≥ 60 % de su área dentro) con alguna fija,
     o que tienen el centro en la franja del salpicadero (si se da H, la altura del fotograma). */
  function nearFixed(items, fijas, { iou = 0.3, dentro = 0.6, minArea = 2000, H = 0 } = {}) {
    const fuera = [];
    // Franja del salpicadero: desde la caja fija más alta de las que llegan al borde de abajo
    // hasta abajo. Lo que tenga ahí su centro, sin etiqueta, también es del coche.
    let franja = Infinity;
    if (H) for (const f of fijas) if (f[1] + f[3] >= H * 0.95) franja = Math.min(franja, f[1]);
    for (const it of items) {
      if (it.conCodigo || !it.bbox) continue;
      const a = it.bbox;
      if (a[1] + a[3] / 2 >= franja) { fuera.push(it.id); continue; }
      if (a[2] * a[3] < minArea) continue;
      for (const f of fijas) {
        const x1 = Math.max(a[0], f[0]), y1 = Math.max(a[1], f[1]);
        const x2 = Math.min(a[0] + a[2], f[0] + f[2]), y2 = Math.min(a[1] + a[3], f[1] + f[3]);
        const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
        const u = a[2] * a[3] + f[2] * f[3] - inter;
        if ((u > 0 && inter / u >= iou) || inter / (a[2] * a[3]) >= dentro) { fuera.push(it.id); break; }
      }
    }
    return fuera;
  }

  // Caja de más de media imagen de ancho: es el salpicadero o el capó, no una señal
  function tooWide(bbox, W, frac = 0.5) { return !!bbox && bbox[2] > frac * W; }

  /* Detección dudosa: vista muy pocas veces y sin etiqueta del modelo. No se descarta (puede ser
     una señal real vista de pasada, como una TB-3); se marca para revisarla primero. */
  const DUDOSA_MAX_VISTAS = 3;
  function isDoubtful(vecesVista, etiquetaModelo) { return !etiquetaModelo && (vecesVista || 0) <= DUDOSA_MAX_VISTAS; }

  return { lightFeatures, isLight, fixedInImage, nearFixed, tooWide, isDoubtful, GPS_OFFSET_S, tileLayout, tileGrid, mergeDetections, positionAt,
           MIMES, BITRATE, BITRATE_UHD, bitrateFor, KEYFRAME_MS, SEGMENT_S, MIN_FREE, pickMime, extFor, routeId, gpsSample, summarize,
           formatDuration, formatBytes, minutesLeft, segmentName, isSegment };
})();
