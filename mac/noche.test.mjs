// Pruebas de: vigía, reglas de cierre, navegador por sesión y límite del plan.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vigia, guardarAviso, normalizar } from './vigia.mjs';
import { faltasDeCierre, conFaltas, carpetaInformes, tieneNotion, reglasDe, reglasCodigo } from './reglas-cierre.mjs';
import { configAislada, sinOpciones } from './navegador.mjs';
import { leerEvento, decidirLimite } from './limite.mjs';
import { argumentos } from './puente.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'puente-noche-'));
const uso = (id, nombre, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: nombre, input }] } });
const res = (id, texto, error = true) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: error, content: texto }] } });
const E = { id: 'enc_1', sesion: 'Prueba' };

test('vigía: bucle = la misma herramienta con la misma entrada, seguida', () => {
  const av = []; const v = new Vigia({ alAviso: (a) => av.push(a) });
  for (let i = 0; i < 3; i++) v.linea(E, uso(`t${i}`, 'Read', { file_path: '/a' }));
  assert.equal(av.length, 0);
  v.linea(E, uso('t3', 'Read', { file_path: '/a' }));
  assert.equal(av.length, 1); assert.equal(av[0].tipo, 'bucle');
  v.linea(E, uso('t4', 'Read', { file_path: '/a' })); // no repite el aviso
  assert.equal(av.length, 1);
  assert.ok(!JSON.stringify(av).includes('/a'), 'el aviso no lleva la entrada de la herramienta');
});

test('vigía: otra entrada rompe la racha', () => {
  const av = []; const v = new Vigia({ alAviso: (a) => av.push(a) });
  for (let i = 0; i < 8; i++) v.linea(E, uso(`t${i}`, 'Read', { file_path: `/a${i % 2}` }));
  assert.equal(av.length, 0);
});

test('vigía: la misma llamada negada dos veces avisa; fallos iguales, a la tercera', () => {
  const av = []; const v = new Vigia({ alAviso: (a) => av.push(a) });
  v.linea(E, uso('a', 'Bash', { command: 'rm x' })); v.linea(E, res('a', 'Permission to use Bash has been denied'));
  v.linea(E, uso('b', 'Bash', { command: 'rm x' })); v.linea(E, res('b', 'Permission to use Bash has been denied'));
  assert.deepEqual(av.map((a) => a.tipo), ['negaciones']);
  for (let i = 0; i < 3; i++) { v.linea(E, uso(`f${i}`, 'Bash', { command: `npm test ${i}` })); v.linea(E, res(`f${i}`, `Error: exit ${i + 1} en /tmp/x${i}`)); }
  assert.deepEqual(av.map((a) => a.tipo), ['negaciones', 'fallos']);
});

test('vigía: sin moverse X minutos avisa una vez, y vuelve a poder avisar si se mueve y se para otra vez', () => {
  let t = 0; const av = []; const v = new Vigia({ umbrales: { sin_moverse_min: 10 }, alAviso: (a) => av.push(a), ahora: () => t });
  v.linea(E, uso('a', 'Read', {}));
  t = 9 * 60e3; v.revisar(); assert.equal(av.length, 0);
  t = 11 * 60e3; v.revisar(); v.revisar(); assert.equal(av.length, 1); assert.equal(av[0].tipo, 'parado');
  v.linea(E, uso('b', 'Edit', {}));
  t = 25 * 60e3; v.revisar(); assert.equal(av.length, 2);
  v.cerrar(E.id); t = 99 * 60e3; v.revisar(); assert.equal(av.length, 2);
});

test('vigía: normalizar quita rutas y números; guardarAviso deja vigia.json con los 50 últimos', () => {
  assert.equal(normalizar('Falló /Users/x/a.txt línea 42 "dato"'), 'Falló <ruta> línea <n> <q>');
  const d = tmp();
  for (let i = 0; i < 55; i++) guardarAviso(d, { tipo: 'bucle', id: 'enc_1', sesion: 'S', texto: `n${i}`, hora: new Date().toISOString() });
  const j = JSON.parse(fs.readFileSync(path.join(d, 'vigia.json'), 'utf8'));
  assert.equal(j.avisos.length, 50); assert.equal(j.avisos.at(-1).texto, 'n54');
});

