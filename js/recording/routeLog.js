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
  const BITRATE = 8000000;        // 8 Mbps: unos 3,6 GB por hora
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

  return { MIMES, BITRATE, KEYFRAME_MS, SEGMENT_S, MIN_FREE, pickMime, extFor, routeId, gpsSample, summarize,
           formatDuration, formatBytes, minutesLeft, segmentName, isSegment };
})();
