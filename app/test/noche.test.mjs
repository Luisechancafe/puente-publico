// Avisos en el móvil, acciones fijas con la cara, candado y terminal. Todo con Face ID simulado y servicios falsos.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { MAX_APARATOS, Push, endpointValido, rutaValida, secretoAvisar } from '../lib/push.mjs';
import { cargarEquipos, crearTerminal } from '../lib/terminal.mjs';
import { sesionesDe } from '../lib/datos.mjs';
import { crearServidor } from '../servidor.mjs';
import { avisar } from '../herramientas/avisar.mjs';
import { crearAutenticador } from './autenticador.mjs';

let config, servidor, base, origen, centro, codigo = null, a, recibidos = [], movil, urlMovil, reinicios = 0, recargas = 0, candadoPuesto = [], procs = [];
const puente = { conectado: () => true, confirmar: async () => ({}), leerCandado: async () => ({ modo: 'accion', cambiado: '2026-11-25T10:00:00Z' }),
  ponerCandado: async (m) => { candadoPuesto.push(m); return { modo: m, cambiado: 'ahora' }; } };
function procFalso() {
  const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.escrito = []; p.matado = false;
  p.stdin = Object.assign(new EventEmitter(), { write: (t) => { p.escrito.push(t); p.stdout.emit('data', Buffer.from(`eco:${t}`)); } });
  p.kill = () => { p.matado = true; p.emit('close'); };
  return p;
}
const lanzado = [];
const spawnFalso = (cmd, args) => { const p = procFalso(); lanzado.push({ cmd, args }); procs.push(p); return p; };

before(async () => {
  centro = mkdtempSync(join(tmpdir(), 'centro-noche-'));
  mkdirSync(join(centro, 'puente'), { recursive: true });
  writeFileSync(join(centro, 'puente', 'cola.json'), JSON.stringify({ hora: new Date().toISOString(), encargos: [
    { id: 'e1', sesion: 'Web', estado: 'por_confirmar', texto: 'Publica la web' }, { id: 'e2', sesion: 'SEO', estado: 'en_curso', texto: 'Mira enlaces rotos' },
    { id: 'e3', sesion: 'Fotos', estado: 'duda', resumen: '¿Drive o Mac?' }] }));
  // «Móvil» falso: recibe los avisos cifrados como lo haría Apple.
  movil = createServer((req, res) => { const t = []; req.on('data', (x) => t.push(x)); req.on('end', () => { recibidos.push({ cab: req.headers, bytes: Buffer.concat(t).length }); res.writeHead(201); res.end(); }); });
  await new Promise((r) => movil.listen(0, '127.0.0.1', r));
  urlMovil = `http://127.0.0.1:${movil.address().port}/push/`;
  process.env.PUENTE_APP_PUSH_PRUEBAS = urlMovil;
  // «llaves» empieza con la de otro aparato: la llave de estas pruebas se empareja con código y NO está apuntada hasta que una prueba la apunta.
  config = cargarEquipos((() => { const f = join(centro, 'terminal.json'); writeFileSync(f, JSON.stringify({ equipos: { 'mac-1': 'usuario@mac-1', 'mac-casa': 'usuario@100.64.0.10', portatil: '100.64.0.11', Malo: '-oProxyCommand=x' }, logins: [TS['Tailscale-User-Login']], llaves: ['llave-apuntada-de-otro-aparato'] })); return f; })());
  const push = new Push(join(centro, 'app', 'push.json'));
  const abre = async (p) => {
    servidor = crearServidor({ centro, origenes: [origen ?? 'http://localhost:0'], ejemplo: false, puente, push, terminal: crearTerminal({ config, spawn: spawnFalso }),
      alCodigo: (t) => { codigo = t; }, alConfirmar: async () => { recargas++; }, reiniciar: () => { reinicios++; } });
    await new Promise((r) => servidor.listen(p, '127.0.0.1', r));
  };
  await abre(0);
  const p = servidor.address().port; base = `http://127.0.0.1:${p}`; origen = `http://localhost:${p}`;
  servidor.close(); await abre(p);
  a = crearAutenticador({ origen });
  const o = await json(await pedir('/api/llaves/empezar', { conCodigo: true }));
  await pedir('/api/llaves/poner', { credencial: a.crear(o.reto), codigo });
});
after(() => { servidor.close(); movil.close(); procs.forEach((p) => p.kill()); });

