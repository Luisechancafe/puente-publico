// Terminal de la navegación nueva: tres equipos (uno local, dos por ssh), nombres tal cual se escriben y cierre a los 10 minutos que no depende de la app.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { ARGS_LOCAL, VIDA_MAX, argsSsh, cargarEquipos, crearTerminal, viaTailscale } from '../lib/terminal.mjs';

const fichero = (obj) => { const f = join(mkdtempSync(join(tmpdir(), 'term-')), 'terminal.json'); writeFileSync(f, JSON.stringify(obj)); return f; };
const falso = () => { const p = new EventEmitter(); p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = new PassThrough(); p.matado = false; p.kill = () => { p.matado = true; }; return p; };
const plantilla = new URL('../terminal.ejemplo.json', import.meta.url).pathname;
const LLAVE = 'llave-de-prueba-0001', CUENTA = 'yo@correo.net';
// El ejemplo tal cual está apagado (su «llave» es un texto de relleno). Aquí, como quedaría con una llave apuntada.
const EQUIPOS = { 'mac-casa': 'local', 'mac-1': 'usuario@mac-1', portatil: 'ssh usuario@portatil' };
const ejemplo = fichero({ ...JSON.parse(readFileSync(plantilla, 'utf8')), equipos: EQUIPOS, logins: [CUENTA], llaves: [LLAVE] });
const peticion = (ip, cab = {}) => ({ socket: { remoteAddress: ip }, headers: cab });

test('terminal.ejemplo.json: un equipo local y uno por ssh, y el «ssh » del principio es opcional', () => {
  // Con el ejemplo copiado y solo la llave pegada sigue apagado: faltan el login y el destino de verdad.
  assert.equal(cargarEquipos(fichero({ ...JSON.parse(readFileSync(plantilla, 'utf8')), llaves: [LLAVE] })), null);
  assert.equal(cargarEquipos(fichero({ ...JSON.parse(readFileSync(plantilla, 'utf8')), llaves: [LLAVE], logins: [CUENTA] })).equipos.size, 1, 'el destino «tu-usuario@tu-portatil» no cuenta');
  for (const falso of ['yo@ejemplo.com', 'yo@example.com', 'YO@EJEMPLO.COM']) assert.equal(cargarEquipos(fichero({ equipos: { 'mac-casa': 'local' }, logins: [falso], llaves: [LLAVE] })), null, falso);
  const c = cargarEquipos(ejemplo);
  assert.deepEqual([...c.equipos.entries()], [['MAC-CASA', 'local'], ['MAC-1', 'usuario@mac-1'], ['PORTATIL', 'usuario@portatil']]);
  assert.deepEqual(crearTerminal({ config: c }).equipos(), ['mac-casa', 'mac-1', 'portatil'], 'los nombres salen como se escribieron');
  assert.equal(JSON.parse(readFileSync(plantilla, 'utf8')).equipos.portatil.startsWith('ssh '), true);
  assert.deepEqual(c.logins, [CUENTA]); assert.deepEqual(c.llaves, [LLAVE]);
});

test('T1 y T5: sin «logins» o sin «llaves» (o vacías, o con el texto de relleno del ejemplo) el terminal está apagado', () => {
  const equipos = { 'mac-casa': 'local' };
  assert.equal(cargarEquipos(plantilla), null, 'copiar el ejemplo sin poner una llave de verdad no enciende nada');
  assert.equal(JSON.stringify(JSON.parse(readFileSync(plantilla, 'utf8'))).includes('100.64.0.11'), false, 'el portatil va por nombre, no por IP');
  for (const [caso, j] of Object.entries({ 'sin logins': { equipos, llaves: [LLAVE] }, 'logins vacío': { equipos, logins: [], llaves: [LLAVE] }, 'logins que no es lista': { equipos, logins: CUENTA, llaves: [LLAVE] },
    'sin llaves': { equipos, logins: [CUENTA] }, 'llaves vacía': { equipos, logins: [CUENTA], llaves: [] }, 'llaves con basura': { equipos, logins: [CUENTA], llaves: [7, '', 'con espacios no vale'] } })) {
    assert.equal(cargarEquipos(fichero(j)), null, caso);
    assert.equal(crearTerminal({ config: cargarEquipos(fichero(j)) }).activo, false, caso);
  }
  const bien = crearTerminal({ config: cargarEquipos(fichero({ equipos, logins: [CUENTA], llaves: [LLAVE] })) });
  assert.equal(bien.activo, true); assert.deepEqual(bien.llaves(), [LLAVE]);
  assert.deepEqual(crearTerminal({ config: null }).llaves(), []);
});

