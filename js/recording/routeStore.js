'use strict';
/* Recorridos en el almacenamiento privado del navegador (OPFS).
   recorridos/<id>/meta.json   datos del recorrido y estado
   recorridos/<id>/gps.json    registro GPS (se reescribe cada pocos segundos)
   recorridos/<id>/video-0000.mp4, video-0001.mp4…  trozos del vídeo en orden.
   Un archivo de OPFS solo queda guardado al cerrarlo, por eso el vídeo va en trozos
   de 30 s: si la app se cierra a mitad, se pierde como mucho el último trozo.
   Los trozos unidos en orden forman el vídeo completo. */
const RouteStore = (() => {
  const ROOT = 'recorridos';

  async function _root() {
    const opfs = await navigator.storage.getDirectory();
    return opfs.getDirectoryHandle(ROOT, { create: true });
  }
  async function _dir(id, create = false) {
    return (await _root()).getDirectoryHandle(id, { create });
  }
  async function _writeText(dir, name, text) {
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(text);
    await w.close();
  }
  async function _readJson(dir, name) {
    try {
      const f = await (await dir.getFileHandle(name)).getFile();
      return JSON.parse(await f.text());
    } catch { return null; }
  }
  async function _segments(dir) {
    const out = [];
    for await (const [name, h] of dir.entries()) {
      if (h.kind === 'file' && RouteLog.isSegment(name)) out.push(name);
    }
    return out.sort();
  }

  function available() {
    return !!(navigator.storage && navigator.storage.getDirectory);
  }

  // Espacio libre según el navegador (cuota - uso)
  async function freeSpace() {
    try {
      const e = await navigator.storage.estimate();
      return { free: Math.max(0, (e.quota || 0) - (e.usage || 0)), used: e.usage || 0, quota: e.quota || 0 };
    } catch { return { free: 0, used: 0, quota: 0 }; }
  }

  // Abre un recorrido nuevo para escribir. Devuelve un escritor con cola propia.
  async function create(meta) {
    const dir = await _dir(meta.id, true);
    await _writeText(dir, 'meta.json', JSON.stringify(meta));
    const ext = RouteLog.extFor(meta.mime);
    let seg = -1, writable = null, queue = Promise.resolve(), bytes = 0, error = null;

    const enqueue = fn => { queue = queue.then(fn).catch(e => { error = e; Logger.error('RouteStore:', e); }); return queue; };
    const openNext = async () => {
      if (writable) await writable.close();
      seg++;
      const fh = await dir.getFileHandle(RouteLog.segmentName(seg, ext), { create: true });
      writable = await fh.createWritable();
    };

    return {
      // Añade un trozo de vídeo; newSegment cierra el trozo actual y abre otro antes
      write(blob, newSegment) {
        return enqueue(async () => {
          if (!writable || newSegment) await openNext();
          await writable.write(blob);
          bytes += blob.size;
        });
      },
      saveGps(log) { return enqueue(() => _writeText(dir, 'gps.json', JSON.stringify(log))); },
      saveMeta(m) { return enqueue(() => _writeText(dir, 'meta.json', JSON.stringify(m))); },
      async close() {
        await enqueue(async () => { if (writable) { await writable.close(); writable = null; } });
        return { bytes, segments: seg + 1, error };
      },
      get bytes() { return bytes; },
      get error() { return error; },
    };
  }

  // Lista de recorridos, el más reciente primero. Un recorrido que quedó en
  // "grabando" y no es el actual se marca como interrumpido.
  async function list(currentId = null) {
    const root = await _root();
    const out = [];
    for await (const [id, h] of root.entries()) {
      if (h.kind !== 'directory') continue;
      const meta = (await _readJson(h, 'meta.json')) || { id, estado: 'desconocido' };
      meta.id = id;
      if (meta.estado === 'grabando' && id !== currentId) {
        meta.estado = 'interrumpido';
        let bytes = 0;
        for (const s of await _segments(h)) bytes += (await (await h.getFileHandle(s)).getFile()).size;
        meta.bytes = bytes;
        const gps = await _readJson(h, 'gps.json');
        if (gps && gps.gps) meta.gps = RouteLog.summarize(gps.gps);
      }
      out.push(meta);
    }
    return out.sort((a, b) => (b.inicio || 0) - (a.inicio || 0));
  }

  // Vídeo completo como Blob (une los trozos sin copiarlos en memoria)
  async function getVideo(id) {
    const dir = await _dir(id);
    const meta = (await _readJson(dir, 'meta.json')) || {};
    const parts = [];
    for (const s of await _segments(dir)) parts.push(await (await dir.getFileHandle(s)).getFile());
    return new Blob(parts, { type: (meta.mime || 'video/mp4').split(';')[0] });
  }
  async function getGps(id) {
    return _readJson(await _dir(id), 'gps.json');
  }
  // Cambia campos de meta.json (p. ej. estado 'procesado' y resumen del procesado)
  async function updateMeta(id, patch) {
    const dir = await _dir(id);
    const meta = Object.assign((await _readJson(dir, 'meta.json')) || { id }, patch);
    await _writeText(dir, 'meta.json', JSON.stringify(meta));
    return meta;
  }
  async function getMeta(id) {
    return _readJson(await _dir(id), 'meta.json');
  }
  async function remove(id) {
    await (await _root()).removeEntry(id, { recursive: true });
  }

  return { available, freeSpace, create, list, getVideo, getGps, getMeta, updateMeta, remove };
})();