function pedir(ruta, cuerpo, cab = {}) {
  const datos = cuerpo === undefined ? null : JSON.stringify(cuerpo);
  const headers = { Host: new URL(origen).host, ...(datos && { 'Content-Type': 'application/json', Origin: origen }), ...cab };
  for (const k of Object.keys(headers)) if (headers[k] === null) delete headers[k];
  return new Promise((ok, mal) => {
    const q = request(base + ruta, { method: datos ? 'POST' : 'GET', headers }, (res) => {
      const t = []; res.on('data', (x) => t.push(x));
      res.on('end', () => { const texto = Buffer.concat(t).toString('utf8'); ok({ status: res.statusCode, cab: res.headers, json: async () => JSON.parse(texto) }); });
    });
    q.on('error', mal); if (datos) q.write(datos); q.end();
  });
}
const json = async (r) => ({ status: r.status, ...(await r.json()) });
const TS = { 'Tailscale-User-Login': 'yo@correo.net' };
const firmaPara = async (cuerpoReto, cab = {}) => { const r = await json(await pedir('/api/reto', cuerpoReto, cab)); return a.firmar(r.reto); };

test('Push: el cifrado y la dirección de avisos se validan; la ruta del toque solo es interna', () => {
  assert.equal(endpointValido('https://web.push.apple.com/abc', ''), true);
  assert.equal(endpointValido('https://malo.example/x', ''), false);
  assert.equal(endpointValido('http://169.254.169.254/', ''), false);
  assert.equal(rutaValida('#/avisos/x'), '#/avisos/x');
  for (const mala of ['https://malo.example', 'javascript:alert(1)', '//x', '#//x\n', undefined]) assert.equal(rutaValida(mala), '#/hoy');
});

