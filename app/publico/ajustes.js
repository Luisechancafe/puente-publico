// Ajustes: tema claro/oscuro, nombre e imagen del asistente, avisos en el móvil, candado y botones de acciones fijas (con la cara).
import { $, LLAVE, api, bin, boton, conLaCara, el, fallo, miLlave, svg, tarjetaLlave, tostada } from './base.js';

// ---------- Tema ----------
const TEMAS = [['oscuro', 'Oscuro'], ['claro', 'Claro'], ['sistema', 'Automático']];
export const temaElegido = () => localStorage.getItem('puente-tema') ?? 'oscuro';
let escucha = null;
export function aplicarTema(v = temaElegido()) {
  const claro = v === 'claro' || (v === 'sistema' && matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.tema = claro ? 'claro' : 'oscuro';
  $('meta[name="theme-color"]').content = claro ? '#FAF7F2' : '#0E0E0F';
  if (!escucha) { escucha = matchMedia('(prefers-color-scheme: light)'); escucha.addEventListener('change', () => { if (temaElegido() === 'sistema') aplicarTema(); }); }
}

// ---------- El asistente: nombre e imagen (en este aparato; por defecto, Puente sin imagen) ----------
const COLORES = ['#D97757', '#7FB685', '#6FA8DC', '#C18AD6', '#E2B54A'];
export function asistente() {
  let a = {}; try { a = JSON.parse(localStorage.getItem('puente-asistente') ?? '{}'); } catch {}
  return { nombre: typeof a.nombre === 'string' && a.nombre.trim() ? a.nombre.trim().slice(0, 24) : 'Puente', imagen: typeof a.imagen === 'string' && a.imagen.startsWith('data:image/') ? a.imagen : null };
}
const guardarAsistente = (a) => { localStorage.setItem('puente-asistente', JSON.stringify(a)); };
const inicialDe = (nombre, color) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${color}"/><text x="32" y="43" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="32" font-weight="700" text-anchor="middle" fill="#0E0E0F">${nombre.trim().charAt(0).toUpperCase().replace(/[<>&"]/g, '') || 'P'}</text></svg>`)}`;
async function reducirFoto(archivo) {
  if (!/^image\//.test(archivo.type) || archivo.size > 12_000_000) throw new Error('Elige una foto de menos de 12 MB.');
  const bmp = await createImageBitmap(archivo), lado = Math.min(bmp.width, bmp.height), c = document.createElement('canvas');
  c.width = c.height = 256;
  c.getContext('2d').drawImage(bmp, (bmp.width - lado) / 2, (bmp.height - lado) / 2, lado, lado, 0, 0, 256, 256);
  return c.toDataURL('image/jpeg', 0.85);
}

// ---------- Avisos en el móvil ----------
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const iOS = () => /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
async function suscripcion() { try { return await (await navigator.serviceWorker.ready).pushManager.getSubscription(); } catch { return null; } }
async function activarAvisos() {
  if (await Notification.requestPermission() !== 'granted') throw new Error('No has dado permiso. Puedes cambiarlo en los ajustes del aparato.');
  const reg = await navigator.serviceWorker.ready, { publica } = await api('/api/push/clave');
  const sub = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bin(publica) });
  // Apuntar este aparato pide la cara. Si no sale a la primera, queda «a medias» y el botón sigue ahí para acabar.
  localStorage.setItem('puente-avisos-a-medias', '1');
  await api('/api/push/alta', { suscripcion: sub.toJSON(), asercion: await conLaCara({ accion: 'push', endpoint: sub.endpoint }) });
  localStorage.removeItem('puente-avisos-a-medias');
}
async function apagarAvisos() { const s = await suscripcion(); if (s) { await api('/api/push/baja', { endpoint: s.endpoint }).catch(() => {}); await s.unsubscribe(); } }

