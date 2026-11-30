// Pruebas de lo configurable: carpetas_extra, hook de instalación y aviso a ntfy solo si hay dirección.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-')));
process.env.PUENTE_CONFIG = path.join(tmp, 'config');
process.env.PUENTE_ESTADO = path.join(tmp, 'estado');
delete process.env.PUENTE_NTFY;
const { raicesDe, carpetasExtraDe } = await import('./candado.mjs');
const { ajustar } = await import('./ajustar-hook.mjs');
const v = await import('./vigilante.mjs');

test('carpetas_extra: se suman a las raíces de escritura y «~» es la casa', () => {
  const carpeta = path.join(tmp, 'wt'), otra = path.join(tmp, 'informes'), casa = path.join(tmp, 'casa');
  for (const d of [carpeta, otra, path.join(casa, 'Docs')]) fs.mkdirSync(d, { recursive: true });
  const raices = raicesDe({ carpeta, home: casa, extra: [otra, '~/Docs'] });
  for (const d of [carpeta, otra, path.join(casa, 'Docs'), '/tmp']) assert.ok(raices.includes(d), d);
  assert.deepEqual(carpetasExtraDe(raices, carpeta).sort(), [otra, path.join(casa, 'Docs'), path.join(casa, 'Capturas-puente')].sort()); // las capturas del navegador van siempre
  assert.ok(!carpetasExtraDe(raicesDe({ carpeta, home: casa }), carpeta).includes(otra), 'sin config no hay carpetas extra');
});

test('ajustar-hook: pone el hook una sola vez, respeta lo demás y lo quita', () => {
  const base = { permissions: { allow: ['x'] }, hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'otro' }] }] } };
  const puesto = ajustar(ajustar(base, 'poner', 'node /a/bloqueo-hook.mjs'), 'poner', 'node /b/bloqueo-hook.mjs');
  assert.equal(puesto.hooks.UserPromptSubmit.length, 2);
  assert.deepEqual(puesto.permissions, base.permissions);
  assert.deepEqual(ajustar(puesto, 'quitar'), base);
  assert.equal(ajustar({}, 'quitar').hooks.UserPromptSubmit, undefined);
});

test('ntfy: sin dirección no se manda nada y no falla', async () => {
  assert.equal(await v.enviar({ title: 'x', message: 'y' }), undefined);
});

test('config.ejemplo.json es JSON válido y trae los campos obligatorios', () => {
  const c = JSON.parse(fs.readFileSync(new URL('./config.ejemplo.json', import.meta.url), 'utf8'));
  for (const k of ['equipo', 'url', 'llave', 'clave_publica', 'proyectos', 'carpetas_extra', 'avisos_ntfy']) assert.ok(k in c, k);
  assert.deepEqual(c.carpetas_extra, []);
});

// ---- comprobar-config (instalador y arranque) ----
const { problemasDeConfig, problemaDeUrl } = await import('./comprobar-config.mjs');
const buena = () => ({ equipo: 'mac-casa', url: 'https://puente.mio.workers.dev', llave: 'abc', clave_publica: 'def', claude: '/opt/claude', proyectos: { 'proyecto-a': { carpeta: '/srv/proyecto-a' } } });

test('comprobar-config: el ejemplo tal cual NO pasa, y dice qué campos faltan en palabras sencillas', () => {
  const ej = JSON.parse(fs.readFileSync(new URL('./config.ejemplo.json', import.meta.url), 'utf8'));
  const campos = problemasDeConfig(ej).map((f) => f.campo);
  for (const c of ['url', 'llave', 'clave_publica', 'claude', 'proyectos.proyecto-a.carpeta']) assert.ok(campos.includes(c), c);
  assert.ok(!campos.includes('equipo'), 'mac-1 es un nombre válido');
});

test('comprobar-config: solo mira los campos reales (el «PEGA AQUÍ» de las explicaciones no cuenta)', () => {
  assert.deepEqual(problemasDeConfig({ ...buena(), _como_usarlo: 'cambia los textos «PEGA AQUÍ…»', _como_llave: 'PEGA AQUÍ' }), []);
  assert.equal(problemasDeConfig({ ...buena(), llave: 'PEGA AQUÍ LA LLAVE' })[0].campo, 'llave');
  assert.equal(problemasDeConfig({ ...buena(), clave_publica: '' })[0].campo, 'clave_publica');
  assert.equal(problemasDeConfig({ ...buena(), proyectos: { x: { carpeta: '/Users/x/Proyectos-git/x' } } })[0].campo, 'proyectos.x.carpeta');
  assert.equal(problemasDeConfig({ ...buena(), claude: '/Users/x/.local/bin/claude' })[0].campo, 'claude');
  assert.equal(problemasDeConfig(null)[0].campo, 'config.json');
  const { claude, ...sin } = buena();
  assert.deepEqual(problemasDeConfig(sin), [], 'claude es opcional');
});

