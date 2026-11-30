#!/usr/bin/env node
// Hook PreToolUse y PostToolUse de las sesiones del Puente (lo pone mac/puente.mjs con --settings; no toca las
// sesiones que abre el usuario a mano). Antes de cada herramienta: la clasifica por lo que HACE (mac/candado.mjs),
// la apunta en el diario, guarda copia del fichero que se va a cambiar y, si pide la cara, la frena salvo que haya
// una aprobación de un solo uso para esa orden exacta. Después: tapa las claves de la salida.
// Si algo falla al decidir, NO se ejecuta (falla cerrado).
//
// Adaptado de Suparagent (Apache-2.0), ver NOTICE: backend/app/services/decision_log.py (diario de decisiones:
// una línea por decisión, sin la entrada completa y con las claves quitadas) y approval_allowlist.py (aprobación exacta).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { accionDe, carpetasExtraDe, clasificar, sha256, tapar, taparJson } from './candado.mjs';
import { entornoGit, gitSeguro, OPC_DIFF, OPC_LOG } from './git-seguro.mjs';

const HOME = os.homedir();
// Mismas carpetas que mac/puente.mjs (no se importa: este hook corre en cada herramienta y tiene que arrancar rápido).
export const DIR_CONFIG = process.env.PUENTE_CONFIG || path.join(HOME, '.config/puente');
export const DIR_ESTADO = process.env.PUENTE_ESTADO || path.join(HOME, '.local/state/puente');
export const FICHERO_HOOK = fileURLToPath(import.meta.url);
const DIR_CANDADO = () => path.join(DIR_ESTADO_AHORA(), 'candado');
// Las pruebas cambian PUENTE_ESTADO entre casos: se lee cada vez.
const DIR_ESTADO_AHORA = () => process.env.PUENTE_ESTADO || path.join(HOME, '.local/state/puente');
const ID = /^enc_[\w-]{1,60}$/; // sin barras ni puntos: es parte del nombre de un fichero
export const APROBACION_MS = 30 * 60 * 1000;
const MAX_COPIA = 20 * 1024 * 1024;
const MAX_APROBABLE = 1500; // letras de una orden que se puede aprobar: cabe entera en la tarjeta
// Letras de control (menos tabulador y salto de línea), invisibles o que cambian el sentido de lectura.
const RARAS = /[\u0000-\u0008\u000b-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;

const fichero = (encargo, sufijo) => {
  if (!ID.test(encargo ?? '')) throw new Error('encargo no válido');
  return path.join(DIR_CANDADO(), `${encargo}${sufijo}`);
};
function escribir(f, datos, flag = 'w') {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, JSON.stringify(datos), { mode: 0o600, flag });
}

// ---------- estado de un encargo (lo escribe el Puente al lanzarlo; el hook solo lo lee) ----------

/** { encargo, sesion, equipo, proyecto, carpeta, rama, raices, modo: 'accion'|'apagado', candado, apunta, guardian, jaula, conectores,
 *    aprobacion: { sha256, caduca } | null } */
export const escribirEstado = (estado) => escribir(fichero(estado.encargo, '.json'), estado);
export const leerEstado = (encargo) => JSON.parse(fs.readFileSync(fichero(encargo, '.json'), 'utf8'));
/** La última acción que el candado frenó en este encargo ({ comando, sha256, herramienta, motivo, n }) o null. */
export function leerPendiente(encargo) {
  try { return JSON.parse(fs.readFileSync(fichero(encargo, '.pendiente.json'), 'utf8')); } catch { return null; }
}
export function limpiarEstado(encargo) {
  for (const s of ['.json', '.pendiente.json', '.gastada']) fs.rmSync(fichero(encargo, s), { force: true });
}
/** Al acabar un encargo: se borra su estado, pero NO la marca de aprobación gastada. Así, si ese mismo encargo volviera a
 * correr (pausa y vuelta, reintento), su aprobación de un solo uso no se podría usar otra vez. Las marcas viejas (7 días) se limpian. */
