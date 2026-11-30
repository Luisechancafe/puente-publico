#!/usr/bin/env node
// Puente (app web): servidor pequeño, sin dependencias. Sirve la app (publico/) y su API.
// Lee el estado (~/.puente-app) y la copia de la cola del Puente (la deja exportador-cola.mjs) en SOLO LECTURA.
// Lo ÚNICO que manda fuera: el «sí» con Face ID de un encargo real → acción `confirmar` de /app/accion del Puente (ver lib/puente.mjs).
//   Interruptor: si existe ~/.puente-app/puente-si.off, el «sí» no viaja (y la app lo dice). Decir que no y contestar dudas se quedan aquí.
// Escribe solo en ~/.puente-app/app/:
//   decisiones.jsonl (lo aprobado / dicho que no / contestado, con la llave que firmó), avisos.json (cerrados y «mañana»), llaves.json (llaves públicas).
// Escucha solo en 127.0.0.1. Para el iPhone, por delante va `tailscale serve` (HTTPS dentro de tu red de Tailscale). Ver README.md.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportar } from './exportador-cola.mjs';
import { construir, rutas } from './lib/datos.mjs';
import { MODOS_CANDADO, crearPuente, origenValido } from './lib/puente.mjs';
import { timingSafeEqual } from 'node:crypto';
import { Push, rutaValida, secretoAvisar } from './lib/push.mjs';
import { VIDA_MAX, cargarEquipos, crearTerminal, cuentaTailscale, viaTailscale } from './lib/terminal.mjs';
import { alCodigoEnFichero, crearLlaves, huella, mezcla, no } from './lib/webauthn.mjs';

const AQUI = fileURLToPath(new URL('.', import.meta.url));
const TIPOS = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
const SEGURIDAD = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

