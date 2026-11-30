// Llaves de Face ID / Touch ID (WebAuthn) con node:crypto. Solo ES256 (P-256). Sin dependencias.
// Las llaves públicas van en un fichero JSON (permisos 600). Cada aparato (cada persona) crea su propia llave.
// - Retos de un solo uso, en memoria, 2 minutos. Cada reto vale para UNA cosa («para») y lleva la huella de lo que se firma.
// - La primera llave pide un código de 10 letras y números que sale SOLO en el Mac (quien no tiene el Mac no puede emparejar).
// - Las siguientes llaves piden la firma de una llave que ya esté puesta, o un código nuevo del Mac.
import { createHash, createPublicKey, randomBytes, randomInt, timingSafeEqual, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const VIDA_RETO = 2 * 60_000, VIDA_CODIGO = 10 * 60_000, INTENTOS_CODIGO = 5;
// Tope global de fallos con códigos (todos los códigos juntos): sin él, pedir códigos nuevos sin fin deja probar sin límite.
export const FALLOS_HORA = 10;
// Código de emparejar: 10 caracteres sin los que se confunden al leer (ni 0/O, ni 1/I/L). 31^10 ≈ 8·10^14 combinaciones.
export const LETRAS_CODIGO = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', LARGO_CODIGO = 10;
const limpioCodigo = (t) => String(t ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');  // se puede escribir en minúsculas, con guion o con espacios

// Dónde se enseña el código cuando la app corre como servicio: en un fichero que solo lee el dueño (600), NO en el registro.
// En el registro queda solo una pista (dónde mirar y los 2 primeros caracteres), que no sirve para emparejar.
// Si la app se arrancó a mano en una Terminal, el código sale ahí, a la vista de quien está delante del Mac.
export function alCodigoEnFichero(fichero, { decir = console.log, enTerminal = !!process.stdout.isTTY, ahora = Date.now } = {}) {
  return (texto) => {
    mkdirSync(dirname(fichero), { recursive: true, mode: 0o700 });
    writeFileSync(fichero, `${texto}\nVale hasta las ${new Date(ahora() + VIDA_CODIGO).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })} y para una sola vez.\n`, { mode: 0o600 });
    chmodSync(fichero, 0o600);  // por si el fichero ya existía con otros permisos
    decir(enTerminal ? `\n  Código para activar Face ID / Touch ID: ${texto}  (vale 10 minutos)\n`
      : `Código nuevo para activar Face ID / Touch ID. Empieza por ${texto.slice(0, 2)}… Está entero en ${fichero} (vale 10 minutos).`);
  };
}
const b = (s) => Buffer.from(typeof s === 'string' ? s : '', 'base64url');
const sha = (x) => createHash('sha256').update(x).digest();
export const huella = (x) => createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('base64url');
// Lo que firma el móvil al contestar: sha256(reto + salto de línea + respuesta), en base64url. Igual en publico/app.js.
export const mezcla = (reto, texto) => createHash('sha256').update(`${reto}\n${texto}`, 'utf8').digest('base64url');
export const no = (codigo, msg) => Object.assign(new Error(msg), { codigo });
// Nombre de la persona que crea la llave: texto simple, sin saltos ni signos raros de control, 40 caracteres como mucho.
export const PERSONA_MAX = 40, PERSONA_POR_DEFECTO = 'Tu Puente';
export const limpiaPersona = (t) => (typeof t === 'string' ? t.replace(/[\p{C}\u2028\u2029<>]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, PERSONA_MAX).trim() : '');

// CBOR mínimo: enteros, bytes, texto, listas y mapas (lo que traen attestationObject y la clave COSE). Devuelve [valor, siguiente].
export function cbor(buf, i = 0) {
  if (i >= buf.length) throw new Error('cbor corto');
  const ini = buf[i], tipo = ini >> 5, info = ini & 31;
  let n, p = i + 1;
  if (info < 24) n = info;
  else if (info === 24) { n = buf[p]; p += 1; }
  else if (info === 25) { n = buf.readUInt16BE(p); p += 2; }
  else if (info === 26) { n = buf.readUInt32BE(p); p += 4; }
  else throw new Error('cbor no admitido');
  if (tipo === 0) return [n, p];
  if (tipo === 1) return [-1 - n, p];
  if (tipo === 2 || tipo === 3) {
    if (p + n > buf.length) throw new Error('cbor corto');
    const t = buf.subarray(p, p + n); return [tipo === 2 ? Buffer.from(t) : t.toString('utf8'), p + n];
  }
  if (tipo === 4) { const a = []; for (let k = 0; k < n; k++) { let v; [v, p] = cbor(buf, p); a.push(v); } return [a, p]; }
  if (tipo === 5) { const m = new Map(); for (let k = 0; k < n; k++) { let c, v; [c, p] = cbor(buf, p); [v, p] = cbor(buf, p); m.set(c, v); } return [m, p]; }
  throw new Error('cbor no admitido');
}

const hostDe = (origen) => { try { return new URL(origen).hostname; } catch { return ''; } };

function leerCliente(b64) {
  let c;
  try { c = JSON.parse(b(b64).toString('utf8')); } catch {}
  if (!c || typeof c !== 'object' || typeof c.challenge !== 'string') throw no(400, 'clientDataJSON mal formado');
  return c;
}

function banderas(ad, rpId) {
  if (ad.length < 37 || !ad.subarray(0, 32).equals(sha(rpId))) throw no(403, 'rpId equivocado');
  if (!(ad[32] & 0x01)) throw no(403, 'Falta la presencia del usuario');
  if (!(ad[32] & 0x04)) throw no(403, 'Falta Face ID o Touch ID (verificación del usuario)');
  return { flags: ad[32], contador: ad.readUInt32BE(33) };
}

// COSE EC2 P-256 (kty 2, alg -7, crv 1) → SPKI DER.
function coseASpki(m) {
  if (!(m instanceof Map) || m.get(1) !== 2 || m.get(3) !== -7 || m.get(-1) !== 1) throw no(400, 'Solo se admite ES256 (P-256)');
  const x = m.get(-2), y = m.get(-3);
  if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw no(400, 'Clave mal formada');
  return createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') }, format: 'jwk' }).export({ type: 'spki', format: 'der' });
}

// fichero: dónde se guardan las llaves públicas. origenes: los orígenes válidos (http://localhost:8790, https://tu-mac.tu-red:8443).
// persona: nombre por defecto de quien crea la llave si la app no manda otro (si tampoco hay, «Tu Puente»).
// alCodigo(texto): cómo se enseña el código de emparejamiento (por defecto, en la Terminal; el servidor usa alCodigoEnFichero). Nunca se manda a la app.
export function crearLlaves({ fichero, origenes, persona: personaBase = '', ahora = Date.now, anotar = () => {}, alCodigo = (t) => console.log(`\n  Código para activar Face ID / Touch ID: ${t}  (vale 10 minutos)\n`) }) {
  const retos = new Map();  // reto → { para, huella, caduca }
  let codigo = null;  // { hash, caduca, intentos }
  let fallos = [];    // horas de los códigos fallados en la última hora

  const leer = () => { try { return JSON.parse(readFileSync(fichero, 'utf8')).llaves ?? []; } catch { return []; } };
  const guardar = (llaves) => {
    mkdirSync(dirname(fichero), { recursive: true, mode: 0o700 });
    writeFileSync(`${fichero}.tmp`, JSON.stringify({ llaves }, null, 1) + '\n', { mode: 0o600 });
    renameSync(`${fichero}.tmp`, fichero);
  };

  function origenValido(c, tipo) {
    if (c.type !== tipo) throw no(403, 'Tipo de firma equivocado');
    if (!origenes.includes(c.origin) || c.crossOrigin === true) throw no(403, 'Origen equivocado');
    return hostDe(c.origin);
  }

  function gastar(reto, para) {
    const fila = retos.get(reto);
    retos.delete(reto);
    if (!fila || fila.para !== para) throw no(403, 'Ese reto no vale para esto');
    if (fila.caduca <= ahora()) throw no(403, 'Ha pasado mucho rato. Vuelve a tocar el botón.');
    return fila;
  }

  function forma(x, campos, falta) {
    if (!x || typeof x !== 'object' || !campos.every((k) => typeof x[k] === 'string' && x[k])) throw no(400, falta);
    return leerCliente(x.clientDataJSON);
  }

  function verificarAsercion(a, reto) {
    const c = forma(a, ['id', 'clientDataJSON', 'authenticatorData', 'signature'], 'Falta la firma de Face ID');
    const llaves = leer();
    const pk = llaves.find((l) => l.id === a.id);
    if (!pk) throw no(403, 'Esa llave no está puesta en Puente');
    if (c.challenge !== reto) throw no(403, 'El reto no coincide');
    const rpId = origenValido(c, 'webauthn.get');
    if (pk.rpId && pk.rpId !== rpId) throw no(403, 'Esa llave es de otra dirección');
    const ad = b(a.authenticatorData);
    const { contador } = banderas(ad, rpId);
    const clave = createPublicKey({ key: b(pk.clave), format: 'der', type: 'spki' });
    let vale = false;
    try { vale = verify('sha256', Buffer.concat([ad, sha(b(a.clientDataJSON))]), clave, b(a.signature)); } catch {}
    if (!vale) throw no(403, 'La firma no es válida');
    // Las llaves de iCloud mandan siempre 0. Si alguna vez sube, tiene que seguir subiendo (si no, es una llave copiada).
    if ((contador !== 0 || pk.contador !== 0) && contador <= pk.contador) throw no(403, 'El contador no avanza');
    pk.contador = contador; pk.uso = new Date(ahora()).toISOString();
    guardar(llaves);
    return pk.id;
  }

  // anotar(): deja en el registro cada intento (nunca el código), para saber después por qué falló.
  function gastarCodigo(texto) {
    fallos = fallos.filter((t) => t > ahora() - 3_600_000);
    if (fallos.length >= FALLOS_HORA) {
      codigo = null;
      const min = Math.max(1, Math.ceil((fallos[0] + 3_600_000 - ahora()) / 60_000));
      anotar(`Código de emparejar: bloqueado por ${fallos.length} fallos en una hora (faltan ${min} min)`);
      throw no(429, `Demasiados intentos. Espera ${min} minuto${min === 1 ? '' : 's'}.`);
    }
    const c = codigo;
    if (!c || c.caduca <= ahora()) { codigo = null; anotar('Código de emparejar: no hay ninguno vigente (caducado o ya usado)'); throw no(403, 'Ese código ya no vale. Pide otro.'); }
    if (!timingSafeEqual(sha(limpioCodigo(texto)), c.hash)) {
      fallos.push(ahora());
      if (++c.intentos >= INTENTOS_CODIGO) codigo = null;
      anotar(`Código de emparejar: no coincide (intento ${c.intentos} de ${INTENTOS_CODIGO}; ${limpioCodigo(texto).length} caracteres)`);
      throw no(403, codigo ? 'El código no es ese. Míralo otra vez en el Mac.' : 'Demasiados intentos con ese código. Pide otro.');
    }
    anotar('Código de emparejar: correcto');
    codigo = null;
  }

  const api = {
    cuantas: () => leer().length,
    ids: () => leer().map((l) => l.id),
    origenes,

    // Reto para firmar algo concreto. «huella» ata la firma al contenido: si el encargo cambia, la firma ya no vale.
    reto(para, huellaContenido = null) {
      for (const [r, f] of retos) if (f.caduca <= ahora()) retos.delete(r);
      const reto = randomBytes(32).toString('base64url');
      retos.set(reto, { para, huella: huellaContenido, caduca: ahora() + VIDA_RETO });
      return { reto, permitidas: api.ids() };
    },

    // Comprueba la firma y gasta el reto. Devuelve { huella, llave }.
    // Con { reto, esperado }: el móvil no firma el reto tal cual, sino su mezcla con lo que escribiste (esperado = sha256(reto + texto)).
    // Así la respuesta queda atada a la firma sin pedir nada al Mac en el momento del toque (Safari solo pide Face ID cerca del toque).
    comprobar(asercion, para, { reto, esperado } = {}) {
      const c = forma(asercion, ['id', 'clientDataJSON', 'authenticatorData', 'signature'], 'Falta la firma de Face ID');
      const fila = gastar(reto ?? c.challenge, para);
      return { huella: fila.huella, llave: verificarAsercion(asercion, reto ? esperado : c.challenge) };
    },

    // Empezar a poner una llave. Primera llave (o «con código»): sale un código en la Terminal.
    opcionesRegistro({ conCodigo = false, persona } = {}) {
      const hay = api.cuantas() > 0;
      const pideCodigo = !hay || conCodigo;
      // Con un código aún vigente no se crea otro: si la app se recarga y se vuelve a pulsar «Activar», el que ya leíste sigue valiendo.
      if (pideCodigo && !(codigo && codigo.caduca > ahora())) {
        const texto = Array.from({ length: LARGO_CODIGO }, () => LETRAS_CODIGO[randomInt(LETRAS_CODIGO.length)]).join('');
        codigo = { hash: sha(texto), caduca: ahora() + VIDA_CODIGO, intentos: 0 };
        alCodigo(`${texto.slice(0, 5)}-${texto.slice(5)}`);  // el guion solo ayuda a leerlo; no cuenta
      }
      const { reto } = api.reto('registro');
      // Cada registro es una persona nueva: id aleatorio de 16 bytes (nunca el mismo), y su nombre se guarda con la llave.
      const quien = limpiaPersona(persona) || limpiaPersona(personaBase) || PERSONA_POR_DEFECTO;
      retos.get(reto).persona = quien;
      return { reto, rp: { name: 'Puente' }, user: { id: randomBytes(16).toString('base64url'), name: quien, displayName: quien },
        excluir: api.ids(), hace_falta_codigo: pideCodigo, hace_falta_asercion: hay && !pideCodigo };
    },

    registrar(credencial, { asercion, codigo: dado } = {}) {
      const c = forma(credencial, ['id', 'clientDataJSON', 'attestationObject'], 'Falta la llave');
      const hay = api.cuantas() > 0;
      if (typeof dado === 'string' && dado) gastarCodigo(dado);
      else if (!hay) throw no(403, 'Falta el código que sale en el Mac');
      else if (!asercion) throw no(403, 'Para poner otra llave hace falta Face ID con una que ya esté puesta, o un código del Mac');
      const reto = c.challenge;
      const registro = gastar(reto, 'registro');
      if (!(typeof dado === 'string' && dado)) verificarAsercion(asercion, reto);
      const rpId = origenValido(c, 'webauthn.create');
      let att;
      try { [att] = cbor(b(credencial.attestationObject)); } catch { throw no(400, 'attestationObject mal formado'); }
      const ad = att instanceof Map ? att.get('authData') : null;
      if (!Buffer.isBuffer(ad)) throw no(400, 'attestationObject sin authData');
      const { flags } = banderas(ad, rpId);
      if (!(flags & 0x40) || ad.length < 55) throw no(400, 'Falta la clave en el registro');
      const largo = ad.readUInt16BE(53), id = ad.subarray(55, 55 + largo);
      if (id.length !== largo || largo < 16 || id.toString('base64url') !== credencial.id) throw no(400, 'El id de la llave no coincide');
      let cose;
      try { [cose] = cbor(ad, 55 + largo); } catch { throw no(400, 'Clave mal formada'); }
      const spki = coseASpki(cose);
      const llaves = leer();
      if (llaves.some((l) => l.id === credencial.id)) throw no(409, 'Esa llave ya está puesta');
      llaves.push({ id: credencial.id, clave: spki.toString('base64url'), contador: ad.readUInt32BE(33), rpId, persona: registro.persona || PERSONA_POR_DEFECTO, alta: new Date(ahora()).toISOString() });
      guardar(llaves);
      return { id: credencial.id, total: llaves.length };
    },

    existe: () => existsSync(fichero),
  };
  return api;
}
