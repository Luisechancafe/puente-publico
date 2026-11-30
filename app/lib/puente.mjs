// Cliente del Puente (el Worker de Cloudflare) para la app. Usa la API de la app del Worker
// (PROTOCOLO.md, «API de la app (/app/*)»).
//   GET  /app/cola?desde=<ISO>   → { candado, cola, equipos, hoy }     (leer no escribe historial)
//   POST /app/accion { accion: 'confirmar', id, actualizado }           (el «Mándalo»: por_confirmar → pendiente)
// Llave de la app (APP_LLAVE del Worker): variable PUENTE_APP_LLAVE, o Llavero de macOS (servicio «puente», cuenta «app-llave»).
// Dirección del Worker: variable PUENTE_URL. No hay dirección por defecto: sin ella, no se manda nada a ningún sitio.
// La llave se lee al pedir y NUNCA sale de aquí: ni a disco, ni a registros, ni a mensajes de error.
import { execFileSync } from 'node:child_process';

export const ESPERA_MAX = 8000;
export const MODOS_CANDADO = ['accion', 'apagado', 'total'];
const MOTIVOS = { 401: 'La llave de la app no vale en Puente', 403: 'La llave de la app no vale en Puente',
  503: 'Puente no tiene puesta la llave de la app (APP_LLAVE)' };

export function llaveDelLlavero() {
  if (process.env.PUENTE_APP_LLAVE) return process.env.PUENTE_APP_LLAVE.trim();
  try {
    return execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'puente', '-a', 'app-llave', '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  } catch { return ''; }
}

// Solo https (la llave va en la cabecera); http solo a la propia máquina, para las pruebas.
// Sin ruta. Y nunca un texto de relleno del ejemplo («TU-SUBDOMINIO», «DIRECCION-DE…», «tu-…»): la llave no viaja a un sitio que no es el tuyo.
export function urlValida(u) {
  const s = String(u ?? '').trim().replace(/\/+$/, '');
  if (/TU-SUBDOMINIO|DIRECCION-DE/i.test(s) || /^https?:\/\/tu-/i.test(s)) return '';
  return /^https:\/\/[\w.-]+(:\d+)?$/.test(s) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(s) ? s : '';
}

// Una dirección desde la que se abre la app: http(s)://host[:puerto], sin ruta (así la compara el navegador en «Origin»).
export const origenValido = (o) => /^https?:\/\/[\w.-]+(:\d+)?$/.test(String(o ?? ''));

// Quita la llave de cualquier texto antes de enseñarlo (por si un error la repitiera).
export const sinLlave = (texto, llave) => (llave && llave.length >= 8 ? String(texto).split(llave).join('[llave]') : String(texto));
const fallo = (codigo, mensaje) => Object.assign(new Error(mensaje), { codigo });

export const SIN_URL = 'Falta la dirección de tu Puente (PUENTE_URL)';
export function crearPuente({ url = '', llave = llaveDelLlavero, fetch: pedir = globalThis.fetch } = {}) {
  const base = urlValida(url);
  let k = '';  // se lee al primer uso y se guarda solo en memoria (nunca en disco). Si no había (Llavero cerrado), se vuelve a probar.
  const laLlave = () => (k ||= (typeof llave === 'function' ? llave() : llave) || '');
  const conectado = () => !!base && !!laLlave();

  async function llamar(ruta, opciones = {}) {
    if (!base) throw fallo(503, SIN_URL);
    if (!laLlave()) throw fallo(503, 'Falta la llave de la app de Puente (variable PUENTE_APP_LLAVE o Llavero: puente / app-llave)');
    let r;
    try {
      r = await pedir(`${base}${ruta}`, { ...opciones, signal: AbortSignal.timeout(ESPERA_MAX),
        headers: { ...(opciones.body ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${laLlave()}` } });
    } catch (e) { throw fallo(502, sinLlave(`No llego a Puente (${e.cause?.code ?? e.name ?? 'sin red'})`, laLlave())); }
    let cuerpo = null; try { cuerpo = await r.json(); } catch { /* sin cuerpo */ }
    return { estado: r.status, ok: r.ok, cuerpo };
  }

  // La cola viva. `desde`: desde cuándo contar lo terminado (lo pide la API; aquí no se usa, se pide poco para leer menos filas).
  async function leerCola({ desde } = {}) {
    const r = await llamar(`/app/cola?desde=${encodeURIComponent(desde ?? new Date(Date.now() - 3600_000).toISOString())}`);
    if (!r.ok) throw fallo(r.estado, MOTIVOS[r.estado] ?? `Puente contesta ${r.estado}`);
    if (!r.cuerpo || !Array.isArray(r.cuerpo.cola)) throw fallo(502, 'Puente ha contestado algo raro');
    return r.cuerpo;
  }

  // El «sí»: confirmar un encargo por_confirmar. `actualizado` = la versión que vio la persona: si cambió, el Puente dice 409.
  // Si ya estaba confirmado (pendiente), el Puente lo devuelve tal cual: repetirlo no hace daño.
  // `accion_sha256`: la huella de la orden frenada que se ha leído y firmado (contrato del buzón); el buzón la compara con la suya.
  async function confirmar({ id, actualizado, accion_sha256 }) {
    if (typeof id !== 'string' || !id) throw fallo(400, 'Falta el encargo');
    const r = await llamar('/app/accion', { method: 'POST', body: JSON.stringify({ accion: 'confirmar', id, ...(actualizado ? { actualizado } : {}), ...(accion_sha256 ? { accion_sha256 } : {}) }) });
    if (r.ok) return r.cuerpo?.encargo ?? null;
    const dicho = typeof r.cuerpo?.error === 'string' ? r.cuerpo.error.slice(0, 300) : '';
    throw fallo([400, 404, 409].includes(r.estado) ? r.estado : 502, sinLlave(dicho || MOTIVOS[r.estado] || `Puente contesta ${r.estado}`, laLlave()));
  }

  // Candado del Puente (contrato del buzón): GET /app/candado → { modo, cambiado }
  //   POST /app/accion { accion: 'candado', modo: 'accion' | 'apagado' | 'total' }. Misma llave que el resto.
  async function leerCandado() {
    const r = await llamar('/app/candado');
    if (r.estado === 404) throw fallo(404, 'Puente todavía no tiene el candado en su buzón.');
    if (!r.ok) throw fallo(r.estado, MOTIVOS[r.estado] ?? `Puente contesta ${r.estado}`);
    return { modo: MODOS_CANDADO.includes(r.cuerpo?.modo) ? r.cuerpo.modo : null, cambiado: typeof r.cuerpo?.cambiado === 'string' ? r.cuerpo.cambiado.slice(0, 40) : null };
  }
  async function ponerCandado(modo) {
    if (!MODOS_CANDADO.includes(modo)) throw fallo(400, 'Ese modo del candado no existe');
    const r = await llamar('/app/accion', { method: 'POST', body: JSON.stringify({ accion: 'candado', modo }) });
    if (r.ok) return { modo, cambiado: typeof r.cuerpo?.cambiado === 'string' ? r.cuerpo.cambiado.slice(0, 40) : null };
    const dicho = typeof r.cuerpo?.error === 'string' ? r.cuerpo.error.slice(0, 300) : '';
    throw fallo([400, 404, 409].includes(r.estado) ? r.estado : 502, sinLlave(dicho || MOTIVOS[r.estado] || `Puente contesta ${r.estado}`, laLlave()));
  }

  return { conectado, leerCola, confirmar, leerCandado, ponerCandado };
}
