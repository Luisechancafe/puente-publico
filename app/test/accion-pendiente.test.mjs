// ALTO 3: el «sí» que permite una orden frenada enseña la orden ENTERA, la firma con Face ID y manda su huella al Puente.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { normalizarCola } from '../exportador-cola.mjs';
import { SIN_ORDEN, construir, huellaEncargo } from '../lib/datos.mjs';
import { crearPuente } from '../lib/puente.mjs';
import { crearServidor } from '../servidor.mjs';
import { crearAutenticador } from './autenticador.mjs';

const sha = (t) => createHash('sha256').update(t).digest('hex');
// Larga (más que los 300 del «motivo») y con cosas que un navegador pintaría si se interpretara como HTML.
const ORDEN = `git push --force origin main && echo '<img src=x onerror=alert(1)>' ${'# relleno '.repeat(60)}FIN`;
const resp = (id, extra) => ({ id, equipo: 'mac-1', sesion: 'Web', tipo: 'respuesta', texto: 'Sí', estado: 'por_confirmar', actualizado: '2026-11-25T05:00:00.000Z', acciones: ['confirmar'], ...extra });
const DEL_PUENTE = { candado: true, equipos: [], cola: [
  resp('r_buena', { accion_pendiente: { comando: ORDEN, sha256: sha(ORDEN) } }),
  resp('r_cortada', { accion_pendiente: { comando: ORDEN.slice(0, 100), sha256: sha(ORDEN) } }),
  resp('r_sin_orden'),
  resp('r_rara', { accion_pendiente: { comando: 42, sha256: 'no-es-una-huella' } }),
  { id: 'e_normal', equipo: 'mac-1', sesion: 'SEO', tipo: 'encargo', texto: 'Mira enlaces rotos', estado: 'por_confirmar', actualizado: '2026-11-25T05:00:00.000Z' }] };

let servidor, base, origen, centro, codigo, a, confirmados = [];
const puente = { conectado: () => true, confirmar: async (x) => { confirmados.push(x); return { id: x.id, estado: 'pendiente' }; } };
const escribirCola = (cola) => writeFileSync(join(centro, 'puente', 'cola.json'), JSON.stringify(normalizarCola(cola)));

before(async () => {
  centro = mkdtempSync(join(tmpdir(), 'centro-accion-'));
  mkdirSync(join(centro, 'puente'), { recursive: true });
  escribirCola(DEL_PUENTE);
  const abre = async (p) => { servidor = crearServidor({ centro, origenes: [origen ?? 'http://localhost:0'], ejemplo: false, puente, alCodigo: (t) => { codigo = t; } });
    await new Promise((r) => servidor.listen(p, '127.0.0.1', r)); };
  await abre(0);
  const p = servidor.address().port; base = `http://127.0.0.1:${p}`; origen = `http://localhost:${p}`;
  servidor.close(); await abre(p);
  a = crearAutenticador({ origen });
  const o = await pedir('/api/llaves/empezar', { conCodigo: true });
  await pedir('/api/llaves/poner', { credencial: a.crear(o.reto), codigo });
});
after(() => servidor.close());

function pedir(ruta, cuerpo) {
  const datos = cuerpo === undefined ? null : JSON.stringify(cuerpo);
  return new Promise((ok, mal) => {
    const q = request(base + ruta, { method: datos ? 'POST' : 'GET', headers: { Host: new URL(origen).host, ...(datos && { 'Content-Type': 'application/json', Origin: origen }) } }, (res) => {
      const t = []; res.on('data', (x) => t.push(x)); res.on('end', () => ok({ status: res.statusCode, ...JSON.parse(Buffer.concat(t).toString('utf8')) }));
    });
    q.on('error', mal); if (datos) q.write(datos); q.end();
  });
}

test('el exportador pasa la orden entera, sin cortar; lo mal formado pasa como hueco, no desaparece', () => {
  const n = normalizarCola(DEL_PUENTE).encargos;
  assert.deepEqual(n[0].accion_pendiente, { comando: ORDEN, sha256: sha(ORDEN) });
  assert.ok(ORDEN.length > 600);
  assert.deepEqual(n[3].accion_pendiente, { comando: null, sha256: null });
  assert.equal('accion_pendiente' in n[2], false); assert.equal('accion_pendiente' in n[4], false);
});

