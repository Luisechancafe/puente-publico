#!/usr/bin/env node
// Programa del Mac: sale a buscar encargos al buzón, comprueba la firma y los entrega a Claude Code.
// Contrato: ../PROTOCOLO.md. Sin dependencias.
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createPublicKey, verify, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CARPETAS_SECRETAS, carpetasExtraDe, esSecreto, raicesDe, rutasDe } from './candado.mjs';
import { APROBACION_MS, FICHERO_HOOK, cerrarEstado, escribirEstado, leerPendiente } from './candado-hook.mjs';
import { Vigia, guardarAviso, avisarDispositivos } from './vigia.mjs';
import { leerEvento, leerPlanUso, guardarLimite, decidirLimite } from './limite.mjs';
import { faltasDeCierre, conFaltas, tieneNotion, reglasCodigo, reglasDe, carpetaInformes } from './reglas-cierre.mjs';
import { problemaDeUrl } from './comprobar-config.mjs';
import { configAislada } from './navegador.mjs';
import { gitSeguro, gitSeguroAsinc, OPC_DIFF } from './git-seguro.mjs';

const HOME = os.homedir();
export const DIR_CONFIG = process.env.PUENTE_CONFIG || path.join(HOME, '.config/puente');
export const DIR_ESTADO = process.env.PUENTE_ESTADO || path.join(HOME, '.local/state/puente');
const DIR_BLOQUEOS = path.join(DIR_ESTADO, 'bloqueos');
const LATIDO = path.join(DIR_ESTADO, 'latido'); // el vigilante avisa si pasan 5 min sin que se toque

const ORDEN = ['id', 'equipo', 'sesion', 'tipo', 'texto', 'contexto', 'modelo', 'esfuerzo', 'nueva', 'creado'];
const TIPOS = ['encargo', 'respuesta', 'modelo'];
const MODELOS = ['opus', 'sonnet', 'haiku', 'fable'];
const ESFUERZOS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MAX_EDAD_MS = 24 * 3600 * 1000;
const MAX_DURACION_MS = 6 * 3600 * 1000;
const MAX_A_LA_VEZ = 8; // sesiones de Claude trabajando a la vez en este Mac
const MAX_SESIONES_BUZON = 100; // el buzón rechaza (HTTP 400) más de 100 sesiones por Mac
const APLAZAR_MS = 60 * 1000; // una sesión que no pudo empezar no se vuelve a pedir en este rato
const PROYECTO_ID = /^[\p{L}\p{N}_-]{1,40}$/u; // como proyectoSchema del buzón
const caducado = (e) => !(Date.now() - Date.parse(e.creado) < MAX_EDAD_MS);

// Las `tope` sesiones con actividad más reciente (las que trabajan ahora, siempre). Sin `actividad` (registros viejos):
// cuenta el orden del archivo, las últimas son las más nuevas. No borra nada: solo decide qué se envía.
export function masRecientes(reg, trabajando = new Set(), tope = MAX_SESIONES_BUZON) {
  const entradas = Object.entries(reg);
  if (entradas.length <= tope) return entradas;
  const clave = ([nombre, s], i) => [trabajando.has(nombre) ? 1 : 0, Date.parse(s?.actividad) || 0, i];
  return entradas.map((e, i) => ({ e, k: clave(e, i) }))
    .sort((a, b) => b.k[0] - a.k[0] || b.k[1] - a.k[1] || b.k[2] - a.k[2])
    .slice(0, tope).map((x) => x.e);
}

// Lo que nunca hace una sesión del puente sin aprobación (fase 1: se deniega y acaba en «duda»).
export const PROHIBIDO = [
  'Bash(gh pr merge:*)', 'Bash(git push --force:*)', 'Bash(git push -f:*)', 'Bash(git push origin main:*)', 'Bash(git push origin master:*)', 'Bash(git push origin HEAD:main:*)',
  'Bash(git branch -D:*)', 'Bash(git reset --hard:*)', 'Bash(rm -rf:*)', 'Bash(rm -r:*)',
  'Bash(vercel --prod:*)', 'Bash(vercel deploy --prod:*)', 'Bash(vercel promote:*)', 'Bash(vercel env:*)',
  'Bash(wrangler deploy:*)', 'Bash(npx wrangler deploy:*)', 'Bash(wrangler secret:*)',
  'Bash(supabase db push:*)', 'Bash(chmod:*)', 'Bash(chown:*)', 'Bash(sudo:*)',
  'Bash(gh repo delete:*)', 'Bash(gh api:*)', 'Bash(gh secret:*)',
  // La config del puente tiene la llave del equipo: una sesión no la lee ni la cambia
  // (una sesión podría mostrarla al leer config.json). shortcut: Bash aún podría leerla; la jaula (sandbox) lo cierra.
  `Read(/${DIR_CONFIG}/**)`, `Edit(/${DIR_CONFIG}/**)`, `Write(/${DIR_CONFIG}/**)`, // «//ruta» = ruta absoluta
  `Read(/${DIR_ESTADO}/**)`, `Edit(/${DIR_ESTADO}/**)`, `Write(/${DIR_ESTADO}/**)`,
  'Bash(security:*)', 'Bash(launchctl:*)',
];

const ESQUEMA = JSON.stringify({
  type: 'object',
  properties: {
    estado: { type: 'string', enum: ['hecho', 'duda', 'fallo'] },
    resumen: { type: 'string' },
    // Comprobación al terminar: lo pedido, punto por punto, y si se hizo.
    puntos: {
      type: 'array',
      items: {
        type: 'object',
        properties: { pedido: { type: 'string' }, hecho: { type: 'boolean' }, nota: { type: 'string' } },
        required: ['pedido', 'hecho'],
      },
    },
    // Ayudantes (subagentes, comandos en segundo plano) que siguen trabajando al rellenar esto.
    ayudantes_en_marcha: { type: 'integer', minimum: 0 },
  },
  required: ['estado', 'resumen', 'puntos'],
});

const REGLAS = `Este encargo llega por el Puente, sin nadie delante.
- Al terminar, rellena el resultado: estado «hecho», «duda» (necesitas que tú decidas algo) o «fallo».
- En «resumen»: qué hiciste, si funcionó y qué tienes que hacer tú. Si es «duda», la pregunta exacta y como mucho dos opciones con tu recomendación.
- No fusiones, no despliegues a producción, no borres datos ni ramas y no cambies permisos: si hace falta, termina en «duda» y explícalo.
- Antes de terminar, repasa el encargo punto por punto (también las skills, maquetas, pruebas y herramientas que pida) y rellena «puntos»: cada cosa pedida, si la hiciste («hecho») y, si no, por qué («nota»). No marques como hecho lo que no hayas hecho y comprobado.
- Si repartes trabajo entre ayudantes (subagentes, otros motores, comandos en segundo plano), espera a que terminen y revisa lo que hicieron antes de rellenar el resultado. Si aun así queda alguno trabajando, pon cuántos en «ayudantes_en_marcha»: el Puente esperará y te volverá a llamar.`;

// ---------- candado por acción, guardián de claves y jaula ----------
// Interruptores en config.json del Mac, los tres encendidos si no se dice nada (se apagan en un paso y reiniciando el Puente):
//   "candado_accion": false   → el hook ya no frena acciones (queda el muro de siempre, PROHIBIDO). "apunta" = solo apunta en el diario.
//   "guardian_claves": false  → no se frena la lectura de ficheros de claves ni se tapan claves en la salida ni se miran los commits.
//   "jaula": false            → las órdenes de Bash dejan de correr encerradas (pueden escribir fuera de la carpeta de trabajo).
//   "conectores_libres": { "conector": ["herramienta", …] } → herramientas de conectores (MCP) que pasan sin la cara. Sin lista, ninguna de fuera.
//   "jaula_llavero": true     → (apagado si no se dice) deja a las órdenes usar el llavero del Mac: hace falta para «gh pr create».

const reglasCandado = (estado) => `
- El Puente mira cada acción antes de ejecutarla. Leer, cambiar ficheros de tu carpeta de trabajo, pruebas, commits y subir tu rama pasan solos. Lo que sale de ahí (enviar datos a servicios de fuera, escribir fuera de tu carpeta, órdenes que no conoce) se frena con «NECESITA TU CARA»: no busques otra forma de hacer lo mismo. Si de verdad hace falta, termina en «duda» y explica para qué; podrás aprobar esa orden exacta, una vez.
- No uses código pegado en la orden (python -c, node -e, bash -c, «python3 - <<EOF», eval): el Puente no puede leerlo y lo frena. Para cambiar ficheros usa Edit y Write; para ejecutar código, escríbelo en un fichero de tu carpeta y ejecútalo.
- Solo puedes escribir en tu carpeta de trabajo y en estas otras carpetas (${carpetasExtraDe(estado.raices, estado.carpeta).join(', ') || 'ninguna'}). Los informes para quien te lo encargó van ahí.
- No leas ficheros de claves (.env, llaves, la configuración del Puente). Donde veas «[tapado]» había una clave: no la busques y no escribas «[tapado]» en ningún fichero.`;

