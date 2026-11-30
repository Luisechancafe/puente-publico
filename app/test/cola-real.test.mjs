// Cola real del Puente: exportador, lectura en la app y el «sí» que viaja al Puente. Casos límite.
// Nada de aquí habla con el Puente de verdad: un fetch falso hace de Worker, con el mismo contrato (/app/cola y /app/accion).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportar, normalizarCola } from '../exportador-cola.mjs';
import { COLA_VIEJA, construir, huellaEncargo } from '../lib/datos.mjs';
import { crearPuente, sinLlave } from '../lib/puente.mjs';
import { crearServidor } from '../servidor.mjs';
import { crearAutenticador } from './autenticador.mjs';

const LLAVE = 'llave-de-prueba-que-nunca-debe-salir-1234567890';
const AHORA = Date.parse('2026-11-19T10:00:00Z');
const hace = (min, desde = AHORA) => new Date(desde - min * 60_000).toISOString();
const nuevoCentro = () => mkdtempSync(join(tmpdir(), 'centro-cola-'));
const ponerCola = (centro, cola) => { mkdirSync(join(centro, 'puente'), { recursive: true }); writeFileSync(join(centro, 'puente', 'cola.json'), typeof cola === 'string' ? cola : JSON.stringify(cola)); };

// Worker falso con el contrato de PROTOCOLO.md («API de la app»). Guarda lo que le piden.
function workerFalso(cola = []) {
  const vistas = [];
  const filas = new Map(cola.map((e) => [e.id, { ...e }]));
  const fetch = async (url, op = {}) => {
    const u = new URL(url);
    vistas.push({ ruta: u.pathname, metodo: op.method ?? 'GET', auth: op.headers?.Authorization, cuerpo: op.body ? JSON.parse(op.body) : null });
    const res = (status, cuerpo) => ({ status, ok: status < 300, json: async () => cuerpo });
    if (op.headers?.Authorization !== `Bearer ${LLAVE}`) return res(401, { error: 'Llave de la app no válida' });
    if (u.pathname === '/app/cola') {
      return res(200, { candado: true, cola: [...filas.values()].map((e) => ({ ...e, secreto: 'no-debe-copiarse' })), equipos: [{ equipo: 'mac-1', visto: hace(0), hace_segundos: 3, version: 2, proyectos: ['proyecto-a'] }], hoy: { hechos: 3 } });
    }
    if (u.pathname === '/app/accion') {
      const { accion, id, actualizado } = JSON.parse(op.body);
      const f = filas.get(id);
      if (accion !== 'confirmar') return res(400, { error: 'Acción no válida' });
      if (!f) return res(404, { error: 'No existe ese encargo' });
      if (actualizado && actualizado !== f.actualizado && f.estado !== 'pendiente') return res(409, { error: 'El mensaje ha cambiado desde que lo viste. Míralo otra vez.' });
      if (f.estado === 'pendiente') return res(200, { encargo: f });
      if (f.estado !== 'por_confirmar') return res(409, { error: `No se puede confirmar: está «${f.estado}»` });
      Object.assign(f, { estado: 'pendiente', actualizado: new Date().toISOString() });
      return res(200, { encargo: f });
    }
    return res(404, { error: 'No existe' });
  };
  return { fetch, vistas, filas };
}
const enc = (id, estado = 'por_confirmar', extra = {}) => ({ id, equipo: 'mac-1', sesion: `S ${id}`, tipo: 'encargo', texto: `Haz ${id}`, proyecto: 'proyecto-a',
  estado, creado: hace(30), actualizado: hace(20), puesto: null, motivo: 'Espera tu «Mándalo» en la app', acciones: ['cancelar', 'confirmar'], ...extra });

// ---------- Cliente del Puente ----------

