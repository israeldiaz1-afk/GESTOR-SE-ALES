#!/usr/bin/env node
'use strict';
/* Servidor del motor: recibe recorridos (vídeo + GPS) desde el móvil u otro PC, los procesa
   en cola, de uno en uno, y sirve los resultados.
   Uso: node servidor.js [--datos I:\RoadSign] [--puerto 8787]
   La primera vez crea config.json (junto a este archivo) con un token aleatorio. Todas las
   llamadas a /api piden ese token (cabecera Authorization: Bearer <token> o ?t=<token>).
   Subida reanudable por trozos: si se corta la conexión, se sigue desde el último byte recibido.

   Datos:
     <datos>/recorridos/<id>/   archivos subidos (recorrido_<id>.mp4, recorrido_<id>_gps.json…), estado.json
                                y revision.json (revisión a mano de los resultados; las de procesos
                                anteriores se guardan como revision-<fecha>.json)
     <datos>/resultados/<id>/   resultados.json y recortes/ */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const vm = require('vm');
const { localizar, fuente, fotograma, sondear, desfaseRejilla } = require('./video');

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const CONFIG_FILE = path.join(__dirname, 'config.json');
let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
if (!config.token) {
  config.token = crypto.randomBytes(18).toString('base64url');
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 1));
}
const DATOS = path.resolve(arg('datos', config.datos || path.join(__dirname, 'datos')));
const PUERTO = Number(arg('puerto', config.puerto || 8787));
const REC = path.join(DATOS, 'recorridos');
const RES = path.join(DATOS, 'resultados');

const MAX_TROZO = 64 * 1024 * 1024;
const okId = s => /^[A-Za-z0-9_-]{1,80}$/.test(s || '');
const okNombre = s => /^[A-Za-z0-9_.-]{1,120}$/.test(s || '') && !s.startsWith('.') && /\.(mp4|webm|json)$/i.test(s);

function log(...a) { console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), ...a); }

// ── Estado de cada recorrido ──
const estadoFile = id => path.join(REC, id, 'estado.json');
function leerEstado(id) { try { return JSON.parse(fs.readFileSync(estadoFile(id), 'utf8')); } catch { return null; } }
function guardarEstado(id, patch) {
  const e = Object.assign(leerEstado(id) || { id, creado: new Date().toISOString() }, patch, { actualizado: new Date().toISOString() });
  fs.writeFileSync(estadoFile(id), JSON.stringify(e, null, 1));
  return e;
}
function archivos(id) {
  const dir = path.join(REC, id);
  try {
    return fs.readdirSync(dir).filter(f => f !== 'estado.json' && !/^revision.*\.json$/.test(f)).map(f => {
      const parcial = f.endsWith('.part');
      return { nombre: parcial ? f.slice(0, -5) : f, bytes: fs.statSync(path.join(dir, f)).size, completo: !parcial };
    });
  } catch { return []; }
}
function listar() {
  let ids = [];
  try { ids = fs.readdirSync(REC).filter(okId); } catch {}
  return ids.map(id => Object.assign({ id, estado: 'subiendo' }, leerEstado(id), { archivos: archivos(id), revision: resumenRevision(id) }))
            .sort((a, b) => String(b.creado || '').localeCompare(String(a.creado || '')));
}

