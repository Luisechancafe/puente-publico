import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PUENTE_ESTADO = fs.mkdtempSync(path.join(os.tmpdir(), 'puente-'));
const p = await import('./puente.mjs');
const HOOK = new URL('./bloqueo-hook.mjs', import.meta.url).pathname;

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const clavePublica = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const firmar = (e) => sign(null, Buffer.from(p.mensajeFirmado(e)), privateKey).toString('base64');
const encargo = (x = {}) => ({
  id: 'enc_01234567-89ab-4cde-8f01-234567890abc', equipo: 'mac-1', sesion: 'Google', tipo: 'encargo', texto: 'hola',
  contexto: null, modelo: 'sonnet', esfuerzo: 'low', nueva: null, creado: new Date().toISOString(), ...x,
});
const opts = { clavePublica, equipo: 'mac-1', vistos: {} };

test('acepta un encargo bien firmado', () => {
  const e = encargo();
  assert.equal(p.comprobarEncargo(e, firmar(e), opts), null);
});

test('rechaza firma mala, texto cambiado, otro equipo, caducado y repetido', () => {
  const e = encargo();
  const f = firmar(e);
  assert.equal(p.comprobarEncargo(e, firmar(encargo({ texto: 'otro' })), opts), 'firma no válida');
  assert.equal(p.comprobarEncargo({ ...e, texto: 'rm -rf /' }, f, opts), 'firma no válida');
  assert.equal(p.comprobarEncargo(e, undefined, opts), 'sin firma');
  const otro = encargo({ equipo: 'portatil' });
  assert.equal(p.comprobarEncargo(otro, firmar(otro), opts), 'encargo de otro equipo');
  const viejo = encargo({ creado: new Date(Date.now() - 25 * 3600e3).toISOString() });
  assert.equal(p.comprobarEncargo(viejo, firmar(viejo), opts), 'encargo caducado');
  assert.equal(p.comprobarEncargo(e, f, { ...opts, vistos: { 'enc_01234567-89ab-4cde-8f01-234567890abc': { inicio: 1 } } }), 'encargo repetido');
  // Lo que solo se recibió (formato viejo, un número) no bloquea: un encargo devuelto a la cola puede volver.
  assert.equal(p.comprobarEncargo(e, f, { ...opts, vistos: { 'enc_01234567-89ab-4cde-8f01-234567890abc': 1 } }), null);
  const raro = encargo({ modelo: 'gpt' });
  assert.equal(p.comprobarEncargo(raro, firmar(raro), opts), 'modelo no válido');
});

test('el orden de claves del mensaje firmado es fijo', () => {
  const a = p.mensajeFirmado({ creado: 'x', id: 'y', nueva: { rama: 'r', proyecto: 'p' } });
  assert.equal(a, '{"id":"y","equipo":null,"sesion":null,"tipo":null,"texto":null,"contexto":null,"modelo":null,"esfuerzo":null,"nueva":{"proyecto":"p","rama":"r"},"creado":"x"}');
});

test('el texto nunca va en los argumentos y la carga es ligera', () => {
  const s = { sessionId: 'abc', modelo: 'haiku', esfuerzo: 'low' };
  const a = p.argumentos(s, encargo({ texto: '; rm -rf ~' }), { mcp: ['/tmp/notion.json'] });
  assert.ok(!a.some((x) => x.includes('rm -rf ~')));
  for (const f of ['--strict-mcp-config', '--disable-slash-commands', '--system-prompt-snapshot']) assert.ok(a.includes(f));
  assert.deepEqual(a.slice(a.indexOf('--resume'), a.indexOf('--resume') + 2), ['--resume', 'abc']);
  assert.ok(a.includes('/tmp/notion.json'));
  assert.ok(a.includes('Bash(gh pr merge:*)'));
  assert.ok(a.includes('Bash(git push origin main:*)'));
  const nueva = {};
  p.argumentos(nueva, encargo(), null);
  assert.match(nueva.sessionId, /^[0-9a-f-]{36}$/);
});

test('los plugins se apagan uno a uno; si no hay lista, el encargo sigue', async () => {
  const falso = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'puente-claude-')), 'claude');
  fs.writeFileSync(falso, '#!/bin/sh\n[ "$1 $2 $3" = "plugin list --json" ] && echo \'[{"id":"a@x","enabled":true},{"id":"b@y","enabled":false}]\'\n', { mode: 0o755 });
  const apagados = await p.pluginsApagados(falso);
  assert.deepEqual(apagados, { 'cc-plugin-agents-md@builtin': false, 'a@x': false, 'b@y': false });
  const a = p.argumentos({}, encargo(), null, apagados);
  assert.deepEqual(JSON.parse(a[a.indexOf('--settings') + 1]), { enabledPlugins: apagados });
  assert.deepEqual(await p.pluginsApagados('/no/existe/claude'), { 'cc-plugin-agents-md@builtin': false });
});

