import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vig-'));
process.env.PUENTE_ESTADO = path.join(tmp, 'estado');
process.env.VIGILANTE_PROYECTOS = path.join(tmp, 'claude');
const v = await import('./vigilante.mjs');

test('lee las líneas del registro y se salta «Avisos» y lo que no es un fin', () => {
  assert.deepEqual(v.leerLinea('2026-11-03T17:59:30.004Z hecho enc_ejemplo-0001 Sesion 2'), { estado: 'hecho', id: 'enc_ejemplo-0001', sesion: 'Sesion 2', extra: null });
  assert.equal(v.leerLinea('2026-11-03T18:07:16.521Z hecho enc_ejemplo-0002 Avisos'), null);
  assert.equal(v.leerLinea('2026-11-03T18:07:16.521Z en curso enc_ejemplo-0002 Sesion'), null);
  assert.equal(v.leerLinea('2026-11-03T18:07:16.521Z tope enc_ejemplo-0002 Sesion · 1.70 de 2 $').extra, '1.70 de 2 $');
});

test('marca un encargo vivo sin señales de más de 20 min, y no uno con actividad reciente', () => {
  fs.mkdirSync(path.join(tmp, 'estado/bloqueos'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'claude/p'), { recursive: true });
  const bloqueo = (sid, sesion, desde) => fs.writeFileSync(path.join(tmp, `estado/bloqueos/${sid}.json`),
    JSON.stringify({ pid: process.pid, encargo: `enc_${sid}`, sesion, desde }));
  const hace = (min) => new Date(Date.now() - min * 60e3).toISOString();
  bloqueo('aaa', 'Parada', hace(30));
  bloqueo('bbb', 'Activa', hace(30));
  fs.writeFileSync(path.join(tmp, 'claude/p/bbb.jsonl'), 'x'); // escrito ahora
  assert.deepEqual(v.bloqueados().map((b) => b.sesion), ['Parada']);
});