test('cliente: la llave va solo en la cabecera, y nunca en un error', async () => {
  const w = workerFalso([enc('enc_a')]);
  const p = crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: w.fetch });
  await p.confirmar({ id: 'enc_a', actualizado: hace(20) });
  assert.equal(w.vistas[0].auth, `Bearer ${LLAVE}`);
  assert.deepEqual(w.vistas[0].cuerpo, { accion: 'confirmar', id: 'enc_a', actualizado: hace(20) });
  const roto = crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: async () => { throw Object.assign(new Error(`fallo ${LLAVE}`), { cause: { code: LLAVE } }); } });
  await assert.rejects(roto.leerCola(), (e) => e.codigo === 502 && !e.message.includes(LLAVE));
  assert.equal(sinLlave(`a ${LLAVE} b`, LLAVE), 'a [llave] b');
});

test('cliente: sin llave o con dirección mala no está conectado y no llama a nadie', async () => {
  const w = workerFalso();
  assert.equal(crearPuente({ url: 'http://127.0.0.1:9', llave: '', fetch: w.fetch }).conectado(), false);
  assert.equal(crearPuente({ url: 'http://malo.example', llave: LLAVE, fetch: w.fetch }).conectado(), false);
  await assert.rejects(crearPuente({ url: 'http://127.0.0.1:9', llave: '', fetch: w.fetch }).leerCola(), (e) => e.codigo === 503);
  assert.equal(w.vistas.length, 0);
});

test('cliente: sin dirección (PUENTE_URL) no hay dirección por defecto: no está conectado, lo dice y no llama a nadie', async () => {
  const w = workerFalso();
  for (const url of [undefined, '', '   ']) {
    const p = crearPuente({ url, llave: LLAVE, fetch: w.fetch });
    assert.equal(p.conectado(), false);
    await assert.rejects(p.leerCola(), (e) => e.codigo === 503 && /Falta la dirección de tu Puente \(PUENTE_URL\)/.test(e.message));
    await assert.rejects(p.confirmar({ id: 'x' }), (e) => e.codigo === 503);
  }
  assert.equal(w.vistas.length, 0);
});

// ---------- Exportador ----------

test('exportador: deja la cola en disco, sin llaves ni campos desconocidos, permisos 600, y su latido', async () => {
  const centro = nuevoCentro();
  const w = workerFalso([enc('enc_a'), enc('enc_b', 'en_curso')]);
  const r = await exportar({ centro, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: w.fetch }), ahora: () => AHORA });
  assert.equal(r.estado, 'ok');
  const f = join(centro, 'puente', 'cola.json');
  const texto = readFileSync(f, 'utf8');
  assert.ok(!texto.includes(LLAVE), 'la llave no va al fichero');
  assert.ok(!texto.includes('no-debe-copiarse'), 'solo los campos conocidos');
  assert.ok(!texto.includes('proyectos'), 'ni la lista de proyectos de cada Mac');
  assert.equal(statSync(f).mode & 0o777, 0o600);
  const c = JSON.parse(texto);
  assert.equal(c.fuente, 'puente'); assert.equal(c.hora, new Date(AHORA).toISOString()); assert.equal(c.encargos.length, 2);
  const l = JSON.parse(readFileSync(join(centro, 'estado', 'cola-puente.json'), 'utf8'));
  assert.equal(l.pieza, 'cola-puente'); assert.equal(l.estado, 'ok'); assert.match(l.detalle, /1 esperan tu sí/);
  assert.ok(w.vistas.every((v) => v.metodo === 'GET' && v.ruta === '/app/cola'), 'solo lee el Puente');
});

test('exportador: con el interruptor .off no pregunta al Puente y lo dice en el latido', async () => {
  const centro = nuevoCentro();
  writeFileSync(join(centro, 'cola-puente.off'), '');
  const w = workerFalso([enc('enc_a')]);
  const r = await exportar({ centro, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: w.fetch }), ahora: () => AHORA });
  assert.equal(r.estado, 'apagado');
  assert.equal(w.vistas.length, 0);
  assert.equal(existsSync(join(centro, 'puente', 'cola.json')), false);
  assert.equal(JSON.parse(readFileSync(join(centro, 'estado', 'cola-puente.json'), 'utf8')).estado, 'atento');
});