test('T4, T5 y T7: entra solo por 127.0.0.1 con la cabecera de una cuenta de la lista; X-Forwarded-For no estorba; una dirección 100.x directa no entra', () => {
  const TS = { 'tailscale-user-login': CUENTA };
  assert.equal(viaTailscale(peticion('127.0.0.1', TS), [CUENTA]), true);
  assert.equal(viaTailscale(peticion('127.0.0.1', { ...TS, 'x-forwarded-for': '100.64.0.20', 'x-forwarded-proto': 'https' }), [CUENTA]), true, 'así llega por tailscale serve');
  assert.equal(viaTailscale(peticion('::1', TS), [CUENTA]), true);
  assert.equal(viaTailscale(peticion('127.0.0.1', {}), [CUENTA]), false);
  assert.equal(viaTailscale(peticion('127.0.0.1', { 'tailscale-user-login': 'otra@example.com' }), [CUENTA]), false);
  assert.equal(viaTailscale(peticion('127.0.0.1', TS), []), false, 'sin lista de cuentas no entra nadie');
  assert.equal(viaTailscale(peticion('127.0.0.1', TS)), false);
  for (const ip of ['100.64.0.1', '100.64.0.11', '::ffff:100.64.0.30', '192.168.1.5']) {
    assert.equal(viaTailscale(peticion(ip, {}), [CUENTA]), false, ip);
    assert.equal(viaTailscale(peticion(ip, TS), [CUENTA]), false, `${ip} con cabecera`);
  }
});

test('T7: ssh no depende de ~/.ssh/config (sin agente prestado, túneles ni órdenes locales) y un fallo al escribir no tira la app', () => {
  const args = argsSsh('usuario@portatil').join(' ');
  for (const o of ['-o ForwardAgent=no', '-o ClearAllForwardings=yes', '-o PermitLocalCommand=no']) assert.ok(args.includes(o), o);
  assert.ok(args.endsWith('-- usuario@portatil'));
  const p = falso(); p.stdin = Object.assign(new EventEmitter(), { write: () => { throw new Error('EPIPE'); } });
  const term = crearTerminal({ config: cargarEquipos(ejemplo), spawn: () => p });
  const x = term.abrir('MAC-CASA');
  assert.doesNotThrow(() => p.stdin.emit('error', new Error('write EPIPE')), 'el error de la tubería tiene quien lo recoja');
  assert.doesNotThrow(() => term.entrada(x.id, 'ls\n', x.llave));
  term.cerrarTodo(); assert.equal(p.matado, true, 'cerrarTodo mata la sesión abierta');
  assert.equal(term.salida(x.id, 0, x.llave).vivo, false);
});

test('abrir: «local» lanza un shell con su pseudo-terminal (expect); el resto, ssh con argumentos en lista y «--» antes del destino', () => {
  const llamadas = [];
  const term = crearTerminal({ config: cargarEquipos(ejemplo), spawn: (o, a) => { llamadas.push([o, ...a]); return falso(); } });
  term.abrir('MAC-CASA'); term.abrir('MAC-1'); term.abrir(term.resolver('portatil'));
  assert.deepEqual(llamadas[0], ARGS_LOCAL);
  assert.equal(llamadas[1][0], 'ssh');
  assert.deepEqual(llamadas[1].slice(-2), ['--', 'usuario@mac-1']);
  assert.deepEqual(llamadas[2].slice(-2), ['--', 'usuario@portatil']);
  for (const l of llamadas) assert.ok(l.every((x) => typeof x === 'string'), 'nada de una sola cadena para un shell');
});