test('cierre: informe pedido sin informe nuevo = falta; con informe nuevo, no', () => {
  const raiz = tmp(); const inf = path.join(raiz, 'Puente', 'informes'); fs.mkdirSync(inf, { recursive: true });
  assert.equal(carpetaInformes('puente', raiz), inf);
  const e = { texto: 'Haz el estudio y entrega un informe' };
  const desde = Date.now();
  assert.equal(faltasDeCierre({ e, desde, proyecto: 'puente', raizInformes: raiz }).length, 1);
  fs.writeFileSync(path.join(inf, 'a.md'), 'x');
  assert.equal(faltasDeCierre({ e, desde: desde - 1000, proyecto: 'puente', raizInformes: raiz }).length, 0);
  assert.equal(faltasDeCierre({ e, desde, proyecto: 'sin-drive', raizInformes: raiz }).length, 0, 'lo que no se puede comprobar no cuenta como falta');
});

const R = { handoff: true, notion: true }; // reglas_cierre encendidas

test('cierre: con la regla handoff encendida, código cambiado sin HANDOFF.md = falta; solo documentos, o solo lectura, no', () => {
  const e = { texto: 'arregla' };
  assert.equal(faltasDeCierre({ e, desde: 0, archivos: ['mac/a.mjs'], reglas: R })[0].pedido, 'HANDOFF.md al día en la rama');
  assert.equal(faltasDeCierre({ e, desde: 0, archivos: ['mac/a.mjs', 'HANDOFF.md'], reglas: R }).length, 0);
  assert.equal(faltasDeCierre({ e, desde: 0, archivos: ['README.md', 'docs/x.html'], reglas: R }).length, 0);
  assert.equal(faltasDeCierre({ e: { ...e, solo_lectura: true }, desde: 0, archivos: ['mac/a.mjs'], reglas: R }).length, 0);
});

test('cierre: con las reglas apagadas (lo normal) ni HANDOFF.md ni Notion dan falta', () => {
  assert.deepEqual(reglasDe({}), { handoff: false, notion: false, revision_ayudantes: false });
  assert.deepEqual(reglasDe({ reglas_cierre: { handoff: 'si', notion: 1 } }), { handoff: false, notion: false, revision_ayudantes: false });
  for (const reglas of [undefined, reglasDe({}), reglasDe({ reglas_cierre: {} })]) {
    assert.equal(faltasDeCierre({ e: { texto: 'arregla' }, desde: 0, archivos: ['mac/a.mjs'], tuvoNotion: true, usoNotion: false, reglas }).length, 0);
  }
  assert.equal(reglasDe({ reglas_cierre: { handoff: true } }).handoff, true);
});

test('cierre: Notion en la sesión y sin usarlo = falta; conFaltas reutiliza puntos/faltan', () => {
  assert.equal(faltasDeCierre({ e: { texto: 'x' }, desde: 0, tuvoNotion: true, usoNotion: false, reglas: R }).length, 1);
  assert.equal(faltasDeCierre({ e: { texto: 'x' }, desde: 0, tuvoNotion: true, usoNotion: true, reglas: R }).length, 0);
  const r = conFaltas({ estado: 'hecho', resumen: 'Todo bien', puntos: 2, faltan: 0 }, [{ pedido: 'HANDOFF.md al día en la rama', nota: 'n' }]);
  assert.equal(r.faltan, 1); assert.equal(r.puntos, 3); assert.match(r.resumen, /^⚠️ Falta 1 de 3: HANDOFF/);
  assert.equal(conFaltas({ resumen: 'ok' }, []).resumen, 'ok');
  const d = tmp(); fs.writeFileSync(path.join(d, 'm.json'), '{"mcpServers":{"notion":{"url":"https://mcp.notion.com"}}}');
  assert.equal(tieneNotion([path.join(d, 'm.json')]), true); assert.equal(tieneNotion([]), false);
});