export function cerrarEstado(encargo, ahora = Date.now()) {
  for (const s of ['.json', '.pendiente.json']) fs.rmSync(fichero(encargo, s), { force: true });
  try {
    for (const n of fs.readdirSync(DIR_CANDADO()).filter((x) => x.endsWith('.gastada'))) {
      const f = path.join(DIR_CANDADO(), n);
      if (ahora - fs.statSync(f).mtimeMs > 7 * 24 * 3600 * 1000) fs.rmSync(f, { force: true });
    }
  } catch { /* sin carpeta: nada que limpiar */ }
}

/** Huella de una acción: la orden exacta y, si nombra o ejecuta ficheros que existen (guiones, package.json, datos que
 * envía), también lo que hay dentro de cada uno. Así, aprobado «bash tmp/x.sh», cambiar tmp/x.sh deja la aprobación sin
 * valor. Sin ficheros, es la huella de la orden a secas.
 * shortcut: se mira justo antes de ejecutar; un programa que cambie el guion en ese mismo instante no se ve. */
export function huellaAccion(accion, ficheros = []) {
  const partes = [];
  for (const f of [...new Set(ficheros)].sort().slice(0, 500)) {
    try {
      const st = fs.statSync(f);
      if (st.isFile()) partes.push(`${f}\n${st.size <= MAX_COPIA ? sha256(fs.readFileSync(f)) : `grande:${st.size}:${st.mtimeMs}`}`);
    } catch { /* no existe: si aparece después, la huella cambia */ }
  }
  return partes.length ? sha256(`${accion}\n\u0000${partes.join('\n')}`) : sha256(accion);
}

/** Gasta la aprobación de un solo uso: true solo la primera vez, y solo para esa orden exacta dentro de plazo. */
export function gastarAprobacion(estado, huella, ahora = Date.now()) {
  const a = estado.aprobacion;
  if (!a || a.sha256 !== huella || !(ahora < a.caduca)) return false;
  try { escribir(fichero(estado.encargo, '.gastada'), { huella, cuando: new Date(ahora).toISOString() }, 'wx'); return true; } catch { return false; }
}

// ---------- diario (recibo de cada acción) ----------

const dia = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export function apuntar(estado, linea, ahora = new Date()) {
  try {
    const dir = path.join(DIR_ESTADO_AHORA(), 'diario');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = path.join(dir, `${dia(ahora)}.jsonl`);
    fs.appendFileSync(f, `${JSON.stringify({ fecha: ahora.toISOString(), equipo: estado.equipo, sesion: estado.sesion, encargo: estado.encargo, ...linea })}\n`, { mode: 0o600 });
  } catch { /* el diario nunca frena una herramienta */ }
}
const corto = (t, n = 300) => { const s = tapar(String(t)).texto.replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}… (+${s.length - n})` : s; };

// ---------- copia previa (Deshacer) ----------

/** Guarda cómo estaba el fichero antes de cambiarlo. Devuelve el id para `node mac/deshacer.mjs <id>`, o null. */
export function copiaPrevia(ruta, estado, ahora = new Date()) {
  try {
    const id = `${ahora.toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
    const dir = path.join(DIR_ESTADO_AHORA(), 'copias', id);
    let existia = false, guardada = false;
    try {
      const s = fs.statSync(ruta);
      if (!s.isFile()) return null;
      existia = true;
      if (s.size <= MAX_COPIA) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.copyFileSync(ruta, path.join(dir, 'antes')); fs.chmodSync(path.join(dir, 'antes'), 0o600); guardada = true; }
    } catch (e) { if (e.code !== 'ENOENT') return null; }
    escribir(path.join(dir, 'meta.json'), { id, ruta, existia, guardada, fecha: ahora.toISOString(), encargo: estado.encargo, sesion: estado.sesion });
    return existia && !guardada ? null : id; // demasiado grande: no hay copia que restaurar
  } catch { return null; }
}

// ---------- claves en un commit ----------

function gitleaksDe(estado) {
  return [estado.gitleaks, '/opt/homebrew/bin/gitleaks', '/usr/local/bin/gitleaks'].find((g) => g && fs.existsSync(g)) ?? null;
}
const hallazgos = (salida) => { try { return [...new Set(JSON.parse(salida).map((x) => `${x.RuleID}${x.File ? ` en ${x.File}` : ''} (línea ${x.StartLine})`))].slice(0, 10); } catch { return ['clave sin identificar']; } };
const OPCIONES_GITLEAKS = ['--redact', '--no-banner', '--no-color', '--exit-code', '3', '--report-format', 'json', '--report-path', '-', '--log-level', 'error', '--timeout', '25'];