test('Push: las claves se guardan fuera del repo con permisos 600 y el móvil recibe el aviso cifrado', async () => {
  const f = join(centro, 'app', 'push.json');
  assert.equal(statSync(f).mode & 0o777, 0o600);
  const clave = await json(await pedir('/api/push/clave'));
  assert.match(clave.publica, /^[\w-]{80,100}$/);
  const alta = async (s, firmado = s.endpoint) => pedir('/api/push/alta', { suscripcion: s, asercion: await firmaPara({ accion: 'push', endpoint: firmado }) });
  assert.equal((await alta({ endpoint: 'https://malo.example/x', keys: { p256dh: 'a', auth: 'b' } })).status, 400);
  const { createECDH, randomBytes } = await import('node:crypto');
  const ua = createECDH('prime256v1'); ua.generateKeys();
  const sus = { endpoint: `${urlMovil}uno`, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
  // MEDIO 10: apuntar un aparato pide la cara, y la firma vale solo para ESE aparato.
  assert.equal((await pedir('/api/push/alta', { suscripcion: sus })).status, 400, 'sin cara no se apunta nadie');
  assert.equal((await alta(sus, `${urlMovil}otro`)).status, 409, 'la firma de un aparato no vale para apuntar otro');
  const rFija = await json(await pedir('/api/reto', { accion: 'fija', id: 'refrescar' }));
  assert.equal((await pedir('/api/push/alta', { suscripcion: sus, asercion: a.firmar(rFija.reto) })).status, 403, 'una firma pedida para otra cosa no vale');
  assert.equal(new Push(f).cuantos(), 0);
  assert.equal((await alta(sus)).status, 200);
  const r = await avisar(centro, 'Puente', 'Tienes algo esperando', '#/encargos', { puerto: 0 });
  assert.equal(r.enviados, 1);
  // Con la app en marcha, la herramienta se lo pide a la app con el secreto del fichero 600.
  const antes = recibidos.length;
  assert.equal((await avisar(centro, 'Puente', 'Por la app', '#/hoy', { puerto: new URL(base).port })).enviados, 1);
  assert.equal(recibidos.length, antes + 1);
  assert.match(recibidos.at(-1).cab.authorization, /^vapid t=.+, k=/);
  assert.equal(recibidos.at(-1).cab['content-encoding'], 'aes128gcm');
});

test('Push: con la lista llena se rechaza el aparato nuevo y no se echa a ninguno de los que estaban', () => {
  const p = new Push(join(mkdtempSync(join(tmpdir(), 'push-lleno-')), 'push.json'));
  const ap = (n) => ({ endpoint: `https://web.push.apple.com/${n}`, keys: { p256dh: 'a', auth: 'b' } });
  for (let i = 0; i < MAX_APARATOS; i++) p.alta(ap(i));
  assert.throws(() => p.alta(ap('nuevo')), (e) => e.codigo === 409);
  assert.equal(p.cuantos(), MAX_APARATOS);
  assert.equal(p.est.altas[0].endpoint, ap(0).endpoint, 'el primero sigue apuntado');
  p.alta(ap(3)); assert.equal(p.cuantos(), MAX_APARATOS, 'volver a apuntar uno que ya estaba sí se puede');
});

test('/api/avisar: solo desde el propio Mac (sin Tailscale, sin Origin, sin proxy) y con el secreto del fichero 600', async () => {
  const cuerpo = { titulo: 'Sesión terminada', texto: 'Ya está', ruta: '#/hoy' };
  const secreto = secretoAvisar(centro);
  assert.equal(statSync(join(centro, 'app', 'avisar.secreto')).mode & 0o777, 0o600);
  assert.equal(secretoAvisar(centro), secreto, 'se crea una vez y luego se lee el mismo');
  assert.equal((await pedir('/api/avisar', cuerpo, { Origin: null })).status, 403, 'estar en el Mac no basta: sin secreto no');
  assert.equal((await pedir('/api/avisar', cuerpo, { Origin: null, 'X-Puente-Secreto': 'x'.repeat(43) })).status, 403);
  const sin = (extra) => pedir('/api/avisar', cuerpo, { Origin: null, 'X-Puente-Secreto': secreto, ...extra });
  assert.equal((await sin({})).status, 200);
  assert.equal((await sin(TS)).status, 403, 'con cabecera de Tailscale = viene de fuera');
  assert.equal((await sin({ 'X-Forwarded-For': '1.2.3.4' })).status, 403);
  assert.equal((await pedir('/api/avisar', cuerpo, { 'X-Puente-Secreto': secreto })).status, 403, 'un navegador manda Origin');
  assert.equal((await pedir('/api/avisar', { texto: 'sin título' }, { Origin: null, 'X-Puente-Secreto': secreto })).status, 400);
});

test('acciones fijas: sin cara no, con cara sí; el reto de una no vale para otra', async () => {
  assert.equal((await pedir('/api/accion', { id: 'refrescar' })).status, 400);
  const r = await json(await pedir('/api/reto', { accion: 'fija', id: 'refrescar' }));
  assert.equal((await pedir('/api/accion', { id: 'reiniciar', asercion: a.firmar(r.reto) })).status, 403);
  assert.equal((await pedir('/api/accion', { id: 'refrescar', asercion: await firmaPara({ accion: 'fija', id: 'refrescar' }) })).status, 200);
  assert.equal(recargas >= 1, true);
  assert.equal((await pedir('/api/accion', { id: 'reiniciar', asercion: await firmaPara({ accion: 'fija', id: 'reiniciar' }) })).status, 200);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(reinicios, 1);
  assert.equal((await pedir('/api/reto', { accion: 'fija', id: 'borrar-todo' })).status, 400);
});

test('candado: leer, y cambiar solo con la cara y con un modo del contrato', async () => {
  const c = await json(await pedir('/api/candado'));
  assert.deepEqual([c.modo, c.cambiado], ['accion', '2026-11-25T10:00:00Z']);
  assert.equal((await pedir('/api/reto', { accion: 'candado', modo: 'cualquiera' })).status, 400);
  assert.equal((await pedir('/api/candado', { modo: 'apagado' })).status, 400);
  const r = await json(await pedir('/api/reto', { accion: 'candado', modo: 'total' }));
  assert.equal((await pedir('/api/candado', { modo: 'apagado', asercion: a.firmar(r.reto) })).status, 403, 'la firma de «total» no vale para «apagado»');
  assert.deepEqual(candadoPuesto, []);
  assert.equal((await pedir('/api/candado', { modo: 'apagado', asercion: await firmaPara({ accion: 'candado', modo: 'apagado' }) })).status, 200);
  assert.deepEqual(candadoPuesto, ['apagado']);
});

test('Hoy: cada tarea dice qué busca, qué hace ahora y qué espera de ti', async () => {
  const d = await json(await pedir('/api/todo'));
  const por = Object.fromEntries(d.sesiones.map((s) => [s.id, s]));
  assert.equal(por.e1.espera, 'Tu permiso para empezar'); assert.match(por.e1.ahora, /Parada/); assert.equal(por.e1.busca, 'Publica la web');
  assert.equal(por.e2.espera, null); assert.match(por.e2.ahora, /Trabajando/);
  assert.match(por.e3.espera, /Drive o Mac/);
  assert.deepEqual(d.sesiones.map((s) => s.id), ['e1', 'e3', 'e2'], 'lo que espera algo de ti, primero');
  assert.deepEqual(sesionesDe([{ id: 'x', estado: 'cancelado' }, { id: 'y', estado: 'por_confirmar', sesion: 'Y' }], [], [], false).map((s) => s.id), [], 'lo ya decidido no sale esperando');
});

test('terminal: apagado sin configuración, y las direcciones raras de la configuración se descartan', () => {
  assert.equal(cargarEquipos(join(centro, 'no-existe.json')), null);
  const c = cargarEquipos(join(centro, 'terminal.json'));
  assert.deepEqual([...c.equipos.keys()].sort(), ['MAC-1', 'MAC-CASA', 'PORTATIL'], 'un destino que empieza por «-» (inyección de opciones de ssh) no entra');
  assert.equal(crearTerminal({ config: null }).activo, false);
});

test('terminal: solo por Tailscale (cabecera de tailscale serve, de una cuenta de la lista), y con cara', async () => {
  const todo = await json(await pedir('/api/todo'));
  assert.equal(todo.terminal.activo, false, 'sin cabecera de Tailscale ni se ofrece');
  assert.equal((await json(await pedir('/api/todo', undefined, TS))).terminal.activo, true);
  assert.equal((await pedir('/api/reto', { accion: 'terminal', equipo: 'mac-1' })).status, 403);
  assert.equal((await pedir('/api/terminal/salida', { id: 'x' })).status, 403);
  assert.equal((await pedir('/api/terminal/salida?id=x', undefined, TS)).status, 404, 'leer con el id en la dirección ya no existe');
  assert.equal((await pedir('/api/reto', { accion: 'terminal', equipo: 'mac-1' }, { 'Tailscale-User-Login': 'otra@correo.net' })).status, 403, 'T5: una cuenta que no está en «logins» no entra');
  // T4: `tailscale serve` pone X-Forwarded-For en todas las peticiones; con esa cabecera el terminal tiene que seguir funcionando.
  const SERVE = { ...TS, 'X-Forwarded-For': '100.64.0.20', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': new URL(origen).host };
  assert.equal((await json(await pedir('/api/todo', undefined, SERVE))).terminal.activo, true);
  assert.equal((await pedir('/api/reto', { accion: 'terminal', equipo: 'mac-1' }, SERVE)).status, 200);
  assert.equal((await pedir('/api/reto', { accion: 'terminal', equipo: 'otro' }, TS)).status, 400);
  assert.equal(lanzado.length, 0);
  // Sin firma, o con la firma de otro equipo: no se abre nada.
  assert.equal((await pedir('/api/terminal/abrir', { equipo: 'mac-1' }, TS)).status, 400);
  const rCasa = await json(await pedir('/api/reto', { accion: 'terminal', equipo: 'mac-casa' }, TS));
  assert.equal((await pedir('/api/terminal/abrir', { equipo: 'mac-1', asercion: a.firmar(rCasa.reto) }, TS)).status, 403);
  assert.equal(lanzado.length, 0);
});

test('T1: una llave emparejada con código no abre el terminal hasta que se apunta a mano en terminal.json', async () => {
  const decisiones = () => readFileSync(join(centro, 'app', 'decisiones.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const r = await json(await pedir('/api/terminal/abrir', { equipo: 'mac-1', asercion: await firmaPara({ accion: 'terminal', equipo: 'mac-1' }, TS) }, TS));
  assert.equal(r.status, 403); assert.match(r.error, /Esta llave no puede abrir el terminal/);
  assert.equal(lanzado.length, 0, 'no se lanza nada');
  assert.deepEqual((({ tipo, llave, cuenta }) => ({ tipo, llave, cuenta }))(decisiones().at(-1)), { tipo: 'terminal-rechazado', llave: a.id, cuenta: 'yo@correo.net' });
  config.llaves.push(a.id);  // lo que hace la persona con el Mac delante (y reiniciar la app)
  const ok = await pedir('/api/terminal/abrir', { equipo: 'mac-casa', asercion: await firmaPara({ accion: 'terminal', equipo: 'mac-casa' }, TS) }, TS);
  assert.equal(ok.status, 200);
  // T6: queda apuntado quién (cuenta de Tailscale) y con qué llave; nada de lo que se escribe.
  const fila = decisiones().at(-1);
  assert.deepEqual([fila.tipo, fila.equipo, fila.llave, fila.cuenta], ['terminal', 'MAC-CASA', a.id, 'yo@correo.net']);
  assert.equal('datos' in fila, false);
  // T7: al reiniciar la app desde Ajustes la sesión abierta se cierra antes.
  const proc = procs.at(-1); assert.equal(proc.matado, false);
  const antes = reinicios;
  assert.equal((await pedir('/api/accion', { id: 'reiniciar', asercion: await firmaPara({ accion: 'fija', id: 'reiniciar' }) })).status, 200);
  await new Promise((r2) => setTimeout(r2, 600));
  assert.equal(reinicios, antes + 1); assert.equal(proc.matado, true);
});

test('terminal: sesión confirmada → escribe, lee, y se cierra; el equipo sale solo de la lista', async () => {
  const resp = await pedir('/api/terminal/abrir', { equipo: 'mac-1', asercion: await firmaPara({ accion: 'terminal', equipo: 'mac-1' }, TS) }, TS);
  const abierta = { ...(await json(resp)), cab: resp.cab };
  assert.equal(abierta.status, 200);
  assert.deepEqual(lanzado.at(-1), { cmd: 'ssh', args: ['-tt', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no', '-e', 'none', '--', 'usuario@mac-1'] });
  // MEDIO 10: la llave de la sesión va en una cookie que la página no puede leer; no sale en la respuesta.
  const galleta = String(abierta.cab['set-cookie']);
  assert.match(galleta, /^puente_term=[\w-]{40,}; HttpOnly; SameSite=Strict; Path=\/api\/terminal; Max-Age=600$/);
  assert.equal('llave' in abierta, false); assert.equal('_cabeceras' in abierta, false);
  const CON = { ...TS, Cookie: galleta.split(';')[0] };
  assert.equal((await pedir('/api/terminal/entrada', { id: 'otra', datos: 'ls\n' }, CON)).status, 404, 'sin el id de la sesión no se escribe');
  assert.equal((await pedir('/api/terminal/entrada', { id: abierta.id, datos: 'ls\n' }, { Cookie: CON.Cookie })).status, 403, 'ni con el id y la cookie, si no llega por Tailscale');
  assert.equal((await pedir('/api/terminal/entrada', { id: abierta.id, datos: 'ls\n' }, TS)).status, 403, 'con el id pero sin la cookie de quien puso la cara, no se escribe');
  assert.equal((await pedir('/api/terminal/salida', { id: abierta.id, desde: 0 }, TS)).status, 403, 'ni se lee');
  assert.equal((await pedir('/api/terminal/cerrar', { id: abierta.id }, { ...TS, Cookie: 'puente_term=' + 'x'.repeat(43) })).status, 403);
  assert.equal(procs.at(-1).escrito.length, 0);
  assert.equal((await pedir('/api/terminal/entrada', { id: abierta.id, datos: 'ls\n' }, CON)).status, 200);
  const s = await json(await pedir('/api/terminal/salida', { id: abierta.id, desde: 0 }, CON));
  assert.equal(s.datos, 'eco:ls\n'); assert.equal(s.vivo, true);
  assert.equal((await json(await pedir('/api/terminal/salida', { id: abierta.id, desde: s.siguiente }, CON))).datos, '');
  assert.equal((await pedir('/api/terminal/cerrar', { id: abierta.id }, CON)).status, 200);
  assert.equal(procs.at(-1).matado, true);
});

test('terminal: caduca a los 10 minutos y a los 3 sin teclear; una sola sesión a la vez', () => {
  let t = 1000;
  const term = crearTerminal({ config: cargarEquipos(join(centro, 'terminal.json')), spawn: spawnFalso, ahora: () => t });
  const x = term.abrir('MAC-1'); t += 2 * 60_000; term.entrada(x.id, 'a', x.llave); t += 2 * 60_000 + 59_000;
  assert.equal(term.salida(x.id, 0, x.llave).vivo, true);
  t += 61_000;
  assert.match(term.salida(x.id, 0, x.llave).motivo, /3 minutos sin usarse/);
  assert.throws(() => term.entrada(x.id, 'a', x.llave), /cerrado|caducado|sin usarse/);
  const y = term.abrir('MAC-CASA'); for (let i = 0; i < 6; i++) { t += 100_000; term.entrada(y.id, 'a', y.llave); }
  t += 100_000;
  assert.match(term.salida(y.id, 0, y.llave).motivo, /10 minutos/);
  const z = term.abrir('MAC-1'), w = term.abrir('MAC-CASA');
  assert.throws(() => term.salida(z.id, 0, z.llave), /ya no existe/);
  assert.equal(term.salida(w.id, 0, w.llave).vivo, true);
  assert.throws(() => term.salida(w.id, 0, z.llave), (e) => e.codigo === 403, 'el id solo, sin la llave de esa sesión, no vale');
  assert.throws(() => term.salida(w.id, 0), (e) => e.codigo === 403);
});
