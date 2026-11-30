// Piezas comunes de la app: crear elementos, hablar con el Mac, Face ID / Touch ID (WebAuthn), avisos cortos.
export const ESMAC = /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints < 2;
export const LLAVE = ESMAC ? 'Touch ID' : 'Face ID';
// Cada estado lleva icono Y palabra (nunca solo color). Palabras de apps que conoce todo el mundo.
export const PALABRA = { bien: 'Bien', atento: 'Revisar', mal: 'Falla', callada: 'Sin noticias', tuyo: 'Para ti' };
export const ICONO = { bien: 'bien', atento: 'atento', mal: 'mal', callada: 'callada', tuyo: 'tuyo' };
export const $ = (s) => document.querySelector(s);

export function el(tag, props = {}, ...hijos) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k in n && typeof v !== 'string') n[k] = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const h of hijos.flat()) if (h != null && h !== false) n.append(h instanceof Node ? h : String(h));
  return n;
}
export const svg = (nombre, clase) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('aria-hidden', 'true'); if (clase) s.setAttribute('class', clase);
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', `#i-${nombre}`); s.append(u); return s; };
export const estado = (nivel) => el('span', { class: `estado ${nivel}` }, svg(ICONO[nivel] ?? 'tuyo'), PALABRA[nivel] ?? nivel);
export const ejemplo = (x) => (x ? el('span', { class: 'marca-ejemplo', title: 'Dato de ejemplo: aún no hay estado real' }, 'EJEMPLO') : null);
export const boton = (texto, clase, alPulsar, extra = {}) => el('button', { type: 'button', class: clase, onclick: alPulsar, ...extra }, texto);
export const reducido = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function hace(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const m = Math.round((Date.now() - t) / 60_000);
  if (m < 1) return 'ahora mismo';
  if (m < 60) return `hace ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.round(h / 24);
  return d === 1 ? 'ayer' : `hace ${d} días`;
}
export const horaCorta = (iso) => new Date(iso).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });

let tostadaReloj;
export function tostada(texto) {
  const t = $('#tostada');
  t.hidden = true; void t.offsetWidth; t.textContent = texto; t.hidden = false;
  clearTimeout(tostadaReloj); tostadaReloj = setTimeout(() => { t.hidden = true; }, 3500);
}

export const estadoRed = { desdeCache: false };
export async function api(ruta, cuerpo) {
  const r = await fetch(ruta, cuerpo === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo) });
  let j = {};
  try { j = await r.json(); } catch {}
  if (!r.ok) throw Object.assign(new Error(j.error ?? 'No se ha podido.'), { texto: j.error ?? 'No se ha podido. Inténtalo otra vez.', status: r.status });
  if (ruta === '/api/todo') estadoRed.desdeCache = r.headers.get('X-Desde-Cache') === '1';
  return j;
}

// ---------- Face ID / Touch ID (WebAuthn) ----------
export const bin = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export const txt = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const miLlave = () => localStorage.getItem('puente-llave');

export async function firmar(reto, permitidas) {
  const c = await navigator.credentials.get({ publicKey: { challenge: bin(reto), rpId: location.hostname, userVerification: 'required', timeout: 60_000,
    allowCredentials: permitidas.map((id) => ({ type: 'public-key', id: bin(id), transports: ['internal'] })) } });
  return { id: c.id, clientDataJSON: txt(c.response.clientDataJSON), authenticatorData: txt(c.response.authenticatorData), signature: txt(c.response.signature) };
}
// Lo que firma el móvil al contestar: sha256(reto + "\n" + respuesta). Igual que mezcla() en lib/webauthn.mjs.
export async function mezcla(reto, texto) {
  return txt(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${reto}\n${texto}`)));
}
export const fallo = (ex, otraVez) => (ex.name === 'NotAllowedError' ? `No has confirmado con ${LLAVE}. ${otraVez}` : `${ex.texto ?? 'No se ha podido.'} ${ex.texto ? '' : otraVez}`.trim());

// Pide la cara para algo concreto: pide el reto (cuerpoReto) y devuelve la firma. Quien llama manda luego la acción con esa firma.
export async function conLaCara(cuerpoReto) {
  const r = await api('/api/reto', cuerpoReto);
  return firmar(r.reto, r.permitidas);
}

// Tarjeta para poner la llave en ESTE aparato. Pide el código de 10 letras y números que sale en el Mac (sin letras que se confundan).
export function tarjetaLlave(alTerminar) {
  const msg = el('p', { class: 'meta', role: 'status' });
  const codigo = el('input', { id: 'codigo', type: 'text', autocomplete: 'off', autocapitalize: 'characters', autocorrect: 'off', spellcheck: false, maxlength: '12', class: 'codigo-campo' });
  let opciones = null;
  const caja = el('div', { hidden: true },
    el('label', { for: 'codigo' }, 'Escribe el código de 10 letras y números que sale en el Mac'), codigo,
    boton('Seguir', 'principal ancho', () => crear()));
  const empezar = boton(`Activar ${LLAVE}`, 'principal ancho', async () => {
    if (!window.PublicKeyCredential) { msg.textContent = 'Este navegador no deja usar Face ID en webs. Abre Puente desde la pantalla de inicio.'; return; }
    try { opciones = await api('/api/llaves/empezar', { conCodigo: true }); } catch (ex) { msg.textContent = ex.texto; return; }
    empezar.hidden = true; caja.hidden = false; codigo.value = ''; codigo.focus();
    msg.textContent = 'Hay que estar delante del Mac donde corre Puente. El código está en el fichero «codigo-emparejar.txt» de la carpeta de Puente (~/.puente-app/app). Da igual mayúsculas o minúsculas.';
  });
  async function crear() {
    const c6 = codigo.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c6.length !== 10) { msg.textContent = 'El código tiene 10 letras y números.'; return; }
    try {
      const c = await navigator.credentials.create({ publicKey: {
        challenge: bin(opciones.reto), rp: { id: location.hostname, name: opciones.rp.name }, user: { ...opciones.user, id: bin(opciones.user.id) },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }], attestation: 'none', timeout: 60_000,
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
        excludeCredentials: opciones.excluir.map((id) => ({ type: 'public-key', id: bin(id) })) } });
      await api('/api/llaves/poner', { credencial: { id: c.id, clientDataJSON: txt(c.response.clientDataJSON), attestationObject: txt(c.response.attestationObject) }, codigo: c6 });
      localStorage.setItem('puente-llave', c.id);
      tostada(`${LLAVE} activado.`);
      alTerminar();
    } catch (ex) {
      msg.textContent = ex.name === 'NotAllowedError' ? 'No se ha activado. Toca «Seguir» otra vez.' : ex.name === 'InvalidStateError' ? `Este aparato ya tenía ${LLAVE} puesto.` : (ex.texto ?? 'No se ha podido activar.');
      if (/ya no vale|Demasiados|caducado|mucho rato/.test(ex.texto ?? '')) { caja.hidden = true; empezar.hidden = false; }
    }
  }
  return el('article', { class: 'tarjeta es-tuyo' }, el('span', { class: 'eyebrow' }, 'Una sola vez'),
    el('h3', {}, `Activa ${LLAVE} en este ${ESMAC ? 'Mac' : 'iPhone'}`),
    el('p', { class: 'texto' }, 'Así solo tú puedes decir que sí. Nadie más, aunque tenga el enlace.'), empezar, caja, msg);
}