// `puente`: cliente del Puente ({ conectado, confirmar }). Sin él, un encargo real no se puede aprobar (nunca se finge).
// `alConfirmar`: refrescar la copia de la cola tras un «sí» que ha llegado o un 409 del Puente. Si falla, no pasa nada.
// `alLeer`: refrescar la copia al abrir «Te esperan» y al recargar (GET /api/todo) y antes de pedir la firma (POST /api/reto).
//   Como mucho una vez cada EDAD_COLA_MS (las peticiones que llegan a la vez comparten la misma) y esperando como mucho ESPERA_COLA_MS:
//   si el Puente tarda o no contesta, se enseña la copia de antes con su aviso «no se actualiza». Nunca lanza.
export const EDAD_COLA_MS = 10_000, ESPERA_COLA_MS = 3_000;
export function crearServidor({ centro, cola, origenes, ahora = Date.now, ejemplo = true, alCodigo, publico = join(AQUI, 'publico'), puente = null, alConfirmar = null, alLeer = null,
  push = null, terminal = crearTerminal({ config: null }), reiniciar = () => process.exit(0) }) {
  const r = rutas(centro, cola);
  // El código de emparejar no va al registro: va a un fichero 600 al lado de las llaves (ver alCodigoEnFichero).
  const llaves = crearLlaves({ fichero: r.llaves, origenes, persona: process.env.PUENTE_PERSONA, ahora, anotar: (t) => console.log(`[${new Date(ahora()).toISOString()}] ${t}`), alCodigo: alCodigo ?? alCodigoEnFichero(join(r.app, 'codigo-emparejar.txt')) });
  // Direcciones admitidas: las de los orígenes y 127.0.0.1 con el mismo puerto (por si `tailscale serve` reescribe la cabecera Host).
  // 127.0.0.1 no sirve para un ataque de «DNS rebinding» (ahí la cabecera trae el nombre de la web atacante).
  const hosts = new Set(origenes.flatMap((o) => { const u = new URL(o); return u.hostname === 'localhost' ? [u.host, `127.0.0.1:${u.port}`] : [u.host]; }));
  const datos = () => construir({ centro, cola, ahora: ahora(), ejemplo });
  let ultimaLectura = -Infinity, leyendo = null;
  async function colaFresca() {
    if (!alLeer) return;
    if (!leyendo && ahora() - ultimaLectura >= EDAD_COLA_MS) {
      ultimaLectura = ahora();
      leyendo = Promise.resolve().then(alLeer).catch(() => {}).finally(() => { leyendo = null; });
    }
    if (!leyendo) return;
    let reloj;
    await Promise.race([leyendo, new Promise((ok) => { reloj = setTimeout(ok, ESPERA_COLA_MS); reloj.unref?.(); })]);
    clearTimeout(reloj);
  }

  const enviar = (res, codigo, cuerpo, extra = {}) => {
    res.writeHead(codigo, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEGURIDAD, ...extra });
    res.end(JSON.stringify(cuerpo));
  };
  const apuntar = (fila) => {
    mkdirSync(r.app, { recursive: true, mode: 0o700 });
    appendFileSync(r.decisiones, JSON.stringify({ ...fila, hora: new Date(ahora()).toISOString() }) + '\n', { mode: 0o600 });
  };
  const marcarAviso = (clave, valor) => {
    let m = {};
    try { m = JSON.parse(readFileSync(r.avisosApp, 'utf8')); } catch {}
    m[clave] = valor;
    mkdirSync(r.app, { recursive: true, mode: 0o700 });
    writeFileSync(`${r.avisosApp}.tmp`, JSON.stringify(m, null, 1) + '\n', { mode: 0o600 });
    renameSync(`${r.avisosApp}.tmp`, r.avisosApp);
  };

  async function leerCuerpo(req) {
    let n = 0; const trozos = [];
    for await (const t of req) { n += t.length; if (n > 64_000) throw no(413, 'Demasiado largo'); trozos.push(t); }
    try { return JSON.parse(Buffer.concat(trozos).toString('utf8') || '{}'); } catch { throw no(400, 'No es JSON'); }
  }
  const texto = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const enVuelo = new Set();  // un mismo encargo no se manda dos veces a la vez
  const buscar = (lista, id) => { const x = lista.find((e) => e.id === id); if (!x) throw no(404, 'Eso ya no está. Puede que ya se haya decidido.'); return x; };

  const ACCIONES_FIJAS = ['refrescar', 'reiniciar'];
  // La llave de la sesión del terminal: cookie que solo viaja a este origen y a /api/terminal, y que el código de la página no puede leer.
  const llaveTerminal = (req) => /(?:^|;\s*)puente_term=([\w-]{20,100})/.exec(req.headers.cookie ?? '')?.[1] ?? '';
  const soloTailscale = (req) => {
    if (!terminal.activo) throw no(404, 'El terminal está apagado en este Mac.');
    if (!viaTailscale(req, terminal.logins())) throw no(403, 'El terminal solo se abre desde tus aparatos con Tailscale.');
  };
  const api = {
    'GET /api/todo': async (_c, req) => { await colaFresca();
      return { ...datos(), llaves: llaves.cuantas(), avisosMovil: !!push,
        terminal: terminal.activo && viaTailscale(req, terminal.logins()) ? { activo: true, equipos: terminal.equipos() } : { activo: false, equipos: [] } }; },
    // Avisos en el móvil (Web Push). La clave pública la necesita el navegador para apuntarse.
    'GET /api/push/clave': () => { if (!push) throw no(404, 'Los avisos en el móvil no están puestos en este Mac.'); return { publica: push.publica, cuantos: push.cuantos() }; },
    // Apuntar un aparato pide la cara, y la firma va atada a ESE aparato (su dirección de avisos): sin ella, cualquiera de la red recibiría tus avisos.
    'POST /api/push/alta': (c) => { if (!push) throw no(404, 'Los avisos en el móvil no están puestos en este Mac.');
      const firma = llaves.comprobar(c.asercion, 'push');
      if (firma.huella !== huella(String(c.suscripcion?.endpoint ?? ''))) throw no(409, 'Ese no es el aparato que has confirmado. Prueba otra vez.');
      push.alta(c.suscripcion); return { hecho: true, cuantos: push.cuantos() }; },
    'POST /api/push/baja': (c) => { push?.baja(texto(c.endpoint, 600)); return { hecho: true }; },
    'GET /api/candado': async () => { if (!puente?.conectado()) throw no(503, 'No puedo hablar con Puente: falta su dirección (PUENTE_URL) o su llave en este Mac.');
      try { return await puente.leerCandado(); } catch (e) { throw no(e.codigo === 404 ? 404 : 502, e.message); } },
    'GET /api/llaves': () => ({ cuantas: llaves.cuantas() }),
    'POST /api/llaves/empezar': (c) => llaves.opcionesRegistro({ conCodigo: c.conCodigo === true, persona: c.persona }),
    'POST /api/llaves/poner': (c) => llaves.registrar(c.credencial, { asercion: c.asercion, codigo: typeof c.codigo === 'string' ? c.codigo : undefined }),

    // Reto atado a lo que se firma: el encargo exacto, o la duda (y la respuesta se mezcla en el móvil, ver comprobar()).
    'POST /api/reto': async (c, req) => {
      await colaFresca();
      const d = datos(), id = texto(c.id, 100);
      if (!llaves.cuantas()) throw no(409, 'Primero activa Face ID o Touch ID.');
      if (c.accion === 'aprobar') { const e = buscar(d.aprobar, id); if (e.noAprobable) throw no(409, e.noAprobable); return llaves.reto(`aprobar:${id}`, e.huella); }
      if (c.accion === 'responder') return llaves.reto(`responder:${id}`, buscar(d.dudas, id).huella);
      if (c.accion === 'fija' && ACCIONES_FIJAS.includes(id)) return llaves.reto(`fija:${id}`);
      if (c.accion === 'push' && texto(c.endpoint, 600)) return llaves.reto('push', huella(texto(c.endpoint, 600)));
      if (c.accion === 'candado' && MODOS_CANDADO.includes(texto(c.modo, 20))) return llaves.reto(`candado:${texto(c.modo, 20)}`);
      if (c.accion === 'terminal') { soloTailscale(req); return llaves.reto(`terminal:${terminal.resolver(c.equipo)}`); }
      throw no(400, 'No sé qué quieres firmar');
    },
    // Botones de acciones fijas (con la cara): refrescar la lista de tareas y reiniciar la app.
    'POST /api/accion': async (c) => {
      const id = texto(c.id, 30);
      if (!ACCIONES_FIJAS.includes(id)) throw no(400, 'No conozco esa acción');
      llaves.comprobar(c.asercion, `fija:${id}`);
      if (id === 'refrescar') {
        if (!alConfirmar) throw no(503, 'Aquí no hay lista de tareas que refrescar.');
        await alConfirmar();
        return { hecho: true, ...(({ hora, cola }) => ({ hora, cola: cola.estado }))(datos()) };
      }
      setTimeout(() => { terminal.cerrarTodo(); reiniciar(); }, 400).unref?.();  // el Mac la vuelve a arrancar solo (launchd KeepAlive); la sesión del terminal no sobrevive
      return { hecho: true };
    },
    'POST /api/candado': async (c) => {
      const modo = texto(c.modo, 20);
      if (!MODOS_CANDADO.includes(modo)) throw no(400, 'Ese modo no existe');
      llaves.comprobar(c.asercion, `candado:${modo}`);
      if (!puente?.conectado()) throw no(503, 'No puedo hablar con Puente: falta su dirección (PUENTE_URL) o su llave en este Mac. No he cambiado nada.');
      try { return { hecho: true, ...(await puente.ponerCandado(modo)) }; } catch (e) {
        throw no(e.codigo === 404 ? 404 : e.codigo === 400 || e.codigo === 409 ? 409 : 502, `${e.message}. No he cambiado nada.`);
      }
    },
    // Terminal (solo Tailscale + cara de una llave apuntada a mano en terminal.json; ver lib/terminal.mjs).
    'POST /api/terminal/abrir': (c, req) => {
      soloTailscale(req);
      const eq = terminal.resolver(c.equipo);
      const firma = llaves.comprobar(c.asercion, `terminal:${eq}`);
      // Una llave recién emparejada con código NO abre el terminal hasta que alguien, con el Mac delante, la apunte en terminal.json.
      if (!terminal.llaves().includes(firma.llave)) {
        apuntar({ tipo: 'terminal-rechazado', equipo: eq, llave: firma.llave, cuenta: cuentaTailscale(req), ejemplo: false });
        throw no(403, 'Esta llave no puede abrir el terminal. Hay que apuntarla en el Mac donde corre Puente, con el Mac delante.');
      }
      apuntar({ tipo: 'terminal', equipo: eq, llave: firma.llave, cuenta: cuentaTailscale(req), ejemplo: false });  // quién y con qué llave; lo que se escribe no se guarda
      const { llave, ...sesion } = terminal.abrir(eq);
      const segura = String(req.headers.origin ?? '').startsWith('https:') ? '; Secure' : '';
      return { ...sesion, _cabeceras: { 'Set-Cookie': `puente_term=${llave}; HttpOnly; SameSite=Strict; Path=/api/terminal; Max-Age=${VIDA_MAX / 1000}${segura}` } };
    },
    // Escribir, leer y cerrar: por Tailscale + el id (en el cuerpo, no en la dirección) + la llave de quien puso la cara (cookie).
    'POST /api/terminal/entrada': (c, req) => { soloTailscale(req); terminal.entrada(c.id, c.datos, llaveTerminal(req)); return { hecho: true }; },
    'POST /api/terminal/salida': (c, req) => { soloTailscale(req); return terminal.salida(c.id, c.desde, llaveTerminal(req)); },
    'POST /api/terminal/cerrar': (c, req) => { soloTailscale(req); terminal.cerrar(c.id, llaveTerminal(req)); return { hecho: true }; },
    'POST /api/aprobar': async (c) => {
      const id = texto(c.id, 100), e = buscar(datos().aprobar, id);
      if (enVuelo.has(id)) throw no(409, 'Ya lo estoy mandando a Puente. Espera un momento.');
      if (e.noAprobable) throw no(409, e.noAprobable);
      const firma = llaves.comprobar(c.asercion, `aprobar:${id}`);
      if (firma.huella !== e.huella) throw no(409, 'El encargo ha cambiado mientras lo mirabas. Léelo otra vez.');
      const fila = { tipo: 'aprobar', id, sesion: e.sesion, huella: e.huella, llave: firma.llave, ejemplo: e.ejemplo, ...(e.accion && { accion_sha256: e.accion.sha256 }) };
      if (e.ejemplo) { apuntar(fila); return { hecho: true, puente: false }; }
      // Encargo real: el «sí» viaja al Puente. Solo se apunta como aprobado si el Puente lo confirma.
      if (existsSync(join(centro, 'puente-si.off'))) throw no(409, 'El «sí» desde la app está apagado (puente-si.off). No he mandado nada.');
      if (!puente?.conectado()) throw no(503, 'No puedo hablar con Puente: falta su dirección (PUENTE_URL) o su llave en este Mac. No he mandado nada.');
      enVuelo.add(id);
      try {
        const hecho = await puente.confirmar({ id, actualizado: e.actualizado ?? undefined, accion_sha256: e.accion?.sha256 });
        apuntar({ ...fila, puente: 'confirmado', estadoPuente: typeof hecho?.estado === 'string' ? hecho.estado : null });
      } catch (err) {
        if (err.codigo === 404) {
          // Ya no existe en el Puente: se apunta para que deje de salir aquí (no se aprobó nada).
          apuntar({ tipo: 'desaparecido', id, sesion: e.sesion, huella: e.huella, ejemplo: false });
          throw no(404, 'Ese encargo ya no está en la lista de tareas. No se ha aprobado nada.');
        }
        // Cambió en el Puente: se refresca la copia para que se vea la versión nueva y la lea otra vez.
        if (err.codigo === 409) { try { await alConfirmar?.(); } catch {} }
        throw no(err.codigo === 409 || err.codigo === 400 ? 409 : 502,
          err.codigo === 409 || err.codigo === 400 ? `Puente dice: ${err.message}` : `No llego a Puente: ${err.message}. No se ha aprobado nada; prueba otra vez.`);
      } finally { enVuelo.delete(id); }
      try { await alConfirmar?.(); } catch {}
      return { hecho: true, puente: true };
    },
    'POST /api/responder': (c) => {
      const id = texto(c.id, 100), resp = texto(c.respuesta, 4000), e = buscar(datos().dudas, id);
      if (!resp) throw no(400, 'Escribe la respuesta primero.');
      const reto = texto(c.reto, 100);
      if (!reto) throw no(400, 'Falta el reto');
      const firma = llaves.comprobar(c.asercion, `responder:${id}`, { reto, esperado: mezcla(reto, resp) });
      if (firma.huella !== e.huella) throw no(409, 'La pregunta ha cambiado mientras la mirabas. Léela otra vez.');
      apuntar({ tipo: 'responder', id, sesion: e.sesion, huella: e.huella, respuesta: resp, llave: firma.llave, ejemplo: e.ejemplo });
      return { hecho: true };
    },
    // Decir que no es seguro: no hace falta Face ID.
    'POST /api/rechazar': (c) => {
      const id = texto(c.id, 100), e = buscar(datos().aprobar, id);
      apuntar({ tipo: 'rechazar', id, sesion: e.sesion, huella: e.huella, motivo: texto(c.motivo, 500) || null, ejemplo: e.ejemplo });
      return { hecho: true };
    },
    'POST /api/aviso/cerrar': (c) => { const k = texto(c.clave, 300); if (!k) throw no(400, 'Falta el aviso'); marcarAviso(k, { cerrado: new Date(ahora()).toISOString() }); return { hecho: true }; },
    'POST /api/aviso/manana': (c) => { const k = texto(c.clave, 300); if (!k) throw no(400, 'Falta el aviso'); marcarAviso(k, { hasta: new Date(ahora() + 20 * 3600_000).toISOString() }); return { hecho: true }; },
  };

  // Aviso a todos los aparatos, SOLO desde este mismo Mac: 127.0.0.1 de verdad (sin cabeceras de Tailscale ni de proxy) y sin Origin (un navegador siempre lo manda).
  // Y con el secreto de <centro>/app/avisar.secreto (600) en la cabecera X-Puente-Secreto: estar en el Mac no basta, hay que poder leer ese fichero.
  const mismo = (a, b) => timingSafeEqual(Buffer.from(huella(a)), Buffer.from(huella(b)));
  async function avisarLocal(req) {
    const ip = req.socket.remoteAddress;
    const local = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    if (!local || req.headers['tailscale-user-login'] || req.headers['x-forwarded-for'] || req.headers.origin) throw no(403, 'Esto solo se puede pedir desde el propio Mac.');
    const dado = req.headers['x-puente-secreto'];
    if (typeof dado !== 'string' || !dado || !mismo(dado, secretoAvisar(centro))) throw no(403, 'Falta el secreto de avisos de este Mac.');
    if (!push) throw no(404, 'Los avisos en el móvil no están puestos en este Mac.');
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw no(415, 'Solo JSON');
    const c = await leerCuerpo(req), titulo = texto(c.titulo, 80);
    if (!titulo) throw no(400, 'Falta el título');
    return { hecho: true, ...(await push.avisar({ titulo, texto: texto(c.texto, 200), ruta: rutaValida(c.ruta) })) };
  }

  function estatico(req, res, ruta) {
    let rel;
    try { rel = ruta === '/' ? 'index.html' : decodeURIComponent(ruta).replace(/^\/+/, ''); } catch { return enviar(res, 404, { error: 'No está' }); }
    const f = normalize(join(publico, rel));
    if (!f.startsWith(publico + sep)) return enviar(res, 404, { error: 'No está' });
    let cuerpo;
    try { cuerpo = readFileSync(f); } catch { return enviar(res, 404, { error: 'No está' }); }
    const cache = /\.(webp|png|woff2)$/.test(f) ? 'public, max-age=86400' : 'no-cache';
    res.writeHead(200, { 'Content-Type': TIPOS[extname(f)] ?? 'application/octet-stream', 'Cache-Control': cache, ...SEGURIDAD,
      ...(rel === 'sw.js' && { 'Service-Worker-Allowed': '/' }) });
    res.end(req.method === 'HEAD' ? undefined : cuerpo);
  }

  return createServer(async (req, res) => {
    try {
      // Solo las direcciones conocidas (frena el «DNS rebinding»: otra web que se hace pasar por localhost).
      if (!hosts.has(req.headers.host ?? '')) return enviar(res, 421, { error: 'Dirección no admitida' });
      const ruta = new URL(req.url, 'http://x').pathname;
      if (!ruta.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return enviar(res, 405, { error: 'No' });
        return estatico(req, res, ruta);
      }
      if (req.method === 'POST' && ruta === '/api/avisar') return enviar(res, 200, await avisarLocal(req));
      const accion = api[`${req.method} ${ruta}`];
      if (!accion) return enviar(res, 404, { error: 'No existe' });
      let cuerpo = {};
      if (req.method === 'POST') {
        // Solo desde la propia app: mismo origen y JSON (otra web no puede mandar esto en tu nombre).
        if (!origenes.includes(req.headers.origin ?? '')) return enviar(res, 403, { error: 'Origen no admitido' });
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return enviar(res, 415, { error: 'Solo JSON' });
        cuerpo = await leerCuerpo(req);
      }
      const salida = await accion(cuerpo, req, new URL(req.url, 'http://x'));
      if (salida?._cabeceras) { const { _cabeceras, ...resto } = salida; return enviar(res, 200, resto, _cabeceras); }
      if (salida?._redireccion) { res.writeHead(303, { Location: salida._redireccion, 'Cache-Control': 'no-store', ...SEGURIDAD }); return res.end(); }
      enviar(res, 200, salida);
    } catch (e) {
      const codigo = Number.isInteger(e.codigo) ? e.codigo : 500;
      if (codigo === 500) console.error('[centro] error:', e.message);
      enviar(res, codigo, { error: codigo === 500 ? 'Algo ha fallado en el Mac. Inténtalo otra vez.' : e.message });
    }
  });
}