/** Lo que se va a guardar en el commit pasado por gitleaks: las líneas añadidas en ficheros que git ya sigue (lo
 * preparado con «git add» y lo que cogería «commit -a»). Un fichero nuevo añadido en la misma orden no se ve aquí:
 * lo caza clavesAlSubir antes de que salga del Mac. Devuelve las reglas que saltaron (sin el valor), [] si está
 * limpio y null si no se pudo mirar. */
export function clavesEnCommit(dir, estado) {
  const gitleaks = gitleaksDe(estado);
  if (!gitleaks) return null;
  const git = (...a) => gitSeguro(dir, a, { maxBuffer: 64 * 1024 * 1024 });
  let diff = '';
  try { diff = git('diff', 'HEAD', ...OPC_DIFF, '--no-color', '-U0'); } catch { try { diff = git('diff', '--cached', ...OPC_DIFF, '--no-color', '-U0'); } catch { return null; } }
  const texto = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n');
  if (!texto.trim()) return [];
  try {
    execFileSync(gitleaks, ['stdin', ...OPCIONES_GITLEAKS], { input: texto, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30000, cwd: dir, stdio: ['pipe', 'pipe', 'ignore'] });
    return [];
  } catch (e) { return e.status === 3 ? hallazgos(e.stdout) : null; }
}

/** Los commits que aún no están en el servidor, pasados por gitleaks antes de subirlos. Mismo resultado que arriba. */
export function clavesAlSubir(dir, estado) {
  const gitleaks = gitleaksDe(estado);
  if (!gitleaks) return null;
  const git = (...a) => gitSeguro(dir, a).trim();
  let rango = '-20'; // sin nada con qué comparar: los últimos 20
  // Lo que no está todavía en ninguna rama del servidor.
  try { if (git('for-each-ref', '--count=1', 'refs/remotes')) rango = 'HEAD --not --remotes'; } catch { return null; }
  try {
    execFileSync(gitleaks, ['git', ...OPCIONES_GITLEAKS, `--log-opts=${rango} ${OPC_LOG}`, dir], { env: entornoGit(dir), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] });
    return [];
  } catch (e) { return e.status === 3 ? hallazgos(e.stdout) : null; }
}

// ---------- decidir ----------

const frenar = (motivo) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: motivo } });
const permitir = (motivo) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: motivo } });

