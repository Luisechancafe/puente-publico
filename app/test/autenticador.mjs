// Autenticador de mentira para las pruebas: hace lo mismo que Face ID / Touch ID (llave P-256, firma ES256), sin aparato.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const sha = (x) => createHash('sha256').update(x).digest();
const b64 = (b) => Buffer.from(b).toString('base64url');

// CBOR mínimo para escribir: enteros, bytes, texto y mapas.
function cabecera(tipo, n) {
  if (n < 24) return Buffer.from([(tipo << 5) | n]);
  if (n < 256) return Buffer.from([(tipo << 5) | 24, n]);
  const b = Buffer.alloc(3); b[0] = (tipo << 5) | 25; b.writeUInt16BE(n, 1); return b;
}
export function cborEscribir(v) {
  if (typeof v === 'number') return v >= 0 ? cabecera(0, v) : cabecera(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([cabecera(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([cabecera(3, b.length), b]); }
  if (v instanceof Map) return Buffer.concat([cabecera(5, v.size), ...[...v].flatMap(([k, x]) => [cborEscribir(k), cborEscribir(x)])]);
  throw new Error('tipo no admitido');
}

export function crearAutenticador({ origen, contador = 0, uv = true }) {
  const rpId = new URL(origen).hostname;
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = randomBytes(16);
  let cuenta = contador;
  const banderas = (extra = 0) => 0x01 | (uv ? 0x04 : 0) | extra;
  const cuentaBuf = () => { const b = Buffer.alloc(4); b.writeUInt32BE(cuenta); return b; };

  return {
    id: b64(id),
    crear(reto, { origenDado = origen } = {}) {
      const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]);
      const largo = Buffer.alloc(2); largo.writeUInt16BE(id.length);
      const authData = Buffer.concat([sha(rpId), Buffer.from([banderas(0x40)]), cuentaBuf(), Buffer.alloc(16), largo, id, cborEscribir(cose)]);
      const att = cborEscribir(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
      const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: reto, origin: origenDado }));
      return { id: b64(id), clientDataJSON: b64(clientData), attestationObject: b64(att) };
    },
    firmar(reto, { origenDado = origen, subir = 0 } = {}) {
      cuenta += subir;
      const authData = Buffer.concat([sha(rpId), Buffer.from([banderas()]), cuentaBuf()]);
      const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: reto, origin: origenDado }));
      const firma = sign('sha256', Buffer.concat([authData, sha(clientData)]), privateKey);
      return { id: b64(id), clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(firma) };
    },
  };
}