test('exportador: si el Puente falla, deja la copia de antes (que se hará vieja) y el latido dice «mal»', async () => {
  const centro = nuevoCentro();
  ponerCola(centro, { hora: hace(5), fuente: 'puente', encargos: [enc('enc_viejo')] });
  const r = await exportar({ centro, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: 'otra-llave-mala-123', fetch: workerFalso().fetch }), ahora: () => AHORA });
  assert.equal(r.estado, 'mal');
  assert.equal(JSON.parse(readFileSync(join(centro, 'puente', 'cola.json'), 'utf8')).encargos[0].id, 'enc_viejo');
  const l = JSON.parse(readFileSync(join(centro, 'estado', 'cola-puente.json'), 'utf8'));
  assert.equal(l.estado, 'mal'); assert.match(l.detalle, /llave/); assert.ok(!l.detalle.includes('otra-llave-mala-123'));
});

test('normalizar: respuesta rara del Puente → cola vacía, sin romperse', () => {
  for (const raro of [null, {}, { cola: 'x' }, { cola: [null, 3, { id: 5 }, { id: '' }] }]) assert.deepEqual(normalizarCola(raro, AHORA).encargos, []);
});

// ---------- Lo que enseña la app ----------

test('cola real vacía: «Todo bien» y nada de EJEMPLO en la cola', () => {
  const centro = nuevoCentro();
  ponerCola(centro, { hora: hace(1), fuente: 'puente', encargos: [] });
  const m = construir({ centro, ahora: AHORA, ejemplo: true });
  assert.equal(m.ejemplo.cola, false); assert.equal(m.cola.estado, 'ok'); assert.equal(m.cola.real, true);
  assert.equal(m.aprobar.length + m.dudas.length, 0);
  assert.ok(!m.hoy.cosas.some((c) => c.tipo === 'encargo' || c.tipo === 'duda'));
});

test('sin fichero: la cola sale de EJEMPLO, marcada', () => {
  const m = construir({ centro: nuevoCentro(), ahora: AHORA });
  assert.equal(m.cola.estado, 'ejemplo'); assert.equal(m.ejemplo.cola, true);
  assert.ok(m.aprobar.length && m.aprobar.every((e) => e.ejemplo));
});

test('fichero roto: nada de ejemplo (taparía el fallo), cola vacía y «Mal» el primero en Hoy', () => {
  for (const roto of ['{ esto no es json', '[]', '{"encargos": "x"}', 'null']) {
    const centro = nuevoCentro();
    ponerCola(centro, roto);
    const m = construir({ centro, ahora: AHORA, ejemplo: true });
    assert.equal(m.cola.estado, 'rota', roto); assert.equal(m.ejemplo.cola, false);
    assert.equal(m.aprobar.length + m.dudas.length, 0);
    assert.equal(m.hoy.cosas[0].tipo, 'cola'); assert.equal(m.hoy.cosas[0].nivel, 'mal');
  }
});

test('fichero viejo: se enseña, pero Hoy avisa de que no se actualiza', () => {
  const centro = nuevoCentro();
  ponerCola(centro, { hora: new Date(AHORA - COLA_VIEJA - 60_000).toISOString(), fuente: 'puente', encargos: [enc('enc_a')] });
  const m = construir({ centro, ahora: AHORA, ejemplo: false });
  assert.equal(m.cola.estado, 'vieja');
  assert.equal(m.aprobar.length, 1);
  const aviso = m.hoy.cosas.find((c) => c.tipo === 'cola');
  assert.equal(aviso.nivel, 'atento'); assert.match(aviso.texto, /hace 11 min/);
  // Recién escrita: sin aviso.
  ponerCola(centro, { hora: hace(1), fuente: 'puente', encargos: [enc('enc_a')] });
  assert.equal(construir({ centro, ahora: AHORA, ejemplo: false }).cola.estado, 'ok');
});