test('la app recibe la orden completa y tal cual; si no está entera, no se puede aprobar y se dice por qué', async () => {
  const { aprobar } = await pedir('/api/todo');
  const de = (id) => aprobar.find((e) => e.id === id);
  assert.equal(de('r_buena').accion.comando, ORDEN, 'ni cortada ni tocada (la hoja la pinta como texto)');
  assert.equal(de('r_buena').noAprobable, null);
  for (const id of ['r_cortada', 'r_rara']) { assert.equal(de(id).accion, null, id); assert.equal(de(id).noAprobable, SIN_ORDEN, id); }
  // una respuesta sin orden pendiente se puede aprobar aquí: si el buzón esperaba una orden, él la rechaza (409 sin accion_sha256)
  assert.equal(de('r_sin_orden').noAprobable, null);
  assert.equal(de('e_normal').noAprobable, null, 'una tarea normal se aprueba como siempre');
  assert.equal(de('e_normal').accion, null);
  for (const id of ['r_cortada', 'r_rara']) {
    const r = await pedir('/api/reto', { accion: 'aprobar', id });
    assert.equal(r.status, 409, id); assert.equal(r.error, SIN_ORDEN);
  }
  assert.equal(confirmados.length, 0);
});

test('la firma queda atada a la orden: si la orden cambia entre mirar y firmar, no vale', async () => {
  const una = DEL_PUENTE.cola[0], otra = 'rm -rf ~';
  assert.notEqual(huellaEncargo(una), huellaEncargo({ ...una, accion_pendiente: { comando: otra, sha256: sha(otra) } }));
  assert.notEqual(huellaEncargo(una), huellaEncargo({ ...una, accion_pendiente: undefined }));
  const sin = { id: 'x', sesion: 's', texto: 't' };
  assert.equal(huellaEncargo(sin), huellaEncargo({ ...sin, tipo: 'encargo' }), 'lo que no trae orden conserva su huella de siempre');
  const r = await pedir('/api/reto', { accion: 'aprobar', id: 'r_buena' });
  escribirCola({ ...DEL_PUENTE, cola: [resp('r_buena', { accion_pendiente: { comando: otra, sha256: sha(otra) } })] });
  const fin = await pedir('/api/aprobar', { id: 'r_buena', asercion: a.firmar(r.reto) });
  assert.equal(fin.status, 409); assert.match(fin.error, /ha cambiado/);
  assert.equal(confirmados.length, 0);
  escribirCola(DEL_PUENTE);
});

test('al confirmar viaja accion_sha256 al Puente (y solo cuando hay orden)', async () => {
  const r = await pedir('/api/reto', { accion: 'aprobar', id: 'r_buena' });
  assert.equal((await pedir('/api/aprobar', { id: 'r_buena', asercion: a.firmar(r.reto) })).puente, true);
  assert.deepEqual(confirmados.at(-1), { id: 'r_buena', actualizado: '2026-11-25T05:00:00.000Z', accion_sha256: sha(ORDEN) });
  assert.equal(JSON.parse(readFileSync(join(centro, 'app', 'decisiones.jsonl'), 'utf8').trim().split('\n').at(-1)).accion_sha256, sha(ORDEN));
  // El cliente del Puente lo pone en el cuerpo de /app/accion con ese nombre exacto.
  const vistos = [], falso = async (u, op) => { vistos.push({ ruta: new URL(u).pathname, cuerpo: JSON.parse(op.body) }); return new Response(JSON.stringify({ encargo: { id: 'r', estado: 'pendiente' } }), { status: 200 }); };
  const p = crearPuente({ url: 'https://puente.example', llave: 'llave-de-prueba', fetch: falso });
  await p.confirmar({ id: 'r', actualizado: 'v1', accion_sha256: sha(ORDEN) });
  await p.confirmar({ id: 'e', actualizado: 'v1' });
  assert.deepEqual(vistos[0], { ruta: '/app/accion', cuerpo: { accion: 'confirmar', id: 'r', actualizado: 'v1', accion_sha256: sha(ORDEN) } });
  assert.deepEqual(vistos[1].cuerpo, { accion: 'confirmar', id: 'e', actualizado: 'v1' });
});

test('una copia de la cola escrita a mano con la orden cortada tampoco cuela', () => {
  const c = mkdtempSync(join(tmpdir(), 'centro-accion2-'));
  mkdirSync(join(c, 'puente'));
  writeFileSync(join(c, 'puente', 'cola.json'), JSON.stringify({ encargos: [{ id: 'z', sesion: 'S', estado: 'por_confirmar', texto: 'Sí', accion_pendiente: { comando: 'ls', sha256: sha('ls -la') } }] }));
  const [z] = construir({ centro: c, ejemplo: false }).aprobar;
  assert.equal(z.accion, null); assert.equal(z.noAprobable, SIN_ORDEN);
});