test('bloqueo: uno solo a la vez y se libera; huérfano se recupera', () => {
  assert.equal(p.cogerBloqueo('s1', { encargo: 'e', sesion: 'Google' }), true);
  assert.equal(p.cogerBloqueo('s1', {}), false);
  assert.equal(p.leerBloqueo('s1').sesion, 'Google');
  p.soltarBloqueo('s1');
  assert.equal(p.leerBloqueo('s1'), null);
  fs.writeFileSync(path.join(process.env.PUENTE_ESTADO, 'bloqueos', 's2.json'), JSON.stringify({ pid: 999999 }));
  assert.equal(p.cogerBloqueo('s2', {}), true);
  p.soltarBloqueo('s2');
});

test('hook: bloquea al usuario mientras trabaja el puente, deja pasar al puente y al resto', () => {
  const correr = (sid, env = {}) => spawnSync('node', [HOOK], {
    input: JSON.stringify({ session_id: sid }), encoding: 'utf8', env: { ...process.env, PUENTE_ENCARGO: '', ...env },
  }).stdout;
  p.cogerBloqueo('s3', { encargo: 'enc_9', sesion: 'Mesas', desde: 'ahora' });
  assert.equal(JSON.parse(correr('s3')).decision, 'block');
  assert.equal(correr('s3', { PUENTE_ENCARGO: 'enc_9' }), '');
  assert.equal(correr('otra'), '');
  p.soltarBloqueo('s3');
  assert.equal(correr('s3'), '');
  const roto = spawnSync('node', [HOOK], { input: 'no es json', encoding: 'utf8' });
  assert.equal(roto.status, 0);
});

test('lee el resultado estructurado y los fallos', () => {
  const r = p.leerResultado({ code: 0, out: JSON.stringify({ structured_output: { estado: 'duda', resumen: '¿A o B?' }, total_cost_usd: 0.01, session_id: 'x' }) });
  assert.deepEqual(r, { estado: 'duda', resumen: '⚠️ No repasó lo pedido punto por punto: compruébalo.\n\n¿A o B?', coste_usd: 0.01, session_id: 'x', puntos: 0, faltan: 1, ayudantes: 0 });
  const todo = p.leerResultado({ code: 0, out: JSON.stringify({ structured_output: { estado: 'hecho', resumen: 'Listo', puntos: [{ pedido: 'a', hecho: true }] } }) });
  assert.deepEqual([todo.resumen, todo.puntos, todo.faltan], ['Listo', 1, 0]);
  assert.equal(p.leerResultado({ code: 1, out: '', err: 'boom' }).estado, 'fallo');
});

test('revisión de seguridad: bloqueo ilegible no se borra, hook no se salta con otra variable', () => {
  const f = path.join(process.env.PUENTE_ESTADO, 'bloqueos', 's4.json');
  fs.writeFileSync(f, ''); // a medio escribir
  assert.equal(p.cogerBloqueo('s4', {}), false);
  fs.rmSync(f);
  p.cogerBloqueo('s5', { encargo: 'enc_bueno', sesion: 'Mesas', desde: 'ahora' });
  const out = spawnSync('node', [HOOK], { input: JSON.stringify({ session_id: 's5' }), encoding: 'utf8', env: { ...process.env, PUENTE_ENCARGO: '1' } }).stdout;
  assert.equal(JSON.parse(out).decision, 'block');
  p.soltarBloqueo('s5');
});

test('revisión de seguridad: nombres heredados y caducidad en espera', async () => {
  const fin = [];
  const puente = new p.Puente({ proyectos: {} });
  puente.terminar = async (e, estado, resumen) => { fin.push([estado, resumen]); };
  puente.intentar(encargo({ sesion: 'constructor' }), []);
  puente.intentar(encargo({ sesion: 'Nueva', nueva: { proyecto: 'toString', rama: null } }), []);
  puente.intentar(encargo({ creado: new Date(Date.now() - 25 * 3600e3).toISOString() }), []);
  assert.match(fin[0][1], /No hay ninguna sesión/);
  assert.match(fin[1][1], /No conozco el proyecto/);
  assert.match(fin[2][1], /caducó/);
});

test('lee el tope en dólares del encargo y no inventa otro', () => {
  assert.equal(p.topeDe({ texto: 'Tope: 2 US$.' }), 2);
  assert.equal(p.topeDe({ texto: 'x', contexto: 'tope de 1,5 USD' }), 1.5);
  assert.equal(p.topeDe({ texto: 'tope de 20 mensajes' }), null);
  assert.ok(p.argumentos({}, encargo({ texto: 'Tope: 2 US$' }), null).join(' ').includes('--max-budget-usd 2'));
  assert.ok(!p.argumentos({}, encargo(), null).includes('--max-budget-usd'));
});