// ── Revisión a mano: qué señales son correctas, cuáles no, código corregido y las que faltan ──
const revisionFile = id => path.join(REC, id, 'revision.json');
function leerRevision(id) { try { return JSON.parse(fs.readFileSync(revisionFile(id), 'utf8')); } catch { return null; } }
function resumenRevision(id) {
  const r = leerRevision(id);
  if (!r || !r.senales) return null;
  return { procesado: r.procesado || null, revisadas: Object.keys(r.senales).length, faltan: (r.faltan || []).length };
}
const RESPUESTAS = ['ok', 'no', 'repe', 'codigo'];
// Estado de la señal y defectos que se ven en el recorte (solo si es una señal)
const ESTADOS = ['bien', 'revisar', 'mal'];
const DEFECTOS = ['caida', 'girada', 'tapada', 'danada', 'ilegible'];
function limpiarMarca(v) {
  const txt = (x, n) => x == null ? undefined : String(x).slice(0, n);
  if (!v || !RESPUESTAS.includes(v.r)) return null;
  const senal = v.r === 'ok' || v.r === 'codigo';
  const defectos = senal && Array.isArray(v.defectos) ? DEFECTOS.filter(d => v.defectos.includes(d)) : [];
  return { r: v.r, t: Number(v.t) || 0, motor: txt(v.motor, 40), codigo: v.r === 'codigo' ? txt(v.codigo, 40) : undefined, nota: txt(v.nota, 200),
           estado: senal && ESTADOS.includes(v.estado) ? v.estado : undefined, defectos: defectos.length ? defectos : undefined,
           inca: Number.isInteger(v.inca) && v.inca > 0 ? v.inca : (v.inca === 0 ? 0 : undefined) };
}
const limpiarFaltan = l => (Array.isArray(l) ? l : []).slice(0, 500)
  .map(f => ({ t: Math.max(0, Number(f && f.t) || 0), codigo: (f && f.codigo != null ? String(f.codigo).slice(0, 40) : ''), nota: f && f.nota != null ? String(f.nota).slice(0, 200) : undefined }));
function limpiarRevision(b) {
  if (!b || typeof b !== 'object' || typeof b.procesado !== 'string') throw new Error('falta procesado');
  const senales = {};
  for (const [k, v] of Object.entries(b.senales || {})) {
    if (!okSid(k)) continue;
    const m = limpiarMarca(v);
    if (m) senales[k] = m;
  }
  const faltan = limpiarFaltan(b.faltan);
  return { version: 1, procesado: b.procesado.slice(0, 40), senales, faltan, actualizado: new Date().toISOString() };
}
const okSid = k => /^[A-Za-z0-9_.-]{1,60}$/.test(k || '');
// Cambia una sola parte de la revisión (una señal o la lista de las que faltan) sin pisar lo que
// se haya marcado en otra pestaña. Si el recorrido se ha vuelto a procesar, se rechaza (409).
function cambiarRevision(id, procesado, cambio) {
  const r = leerRevision(id) || { version: 1, procesado, senales: {}, faltan: [] };
  if (r.procesado !== procesado) { const e = new Error('el recorrido se ha vuelto a procesar: recarga la página'); e.status = 409; throw e; }
  cambio(r);
  r.actualizado = new Date().toISOString();
  fs.writeFileSync(revisionFile(id), JSON.stringify(r, null, 1));
  return r;
}
function guardarRevision(id, b) {
  const nueva = limpiarRevision(b);
  const vieja = leerRevision(id);
  if (vieja && vieja.procesado && vieja.procesado !== nueva.procesado) {
    // revisión de un proceso anterior: se aparta para no perderla
    fs.renameSync(revisionFile(id), path.join(REC, id, 'revision-' + vieja.procesado.replace(/[^0-9A-Za-z]/g, '') + '.json'));
  }
  fs.writeFileSync(revisionFile(id), JSON.stringify(nueva, null, 1));
  return nueva;
}
// Códigos que conoce la app (catálogo de js/catalog.js) para sugerirlos al corregir
let catalogo = null;
function leerCatalogo() {
  if (catalogo) return catalogo;
  const ctx = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'catalog.js'), 'utf8') + '\n;this.Catalog = Catalog;', ctx);
  const vistos = new Map();
  for (const m of Object.values(ctx.Catalog.MODEL_LABEL_TO_SIGN)) {
    if (!m.codigo) continue;
    const codigo = m.codigo + (m.valor != null ? ' ' + m.valor : '');
    if (!vistos.has(codigo)) vistos.set(codigo, { codigo, etiqueta: m.etiqueta, revisar: !!m.revisar });
  }
  catalogo = [...vistos.values()].sort((a, b) => a.codigo.localeCompare(b.codigo, 'es', { numeric: true }));
  return catalogo;
}

