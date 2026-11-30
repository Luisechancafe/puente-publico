// Prueba real de punta a punta: buzón falso local + programa del Mac + Claude Code (haiku, gasta plan).
// Uso: node mac/prueba-real.mjs $PWD/mac/puente.mjs <carpeta de prueba vacía>
// Buzón falso local + programa del Mac real + Claude real (haiku). Solo para pruebas.
import http from 'node:http';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'puente-e2e-'));
process.env.PUENTE_CONFIG = tmp; process.env.PUENTE_ESTADO = tmp;
const p = await import(process.argv[2]);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const cola = [], estados = [];
const nuevo = (x) => { const e = { id: 'enc_' + randomUUID(), equipo: 'mac-1', sesion: 'Demo', tipo: 'encargo', texto: '', contexto: null, modelo: 'haiku', esfuerzo: 'low', nueva: null, creado: new Date().toISOString(), ...x };
  cola.push({ encargo: e, firma: sign(null, Buffer.from(p.mensajeFirmado(e)), privateKey).toString('base64') }); return e.id; };
const srv = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => {
  if (req.headers.authorization !== 'Bearer llave-demo') { res.writeHead(401); return res.end(); }
  if (req.url.split('?')[0] === '/mac/siguiente') { const x = cola.shift(); if (!x) { res.writeHead(204); return res.end(); } res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify(x)); }
  if (req.url === '/mac/estado') { const j = JSON.parse(b); estados.push(j); console.log('ESTADO', j.id.slice(0,12), j.estado, (j.resumen||'').slice(0,160).replace(/\n/g,' '), j.coste_usd ?? ''); }
  res.writeHead(204); res.end(); }); }).listen(0);
await new Promise(r => srv.on('listening', r));
const config = { equipo: 'mac-1', url: `http://127.0.0.1:${srv.address().port}`, llave: 'llave-demo', intervalo_s: 1,
  clave_publica: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  proyectos: { demo: { carpeta: process.argv[3] } } };
const puente = new p.Puente(config); puente.correr();
const fin = (id, ok = ['hecho','duda','fallo']) => new Promise(r => { const t = setInterval(() => { const e = estados.find(s => s.id === id && ok.includes(s.estado)); if (e) { clearInterval(t); r(e); } }, 300); });
const a = nuevo({ nueva: { proyecto: 'demo', rama: null }, texto: 'Crea el fichero hola.txt con el texto «hola puente». Luego termina.' });
await fin(a);
const b = nuevo({ texto: 'Pregunta si el botón va azul o verde. No decidas tú.' });
await fin(b);
const c = nuevo({ tipo: 'modelo', modelo: 'sonnet', esfuerzo: 'low' }); await fin(c);
const d = nuevo({ tipo: 'respuesta', modelo: null, esfuerzo: null, texto: 'Azul. Escribe «azul» en hola.txt debajo de lo que hay y termina.' }); await fin(d);
const e = nuevo({ texto: 'esto se manipula' }); cola[0].encargo.texto = 'rm -rf ~'; await fin(e);
console.log('REGISTRO', JSON.stringify(JSON.parse(fs.readFileSync(path.join(tmp, 'sesiones.json'))).Demo));
console.log('FICHERO', JSON.stringify(fs.readFileSync(path.join(process.argv[3], 'hola.txt'), 'utf8')));
process.exit(0);