test('cada sesión nueva tiene su rama y su carpeta; la misma rama no se reparte', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-'));
  const repo = path.join(dir, 'repo');
  const g = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  fs.mkdirSync(repo);
  g('init', '-q', '-b', 'main');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  const a = p.crearWorktree({ repo, raiz: dir, sesion: 'Marketing Digital 2', id: 'enc_01234567-89ab', rama: null });
  assert.equal(a.rama, 'puente/marketing-digital-2-01234567');
  assert.ok(fs.existsSync(a.carpeta));
  const b = p.crearWorktree({ repo, raiz: dir, sesion: 'Otra', id: 'enc_aaaaaaaa-89ab', rama: a.rama });
  assert.match(b.error, /ya la está usando/);
  assert.match(p.crearWorktree({ repo, raiz: dir, sesion: 'Mala', id: 'enc_bbbbbbbb', rama: 'a b' }).error, /no es válido/);
  assert.equal(p.crearWorktree({ repo: dir, raiz: dir, sesion: 'x', id: 'enc_cccccccc' }).sinGit, true);
});

test('5. comprobación al terminar: lo que falta va delante del resumen y en el aviso', async () => {
  const out = JSON.stringify({ structured_output: { estado: 'hecho', resumen: 'Pantalla hecha.', puntos: [
    { pedido: 'Construir la pantalla', hecho: true },
    { pedido: 'Usar las skills de Apple', hecho: false, nota: 'no estaban disponibles' },
    { pedido: 'Capturas en el móvil', hecho: false },
  ] }, total_cost_usd: 1 });
  const r = p.leerResultado({ code: 0, out });
  assert.equal(r.estado, 'hecho');
  assert.equal(r.resumen, '⚠️ Falta 2 de 3: Usar las skills de Apple (no estaban disponibles); Capturas en el móvil\n\nPantalla hecha.');
  assert.deepEqual([r.puntos, r.faltan], [3, 2]);
  const esquema = JSON.parse(p.argumentos({}, encargo(), null)[4]);
  assert.ok(esquema.required.includes('puntos'));
  // El Mac lo dice en la notificación y en el registro (la app del Puente lee la línea «falta»).
  const puente = new p.Puente({ proyectos: {} });
  const enviados = [];
  puente.estado = async (id, estado, extra) => { enviados.push([estado, extra.resumen]); return true; };
  const lineas = [];
  const log = console.log;
  console.log = (...a) => lineas.push(a.join(' '));
  try { await puente.terminar(encargo(), r.estado, r.resumen, { coste_usd: 1 }, r); } finally { console.log = log; }
  assert.match(enviados[0][1], /^⚠️ Falta 2 de 3/);
  assert.ok(lineas.some((l) => / falta enc_\S+ Google · 2 de 3 puntos sin hacer$/.test(l)), lineas.join('\n'));
});

test('las skills solo se apagan si el encargo no las pide', () => {
  assert.ok(p.argumentos({}, encargo({ texto: 'Haz la pantalla' }), null).includes('--disable-slash-commands'));
  assert.ok(!p.argumentos({}, encargo({ texto: 'Usa las skills de Apple' }), null).includes('--disable-slash-commands'));
  assert.ok(!p.argumentos({}, encargo({ contexto: 'lee .claude/skills/apple-look/SKILL.md' }), null).includes('--disable-slash-commands'));
});

test('versión 2: pide solo lo que puede empezar y devuelve lo que no', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puente-v2-'));
  const puente = new p.Puente({ proyectos: { 'proyecto-a': { carpeta: dir }, 'mal nombre': {} } });
  puente.fRegistro = path.join(dir, 'sesiones.json');
  fs.writeFileSync(puente.fRegistro, JSON.stringify({
    Abierta: { proyecto: 'proyecto-a', carpeta: dir, sessionId: 'sid-abierta' },
    Libre: { proyecto: 'proyecto-a', carpeta: dir, sessionId: 'sid-libre' },
    SinGitA: { proyecto: 'x', carpeta: '/tmp/sin-git', exclusiva: true, sessionId: 'a' },
    SinGitB: { proyecto: 'x', carpeta: '/tmp/sin-git', exclusiva: true, sessionId: 'b' },
  }));
  puente.trabajando.add('SinGitA');
  assert.deepEqual(puente.noPuedenEmpezar([{ sessionId: 'sid-abierta' }]).sort(), ['Abierta', 'SinGitA', 'SinGitB']);
  // Lo que envía al buzón: versión, proyectos válidos y la lista «no» en la URL.
  const llamadas = [];
  puente.api = async (ruta, cuerpo) => { llamadas.push([ruta, cuerpo]); return null; };
  const claude = path.join(dir, 'claude');
  fs.writeFileSync(claude, '#!/bin/sh\necho \'[{"sessionId":"sid-abierta"}]\'\n', { mode: 0o755 });
  puente.claude = claude;
  await puente.vuelta();
  assert.deepEqual(llamadas[0][1].proyectos, ['proyecto-a']);
  assert.equal(llamadas[0][1].version, 2);
  const url = new URL(llamadas[1][0], 'https://x');
  assert.equal(url.searchParams.get('v'), '2');
  assert.deepEqual(JSON.parse(url.searchParams.get('no')).sort(), ['Abierta', 'SinGitA', 'SinGitB']);
  // Lleno: no pide nada.
  for (let i = 0; i < 8; i++) puente.trabajando.add(`s${i}`);
  llamadas.length = 0;
  await puente.vuelta();
  assert.equal(llamadas.length, 1);
  puente.trabajando.clear();
  // Si llega uno que no puede empezar (sesión abierta), vuelve a la cola y su sesión se aplaza.
  const enviados = [];
  puente.estado = async (id, estado, extra) => { enviados.push([estado, extra?.resumen]); return true; };
  await puente.intentar(encargo({ sesion: 'Abierta' }), [{ sessionId: 'sid-abierta' }]);
  assert.equal(enviados[0][0], 'pendiente');
  assert.match(enviados[0][1], /abierta en tu Mac/);
  assert.ok(puente.noPuedenEmpezar([]).includes('Abierta'));
  assert.ok(!puente.noPuedenEmpezar([], Date.now() + 61_000).includes('Abierta'));
});

