import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { mezcla } from '../lib/webauthn.mjs';
import { crearServidor } from '../servidor.mjs';
import { crearAutenticador } from './autenticador.mjs';

let servidor, base, origen, centro, codigo = null;
// Puente falso: apunta cada «confirmar» que le llega (aquí nunca se habla con el Puente de verdad).
const confirmados = [];
const puente = { conectado: () => true, confirmar: async (x) => { confirmados.push(x); return { id: x.id, estado: 'pendiente' }; } };
const aut = () => crearAutenticador({ origen });

before(async () => {
  centro = mkdtempSync(join(tmpdir(), 'centro-srv-'));
  mkdirSync(join(centro, 'puente'), { recursive: true });
  writeFileSync(join(centro, 'puente', 'cola.json'), JSON.stringify({ encargos: [
    { id: 'enc_1', sesion: 'Web', estado: 'por_confirmar', texto: 'Publica la web' },
    { id: 'enc_2', sesion: 'Limpieza', estado: 'por_confirmar', texto: 'Borra carpetas' },
    { id: 'enc_3', sesion: 'Fotos', estado: 'duda', resumen: '¿Drive o Mac?' }] }));
  servidor = crearServidor({ centro, origenes: ['http://localhost:0'], ejemplo: false, puente, alCodigo: (t) => { codigo = t; } });
  await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
  const p = servidor.address().port;
  base = `http://127.0.0.1:${p}`; origen = `http://localhost:${p}`;
  // El servidor se creó antes de saber el puerto: se rehace con el origen bueno.
  servidor.close();
  servidor = crearServidor({ centro, origenes: [origen], ejemplo: false, puente, alCodigo: (t) => { codigo = t; } });
  await new Promise((r) => servidor.listen(p, '127.0.0.1', r));
});
after(() => servidor.close());

// node:http y no fetch: fetch no deja poner la cabecera Host (y aquí se prueba justo eso).
function pedir(ruta, cuerpo, cab = {}) {
  const datos = cuerpo === undefined ? null : JSON.stringify(cuerpo);
  const headers = { Host: new URL(origen).host, ...(datos && { 'Content-Type': 'application/json', Origin: origen }), ...cab };
  return new Promise((ok, mal) => {
    const q = request(base + ruta, { method: datos ? 'POST' : 'GET', headers }, (res) => {
      const trozos = []; res.on('data', (t) => trozos.push(t));
      res.on('end', () => { const texto = Buffer.concat(trozos).toString('utf8');
        ok({ status: res.statusCode, headers: { get: (k) => res.headers[k.toLowerCase()] }, text: async () => texto, json: async () => JSON.parse(texto) }); });
    });
    q.on('error', mal); if (datos) q.write(datos); q.end();
  });
}
const json = async (r) => ({ status: r.status, ...(await r.json()) });