function bloqueAvisos(datos) {
  const caja = el('section', { class: 'tarjeta ajuste' });
  const pintar = async () => {
    const msg = el('p', { class: 'meta', role: 'status' });
    const cuerpo = [el('h2', { class: 'seccion' }, 'Avisos en este aparato'), el('p', {}, 'Te aviso en la pantalla cuando algo espera tu permiso o algo falla. Un toque en el aviso abre Puente justo ahí.')];
    if (!datos.avisosMovil) cuerpo.push(el('p', { class: 'meta' }, 'Este Mac todavía no tiene los avisos puestos.'));
    else if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) || (iOS() && !standalone()))
      cuerpo.push(el('p', { class: 'meta' }, iOS() ? 'En iPhone y iPad, primero añade Puente a la pantalla de inicio: toca Compartir y luego «Añadir a pantalla de inicio». Después ábrelo desde ahí.' : 'Este navegador no puede recibir avisos.'));
    else if ((await suscripcion()) && Notification.permission === 'granted' && !localStorage.getItem('puente-avisos-a-medias'))
      cuerpo.push(el('p', { class: 'meta' }, '✔ Activados en este aparato.'), boton('Apagar los avisos', 'secundario ancho', async () => { await apagarAvisos(); pintar(); }));
    else cuerpo.push(boton('Activar avisos', 'principal ancho', async (e) => {
      const b = e.currentTarget; b.disabled = true;
      if (!datos.llaves || !miLlave()) { msg.textContent = `Primero activa ${LLAVE} en este aparato (más abajo). Después vuelve a tocar «Activar avisos».`; b.disabled = false; return; }
      try { await activarAvisos(); tostada('Avisos activados.'); pintar(); } catch (ex) { msg.textContent = ex.texto || ex.name === 'NotAllowedError' ? fallo(ex, 'Toca «Activar avisos» otra vez.') : ex.message; b.disabled = false; }
    }));
    caja.replaceChildren(...cuerpo, msg);
  };
  pintar();
  return caja;
}

// ---------- Candado ----------
const MODOS = [
  ['total', 'Todo con tu permiso', 'Cada tarea espera tu sí antes de empezar. Es lo más seguro.'],
  ['accion', 'Solo lo importante', 'Las tareas empiezan solas. Publicar, borrar, claves o dinero esperan tu sí, una vez por cada acción.'],
  ['apagado', 'Sin candado', 'Nada espera tu sí, salvo lo que nunca se hace solo (como forzar o borrarlo todo). Úsalo solo un rato.'],
];
function bloqueCandado(datos, alCambiar) {
  const caja = el('section', { class: 'tarjeta ajuste' }), msg = el('p', { class: 'error', role: 'alert' });
  let actual = null, texto = 'Mirando cómo está…';
  const opciones = el('div', { class: 'opciones', role: 'radiogroup', 'aria-label': 'Candado' });
  const pintarOpciones = () => opciones.replaceChildren(...MODOS.map(([modo, titulo, que]) => el('button', { type: 'button', class: 'opcion', role: 'radio', 'aria-checked': String(actual === modo), onclick: () => cambiar(modo) },
    el('b', {}, actual === modo ? svg('bien') : null, titulo), el('span', {}, que))));
  async function cambiar(modo) {
    msg.textContent = '';
    if (modo === actual) return;
    if (!datos.llaves || !miLlave()) { caja.replaceChildren(tarjetaLlave(alCambiar)); return; }
    try {
      const asercion = await conLaCara({ accion: 'candado', modo });
      const r = await api('/api/candado', { modo, asercion });
      actual = r.modo; tostada('Candado cambiado.'); pintarOpciones();
    } catch (ex) { msg.textContent = fallo(ex, 'Vuelve a elegirlo.'); }
  }
  const nota = el('p', { class: 'meta', role: 'status' }, texto);
  caja.append(el('h2', { class: 'seccion' }, 'Candado'),
    el('p', {}, `El candado decide qué tareas esperan tu permiso. Para cambiarlo te pido ${LLAVE}.`), nota, opciones, msg);
  pintarOpciones();
  api('/api/candado').then((c) => { actual = c.modo; nota.textContent = c.modo ? '' : 'Puente no ha dicho cuál está puesto.'; pintarOpciones(); })
    .catch((ex) => { nota.textContent = ex.texto ?? 'No he podido ver cómo está.'; opciones.hidden = true; });
  return caja;
}