test('navegador: cada sesión con Playwright recibe su perfil y su carpeta de salida; lo demás no se toca', () => {
  const estado = tmp(), caps = tmp(), d = tmp();
  const conf = path.join(d, 'pw.json');
  fs.writeFileSync(conf, JSON.stringify({ mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@latest', '--isolated', '--output-dir', '/otro', '--headless'] }, otro: { command: 'x' } } }));
  const a = configAislada(conf, { sesion: 'Sesión A', proyecto: 'proyecto-a', dirEstado: estado, dirCapturas: caps });
  const b = configAislada(conf, { sesion: 'Sesión B', proyecto: 'proyecto-a', dirEstado: estado, dirCapturas: caps });
  const ca = JSON.parse(fs.readFileSync(a, 'utf8')).mcpServers, cb = JSON.parse(fs.readFileSync(b, 'utf8')).mcpServers;
  const arg = (c, k) => c.playwright.args[c.playwright.args.indexOf(k) + 1];
  assert.notEqual(arg(ca, '--user-data-dir'), arg(cb, '--user-data-dir'));
  assert.notEqual(arg(ca, '--output-dir'), arg(cb, '--output-dir'));
  assert.ok(arg(ca, '--output-dir').startsWith(path.join(caps, 'proyecto-a')));
  assert.ok(!ca.playwright.args.includes('--isolated') && !ca.playwright.args.includes('/otro') && ca.playwright.args.includes('--headless'));
  assert.deepEqual(ca.otro, { command: 'x' });
  assert.equal(fs.statSync(a).mode & 0o777, 0o600);
  const sin = path.join(d, 'sin.json'); fs.writeFileSync(sin, '{"mcpServers":{"z":{"command":"y"}}}');
  assert.equal(configAislada(sin, { sesion: 'A', dirEstado: estado }), sin);
  assert.equal(configAislada('/no/existe.json', { sesion: 'A', dirEstado: estado }), '/no/existe.json');
  assert.deepEqual(sinOpciones(['--user-data-dir=/x', '--a', '--output-dir', '/y', '--b']), ['--a', '--b']);
});

test('límite del plan: lee rate_limit_event y no recoge más cerca del tope; una ventana renovada o vieja no cuenta', () => {
  const ev = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.04, resetsAt: 1796162400 }, five_hour: { utilization: 0.93, resetsAt: 1795580000 } } } });
  const l = leerEvento(ev);
  assert.equal(l.ventanas.seven_day.uso, 0.04);
  const ahora = 1795574000e3;
  const r = decidirLimite([{ ts: ahora - 60e3, ventanas: l.ventanas }], {}, ahora);
  assert.equal(r.pausar, true); assert.match(r.motivo, /5 horas/);
  assert.equal(decidirLimite([{ ts: ahora - 60e3, ventanas: l.ventanas }], { cinco_horas: 0.99 }, ahora).pausar, false);
  assert.equal(decidirLimite([{ ts: ahora - 60e3, ventanas: l.ventanas }], {}, 1795580001e3).pausar, false, 'ya se renovó');
  assert.equal(decidirLimite([{ ts: ahora - 13 * 3600e3, ventanas: l.ventanas }], {}, ahora).pausar, false, 'dato de hace 13 h');
  assert.equal(leerEvento('{"type":"assistant"}'), null);
});

test('prompt: sin «revision_ayudantes» el encargo no lleva reglas de revisión; con ella sí (salvo turnos internos y solo lectura)', () => {
  const e = { id: 'enc_1', sesion: 'S', tipo: 'encargo', texto: 'arregla', contexto: null };
  const prompt = (a) => a[a.indexOf('--append-system-prompt') + 1];
  const MARCA = /Si este encargo cambia código/;
  const on = { reglasCierre: reglasDe({ reglas_cierre: { revision_ayudantes: true } }) };
  assert.doesNotMatch(prompt(argumentos({}, e, null)), MARCA, 'apagada por defecto');
  assert.doesNotMatch(prompt(argumentos({}, e, null, {}, null, { reglasCierre: reglasDe({}) })), MARCA);
  assert.match(prompt(argumentos({}, e, null, {}, null, on)), MARCA);
  assert.doesNotMatch(prompt(argumentos({}, e, null)), /abogado-del-diablo|revisor-a-ciegas|hoja-de-notas|plantillas\//);
  assert.doesNotMatch(prompt(argumentos({}, e, null, {}, null, { ...on, revision: false })), MARCA);
  assert.doesNotMatch(prompt(argumentos({}, { ...e, solo_lectura: true }, null, {}, null, on)), MARCA);
  assert.doesNotMatch(reglasCodigo(on.reglasCierre), /abogado-del-diablo|revisor-a-ciegas|hoja-de-notas|plantillas\//);
  assert.equal(reglasCodigo({}), '');
});

test('vigía: avisa a los dispositivos con la orden de la config, sin shell, citando por ssh', async () => {
  const { avisarDispositivos } = await import('./vigia.mjs');
  const llamadas = []; const lanzar = (c, a) => { llamadas.push([c, a]); return { on() {}, unref() {} }; };
  assert.equal(avisarDispositivos(undefined, {}, lanzar), false);
  assert.equal(avisarDispositivos(['ssh', 'm1', 'node', 'avisar.mjs'], { tipo: 'parada', sesion: "s'1", texto: 'sin moverse' }, lanzar), true);
  assert.deepEqual(llamadas[0][0], 'ssh');
  assert.equal(llamadas[0][1][3], "'Puente · parada'");
  assert.equal(llamadas[0][1][4], "'s'\\''1 · sin moverse'");
});