test('«local» empieza en la carpeta personal (cwd = homedir); ssh no lleva cwd', () => {
  const op = [];
  const term = crearTerminal({ config: cargarEquipos(ejemplo), spawn: (o, a, opc) => { op.push(opc); return falso(); } });
  term.abrir('MAC-CASA'); term.abrir('MAC-1');
  assert.equal(op[0].cwd, homedir());
  assert.equal(op[1].cwd, undefined);
});

test('lo escrito a mano pierde las comillas y rayas «bonitas» de iOS; lo demás queda igual', async () => {
  const { normalizar } = await import('../publico/terminal.js');
  assert.equal(normalizar('echo “hola” ‘x’ „y„ — … -n'), 'echo "hola" \'x\' "y" -- ... -n');
  assert.equal(normalizar('ls -la ~/Proyectos'), 'ls -la ~/Proyectos');
});

test('decidirPegado: un renglón se pega normal; varias líneas o modo armado se ejecutan', async () => {
  const { decidirPegado } = await import('../publico/terminal.js');
  assert.equal(decidirPegado('ls\n', false), 'normal');
  assert.equal(decidirPegado('ls\n\n', false), 'normal');
  assert.equal(decidirPegado('a\nb', false), 'ejecutar');
  assert.equal(decidirPegado('ls', true), 'ejecutar');
  assert.equal(decidirPegado('ls', false), 'normal');
});

// Temporizador falso: no espera de verdad; «pasar» dispara lo que toque.
const relojFalso = () => { const pend = new Map(); let n = 0; return { poner: (fn, ms) => { pend.set(++n, { fn, ms }); return n; }, quitar: (h) => { pend.delete(h); }, pasar: () => { for (const [h, x] of [...pend]) { pend.delete(h); x.fn(); } }, pendientes: () => pend.size }; };

test('crearPegado: se arma, a los 30 s se desarma solo, a mano cancela el reloj; armado un renglón se ejecuta, sin armar se pega normal', async () => {
  const { crearPegado } = await import('../publico/terminal.js');
  const r = relojFalso(), avisos = [];
  const p = crearPegado({ temporizador: r, alArmar: () => avisos.push('armado'), alDesarmar: () => avisos.push('desarmado') });
  assert.equal(p.armado, false);
  assert.equal(p.decidir('ls'), 'normal');
  p.armar();
  assert.equal(p.armado, true);
  assert.equal(p.decidir('ls'), 'ejecutar');
  r.pasar();
  assert.equal(p.armado, false, 'a los 30 s se desarma solo');
  assert.equal(p.decidir('ls'), 'normal');
  p.armar(); p.desarmar();
  assert.equal(p.armado, false);
  assert.equal(r.pendientes(), 0, 'desarmar a mano quita el reloj');
  p.desarmar();
  assert.deepEqual(avisos, ['armado', 'desarmado', 'armado', 'desarmado'], 'desarmar sin estar armado no avisa');
});

test('leerConTope: da el texto si llega a tiempo; null si falla, no existe o se pasa del tope; una lectura tardía no cuenta', async () => {
  const { leerConTope } = await import('../publico/terminal.js');
  const r = relojFalso();
  assert.equal(await leerConTope(Promise.resolve('ls'), 4000, r), 'ls');
  assert.equal(await leerConTope(Promise.reject(new Error('no')), 4000, r), null);
  assert.equal(await leerConTope(null, 4000, r), null);
  let tarde; const colgada = new Promise((ok) => { tarde = ok; });
  const espera = leerConTope(colgada, 4000, r);
  r.pasar();
  assert.equal(await espera, null, 'pasado el tope se trata como «no se pudo leer»');
  tarde('rm -rf algo');
  assert.equal(await espera, null, 'la lectura tardía no cambia nada');
});