/** Antes de una herramienta. Devuelve la respuesta del hook (o null = sigue el camino normal de permisos). */
export function antes(j, estado, { ahora = Date.now(), mirarCommit = clavesEnCommit, mirarSubida = clavesAlSubir } = {}) {
  const herramienta = String(j.tool_name ?? ''), entrada = j.tool_input ?? {};
  const ctx = { cwd: typeof j.cwd === 'string' && j.cwd ? j.cwd : estado.carpeta, carpeta: estado.carpeta, raices: estado.raices, home: HOME,
    protegidas: [DIR_CONFIG, DIR_ESTADO_AHORA()].map((d) => { try { return fs.realpathSync(d); } catch { return d; } }), rama: estado.rama, jaula: estado.jaula === true, ficheros: [], conectores: estado.conectores };
  const r = clasificar(herramienta, entrada, ctx);
  const accion = accionDe(herramienta, entrada);
  const que = typeof entrada.command === 'string' ? corto(accion) : `${herramienta} ${corto(entrada.file_path ?? entrada.notebook_path ?? entrada.url ?? entrada.pattern ?? entrada.query ?? '', 200)}`.trim();
  const linea = { herramienta, que, nivel: r.claves ? 'claves' : r.nivel, ...(r.motivo ? { motivo: corto(r.motivo, 200) } : {}), ...(r.sinVuelta ? { sin_vuelta: true } : {}) };
  const pasa = (decide, extra = {}) => { apuntar(estado, { ...linea, decide, resultado: 'pasa', ...extra }, new Date(ahora)); return null; };
  const frena = (decide, texto) => { apuntar(estado, { ...linea, decide, resultado: 'frenado' }, new Date(ahora)); return frenar(texto); };
  const escribeEn = `Puedes escribir sin preguntar en tu carpeta de trabajo (${estado.carpeta}) y en estas otras carpetas (${carpetasExtraDe(estado.raices, estado.carpeta).join(', ') || 'ninguna'}).`;

  // Antes de subir una rama: si algún commit que va a salir lleva una clave, no sale.
  const clavesQueSalen = () => {
    if (!r.push || estado.guardian === false) return null;
    const claves = mirarSubida(r.push, estado);
    return claves?.length ? frena('gitleaks', `CLAVES EN LO QUE VAS A SUBIR: gitleaks ve ${claves.length === 1 ? 'una posible clave' : 'posibles claves'} en commits que aún no están en el servidor (${claves.join('; ')}). `
      + 'No subas la rama así. Quita la clave del fichero y del commit donde entró (rehaz ese commit). Si es un dato de prueba inventado, márcalo en esa línea con el comentario «gitleaks:allow». Si la clave es de verdad, dilo en tu resultado: habrá que cambiarla.') : null;
  };
  if (r.claves) {
    if (estado.guardian === false) return pasa('guardián de claves apagado');
    return frena('regla', `CLAVES: ${r.motivo}. Las sesiones del Puente no leen ni tocan ficheros de claves, y esto no se puede aprobar por este canal. `
      + 'No busques otra forma de leerlo. Si el trabajo no puede seguir sin esa clave, termina en «duda» y di qué clave hace falta (por su nombre, nunca su valor).');
  }
  if (estado.candado === false) return pasa('candado del Mac apagado', copia(herramienta, r, estado, ahora));
  if (r.nivel === 'prohibido') {
    return frena('regla', `PROHIBIDO por el Puente: ${r.motivo}. Esto no se hace por este canal, ni con aprobación. No busques otra forma de hacer lo mismo. `
      + 'Si hace falta, termina en «duda» y explica qué tendrías que hacer tú a mano.');
  }
  if (r.nivel === 'cara') {
    if (estado.modo === 'apagado') return pasa('candado apagado en la app', copia(herramienta, r, estado, ahora));
    const fuga = clavesQueSalen();
    if (fuga) return fuga;
    const huella = huellaAccion(accion, ctx.ficheros);
    if (gastarAprobacion(estado, huella, ahora)) {
      apuntar(estado, { ...linea, decide: 'quien administra el Puente, con su cara', resultado: 'pasa', huella: huella.slice(0, 12), sin_vuelta: true, ...copia(herramienta, r, estado, ahora) }, new Date(ahora));
      return permitir('Aprobado con la cara de quien administra el Puente para esta orden exacta, una sola vez.');
    }
    if (estado.apunta === true) return pasa('solo apunta (habría pedido la cara)', copia(herramienta, r, estado, ahora));
    // Solo se puede aprobar lo que el usuario va a ver ENTERO y TAL CUAL en su tarjeta: ni órdenes largas (se cortarían),
    // ni con algo que parezca una clave (se taparía), ni con letras invisibles o de control (esconderían parte).
    const noAprobable = accion.length > MAX_APROBABLE ? `es demasiado larga para enseñarla entera (más de ${MAX_APROBABLE} letras)`
      : tapar(accion).n ? 'lleva algo que parece una clave'
      : RARAS.test(accion) ? 'lleva letras invisibles o de control' : null;
    const n = (leerPendiente(estado.encargo)?.n ?? 0) + 1;
    if (noAprobable) {
      escribir(fichero(estado.encargo, '.pendiente.json'), { comando: null, sha256: null, herramienta, motivo: `${r.motivo}; además ${noAprobable}, así que no se puede aprobar tal cual`, n });
      return frena('regla', `NECESITA TU CARA, pero así no se puede aprobar: la orden ${noAprobable}. Motivo del freno: ${r.motivo}. `
        + 'No busques otra forma de hacer lo mismo. Si de verdad hace falta, prepárala corta y sin claves (los datos, en un fichero de tu carpeta) y vuelve a intentarlo, o termina en «duda» y explica qué tendrías que hacer tú a mano.');
    }
    escribir(fichero(estado.encargo, '.pendiente.json'), { comando: accion, sha256: huella, herramienta, motivo: r.motivo, n });
    if (r.ilegible) {
      return frena('regla', `EL PUENTE NO PUEDE LEER ESTO: ${r.motivo}. No lo intentes de otra forma parecida (ni -c, ni -e, ni código por la entrada). `
        + 'Para cambiar ficheros usa las herramientas Edit y Write. Para ejecutar código, escríbelo en un fichero dentro de tu carpeta de trabajo y ejecútalo '
        + '(por ejemplo «python3 tmp/paso.py» o «node tmp/paso.mjs»). Si tiene que ser tal cual, termina en «duda»: quien administra el Puente verá esta orden exacta y podrá aprobarla una vez.');
    }
    return frena('regla', `NECESITA TU CARA: ${corto(accion, 500)}\nMotivo: ${r.motivo}. El Puente no hace esto sin que quien administra el Puente lo apruebe con Face ID. `
      + `No busques otra forma de hacer lo mismo. ${/escribe|cambia/.test(r.motivo) ? `${escribeEn} ` : ''}`
      + 'Si de verdad hace falta, termina ahora en «duda» y explica para qué: quien administra el Puente verá esta orden exacta y, si dice que sí, podrás repetirla TAL CUAL, una sola vez.');
  }
  const fuga = clavesQueSalen();
  if (fuga) return fuga;
  // Libre. Un commit se mira antes con gitleaks: si lleva una clave, no se guarda.
  if (r.commit && estado.guardian !== false) {
    const claves = mirarCommit(r.commit, estado);
    if (claves?.length) {
      return frena('gitleaks', `CLAVES EN EL COMMIT: gitleaks ve ${claves.length === 1 ? 'una posible clave' : 'posibles claves'} en lo que vas a guardar (${claves.join('; ')}; la línea es la del texto añadido). `
        + 'No hagas el commit así. Si es una clave de verdad, quítala del fichero (y no la copies en ningún sitio). Si es un dato de prueba inventado, márcalo en esa misma línea con el comentario «gitleaks:allow» y repite.');
    }
    return pasa(claves === null ? 'regla (gitleaks no pudo mirar el commit)' : 'regla');
  }
  return pasa('regla', copia(herramienta, r, estado, ahora));
}