test('la huella de un encargo real incluye su versión: si el Puente lo cambia, la firma vieja no vale', () => {
  const a = enc('enc_a');
  assert.notEqual(huellaEncargo(a), huellaEncargo({ ...a, actualizado: hace(1) }));
  assert.notEqual(huellaEncargo(a), huellaEncargo({ ...a, equipo: 'mac-2' }));
});

test('estados nuevos del Puente (pausado, esperando) cuentan como «en marcha»', () => {
  const centro = nuevoCentro();
  ponerCola(centro, { hora: hace(1), fuente: 'puente', encargos: [enc('a', 'pausado'), enc('b', 'esperando'), enc('c', 'en_curso'), enc('d', 'cancelado')] });
  assert.equal(construir({ centro, ahora: AHORA, ejemplo: false }).hoy.enMarcha, 3);
});

// ---------- El «sí» con Face ID llega al Puente ----------

function pedidor(base, origen) {
  return (ruta, cuerpo) => new Promise((ok, mal) => {
    const datos = cuerpo === undefined ? null : JSON.stringify(cuerpo);
    const q = request(base + ruta, { method: datos ? 'POST' : 'GET', headers: { Host: new URL(origen).host, ...(datos && { 'Content-Type': 'application/json', Origin: origen }) } }, (res) => {
      const t = []; res.on('data', (x) => t.push(x)); res.on('end', () => ok({ status: res.statusCode, ...JSON.parse(Buffer.concat(t).toString('utf8') || '{}') }));
    });
    q.on('error', mal); if (datos) q.write(datos); q.end();
  });
}

// Monta la app con una cola en disco, un Puente (falso) y una llave de Face ID ya puesta.
async function montar({ cola, puente, refrescar = false }) {
  const centro = nuevoCentro();
  ponerCola(centro, cola);
  let codigo = null, servidor;
  const tmp = crearServidor({ centro, origenes: ['http://localhost:0'], ejemplo: false });
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  const puerto = tmp.address().port; tmp.close();
  const origen = `http://localhost:${puerto}`;
  const alConfirmar = refrescar ? () => exportar({ centro, puente }) : null;
  servidor = crearServidor({ centro, origenes: [origen], ejemplo: false, puente, alConfirmar, alCodigo: (t) => { codigo = t; } });
  await new Promise((r) => servidor.listen(puerto, '127.0.0.1', r));
  const pedir = pedidor(`http://127.0.0.1:${puerto}`, origen);
  const a = crearAutenticador({ origen });
  const o = await pedir('/api/llaves/empezar', { conCodigo: true });
  assert.equal((await pedir('/api/llaves/poner', { credencial: a.crear(o.reto), codigo })).status, 200);
  const aprobar = async (id) => {
    const r = await pedir('/api/reto', { accion: 'aprobar', id });
    if (r.status !== 200) return r;
    return pedir('/api/aprobar', { id, asercion: a.firmar(r.reto) });
  };
  const decisiones = () => { try { return readFileSync(join(centro, 'app', 'decisiones.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { centro, pedir, aprobar, decisiones, firmar: (reto) => a.firmar(reto), cerrar: () => servidor.close() };
}

test('«sí» con Face ID: llega al Puente como «confirmar», con la versión que viste, y la cola se refresca', async () => {
  const w = workerFalso([enc('enc_a'), enc('enc_b')]);
  const puente = crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: w.fetch });
  const m = await montar({ cola: { hora: new Date().toISOString(), fuente: 'puente', encargos: [enc('enc_a'), enc('enc_b')] }, puente, refrescar: true });
  try {
    const r = await m.aprobar('enc_a');
    assert.equal(r.status, 200); assert.equal(r.puente, true);
    const acc = w.vistas.filter((v) => v.ruta === '/app/accion');
    assert.deepEqual(acc.map((v) => v.cuerpo), [{ accion: 'confirmar', id: 'enc_a', actualizado: hace(20) }]);
    assert.equal(w.filas.get('enc_a').estado, 'pendiente');
    assert.equal(m.decisiones()[0].puente, 'confirmado');
    // Tras el sí, el exportador volvió a leer: enc_a ya está «en marcha», no «para aprobar».
    const d = await m.pedir('/api/todo');
    assert.deepEqual(d.aprobar.map((e) => e.id), ['enc_b']);
    assert.equal(d.hoy.enMarcha, 1);
    assert.ok(!readFileSync(join(m.centro, 'puente', 'cola.json'), 'utf8').includes(LLAVE));
  } finally { m.cerrar(); }
});

test('aprobar dos veces: la segunda no llega al Puente (ya no está para aprobar)', async () => {
  const w = workerFalso([enc('enc_a')]);
  const m = await montar({ cola: { hora: new Date().toISOString(), fuente: 'puente', encargos: [enc('enc_a')] }, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: w.fetch }) });
  try {
    assert.equal((await m.aprobar('enc_a')).status, 200);
    // Sin refrescar la copia: aun así la app sabe que ya lo aprobó.
    const otra = await m.aprobar('enc_a');
    assert.equal(otra.status, 404);
    assert.equal(w.vistas.filter((v) => v.ruta === '/app/accion').length, 1);
  } finally { m.cerrar(); }
});

