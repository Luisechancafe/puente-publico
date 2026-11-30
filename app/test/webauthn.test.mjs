import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PERSONA_MAX, PERSONA_POR_DEFECTO, alCodigoEnFichero, crearLlaves, limpiaPersona, mezcla } from '../lib/webauthn.mjs';
import { crearAutenticador } from './autenticador.mjs';

const ORIGEN = 'http://localhost:8790';
function montar(ahora = () => 1_000_000) {
  const dir = mkdtempSync(join(tmpdir(), 'llaves-'));
  let codigo = null;
  const llaves = crearLlaves({ fichero: join(dir, 'llaves.json'), origenes: [ORIGEN], ahora, alCodigo: (t) => { codigo = t; } });
  return { llaves, dir, codigo: () => codigo };
}
function poner(m, aut) {
  const o = m.llaves.opcionesRegistro({ conCodigo: true });
  return m.llaves.registrar(aut.crear(o.reto), { codigo: m.codigo() });
}

test('la primera llave pide el código del Mac; sin él no entra', () => {
  const m = montar(); const aut = crearAutenticador({ origen: ORIGEN });
  const o = m.llaves.opcionesRegistro();
  assert.equal(o.hace_falta_codigo, true);
  assert.match(m.codigo(), /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/, '10 caracteres, sin 0/O ni 1/I/L');
  assert.throws(() => m.llaves.registrar(aut.crear(o.reto), {}), /código/);
  const o2 = m.llaves.opcionesRegistro();
  assert.throws(() => m.llaves.registrar(aut.crear(o2.reto), { codigo: '000000' === m.codigo() ? '111111' : '000000' }), /no es ese/);
  assert.equal(m.llaves.registrar(aut.crear(o2.reto), { codigo: ` ${m.codigo().toLowerCase().replace('-', ' ')} ` }).total, 1, 'vale en minúsculas y con espacios');
});

test('T1: el código de emparejar no se escribe en claro en el registro: va a un fichero 600 y al registro solo una pista', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codigo-')), fichero = join(dir, 'app', 'codigo-emparejar.txt'), dicho = [];
  let codigo = null;
  const servicio = alCodigoEnFichero(fichero, { decir: (t) => dicho.push(t), enTerminal: false });
  const llaves = crearLlaves({ fichero: join(dir, 'app', 'llaves.json'), origenes: [ORIGEN], alCodigo: (t) => { codigo = t; servicio(t); } });
  llaves.opcionesRegistro();
  const registro = dicho.join('\n');
  assert.equal(registro.includes(codigo), false); assert.equal(registro.includes(codigo.slice(3)), false, 'ni entero ni casi entero');
  assert.match(registro, /Empieza por [A-Z2-9]{2}…/); assert.ok(registro.includes(fichero), 'dice dónde mirar');
  assert.equal(readFileSync(fichero, 'utf8').split('\n')[0], codigo);
  assert.equal(statSync(fichero).mode & 0o777, 0o600);
  // Arrancada a mano en una Terminal, el código sí sale ahí (lo ve quien está delante del Mac).
  const aMano = []; alCodigoEnFichero(fichero, { decir: (t) => aMano.push(t), enTerminal: true })('ABCDE-FGHJK');
  assert.match(aMano[0], /ABCDE-FGHJK/);
});

test('el fichero de llaves solo guarda la parte pública y queda con permisos 600', () => {
  const m = montar(); poner(m, crearAutenticador({ origen: ORIGEN }));
  const f = join(m.dir, 'llaves.json');
  assert.equal(statSync(f).mode & 0o777, 0o600);
  const d = JSON.parse(readFileSync(f, 'utf8'));
  assert.deepEqual(Object.keys(d.llaves[0]).sort(), ['alta', 'clave', 'contador', 'id', 'persona', 'rpId']);
});

test('firmar con Face ID: vale una vez; el reto no se puede reusar', () => {
  const m = montar(); const aut = crearAutenticador({ origen: ORIGEN }); poner(m, aut);
  const { reto } = m.llaves.reto('aprobar:x', 'H1');
  const r = m.llaves.comprobar(aut.firmar(reto), 'aprobar:x');
  assert.equal(r.huella, 'H1'); assert.equal(r.llave, aut.id);
  assert.throws(() => m.llaves.comprobar(aut.firmar(reto), 'aprobar:x'), /no vale/);
});

