#!/usr/bin/env node
'use strict';
/* Pasa el segundo filtro (filtro.js) a recorridos ya procesados, a partir de los recortes guardados,
   sin volver a procesar el vídeo.
     node aplicar-filtro.js <carpeta de datos> <id> [<id>…]
   Solo añade pSenal y apartada a cada señal de resultados.json y el recuento a estado.json. No cambia
   «procesado», así que las revisiones siguen valiendo. Antes guarda resultados-sin-filtro.json al lado. */
const fs = require('fs');
const path = require('path');
const Filtro = require('./filtro');

function escribir(f, txt) { fs.writeFileSync(f + '.tmp', txt); JSON.parse(fs.readFileSync(f + '.tmp', 'utf8')); fs.renameSync(f + '.tmp', f); }

async function aplicar(datos, id) {
  const dir = path.join(datos, 'resultados', id), fr = path.join(dir, 'resultados.json'), fe = path.join(datos, 'recorridos', id, 'estado.json');
  const estado = JSON.parse(fs.readFileSync(fe, 'utf8'));
  if (estado.estado !== 'procesado') throw new Error(`${id}: está «${estado.estado}», no se toca`);
  const r = JSON.parse(fs.readFileSync(fr, 'utf8')), avisos = [];
  const st = await Filtro.marcar(r.senales, { salida: dir, hilos: 4, log: (n, m) => avisos.push(m) });
  if (st.error || avisos.length) throw new Error(`${id}: ${avisos.join(' | ')}; no se ha guardado nada`);
  const copia = path.join(dir, 'resultados-sin-filtro.json');
  if (!fs.existsSync(copia)) fs.copyFileSync(fr, copia, fs.constants.COPYFILE_EXCL);
  r.stats = Object.assign({}, r.stats, { filtro: Object.assign(st, { aplicadoDespues: new Date().toISOString() }) });
  escribir(fr, JSON.stringify(r, null, 1));
  estado.resumen = Object.assign({}, estado.resumen, { apartadas: st.apartadas });
  escribir(fe, JSON.stringify(estado, null, 1));
  return { id, senales: r.senales.length, apartadas: st.apartadas };
}

if (require.main === module) (async () => {
  const [datos, ...ids] = process.argv.slice(2);
  if (!datos || !ids.length) { console.log('Uso: node aplicar-filtro.js <carpeta de datos> <id> [<id>…]'); process.exit(1); }
  for (const id of ids) {
    try { console.log(JSON.stringify(await aplicar(datos, id))); }
    catch (e) { console.error('Error:', e.message); process.exitCode = 1; }
  }
})();

module.exports = { aplicar };