// ---------- Acciones fijas (con la cara) ----------
function bloqueAcciones(datos, refrescar, alCambiar) {
  const msg = el('p', { class: 'meta', role: 'status' });
  async function hacer(id, quiere, listo) {
    msg.textContent = '';
    if (!datos.llaves || !miLlave()) { msg.replaceWith(tarjetaLlave(alCambiar)); return; }
    if (quiere && !confirm(quiere)) return;
    try { const asercion = await conLaCara({ accion: 'fija', id }); await api('/api/accion', { id, asercion }); listo(); } catch (ex) { msg.textContent = fallo(ex, 'Vuelve a tocar el botón.'); }
  }
  const b = (texto, id, quiere, listo, ayuda) => [boton([svg('faceid'), texto], 'secundario ancho', () => hacer(id, quiere, listo)), el('p', { class: 'meta' }, ayuda)];
  const recarga = b('Actualizar la lista de tareas', 'refrescar', null, () => { tostada('Lista actualizada.'); refrescar(); }, `Vuelve a mirar qué tareas hay ahora. Te pido ${LLAVE}.`);
  const reinicio = b('Reiniciar la app', 'reiniciar', null, () => { tostada('Reiniciando… vuelvo en unos segundos.'); setTimeout(() => location.reload(), 5000); }, 'Para cuando algo no responde. Se cierra y se abre sola; no pierdes nada.');
  return el('section', { class: 'tarjeta ajuste' }, el('h2', { class: 'seccion' }, 'Acciones'), recarga, reinicio, msg);
}

// ---------- La pantalla ----------
export function vistaAjustes({ datos, refrescar, repintar, cambiarAsistente }) {
  const a = asistente();
  const fila = (clave, etiqueta) => el('button', { type: 'button', role: 'radio', 'aria-checked': String(temaElegido() === clave), onclick: () => { localStorage.setItem('puente-tema', clave); aplicarTema(); repintar(); } }, etiqueta);
  const nombre = el('input', { id: 'nombre-asistente', type: 'text', maxlength: 24, value: a.nombre === 'Puente' && !localStorage.getItem('puente-asistente') ? '' : a.nombre, placeholder: 'Puente', autocomplete: 'off' });
  const guardarNombre = () => { guardarAsistente({ ...asistente(), nombre: nombre.value.trim() || 'Puente' }); cambiarAsistente(); };
  const foto = el('input', { type: 'file', id: 'foto-asistente', accept: 'image/*', onchange: async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { guardarAsistente({ ...asistente(), imagen: await reducirFoto(f) }); cambiarAsistente(); repintar(); } catch (ex) { tostada(ex.message || 'No he podido usar esa foto.'); }
  } });
  const vista = a.imagen ? el('div', { class: 'avatar' }, el('img', { src: a.imagen, alt: '' })) : null;
  const colores = el('div', { class: 'colores', role: 'group', 'aria-label': 'Elegir un color con tu inicial' }, COLORES.map((c) => el('button', { type: 'button', 'aria-label': `Color ${c}`, 'aria-checked': String(a.imagen === inicialDe(a.nombre, c)), role: 'radio',
    onclick: () => { guardarAsistente({ ...asistente(), imagen: inicialDe(nombre.value.trim() || asistente().nombre, c) }); cambiarAsistente(); repintar(); } }, el('span', { class: 'oculto' }, c))));
  colores.querySelectorAll('button').forEach((b, i) => { b.style.background = COLORES[i]; });  // asignación por CSSOM: la CSP no deja style=""
  return [el('h1', { class: 'titulo' }, 'Ajustes'), el('p', { class: 'subtitulo' }, 'Todo se puede cambiar cuando quieras.'), el('div', { class: 'lista' },
    el('section', { class: 'tarjeta ajuste' }, el('h2', { class: 'seccion' }, 'Cómo se ve'),
      el('div', { class: 'segmentos', role: 'radiogroup', 'aria-label': 'Tema' }, TEMAS.map(([k, t]) => fila(k, t))),
      el('p', { class: 'meta' }, '«Automático» usa el modo claro u oscuro que tenga tu aparato.')),
    el('section', { class: 'tarjeta ajuste' }, el('h2', { class: 'seccion' }, 'Tu asistente'),
      el('div', { class: 'asistente' }, vista, el('div', {}, el('label', { for: 'nombre-asistente' }, 'Su nombre'), nombre)),
      el('div', { class: 'botones' }, boton('Guardar el nombre', 'secundario', guardarNombre),
        boton('Elegir una foto', 'secundario', () => foto.click()), foto),
      el('p', { class: 'meta' }, 'O elige un color con su inicial:'), colores,
      a.imagen || a.nombre !== 'Puente' ? boton('Volver al aspecto de siempre', 'secundario ancho', () => { localStorage.removeItem('puente-asistente'); cambiarAsistente(); repintar(); }) : null,
      el('p', { class: 'meta' }, 'Esto se guarda solo en este aparato.')),
    bloqueAvisos(datos), bloqueCandado(datos, refrescar), bloqueAcciones(datos, refrescar, refrescar),
    !datos.llaves || !miLlave() ? tarjetaLlave(refrescar) : null)];
}
