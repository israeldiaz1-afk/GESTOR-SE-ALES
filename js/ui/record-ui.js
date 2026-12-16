'use strict';
/* Modo grabación (fase 1): graba vídeo + GPS sin analizar nada.
   Las señales se procesarán después desde la lista de recorridos. */
const RecordUI = (() => {
  let _stream = null, _rec = null, _writer = null, _meta = null;
  let _watchId = null, _lastFix = null, _gps = [], _eventos = [];
  let _t0 = 0, _chunks = 0, _segT = 0, _timer = null, _tick = 0, _stopping = null;
  const $ = id => document.getElementById(id);
  const recording = () => !!_rec && _rec.state !== 'inactive';

  /* ── Pantalla de grabación ── */
  async function open() {
    if (!window.MediaRecorder || !RouteStore.available()) {
      Toast.show('Este navegador no permite grabar recorridos (falta MediaRecorder u OPFS).', 'error', 4000);
      return;
    }
    // Se graba en horizontal: más ancho de calle (las señales están a los lados) y menos
    // salpicadero y cielo. La pantalla completa se pide aquí, aún dentro del toque del usuario.
    const fs = _enterFullscreen();
    document.body.classList.add('rec-open');
    Screens.show('record');
    _setIdle();
    try {
      // Primero la cámara y después el giro: si se gira antes, en el A56 la cámara no arranca
      await Camera.start($('record-feed'), { uhd: true });
      _stream = $('record-feed').srcObject;
      if (await _lockLandscape(fs)) await _checkCamera();
    } catch (e) {
      Toast.show(e.message, 'error');
      document.body.classList.remove('rec-open'); _unlockOrientation();
      Screens.back();
      return;
    }
    App.recordActive = true;
    _acquireWakeLock();
    _startGps();
    _showSpace();
    Screens.onLeave(() => { Screens.setBackGuard(null); _close(); });
    Screens.setBackGuard(() => {
      if (recording() || _stopping) { Toast.show('Pulsa PARAR antes de salir', 'warning'); return true; }
      return false;
    });
  }

  function leave() {
    if (recording() || _stopping) { Toast.show('Pulsa PARAR antes de salir', 'warning'); return; }
    Screens.show('home', false);
    _refreshHome();
  }

  function _enterFullscreen() {
    // También desde el icono de inicio: Chrome solo deja girar la pantalla en pantalla completa
    if (document.fullscreenElement || !document.documentElement.requestFullscreen) return Promise.resolve();
    try { return document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {}); } catch { return Promise.resolve(); }
  }
  // Tras girar, si la imagen se ha quedado en negro (pista parada o sin tamaño), se vuelve a abrir la cámara
  async function _checkCamera() {
    const v = $('record-feed');
    for (let i = 0; i < 15; i++) {
      await new Promise(r => setTimeout(r, 200));
      const tr = _stream && _stream.getVideoTracks()[0];
      if (v.videoWidth > 0 && tr && tr.readyState === 'live' && !v.paused) return;
    }
    Logger.warn('Cámara en negro tras girar: se reinicia');
    await Camera.start(v, { uhd: true });
    _stream = v.srcObject;
  }

  // Algunos Chrome rechazan el bloqueo si llega justo al entrar en pantalla completa: se reintenta
  async function _lockLandscape(fs) {
    try { await fs; } catch {}
    let err = null;
    for (const espera of [0, 300, 1000]) {
      if (espera) await new Promise(r => setTimeout(r, espera));
      try { await screen.orientation.lock('landscape'); return true; }
      catch (e) { err = e; }
    }
    Logger.warn('No se pudo girar la pantalla:', err && (err.name + ' ' + err.message));
    Toast.show(`No se pudo girar la pantalla (${err ? err.name : 'sin soporte'}). Activa el giro automático del móvil y ponlo en horizontal.`, 'warning', 6000);
    return false;
  }
  function _unlockOrientation() {
    try { screen.orientation.lock('portrait-primary').catch(() => {}); } catch {}
    try { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); } catch {}
  }

  // Al salir de la pantalla: cámara, GPS y Wake Lock fuera
  function _close() {
    _unlockOrientation();
    document.body.classList.remove('rec-open');
    if (_watchId !== null) { navigator.geolocation.clearWatch(_watchId); _watchId = null; }
    Camera.stop();
    _stream = null;
    App.recordActive = false;
    _releaseWakeLock();
  }

  // El GPS arranca al abrir la pantalla, antes de grabar, para tener posición desde el segundo 0
  function _startGps() {
    _lastFix = null;
    _setTxt('record-gps', 'Buscando GPS…');
    if (!navigator.geolocation) { _setTxt('record-gps', 'GPS no disponible'); return; }
    _watchId = navigator.geolocation.watchPosition(pos => {
      _lastFix = { pos, arrival: Date.now() };
      if (recording() && _t0) _gps.push(RouteLog.gpsSample(pos, _t0, _lastFix.arrival));
      const acc = Math.round(pos.coords.accuracy || 0);
      _setTxt('record-gps', recording() ? `GPS ±${acc} m · ${_gps.length} posiciones` : `GPS listo ±${acc} m`);
    }, err => {
      _setTxt('record-gps', `Sin GPS: ${err.message}`);
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  }

  // Resolución y bitrate que se van a usar (según lo que da la cámara)
  function _quality() {
    const st = (_stream && _stream.getVideoTracks()[0]?.getSettings()) || {};
    const w = st.width || 0, h = st.height || 0;
    const lado = Math.min(w, h);
    const nombre = lado >= 2000 ? '4K' : lado >= 1000 ? '1080p' : lado ? `${lado}p` : '';
    return { w, h, fps: st.frameRate || null, bps: RouteLog.bitrateFor(w, h), nombre };
  }

  async function _showSpace() {
    const { free } = await RouteStore.freeSpace();
    const q = _quality();
    _setTxt('record-space', free
      ? `${q.nombre ? `Graba en ${q.nombre} (${q.w}×${q.h}${q.fps ? ', ' + Math.round(q.fps) + ' fps' : ''}) · ` : ''}Espacio libre: ${RouteLog.formatBytes(free)} · unos ${RouteLog.minutesLeft(free, q.bps)} min de grabación`
      : '');
  }

  function _setIdle() {
    $('btn-record-toggle')?.classList.remove('recording');
    $('btn-record-toggle') && ($('btn-record-toggle').disabled = false);
    _setTxt('record-btn-text', 'GRABAR');
    _setTxt('record-timer', '00:00');
    _setTxt('record-size', '');
  }

  function toggle() {
    if (_stopping) return;
    if (recording()) stop(); else start();
  }

  /* ── Grabar ── */
  async function start() {
    if (!_stream) return;
    const mime = RouteLog.pickMime(t => MediaRecorder.isTypeSupported(t));
    if (!mime) { Toast.show('MediaRecorder no admite ningún formato de vídeo', 'error'); return; }
    const { free } = await RouteStore.freeSpace();
    if (free && free < RouteLog.MIN_FREE) { Toast.show('No queda espacio para grabar. Borra recorridos antiguos.', 'error', 4000); return; }

    const st = _stream.getVideoTracks()[0]?.getSettings() || {};
    const bps = RouteLog.bitrateFor(st.width, st.height);
    const now = new Date();
    _meta = {
      id: RouteLog.routeId(now), inicio: now.getTime(), estado: 'grabando',
      mime, bitrate: bps, ancho: st.width || null, alto: st.height || null,
      fpsCamara: st.frameRate || null, claveMs: RouteLog.KEYFRAME_MS, version: APP_CONFIG.version,
    };
    _gps = []; _eventos = []; _chunks = 0; _t0 = 0; _tick = 0;
    try {
      _writer = await RouteStore.create(_meta);
      // Fotograma clave cada segundo: sin él, Chrome retiene el MP4 en memoria hasta el siguiente
      // clave y los trozos no llegan cada segundo. También abarata buscar en el vídeo después.
      _rec = new MediaRecorder(_stream, { mimeType: mime, videoBitsPerSecond: bps,
                                          videoKeyFrameIntervalDuration: RouteLog.KEYFRAME_MS });
    } catch (e) {
      Toast.show(`No se pudo empezar a grabar: ${e.message}`, 'error', 4000);
      _rec = null;
      return;
    }
    _rec.ondataavailable = ev => {
      if (!ev.data || !ev.data.size) return;
      // Cada SEGMENT_S segundos se cierra el archivo y se abre otro
      const now = performance.now();
      const nuevo = _chunks > 0 && now - _segT >= RouteLog.SEGMENT_S * 1000;
      if (_chunks === 0 || nuevo) _segT = now;
      _chunks++;
      _writer.write(ev.data, nuevo);
    };
    _rec.onstart = ev => {
      // Hora de época del inicio del vídeo (timeStamp del evento, en el reloj de performance)
      _t0 = (ev && ev.timeStamp && performance.timeOrigin) ? performance.timeOrigin + ev.timeStamp : Date.now();
      _meta.t0 = Math.round(_t0);
      // Última posición previa (< 5 s): sirve para situar el principio del vídeo
      if (_lastFix && _t0 - _lastFix.pos.timestamp < 5000) _gps.push(RouteLog.gpsSample(_lastFix.pos, _t0, _lastFix.arrival));
      _setTxt('record-gps', _lastFix ? `GPS ±${Math.round(_lastFix.pos.coords.accuracy || 0)} m · ${_gps.length} posiciones` : 'Grabando sin GPS todavía…');
      $('btn-record-toggle')?.classList.add('recording');
      _setTxt('record-btn-text', 'PARAR');
      _timer = setInterval(_onTick, 1000);
    };
    _rec.onerror = ev => Toast.show(`Error de grabación: ${ev.error?.message || ''}`, 'error');
    _rec.onstop = _finish;
    _rec.start(1000);
  }

  function _onTick() {
    _tick++;
    const s = (Date.now() - _t0) / 1000;
    _setTxt('record-timer', RouteLog.formatDuration(s));
    _setTxt('record-size', RouteLog.formatBytes(_writer.bytes));
    if (_writer.error) { Toast.show('Error al guardar el vídeo. Grabación detenida.', 'error', 4000); stop(); return; }
    if (_tick % 10 === 0) {
      _writer.saveGps(_gpsDoc());
      RouteStore.freeSpace().then(({ free }) => {
        if (free && free < RouteLog.MIN_FREE && recording()) {
          Toast.show('Queda poco espacio: grabación detenida y guardada.', 'warning', 4000);
          stop();
        }
      });
    }
  }

  function _gpsDoc() {
    return { version: 1, id: _meta.id, inicio: new Date(_meta.inicio).toISOString(), t0: _meta.t0,
             mime: _meta.mime, nota: 't = segundos de vídeo; posición del vehículo, no de la señal',
             gps: _gps, eventos: _eventos };
  }

  function stop() {
    if (!recording()) return;
    clearInterval(_timer); _timer = null;
    const btn = $('btn-record-toggle');
    if (btn) btn.disabled = true;
    _setTxt('record-btn-text', 'GUARDANDO…');
    _stopping = new Promise(res => { _rec._done = res; });
    _rec.stop();
  }

  async function _finish() {
    const dur = _t0 ? (Date.now() - _t0) / 1000 : 0;
    const res = await _writer.close();
    Object.assign(_meta, { estado: 'pendiente', duracion: +dur.toFixed(1), bytes: res.bytes,
                           segmentos: res.segments, gps: RouteLog.summarize(_gps), eventos: _eventos.length });
    try {
      await _writer.saveGps(_gpsDoc());
      await _writer.saveMeta(_meta);
    } catch (e) { Logger.error('Guardar recorrido:', e); }
    const done = _rec && _rec._done;
    _rec = null; _writer = null; _t0 = 0;
    _stopping = null;
    if (done) done();
    _setIdle();
    _showSpace();
    if (res.error) Toast.show(`Recorrido guardado con errores: ${res.error.message}`, 'error', 5000);
    else Toast.show(`Recorrido guardado: ${RouteLog.formatDuration(dur)}, ${RouteLog.formatBytes(res.bytes)}`, 'success', 3500);
    // Grabación terminada: de vuelta al inicio, en vertical
    leave();
  }

  // Si la app pasa a segundo plano el GPS puede frenarse: queda apuntado en el registro
  document.addEventListener('visibilitychange', () => {
    if (recording() && _t0) _eventos.push({ t: +((Date.now() - _t0) / 1000).toFixed(1), tipo: document.visibilityState === 'visible' ? 'visible' : 'oculta' });
  });

  /* ── Lista de recorridos ── */
  let _toDelete = null;
  const ESTADOS = { pendiente: 'Pendiente de procesar', grabando: 'Grabando', interrumpido: 'Interrumpido', procesado: 'Procesado' };

  async function openList() {
    Screens.show('routes');
    await renderList();
  }

  async function renderList() {
    const list = $('routes-list');
    if (!list) return;
    if (!RouteStore.available()) { list.innerHTML = '<p class="empty-state">Este navegador no tiene almacenamiento OPFS.</p>'; return; }
    const { free } = await RouteStore.freeSpace();
    _setTxt('routes-space', free ? `Espacio libre: ${RouteLog.formatBytes(free)} (unos ${RouteLog.minutesLeft(free, RouteLog.BITRATE_UHD)} min en 4K)` : '');
    let rows = [];
    try { rows = await RouteStore.list(_meta && recording() ? _meta.id : null); }
    catch (e) { list.innerHTML = `<p class="empty-state">Error leyendo recorridos: ${escapeHtml(e.message)}</p>`; return; }
    if (!rows.length) { list.innerHTML = '<p class="empty-state">No hay recorridos grabados.</p>'; return; }
    list.innerHTML = rows.map(r => {
      const d = r.inicio ? new Date(r.inicio) : null;
      const fecha = d ? `${d.toLocaleDateString('es-ES')} ${d.toLocaleTimeString('es-ES', { timeStyle: 'short' })}` : escapeHtml(r.id);
      const g = r.gps || {};
      const gpsTxt = g.n ? `${g.n} posiciones GPS${g.precision !== null && g.precision !== undefined ? ` · ±${String(g.precision).replace('.', ',')} m` : ''}` : 'sin GPS';
      const dur = r.duracion ? RouteLog.formatDuration(r.duracion) : '—';
      const est = r.estado || 'desconocido';
      const proc = (r.procesado ? ` · ${r.procesado.senales} señales` : '') + (r.enviado ? ' · enviado al PC' : '');
      const env = _sending[r.id];
      return `<div class="route-card" data-id="${escapeHtml(r.id)}">
        <div class="route-head"><strong>${fecha}</strong><span class="route-state route-${escapeHtml(est)}">${escapeHtml(ESTADOS[est] || est)}</span></div>
        <div class="route-meta">${dur} · ${RouteLog.formatBytes(r.bytes || 0)} · ${gpsTxt}${proc}</div>
        <div class="route-actions">
          <button class="btn-primary btn-small" data-act="enviar"${env ? ' disabled' : ''}>${r.enviado ? 'Reenviar al PC' : 'Enviar al PC'}</button>
          <button class="btn-secondary btn-small" data-act="procesar">${est === 'procesado' ? 'Volver a procesar en el móvil' : 'Procesar en el móvil'}</button>
          <button class="btn-secondary btn-small" data-act="video">Descargar vídeo</button>
          <button class="btn-secondary btn-small" data-act="gps">Descargar GPS</button>
          <button class="btn-secondary btn-small btn-danger-text" data-act="borrar">Borrar</button>
        </div>
        <div class="route-send" id="route-send-${escapeHtml(r.id)}">${env ? escapeHtml(env) : ''}</div>
      </div>`;
    }).join('');
    _renderPcLine();
  }

  /* ── Enviar al PC ── */
  const _sending = {};   // id → texto de progreso

  function _renderPcLine() {
    const el = $('routes-pc');
    if (!el) return;
    const c = RouteSender.getConfig();
    el.innerHTML = c ? `PC: <a href="${escapeHtml(c.url)}#t=${encodeURIComponent(c.token)}" target="_blank" rel="noopener">ver resultados</a> · <button class="link-btn" id="btn-routes-pc">cambiar</button>`
                     : `<button class="link-btn" id="btn-routes-pc">Conectar con el PC</button>`;
    $('btn-routes-pc')?.addEventListener('click', _askPc);
  }

  let _afterPc = null;
  function _askPc(then) {
    _afterPc = typeof then === 'function' ? then : null;
    const c = RouteSender.getConfig();
    $('route-pc-link').value = c ? `${c.url}#t=${c.token}` : '';
    _setTxt('route-pc-msg', '');
    _show('modal-route-pc');
  }

  async function _savePc() {
    const cfg = RouteSender.parseLink($('route-pc-link').value);
    if (!cfg) { _setTxt('route-pc-msg', 'Ese enlace no vale: pega el enlace completo del PC, el que acaba en #t=…'); return; }
    _setTxt('route-pc-msg', 'Comprobando…');
    try { await RouteSender.check(cfg); }
    catch (e) { _setTxt('route-pc-msg', `No responde: ${e.message}`); return; }
    RouteSender.setConfig(cfg);
    _hide('modal-route-pc');
    Toast.show('App conectada con el PC', 'success');
    _renderPcLine();
    const next = _afterPc; _afterPc = null;
    if (next) next();
  }

  function _setSendTxt(id, txt) {
    _sending[id] = txt;
    const el = $('route-send-' + id);
    if (el) el.textContent = txt;
  }

  async function _send(id) {
    if (_sending[id]) return;
    if (!RouteSender.getConfig()) { _askPc(() => _send(id)); return; }
    _setSendTxt(id, 'Preparando…');
    renderList();
    const own = !App.recordActive;   // mantener la pantalla encendida mientras se envía
    if (own) { App.recordActive = true; try { await _acquireWakeLock(); } catch {} }
    const t0 = performance.now();
    try {
      const res = await RouteSender.send(id, {
        onProgress: ({ enviados, total }) => {
          const s = (performance.now() - t0) / 1000;
          const vel = s > 2 ? enviados / s : 0;
          const quedan = vel ? Math.ceil((total - enviados) / vel / 60) : null;
          _setSendTxt(id, `Enviando ${RouteLog.formatBytes(enviados)} de ${RouteLog.formatBytes(total)} (${Math.floor(100 * enviados / total)} %)` +
                          (quedan ? ` · quedan unos ${quedan} min` : '') + ' · no cierres la app');
        },
        ctl: { onRetry: n => _setSendTxt(id, `Sin conexión, reintentando (${n})…`) },
      });
      try { await RouteStore.updateMeta(id, { enviado: { fecha: new Date().toISOString(), pc: new URL(res.panel).host, bytes: res.total } }); } catch {}
      delete _sending[id];
      Toast.show(res.conGps ? 'Enviado. El PC lo procesa ahora: mira los resultados en su página' : 'Enviado sin GPS: las señales no tendrán posición', res.conGps ? 'success' : 'warning');
    } catch (e) {
      delete _sending[id];
      Toast.show(`No se pudo enviar: ${e.message}. Vuelve a pulsar «Enviar al PC» para seguir donde se quedó`, 'error');
    } finally {
      if (own) { App.recordActive = false; if (!App.videoActive) _releaseWakeLock(); }
      renderList();
    }
  }

  function _download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }

  async function _onListClick(ev) {
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('.route-card')?.dataset.id;
    if (!id) return;
    try {
      if (btn.dataset.act === 'procesar') {
        processRoute(id);
      } else if (btn.dataset.act === 'enviar') {
        if (_meta && recording() && _meta.id === id) { Toast.show('Ese recorrido se está grabando', 'warning'); return; }
        _send(id);
      } else if (btn.dataset.act === 'video') {
        const blob = await RouteStore.getVideo(id);
        if (!blob.size) { Toast.show('Este recorrido no tiene vídeo guardado', 'warning'); return; }
        _download(blob, `recorrido_${id}.${blob.type.includes('webm') ? 'webm' : 'mp4'}`);
      } else if (btn.dataset.act === 'gps') {
        const doc = await RouteStore.getGps(id);
        if (!doc) { Toast.show('Este recorrido no tiene registro GPS', 'warning'); return; }
        _download(new Blob([JSON.stringify(doc, null, 1)], { type: 'application/json' }), `recorrido_${id}_gps.json`);
      } else if (btn.dataset.act === 'borrar') {
        if (_meta && recording() && _meta.id === id) { Toast.show('Ese recorrido se está grabando', 'warning'); return; }
        _toDelete = id;
        _setTxt('route-delete-text', `Se borrarán el vídeo y el GPS del recorrido ${id}. No se puede deshacer.`);
        _show('modal-route-delete');
      }
    } catch (e) { Toast.show(`Error: ${e.message}`, 'error'); }
  }

  async function _confirmDelete() {
    _hide('modal-route-delete');
    if (!_toDelete) return;
    try { await RouteStore.remove(_toDelete); Toast.show('Recorrido borrado', 'success'); }
    catch (e) { Toast.show(`No se pudo borrar: ${e.message}`, 'error'); }
    _toDelete = null;
    renderList();
  }


  /* ── Procesar un recorrido ── */
  let _ctl = null;

  async function processRoute(id) {
    if (_ctl) return;
    if (!App.aiReady || !Detector.hasFastDetector()) { Toast.show('La IA aún no está cargada. Espera unos segundos.', 'warning'); return; }
    let meta, blob, gdoc;
    try {
      meta = (await RouteStore.getMeta(id)) || { id };
      blob = await RouteStore.getVideo(id);
      gdoc = await RouteStore.getGps(id);
    } catch (e) { Toast.show(`No se pudo abrir el recorrido: ${e.message}`, 'error'); return; }
    if (!blob.size) { Toast.show('Este recorrido no tiene vídeo', 'warning'); return; }

    _ctl = { paused: false, cancelled: false };
    const ctl = _ctl;
    Screens.show('process');
    const d = meta.inicio ? new Date(meta.inicio) : null;
    _setTxt('process-title', d ? `Recorrido del ${d.toLocaleDateString('es-ES')} a las ${d.toLocaleTimeString('es-ES', { timeStyle: 'short' })}` : id);
    _setTxt('process-status', 'Abriendo el vídeo…');
    _setTxt('btn-process-pause', 'Pausar');
    $('process-progress').style.width = '0%';
    App.recordActive = true;   // mantener la pantalla encendida
    _acquireWakeLock();
    Screens.setBackGuard(() => { if (_ctl) { Toast.show('Pulsa Cancelar para salir', 'warning'); return true; } return false; });

    const cv = $('process-canvas');
    const onFrame = (dets, W, H) => {
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
      const c = cv.getContext('2d');
      c.clearRect(0, 0, W, H);
      c.lineWidth = Math.max(3, W / 200); c.strokeStyle = '#f5c518';
      for (const x of dets) c.strokeRect(...x.bbox);
    };
    const onProgress = p => {
      const pct = p.dur ? Math.min(100, 100 * p.t / p.dur) : 0;
      $('process-progress').style.width = `${pct.toFixed(1)}%`;
      const left = p.t > 1 ? p.wallS * (p.dur - p.t) / p.t : null;
      _setTxt('process-status', `${RouteLog.formatDuration(p.t)} de ${RouteLog.formatDuration(p.dur)} · ${p.signs} posibles señales` +
        (left !== null ? ` · quedan unos ${Math.max(1, Math.round(left / 60))} min` : ''));
    };
    const onIdentify = (done, n) => {
      _setTxt('process-status', `Identificando señal ${Math.min(done + 1, n)} de ${n}…`);
      $('process-progress').style.width = `${Math.round(100 * done / Math.max(1, n))}%`;
    };

    let res = null;
    try {
      res = await RouteProcessor.run({ video: $('process-video'), blob, gps: (gdoc && gdoc.gps) || [], ctl, onProgress, onFrame, onIdentify });
    } catch (e) {
      Logger.error('Procesar:', e);
      Toast.show(`Error al procesar: ${e.message}`, 'error', 5000);
    }
    _ctl = null;
    App.recordActive = false;
    _releaseWakeLock();
    Screens.setBackGuard(null);
    cv.getContext('2d').clearRect(0, 0, cv.width, cv.height);

    if (!res || res.stats.cancelled) { Screens.show('routes', false); renderList(); return; }
    const st = res.stats;
    Logger.info(`Procesado ${id}: ${st.samples} análisis, ${Math.round(st.msPerSample)} ms cada uno, ${st.tiles} teselas, ${(st.wallS / 60).toFixed(1)} min + identificación ${Math.round(st.idS)} s`);
    try {
      await RouteStore.updateMeta(id, { estado: 'procesado', procesado: {
        fecha: Date.now(), senales: res.signs.length, luces: st.lights || 0, version: APP_CONFIG.version,
        minutos: +((st.wallS + (st.idS || 0)) / 60).toFixed(1), analisis: st.samples, msPorAnalisis: Math.round(st.msPerSample) } });
    } catch (e) { Logger.warn('updateMeta:', e); }

    if (!res.signs.length) {
      Toast.show('No se ha detectado ninguna señal en este recorrido', 'info', 4000);
      Screens.show('routes', false); renderList();
      return;
    }
    const dets = res.signs.map(s => ({
      id: s.id, signType: s.signType, category: s.category, confidence: s.confidence,
      bbox: s.bbox, sourceW: s.sourceW, sourceH: s.sourceH, classId: s.classId, label: s.label,
      codigo: s.codigo, valor: s.valor, etiqueta: s.etiqueta, modelLabel: s.modelLabel, revisar: s.revisar,
      dominantColor: s.color, color: s.color, isHorizontal: s.isHorizontal, crop: s.crop,
      qualityScore: s.qualityScore, timesDetected: s.timesDetected,
      // Hora real del mejor fotograma y posición aproximada del vehículo en ese instante
      ts: (meta.t0 || meta.inicio || Date.now()) + Math.round(s.tVideo * 1000),
      gps: s.gps, recorrido: id, tVideo: +s.tVideo.toFixed(2),
    }));
    Toast.show(`${dets.length} señales para revisar` + (st.lights ? ` (${st.lights} luces de coche o semáforo descartadas)` : ''), 'info', 5000);
    const snap = dets[0].crop || document.createElement('canvas');
    try { EvaluationUI.startSession(dets, snap, 'video'); }
    catch (e) { Toast.show(`No se pudo abrir la evaluación: ${e.message}`, 'error', 5000); Screens.show('routes', false); renderList(); }
  }

  function _togglePause() {
    if (!_ctl) return;
    _ctl.paused = !_ctl.paused;
    _setTxt('btn-process-pause', _ctl.paused ? 'Seguir' : 'Pausar');
    if (_ctl.paused) _setTxt('process-status', 'En pausa');
  }
  function _cancel() {
    if (_ctl) { _ctl.cancelled = true; _ctl.paused = false; _setTxt('process-status', 'Cancelando…'); }
    else { Screens.show('routes', false); renderList(); }
  }

  function bind() {
    $('btn-mode-record')?.addEventListener('click', open);
    $('btn-home-routes')?.addEventListener('click', openList);
    $('btn-record-back')?.addEventListener('click', leave);
    $('btn-record-toggle')?.addEventListener('click', toggle);
    $('btn-record-routes')?.addEventListener('click', () => {
      if (recording() || _stopping) { Toast.show('Pulsa PARAR antes de salir', 'warning'); return; }
      openList();
    });
    $('btn-routes-back')?.addEventListener('click', () => Screens.back());
    $('routes-list')?.addEventListener('click', _onListClick);
    $('btn-route-delete-cancel')?.addEventListener('click', () => { _toDelete = null; _hide('modal-route-delete'); });
    $('btn-route-delete-ok')?.addEventListener('click', _confirmDelete);
    $('btn-process-pause')?.addEventListener('click', _togglePause);
    $('btn-process-cancel')?.addEventListener('click', _cancel);
    $('btn-process-back')?.addEventListener('click', _cancel);
    $('btn-route-pc-cancel')?.addEventListener('click', () => { _afterPc = null; _hide('modal-route-pc'); });
    $('btn-route-pc-ok')?.addEventListener('click', _savePc);
    // Enlace «Conectar la app» de la página del PC: …/#motor=<pc>&t=<clave>
    try { if (RouteSender.importFromLocation()) setTimeout(() => Toast.show('App conectada con el PC', 'success'), 500); } catch {}
  }

  return { bind, open, openList, renderList, processRoute, isRecording: recording };
})();