test('un reto para una cosa no sirve para otra', () => {
  const m = montar(); const aut = crearAutenticador({ origen: ORIGEN }); poner(m, aut);
  const { reto } = m.llaves.reto('aprobar:a', 'H');
  assert.throws(() => m.llaves.comprobar(aut.firmar(reto), 'aprobar:b'), /no vale para esto/);
});

test('sin Face ID (sin verificación del usuario) no vale', () => {
  const m = montar(); poner(m, crearAutenticador({ origen: ORIGEN }));
  const sinCara = crearAutenticador({ origen: ORIGEN, uv: false });
  const o = m.llaves.opcionesRegistro({ conCodigo: true });
  assert.throws(() => m.llaves.registrar(sinCara.crear(o.reto), { codigo: m.codigo() }), /Face ID o Touch ID/);
});

test('otra web (otro origen) no puede firmar', () => {
  const m = montar(); const aut = crearAutenticador({ origen: ORIGEN }); poner(m, aut);
  const { reto } = m.llaves.reto('aprobar:x');
  assert.throws(() => m.llaves.comprobar(aut.firmar(reto, { origenDado: 'https://malo.example' }), 'aprobar:x'), /Origen/);
});

test('una llave que no está puesta no vale, aunque la firma sea buena', () => {
  const m = montar(); poner(m, crearAutenticador({ origen: ORIGEN }));
  const otra = crearAutenticador({ origen: ORIGEN });
  const { reto } = m.llaves.reto('aprobar:x');
  assert.throws(() => m.llaves.comprobar(otra.firmar(reto), 'aprobar:x'), /no está puesta/);
});

test('el reto caduca a los 2 minutos', () => {
  let t = 1_000_000; const m = montar(() => t); const aut = crearAutenticador({ origen: ORIGEN }); poner(m, aut);
  const { reto } = m.llaves.reto('aprobar:x');
  t += 2 * 60_000 + 1;
  assert.throws(() => m.llaves.comprobar(aut.firmar(reto), 'aprobar:x'), /mucho rato/);
});

test('respuesta atada a la firma: si cambia el texto, no vale', () => {
  const m = montar(); const aut = crearAutenticador({ origen: ORIGEN }); poner(m, aut);
  const { reto } = m.llaves.reto('responder:d', 'HD');
  const firma = aut.firmar(mezcla(reto, 'En Drive'));
  assert.throws(() => m.llaves.comprobar(firma, 'responder:d', { reto, esperado: mezcla(reto, 'En el Mac') }), /reto no coincide/);
  const { reto: r2 } = m.llaves.reto('responder:d', 'HD');
  assert.equal(m.llaves.comprobar(aut.firmar(mezcla(r2, 'En Drive')), 'responder:d', { reto: r2, esperado: mezcla(r2, 'En Drive') }).huella, 'HD');
});

test('si el contador baja, es una llave copiada: no vale', () => {
  const m = montar(); const aut = crearAutenticador({ origen: ORIGEN, contador: 5 }); poner(m, aut);
  const a = m.llaves.reto('x'); m.llaves.comprobar(aut.firmar(a.reto, { subir: 1 }), 'x');
  const b = m.llaves.reto('x');
  assert.throws(() => m.llaves.comprobar(aut.firmar(b.reto), 'x'), /contador/);
});

test('el código se agota a los 5 intentos', () => {
  const m = montar(); const aut = crearAutenticador({ origen: ORIGEN });
  m.llaves.opcionesRegistro();
  const malo = m.codigo() === '999999' ? '999998' : '999999';
  for (let i = 0; i < 5; i++) { const o = m.llaves.reto('registro'); assert.throws(() => m.llaves.registrar(aut.crear(o.reto), { codigo: malo })); }
  const o = m.llaves.reto('registro');
  assert.throws(() => m.llaves.registrar(aut.crear(o.reto), { codigo: m.codigo() }), /ya no vale/);
});