test('aprobar dos veces A LA VEZ: el segundo espera fuera y al Puente llega uno solo', async () => {
  let soltar; const espera = new Promise((r) => { soltar = r; });
  const w = workerFalso([enc('enc_a')]);
  const lento = async (u, op) => { if (op.method === 'POST') await espera; return w.fetch(u, op); };
  const m = await montar({ cola: { hora: new Date().toISOString(), fuente: 'puente', encargos: [enc('enc_a')] }, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: lento }) });
  try {
    // Dos retos firmados para el mismo encargo (dos pestañas, o un doble toque).
    const [r1, r2] = [await m.pedir('/api/reto', { accion: 'aprobar', id: 'enc_a' }), await m.pedir('/api/reto', { accion: 'aprobar', id: 'enc_a' })];
    const primero = m.pedir('/api/aprobar', { id: 'enc_a', asercion: m.firmar(r1.reto) });  // se queda esperando al Puente
    await new Promise((r) => setTimeout(r, 50));
    const segundo = await m.pedir('/api/aprobar', { id: 'enc_a', asercion: m.firmar(r2.reto) });
    assert.equal(segundo.status, 409); assert.match(segundo.error, /Ya lo estoy mandando/);
    soltar();
    assert.equal((await primero).status, 200);
    assert.equal(w.vistas.filter((v) => v.ruta === '/app/accion').length, 1);
    assert.equal(m.decisiones().filter((d) => d.tipo === 'aprobar').length, 1);
  } finally { soltar(); m.cerrar(); }
});

test('aprobar algo que ya no existe en el Puente: 404, no se apunta como aprobado y deja de salir', async () => {
  const w = workerFalso([]);  // el Puente ya no lo tiene (cancelado y borrado, o de otro buzón)
  const m = await montar({ cola: { hora: new Date().toISOString(), fuente: 'puente', encargos: [enc('enc_fantasma')] }, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: w.fetch }) });
  try {
    const r = await m.aprobar('enc_fantasma');
    assert.equal(r.status, 404); assert.match(r.error, /ya no está en la lista de tareas/);
    assert.deepEqual(m.decisiones().map((d) => d.tipo), ['desaparecido']);
    assert.equal((await m.pedir('/api/todo')).aprobar.length, 0);
  } finally { m.cerrar(); }
});

test('aprobar algo que no está en la lista de la app: 404 y el Puente ni se entera', async () => {
  const w = workerFalso([enc('enc_a')]);
  const m = await montar({ cola: { hora: new Date().toISOString(), fuente: 'puente', encargos: [enc('enc_a')] }, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: w.fetch }) });
  try {
    assert.equal((await m.aprobar('enc_no_existe')).status, 404);
    assert.equal(w.vistas.length, 0);
  } finally { m.cerrar(); }
});