test('13. proyecto desconocido: dice cuáles conoce y cómo darlo de alta', async () => {
  const fin = [];
  const puente = new p.Puente({ proyectos: { 'proyecto-a': {}, 'proyecto-b': {} } });
  puente.terminar = async (e, estado, resumen) => { fin.push(resumen); };
  puente.intentar(encargo({ sesion: 'Nueva', nueva: { proyecto: 'proyecto-c', rama: null } }), []);
  assert.match(fin[0], /No conozco el proyecto «proyecto-c».*Conozco: proyecto-a, proyecto-b.*config\.json.*"proyecto-c": \{"carpeta"/);
});

test('marca como visto al empezar, no al recibir, y limpia lo viejo de los dos formatos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puente-vistos-'));
  const puente = new p.Puente({});
  puente.fVistos = path.join(dir, 'vistos.json');
  const ahora = Date.now();
  fs.writeFileSync(puente.fVistos, JSON.stringify({ viejoNum: ahora - 3 * 86400e3, viejoObj: { inicio: ahora - 3 * 86400e3 }, reciente: ahora }));
  puente.marcarVisto('enc_x', ahora);
  assert.deepEqual(JSON.parse(fs.readFileSync(puente.fVistos, 'utf8')), { reciente: ahora, enc_x: { inicio: ahora } });
});

test('1. ayudantes: encuentra los procesos con la marca del encargo, y no los de otro', () => {
  const ps = `  PID COMMAND
  101 node agente.mjs PATH=/bin PUENTE_ENCARGO=enc_a HOME=/x
  102 codex exec PUENTE_ENCARGO=enc_a
  103 node otro.mjs PUENTE_ENCARGO=enc_ab HOME=/x
  ${process.pid} node puente.mjs PUENTE_ENCARGO=enc_a`;
  assert.deepEqual(p.ayudantesVivos('enc_a', ps), [101, 102]);
});

test('1. no se da por hecho con ayudantes trabajando: espera, vuelve a llamar a la sesión y suma el gasto', async () => {
  const puente = new p.Puente({ proyectos: {} });
  const e = encargo({ id: 'enc_x' });
  let llamadas = 0;
  const salidas = ['1 x PUENTE_ENCARGO=enc_x', '1 x PUENTE_ENCARGO=enc_x', ''];
  const ps = async () => salidas.shift() ?? '';
  const lanzados = [];
  const lanzar = async (_c, args, _cwd, entrada) => { lanzados.push([args[args.indexOf('--resume') + 1], entrada]); llamadas++;
    return { code: 0, out: JSON.stringify({ structured_output: { estado: 'hecho', resumen: 'Revisado todo.', puntos: [{ pedido: 'a', hecho: true }] }, total_cost_usd: 0.5, session_id: 's1' }) }; };
  const r0 = { estado: 'hecho', resumen: 'Repartido.', coste_usd: 1, session_id: 's1', ayudantes: 0 };
  const r = await puente.esperarAyudantes(e, { sessionId: 's1' }, r0, { ps, pausaMs: 1, lanzar });
  assert.equal(llamadas, 1);
  assert.deepEqual(lanzados[0], ['s1', 'Ya no queda ningún ayudante en marcha. Revisa lo que dejaron hecho, termina lo que falte y rellena el resultado.']);
  assert.deepEqual([r.estado, r.resumen, r.coste_usd], ['hecho', 'Revisado todo.', 1.5]);
  // Sin ayudantes, no hace nada.
  const igual = await puente.esperarAyudantes(e, {}, r0, { ps: async () => '', lanzar });
  assert.deepEqual(igual, r0);
  assert.equal(llamadas, 1);
});

