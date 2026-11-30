// La cola de la App se refresca sola al abrir y recargar. Nada habla con el Puente de verdad: un fetch falso hace de Worker.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportar } from '../exportador-cola.mjs';
import { crearPuente } from '../lib/puente.mjs';
import { EDAD_COLA_MS, ESPERA_COLA_MS, crearServidor } from '../servidor.mjs';
import { crearAutenticador } from './autenticador.mjs';

const LLAVE = 'llave-de-prueba-que-nunca-debe-salir-1234567890';
const hace = (min) => new Date(Date.now() - min * 60_000).toISOString();
const enc = (id, actualizado) => ({ id, equipo: 'mac-1', sesion: `S ${id}`, tipo: 'encargo', texto: `Haz ${id}`, proyecto: 'proyecto-a', estado: 'por_confirmar',
  creado: hace(60), actualizado, puesto: null, motivo: '', acciones: ['cancelar', 'confirmar'] });

function workerFalso(cola) {
  const w = { cola, llamadas: 0, caido: false };
  w.fetch = async (url, op = {}) => {
    w.llamadas++;
    if (w.caido) throw Object.assign(new Error('sin red'), { cause: { code: 'ECONNREFUSED' } });
    const res = (status, cuerpo) => ({ status, ok: status < 300, json: async () => cuerpo });
    if (op.headers?.Authorization !== `Bearer ${LLAVE}`) return res(401, { error: 'no' });
    return res(200, { candado: true, cola: w.cola, equipos: [], hoy: {} });
  };
  return w;
}

function pedidor(puerto, origen) {
  return (ruta, cuerpo) => new Promise((ok, mal) => {
    const datos = cuerpo === undefined ? null : JSON.stringify(cuerpo);
    const q = request(`http://127.0.0.1:${puerto}${ruta}`, { method: datos ? 'POST' : 'GET', headers: { Host: new URL(origen).host, ...(datos && { 'Content-Type': 'application/json', Origin: origen }) } }, (res) => {
      const t = []; res.on('data', (x) => t.push(x)); res.on('end', () => ok({ status: res.statusCode, ...JSON.parse(Buffer.concat(t).toString('utf8') || '{}') }));
    });
    q.on('error', mal); if (datos) q.write(datos); q.end();
  });
}

// Servidor con una copia de la cola en disco (la que haya) y, si se pide, recarga automática con el exportador de verdad.
async function montar({ copia, worker, alLeer, ahora }) {
  const centro = mkdtempSync(join(tmpdir(), 'centro-fresca-'));
  if (copia) { mkdirSync(join(centro, 'puente'), { recursive: true }); writeFileSync(join(centro, 'puente', 'cola.json'), JSON.stringify(copia)); }
  const puente = crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: worker?.fetch });
  const leer = alLeer === 'exportador' ? () => exportar({ centro, puente }) : alLeer;
  let codigo = null;
  const tmp = crearServidor({ centro, origenes: ['http://localhost:0'], ejemplo: false });
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  const puerto = tmp.address().port; tmp.close();
  const origen = `http://localhost:${puerto}`;
  const servidor = crearServidor({ centro, origenes: [origen], ejemplo: false, puente, alLeer: leer, ahora, alCodigo: (t) => { codigo = t; } });
  await new Promise((r) => servidor.listen(puerto, '127.0.0.1', r));
  const pedir = pedidor(puerto, origen);
  const a = crearAutenticador({ origen });
  const o = await pedir('/api/llaves/empezar', { conCodigo: true });
  assert.equal((await pedir('/api/llaves/poner', { credencial: a.crear(o.reto), codigo })).status, 200);
  return { pedir, cerrar: () => servidor.close() };
}

test('al abrir, la copia vieja se renueva y se enseña la versión de ahora, sin aviso de cola vieja', async () => {
  const w = workerFalso([enc('enc_a', hace(5))]);
  const m = await montar({ copia: { hora: hace(30), fuente: 'puente', encargos: [enc('enc_a', hace(40))] }, worker: w, alLeer: 'exportador' });
  try {
    const r = await m.pedir('/api/todo');
    assert.equal(r.status, 200);
    assert.equal(r.aprobar[0].actualizado, w.cola[0].actualizado, 'enseña la versión vieja');
    assert.equal(r.cola.estado, 'ok');
    assert.equal(r.cola.aviso, null);
    assert.equal(w.llamadas, 1);
  } finally { m.cerrar(); }
});