test('pegarDesdeToque: leer y enfocar se lanzan ya, dentro del toque; sin lectura se arma; con texto a tiempo se ejecuta', async () => {
  const { pegarDesdeToque } = await import('../publico/terminal.js');
  const r = relojFalso();
  const montar = (leer) => { const reg = { pasos: [], ejecutado: [], armado: 0 };
    reg.args = { leer: leer && (() => { reg.pasos.push('leer'); return leer(); }), enfocar: () => reg.pasos.push('enfocar'), ejecutar: async (x) => { reg.ejecutado.push(x); }, armar: () => { reg.armado++; }, temporizador: r };
    return reg; };

  let ok; const a = montar(() => new Promise((res) => { ok = res; }));
  const p = pegarDesdeToque(a.args);
  assert.deepEqual(a.pasos, ['leer', 'enfocar'], 'síncrono: antes de que la función devuelva su promesa y sin await');
  ok('ls'); await p;
  assert.deepEqual(a.ejecutado, ['ls']); assert.equal(a.armado, 0);

  for (const leer of [() => Promise.reject(new Error('iOS no deja')), () => { throw new Error('lanza'); }, undefined, () => undefined]) {
    const b = montar(leer); await pegarDesdeToque(b.args);
    assert.equal(b.armado, 1); assert.deepEqual(b.ejecutado, []); assert.ok(b.pasos.includes('enfocar'));
  }

  let tarde; const c = montar(() => new Promise((res) => { tarde = res; }));
  const q = pegarDesdeToque(c.args);
  r.pasar(); await q;
  assert.equal(c.armado, 1);
  tarde('rm -rf algo'); await new Promise((res) => setImmediate(res));
  assert.deepEqual(c.ejecutado, [], 'la lectura que llega tarde no ejecuta nada');
});

test('altoConTeclado: iPhone en vertical, en horizontal y valores raros', async () => {
  const { altoConTeclado } = await import('../publico/terminal.js');
  assert.equal(altoConTeclado(400), 384);
  assert.equal(altoConTeclado(544), 440, 'pantalla grande: no crece más que sin teclado');
  assert.equal(altoConTeclado(150), 140, 'en horizontal no baja de 140');
  assert.equal(altoConTeclado(0), 140);
  assert.equal(altoConTeclado(NaN), 140);
  assert.equal(altoConTeclado(undefined), 140);
});

test('separar: lo ya terminado por un lado y la última línea sin terminar (el prompt) por otro', async () => {
  const { separar } = await import('../publico/terminal.js');
  assert.deepEqual(separar('usuario@mac-casa ~ % ls\nuno\ndos\nusuario@mac-casa ~ % '), { hecho: 'usuario@mac-casa ~ % ls\nuno\ndos\n', prompt: 'usuario@mac-casa ~ % ' });
  assert.deepEqual(separar('usuario@mac-casa ~ % '), { hecho: '', prompt: 'usuario@mac-casa ~ % ' });
  assert.deepEqual(separar('uno\n'), { hecho: 'uno\n', prompt: '' });
  assert.deepEqual(separar(''), { hecho: '', prompt: '' });
});

test('un destino con opciones, espacios o «local» disfrazado se descarta', () => {
  const c = cargarEquipos(fichero({ equipos: { A: '-oProxyCommand=x', B: 'ssh -oProxyCommand=x', C: 'local; rm -rf ~', D: 'ssh usuario@host name', E: 'local' }, logins: [CUENTA], llaves: [LLAVE] }));
  assert.deepEqual([...c.equipos.keys()], ['E']);
});