test('1. si los ayudantes no acaban a tiempo, o la sesión insiste en que siguen, queda en «duda», nunca «hecho»', async () => {
  const puente = new p.Puente({ proyectos: {} });
  const e = encargo({ id: 'enc_y' });
  const tarde = await puente.esperarAyudantes(e, {}, { estado: 'hecho', resumen: 'Listo', ayudantes: 0 },
    { ps: async () => '7 x PUENTE_ENCARGO=enc_y', pausaMs: 1, hasta: Date.now() + 20 });
  assert.equal(tarde.estado, 'duda');
  assert.match(tarde.resumen, /^⚠️ Quedan 1 ayudantes trabajando/);
  const terca = await puente.esperarAyudantes(e, {}, { estado: 'hecho', resumen: 'Listo', ayudantes: 2 }, { ps: async () => '', pausaMs: 1,
    lanzar: async () => ({ code: 0, out: JSON.stringify({ structured_output: { estado: 'hecho', resumen: 'x', puntos: [], ayudantes_en_marcha: 2 } }) }) });
  assert.equal(terca.estado, 'duda');
  assert.match(terca.resumen, /aún tiene 2 ayudantes/);
});

test('solo lectura: firma con la marca y sesión sin herramientas que cambien nada', () => {
  const e = encargo({ solo_lectura: true });
  assert.ok(p.mensajeFirmado(e).endsWith(',"solo_lectura":true}'));
  assert.equal(p.comprobarEncargo(e, firmar(e), opts), null);
  const sinMarca = encargo();
  assert.equal(p.comprobarEncargo({ ...sinMarca, solo_lectura: true }, firmar(sinMarca), opts), 'firma no válida', 'no se puede añadir la marca sin firmarla');
  const a = p.argumentos({ sessionId: 'abc' }, e, { mcp: ['/tmp/notion.json'] });
  const tools = a.slice(a.indexOf('--tools') + 1, a.indexOf('--system-prompt-snapshot'));
  assert.deepEqual(tools, ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch']);
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'dontAsk');
  for (const t of ['Bash', 'Edit', 'Write', 'Agent']) assert.ok(a.slice(a.indexOf('--disallowedTools')).includes(t), t);
  assert.ok(!a.includes('/tmp/notion.json'), 'sin conectores del proyecto');
  assert.match(a[a.indexOf('--append-system-prompt') + 1], /SOLO LECTURA/);
  // Un encargo normal no cambia.
  const n = p.argumentos({ sessionId: 'abc' }, encargo(), null);
  assert.ok(!n.includes('--tools') && n.includes('auto'));
});

test('solo lectura: la foto de git cambia si la carpeta cambia', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lect-'));
  spawnSync('git', ['-C', dir, 'init', '-q']);
  spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']);
  const antes = p.estadoGit(dir);
  assert.equal(p.estadoGit(dir), antes);
  fs.writeFileSync(path.join(dir, 'nuevo.txt'), 'x');
  assert.notEqual(p.estadoGit(dir), antes);
  assert.equal(p.estadoGit('/no/existe'), null);
});

// ---------- prioridad 2 ----------

const asistente = (id, contenido, uso = { input_tokens: 1000, output_tokens: 1000 }, model = 'claude-sonnet-5-5') =>
  JSON.stringify({ type: 'assistant', message: { id, model, usage: uso, content: contenido } });
const herramientaUso = (name, input) => ({ type: 'tool_use', name, input });

test('10. seguimiento: paso, archivos de la carpeta, turnos y gasto estimado (sin repetir mensajes)', () => {
  const seg = new p.Seguimiento('/repo', 2);
  seg.linea('no es json');
  seg.linea(asistente('m1', [herramientaUso('Edit', { file_path: '/repo/src/a.ts' })]));
  seg.linea(asistente('m1', [herramientaUso('Write', { file_path: 'docs/b.md' })])); // mismo mensaje: no suma otra vez
  seg.linea(asistente('m2', [herramientaUso('Write', { file_path: '/tmp/fuera.txt' }), herramientaUso('Bash', { command: 'npm test -- --token=SECRETO' })]));
  seg.linea(asistente('m3', [herramientaUso('StructuredOutput', { estado: 'hecho' })]));
  const f = seg.foto(['src/a.ts', 'README.md']);
  assert.deepEqual(f.archivos, ['src/a.ts', 'docs/b.md', 'README.md']);
  assert.equal(f.paso, 'Bash: npm');
  assert.equal(f.turnos, 3);
  assert.equal(f.coste_estimado_usd, 0.05); // 3 × (1000 × 3 + 1000 × 15) / 1e6 = 0,054
  assert.equal(f.tope_usd, 2);
  assert.equal(new p.Seguimiento('/r').foto().coste_estimado_usd, null);
  // Nada privado sale del Mac (revisión independiente).
  for (const [orden, paso] of [['export API_KEY=sk-live-123 && curl x', 'Bash'], ['TOKEN=abc123 npm test', 'Bash'],
    ['psql postgres://u:pw@h/db -c x', 'Bash: psql'], ['cd /Users/x/Clientes/Acme && ls', 'Bash: cd'], ['/usr/bin/env x', 'Bash'], ['echo secreto', 'Bash']]) {
    assert.equal(p.describirPaso('Bash', { command: orden }), paso, orden);
  }
  assert.equal(p.describirPaso('Grep', { pattern: 'tu@ejemplo.com' }), 'Grep');
  assert.equal(p.describirPaso('Task', { description: 'Revisa el cliente Acme' }), 'Task');
});

