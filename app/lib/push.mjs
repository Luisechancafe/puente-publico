// Avisos en el móvil (Web Push) sin dependencias: VAPID (RFC 8292) + cifrado aes128gcm (RFC 8291) con node:crypto.
// Las claves VAPID se generan aquí, en el Mac donde corre la app, y viven en <centro>/app/push.json (permisos 600). Nunca en git.
import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const b64u = (b) => Buffer.from(b).toString('base64url');
function hkdf(sal, ikm, info, n) {
  const prk = createHmac('sha256', sal).update(ikm).digest();
  return createHmac('sha256', prk).update(info).update(Buffer.from([1])).digest().subarray(0, n);
}

export function cifrar(clavePub, auth, texto) {
  const ua = Buffer.from(clavePub, 'base64url'), secreto = Buffer.from(auth, 'base64url');
  const yo = createECDH('prime256v1');
  const miPub = yo.generateKeys();
  const compartido = yo.computeSecret(ua);
  const sal = randomBytes(16);
  const ikm = hkdf(secreto, compartido, Buffer.concat([Buffer.from('WebPush: info\0'), ua, miPub]), 32);
  const cek = hkdf(sal, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(sal, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = createCipheriv('aes-128-gcm', cek, nonce);
  const datos = Buffer.concat([c.update(Buffer.concat([Buffer.from(texto), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([sal, rs, Buffer.from([miPub.length]), miPub, datos]);
}

export function firmaVapid(endpoint, claves, sub, ahora = Date.now()) {
  const cab = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const cuerpo = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(ahora / 1000) + 12 * 3600, sub }));
  const pub = Buffer.from(claves.publica, 'base64url');
  const privada = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: claves.privada, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) } });
  const f = sign('sha256', Buffer.from(`${cab}.${cuerpo}`), { key: privada, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${cab}.${cuerpo}.${b64u(f)}, k=${claves.publica}`;
}

// Solo los servicios de push de verdad: lo que llega del móvil decide a qué dirección habla el Mac.
const SERVICIOS = /^https:\/\/([\w.-]+\.)?(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)\//;
export const endpointValido = (e, extra = process.env.PUENTE_APP_PUSH_PRUEBAS) => typeof e === 'string' && (SERVICIOS.test(e) || (!!extra && e.startsWith(extra)));
// La ruta que abre un toque en el aviso: solo dentro de la app (#/…), nunca una dirección de fuera.
export const rutaValida = (r) => (typeof r === 'string' && /^#\/[\w\-./%]{0,200}$/.test(r) ? r : '#/hoy');

export const MAX_APARATOS = 20;
// Secreto para pedir avisos desde otro proceso del Mac (POST /api/avisar): <centro>/app/avisar.secreto, permisos 600. Se crea si falta.
// Quien no puede leer ese fichero (una sesión enjaulada, otro aparato de la red) no puede mandar avisos falsos.
export function secretoAvisar(centro) {
  const f = join(centro, 'app', 'avisar.secreto');
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  try { writeFileSync(f, randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  chmodSync(f, 0o600);
  const s = readFileSync(f, 'utf8').trim();
  if (s.length < 32) throw new Error('El secreto de avisos está roto: mueve app/avisar.secreto a otra carpeta y se crea otro.');
  return s;
}

export class Push {
  constructor(fichero, sub = 'mailto:puente@localhost', registrar = () => {}) {
    this.f = fichero; this.sub = sub; this.log = registrar;
    try { this.est = existsSync(fichero) ? JSON.parse(readFileSync(fichero, 'utf8')) : {}; } catch { this.est = {}; }
    if (!this.est.claves) {
      let e;
      do { e = createECDH('prime256v1'); e.generateKeys(); } while (e.getPrivateKey().length !== 32);  // sin relleno: si no, 1 de cada 256 saldría corta
      this.est.claves = { publica: b64u(e.getPublicKey()), privada: b64u(e.getPrivateKey()) };
    }
    this.est.altas ||= [];
    this.guardar();
  }
  guardar() {
    mkdirSync(dirname(this.f), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.f}.tmp`, JSON.stringify(this.est), { mode: 0o600 });
    renameSync(`${this.f}.tmp`, this.f);
  }
  get publica() { return this.est.claves.publica; }
  cuantos() { return this.est.altas.length; }
  alta(s) {
    if (!endpointValido(s?.endpoint) || !s?.keys?.p256dh || !s?.keys?.auth) throw Object.assign(new Error('Ese móvil no me ha dado una dirección de avisos válida.'), { codigo: 400 });
    const otros = this.est.altas.filter((a) => a.endpoint !== s.endpoint);
    // Lleno: se rechaza el nuevo. Nunca se echa a uno que ya estaba (así nadie puede vaciar la lista apuntando aparatos).
    if (otros.length >= MAX_APARATOS) throw Object.assign(new Error(`Ya hay ${MAX_APARATOS} aparatos con avisos. Apaga los avisos en uno que no uses y prueba otra vez.`), { codigo: 409 });
    this.est.altas = [...otros, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }];
    this.guardar();
  }
  baja(endpoint) { this.est.altas = this.est.altas.filter((a) => a.endpoint !== endpoint); this.guardar(); }
  // Manda un aviso a todos los aparatos apuntados. Devuelve { enviados, fallidos }. Quita los que Apple/Google dicen que ya no existen.
  async avisar({ titulo, texto, ruta }) {
    const aviso = JSON.stringify({ titulo: String(titulo ?? 'Puente').slice(0, 80), texto: String(texto ?? '').slice(0, 200), abrir: rutaValida(ruta) });
    const r = await Promise.all(this.est.altas.map(async (a) => {
      try {
        const res = await fetch(a.endpoint, { method: 'POST', body: cifrar(a.keys.p256dh, a.keys.auth, aviso), signal: AbortSignal.timeout(15_000),
          headers: { Authorization: firmaVapid(a.endpoint, this.est.claves, this.sub), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '3600', Urgency: 'normal' } });
        return { a, codigo: res.status };
      } catch { return { a, codigo: 0 }; }
    }));
    const caducadas = r.filter((x) => x.codigo === 404 || x.codigo === 410).map((x) => x.a.endpoint);
    if (caducadas.length) { this.est.altas = this.est.altas.filter((a) => !caducadas.includes(a.endpoint)); this.guardar(); }
    const enviados = r.filter((x) => x.codigo >= 200 && x.codigo < 300).length;
    return { enviados, fallidos: r.length - enviados };
  }
}
