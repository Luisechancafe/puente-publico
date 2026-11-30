#!/usr/bin/env node
// Vigilante del Puente: avisa al móvil por ntfy (si pones su dirección). Es un proceso aparte: no toca al puente ni a sus sesiones.
// Sin dependencias. `node vigilante.mjs --prueba` manda un aviso de prueba y sale.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const HOME = os.homedir();
const ESTADO = process.env.PUENTE_ESTADO || path.join(HOME, '.local/state/puente');
const PROYECTOS_CLAUDE = process.env.VIGILANTE_PROYECTOS || path.join(HOME, '.claude/projects');
const DIR_CONFIG = process.env.PUENTE_CONFIG || path.join(HOME, '.config/puente');
// Dirección de ntfy: variable PUENTE_NTFY, o «avisos_ntfy» en config.json. Sin ella no se manda nada a ntfy.
function direccionNtfy() {
  if (process.env.PUENTE_NTFY) return process.env.PUENTE_NTFY;
  try { const d = JSON.parse(fs.readFileSync(path.join(DIR_CONFIG, 'config.json'), 'utf8')).avisos_ntfy; return typeof d === 'string' && d.startsWith('http') ? d : ''; } catch { return ''; }
}
const NTFY = direccionNtfy();
let avisadoSinNtfy = false;
const SIN_LATIDO_MS = 5 * 60e3;
const SIN_SENALES_MS = 20 * 60e3;
const CADA_MS = 30e3;

const AVISOS = {
  hecho: (s) => ({ title: `Terminado: ${s}`, message: 'Ya puedes preguntarle a Claude cómo ha ido.', priority: 3 }),
  duda: (s) => ({ title: `Pregunta: ${s}`, message: 'Necesita tu respuesta.', priority: 4 }),
  fallo: (s) => ({ title: `Falló: ${s}`, message: 'Revísalo con Claude.', priority: 4 }),
  tope: (s, extra) => ({ title: `Cerca del tope: ${s}`, message: extra || 'Ha gastado casi todo su tope de dólares.', priority: 4 }),
};

export function leerLinea(l) {
  const m = /^\S+ (hecho|duda|fallo|tope) (enc_\S+) (.+)$/.exec(l);
  if (!m) return null;
  const [, estado, id, resto] = m;
  const [sesion, extra] = estado === 'tope' ? resto.split(' · ') : [resto, null];
  return sesion === 'Avisos' ? null : { estado, id, sesion, extra };
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

// JSON y no cabeceras: así las tildes del título viajan bien. Reintenta si no hay red.
export async function enviar(aviso, url = NTFY) {
  if (!url) {
    if (!avisadoSinNtfy) { avisadoSinNtfy = true; log('No hay dirección de ntfy (avisos_ntfy en config.json o variable PUENTE_NTFY): no se manda ningún aviso al móvil.'); }
    return;
  }
  const u = new URL(url);
  for (let i = 1; i <= 4; i++) {
    try {
      const r = await fetch(u.origin, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ topic: u.pathname.slice(1), ...aviso }), signal: AbortSignal.timeout(20000),
      });
      if (r.ok) return log('aviso enviado:', aviso.title);
      log(`ntfy respondió ${r.status} (intento ${i}):`, aviso.title);
    } catch (e) { log(`no pude llegar a ntfy (intento ${i}):`, e.message); }
    await new Promise((ok) => setTimeout(ok, 5000 * i));
  }
  log('AVISO PERDIDO:', aviso.title);
}

const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

// Última vez que la sesión escribió en su registro de Claude Code (en cualquier carpeta de proyecto).
function ultimaActividad(sessionId) {
  let t = 0;
  try { for (const d of fs.readdirSync(PROYECTOS_CLAUDE)) t = Math.max(t, mtime(path.join(PROYECTOS_CLAUDE, d, `${sessionId}.jsonl`))); } catch {}
  return t;
}

const pidVivo = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const puenteCorre = () => new Promise((ok) => execFile('ps', ['-axo', 'command'], (err, out) => ok(!err && /node .*mac\/puente\.mjs/.test(out))));

export function bloqueados(ahora = Date.now()) {
  const dir = path.join(ESTADO, 'bloqueos');
  const fuera = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      let b; try { b = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      if (!b?.encargo || !pidVivo(b.pid)) continue;
      const ultima = Math.max(ultimaActividad(f.replace(/\.json$/, '')), Date.parse(b.desde) || 0);
      if (ahora - ultima > SIN_SENALES_MS) fuera.push({ id: b.encargo, sesion: b.sesion, minutos: Math.round((ahora - ultima) / 60e3) });
    }
  } catch {}
  return fuera;
}

async function vigilarLoQueNoAvisaSolo(est) {
  const latido = mtime(path.join(ESTADO, 'latido'));
  // Sin fichero de latido (puente antiguo): basta con que el proceso exista.
  const caido = latido ? Date.now() - latido > SIN_LATIDO_MS : !(await puenteCorre());
  if (caido && !est.puenteCaido) await enviar({ title: 'El Puente no responde', message: 'Lleva más de 5 minutos parado. Dímelo en Claude y lo miro.', priority: 4 });
  if (!caido && est.puenteCaido) await enviar({ title: 'El Puente vuelve a funcionar', message: 'Ya responde otra vez.', priority: 3 });
  est.puenteCaido = caido;
  const ahora = new Set();
  for (const b of bloqueados()) {
    ahora.add(b.id);
    if (est.sinSenales.has(b.id)) continue;
    est.sinSenales.add(b.id);
    await enviar({ title: `Parado: ${b.sesion}`, message: `Lleva ${b.minutos} min sin dar señales. Puede estar bloqueado.`, priority: 4 });
  }
  for (const id of est.sinSenales) if (!ahora.has(id)) est.sinSenales.delete(id);
}

function seguirRegistro(fichero) {
  let pos = fs.existsSync(fichero) ? fs.statSync(fichero).size : 0; // como tail -n0: solo lo nuevo
  let resto = '';
  const vistos = new Set();
  setInterval(() => {
    let tam; try { tam = fs.statSync(fichero).size; } catch { return; }
    if (tam < pos) pos = 0; // el registro se recortó
    if (tam === pos) return;
    const fd = fs.openSync(fichero, 'r');
    const buf = Buffer.alloc(tam - pos);
    fs.readSync(fd, buf, 0, buf.length, pos);
    fs.closeSync(fd);
    pos = tam;
    const lineas = (resto + buf.toString('utf8')).split('\n');
    resto = lineas.pop();
    for (const l of lineas) {
      const a = leerLinea(l);
      if (!a || vistos.has(`${a.estado}${a.id}`)) continue;
      vistos.add(`${a.estado}${a.id}`);
      enviar(AVISOS[a.estado](a.sesion, a.extra));
    }
  }, 2000);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv.includes('--prueba')) {
    await enviar({ title: 'Avisos del Puente', message: 'Funciona. Te avisaré cuando termine cada sesión.', priority: 3 });
    process.exit(0);
  }
  log('vigilante en marcha');
  seguirRegistro(path.join(ESTADO, 'puente.log'));
  const est = { puenteCaido: false, sinSenales: new Set() };
  for (;;) {
    try { await vigilarLoQueNoAvisaSolo(est); } catch (e) { log('vuelta fallida', e.message); }
    await new Promise((ok) => setTimeout(ok, CADA_MS));
  }
}