function copia(herramienta, r, estado, ahora) {
  if (!r.ruta) return {};
  const id = copiaPrevia(r.ruta, estado, new Date(ahora));
  return id ? { deshacer: id } : {};
}

/** Después de una herramienta: tapa lo que parezca una clave antes de que la lea la sesión. */
export function despues(j, estado) {
  if (estado.guardian === false || j.tool_name === 'StructuredOutput' || j.tool_response == null) return null;
  const { valor, n } = taparJson(j.tool_response);
  if (!n) return null;
  apuntar(estado, { herramienta: String(j.tool_name), que: 'salida', nivel: 'claves', decide: 'regla', resultado: `${n} ${n === 1 ? 'clave tapada' : 'claves tapadas'} en la salida` });
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: valor } };
}

// ---------- entrada del hook ----------

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let texto = '';
  process.stdin.on('data', (d) => { texto += d; });
  process.stdin.on('end', () => {
    const encargo = process.env.PUENTE_ENCARGO;
    if (!encargo) return; // no es una sesión del Puente: este hook no opina
    let j = null;
    try {
      j = JSON.parse(texto);
      if (!j || typeof j !== 'object') throw new Error('entrada del hook no válida');
      const estado = leerEstado(encargo);
      const salida = j.hook_event_name === 'PostToolUse' ? despues(j, estado) : j.hook_event_name === 'PreToolUse' ? antes(j, estado) : null;
      if (salida) console.log(JSON.stringify(salida));
    } catch (e) {
      // Falla cerrado: si no se pudo decidir, la herramienta no se ejecuta. (Después de ejecutarla ya no hay nada que frenar.)
      if (j?.hook_event_name !== 'PostToolUse') console.log(JSON.stringify(frenar(`El candado del Puente no pudo decidir (${String(e.message).slice(0, 200)}). Por seguridad, no se ejecuta. Termina en «duda» y avisa de este error.`)));
    }
  });
}
