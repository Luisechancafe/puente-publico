// Terminal dentro de Puente. Sin dependencias nativas: `ssh -tt` (el otro equipo pone el terminal de verdad; aquí van tuberías).
// Protección, por capas (todas a la vez):
//   1. Apagada si falta <centro>/terminal.json (los equipos NO están en el código: nombre → usuario@dirección,
//      con «ssh » delante si se quiere, o «local» para el Mac donde corre Puente). Ejemplo: terminal.ejemplo.json.
//      terminal.json lleva además «logins» (cuentas de Tailscale que pueden entrar) y «llaves» (ids de las llaves de Face ID apuntadas
//      a mano con el Mac delante). Si falta cualquiera de las dos listas, o está vacía, el terminal sigue apagado.
//   2. Solo por `tailscale serve`: petición a 127.0.0.1 con la cabecera Tailscale-User-Login de una cuenta de «logins».
//      Esto protege de la RED (otra web, otro aparato, otra cuenta), NO de un programa de este Mac: un proceso local puede
//      inventarse la cabecera. Contra eso la barrera es la capa 3 (la llave apuntada), no esta.
//   3. Cada sesión nace con Face ID / Touch ID de una llave de la lista «llaves» (reto atado a ese equipo) y caduca sola: 10 min en total, 3 min sin teclear.
//      Escribir y leer piden DOS cosas: el id de la sesión (en el cuerpo, nunca en la dirección) y la llave que el Mac dio al aparato que puso la cara (cookie).
//   4. Una sola sesión a la vez. El equipo se elige por nombre de la lista; ningún nombre ni dirección pasa por un shell intermedio (spawn con lista de argumentos).
//      El cierre a los 10 minutos NO depende de que la app siga preguntando: hay un reloj propio que mata el proceso.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawn as lanzar } from 'node:child_process';
import { homedir } from 'node:os';

export const VIDA_MAX = 10 * 60_000, VIDA_QUIETA = 3 * 60_000, MAX_BUFFER = 200_000, MAX_ENTRADA = 4096;
const DESTINO = /^(?:[\w.-]{1,40}@)?[\w.:-]{1,80}$/;
export const LOCAL = 'local';
// El Mac donde corre Puente: un shell de verdad con su pseudo-terminal, sin shell intermedio ni nada de lo escrito en la línea de órdenes (el guion de `expect` es una constante).
// `script` no vale: se niega a arrancar si su entrada es una tubería de Node («Operation not supported on socket»). `expect` viene con macOS y sale limpio al hacer `exit`.
export const ARGS_LOCAL = ['/usr/bin/expect', '-c', 'spawn -noecho /bin/zsh -il; interact'];
// Las tres últimas opciones: que la sesión no dependa de lo que diga ~/.ssh/config (ni agente prestado, ni túneles, ni órdenes locales).
export const argsSsh = (destino) => ['ssh', '-tt', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15',
  '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no', '-e', 'none', '--', destino];
export const RELOJ_MS = 5_000;
const no = (codigo, msg) => Object.assign(new Error(msg), { codigo });
const sha = (x) => createHash('sha256').update(String(x)).digest();
const igual = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(sha(a), sha(b));

// { equipos: { "mac-casa": "local", "portatil": "ssh tu-usuario@tu-portatil" }, logins: [cuenta, …], llaves: [id, …] }
//   → { equipos: Map(NOMBRE EN MAYÚSCULAS → destino | «local»), nombres: Map(NOMBRE EN MAYÚSCULAS → nombre como se escribió), logins, llaves }
//   → null (apagado) si no hay equipos, cuentas o llaves válidas. Un id de llave es base64url: un texto de relleno («pega aquí…») no cuenta; tampoco el login «…@ejemplo.com» ni los destinos «tu-usuario» / «tu-portatil» del ejemplo.
export function cargarEquipos(fichero) {
  if (!fichero || !existsSync(fichero)) return null;
  let j; try { j = JSON.parse(readFileSync(fichero, 'utf8')); } catch { return null; }
  const eq = new Map(), nombres = new Map();
  for (const [n, d0] of Object.entries(j?.equipos ?? {})) {
    const d = typeof d0 === 'string' ? d0.trim().replace(/^ssh\s+/, '') : '';
    if ((d === LOCAL || DESTINO.test(d)) && !d.startsWith('-') && !/tu-usuario|tu-portatil/i.test(d) && /^[\w .-]{1,30}$/.test(n)) { eq.set(n.trim().toUpperCase(), d); nombres.set(n.trim().toUpperCase(), n.trim()); }
  }
  const lista = (x, forma) => (Array.isArray(x) ? x.filter((v) => typeof v === 'string' && forma.test(v)) : []);
  const logins = lista(j.logins, /^\S{3,100}$/).filter((v) => !/@(ejemplo|example)\.com$/i.test(v)), llaves = lista(j.llaves, /^[\w-]{16,400}$/);
  return eq.size && logins.length && llaves.length ? { equipos: eq, nombres, logins, llaves } : null;
}

