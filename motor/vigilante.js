#!/usr/bin/env node
'use strict';
/* Arranca servidor.js y lo vigila: si deja de responder (3 comprobaciones seguidas sin contestar
   a /salud, una por minuto), lo cierra, con el proceso que esté procesando, y lo vuelve a arrancar.
   Si el servidor se cierra solo, también lo vuelve a arrancar. Solo empieza a vigilar después de la
   primera respuesta, porque al encender el PC el servidor espera al NAS antes de abrir el puerto.
   Uso: node vigilante.js [mismos argumentos que servidor.js]  (p. ej. --datos \\synologyNAS\API\RoadSign) */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const argv = process.argv.slice(2);
let config = {};
try { config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch {}
const i = argv.indexOf('--puerto');
const PUERTO = Number(i >= 0 ? argv[i + 1] : config.puerto || 8787);
const CADA_MS = Number(process.env.VIGILANTE_MS) || 60000;
const FALLOS_MAX = 3;

const log = (...a) => console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), '[vigilante]', ...a);
let hijo = null, fallos = 0, vivo = false, parando = false;

function arrancar() {
  fallos = 0; vivo = false;
  hijo = spawn(process.execPath, [path.join(__dirname, 'servidor.js'), ...argv], { cwd: __dirname, stdio: 'inherit' });
  log('servidor arrancado, pid', hijo.pid);
  hijo.on('exit', (code, sig) => {
    const era = hijo; hijo = null;
    if (parando) return;
    // Código 0 = el puerto ya estaba ocupado por otro servidor: no se insiste
    if (code === 0 && !era.reiniciado) { log('el servidor se ha cerrado sin error (¿otro servidor en el puerto?); salgo'); process.exit(0); }
    log(`servidor cerrado (código ${code}${sig ? ', ' + sig : ''}); lo arranco otra vez en 5 s`);
    setTimeout(arrancar, 5000);
  });
}

// Cierra el servidor y todo lo que haya lanzado (el proceso de un recorrido)
function matar(p) {
  p.reiniciado = true;
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(p.pid), '/T', '/F'], () => {});
  else { try { process.kill(p.pid, 'SIGKILL'); } catch {} }
}

function comprobar() {
  if (!hijo) return;
  const req = http.get({ host: '127.0.0.1', port: PUERTO, path: '/salud', timeout: 20000 }, r => {
    r.resume();
    if (r.statusCode === 200) { if (!vivo) log('el servidor responde'); vivo = true; fallos = 0; }
    else fallo('HTTP ' + r.statusCode);
  });
  req.on('timeout', () => { req.destroy(new Error('sin respuesta en 20 s')); });
  req.on('error', e => fallo(e.code || e.message));
}
function fallo(motivo) {
  if (!vivo || !hijo) return;          // aún esperando al NAS
  fallos++;
  log(`no responde (${motivo}), ${fallos} de ${FALLOS_MAX}`);
  if (fallos >= FALLOS_MAX) { log('lo reinicio'); vivo = false; matar(hijo); }
}

process.on('SIGINT', () => { parando = true; if (hijo) matar(hijo); process.exit(0); });
process.on('SIGTERM', () => { parando = true; if (hijo) matar(hijo); process.exit(0); });
arrancar();
setInterval(comprobar, CADA_MS);
setTimeout(comprobar, Math.min(CADA_MS, 15000));