test('la app se sirve con su manifest, su service worker y cabeceras de seguridad', async () => {
  const r = await pedir('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await r.text(), /manifest\.webmanifest/);
  assert.equal((await pedir('/manifest.webmanifest')).headers.get('content-type'), 'application/manifest+json');
  assert.equal((await pedir('/sw.js')).status, 200);
  assert.equal((await pedir('/../servidor.mjs')).status, 404);
  assert.equal((await pedir('/%2e%2e/servidor.mjs')).status, 404);
});

test('con otra dirección (Host) no contesta: frena el «DNS rebinding»', async () => {
  assert.equal((await pedir('/api/todo', undefined, { Host: 'malo.example' })).status, 421);
});

test('127.0.0.1 con el mismo puerto también vale (tailscale serve puede reescribir Host)', async () => {
  assert.equal((await pedir('/api/llaves', undefined, { Host: `127.0.0.1:${new URL(origen).port}` })).status, 200);
});

test('POST desde otra web o sin JSON: no', async () => {
  assert.equal((await pedir('/api/rechazar', { id: 'enc_2' }, { Origin: 'https://malo.example' })).status, 403);
  assert.equal((await pedir('/api/rechazar', { id: 'enc_2' }, { 'Content-Type': 'text/plain' })).status, 415);
});

test('/api/todo lee la cola en solo lectura', async () => {
  const d = await json(await pedir('/api/todo'));
  assert.equal(d.aprobar.length, 2); assert.equal(d.dudas.length, 1); assert.equal(d.llaves, 0);
  assert.equal(d.ejemplo.cola, false);
});

test('sin llave no hay reto: aprobar exige Face ID / Touch ID', async () => {
  assert.equal((await pedir('/api/reto', { accion: 'aprobar', id: 'enc_1' })).status, 409);
  assert.equal((await pedir('/api/aprobar', { id: 'enc_1' })).status, 400);
});

test('flujo entero: poner la llave, aprobar con firma, contestar con firma, decir que no sin firma', async () => {
  const a = aut();
  const o = await json(await pedir('/api/llaves/empezar', { conCodigo: true }));
  assert.equal(o.hace_falta_codigo, true);
  assert.equal(o.codigo, undefined, 'el código nunca va a la app: solo a la Terminal');
  assert.equal((await pedir('/api/llaves/poner', { credencial: a.crear(o.reto), codigo })).status, 200);

  // Aprobar sin firma o con firma falsa: no.
  const r1 = await json(await pedir('/api/reto', { accion: 'aprobar', id: 'enc_1' }));
  assert.deepEqual(r1.permitidas, [a.id]);
  const mala = { ...a.firmar(r1.reto), signature: a.firmar('otro').signature };
  assert.equal((await pedir('/api/aprobar', { id: 'enc_1', asercion: mala })).status, 403);
  // El reto ya se gastó: hay que pedir otro.
  const r2 = await json(await pedir('/api/reto', { accion: 'aprobar', id: 'enc_1' }));
  // Un reto para enc_1 no aprueba enc_2.
  assert.equal((await pedir('/api/aprobar', { id: 'enc_2', asercion: a.firmar(r2.reto) })).status, 403);
  const r3 = await json(await pedir('/api/reto', { accion: 'aprobar', id: 'enc_1' }));
  assert.equal((await pedir('/api/aprobar', { id: 'enc_1', asercion: a.firmar(r3.reto) })).status, 200);
  assert.deepEqual(confirmados.map((x) => x.id), ['enc_1'], 'solo el «sí» firmado llega al Puente');

  const r4 = await json(await pedir('/api/reto', { accion: 'responder', id: 'enc_3' }));
  // Firmó «Drive» pero manda «Mac»: no.
  assert.equal((await pedir('/api/responder', { id: 'enc_3', respuesta: 'Mac', reto: r4.reto, asercion: a.firmar(mezcla(r4.reto, 'Drive')) })).status, 403);
  const r5 = await json(await pedir('/api/reto', { accion: 'responder', id: 'enc_3' }));
  assert.equal((await pedir('/api/responder', { id: 'enc_3', respuesta: 'Drive', reto: r5.reto, asercion: a.firmar(mezcla(r5.reto, 'Drive')) })).status, 200);

  assert.equal((await pedir('/api/rechazar', { id: 'enc_2', motivo: 'Hoy no' })).status, 200);

  const d = await json(await pedir('/api/todo'));
  assert.equal(d.aprobar.length + d.dudas.length, 0);
  assert.equal(d.hoy.todoBien, true);
  const decis = readFileSync(join(centro, 'app', 'decisiones.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(decis.map((x) => [x.tipo, x.id]), [['aprobar', 'enc_1'], ['responder', 'enc_3'], ['rechazar', 'enc_2']]);
  assert.equal(decis[0].llave, a.id);
  assert.equal(decis[1].respuesta, 'Drive');
  assert.equal(decis[0].puente, 'confirmado');
  assert.equal(confirmados.length, 1, 'decir que no y contestar no van al Puente');
  // La copia de la cola en disco no se ha tocado.
  assert.equal(JSON.parse(readFileSync(join(centro, 'puente', 'cola.json'), 'utf8')).encargos[0].estado, 'por_confirmar');
});

test('avisos: cerrar y «mañana»', async () => {
  writeFileSync(join(centro, 'puente', 'avisos.jsonl'), JSON.stringify({ clave: 'k', nivel: 'atento', titulo: 'Ojo' }) + '\n');
  assert.equal((await json(await pedir('/api/todo'))).avisos.length, 1);
  assert.equal((await pedir('/api/aviso/manana', { clave: 'k' })).status, 200);
  assert.equal((await json(await pedir('/api/todo'))).avisos.length, 0);
  assert.equal((await pedir('/api/aviso/cerrar', {})).status, 400);
});