test('si no hay copia en disco, la primera apertura la crea', async () => {
  const w = workerFalso([enc('enc_a', hace(5))]);
  const m = await montar({ copia: null, worker: w, alLeer: 'exportador' });
  try {
    const r = await m.pedir('/api/todo');
    assert.equal(r.cola.estado, 'ok'); assert.equal(r.aprobar.length, 1);
  } finally { m.cerrar(); }
});

test('muchas peticiones a la vez comparten una sola lectura; otra tras unos segundos, no; pasado el plazo, sí', async () => {
  let reloj = 1_000_000, lecturas = 0;
  const m = await montar({ copia: null, alLeer: async () => { lecturas++; await new Promise((r) => setTimeout(r, 20)); }, ahora: () => reloj });
  try {
    await Promise.all([1, 2, 3, 4, 5].map(() => m.pedir('/api/todo')));
    assert.equal(lecturas, 1);
    reloj += EDAD_COLA_MS - 1; await m.pedir('/api/todo');
    assert.equal(lecturas, 1, 'volvió a leer demasiado pronto');
    reloj += 2; await m.pedir('/api/todo');
    assert.equal(lecturas, 2);
  } finally { m.cerrar(); }
});

test('Puente caído: la App abre igual, con la copia de antes y su aviso, y no se hunde', async () => {
  const w = workerFalso([]); w.caido = true;
  const m = await montar({ copia: { hora: hace(30), fuente: 'puente', encargos: [enc('enc_a', hace(40))] }, worker: w, alLeer: 'exportador' });
  try {
    const r = await m.pedir('/api/todo');
    assert.equal(r.status, 200);
    assert.equal(r.cola.estado, 'vieja');
    assert.match(r.cola.aviso.titulo, /no se actualiza/);
    assert.equal(r.aprobar.length, 1);
  } finally { m.cerrar(); }
});

test('Puente muy lento: no deja la App colgada más de la espera máxima', async () => {
  const m = await montar({ copia: { hora: hace(1), fuente: 'puente', encargos: [enc('enc_a', hace(40))] }, alLeer: () => new Promise(() => {}) });
  try {
    const t0 = Date.now();
    const r = await m.pedir('/api/todo');
    const dt = Date.now() - t0;
    assert.equal(r.status, 200); assert.equal(r.aprobar.length, 1);
    assert.ok(dt >= ESPERA_COLA_MS - 200 && dt < ESPERA_COLA_MS + 1500, `tardó ${dt} ms`);
  } finally { m.cerrar(); }
});

test('si la lectura lanza un error, la App sigue (nunca lanza hacia fuera)', async () => {
  const m = await montar({ copia: { hora: hace(1), fuente: 'puente', encargos: [] }, alLeer: async () => { throw new Error('boom'); } });
  try { assert.equal((await m.pedir('/api/todo')).status, 200); } finally { m.cerrar(); }
});

test('antes de pedir la firma también se refresca; y sin alLeer no se refresca nada', async () => {
  let lecturas = 0;
  const copia = { hora: hace(1), fuente: 'puente', encargos: [enc('enc_a', hace(40))] };
  const con = await montar({ copia, alLeer: async () => { lecturas++; } });
  try { await con.pedir('/api/reto', { accion: 'aprobar', id: 'enc_a' }); assert.equal(lecturas, 1); } finally { con.cerrar(); }
  const w = workerFalso([enc('enc_a', hace(5))]);
  const sin = await montar({ copia, worker: w, alLeer: null });
  try { await sin.pedir('/api/todo'); assert.equal(w.llamadas, 0); } finally { sin.cerrar(); }
});

test('la llave del Puente no sale en la respuesta de /api/todo ni en el latido', async () => {
  const w = workerFalso([enc('enc_a', hace(5))]);
  const m = await montar({ copia: null, worker: w, alLeer: 'exportador' });
  try { assert.ok(!JSON.stringify(await m.pedir('/api/todo')).includes(LLAVE)); } finally { m.cerrar(); }
});
