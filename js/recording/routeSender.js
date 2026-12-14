'use strict';
/* Envío de un recorrido guardado al motor del PC (motor/servidor.js).
   La dirección y la clave del PC se guardan en este móvil (localStorage) a partir del enlace
   del PC: https://<pc>/#t=<clave>. También se pueden recibir en la dirección de la app:
   …/#motor=<dirección del PC>&t=<clave> (el botón «Conectar la app» de la página del PC).
   La subida va por trozos de 8 MB y es reanudable: si se corta, sigue desde lo que ya tiene el PC. */
const RouteSender = (() => {
  const KEY = 'rs_motor';
  const CHUNK = 8 * 1024 * 1024;
  const MAX_FALLOS = 20;

  // Enlace del PC → { url, token }. Acepta «https://pc/#t=CLAVE» o «https://pc/?t=CLAVE»
  function parseLink(text) {
    try {
      const u = new URL(String(text || '').trim());
      if (!/^https?:$/.test(u.protocol)) return null;
      const h = new URLSearchParams(u.hash.replace(/^#/, ''));
      const token = h.get('t') || u.searchParams.get('t');
      if (!token) return null;
      let path = u.pathname.replace(/index\.html$/, '');
      if (!path.endsWith('/')) path += '/';
      return { url: u.origin + path, token };
    } catch { return null; }
  }

  // Dirección de la app con #motor=…&t=… → { url, token }
  function parseAppHash(hash) {
    const h = new URLSearchParams(String(hash || '').replace(/^#/, ''));
    const m = h.get('motor'), t = h.get('t');
    if (!m || !t) return null;
    return parseLink(m.replace(/#.*$/, '') + '#t=' + encodeURIComponent(t));
  }

  function getConfig() { try { const c = JSON.parse(localStorage.getItem(KEY)); return c && c.url && c.token ? c : null; } catch { return null; } }
  function setConfig(c) { if (c) localStorage.setItem(KEY, JSON.stringify({ url: c.url, token: c.token })); else localStorage.removeItem(KEY); }

  // Lee #motor=… de la dirección al abrir la app; devuelve true si se ha configurado
  function importFromLocation() {
    const c = parseAppHash(location.hash);
    if (!c) return false;
    setConfig(c);
    history.replaceState(null, '', location.pathname + location.search);
    return true;
  }

  async function _api(cfg, ruta, opts = {}) {
    const r = await fetch(cfg.url + 'api/' + ruta, Object.assign({}, opts, {
      headers: Object.assign({ Authorization: 'Bearer ' + cfg.token }, opts.headers || {}),
    }));
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(r.status === 401 ? 'La clave del PC no es correcta' : (j.error || `HTTP ${r.status}`));
      e.status = r.status; e.body = j; throw e;
    }
    return j;
  }

  async function check(cfg = getConfig()) { if (!cfg) throw new Error('PC sin configurar'); return _api(cfg, 'estado'); }

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  /* Sube un archivo (Blob) al recorrido id con reanudación.
     onBytes(bytesDelArchivo) se llama tras cada trozo. */
  async function _upload(cfg, id, nombre, blob, onBytes, ctl) {
    const ruta = `recorridos/${encodeURIComponent(id)}/archivos/${encodeURIComponent(nombre)}`;
    const st = await _api(cfg, ruta);
    if (st.completo && st.recibidos === blob.size) { onBytes(blob.size); return; }
    let off = !st.completo && st.recibidos <= blob.size ? st.recibidos : 0;
    let fallos = 0;
    while (off < blob.size) {
      if (ctl && ctl.cancelled) throw new Error('cancelado');
      onBytes(off);
      try {
        const r = await _api(cfg, `${ruta}?offset=${off}`, { method: 'PUT', body: blob.slice(off, Math.min(blob.size, off + CHUNK)) });
        off = r.recibidos; fallos = 0;
      } catch (e) {
        if (e.status === 409 && e.body && Number.isFinite(e.body.recibidos)) { off = e.body.recibidos; continue; }
        if (e.status === 401 || ++fallos > MAX_FALLOS) throw e;
        if (ctl && ctl.onRetry) ctl.onRetry(fallos);
        await sleep(Math.min(30000, 1000 * 2 ** Math.min(fallos, 5)));
        try { const s = await _api(cfg, ruta); off = s.completo ? 0 : s.recibidos; } catch {}
      }
    }
    await _api(cfg, `${ruta}/fin?bytes=${blob.size}`, { method: 'POST' });
    onBytes(blob.size);
  }

  /* Envía vídeo y GPS de un recorrido guardado y lo deja en la cola de proceso del PC.
     onProgress({ enviados, total }) */
  async function send(id, { onProgress, ctl } = {}) {
    const cfg = getConfig();
    if (!cfg) throw new Error('PC sin configurar');
    const video = await RouteStore.getVideo(id);
    if (!video || !video.size) throw new Error('Este recorrido no tiene vídeo guardado');
    const gdoc = await RouteStore.getGps(id);
    const gps = gdoc ? new Blob([JSON.stringify(gdoc)], { type: 'application/json' }) : null;
    const ext = (video.type || '').includes('webm') ? 'webm' : 'mp4';
    const files = [];
    if (gps) files.push({ nombre: `recorrido_${id}_gps.json`, blob: gps });
    files.push({ nombre: `recorrido_${id}.${ext}`, blob: video });
    const total = files.reduce((a, f) => a + f.blob.size, 0);
    let base = 0;
    for (const f of files) {
      await _upload(cfg, id, f.nombre, f.blob, b => { if (onProgress) onProgress({ enviados: base + b, total }); }, ctl);
      base += f.blob.size;
    }
    const estado = await _api(cfg, `recorridos/${encodeURIComponent(id)}/procesar`, { method: 'POST' });
    return { total, conGps: !!gps, estado, panel: cfg.url };
  }

  return { parseLink, parseAppHash, getConfig, setConfig, importFromLocation, check, send, CHUNK };
})();