// Solo aprueba la acción frenada un «sí» claro y que sea TODA la respuesta: «Sí», «vale», «adelante», «ok», «mándalo»…
// (con signos, o varios seguidos: «Sí, adelante»). «Sí, pero…», «vale, cancela» u «ok no» no aprueban nada.
const SI = '(?:s[ií]|vale|ok|okay|adelante|hazlo|m[aá]ndalo|apruebo|aprobado|de acuerdo)';
const SOLO_SI = new RegExp(`^[\\s¡!"«»'.]*${SI}(?:[\\s,]+${SI})*[\\s!."«»']*$`, 'iu');
export const diceQueSi = (texto) => typeof texto === 'string' && texto.length < 200 && SOLO_SI.test(texto);

/** Comprueba la firma del candado que manda el buzón con el encargo. Sin firma válida: modo «accion», sin cara. */
export function comprobarCandado(c, id, clavePublica) {
  const base = { modo: 'accion', cara: false, accion: null };
  try {
    if (!c || typeof c.firma !== 'string' || !['accion', 'apagado', 'total'].includes(c.modo)) return base;
    const dato = { id, modo: c.modo, cara: c.cara === true, accion: typeof c.accion === 'string' ? c.accion : null };
    const clave = createPublicKey({ key: Buffer.from(clavePublica, 'base64'), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(JSON.stringify(dato)), clave, Buffer.from(c.firma, 'base64')) ? { modo: dato.modo, cara: dato.cara, accion: dato.accion } : base;
  } catch { return base; }
}

// Ficheros de claves que hay ahora en esas carpetas (.env, llaves…): la jaula no los deja leer. Sin node_modules ni .git.
export function secretosEnDisco(carpetas, tope = 2000) {
  const lista = [];
  let vistos = 0;
  const andar = (dir, prof) => {
    let entradas = [];
    try { entradas = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of entradas) {
      if (lista.length >= tope || ++vistos > 300000) return;
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { if (prof < 6 && !['node_modules', '.git', '.next', 'dist', 'build', '.venv'].includes(d.name)) andar(p, prof + 1); } else if (esSecreto(p, { home: HOME })) lista.push(p);
    }
  };
  for (const c of new Set(carpetas.filter(Boolean))) andar(c, 0);
  return lista;
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const expandeCasa = (p) => String(p).replace(/^~(?=\/|$)/, HOME);

/** Carpetas donde los ajustes de Claude Code dejan escribir a las órdenes aunque estén en la jaula: las «carpetas
 * adicionales» (additionalDirectories), sandbox.filesystem.allowWrite y las reglas Edit(/ruta/**). Salen de los ajustes
 * del usuario y de los de la carpeta de trabajo. La jaula nativa las respeta, así que hay que vallarlas por dentro. */
export function carpetasConcedidas(carpeta, ficheros = [path.join(HOME, '.claude/settings.json'), path.join(HOME, '.claude/settings.local.json'),
  path.join(carpeta, '.claude/settings.json'), path.join(carpeta, '.claude/settings.local.json')]) {
  const lista = [];
  for (const f of ficheros) {
    const s = leerJson(f, null);
    if (!s || typeof s !== 'object') continue;
    for (const d of [...(s.permissions?.additionalDirectories ?? []), ...(s.sandbox?.filesystem?.allowWrite ?? [])]) if (typeof d === 'string') lista.push(path.resolve(carpeta, expandeCasa(d)));
    for (const r of s.permissions?.allow ?? []) {
      const m = /^(?:Edit|Write|MultiEdit)\((\/\/|~\/)([^*?)]*)/.exec(String(r));
      if (m) lista.push(path.resolve(m[1] === '//' ? '/' : HOME, m[2]));
    }
  }
  return [...new Set(lista.map(real).filter(Boolean))];
}

/**
 * Vallas: dentro de cada carpeta concedida, todo lo que hay y no es (ni contiene) una ruta permitida. La jaula no deja
 * «negar la carpeta y permitir un trozo», así que se niega cada vecino, nivel a nivel, hasta llegar a lo permitido.
 * Lanza un error si salen demasiadas (la jaula no sería fiable).
 * shortcut: no impide CREAR algo nuevo directamente en esas carpetas (p. ej. ~/Proyectos-git/nuevo.txt), solo tocar lo
 * que ya existe; cierre completo = lanzar las sesiones sin las carpetas adicionales del usuario (--setting-sources).
 */
export function vallas(concedidas, permitidas, tope = 2500) {
  const negar = [];
  const contiene = (p) => permitidas.some((a) => a.startsWith(`${p}/`));
  const andar = (dir) => {
    let nombres = [];
    try { nombres = fs.readdirSync(dir); } catch { return; }
    for (const n of nombres) {
      const p = path.join(dir, n);
      if (permitidas.includes(p)) continue;
      if (contiene(p)) andar(p); else negar.push(p);
      if (negar.length > tope) throw new Error(`La jaula no se puede montar: los ajustes de Claude Code dan permiso de escritura en carpetas demasiado grandes (${concedidas.join(', ')}). Quita esas carpetas adicionales o apaga la jaula ("jaula": false).`);
    }
  };
  for (const c of concedidas) {
    if (permitidas.some((a) => a === c || c.startsWith(`${a}/`))) continue; // ya está dentro de lo permitido
    if (contiene(c)) andar(c); else negar.push(c);
  }
  return [...new Set(negar)]; // una carpeta concedida dentro de otra se recorre dos veces
}

// Ajustes de git que hacen que git ejecute un programa: si una sesión los cambia, lo que ponga se ejecutaría después
// fuera de la jaula (cuando el usuario use git en ese repo). No se pueden vallar (git escribe ahí al subir una rama): se avisa.
const GIT_EJECUTA = /^(core\.(fsmonitor|sshcommand|hookspath|pager|editor|gitproxy|askpass)|alias\.|diff\..*\.(textconv|command)|filter\.|credential\.|url\.|include(if)?\.|merge\..*\.driver|sequence\.editor|gpg\.|remote\..*\.(url|pushurl|receivepack|uploadpack|proxy))/i;
export function gitQueEjecuta(carpeta) {
  try {
    return gitSeguro(carpeta, ['config', '--local', '--list'])
      .split('\n').filter((l) => GIT_EJECUTA.test(l)).sort();
  } catch { return []; }
}

// <carpeta_informes>/<proyecto>/informes: ahí puede escribir la sesión de ese proyecto (y ahí mira el cierre si pidió un informe).
export function informesDelProyecto(config, proyecto) {
  const raiz = rutasDe([config?.carpeta_informes], HOME)[0];
  if (!raiz || !PROYECTO_ID.test(String(proyecto ?? ''))) return [];
  return [carpetaInformes(proyecto, raiz) ?? path.join(raiz, proyecto, 'informes')];
}

/**
 * Lo que necesita una sesión para correr con candado, guardián y jaula: el estado que lee el hook (se escribe en
 * DIR_ESTADO/candado/<encargo>.json), los ajustes que van en --settings y las reglas que se añaden al encargo.
 * null si los tres interruptores están apagados.
 */
export function prepararCandado(e, sesion, candado, config = {}) {
  if (config.candado_accion === false && config.guardian_claves === false && config.jaula === false) return null;
  const proyecto = config.proyectos?.[sesion.proyecto];
  let carpeta = sesion.carpeta;
  try { carpeta = fs.realpathSync(carpeta); } catch {}
  const raices = raicesDe({ carpeta, home: HOME, extra: [...rutasDe(proyecto?.informes ?? [], HOME), ...rutasDe(config.carpetas_extra ?? [], HOME), ...informesDelProyecto(config, sesion.proyecto)] });
  for (const r of raices) if (/\/informes$/.test(r) && fs.existsSync(path.dirname(r))) { try { fs.mkdirSync(r, { recursive: true }); } catch {} }
  const estado = { encargo: e.id, sesion: e.sesion, equipo: config.equipo ?? null, proyecto: sesion.proyecto ?? null, carpeta, rama: sesion.rama ?? null, raices,
    // «total» solo cambia la cola (todo espera el «Mándalo»); en el Mac se mide igual que «accion».
    modo: candado?.modo === 'apagado' ? 'apagado' : 'accion',
    candado: config.candado_accion !== false, apunta: config.candado_accion === 'apunta', guardian: config.guardian_claves !== false,
    jaula: config.jaula !== false, gitleaks: config.gitleaks ?? null,
    // Herramientas de conectores que pasan solas, una a una: "conectores_libres": { "rea": ["…"] }. Sin lista, ninguna de fuera.
    conectores: config.conectores_libres && typeof config.conectores_libres === 'object' ? config.conectores_libres : {},
    // Aprobación de un solo uso: respuesta confirmada con la cara a una duda con una acción frenada, y que dice que sí.
    aprobacion: e.tipo === 'respuesta' && candado?.cara === true && candado.accion && diceQueSi(e.texto) ? { sha256: candado.accion, caduca: Date.now() + APROBACION_MS } : null };
  const hook = { matcher: '*', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(FICHERO_HOOK)}`, timeout: 90 }] };
  const ajustes = { hooks: { PreToolUse: [hook], PostToolUse: [hook] }, disableAllHooks: false };
  if (estado.jaula) {
    const existe = (p) => fs.existsSync(p);
    const caches = ['.npm', '.cache', 'Library/Caches/pip', 'Library/Caches/ms-playwright', 'Library/Caches/Yarn', 'Library/Caches/pnpm', 'Library/pnpm',
      '.bun/install/cache', 'Library/Caches/typescript', 'Library/Caches/node-gyp'].map((p) => path.join(HOME, p));
    // ~/.ssh y ~/.config/gh no van enteras: git y gh las necesitan para subir la rama y abrir el PR. Sí las llaves que no son la de git.
    let llavesSsh = [];
    try { llavesSsh = fs.readdirSync(path.join(HOME, '.ssh'), { withFileTypes: true }).filter((d) => d.isFile() && !/^(id_(rsa|ed25519|ecdsa)|config|known_hosts(\.old)?|authorized_keys|.*\.pub)$/.test(d.name)).map((d) => path.join(HOME, '.ssh', d.name)); } catch {}
    const escribir = [...new Set([...raices.filter((r) => r !== carpeta), ...caches, ...rutasDe(config.jaula_escribir ?? [], HOME)])].filter(existe);
    // El .git del repo principal (donde un worktree guarda sus commits) tiene que poder escribirse; sus hooks, no:
    // un hook plantado ahí se ejecutaría después fuera de la jaula.
    let gitComun = null;
    try { gitComun = real(gitSeguro(carpeta, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()); } catch {}
    const permitidas = [...new Set([carpeta, ...escribir, gitComun].map((x) => x && real(x)).filter(Boolean))];
    ajustes.sandbox = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
      // La jaula es de ficheros; la red la mira el candado (curl que envía, conectores…). El llavero del Mac queda cerrado
      // (así lo deja la jaula): por eso «gh» no encuentra su sesión y no puede abrir PR desde dentro. "jaula_llavero": true
      // lo abre (y con él, las contraseñas del llavero que no pidan confirmación, como la sesión de GitHub).
      network: { allowedDomains: ['*'], ...(config.jaula_llavero === true ? { allowMachLookup: ['com.apple.SecurityServer', 'com.apple.securityd.xpc', 'com.apple.security.*', 'com.apple.secd', 'com.apple.trustd*'] } : {}) },
      filesystem: {
        allowWrite: escribir,
        // .claude/ y .mcp.json de la carpeta: lo que se escriba ahí (hooks, conectores, ayudantes) se ejecutaría después fuera de la jaula.
        denyWrite: [...vallas(carpetasConcedidas(carpeta), permitidas), ...(gitComun ? [path.join(gitComun, 'hooks')] : []), path.join(carpeta, '.mcp.json'), path.join(carpeta, '.claude')],
        denyRead: [...new Set([DIR_CONFIG, DIR_ESTADO, path.join(HOME, '.claude.json'), ...CARPETAS_SECRETAS.filter((c) => c !== '.ssh' && c !== '.config/gh').map((c) => path.join(HOME, c)),
          // Los .env y llaves de TODOS los proyectos (no solo el suyo): una sesión no necesita los de sus vecinos.
          // shortcut: se listan los que hay al empezar (hasta 2000); uno creado después solo lo frena el hook, por su nombre.
          ...llavesSsh, ...secretosEnDisco([carpeta, proyecto?.carpeta, config.carpeta_worktrees ?? path.join(HOME, 'Proyectos-git')])])].filter(existe),
      } };
  }
  return { estado, ajustes, reglas: reglasCandado(estado) };
}

// ---------- firma ----------

export function mensajeFirmado(e) {
  const o = {};
  for (const k of ORDEN) o[k] = e[k] ?? null;
  if (o.nueva) o.nueva = { proyecto: o.nueva.proyecto ?? null, rama: o.nueva.rama ?? null };
  if (e.solo_lectura === true) o.solo_lectura = true; // solo se firma si es true (PROTOCOLO.md)
  return JSON.stringify(o);
}

export function comprobarEncargo(e, firma, { clavePublica, equipo, vistos, ahora = Date.now() }) {
  if (!e || typeof firma !== 'string') return 'sin firma';
  const clave = createPublicKey({ key: Buffer.from(clavePublica, 'base64'), format: 'der', type: 'spki' });
  if (!verify(null, Buffer.from(mensajeFirmado(e)), clave, Buffer.from(firma, 'base64'))) return 'firma no válida';
  if (e.equipo !== equipo) return 'encargo de otro equipo';
  const creado = Date.parse(e.creado);
  if (!(ahora - creado < MAX_EDAD_MS) || creado - ahora > 5 * 60 * 1000) return 'encargo caducado';
  if (!/^enc_[0-9a-f-]{36}$/i.test(e.id ?? '')) return 'id no válido';
  // Solo cuenta como visto lo que ya empezó: uno devuelto a la cola tiene que poder volver.
  if (vistos[e.id]?.inicio) return 'encargo repetido';
  if (!TIPOS.includes(e.tipo)) return 'tipo no válido';
  if (typeof e.sesion !== 'string' || !/^[\p{L}\p{N} _-]{1,40}$/u.test(e.sesion)) return 'sesión no válida';
  if (e.modelo != null && !MODELOS.includes(e.modelo)) return 'modelo no válido';
  if (e.esfuerzo != null && !ESFUERZOS.includes(e.esfuerzo)) return 'esfuerzo no válido';
  if ((e.texto ?? '').length > 20000 || (e.contexto ?? '').length > 10000) return 'texto demasiado largo';
  return null;
}

// ---------- ficheros ----------

export function leerJson(f, porDefecto) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return porDefecto; }
}

function escribirJson(f, datos) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(datos, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, f);
}

// ---------- bloqueo ----------

export function vivo(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const ficheroBloqueo = (sessionId) => path.join(DIR_BLOQUEOS, `${sessionId}.json`);

export function leerBloqueo(sessionId) {
  const b = leerJson(ficheroBloqueo(sessionId), null);
  return b && vivo(b.pid) ? b : null;
}

export function cogerBloqueo(sessionId, datos) {
  fs.mkdirSync(DIR_BLOQUEOS, { recursive: true });
  const f = ficheroBloqueo(sessionId);
  // Solo se quita un bloqueo huérfano legible con su proceso muerto; uno ilegible puede estar a medio escribir.
  const viejo = leerJson(f, undefined);
  if (Number.isInteger(viejo?.pid) && !vivo(viejo.pid)) fs.rmSync(f, { force: true });
  try {
    fs.writeFileSync(f, JSON.stringify({ pid: process.pid, ...datos }), { flag: 'wx', mode: 0o600 });
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
}

export function soltarBloqueo(sessionId) {
  const b = leerJson(ficheroBloqueo(sessionId), null);
  if (b?.pid === process.pid) fs.rmSync(ficheroBloqueo(sessionId), { force: true });
}

// Sesiones de Claude Code vivas en este Mac (las abiertas por ti y las del Puente).
function sesionesVivas(claude) {
  return new Promise((ok) => {
    execFile(claude, ['agents', '--json'], { timeout: 30000 }, (err, out) => {
      if (err) return ok(null);
      try { ok(JSON.parse(out)); } catch { ok(null); }
    });
  });
}

// ---------- Claude Code ----------

// «Tope: 2 US$» en el texto o el contexto del encargo. Solo dólares; sin tope escrito, null (no se inventa uno).
export function topeDe(e) {
  const m = /tope[^0-9\n]{0,15}(\d+(?:[.,]\d+)?)\s*(?:US\s?\$|USD|\$|d[óo]lares)/i.exec(`${e.texto ?? ''}\n${e.contexto ?? ''}`);
  return m ? Number(m[1].replace(',', '.')) : null;
}

// --settings se mezcla con los tus ajustes: un {} no apaga nada, hay que poner cada plugin en false.
// No se usa --setting-sources: quitaría también el hook de bloqueo y los permisos de ~/.claude/settings.json.
// Se pregunta en cada encargo porque los plugins de claude.ai aparecen solos. Si falla, el encargo sigue con plugins.
export function pluginsApagados(claude) {
  // Interno, no sale en la lista. En carpetas sin CLAUDE.md carga ~/AGENTS.md, copia de CLAUDE.md: 9.600 tokens repetidos.
  const internos = { 'cc-plugin-agents-md@builtin': false };
  return new Promise((ok) => {
    execFile(claude, ['plugin', 'list', '--json'], { timeout: 30000, maxBuffer: 1024 * 1024 }, (err, out) => {
      try {
        if (err) throw err;
        ok({ ...internos, ...Object.fromEntries(JSON.parse(out).map((p) => [p.id, false])) });
      } catch (fallo) {
        log('no pude listar los plugins', fallo.message);
        ok(internos);
      }
    });
  });
}

// --disable-slash-commands apaga TODAS las skills: un encargo que pida skills no las vería.
export const pideSkills = (e) => /\bskills?\b|SKILL\.md/i.test(`${e.texto ?? ''}\n${e.contexto ?? ''}`);

// Solo lectura: estas herramientas y ninguna más. Sin Bash, sin editar, sin ayudantes, sin conectores: no puede cambiar nada.
export const SOLO_LEER = ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'];
const REGLAS_LECTURA = `Este encargo es de SOLO LECTURA: solo puedes leer y buscar. No tienes herramientas para cambiar ficheros, ramas, datos ni nada en producción.
- Si para hacerlo hace falta cambiar algo, no lo intentes de otra forma: termina en «duda», explica qué habría que cambiar y por qué.`;

// candado: ajustes (hook y jaula) y reglas del candado por acción. revision=false en los turnos internos (parar, ayudantes).
export function argumentos(sesion, e, proyecto, plugins = {}, candado = null, { revision = true, reglasCierre = {} } = {}) {
  const ajustes = JSON.stringify({ enabledPlugins: plugins, ...(candado?.ajustes ?? {}) });
  const reglas = (revision && e.tipo !== 'modelo' && e.solo_lectura !== true && reglasCierre.revision_ayudantes === true ? `${REGLAS}\n${reglasCodigo(reglasCierre)}` : REGLAS) + (candado?.reglas ?? '');
  if (e.solo_lectura === true) {
    const a = ['-p', '--output-format', 'stream-json', '--json-schema', ESQUEMA, '--verbose',
      '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--tools', ...SOLO_LEER,
      '--system-prompt-snapshot', 'off', '--append-system-prompt', `${reglas}\n${REGLAS_LECTURA}`,
      '--strict-mcp-config', '--disable-slash-commands', '--settings', ajustes,
      '--disallowedTools', ...PROHIBIDO, 'Bash', 'Edit', 'Write', 'NotebookEdit', 'Agent', 'Task'];
    const tope = topeDe(e);
    if (tope) a.push('--max-budget-usd', String(tope));
    if (sesion.modelo) a.push('--model', sesion.modelo);
    if (sesion.esfuerzo) a.push('--effort', sesion.esfuerzo);
    if (sesion.sessionId) a.push('--resume', sesion.sessionId);
    else a.push('--session-id', (sesion.sessionId = randomUUID()));
    a.push('-n', `Puente · ${e.sesion}`);
    return a;
  }
  // stream-json: un suceso por línea (progreso en directo); el último, «result», trae lo mismo que la salida json.
  const a = ['-p', '--output-format', 'stream-json', '--json-schema', ESQUEMA, '--verbose',
    '--permission-mode', 'auto', '--permission-prompts', 'none',
    '--system-prompt-snapshot', 'off', '--append-system-prompt', reglas,
    // carga ligera: sin conectores, skills ni plugins que el encargo no pide
    '--strict-mcp-config', ...(pideSkills(e) ? [] : ['--disable-slash-commands']), '--settings', ajustes,
    '--disallowedTools', ...PROHIBIDO];
  for (const m of proyecto?.mcp ?? []) a.push('--mcp-config', configAislada(m, { sesion: e.sesion, proyecto: sesion.proyecto, dirEstado: DIR_ESTADO }));
  const tope = topeDe(e);
  if (tope) a.push('--max-budget-usd', String(tope));
  if (sesion.modelo) a.push('--model', sesion.modelo);
  if (sesion.esfuerzo) a.push('--effort', sesion.esfuerzo);
  if (sesion.sessionId) a.push('--resume', sesion.sessionId);
  else a.push('--session-id', (sesion.sessionId = randomUUID()));
  a.push('-n', `Puente · ${e.sesion}`);
  return a; // el texto del encargo va por stdin, nunca como argumento ni por una shell
}

export function textoParaClaude(e, rama) {
  const partes = rama ? [`Trabaja en la rama «${rama}».`] : [];
  if (e.contexto) partes.push(`Contexto (lo decidido en el chat):\n${e.contexto}`);
  partes.push(e.tipo === 'respuesta' ? `Respuesta a tu duda:\n${e.texto}` : `Encargo:\n${e.texto}`);
  return partes.join('\n\n');
}

// Procesos que siguen vivos con la marca del encargo (la heredan todos los hijos de Claude, aunque Claude ya haya salido).
export function ayudantesVivos(id, salidaPs) {
  return salidaPs.split('\n').filter((l) => l.includes(` PUENTE_ENCARGO=${id} `) || l.endsWith(` PUENTE_ENCARGO=${id}`))
    .map((l) => Number.parseInt(l, 10)).filter((pid) => Number.isInteger(pid) && pid !== process.pid);
}
const listarProcesos = () => new Promise((ok) => {
  execFile('ps', ['-E', '-ww', '-axo', 'pid,command'], { maxBuffer: 64 * 1024 * 1024, timeout: 30000 }, (err, out) => ok(err ? '' : out));
});
// Foto de la carpeta para comprobar que un encargo de solo lectura no cambió nada. Sin git, null (no se compara).
export function estadoGit(carpeta) {
  try { return gitSeguro(carpeta, ['status', '--porcelain', '-b'], { timeout: 60000 }) + git(carpeta, 'rev-parse', 'HEAD'); }
  catch { return null; }
}
export const TEXTO_PARAR = `Se te pide PARAR ahora. En este turno haz solo esto, y nada más:
1. Escribe NOTA-PARADA.md en la raíz de la carpeta con por dónde ibas, qué queda hecho y qué falta.
2. Si la rama actual NO es main ni master: guarda todo en git con un commit WIP («WIP: parado por ti»), sin push. Si es main o master, no hagas commit: deja solo la nota.
Rellena el resultado con estado «hecho» y en «resumen» lo que guardaste.`;
const AVISO_AYUDANTES = 'Ya no queda ningún ayudante en marcha. Revisa lo que dejaron hecho, termina lo que falte y rellena el resultado.';

// ---------- progreso en directo ----------

const PROGRESO_MS = 30 * 1000;
// $ por millón de tokens (entrada, salida). Solo para estimar el gasto en directo; el real llega al acabar (total_cost_usd).
// ponytail: tabla fija, revisar si cambian los precios.
const PRECIO = { fable: [15, 75], opus: [5, 25], sonnet: [3, 15], haiku: [1, 5] };
const EDITAN = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

// Lee los sucesos de stream-json de un encargo: paso actual, archivos editados, turnos y gasto estimado.
export class Seguimiento {
  constructor(carpeta, tope = null) {
    this.carpeta = carpeta; this.tope = tope;
    // También la ruta real: Claude puede dar /private/var/… donde la carpeta dice /var/… (enlaces de macOS).
    let real = carpeta;
    try { real = fs.realpathSync(carpeta); } catch {}
    this.raices = [...new Set([carpeta, real])];
    this.mensajes = new Map(); this.editados = new Set(); this.paso = null;
  }

  linea(texto) {
    let j;
    try { j = JSON.parse(texto); } catch { return; }
    if (j?.type !== 'assistant' || !j.message) return;
    const m = j.message;
    if (m.id && m.usage) this.mensajes.set(m.id, { modelo: String(m.model ?? ''), uso: m.usage });
    for (const c of Array.isArray(m.content) ? m.content : []) {
      if (c?.type !== 'tool_use' || c.name === 'StructuredOutput') continue;
      this.paso = describirPaso(c.name, c.input ?? {}).slice(0, 300);
      const f = c.input?.file_path ?? c.input?.notebook_path;
      if (EDITAN.includes(c.name) && typeof f === 'string') {
        const rel = this.raices.map((r) => path.relative(r, path.resolve(this.carpeta, f))).find((x) => x && !x.startsWith('..') && !path.isAbsolute(x));
        if (rel) this.editados.add(rel.slice(0, 300));
      }
    }
  }

  coste() {
    let total = 0;
    for (const { modelo, uso } of this.mensajes.values()) {
      const [ent, sal] = PRECIO[Object.keys(PRECIO).find((k) => modelo.includes(k)) ?? 'opus'];
      const entrada = (uso.input_tokens ?? 0) + 1.25 * (uso.cache_creation_input_tokens ?? 0) + 0.1 * (uso.cache_read_input_tokens ?? 0);
      total += (entrada * ent + (uso.output_tokens ?? 0) * sal) / 1e6;
    }
    return Math.round(total * 100) / 100;
  }

  foto(archivosGit = []) {
    return { paso: this.paso, archivos: [...new Set([...this.editados, ...archivosGit])].slice(0, 50), turnos: this.mensajes.size,
      coste_estimado_usd: this.mensajes.size ? this.coste() : null, tope_usd: this.tope };
  }
}

// Qué está haciendo, en pocas palabras, sin datos privados (sale del Mac): de Bash solo el nombre del programa, si lo
// es (no «export X=…», ni rutas, ni URLs); de un archivo, solo su nombre; de lo demás, solo la herramienta.
export function describirPaso(nombre, i) {
  if (nombre === 'Bash') {
    const programa = String(i.command ?? '').trim().split(/\s+/)[0];
    return /^[a-z][\w.-]{0,30}$/i.test(programa) && !['export', 'env', 'echo', 'printf', 'set'].includes(programa) ? `Bash: ${programa}` : 'Bash';
  }
  const f = i.file_path ?? i.notebook_path;
  if (typeof f === 'string') return `${nombre} ${path.basename(f)}`;
  return nombre;
}

// Archivos que la rama de esta carpeta cambia respecto a origin/HEAD, más los que están sin guardar. Para ver choques.
// Asíncrono (no frena el bucle), sin bloquear el índice de git (--no-optional-locks) y con -z (nombres tal cual).
const gitZ = (carpeta, ...a) => gitSeguroAsinc(carpeta, a);
export async function archivosGit(carpeta) {
  const base = ((await gitZ(carpeta, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')) ?? '').trim() || 'HEAD';
  const enRama = (await gitZ(carpeta, 'diff', ...OPC_DIFF, '-z', '--name-only', `${base}...HEAD`)) ?? '';
  const estado = (await gitZ(carpeta, 'status', '--porcelain', '-z')) ?? '';
  // -z: «XY ruta\0», y un renombrado añade «ruta-de-antes\0» detrás (se salta).
  const sinGuardar = [];
  const partes = estado.split('\0');
  for (let i = 0; i < partes.length; i++) {
    if (partes[i].length < 4) continue;
    sinGuardar.push(partes[i].slice(3));
    if (/^[RC]/.test(partes[i])) i++;
  }
  return [...new Set([...enRama.split('\0'), ...sinGuardar].filter(Boolean))].slice(0, 50);
}

// La línea final de stream-json. Las claves no salen siempre en el mismo orden: se lee como JSON.
const esResultado = (l) => { if (!l.includes('"result"')) return false; try { return JSON.parse(l).type === 'result'; } catch { return false; } };

// Si el Mac no tiene nombre y correo de git configurados, git los deduce del usuario y del nombre del equipo. Dentro
// de la jaula no puede deducirlos y el commit falla: se calculan aquí fuera y se pasan a la sesión (los mismos de siempre).
export function identidadGit(cwd) {
  try {
    const m = /^(.*) <(.*)> \d+ [+-]\d+$/.exec(gitSeguro(cwd, ['var', 'GIT_AUTHOR_IDENT']).trim());
    return m ? { GIT_AUTHOR_NAME: m[1], GIT_AUTHOR_EMAIL: m[2], GIT_COMMITTER_NAME: m[1], GIT_COMMITTER_EMAIL: m[2] } : {};
  } catch { return {}; }
}

// Lanza Claude. Devuelve { code, out: la línea «result» (o todo, si no es stream-json), err, cortado }.
function lanzarClaude(claude, args, cwd, entrada, encargoId, { alLinea = () => {}, alHijo = () => {}, duracionMs = MAX_DURACION_MS } = {}) {
  return new Promise((ok) => {
    const hijo = spawn(claude, args, { cwd, env: { ...identidadGit(cwd), ...process.env, PUENTE_ENCARGO: encargoId } });
    alHijo(hijo);
    hijo.stdout.setEncoding('utf8'); // una letra con tilde partida entre dos trozos no se estropea
    // Si «claude» no existe o no se puede ejecutar, el encargo falla; el Puente sigue vivo.
    hijo.on('error', (e) => { err += `\n${e.message}`; });
    let resto = '', resultado = null, err = '', cortado = false;
    const reloj = setTimeout(() => { cortado = true; hijo.kill('SIGTERM'); }, duracionMs);
    hijo.stdout.on('data', (d) => {
      const lineas = (resto + d).split('\n');
      resto = lineas.pop();
      for (const l of lineas) {
        if (esResultado(l)) resultado = l;
        alLinea(l);
      }
      if (resto.length > 50 * 1024 * 1024) resto = ''; // una línea absurda no llena la memoria
    });
    hijo.stderr.on('data', (d) => { err = (err + d).slice(-20000); });
    hijo.on('close', (code) => {
      clearTimeout(reloj);
      if (esResultado(resto)) resultado = resto;
      ok({ code, out: resultado ?? resto, err, cortado });
    });
    hijo.stdin.end(entrada);
  });
}

export function leerResultado({ code, out, err }) {
  try {
    const r = JSON.parse(out);
    const s = r.structured_output;
    const puntos = Array.isArray(s?.puntos) ? s.puntos.filter((x) => x && typeof x.pedido === 'string') : null;
    const faltan = (puntos ?? []).filter((x) => x.hecho !== true);
    let resumen = String(s?.resumen ?? r.result ?? '');
    if (faltan.length) {
      const lista = faltan.map((x) => `${x.pedido}${x.nota ? ` (${x.nota})` : ''}`).join('; ');
      resumen = `⚠️ Falta ${faltan.length} de ${puntos.length}: ${lista}\n\n${resumen}`;
    } else if (s && !puntos?.length) {
      // Sin repaso no se puede decir que esté todo: se avisa igual.
      resumen = `⚠️ No repasó lo pedido punto por punto: compruébalo.\n\n${resumen}`;
    }
    return {
      estado: s?.estado ?? (r.is_error ? 'fallo' : 'hecho'),
      resumen: resumen.slice(0, 20000),
      coste_usd: r.total_cost_usd ?? null,
      session_id: r.session_id ?? null,
      ...(puntos?.length ? { puntos: puntos.length, faltan: faltan.length } : s ? { puntos: 0, faltan: 1 } : {}),
      ayudantes: Number.isInteger(s?.ayudantes_en_marcha) ? s.ayudantes_en_marcha : 0,
    };
  } catch {
    return { estado: 'fallo', resumen: `Claude Code salió con código ${code}. ${err.slice(-2000)}`, coste_usd: null, session_id: null };
  }
}

/** Si el candado frenó una acción y la sesión acabó en «duda», el resultado lleva esa orden exacta para aprobarla. */
export function conAccionPendiente(r, pendiente) {
  if (!pendiente) return { estado: r.estado, resumen: r.resumen };
  if (r.estado === 'duda' && !pendiente.sha256) { // frenada, pero no se puede enseñar entera y tal cual: no hay qué aprobar
    return { estado: 'duda', resumen: `🔐 El candado frenó una acción que no se puede aprobar desde la app (${pendiente.motivo}).\n\n${r.resumen}`.slice(0, 20000) };
  }
  if (r.estado !== 'duda') {
    return { estado: r.estado, resumen: `${r.resumen}\n\n(El candado frenó ${pendiente.n === 1 ? 'una acción' : `${pendiente.n} acciones`} y la sesión siguió sin ${pendiente.n === 1 ? 'ella' : 'ellas'}.)`.slice(0, 20000) };
  }
  const cabecera = `🔐 NECESITA TU CARA para hacer esto, una sola vez y tal cual:\n${pendiente.comando}\n`
    + `Por qué se frenó: ${pendiente.motivo}.\nPara permitirlo, responde «Sí» y confírmalo con Face ID en la app. Con cualquier otra respuesta no se hace.\n\n`;
  return { estado: 'duda', resumen: (cabecera + r.resumen).slice(0, 20000), accion_pendiente: { comando: pendiente.comando.slice(0, 4000), sha256: pendiente.sha256 } };
}

function avisar(titulo, texto) {
  const q = (s) => JSON.stringify(String(s).slice(0, 200));
  execFile('osascript', ['-e', `display notification ${q(texto)} with title ${q(titulo)}`], () => {});
}

// ---------- una rama y una carpeta por sesión ----------

const slug = (t) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sesion';
const git = (repo, ...a) => gitSeguro(repo, a, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }).trim();

// Crea la carpeta aparte (git worktree) con su rama para una sesión nueva.
// Devuelve { carpeta, rama } o { error }. Sin rama pedida, inventa «puente/<sesión>-<id>».
export function crearWorktree({ repo, raiz, sesion, id, rama }) {
  try { git(repo, 'rev-parse', '--git-dir'); } catch { return { sinGit: true }; }
  const nueva = rama ?? `puente/${slug(sesion)}-${id.replace(/^enc_/, '').slice(0, 8)}`;
  try {
    if (nueva.startsWith('-')) throw new Error('nombre no válido');
    git(repo, 'check-ref-format', '--branch', nueva);
  } catch { return { error: `El nombre de rama «${nueva}» no es válido.` }; }
  let carpeta = path.join(raiz, `wt-puente-${slug(sesion)}`);
  if (fs.existsSync(carpeta)) carpeta += `-${id.replace(/^enc_/, '').slice(0, 8)}`;
  try {
    let existe = true;
    try { git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${nueva}`); } catch { existe = false; }
    if (existe) git(repo, 'worktree', 'add', carpeta, nueva);
    else {
      let base = 'HEAD';
      try { base = git(repo, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'); } catch {} // nunca partir de la rama que tengas puesta
      git(repo, 'worktree', 'add', '-b', nueva, carpeta, base);
    }
  } catch (err) {
    const m = String(err.stderr ?? err.message);
    if (/already (checked out|used by worktree)/.test(m)) return { error: `La rama «${nueva}» ya la está usando otra carpeta. Elige otra rama o espera a que acabe.` };
    return { error: `No pude crear la carpeta de trabajo: ${m.trim().slice(-300)}` };
  }
  return { carpeta, rama: nueva };
}

// ---------- bucle ----------

export class Puente {
  constructor(config) {
    this.c = config;
    this.claude = config.claude || path.join(HOME, '.local/bin/claude');
    this.fRegistro = path.join(DIR_CONFIG, 'sesiones.json');
    this.fVistos = path.join(DIR_ESTADO, 'vistos.json');
    this.trabajando = new Set(); // nombres de sesión con un encargo en marcha
    this.aplazadas = new Map(); // sesión → hasta cuándo no se pide (no pudo empezar)
    // Versión 3 (solo si el buzón dice entenderla con la cabecera X-Puente-Buzon): pausar, parar y progreso.
    this.buzon3 = false;
    this.hijos = new Map(); // id de encargo en marcha → proceso de Claude que trabaja ahora (o null entre turnos)
    this.controles = new Map(); // id → 'pausar' | 'parar' pedido desde el móvil
    this.seguimientos = new Map(); // id → Seguimiento
    this.ultimoProgreso = new Map(); // id → último progreso enviado (solo se manda si cambia)
    this.topeAvisado = new Set();
    this.candados = new Map(); // id → { ajustes, reglas } del candado por acción de ese encargo
    this.buzon = 0; // versión que anuncia el buzón (4 = candado por acción)
    this.vigia = new Vigia({ umbrales: config.vigia, alAviso: (a) => { guardarAviso(DIR_ESTADO, a, log); avisarDispositivos(config.avisar, a); } });
    this.limiteAvisado = false;
    // Versión 2: la cola vive en el buzón. El Mac solo recoge lo que puede empezar ya y no guarda nada en memoria.
  }

  async api(ruta, cuerpo) {
    const r = await fetch(new URL(ruta, this.c.url), {
      method: cuerpo ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${this.c.llave}`, 'content-type': 'application/json' },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    // Un buzón viejo no manda la cabecera: entonces el Mac se porta como la versión 2 (sin progreso ni control).
    this.buzon = Number(r.headers.get('x-puente-buzon')) || 0;
    this.buzon3 = this.buzon >= 3;
    const control = r.headers.get('x-puente-control');
    if (control) { try { this.atenderControl(JSON.parse(control)); } catch (e) { log('control no válido', e.message); } }
    if (r.status === 204) return null;
    if (!r.ok) throw new Error(`${ruta}: HTTP ${r.status}`);
    return r.json();
  }

  // Se pidió pausar o parar un encargo que trabaja aquí: SIGINT a Claude (guarda la conversación y sale) y a sus ayudantes.
  atenderControl(lista) {
    for (const { id, control } of Array.isArray(lista) ? lista : []) {
      if (!this.hijos.has(id) || !['pausar', 'parar'].includes(control)) continue;
      const antes = this.controles.get(id);
      if (antes === control || antes === 'parar') continue;
      // Claude ya salió por su cuenta (su resultado es final): no se pausa; el buzón borra el control al recibir el final.
      const salio = this.hijos.get(id);
      if (!antes && salio && (salio.exitCode !== null || salio.signalCode !== null)) continue;
      this.controles.set(id, control);
      log(control === 'parar' ? 'parando' : 'pausando', id);
      const hijo = this.hijos.get(id);
      if (!antes) hijo?.kill('SIGINT'); // un segundo SIGINT podría cortarlo sin guardar
      listarProcesos().then((ps) => {
        for (const pid of ayudantesVivos(id, ps)) if (pid !== hijo?.pid) { try { process.kill(pid, 'SIGINT'); } catch {} }
      });
    }
  }

  // Uso del plan (2.7): lo último que dijo Claude Code en el stream y, de respaldo, lo que escribe la barra de estado.
  anotarLimite(linea) {
    const ev = leerEvento(linea);
    if (ev) { try { guardarLimite(DIR_ESTADO, ev.ventanas); } catch {} }
  }

  limitePlan(ahora = Date.now()) {
    const propio = leerJson(path.join(DIR_ESTADO, 'limite.json'), null);
    const barra = leerPlanUso(path.join(HOME, '.claude/plan-uso.json'));
    const r = decidirLimite([propio, barra], this.c.limite_plan, ahora);
    if (r.pausar && !this.limiteAvisado) { log('limite', r.motivo); guardarAviso(DIR_ESTADO, { tipo: 'limite', id: null, sesion: null, texto: r.motivo, hora: new Date(ahora).toISOString() }); }
    this.limiteAvisado = r.pausar;
    return r;
  }

  // Claude con progreso en directo: cada 30 s manda al buzón paso, archivos y gasto estimado, si cambiaron.
  async correrClaude(e, sesion, args, entrada, opciones = {}) {
    if (!this.seguimientos.has(e.id)) this.seguimientos.set(e.id, new Seguimiento(sesion.carpeta, topeDe(e)));
    const seg = this.seguimientos.get(e.id);
    const tic = setInterval(() => { this.vigia.revisar(); this.enviarProgreso(e, sesion, seg).catch(() => {}); }, opciones.progresoMs ?? PROGRESO_MS);
    try {
      return await (opciones.lanzar ?? lanzarClaude)(this.claude, args, sesion.carpeta, entrada, e.id,
        { alLinea: (l) => { seg.linea(l); this.vigia.linea(e, l); this.anotarLimite(l); }, alHijo: (h) => this.hijos.set(e.id, h), duracionMs: opciones.duracionMs });
    } finally {
      clearInterval(tic);
      if (this.hijos.has(e.id)) this.hijos.set(e.id, null);
    }
  }

  async enviarProgreso(e, sesion, seg) {
    const { tope_usd: tope, coste_estimado_usd: coste } = seg.foto();
    if (tope && coste >= tope * 0.8 && !this.topeAvisado.has(e.id)) {
      this.topeAvisado.add(e.id);
      log('tope', e.id, `${e.sesion} · unos ${coste.toFixed(2)} de ${tope} $ (estimado; sigue trabajando)`);
      avisar(`Puente · ${e.sesion}: cerca del tope`, `Lleva unos ${coste.toFixed(2)} $ de ${tope} $.`);
    }
    if (!this.buzon3) return; // buzón viejo: ni git ni envío
    const progreso = seg.foto(await archivosGit(sesion.carpeta));
    const texto = JSON.stringify(progreso);
    if (this.ultimoProgreso.get(e.id) === texto) return;
    await this.api('/mac/progreso', { id: e.id, progreso });
    this.ultimoProgreso.set(e.id, texto);
  }

  // true si el buzón lo aceptó. Sin confirmación no se lanza nada (p. ej. llave revocada).
  estado(id, estado, extra = {}) {
    return this.api('/mac/estado', { id, estado, ...extra })
      .then(() => true, (e) => { log('no pude enviar estado', id, e.message); return false; });
  }

  async vuelta() {
    try { fs.writeFileSync(LATIDO, String(Date.now())); } catch {}
    const vivas = await sesionesVivas(this.claude);
    await this.informarSesiones(vivas);
    // Sin poder ver las sesiones vivas, o con el Mac lleno, no se pide nada: espera en el buzón, donde lo puedes tocar tú.
    // Con un buzón nuevo, se pregunta igual si hay que pausar o parar algo (no entrega encargos: solo_control=1).
    const limite = this.limitePlan();
    if (vivas === null || this.trabajando.size >= MAX_A_LA_VEZ || limite.pausar) {
      if (this.buzon3) await this.api('/mac/siguiente?v=2&no=%5B%5D&solo_control=1');
      return false;
    }
    const no = this.noPuedenEmpezar(vivas);
    const r = await this.api(`/mac/siguiente?v=2&no=${encodeURIComponent(JSON.stringify(no))}`);
    if (!r) return false;
    const vistos = leerJson(this.fVistos, {});
    const motivo = comprobarEncargo(r.encargo, r.firma, { clavePublica: this.c.clave_publica, equipo: this.c.equipo, vistos });
    if (motivo) {
      log('rechazado', r.encargo?.id, motivo);
      if (r.encargo?.id) await this.estado(r.encargo.id, 'fallo', { resumen: motivo });
      return true;
    }
    this.intentar(r.encargo, vivas, comprobarCandado(r.candado, r.encargo.id, this.c.clave_publica));
    return true;
  }

  // Sesiones que ahora no pueden empezar nada: el buzón se salta sus encargos sin quitarles el turno.
  noPuedenEmpezar(vivas, ahora = Date.now()) {
    const reg = leerJson(this.fRegistro, {});
    const abiertas = new Set((vivas ?? []).map((v) => v.sessionId));
    for (const [n, hasta] of this.aplazadas) if (hasta <= ahora) this.aplazadas.delete(n);
    const no = new Set([...this.trabajando, ...this.aplazadas.keys()]);
    for (const [nombre, s] of Object.entries(reg)) {
      if (s.sessionId && (abiertas.has(s.sessionId) || leerBloqueo(s.sessionId))) no.add(nombre);
      // Carpeta sin git (exclusiva): nadie más entra mientras otra sesión trabaja en ella.
      if ([...this.trabajando].some((n) => n !== nombre && reg[n]?.carpeta === s.carpeta && (s.exclusiva || reg[n].exclusiva))) no.add(nombre);
    }
    return [...no].filter((n) => /^[\p{L}\p{N} _-]{1,40}$/u.test(n)).slice(0, 100);
  }

  async informarSesiones(vivas) {
    const reg = leerJson(this.fRegistro, {});
    const abiertas = new Set((vivas ?? []).map((v) => v.sessionId));
    const sesiones = masRecientes(reg, this.trabajando).map(([nombre, s]) => ({
      nombre, proyecto: s.proyecto, rama: s.rama ?? null, modelo: s.modelo ?? null, esfuerzo: s.esfuerzo ?? null,
      estado: this.trabajando.has(nombre) ? 'ocupada' : abiertas.has(s.sessionId) ? 'abierta' : 'libre',
    }));
    const proyectos = Object.keys(this.c.proyectos ?? {}).filter((k) => PROYECTO_ID.test(k)).slice(0, 200);
    // Versión 4 = este Mac frena las acciones (candado encendido): solo entonces el buzón deja de frenar por palabras.
    const version = this.buzon >= 4 && (this.c.candado_accion ?? true) === true ? 4 : this.buzon3 ? 3 : 2;
    await this.api('/mac/sesiones', { sesiones, version, proyectos }).catch((e) => log('no pude enviar sesiones', e.message));
  }

  // Decide si el encargo puede ir ya, espera o falla. No bloquea el bucle.
  intentar(e, vivas, candado = null) {
    if (caducado(e)) return this.terminar(e, 'fallo', 'El encargo caducó mientras esperaba (más de 24 h).');
    const reg = leerJson(this.fRegistro, {});
    let s = Object.hasOwn(reg, e.sesion) ? reg[e.sesion] : null;
    if (!s && e.nueva) {
      const proyectos = this.c.proyectos ?? {};
      const p = Object.hasOwn(proyectos, e.nueva.proyecto) ? proyectos[e.nueva.proyecto] : null;
      if (!p) return this.terminar(e, 'fallo', proyectoDesconocido(e.nueva.proyecto, Object.keys(proyectos)));
      const rama = e.nueva.rama ?? null;
      const choque = rama && this.sesionConRama(reg, e.nueva.proyecto, rama, e.sesion);
      if (choque) return this.terminar(e, 'fallo', `La rama «${rama}» la está usando ahora la sesión «${choque}». No arranco para que no se pisen.`);
      const w = crearWorktree({ repo: p.carpeta, raiz: this.c.carpeta_worktrees ?? path.join(HOME, 'Proyectos-git'), sesion: e.sesion, id: e.id, rama });
      if (w.error) return this.terminar(e, 'fallo', w.error);
      // Sin git no hay carpeta aparte: se usa la del proyecto, pero ninguna otra sesión puede estar en ella a la vez.
      s = { proyecto: e.nueva.proyecto, carpeta: w.carpeta ?? p.carpeta, rama: w.rama ?? rama, ...(w.carpeta ? { worktree: true } : { exclusiva: true }), sessionId: null, modelo: e.modelo, esfuerzo: e.esfuerzo, actividad: new Date().toISOString() };
      reg[e.sesion] = s; // así un reintento no crea otra carpeta
      escribirJson(this.fRegistro, reg);
    }
    if (!s) return this.terminar(e, 'fallo', `No hay ninguna sesión «${e.sesion}» en este Mac.`);
    if (e.tipo === 'modelo') {
      reg[e.sesion] = { ...s, modelo: e.modelo ?? s.modelo, esfuerzo: e.esfuerzo ?? s.esfuerzo };
      escribirJson(this.fRegistro, reg);
      return this.terminar(e, 'hecho', `«${e.sesion}» usará ${e.modelo ?? s.modelo} ${e.esfuerzo ?? s.esfuerzo ?? ''} desde el próximo encargo.`);
    }
    if (!path.isAbsolute(s.carpeta ?? '') || !fs.existsSync(s.carpeta)) return this.terminar(e, 'fallo', `La carpeta de «${e.sesion}» no existe en este Mac.`);
    const choque = s.rama && this.sesionConRama(reg, s.proyecto, s.rama, e.sesion);
    if (choque) return this.terminar(e, 'fallo', `La rama «${s.rama}» la está usando ahora la sesión «${choque}». Rechazo el encargo para que no se pisen.`);
    // Normalmente el buzón ya no manda estos (lista «no»); si llega uno igual, vuelve a la cola sin perder su turno.
    const mismaCarpeta = [...this.trabajando].find((n) => n !== e.sesion && reg[n]?.carpeta === s.carpeta && (s.exclusiva || reg[n].exclusiva));
    if (mismaCarpeta) return this.devolver(e, `Espera: «${mismaCarpeta}» trabaja en la misma carpeta.`);
    if (vivas === null || this.trabajando.has(e.sesion) || this.trabajando.size >= MAX_A_LA_VEZ) return this.devolver(e, 'Espera su turno en el Mac.');
    const abierta = s.sessionId && (vivas ?? []).some((v) => v.sessionId === s.sessionId);
    if (abierta || (s.sessionId && leerBloqueo(s.sessionId))) return this.devolver(e, `«${e.sesion}» está abierta en tu Mac. El encargo espera a que la cierres.`);
    this.trabajar(e, s, candado);
  }

  // Nombre de otra sesión que está trabajando ahora en esa rama del mismo proyecto, o undefined.
  sesionConRama(reg, proyecto, rama, yo) {
    return [...this.trabajando].find((n) => n !== yo && reg[n]?.proyecto === proyecto && reg[n]?.rama === rama);
  }

  // Devuelve al buzón lo recibido que no puede empezar. Su sesión no se vuelve a pedir en APLAZAR_MS.
  devolver(e, motivo) {
    this.aplazadas.set(e.sesion, Date.now() + APLAZAR_MS);
    log('devuelto', e.id, e.sesion, motivo);
    return this.estado(e.id, 'pendiente', { resumen: motivo });
  }

  // Apunta el encargo como empezado (vistos.json). Lo que solo se recibió no cuenta.
  marcarVisto(id, ahora = Date.now()) {
    const vistos = leerJson(this.fVistos, {});
    for (const [k, v] of Object.entries(vistos)) if (ahora - (v?.inicio ?? v) > 2 * MAX_EDAD_MS) delete vistos[k];
    vistos[id] = { inicio: ahora };
    escribirJson(this.fVistos, vistos);
  }

  async trabajar(e, s, candado = null) {
    this.trabajando.add(e.sesion);
    const sesion = { ...s, modelo: e.modelo ?? s.modelo, esfuerzo: e.esfuerzo ?? s.esfuerzo };
    try {
      const prep = prepararCandado(e, sesion, candado, this.c);
      if (prep) { escribirEstado(prep.estado); this.candados.set(e.id, prep); }
      const args = argumentos(sesion, e, this.c.proyectos?.[sesion.proyecto], await pluginsApagados(this.claude), prep, { reglasCierre: reglasDe(this.c) });
      if (!cogerBloqueo(sesion.sessionId, { encargo: e.id, sesion: e.sesion, desde: new Date().toISOString() })) {
        this.trabajando.delete(e.sesion);
        return await this.devolver(e, `«${e.sesion}» está ocupada. El encargo espera.`);
      }
      // Segunda mirada con el bloqueo ya puesto: tú pudiste abrir la sesión entre medias.
      const vivas = await sesionesVivas(this.claude);
      if (vivas === null || vivas.some((v) => v.sessionId === sesion.sessionId)) {
        return await this.devolver(e, `«${e.sesion}» está abierta en tu Mac. El encargo espera a que la cierres.`);
      }
      // Si el buzón no acepta «en_curso» (cancelado, o sin red), no se lanza nada. Sin red, el buzón lo reencola a los 10 min.
      if (!(await this.estado(e.id, 'en_curso'))) return;
      this.marcarVisto(e.id);
      log('en curso', e.id, e.sesion);
      const gitAntes = e.solo_lectura === true ? estadoGit(sesion.carpeta) : null;
      const gitEjecutaAntes = prep ? gitQueEjecuta(sesion.carpeta) : [];
      const inicio = Date.now();
      this.hijos.set(e.id, null);
      let r = leerResultado(await this.correrClaude(e, sesion, args, textoParaClaude(e, sesion.rama)));
      if (!this.controles.has(e.id)) r = await this.esperarAyudantes(e, sesion, r);
      if (this.controles.has(e.id)) return await this.pausar(e, sesion, r, { sesionNueva: !s.sessionId });
      if (r.estado === 'hecho') r = await this.reglasDeCierre(e, sesion, r, inicio);
      if (e.solo_lectura === true && estadoGit(sesion.carpeta) !== gitAntes) {
        r = { ...r, estado: 'duda', resumen: `⚠️ Era de solo lectura, pero la carpeta ha cambiado (git status distinto). Revísalo antes de seguir.\n\n${r.resumen}`.slice(0, 20000) };
      }
      const reg = leerJson(this.fRegistro, {});
      reg[e.sesion] = { ...sesion, sessionId: r.session_id ?? sesion.sessionId, actividad: new Date().toISOString() };
      escribirJson(this.fRegistro, reg);
      const extra = { coste_usd: r.coste_usd, session_id: r.session_id };
      const conCara = conAccionPendiente(r, prep ? leerPendiente(e.id) : null);
      const nuevos = prep ? gitQueEjecuta(sesion.carpeta).filter((l) => !gitEjecutaAntes.includes(l)).map((l) => l.split('=')[0]) : [];
      if (nuevos.length) conCara.resumen = `⚠️ La sesión cambió ajustes de git que ejecutan programas (${[...new Set(nuevos)].slice(0, 8).join(', ')}). Revísalos con «git config --local --list» antes de usar ese repo.\n\n${conCara.resumen}`.slice(0, 20000);
      // El buzón viejo no conoce «accion_pendiente» (daría 400): solo se manda a uno que anuncia la versión 4.
      if (conCara.accion_pendiente && this.buzon >= 4) extra.accion_pendiente = conCara.accion_pendiente;
      await this.terminar(e, conCara.estado, conCara.resumen, extra, r);
    } catch (err) {
      await this.terminar(e, 'fallo', `Error del Puente: ${err.message}`);
    } finally {
      if (sesion.sessionId) soltarBloqueo(sesion.sessionId);
      this.trabajando.delete(e.sesion);
      for (const m of [this.hijos, this.controles, this.seguimientos, this.ultimoProgreso, this.candados]) m.delete(e.id);
      this.vigia.cerrar(e.id);
      this.topeAvisado.delete(e.id);
      try { cerrarEstado(e.id); } catch {}
    }
  }

  // Reglas del cierre: informe (si hay carpeta_informes) y, solo si están encendidas en «reglas_cierre», HANDOFF.md y Notion. Lo que falte sale como «falta X».
  async reglasDeCierre(e, sesion, r, desde) {
    try {
      const p = this.c.proyectos?.[sesion.proyecto];
      const usadas = [...this.vigia.usadas(e.id)];
      const faltas = faltasDeCierre({ e, desde, proyecto: sesion.proyecto, archivos: await archivosGit(sesion.carpeta),
        tuvoNotion: tieneNotion(p?.mcp), usoNotion: usadas.some((n) => /notion/i.test(n)), raizInformes: rutasDe([this.c.carpeta_informes], HOME)[0], reglas: reglasDe(this.c) });
      return conFaltas(r, faltas);
    } catch (err) { log('no pude comprobar el cierre', err.message); return r; }
  }

  // Pausar: la conversación ya quedó guardada al salir con SIGINT. Parar: antes, un turno corto (2 min) que guarda en git
  // y deja NOTA-PARADA.md. Las dos acaban en «pausado» y se siguen con «retomar» (--resume, misma conversación).
  async pausar(e, sesion, r, { lanzar, sesionNueva = false } = {}) {
    const control = this.controles.get(e.id);
    // Pausa en los primeros segundos de una sesión nueva: sin resultado no hay conversación guardada, y retomar con ese
    // id fallaría siempre. Se deja sin id: al retomar empieza de nuevo.
    const sid = r.session_id ?? (sesionNueva ? null : sesion.sessionId);
    const reg = leerJson(this.fRegistro, {});
    reg[e.sesion] = { ...sesion, sessionId: sid, actividad: new Date().toISOString() };
    escribirJson(this.fRegistro, reg);
    let coste = r.coste_usd ?? 0;
    let resumen = 'Pausado por ti. Se sigue con «retomar» (misma conversación).';
    if (control === 'parar') {
      if (e.solo_lectura === true) resumen = 'Parado por ti. Era de solo lectura: no había nada que guardar.';
      else if (!sid) resumen = 'Parado por ti nada más empezar: no había nada que guardar.';
      else {
        log('guardando antes de parar', e.id, e.sesion);
        const args = argumentos({ ...sesion, sessionId: sid }, { ...e, texto: TEXTO_PARAR, contexto: null },
          this.c.proyectos?.[sesion.proyecto], await pluginsApagados(this.claude), this.candados.get(e.id), { revision: false });
        const salida = await this.correrClaude(e, sesion, args, TEXTO_PARAR, { duracionMs: 2 * 60 * 1000, lanzar });
        const r2 = leerResultado(salida);
        coste += r2.coste_usd ?? 0;
        resumen = salida.cortado || r2.estado === 'fallo'
          ? 'Parado por ti: no guardó en 2 minutos y se cortó. Revisa la carpeta antes de retomar.'
          : `Parado por ti: guardó su trabajo (NOTA-PARADA.md y commit WIP si la rama lo permite).\n\n${r2.resumen}`;
      }
    }
    // Hasta 3 intentos: si se pierde, el encargo se queda «Pausando…» en el buzón y el Mac ya lo soltó.
    const datos = { resumen: resumen.slice(0, 20000), session_id: sid, coste_usd: Math.round(coste * 1e4) / 1e4 || null };
    for (let i = 0; i < 3 && !(await this.estado(e.id, 'pausado', datos)); i++) await new Promise((ok) => setTimeout(ok, 2000 * (i + 1)));
    avisar(`Puente · ${e.sesion}: ${control === 'parar' ? 'parado' : 'pausado'}`, resumen);
    log(control === 'parar' ? 'parado' : 'pausado', e.id, e.sesion);
  }

  // No se da por acabado un encargo con ayudantes trabajando: se espera a que acaben y se vuelve a llamar a la sesión
  // (--resume) para que revise lo que hicieron. Como mucho 3 vueltas y hasta las 6 h del encargo; si no, «duda» con lo que pasa.
  async esperarAyudantes(e, sesion, r, { ps = listarProcesos, pausaMs = 30000, hasta = Date.now() + MAX_DURACION_MS, lanzar } = {}) {
    let coste = r.coste_usd ?? 0;
    for (let vuelta = 0; vuelta < 3 && !this.controles.has(e.id); vuelta++) {
      let vivos = ayudantesVivos(e.id, await ps());
      if (!vivos.length && !(r.estado === 'hecho' && r.ayudantes > 0)) break;
      if (vivos.length) log('espera ayudantes', e.id, e.sesion, vivos.length);
      while (vivos.length && Date.now() < hasta && !this.controles.has(e.id)) {
        await new Promise((ok) => setTimeout(ok, pausaMs));
        vivos = ayudantesVivos(e.id, await ps());
      }
      if (this.controles.has(e.id)) break;
      if (vivos.length) {
        return { ...r, estado: 'duda', coste_usd: coste, resumen: `⚠️ Quedan ${vivos.length} ayudantes trabajando después de 6 h (procesos ${vivos.slice(0, 5).join(', ')}). No lo doy por acabado: míralo en el Mac.\n\n${r.resumen}`.slice(0, 20000) };
      }
      const s2 = { ...sesion, sessionId: r.session_id ?? sesion.sessionId };
      const args = argumentos(s2, { ...e, texto: AVISO_AYUDANTES, contexto: null }, this.c.proyectos?.[s2.proyecto], await pluginsApagados(this.claude), this.candados.get(e.id), { revision: false });
      if (this.controles.has(e.id)) break; // pidieron pausar mientras se preparaba: no se lanza otro turno
      const r2 = leerResultado(await this.correrClaude(e, sesion, args, AVISO_AYUDANTES, { lanzar }));
      coste += r2.coste_usd ?? 0;
      r = { ...r2, session_id: r2.session_id ?? r.session_id };
    }
    if (r.estado === 'hecho' && r.ayudantes > 0) {
      r = { ...r, estado: 'duda', resumen: `⚠️ La sesión dice que aún tiene ${r.ayudantes} ayudantes en marcha. No lo doy por acabado.\n\n${r.resumen}`.slice(0, 20000) };
    }
    return { ...r, coste_usd: coste || r.coste_usd };
  }

  async terminar(e, estado, resumen, extra = {}, repaso = {}) {
    await this.estado(e.id, estado, { resumen, ...extra });
    const coste = extra.coste_usd != null ? ` · ${extra.coste_usd.toFixed(2)} $` : '';
    const falta = repaso.faltan ? ` · falta ${repaso.faltan}` : '';
    if (e.tipo !== 'modelo') avisar(`Puente · ${e.sesion}: ${estado}${falta}${coste}`, resumen);
    log(estado, e.id, e.sesion);
    // Línea que lee la app del Puente para avisar de lo que falta.
    if (repaso.faltan) log('falta', e.id, `${e.sesion} · ${repaso.faltan} de ${repaso.puntos} puntos sin hacer`);
    const tope = topeDe(e);
    // Línea que lee el vigilante para avisar al iPhone. Si ya avisó en directo (progreso), no se repite.
    if (tope && extra.coste_usd >= tope * 0.8 && !this.topeAvisado.has(e.id)) log('tope', e.id, `${e.sesion} · ${extra.coste_usd.toFixed(2)} de ${tope} $`);
  }

  async correr() {
    log('puente en marcha', this.c.equipo);
    for (;;) {
      let hubo = false;
      try { hubo = await this.vuelta(); } catch (err) { log('vuelta fallida', err.message); }
      await new Promise((r) => setTimeout(r, hubo ? 500 : (this.c.intervalo_s ?? 10) * 1000));
    }
  }
}

function log(...a) { console.log(new Date().toISOString(), ...a); }

export function proyectoDesconocido(proyecto, conocidos) {
  return `No conozco el proyecto «${proyecto}» en este Mac. Conozco: ${conocidos.join(', ') || 'ninguno'}. `
    + `Para darlo de alta: añade en ${path.join(DIR_CONFIG, 'config.json')}, dentro de "proyectos", `
    + `"${proyecto}": {"carpeta": "/ruta/del/repo"}, y reinicia el Puente cuando no trabaje nada.`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const config = leerJson(path.join(DIR_CONFIG, 'config.json'), null);
  for (const k of ['equipo', 'url', 'llave', 'clave_publica']) {
    if (!config?.[k]) { console.error(`Falta «${k}» en ${path.join(DIR_CONFIG, 'config.json')}`); process.exit(1); }
  }
  const malaUrl = problemaDeUrl(config.url);
  if (malaUrl) { console.error(`«url» en ${path.join(DIR_CONFIG, 'config.json')} ${malaUrl}. No arranco para que la llave de este equipo no llegue a una dirección ajena.`); process.exit(1); }
  new Puente(config).correr();
}