// Arranque: `node servidor.mjs` (ver README.md).
if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const puerto = Number(process.env.PUENTE_APP_PUERTO ?? 8790);
  const extra = (process.env.PUENTE_APP_ORIGENES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const malos = extra.filter((o) => !origenValido(o));
  if (malos.length) {
    console.error(`PUENTE_APP_ORIGENES no vale: «${malos.join(', ')}». Cada dirección tiene que ser como https://nombre-de-tu-mac.tu-red:8443 (con https:// o http://, sin nada detrás). No arranco.`);
    process.exit(1);
  }
  const origenes = [`http://localhost:${puerto}`, ...extra];
  const centro = process.env.PUENTE_APP_DIR ?? join(homedir(), '.puente-app');
  const puente = crearPuente({ url: process.env.PUENTE_URL });
  // Tras un «sí», refresca la copia de la cola (solo si es la de siempre, no una PUENTE_COLA a mano).
  const alConfirmar = process.env.PUENTE_COLA ? null : () => exportar({ centro, puente });
  // La cola se refresca sola al abrir y recargar la App (si no hay llave o falla, se queda la copia de antes y se avisa). `PUENTE_COLA_FRESCA=0` lo apaga.
  const alLeer = process.env.PUENTE_COLA || process.env.PUENTE_COLA_FRESCA === '0' ? null : alConfirmar;
  // Avisos en el móvil: claves en <centro>/app/push.json (600). El terminal se enciende solo si existe <centro>/terminal.json.
  if (process.env.PUENTE_PUSH !== '0') secretoAvisar(centro);  // que exista desde el arranque, para herramientas/avisar.mjs
  const push = process.env.PUENTE_PUSH === '0' ? null : new Push(join(centro, 'app', 'push.json'), process.env.PUENTE_PUSH_SUB || 'mailto:puente@localhost', (t) => console.log(t));
  const terminal = crearTerminal({ config: cargarEquipos(join(centro, 'terminal.json')) });
  const servidor = crearServidor({ centro, cola: process.env.PUENTE_COLA || undefined, origenes, ejemplo: process.env.PUENTE_EJEMPLO !== '0', puente, alConfirmar, alLeer, push, terminal });
  process.on('SIGTERM', () => { terminal.cerrarTodo(); process.exit(0); });  // al parar o reiniciar el servicio no queda ninguna sesión viva
  servidor.listen(puerto, '127.0.0.1', () => {
    console.log(`Puente: http://localhost:${puerto}`);
    console.log(`Lee: ${centro}${process.env.PUENTE_EJEMPLO === '0' ? '' : ' (lo que falte sale como EJEMPLO)'}`);
    if (extra.length) console.log(`También: ${extra.join(', ')}`);
  });
}