test('12. archivos de la rama: lo cambiado respecto a origin/HEAD y lo que está sin guardar', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-'));
  const g = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); g('commit', '-q', '--allow-empty', '-m', 'base');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD'); g('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  g('checkout', '-q', '-b', 'rama');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x'); fs.writeFileSync(path.join(dir, 'b.txt'), 'x'); fs.writeFileSync(path.join(dir, 'c.txt'), 'x');
  g('add', '.'); g('commit', '-q', '-m', 'a');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'cambiado'); // « M b.txt», la primera línea: antes perdía la «b»
  fs.writeFileSync(path.join(dir, 'ñandú é.txt'), 'y');
  g('mv', 'c.txt', 'd.txt');
  assert.deepEqual((await p.archivosGit(dir)).sort(), ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'ñandú é.txt'].sort());
  assert.deepEqual(await p.archivosGit('/no/existe'), []);
});

// Claude de mentira: «agents» y «plugin list» devuelven [], y -p escribe stream-json, trabaja hasta que le llega SIGINT
// (entonces escribe su «result» y sale, como el de verdad) o hasta acabar. Con el texto de PARAR contesta al momento.
function claudeFalso(dir, { duracion = 3000 } = {}) {
  const f = path.join(dir, 'claude');
  fs.writeFileSync(f, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'agents' || a[0] === 'plugin') { console.log('[]'); process.exit(0); }
const sid = a[a.indexOf(a.includes('--resume') ? '--resume' : '--session-id') + 1];
let entrada = '', fin = null, pendiente = false;
process.on('SIGINT', () => (fin ? fin('hecho', 0.2) : (pendiente = true)));
process.stdin.on('data', (d) => { entrada += d; });
process.stdin.on('end', () => {
  // «type» al final, como a veces lo pone el Claude de verdad.
  fin = (estado, coste) => { console.log(JSON.stringify({ total_cost_usd: coste, session_id: sid, type: 'result',
    structured_output: { estado, resumen: entrada.includes('PARAR') ? 'Nota y commit hechos.' : 'Listo.', puntos: [{ pedido: 'x', hecho: true }] } })); process.exit(0); };
  if (entrada.includes('PARAR')) return fin('hecho', 0.01);
  console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'haiku', usage: { output_tokens: 10 }, content: [{ type: 'tool_use', name: 'Edit', input: { file_path: process.cwd() + '/x.txt' } }] } }));
  if (pendiente) fin('hecho', 0.2);
  setTimeout(() => fin('hecho', 0.5), ${duracion});
});
`, { mode: 0o755 });
  return f;
}

function puenteDePrueba({ duracion, buzon3 = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-'));
  const puente = new p.Puente({ proyectos: { demo: { carpeta: dir } }, claude: claudeFalso(dir, { duracion }) });
  puente.fRegistro = path.join(dir, 'sesiones.json');
  puente.fVistos = path.join(dir, 'vistos.json');
  fs.writeFileSync(puente.fRegistro, JSON.stringify({ Larga: { proyecto: 'demo', carpeta: dir, sessionId: null } }));
  const enviados = [];
  puente.buzon3 = buzon3;
  puente.api = async (ruta, cuerpo) => { enviados.push([ruta, cuerpo]); return null; };
  return { puente, dir, enviados, estados: () => enviados.filter(([r]) => r === '/mac/estado').map(([, c]) => c) };
}
const esperaHasta = async (cond, ms = 5000) => { const fin = Date.now() + ms; while (!cond()) { if (Date.now() > fin) throw new Error('tiempo'); await new Promise((r) => setTimeout(r, 20)); } };

test('8. pausar: SIGINT a Claude, queda «pausado» con su session_id guardado para retomar', async () => {
  const { puente, dir, estados } = puenteDePrueba({ duracion: 20000 });
  const e = encargo({ id: 'enc_pausa', sesion: 'Larga', modelo: null, esfuerzo: null });
  const fin = puente.trabajar(e, JSON.parse(fs.readFileSync(puente.fRegistro, 'utf8')).Larga);
  await esperaHasta(() => puente.seguimientos.get('enc_pausa')?.mensajes.size);
  puente.atenderControl([{ id: 'enc_pausa', control: 'pausar' }, { id: 'enc_otro', control: 'pausar' }]);
  await fin;
  const ultimo = estados().at(-1);
  assert.equal(ultimo.estado, 'pausado');
  assert.match(ultimo.resumen, /^Pausado por ti/);
  assert.match(ultimo.session_id, /^[0-9a-f-]{36}$/);
  assert.equal(ultimo.coste_usd, 0.2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'sesiones.json'), 'utf8')).Larga.sessionId, ultimo.session_id);
  assert.equal(puente.hijos.size + puente.controles.size, 0);
});

test('9. parar: guarda con un turno corto (NOTA-PARADA.md) y queda «pausado»; si no responde en 2 min, lo dice', async () => {
  const { puente, estados } = puenteDePrueba({ duracion: 20000 });
  const e = encargo({ id: 'enc_parar', sesion: 'Larga', modelo: null, esfuerzo: null });
  const fin = puente.trabajar(e, JSON.parse(fs.readFileSync(puente.fRegistro, 'utf8')).Larga);
  await esperaHasta(() => puente.seguimientos.get('enc_parar')?.mensajes.size);
  puente.atenderControl([{ id: 'enc_parar', control: 'parar' }]);
  await fin;
  const ultimo = estados().at(-1);
  assert.equal(ultimo.estado, 'pausado');
  assert.match(ultimo.resumen, /^Parado por ti: guardó su trabajo[\s\S]*Nota y commit hechos/);
  assert.equal(ultimo.coste_usd, 0.21);
  // Sin respuesta a tiempo: lo dice y no inventa que guardó.
  puente.controles.set('enc_x', 'parar');
  await puente.pausar(encargo({ id: 'enc_x', sesion: 'Larga' }), { proyecto: 'demo', carpeta: os.tmpdir(), sessionId: 's' }, { session_id: 's' },
    { lanzar: async () => ({ code: null, out: '', err: '', cortado: true }) });
  assert.match(estados().at(-1).resumen, /no guardó en 2 minutos/);
  // Solo lectura: no hay turno de guardar.
  puente.controles.set('enc_l', 'parar');
  let lanzado = false;
  await puente.pausar(encargo({ id: 'enc_l', sesion: 'Larga', solo_lectura: true }), { proyecto: 'demo', carpeta: os.tmpdir() }, {},
    { lanzar: async () => { lanzado = true; return {}; } });
  assert.equal(lanzado, false);
  assert.match(estados().at(-1).resumen, /solo lectura/);
});

test('10. progreso en directo: se manda solo con buzón nuevo y solo si cambia; aviso al 80 % del tope una vez', async () => {
  const { puente, dir, enviados } = puenteDePrueba({ duracion: 400 });
  const e = encargo({ id: 'enc_prog', sesion: 'Larga', texto: 'Tope: 0,000001 US$' });
  const sesion = { proyecto: 'demo', carpeta: dir, sessionId: 's' };
  const lineas = [];
  const log = console.log; console.log = (...a) => lineas.push(a.join(' '));
  try {
    await puente.correrClaude(e, sesion, ['-p', '--resume', 's'], 'hola', { progresoMs: 100 });
  } finally { console.log = log; }
  const progresos = enviados.filter(([r]) => r === '/mac/progreso');
  const textos = progresos.map(([, c]) => JSON.stringify(c.progreso));
  assert.ok(progresos.length >= 1 && new Set(textos).size === textos.length, 'el mismo progreso no se repite');
  assert.deepEqual(progresos.at(-1)[1].progreso, { paso: 'Edit x.txt', archivos: ['x.txt'], turnos: 1, coste_estimado_usd: 0, tope_usd: 0.000001 });
  assert.equal(lineas.filter((l) => / tope enc_prog /.test(l)).length, 0, 'gasto 0: sin aviso');
  // Con buzón viejo no se manda nada.
  const viejo = puenteDePrueba({ duracion: 300, buzon3: false });
  await viejo.puente.correrClaude(e, { ...sesion, carpeta: viejo.dir }, ['-p'], 'hola', { progresoMs: 50 });
  assert.equal(viejo.enviados.length, 0);
  // Aviso de tope en directo: una sola vez.
  const seg = new p.Seguimiento(dir, 1);
  seg.linea(asistente('m', [], { output_tokens: 100000 }, 'opus'));
  const avisos = [];
  console.log = (...a) => avisos.push(a.join(' '));
  try { await puente.enviarProgreso(e, sesion, seg); await puente.enviarProgreso(e, sesion, seg); } finally { console.log = log; }
  assert.equal(avisos.filter((l) => / tope enc_prog /.test(l)).length, 1);
});

test('compatibilidad: con buzón viejo (sin cabecera) dice versión 2 y no usa lo nuevo; con buzón nuevo, versión 3 y control', async () => {
  const puente = new p.Puente({ url: 'https://buzon.test', llave: 'x', proyectos: {} });
  puente.fRegistro = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cmp-')), 's.json');
  const peticiones = [];
  let cabeceras = {};
  const real = globalThis.fetch;
  globalThis.fetch = async (url, o) => { peticiones.push([String(url), o.body ? JSON.parse(o.body) : null]); return new Response(null, { status: 204, headers: cabeceras }); };
  try {
    await puente.informarSesiones([]);
    await puente.informarSesiones([]);
    assert.equal(peticiones[1][1].version, 2);
    assert.equal(puente.buzon3, false);
    cabeceras = { 'X-Puente-Buzon': '3', 'X-Puente-Control': JSON.stringify([{ id: 'enc_c', control: 'pausar' }]) };
    const senales = [];
    puente.hijos.set('enc_c', { pid: -1, exitCode: null, signalCode: null, kill: (s) => senales.push(s) });
    await puente.informarSesiones([]);
    await puente.informarSesiones([]);
    assert.equal(peticiones[3][1].version, 3);
    assert.deepEqual(senales, ['SIGINT'], 'una sola señal aunque el control llegue dos veces');
    assert.equal(puente.controles.get('enc_c'), 'pausar');
    // Lleno: con buzón nuevo pregunta solo por el control; con buzón viejo no pide nada.
    puente.claude = claudeFalso(fs.mkdtempSync(path.join(os.tmpdir(), 'cmp2-')));
    for (let i = 0; i < 8; i++) puente.trabajando.add(`s${i}`);
    peticiones.length = 0;
    await puente.vuelta();
    assert.ok(peticiones.some(([u]) => u.includes('solo_control=1')));
    cabeceras = {};
    await puente.informarSesiones([]);
    peticiones.length = 0;
    await puente.vuelta();
    assert.ok(!peticiones.some(([u]) => u.includes('/mac/siguiente')));
  } finally { globalThis.fetch = real; }
});

test('revisión: no pausa lo que ya terminó solo; pausa nada más empezar una sesión nueva no guarda un id sin conversación', async () => {
  const puente = new p.Puente({ proyectos: {} });
  const senales = [];
  puente.hijos.set('enc_fin', { pid: -1, exitCode: 0, signalCode: null, kill: (x) => senales.push(x) });
  puente.atenderControl([{ id: 'enc_fin', control: 'pausar' }]);
  assert.deepEqual(senales, []);
  assert.equal(puente.controles.has('enc_fin'), false);
  const { puente: q, dir, estados } = puenteDePrueba();
  q.controles.set('enc_n', 'parar');
  let lanzado = false;
  await q.pausar(encargo({ id: 'enc_n', sesion: 'Larga' }), { proyecto: 'demo', carpeta: dir, sessionId: 'inventado' }, { session_id: null },
    { sesionNueva: true, lanzar: async () => { lanzado = true; return {}; } });
  assert.equal(lanzado, false);
  assert.equal(estados().at(-1).session_id, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'sesiones.json'), 'utf8')).Larga.sessionId, null);
});

test('revisión: si «claude» no se puede ejecutar, el encargo falla y el Puente sigue vivo', async () => {
  const { puente, dir, estados } = puenteDePrueba();
  puente.claude = path.join(dir, 'no-existe');
  await puente.correrClaude(encargo({ id: 'enc_e' }), { carpeta: dir }, ['-p'], 'x').then((r) => assert.match(r.err, /ENOENT/));
});

test('tope de sesiones: con 116 se envían las 100 más recientes y con 40 las 40', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puente-tope-'));
  const puente = new p.Puente({ proyectos: {} });
  puente.fRegistro = path.join(dir, 'sesiones.json');
  puente.api = async (ruta, cuerpo) => { enviadas.push(cuerpo.sesiones); return null; };
  const enviadas = [];
  const crear = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`S${i}`, { proyecto: 'x', sessionId: `id${i}`, actividad: new Date(Date.UTC(2026, 10, 1) + (i * 37 % n) * 60_000).toISOString() }]));
  const reg116 = crear(116);
  fs.writeFileSync(puente.fRegistro, JSON.stringify(reg116));
  await puente.informarSesiones([]);
  const nombres = enviadas[0].map((x) => x.nombre);
  assert.equal(nombres.length, 100);
  const esperadas = Object.entries(reg116).sort((a, b) => Date.parse(b[1].actividad) - Date.parse(a[1].actividad)).slice(0, 100).map((x) => x[0]);
  assert.deepEqual([...nombres].sort(), esperadas.sort());
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(puente.fRegistro, 'utf8'))).length, 116); // nada se borra
  fs.writeFileSync(puente.fRegistro, JSON.stringify(crear(40)));
  await puente.informarSesiones([]);
  assert.equal(enviadas[1].length, 40);
  // Una que trabaja ahora se envía aunque sea la más vieja.
  const reg = crear(116); reg.S0.actividad = '2020-01-01T00:00:00Z';
  assert.ok(!p.masRecientes(reg).some(([n]) => n === 'S0'));
  assert.ok(p.masRecientes(reg, new Set(['S0'])).some(([n]) => n === 'S0'));
});