test('el Puente dice que cambió (409) o que ya no se puede: no se apunta, sigue en la lista y se explica', async () => {
  const w = workerFalso([enc('enc_a', 'por_confirmar', { actualizado: hace(1) }), enc('enc_b', 'cancelado')]);
  const m = await montar({ cola: { hora: new Date().toISOString(), fuente: 'puente', encargos: [enc('enc_a'), enc('enc_b')] }, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: w.fetch }) });
  try {
    const r = await m.aprobar('enc_a');
    assert.equal(r.status, 409); assert.match(r.error, /Puente dice: El mensaje ha cambiado/);
    const r2 = await m.aprobar('enc_b');
    assert.equal(r2.status, 409); assert.match(r2.error, /cancelado/);
    assert.equal(m.decisiones().length, 0);
    assert.equal((await m.pedir('/api/todo')).aprobar.length, 2);
    assert.equal(w.filas.get('enc_a').estado, 'por_confirmar');
  } finally { m.cerrar(); }
});

test('sin red con el Puente: 502, nada apuntado, se puede volver a intentar', async () => {
  const m = await montar({ cola: { hora: new Date().toISOString(), fuente: 'puente', encargos: [enc('enc_a')] },
    puente: crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: async () => { throw new TypeError('fetch failed'); } }) });
  try {
    const r = await m.aprobar('enc_a');
    assert.equal(r.status, 502); assert.match(r.error, /No llego a Puente/); assert.ok(!r.error.includes(LLAVE));
    assert.equal(m.decisiones().length, 0);
    assert.equal((await m.pedir('/api/todo')).aprobar.length, 1);
  } finally { m.cerrar(); }
});

test('sin llave del Puente en este Mac: 503 y no se finge el «sí»', async () => {
  const w = workerFalso([enc('enc_a')]);
  const m = await montar({ cola: { hora: new Date().toISOString(), fuente: 'puente', encargos: [enc('enc_a')] }, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: '', fetch: w.fetch }) });
  try {
    const r = await m.aprobar('enc_a');
    assert.equal(r.status, 503); assert.match(r.error, /su llave/);
    assert.equal(w.vistas.length, 0); assert.equal(m.decisiones().length, 0);
  } finally { m.cerrar(); }
});

test('interruptor puente-si.off: el «sí» no viaja y se dice', async () => {
  const w = workerFalso([enc('enc_a')]);
  const m = await montar({ cola: { hora: new Date().toISOString(), fuente: 'puente', encargos: [enc('enc_a')] }, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: w.fetch }) });
  try {
    writeFileSync(join(m.centro, 'puente-si.off'), '');
    const r = await m.aprobar('enc_a');
    assert.equal(r.status, 409); assert.match(r.error, /puente-si\.off/);
    assert.equal(w.vistas.length, 0);
  } finally { m.cerrar(); }
});

test('un encargo de EJEMPLO nunca va al Puente', async () => {
  const w = workerFalso();
  const centro = nuevoCentro();
  const tmp = crearServidor({ centro, origenes: ['http://localhost:0'] });
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r)); const p = tmp.address().port; tmp.close();
  const origen = `http://localhost:${p}`; let codigo;
  const s = crearServidor({ centro, origenes: [origen], ejemplo: true, puente: crearPuente({ url: 'http://127.0.0.1:9', llave: LLAVE, fetch: w.fetch }), alCodigo: (t) => { codigo = t; } });
  await new Promise((r) => s.listen(p, '127.0.0.1', r));
  try {
    const pedir = pedidor(`http://127.0.0.1:${p}`, origen), a = crearAutenticador({ origen });
    const o = await pedir('/api/llaves/empezar', { conCodigo: true });
    await pedir('/api/llaves/poner', { credencial: a.crear(o.reto), codigo });
    const id = (await pedir('/api/todo')).aprobar[0].id;
    const r = await pedir('/api/reto', { accion: 'aprobar', id });
    const fin = await pedir('/api/aprobar', { id, asercion: a.firmar(r.reto) });
    assert.equal(fin.status, 200); assert.equal(fin.puente, false);
    assert.equal(w.vistas.length, 0);
  } finally { s.close(); }
});