test('url: solo https (o localhost para pruebas) y sin marcadores', () => {
  for (const u of ['https://puente.mio.workers.dev', 'http://localhost:8787', 'http://127.0.0.1:8787']) assert.equal(problemaDeUrl(u), null, u);
  for (const u of ['https://puente.TU-SUBDOMINIO.workers.dev', 'https://DIRECCION-DE-TU-WORKER', 'http://puente.mio.workers.dev', 'http://localhost.malo.com', 'ftp://x.com', 'no es url', '', null, 5]) assert.ok(problemaDeUrl(u), String(u));
  assert.match(problemasDeConfig({ ...buena(), url: 'http://ajeno.com' })[0].texto, /https/);
});

test('programa: no arranca con una url con marcador o sin https, y el mensaje lo dice', async () => {
  const { execFileSync } = await import('node:child_process');
  const dir = path.join(tmp, 'arranque'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...buena(), url: 'https://puente.TU-SUBDOMINIO.workers.dev' }));
  let err = '';
  try { execFileSync(process.execPath, [new URL('./puente.mjs', import.meta.url).pathname], { env: { ...process.env, PUENTE_CONFIG: dir }, stdio: 'pipe' }); } catch (e) { err = String(e.stderr); }
  assert.match(err, /url/); assert.match(err, /texto de ejemplo/);
});

// ---- carpeta_informes, ~ y entradas que no son texto ----
const { prepararCandado, informesDelProyecto } = await import('./puente.mjs');

test('carpeta_informes: <carpeta_informes>/<proyecto>/informes es escribible para ese proyecto, y solo para él', () => {
  const raiz = path.join(tmp, 'inf'), trabajo = path.join(tmp, 'trabajo');
  fs.mkdirSync(path.join(raiz, 'proyecto-a'), { recursive: true }); fs.mkdirSync(trabajo, { recursive: true });
  const config = { equipo: 'mac-1', carpeta_informes: raiz, jaula: false, proyectos: { 'proyecto-a': { carpeta: trabajo }, 'proyecto-b': { carpeta: trabajo } } };
  const a = prepararCandado({ id: 'enc_ejemplo', sesion: 'S' }, { proyecto: 'proyecto-a', carpeta: trabajo }, null, config);
  assert.ok(a.estado.raices.includes(path.join(fs.realpathSync(raiz), 'proyecto-a', 'informes')), 'informes de su proyecto');
  assert.ok(fs.existsSync(path.join(raiz, 'proyecto-a', 'informes')), 'se crea si falta');
  const b = prepararCandado({ id: 'enc_ejemplo', sesion: 'S' }, { proyecto: 'proyecto-b', carpeta: trabajo }, null, config);
  assert.ok(!b.estado.raices.some((r) => r.includes('proyecto-a')), 'no se abre la de otro proyecto');
  assert.deepEqual(informesDelProyecto({}, 'proyecto-a'), []);
  assert.deepEqual(informesDelProyecto({ carpeta_informes: raiz }, '../malo'), [], 'nombre de proyecto raro: nada');
});

test('config: «~/» se expande en carpeta_informes, carpetas_extra y jaula_escribir; lo que no es texto se ignora', async () => {
  const { rutasDe } = await import('./candado.mjs');
  assert.deepEqual(rutasDe(['~/a', 5, null, {}, '', '/b', '~'], '/casa'), ['/casa/a', '/b', '/casa']);
  assert.deepEqual(rutasDe(undefined, '/casa'), []);
  const trabajo = path.join(tmp, 'trabajo2'); fs.mkdirSync(trabajo, { recursive: true });
  const r = prepararCandado({ id: 'enc_ejemplo', sesion: 'S' }, { proyecto: 'proyecto-a', carpeta: trabajo }, null,
    { jaula: false, carpetas_extra: [7, null, tmp], carpeta_informes: 42, jaula_escribir: [false], proyectos: {} });
  assert.ok(r.estado.raices.includes(tmp));
});