test('se cierra a los 10 minutos aunque la app no pregunte más (reloj propio), y la app lo ve cuando vuelve', () => {
  let t = 1000; const p = falso();
  const term = crearTerminal({ config: cargarEquipos(ejemplo), spawn: () => p, ahora: () => t });
  const x = term.abrir('MAC-CASA');
  for (let i = 0; i < 4; i++) { t += 2.4 * 60_000; term.entrada(x.id, 'a', x.llave); }  // se usa: la quietud no la cierra
  term.revisar(); assert.equal(p.matado, false);
  t += 1.1 * 60_000 + 1000; assert.ok(t - 1000 > VIDA_MAX);
  term.revisar();  // lo que hace el reloj, sin ninguna petición de la app
  assert.equal(p.matado, true, 'el proceso muere solo');
  const s = term.salida(x.id, 0, x.llave);
  assert.equal(s.vivo, false); assert.match(s.motivo, /10 minutos/);
  assert.ok(Date.parse(s.caduca) === 1000 + VIDA_MAX, 'la hora de cierre llega a la app para la cuenta atrás');
});

test('la cuenta atrás de la pantalla: minutos y segundos, y «menos de 1 min» al final', async () => {
  const { cuentaAtras, limpiar } = await import('../publico/terminal.js');
  const t0 = Date.parse('2026-11-25T09:00:00Z'), caduca = new Date(t0 + VIDA_MAX).toISOString();
  assert.equal(cuentaAtras(caduca, t0), '10:00');
  assert.equal(cuentaAtras(caduca, t0 + 61_000), '8:59');
  assert.equal(cuentaAtras(caduca, t0 + VIDA_MAX - 30_000), 'menos de 1 min');
  assert.equal(cuentaAtras(caduca, t0 + VIDA_MAX + 5_000), 'menos de 1 min', 'pasada la hora no sale una cuenta negativa');
  assert.equal(limpiar('\x1b[32musuario@mac-casa\x1b[0m ~ % ls\r\nuno\r\n'), 'usuario@mac-casa ~ % ls\nuno\n');
});

test('«local» de verdad (solo en un Mac): abre un shell con terminal, ejecuta y se cierra sin dejar nada vivo', { skip: process.platform !== 'darwin' }, async () => {
  const term = crearTerminal({ config: cargarEquipos(ejemplo) });
  const x = term.abrir('MAC-CASA');
  const espera = (ms) => new Promise((r) => setTimeout(r, ms));
  await espera(1200); term.entrada(x.id, 'echo HOLA-$((20+22)); tty\n', x.llave); await espera(800);
  const s = term.salida(x.id, 0, x.llave);
  assert.match(s.datos, /HOLA-42/); assert.match(s.datos, /\/dev\/ttys\d+/, 'es un terminal de verdad');
  assert.equal(s.vivo, true);
  term.cerrar(x.id, x.llave);
  assert.equal(term.salida(x.id, 0, x.llave).vivo, false);
});

test('T7: al recibir SIGTERM la app cierra el terminal y sale limpia (código 0, no muerta por la señal)', async () => {
  const { spawn } = await import('node:child_process');
  const centro = mkdtempSync(join(tmpdir(), 'centro-sigterm-'));
  const hijo = spawn(process.execPath, [new URL('../servidor.mjs', import.meta.url).pathname], { stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PUENTE_APP_DIR: centro, PUENTE_APP_PUERTO: '0', PUENTE_PUSH: '0', PUENTE_COLA_FRESCA: '0', PUENTE_EJEMPLO: '0' } });
  await new Promise((ok) => hijo.stdout.on('data', (d) => { if (String(d).includes('Puente: http')) ok(); }));
  const fin = new Promise((ok) => hijo.on('exit', (codigo, senal) => ok({ codigo, senal })));
  hijo.kill('SIGTERM');
  assert.deepEqual(await fin, { codigo: 0, senal: null });
});