test('tope global: tras 10 códigos fallados en una hora no se acepta ni el bueno (no se puede adivinar pidiendo códigos)', () => {
  let t = 1_000_000; const m = montar(() => t); const aut = crearAutenticador({ origen: ORIGEN });
  for (let i = 0; i < 10; i++) {
    const o = m.llaves.opcionesRegistro({ conCodigo: true });
    const malo = m.codigo() === '000000' ? '111111' : '000000';
    assert.throws(() => m.llaves.registrar(aut.crear(o.reto), { codigo: malo }), /no es ese|Demasiados/);
  }
  const o = m.llaves.opcionesRegistro({ conCodigo: true });
  assert.throws(() => m.llaves.registrar(aut.crear(o.reto), { codigo: m.codigo() }), /Demasiados intentos\. Espera \d+ minutos?\./);
  t += 3_600_001;
  const o2 = m.llaves.opcionesRegistro({ conCodigo: true });
  assert.equal(m.llaves.registrar(aut.crear(o2.reto), { codigo: m.codigo() }).total, 1);
});

test('emparejar: pulsar «Activar» otra vez no cambia el código vigente; vale con guion, espacios y minúsculas', () => {
  const m = montar(); const aut = crearAutenticador({ origen: ORIGEN });
  const o1 = m.llaves.opcionesRegistro({ conCodigo: true }); const k = m.codigo();
  const o2 = m.llaves.opcionesRegistro({ conCodigo: true });
  assert.equal(m.codigo(), k);
  const escrito = ` ${k.slice(0, 5).toLowerCase()} - ${k.slice(5).toLowerCase()} `;
  assert.equal(m.llaves.registrar(aut.crear(o2.reto), { codigo: escrito }).total, 1);
  void o1;
});

// ---------- Face ID por persona ----------
test('cada registro crea un user.id distinto (16 bytes aleatorios), nunca uno fijo', () => {
  const m = montar();
  const ids = Array.from({ length: 5 }, () => m.llaves.opcionesRegistro({ conCodigo: true }).user.id);
  assert.equal(new Set(ids).size, 5, 'ni dos iguales');
  for (const id of ids) assert.equal(Buffer.from(id, 'base64url').length, 16);
  assert.equal(m.llaves.opcionesRegistro().rp.name, 'Puente');
});

test('la persona se limpia (40 caracteres como mucho, sin saltos ni signos raros) y se guarda junto a la llave', () => {
  const m = montar();
  const o = m.llaves.opcionesRegistro({ conCodigo: true, persona: `  Ana\n<b>López</b>\t${'x'.repeat(80)}  ` });
  assert.ok(o.user.name.length <= PERSONA_MAX && o.user.name === o.user.displayName);
  assert.match(o.user.name, /^Ana b López \/b x+$/);
  assert.doesNotMatch(o.user.name, /[<>\n\t]/);
  m.llaves.registrar(crearAutenticador({ origen: ORIGEN }).crear(o.reto), { codigo: m.codigo() });
  const guardada = JSON.parse(readFileSync(join(m.dir, 'llaves.json'), 'utf8')).llaves[0];
  assert.equal(guardada.persona, o.user.name);
  assert.equal(limpiaPersona(42), ''); assert.equal(limpiaPersona('   '), '');
});

test('sin persona: vale la de la variable (PUENTE_PERSONA) y, si tampoco hay, «Tu Puente»', () => {
  const m = montar();
  const o = m.llaves.opcionesRegistro({ conCodigo: true });
  assert.equal(o.user.name, PERSONA_POR_DEFECTO); assert.equal(PERSONA_POR_DEFECTO, 'Tu Puente');
  m.llaves.registrar(crearAutenticador({ origen: ORIGEN }).crear(o.reto), { codigo: m.codigo() });
  assert.equal(JSON.parse(readFileSync(join(m.dir, 'llaves.json'), 'utf8')).llaves[0].persona, 'Tu Puente');
  const dir = mkdtempSync(join(tmpdir(), 'llaves-'));
  const conBase = crearLlaves({ fichero: join(dir, 'llaves.json'), origenes: [ORIGEN], persona: 'Casa', alCodigo: () => {} });
  assert.equal(conBase.opcionesRegistro({ conCodigo: true }).user.displayName, 'Casa');
  assert.equal(conBase.opcionesRegistro({ conCodigo: true, persona: 'Marta' }).user.name, 'Marta', 'la que manda la app gana a la de la variable');
});
