import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { construir, huellaEncargo } from '../lib/datos.mjs';

const AHORA = Date.parse('2026-11-19T07:00:00Z');
const hace = (min) => new Date(AHORA - min * 60_000).toISOString();
function centro(ficheros = {}) {
  const d = mkdtempSync(join(tmpdir(), 'centro-'));
  for (const [f, v] of Object.entries(ficheros)) {
    mkdirSync(join(d, f, '..'), { recursive: true });
    writeFileSync(join(d, f), typeof v === 'string' ? v : JSON.stringify(v));
  }
  return d;
}

test('sin nada real: todo sale como EJEMPLO, y cada cosa lo dice', () => {
  const m = construir({ centro: centro(), ahora: AHORA });
  assert.deepEqual(m.ejemplo, { cola: true, avisos: true });
  assert.ok(m.aprobar.length && m.aprobar.every((e) => e.ejemplo));
  assert.ok(m.hoy.cosas.every((c) => c.ejemplo));
});

test('sin ejemplo (PUENTE_EJEMPLO=0) y sin nada: «Todo bien» y listas vacías', () => {
  const m = construir({ centro: centro(), ahora: AHORA, ejemplo: false });
  assert.equal(m.hoy.todoBien, true);
  assert.equal(m.aprobar.length + m.dudas.length + m.avisos.length, 0);
});

test('con la cola real y sin nada que hacer: «Todo bien» y nada de EJEMPLO', () => {
  const d = centro({ 'puente/cola.json': { hora: hace(1), encargos: [] } });
  const m = construir({ centro: d, ahora: AHORA, ejemplo: false });
  assert.equal(m.hoy.todoBien, true);
  assert.deepEqual(m.ejemplo, { cola: false, avisos: false });
});

test('el contrato de /api/todo ya no lleva piezas, parte ni Mac', () => {
  const m = construir({ centro: centro(), ahora: AHORA });
  for (const k of ['piezas', 'parte', 'macs', 'costes']) assert.ok(!(k in m), `sobra «${k}»`);
  assert.deepEqual(Object.keys(m).sort(), ['aprobar', 'avisos', 'cola', 'colaHora', 'dudas', 'ejemplo', 'hora', 'hoy', 'sesiones']);
});

test('Hoy enseña como mucho 3 cosas y cuenta el resto', () => {
  const encargos = Array.from({ length: 5 }, (_, i) => ({ id: `e${i}`, sesion: `S${i}`, estado: 'por_confirmar', texto: 'x' }));
  const m = construir({ centro: centro({ 'puente/cola.json': { encargos } }), ahora: AHORA, ejemplo: false });
  assert.equal(m.hoy.cosas.length, 3);
  assert.equal(m.hoy.total, 5);
});

test('de la cola: «por_confirmar» es para aprobar; «duda» es para contestar; el resto, en marcha', () => {
  const d = centro({ 'puente/cola.json': { encargos: [
    { id: 'a', sesion: 'A', estado: 'por_confirmar', texto: 'haz' },
    { id: 'b', sesion: 'B', estado: 'duda', resumen: '¿Sí o no?', opciones: ['Sí', 'No'] },
    { id: 'c', sesion: 'C', estado: 'en_curso' }, { id: 'd', sesion: 'D', estado: 'hecho' }] } });
  const m = construir({ centro: d, ahora: AHORA, ejemplo: false });
  assert.deepEqual(m.aprobar.map((e) => e.id), ['a']);
  assert.deepEqual(m.dudas.map((e) => [e.id, e.pregunta, e.opciones.length]), [['b', '¿Sí o no?', 2]]);
  assert.equal(m.hoy.enMarcha, 1);
});

test('lo ya decidido no vuelve… salvo que el encargo cambie', () => {
  const e = { id: 'a', sesion: 'A', estado: 'por_confirmar', texto: 'haz esto' };
  const d = centro({ 'puente/cola.json': { encargos: [e] }, 'app/decisiones.jsonl': JSON.stringify({ tipo: 'aprobar', id: 'a', huella: huellaEncargo(e) }) + '\n' });
  assert.equal(construir({ centro: d, ahora: AHORA, ejemplo: false }).aprobar.length, 0);
  writeFileSync(join(d, 'puente/cola.json'), JSON.stringify({ encargos: [{ ...e, texto: 'haz OTRA cosa' }] }));
  assert.equal(construir({ centro: d, ahora: AHORA, ejemplo: false }).aprobar.length, 1);
});

test('avisos: se leen de cada carpeta; «Ya está» los quita y «Mañana» los esconde hasta mañana', () => {
  const linea = (o) => JSON.stringify(o) + '\n';
  const d = centro({ 'carpeta-a/avisos.jsonl': linea({ clave: 'k1', nivel: 'mal', titulo: 'Uno' }) + linea({ clave: 'k2', nivel: 'atento', titulo: 'Dos' }) + 'basura\n',
    'app/avisos.json': { k1: { cerrado: hace(5) }, k2: { hasta: new Date(AHORA + 3600_000).toISOString() } } });
  assert.equal(construir({ centro: d, ahora: AHORA, ejemplo: false }).avisos.length, 0);
  const m = construir({ centro: d, ahora: AHORA + 2 * 3600_000, ejemplo: false });
  assert.deepEqual(m.avisos.map((a) => [a.clave, a.pieza]), [['k2', 'carpeta-a']]);
});

test('ficheros rotos no tumban la app', () => {
  const d = centro({ 'puente/cola.json': '[[[', 'carpeta-a/avisos.jsonl': '{{{\n' });
  const m = construir({ centro: d, ahora: AHORA, ejemplo: false });
  assert.equal(m.aprobar.length + m.avisos.length, 0);
});
