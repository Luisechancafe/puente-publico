// Git sin sorpresas (revisión de seguridad, CRÍTICO 1). El Puente y el hook llaman a git FUERA de la
// jaula sobre un repo cuya configuración (.git/config) puede escribir la sesión. Varios ajustes hacen que git ejecute
// un programa: core.fsmonitor, los hooks, los filtros de .gitattributes (filter.<n>.clean/smudge/process), textconv,
// el diff externo y gpg.program. Aquí se apagan todos para cada llamada. Toda llamada a git del Mac pasa por aquí
// (lo comprueba mac/revision.test.mjs).
import { execFile, execFileSync } from 'node:child_process';

const FIJOS = [['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null'], ['log.showSignature', 'false']];
export const OPC_GIT = FIJOS.flatMap(([k, v]) => ['-c', `${k}=${v}`]);
/** Para «git diff», «git log -p» y «git show»: sin programas de conversión ni de comparación. */
export const OPC_DIFF = ['--no-ext-diff', '--no-textconv'];
/** Lo mismo, para pegarlo en --log-opts de gitleaks (que llama a «git log -p» por dentro). */
export const OPC_LOG = OPC_DIFF.join(' ');

/**
 * Entorno para git (y para lo que llame a git por dentro, como gitleaks): los ajustes fijos y, vacíos, los filtros que
 * haya en la configuración (no hay forma de apagarlos todos de una vez: se leen sus nombres; «git config --list» no
 * ejecuta nada). Va por entorno (GIT_CONFIG_COUNT) y no solo con -c porque así llega también a los git que lanza
 * gitleaks y vale para nombres de filtro con «=».
 * shortcut: entre leer los nombres y la llamada pasa un instante en el que la sesión podría añadir un filtro nuevo;
 * cierre completo = lanzar estos git en una jaula que no deje ejecutar otros programas.
 */
export function entornoGit(dir, base = process.env) {
  const pares = [...FIJOS];
  try {
    const lista = execFileSync('git', [...OPC_GIT, '-C', dir, 'config', '--list', '-z'], { encoding: 'utf8', timeout: 10000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const nombres = new Set();
    for (const e of lista.split('\0')) { const m = /^filter\.(.+)\.(clean|smudge|process)$/s.exec(e.split('\n')[0]); if (m) nombres.add(m[1]); }
    for (const n of nombres) pares.push([`filter.${n}.clean`, ''], [`filter.${n}.smudge`, ''], [`filter.${n}.process`, ''], [`filter.${n}.required`, 'false']);
  } catch { /* sin git o sin repo: quedan los fijos */ }
  const env = { ...base, GIT_CONFIG_COUNT: String(pares.length), GIT_TERMINAL_PROMPT: '0' };
  pares.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
}

/** git -C dir …, en espera. Lanza un error si git falla, como execFileSync. */
export function gitSeguro(dir, args, opciones = {}) {
  return execFileSync('git', [...OPC_GIT, '-C', dir, ...args], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'], ...opciones, env: entornoGit(dir) });
}

/** Lo mismo sin frenar el bucle: promesa con la salida, o null si git falla. */
export function gitSeguroAsinc(dir, args, opciones = {}) {
  return new Promise((ok) => {
    execFile('git', [...OPC_GIT, '--no-optional-locks', '-C', dir, ...args], { timeout: 20000, maxBuffer: 8 * 1024 * 1024, ...opciones, env: entornoGit(dir) }, (err, out) => ok(err ? null : out));
  });
}
