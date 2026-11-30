#!/usr/bin/env node
// Deshace un cambio de fichero hecho por una sesión del Puente: vuelve a poner el fichero como estaba antes.
// Lo de ahora no se borra: va a la Papelera del Mac.
//   node mac/deshacer.mjs --lista [cuántos]   los últimos cambios que se pueden deshacer
//   node mac/deshacer.mjs <id>                deshace ese cambio (el id sale en la lista y en el diario, campo «deshacer»)
// Solo sirve para ficheros. Lo que sale del Mac (un push, un mensaje, un envío a un servicio) no se puede deshacer:
// en el diario va marcado con «sin_vuelta».
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dirCopias = () => path.join(process.env.PUENTE_ESTADO || path.join(os.homedir(), '.local/state/puente'), 'copias');

export function listar(n = 20) {
  let ids = [];
  try { ids = fs.readdirSync(dirCopias()).sort().reverse(); } catch {}
  const lista = [];
  for (const id of ids) {
    try { lista.push(JSON.parse(fs.readFileSync(path.join(dirCopias(), id, 'meta.json'), 'utf8'))); } catch {}
    if (lista.length >= n) break;
  }
  return lista;
}

/** A la Papelera (o, si no hay, a una carpeta «papelera» junto a las copias), sin pisar nada. Devuelve dónde quedó. */
function aLaPapelera(ruta, id, papelera) {
  const dir = papelera ?? (fs.existsSync(path.join(os.homedir(), '.Trash')) ? path.join(os.homedir(), '.Trash') : path.join(dirCopias(), '..', 'papelera'));
  fs.mkdirSync(dir, { recursive: true });
  const destino = path.join(dir, `${path.basename(ruta)} (puente ${id})`);
  try { fs.renameSync(ruta, destino); } catch (e) {
    if (e.code !== 'EXDEV') throw e; // otra unidad (p. ej. Drive): copiar y quitar el original
    fs.copyFileSync(ruta, destino); fs.rmSync(ruta);
  }
  return destino;
}

/** Deshace el cambio `id`. Devuelve { ruta, papelera, restaurado } o lanza un error con una frase que se entiende. */
export function deshacer(id, { papelera } = {}) {
  if (!/^[\w-]{6,40}$/.test(id ?? '')) throw new Error('Ese id no es válido. Mira los que hay con: node mac/deshacer.mjs --lista');
  const dir = path.join(dirCopias(), id);
  let meta;
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { throw new Error(`No hay ninguna copia con el id ${id}.`); }
  if (meta.deshecho) throw new Error(`Ese cambio ya se deshizo el ${meta.deshecho}.`);
  if (meta.existia && !meta.guardada) throw new Error('De ese fichero no se guardó copia (era demasiado grande).');
  const enPapelera = fs.existsSync(meta.ruta) ? aLaPapelera(meta.ruta, id, papelera) : null;
  if (meta.existia) { fs.mkdirSync(path.dirname(meta.ruta), { recursive: true }); fs.copyFileSync(path.join(dir, 'antes'), meta.ruta); }
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...meta, deshecho: new Date().toISOString() }), { mode: 0o600 });
  return { ruta: meta.ruta, papelera: enPapelera, restaurado: meta.existia };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [arg, n] = process.argv.slice(2);
  if (!arg || arg === '--lista') {
    const lista = listar(Number(n) || 20);
    if (!lista.length) console.log('No hay cambios guardados que deshacer.');
    for (const m of lista) console.log(`${m.id}  ${m.fecha.slice(0, 16).replace('T', ' ')}  ${m.sesion}  ${m.existia ? 'cambió' : 'creó'}  ${m.ruta}${m.deshecho ? '  (ya deshecho)' : ''}`);
    if (lista.length) console.log('\nPara deshacer uno: node mac/deshacer.mjs <id>');
  } else {
    try {
      const r = deshacer(arg);
      console.log(r.restaurado ? `Hecho: ${r.ruta} vuelve a estar como antes.` : `Hecho: ${r.ruta} ya no está (antes no existía).`);
      if (r.papelera) console.log(`Lo que había ahora está en la Papelera: ${r.papelera}`);
    } catch (e) { console.error(e.message); process.exit(1); }
  }
}