// ── Fotograma de origen de cada señal (se saca del vídeo la primera vez que se pide y se guarda) ──
let fotoActivos = 0;
const fotoEspera = [];
async function turnoFoto(fn) {
  if (fotoActivos >= 2) await new Promise(r => fotoEspera.push(r));
  fotoActivos++;
  try { return await fn(); } finally { fotoActivos--; const n = fotoEspera.shift(); if (n) n(); }
}
const fotoEnCurso = new Map();
async function fotogramaDe(id, sid) {
  const res = JSON.parse(fs.readFileSync(path.join(RES, id, 'resultados.json'), 'utf8'));
  const s = (res.senales || []).find(x => String(x.id) === sid) || (res.descartadasFijas || []).find(x => String(x.id) === sid);
  if (!s) return null;
  const dir = path.join(RES, id, 'fotogramas');
  const f = path.join(dir, `${sid}_${Math.round(s.tVideo * 100)}c.jpg`);   // «c»: mismo fotograma que el análisis (rejilla y último del hueco)
  if (fs.existsSync(f)) return f;
  if (fotoEnCurso.has(f)) return fotoEnCurso.get(f);
  const p = turnoFoto(async () => {
    fs.mkdirSync(dir, { recursive: true });
    const rec = localizar(path.join(REC, id)), src = fuente(rec.videos);
    // Resultados de antes del 17/12: tVideo contaba desde la rejilla de «fps», no desde el inicio
    // del archivo (salvo los recortes del repaso, que ya iban con «-ss»)
    let t = s.tVideo;
    if (!res.tiempoReal && !s.recorteMejorado) t += desfaseRejilla(sondear(src), (res.stats && res.stats.pasoS) || 0.125);
    // Hueco de la rejilla del análisis; los recortes del repaso salen de un fotograma concreto a ritmo completo
    const paso = (res.stats && res.stats.pasoS) || 0.125;
    const ventana = s.recorteMejorado ? 1 / 30 : paso;
    return fotograma(src, t, s.bbox, f, { W: res.video && res.video.ancho, H: res.video && res.video.alto, ventana });
  }).finally(() => fotoEnCurso.delete(f));
  fotoEnCurso.set(f, p);
  return p;
}
// Puntos GPS válidos del recorrido (para dibujar el trayecto en la vista aérea)
function gpsDe(id) {
  const rec = localizar(path.join(REC, id));
  if (!rec.gpsFile) return [];
  const g = JSON.parse(fs.readFileSync(rec.gpsFile, 'utf8'));
  return ((g && g.gps) || []).filter(p => p && Number.isFinite(p.lat) && Number.isFinite(p.lon) && p.acc != null && p.acc <= 30)
    .map(p => ({ t: p.t, lat: p.lat, lon: p.lon, acc: p.acc, vel: p.vel ?? null, rumbo: p.rumbo ?? null }));
}