const local = (ip) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
export const cuentaTailscale = (req) => String(req.headers['tailscale-user-login'] ?? '').trim().slice(0, 100);
// `tailscale serve` llega por 127.0.0.1 y añade X-Forwarded-For en todas las peticiones: esa cabecera no dice nada, no se mira.
export function viaTailscale(req, logins = []) {
  const login = cuentaTailscale(req);
  return local(req.socket?.remoteAddress) && !!login && logins.includes(login);
}

export function crearTerminal({ config, spawn = lanzar, ahora = Date.now }) {
  let s = null;  // { id, equipo, proc, buf, base, vivo, nace, ultimo, motivo, reloj }
  const cerrar = (motivo) => { if (!s) return; s.vivo = false; s.motivo ||= motivo; clearInterval(s.reloj); try { s.proc.kill('SIGTERM'); } catch {} };
  const revisar = () => {
    if (s?.vivo && (ahora() - s.nace > VIDA_MAX)) cerrar('Se cerró sola a los 10 minutos. Abre otra con Face ID.');
    else if (s?.vivo && (ahora() - s.ultimo > VIDA_QUIETA)) cerrar('Se cerró sola: llevaba 3 minutos sin usarse.');
  };
  const poner = (t) => { s.buf += t; if (s.buf.length > MAX_BUFFER) { const q = s.buf.length - MAX_BUFFER; s.buf = s.buf.slice(q); s.base += q; } };
  const dueno = (id, llave) => {
    revisar();
    if (!s || !igual(id, s.id)) throw no(404, 'Esa sesión ya no existe. Abre otra.');
    if (!igual(llave, s.llave)) throw no(403, 'Esta sesión se abrió con la cara en otro aparato. Abre otra aquí.');
    return s;
  };
  return {
    activo: !!config,
    equipos: () => (config ? [...config.equipos.keys()].map((k) => config.nombres?.get(k) ?? k) : []),
    revisar,  // lo llama el reloj propio de cada sesión; también las pruebas, con un reloj falso
    logins: () => config?.logins ?? [],
    llaves: () => config?.llaves ?? [],
    resolver(texto) {
      if (!config) throw no(404, 'El terminal está apagado en este Mac.');
      const n = String(texto ?? '').trim().toUpperCase();
      if (!config.equipos.has(n)) throw no(400, `No conozco ese equipo. Escribe uno de estos: ${[...config.equipos.keys()].join(', ')}.`);
      return n;
    },
    abrir(nombre) {
      const destino = config.equipos.get(nombre);
      cerrar('Se abrió otra sesión.');
      const id = randomBytes(24).toString('base64url'), llave = randomBytes(32).toString('base64url');
      const [orden, ...args] = destino === LOCAL ? ARGS_LOCAL : argsSsh(destino);
      // El servicio arranca en «/»; el shell local empieza en la carpeta personal, como la Terminal del Mac.
      const proc = spawn(orden, args, destino === LOCAL ? { stdio: ['pipe', 'pipe', 'pipe'], cwd: homedir() } : { stdio: ['pipe', 'pipe', 'pipe'] });
      s = { id, llave, equipo: nombre, proc, buf: '', base: 0, vivo: true, nace: ahora(), ultimo: ahora(), motivo: '' };
      const yo = s;
      yo.reloj = setInterval(revisar, RELOJ_MS); yo.reloj.unref?.();  // si nadie pregunta, igualmente se cierra a su hora
      proc.stdout.on('data', (d) => { if (s === yo) poner(d.toString('utf8')); });
      proc.stderr.on('data', (d) => { if (s === yo) poner(d.toString('utf8')); });
      proc.stdin.on('error', () => {});  // escribir justo cuando el proceso muere (EPIPE) no puede tirar la app
      proc.on('error', () => { if (s === yo) { poner('\r\nNo he podido abrir ssh en este Mac.\r\n'); yo.vivo = false; yo.motivo ||= 'No se pudo abrir.'; } });
      proc.on('close', () => { yo.vivo = false; yo.motivo ||= 'La sesión se ha cerrado.'; clearInterval(yo.reloj); });
      // `llave` NO va en la respuesta a la app: el servidor la pone en una cookie que el código de la página no puede leer.
      return { id, llave, equipo: nombre, caduca: new Date(yo.nace + VIDA_MAX).toISOString() };
    },
    entrada(id, datos, llave) {
      const x = dueno(id, llave);
      if (!x.vivo) throw no(410, x.motivo || 'La sesión se ha cerrado.');
      if (typeof datos !== 'string' || datos.length > MAX_ENTRADA) throw no(400, 'Eso es demasiado largo.');
      x.ultimo = ahora(); try { x.proc.stdin.write(datos); } catch {}
    },
    salida(id, desde = 0, llave) {
      const x = dueno(id, llave);
      const d = Math.max(Number(desde) || 0, x.base);
      return { datos: x.buf.slice(d - x.base), siguiente: x.base + x.buf.length, vivo: x.vivo, motivo: x.vivo ? '' : x.motivo, caduca: new Date(x.nace + VIDA_MAX).toISOString() };
    },
    cerrar(id, llave) { dueno(id, llave); cerrar('Sesión cerrada.'); },
    cerrarTodo: () => cerrar('Cerrada.'),
  };
}