// ── INCA urbano: soportes inventariados alrededor de la señal ──
// WFS público del inventario municipal (licencia del Ayuntamiento). Cada soporte trae su posición,
// el tipo de soporte y las señales que lleva, codificadas en el nombre de la imagen del grupo
// (@011COD6953@021COD10811 = posición 01 tipo 6953, posición 02 tipo 10811; tipos internos de INCA).
const INCA_WMS = (config.inca && config.inca.url) || 'https://wms.incaurbano.com/zaragoza677_wms';
const GPS_OFFSET_S = 1.1;     // igual que RouteLog.GPS_OFFSET_S
const incaCache = new Map();
function rumboVehiculo(gps, t) {
  const pts = gps.filter(p => Math.abs(p.t - t) <= 4).sort((a, b) => a.t - b.t);
  if (pts.length < 2) return null;
  const a = pts[0], b = pts[pts.length - 1];
  const dy = (b.lat - a.lat) * 111320, dx = (b.lon - a.lon) * 111320 * Math.cos(a.lat * Math.PI / 180);
  if (Math.hypot(dx, dy) < 3) return null;
  return (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
}
// Dirección en la que se ve la señal: rumbo del vehículo más el ángulo según dónde cae en el fotograma
function rumboVista(rumbo, bbox, W, H) {
  if (rumbo == null || !bbox || bbox.length !== 4 || !W) return null;
  const hfov = (W >= H ? 68 : 42) * Math.PI / 180;     // campo de visión aproximado del A56
  const off = Math.atan(((bbox[0] + bbox[2] / 2) / W - 0.5) * 2 * Math.tan(hfov / 2)) * 180 / Math.PI;
  return (rumbo + off + 360) % 360;
}
async function incaDe(id, sid) {
  const res = JSON.parse(fs.readFileSync(path.join(RES, id, 'resultados.json'), 'utf8'));
  const s = (res.senales || []).find(x => String(x.id) === sid);
  if (!s) return null;
  if (!s.gps) return { sinGps: true };
  const clave = `${id}/${sid}/${s.tVideo}`;
  const c = incaCache.get(clave);
  if (c && Date.now() - c.cuando < 3600e3) return c.r;
  const lat0 = s.gps.lat, lon0 = s.gps.lng ?? s.gps.lon;
  let gps = [];
  try { gps = gpsDe(id); } catch {}
  const rumbo = rumboVehiculo(gps, s.tVideo - GPS_OFFSET_S);
  const vista = rumboVista(rumbo, s.bbox, res.video && res.video.ancho, res.video && res.video.alto);
  const R = 60, kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 111320;
  const bb = [lon0 - R / kx, lat0 - R / ky, lon0 + R / kx, lat0 + R / ky].map(v => v.toFixed(7)).join(',');
  const u = `${INCA_WMS}?service=WFS&version=1.1.0&request=GetFeature&typeName=traffic_signs_soportes_hist_geoserver&outputFormat=application/json&srsName=EPSG:4326&bbox=${bb},EPSG:4326&maxFeatures=300`;
  const r = await fetch(u, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('INCA respondió ' + r.status);
  const j = await r.json();
  const ahora = new Date().toISOString();
  const soportes = [];
  for (const f of j.features || []) {
    const p = f.properties || {};
    if (p.fecha_hasta && p.fecha_hasta < ahora) continue;          // dado de baja
    const ring = (p.poste_bbox || f.geometry || {}).coordinates;
    const pts = ring && ring[0] ? ring[0].slice(0, -1) : [];
    if (!pts.length) continue;
    const lon = pts.reduce((a, q) => a + q[0], 0) / pts.length, lat = pts.reduce((a, q) => a + q[1], 0) / pts.length;
    const dx = (lon - lon0) * kx, dy = (lat - lat0) * ky, dist = Math.hypot(dx, dy);
    if (dist > R) continue;
    // Cerca de la línea de vista y delante del vehículo puntúa mejor; sin rumbo, la más cercana
    let puntos = dist;
    if (vista != null) {
      const b = vista * Math.PI / 180, delante = dx * Math.sin(b) + dy * Math.cos(b), lado = Math.abs(dx * Math.cos(b) - dy * Math.sin(b));
      puntos = delante >= -3 ? lado + 0.15 * Math.max(0, delante) : 100 + dist;
    }
    const grupo = p.grupo_img_url ? String(p.grupo_img_url) : null;
    const nombreGrupo = grupo ? grupo.split('/').pop() : '';
    const tipos = [...nombreGrupo.matchAll(/@(\d{2})(\d)([A-Z]{3})(\d+)/g)].map(m => ({ posicion: Number(m[1]), cara: Number(m[2]), tipoInca: m[3] === 'COD' ? m[4] : m[3] + m[4] }));
    if (!tipos.length) puntos += 8;      // soporte sin señales (solo semáforo, farola…): menos probable
    soportes.push({ id: p.id, lat: +lat.toFixed(7), lon: +lon.toFixed(7), distancia: +dist.toFixed(1), puntos: +puntos.toFixed(1),
      soporte: p.poste_img_url ? String(p.poste_img_url).split('/').pop().replace(/\.png$/, '') : null,
      grupoImg: grupo && tipos.length ? (/^https?:/.test(grupo) ? grupo : 'https://' + grupo) : null, senales: tipos,
      alta: p.fecha_desde && !p.fecha_desde.startsWith('1900') ? p.fecha_desde.slice(0, 10) : null });
  }
  soportes.sort((a, b) => a.puntos - b.puntos);
  const out = { centro: { lat: lat0, lon: lon0 }, rumbo, vista, radio: R, total: soportes.length, soportes: soportes.slice(0, 6), wms: INCA_WMS };
  incaCache.set(clave, { cuando: Date.now(), r: out });
  return out;
}

// ── Cola de proceso (un recorrido cada vez, en un proceso aparte) ──
const cola = [];
let actual = null;
function encolar(id) {
  if (actual === id || cola.includes(id)) return;
  cola.push(id);
  guardarEstado(id, { estado: 'en cola', progreso: 0, error: null });
  siguiente();
}
function siguiente() {
  if (actual || !cola.length) return;
  const id = cola.shift();
  actual = id;
  const salida = path.join(RES, id);
  guardarEstado(id, { estado: 'procesando', progreso: 0, inicioProceso: new Date().toISOString() });
  log('procesando', id);
  // Ajustes del motor (config.json): rejilla fina de teselas y ventanas para votar
  const extra = ['--fina', String(config.fina ?? 600), '--votos', String(config.votos ?? 3)];
  if (config.paso) extra.push('--paso', String(config.paso));
  const p = spawn(process.execPath, ['--expose-gc', path.join(__dirname, 'procesar.js'), path.join(REC, id), '--salida', salida, '--json', ...extra],
                  { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '', ultimo = 0, resumen = null;
  p.stdout.setEncoding('utf8');
  let buf = '';
  p.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      try {
        const j = JSON.parse(line);
        if (j.fin) resumen = j;
        else if (Date.now() - ultimo > 3000) {
          ultimo = Date.now();
          const quedan = j.progreso > 0.02 ? Math.round(j.wall * (1 - j.progreso) / j.progreso) : null;
          guardarEstado(id, { progreso: +j.progreso.toFixed(3), posibles: j.posibles, quedanS: quedan });
        }
      } catch {}
    }
  });
  p.stderr.on('data', d => { err = (err + d).slice(-4000); });
  p.on('close', code => {
    if (code === 0) {
      guardarEstado(id, { estado: 'procesado', progreso: 1, quedanS: 0, finProceso: new Date().toISOString(), resumen, avisos: err.trim() || null });
      log('hecho', id, JSON.stringify(resumen));
    } else {
      guardarEstado(id, { estado: 'error', error: (err.trim().split('\n').slice(-3).join(' | ') || 'código ' + code) });
      log('error', id, err.slice(-500));
    }
    actual = null;
    siguiente();
  });
}

// ── HTTP ──
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};
function enviar(res, code, body, tipo = 'application/json; charset=utf-8') {
  res.writeHead(code, Object.assign({ 'Content-Type': tipo, 'Cache-Control': 'no-store' }, CORS));
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function autorizado(req, url) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('t');
  if (!t) return false;
  const a = Buffer.from(t), b = Buffer.from(config.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const TIPOS = { '.json': 'application/json; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.html': 'text/html; charset=utf-8' };

async function manejar(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (req.method === 'OPTIONS') return enviar(res, 204, '');
  if (p.length === 0 || (p.length === 1 && p[0] === 'index.html')) {
    return enviar(res, 200, fs.readFileSync(path.join(__dirname, 'panel.html')), TIPOS['.html']);
  }
  if (p.length === 1 && (p[0] === 'senal' || p[0] === 'senal.html')) {
    return enviar(res, 200, fs.readFileSync(path.join(__dirname, 'senal.html')), TIPOS['.html']);
  }
  // GET /salud  (sin clave; lo usa vigilante.js): responde si el servidor atiende y la carpeta de
  // datos del NAS contesta en menos de 15 s (si el NAS se atasca, 503 y el vigilante lo reinicia)
  if (p.length === 1 && p[0] === 'salud') {
    const ok = await Promise.race([fs.promises.readdir(REC).then(() => true, () => false), new Promise(r => setTimeout(() => r(false), 15000))]);
    return ok ? enviar(res, 200, { ok: true }) : enviar(res, 503, { ok: false, error: 'la carpeta de datos no responde' });
  }
  if (p[0] !== 'api') return enviar(res, 404, { error: 'no existe' });
  if (!autorizado(req, url)) return enviar(res, 401, { error: 'token incorrecto' });

  // GET /api/estado
  if (p[1] === 'estado' && req.method === 'GET') {
    return enviar(res, 200, { ok: true, version: 1, procesando: actual, cola: cola.slice(), libreBytes: libre() });
  }
  // GET /api/catalogo
  if (p[1] === 'catalogo' && req.method === 'GET') {
    try { return enviar(res, 200, leerCatalogo()); } catch (e) { return enviar(res, 500, { error: e.message }); }
  }
  if (p[1] !== 'recorridos') return enviar(res, 404, { error: 'no existe' });
  // GET /api/recorridos
  if (p.length === 2 && req.method === 'GET') return enviar(res, 200, listar());
  const id = p[2];
  if (!okId(id)) return enviar(res, 400, { error: 'id no válido' });
  const dir = path.join(REC, id);

  // GET /api/recorridos/:id
  if (p.length === 3 && req.method === 'GET') {
    if (!fs.existsSync(dir)) return enviar(res, 404, { error: 'no existe' });
    return enviar(res, 200, Object.assign({ id }, leerEstado(id), { archivos: archivos(id) }));
  }
  // DELETE /api/recorridos/:id  (borra subida y resultados)
  if (p.length === 3 && req.method === 'DELETE') {
    if (actual === id) return enviar(res, 409, { error: 'se está procesando' });
    const i = cola.indexOf(id); if (i >= 0) cola.splice(i, 1);
    // Asíncrono y con reintentos: en el NAS un borrado puede tardar o fallar (ENOTEMPTY) y una
    // llamada síncrona dejaba el servidor sin responder
    try {
      for (const d of [dir, path.join(RES, id)]) await fs.promises.rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch (e) {
      log('error al borrar', id, e.code || e.message);
      return enviar(res, 500, { error: 'no se ha podido borrar del todo (' + (e.code || e.message) + '); vuelve a intentarlo' });
    }
    log('borrado', id);
    return enviar(res, 200, { ok: true });
  }
  // POST /api/recorridos/:id/procesar
  if (p[3] === 'procesar' && req.method === 'POST') {
    const a = archivos(id);
    if (!a.some(f => f.completo && /\.(mp4|webm)$/i.test(f.nombre))) return enviar(res, 409, { error: 'falta el vídeo completo' });
    if (a.some(f => !f.completo)) return enviar(res, 409, { error: 'hay archivos a medio subir' });
    encolar(id);
    return enviar(res, 200, leerEstado(id));
  }
  // GET / PUT /api/recorridos/:id/revision
  if (p[3] === 'revision' && p.length === 4) {
    if (!fs.existsSync(dir)) return enviar(res, 404, { error: 'no existe' });
    if (req.method === 'GET') return enviar(res, 200, leerRevision(id) || {});
    if (req.method === 'PUT') {
      let cuerpo = '', grande = false;
      req.setEncoding('utf8');
      req.on('data', d => { cuerpo += d; if (cuerpo.length > 2e6) { grande = true; req.destroy(); } });
      req.on('end', () => {
        if (grande) return;
        try { enviar(res, 200, guardarRevision(id, JSON.parse(cuerpo))); }
        catch (e) { enviar(res, 400, { error: e.message }); }
      });
      return;
    }
  }
  // PUT /api/recorridos/:id/revision/senales/:sid  (una marca; cuerpo { procesado, marca|null })
  // PUT /api/recorridos/:id/revision/faltan        (cuerpo { procesado, faltan: [...] })
  if (p[3] === 'revision' && req.method === 'PUT' && ((p[4] === 'senales' && okSid(p[5]) && p.length === 6) || (p[4] === 'faltan' && p.length === 5))) {
    if (!fs.existsSync(dir)) return enviar(res, 404, { error: 'no existe' });
    let cuerpo = '', grande = false;
    req.setEncoding('utf8');
    req.on('data', d => { cuerpo += d; if (cuerpo.length > 2e5) { grande = true; req.destroy(); } });
    req.on('end', () => {
      if (grande) return;
      try {
        const b = JSON.parse(cuerpo);
        if (typeof b.procesado !== 'string') throw new Error('falta procesado');
        const r = cambiarRevision(id, b.procesado.slice(0, 40), rv => {
          if (p[4] === 'faltan') rv.faltan = limpiarFaltan(b.faltan);
          else { const m = limpiarMarca(b.marca); if (m) rv.senales[p[5]] = m; else delete rv.senales[p[5]]; }
        });
        enviar(res, 200, p[4] === 'faltan' ? { faltan: r.faltan } : { marca: r.senales[p[5]] || null });
      } catch (e) { enviar(res, e.status || 400, { error: e.message }); }
    });
    return;
  }
  // GET /api/recorridos/:id/fotograma/:sid  (fotograma de origen con la señal recuadrada)
  if (p[3] === 'fotograma' && okSid(p[4]) && p.length === 5 && req.method === 'GET') {
    if (!fs.existsSync(path.join(RES, id, 'resultados.json'))) return enviar(res, 404, { error: 'sin resultados' });
    let f;
    try { f = await fotogramaDe(id, p[4]); } catch (e) { return enviar(res, 500, { error: e.message }); }
    if (!f) return enviar(res, 404, { error: 'no existe' });
    return enviar(res, 200, fs.readFileSync(f), TIPOS['.jpg']);
  }
  // GET /api/recorridos/:id/inca/:sid  (inventario municipal alrededor de la señal)
  if (p[3] === 'inca' && okSid(p[4]) && p.length === 5 && req.method === 'GET') {
    if (config.inca === false) return enviar(res, 501, { error: 'INCA urbano desactivado' });
    if (!fs.existsSync(path.join(RES, id, 'resultados.json'))) return enviar(res, 404, { error: 'sin resultados' });
    try { const r = await incaDe(id, p[4]); return r ? enviar(res, 200, r) : enviar(res, 404, { error: 'no existe' }); }
    catch (e) { return enviar(res, 502, { error: e.message }); }
  }
  // GET /api/recorridos/:id/gps
  if (p[3] === 'gps' && p.length === 4 && req.method === 'GET') {
    try { return enviar(res, 200, gpsDe(id)); } catch (e) { return enviar(res, 404, { error: e.message }); }
  }
  // Archivos: GET (cuánto hay), PUT ?offset=N (añadir trozo), POST …/fin?bytes=N (cerrar)
  if (p[3] === 'archivos' && okNombre(p[4])) {
    const final = path.join(dir, p[4]), part = final + '.part';
    const tam = f => { try { return fs.statSync(f).size; } catch { return -1; } };
    if (p.length === 5 && req.method === 'GET') {
      const c = tam(final);
      return enviar(res, 200, c >= 0 ? { recibidos: c, completo: true } : { recibidos: Math.max(0, tam(part)), completo: false });
    }
    if (p.length === 5 && req.method === 'PUT') {
      if (actual === id) return enviar(res, 409, { error: 'se está procesando' });
      fs.mkdirSync(dir, { recursive: true });
      if (!leerEstado(id)) guardarEstado(id, { estado: 'subiendo', origen: req.headers['user-agent'] || '' });
      if (tam(final) >= 0) fs.renameSync(final, part);   // volver a subir un archivo ya cerrado
      const actualB = Math.max(0, tam(part));
      const offset = Number(url.searchParams.get('offset') || 0);
      if (offset === 0 && actualB > 0) fs.truncateSync(part, 0);
      else if (offset !== actualB) { req.resume(); return enviar(res, 409, { error: 'desfase', recibidos: actualB }); }
      let n = 0, roto = false;
      const ws = fs.createWriteStream(part, { flags: 'a' });
      req.on('data', d => { n += d.length; if (n > MAX_TROZO && !roto) { roto = true; req.unpipe(ws); ws.end(); enviar(res, 413, { error: 'trozo demasiado grande' }); } });
      req.pipe(ws);
      ws.on('finish', () => { if (!roto) enviar(res, 200, { recibidos: tam(part) }); });
      ws.on('error', e => { if (!roto) enviar(res, 500, { error: e.message }); });
      req.on('aborted', () => ws.end());
      return;
    }
    if (p[5] === 'fin' && req.method === 'POST') {
      const esperado = Number(url.searchParams.get('bytes'));
      const c = tam(part);
      if (c < 0) return tam(final) >= 0 ? enviar(res, 200, { ok: true, recibidos: tam(final) }) : enviar(res, 404, { error: 'no hay datos' });
      if (Number.isFinite(esperado) && esperado !== c) return enviar(res, 409, { error: 'tamaño distinto', recibidos: c });
      fs.renameSync(part, final);
      log('recibido', id, p[4], c, 'bytes');
      guardarEstado(id, { estado: leerEstado(id)?.estado === 'subiendo' ? 'subido' : leerEstado(id)?.estado });
      return enviar(res, 200, { ok: true, recibidos: c });
    }
  }
  // GET /api/recorridos/:id/resultado/<ruta>  (resultados.json, recortes/x.jpg)
  if (p[3] === 'resultado' && req.method === 'GET') {
    const rel = p.slice(4).join('/') || 'resultados.json';
    const f = path.resolve(RES, id, rel);
    if (!f.startsWith(path.join(RES, id) + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return enviar(res, 404, { error: 'no existe' });
    return enviar(res, 200, fs.readFileSync(f), TIPOS[path.extname(f).toLowerCase()] || 'application/octet-stream');
  }
  enviar(res, 404, { error: 'no existe' });
}

function libre() { try { const s = fs.statfsSync(DATOS); return s.bavail * s.bsize; } catch { return null; } }

// Al encender el PC el NAS puede tardar en estar disponible: se espera antes de abrir el puerto
async function esperarDatos() {
  for (let i = 0; ; i++) {
    try {
      fs.mkdirSync(REC, { recursive: true });
      fs.mkdirSync(RES, { recursive: true });
      fs.accessSync(REC, fs.constants.W_OK);
      return;
    } catch (e) {
      if (i % 6 === 0) log(`Esperando a la carpeta de datos ${DATOS}: ${e.code || e.message}`);
      await new Promise(r => setTimeout(r, 10000));
    }
  }
}

esperarDatos().then(() => {
  // Lo que se quedó a medias vuelve a la cola
  for (const r of listar()) if (r.estado === 'en cola' || r.estado === 'procesando') encolar(r.id);
  http.createServer((req, res) => {
    manejar(req, res).catch(e => { log('error', e.stack || e); try { enviar(res, 500, { error: e.message }); } catch {} });
  }).on('error', e => { log('No se pudo abrir el puerto', PUERTO + ':', e.code || e.message); process.exit(e.code === 'EADDRINUSE' ? 0 : 1); })
    .listen(PUERTO, () => {
      log(`Motor RoadSign escuchando en el puerto ${PUERTO}. Datos en ${DATOS}`);
    });
});
