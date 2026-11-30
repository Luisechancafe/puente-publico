// Terminal dentro de Puente. Se elige el equipo, se abre con la cara y se cierra sola a los 10 minutos.
// Sin librerías: la salida se limpia de códigos de color y de movimiento del cursor. Programas de pantalla completa (vim, top) no se ven bien: aquí es para pegar órdenes sueltas.
import { LLAVE, api, boton, conLaCara, el, fallo, miLlave, svg, tarjetaLlave } from './base.js';

// Quita secuencias de escape y aplica \r y retroceso como lo haría una línea de terminal.
export function limpiar(t) {
  const s = t.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b[()][A-Z0-9]|\x1b[=>78MDEHc]/g, '');
  let linea = '', fuera = '';
  for (const c of s.replace(/\r\n/g, '\n')) {
    if (c === '\n') { fuera += `${linea}\n`; linea = ''; } else if (c === '\r') linea = ''; else if (c === '\b' || c === '\x7f') linea = linea.slice(0, -1); else if (c >= ' ' || c === '\t') linea += c;
  }
  return fuera + linea;
}

// «9:41», o «menos de 1 min» en el último minuto. Sale de la hora de cierre que manda el Mac.
export function cuentaAtras(caduca, ahora = Date.now()) {
  const s = Math.max(0, Math.ceil((Date.parse(caduca) - ahora) / 1000));
  return s < 60 ? 'menos de 1 min' : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Lo escrito a mano: iOS cambia «--» por «—» y «...» por «…», y eso rompe órdenes como --help; aquí se deshace.
// También cambia una raya larga escrita a propósito: se acepta, porque en una orden de terminal casi nunca se quiere esa raya.
export function normalizar(t) {
  return t.replace(/[\u201C\u201D\u201E]/g, '"').replace(/[\u2018\u2019]/g, "'").replace(/\u2014/g, '--').replace(/\u2026/g, '...');
}

// Parte la salida en lo ya terminado (hasta el último salto de línea) y la última línea sin terminar, que suele ser el prompt («usuario@Mac ~ % »).
export function separar(t) {
  const i = t.lastIndexOf('\n');
  return { hecho: t.slice(0, i + 1), prompt: t.slice(i + 1) };
}

// Qué hacer con un pegado en la línea: 'normal' (se pega en la línea y se envía con «Intro») o 'ejecutar' (varias líneas de verdad, o modo pegar-y-ejecutar armado).
export function decidirPegado(texto, armado) {
  if (armado) return 'ejecutar';
  return /[\r\n]/.test(texto.replace(/[\r\n]+$/, '')) ? 'ejecutar' : 'normal';
}

const RELOJ = { poner: (...a) => setTimeout(...a), quitar: (h) => clearTimeout(h) };
// Estado de «Pegar y ejecutar»: armado (no se pudo leer lo copiado, así que lo siguiente que se pegue en la línea se ejecuta), con su reloj y el «ocupado» contra el doble toque.
export function crearPegado({ ms = 30_000, temporizador = RELOJ, alArmar, alDesarmar } = {}) {
  let armado = false, reloj = null;
  const p = {
    ocupado: false,
    get armado() { return armado; },
    armar() { temporizador.quitar(reloj); armado = true; reloj = temporizador.poner(() => p.desarmar(), ms); alArmar?.(); },
    desarmar() { temporizador.quitar(reloj); const estaba = armado; armado = false; if (estaba) alDesarmar?.(); },
    decidir: (texto) => decidirPegado(texto, armado),
  };
  return p;
}

// Lee lo copiado con tope de tiempo: devuelve el texto, o null si no se pudo (no hay, rechazo o se pasó del tope). Una lectura tardía ya no cuenta.
export function leerConTope(promesa, ms, temporizador = RELOJ) {
  return new Promise((ok) => {
    if (!promesa) { ok(null); return; }
    const h = temporizador.poner(() => ok(null), ms);
    Promise.resolve(promesa).then((t) => { temporizador.quitar(h); ok(typeof t === 'string' ? t : null); }, () => { temporizador.quitar(h); ok(null); });
  });
}

// El toque de «Pegar y ejecutar»: lo que pide el iPhone (leer lo copiado y abrir el teclado) se lanza ya, dentro del toque; después se espera con tope.
// Si no se pudo leer (no existe, falla o se pasa del tope) se arma el modo pegar-y-ejecutar; una lectura tardía no ejecuta nada.
export async function pegarDesdeToque({ leer, enfocar, ejecutar, armar, tope = 8000, temporizador }) {
  let leida = null;
  try { leida = leer?.() ?? null; } catch { leida = null; }
  enfocar();
  const t = await leerConTope(leida, tope, temporizador);
  if (t == null) armar(); else await ejecutar(t);
}

// Alto de la caja con el teclado puesto: lo visible menos un margen, sin pasar de su alto normal (440, el de estilos.css) ni bajar de 140 para que la línea se vea (también en horizontal).
export function altoConTeclado(altoVisible) {
  return Number.isFinite(altoVisible) ? Math.min(440, Math.max(140, Math.floor(altoVisible - 16))) : 140;
}

const MAX_PEGAR = 4000;
const AVISO_PEGAR = 'No puedo leer lo copiado desde aquí. Mantén el dedo en la línea de abajo (o haz clic con el botón derecho) y elige «Pegar»: se ejecuta al momento.';
const TEXTO_AYUDA = 'Aquí mandas órdenes a tu Mac. Toca la zona negra para escribir y toca «Intro» para enviar. «Pegar y ejecutar» manda lo que copiaste directo al Mac. Si prefieres verlo antes, pégalo en la línea y toca «Intro».';
let teclado = null;    // { de, quitar }: qué vista tiene puesto el oyente del teclado (solo puede haber uno)
const CLAVE_AYUDA = 'puente-terminal-ayuda';
let sesion = null;     // { id, equipo, desde, caduca, reloj, cuenta }
let cerrada = null;    // lo último que pasó (equipo, texto y por qué se cerró), para verlo si se vuelve a la pestaña
let elegido = null;    // el Mac marcado en el selector

const ayudaVista = () => { try { return !!localStorage.getItem(CLAVE_AYUDA); } catch { return true; } };
const noPerderTeclado = (b) => { for (const ev of ['pointerdown', 'mousedown']) b.addEventListener(ev, (e) => e.preventDefault()); return b; };

export function vistaTerminal({ datos, refrescar }) {
  const info = datos.terminal ?? { activo: false, equipos: [] };
  const cabeza = [el('h1', { class: 'titulo' }, 'Terminal'), el('p', { class: 'subtitulo' }, 'Manda órdenes a tu Mac, por ejemplo las que te da Claude. Elige primero qué Mac.')];
  if (!info.activo) return [...cabeza, el('p', { class: 'vacio' }, 'El terminal está apagado.'),
    el('p', { class: 'vacio' }, `Para encenderlo, ponte delante del Mac donde corre Puente. Paso 1: en Ajustes, activa ${LLAVE} en este aparato con el código que sale en el Mac. Paso 2: en el Mac, apunta que este aparato puede abrir el terminal.`),
    el('p', { class: 'vacio' }, 'Los pasos, uno a uno, están en el fichero README.md de la carpeta app. Luego solo se abre desde tus aparatos con Tailscale (tu red privada).')];
  elegido = info.equipos.find((e) => e === (sesion?.equipo ?? elegido)) ?? info.equipos[0];
  teclado?.quitar(); teclado = null; document.body.classList.remove('escribiendo');

  const yo = Symbol('vista');  // solo la vista que está en pantalla lee la salida (si no, al cambiar de pestaña habría dos lectores)
  const msg = el('p', { class: 'error', role: 'alert' });             // solo fallos de conexión
  const nota = el('p', { class: 'term-nota', role: 'status' });       // avisos tranquilos, sin rojo
  const estado = el('span', { class: 'term-estado', role: 'status' });
  const hecho = el('div', { class: 'term-hecho', role: 'log', 'aria-live': 'off', tabindex: '0', 'aria-label': 'Lo que dice el Mac' });
  const etiqueta = el('span', { class: 'term-prompt', 'aria-hidden': 'true' }, '%');
  const linea = el('input', { type: 'text', id: 'linea-terminal', autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', 'aria-label': `Escribe una orden para ${elegido}`, enterkeyhint: 'enter' });
  const intro = noPerderTeclado(el('button', { type: 'submit', class: 'principal term-intro' }, 'Intro'));
  const formu = el('form', { class: 'term-linea', onsubmit: (e) => { e.preventDefault(); nota.textContent = ''; pegado.desarmar(); mandar(`${normalizar(linea.value)}\n`); linea.value = ''; } }, etiqueta, linea, intro);
  const pantalla = el('div', { class: 'term-salida',
    onclick: (e) => { if (!sesion || e.target.closest('button, input') || String(getSelection() ?? '')) return; linea.focus(); } }, hecho, formu);
  const teclas = el('div', { class: 'term-teclas' }, ...[['Ctrl+C', '\x03'], ['Tab', '\t'], ['↑', '\x1b[A']].map(([n, d]) => noPerderTeclado(boton(n, 'secundario', () => mandar(d)))));
  const caja = el('div', { class: 'term-caja' }, estado, pantalla, teclas, nota, msg);
  const selector = el('div', { class: 'selector', role: 'radiogroup', 'aria-label': 'En qué Mac' }, info.equipos.map((e) => el('button', { type: 'button', role: 'radio', 'aria-checked': String(e === elegido),
    onclick: () => { if (sesion) return; elegido = e; marcar(); poner(); } }, e)));
  const abrirBoton = boton([svg('faceid'), `Abrir con ${LLAVE}`], 'principal', abrir);
  const pegarBoton = boton('Pegar y ejecutar', 'principal', pegar);
  const cerrarBoton = boton('Cerrar', 'secundario', cerrar);
  const acciones = el('div', { class: 'term-acciones' }, abrirBoton, pegarBoton, cerrarBoton);
  const crearAyuda = () => { const a = el('div', { class: 'term-ayuda', role: 'note' }, el('p', {}, TEXTO_AYUDA),
    boton('Entendido', 'secundario', () => { try { localStorage.setItem(CLAVE_AYUDA, '1'); } catch { /* sin guardar: saldrá otra vez */ } a.remove(); })); return a; };
  const ayuda = ayudaVista() ? null : crearAyuda();
  const comoSeUsa = el('button', { type: 'button', class: 'term-enlace', onclick: () => { if (!document.querySelector('.term-ayuda')) selector.before(crearAyuda()); } }, 'Cómo se usa');
  const pie = el('p', { class: 'term-pie' }, `Para abrir el terminal te pide ${LLAVE}. Solo funciona dentro de tu red privada. Se cierra solo a los 10 minutos, o a los 3 si no lo usas.`);
  const bruto = { t: '' };
  const pegado = crearPegado({ alArmar: () => { nota.textContent = AVISO_PEGAR; }, alDesarmar: () => { if (nota.textContent === AVISO_PEGAR) nota.textContent = ''; } });
  const marcar = () => selector.querySelectorAll('button').forEach((b) => { b.setAttribute('aria-checked', String(b.textContent === elegido)); b.disabled = !!sesion && b.textContent !== elegido; });

  // Pone el texto en pantalla. Con la sesión abierta, la última línea sin terminar (el prompt) va delante de donde se escribe.
  // Baja al final solo si la persona ya estaba cerca de él (o si fuerza), para no quitarle lo que está leyendo.
  function pintar(texto, forzar = false) {
    const cerca = forzar || pantalla.scrollHeight - pantalla.scrollTop - pantalla.clientHeight < 60;
    const { hecho: h, prompt: p } = sesion ? separar(texto) : { hecho: texto, prompt: '' };
    hecho.textContent = h.replace(/\n$/, '');
    etiqueta.textContent = (p.endsWith(' ') ? p.slice(0, -1) : p) || '%';
    if (cerca) pantalla.scrollTop = pantalla.scrollHeight;
  }
  // Pinta la caja según haya sesión, esté recién cerrada o nunca se haya abierto.
  function poner() {
    const abierta = !!sesion;
    abrirBoton.hidden = abierta; pegarBoton.hidden = !abierta; cerrarBoton.hidden = !abierta; teclas.hidden = !abierta; caja.classList.toggle('abierta', abierta);
    marcar(); linea.setAttribute('aria-label', `Escribe una orden para ${sesion?.equipo ?? elegido}`);
    if (abierta) { actualizarCuenta(); return; }
    pegado.desarmar(); nota.textContent = '';
    linea.setAttribute('aria-label', `Escribe una orden para ${elegido}`);
    if (cerrada && cerrada.equipo === elegido) { estado.textContent = cerrada.motivo; estado.classList.add('aviso'); pintar(cerrada.texto, true); return; }
    estado.classList.remove('aviso'); estado.textContent = `Sin conexión con ${elegido}`;
    pintar(`Elige el Mac y toca «Abrir con ${LLAVE}».`, true);
  }
  function actualizarCuenta() {
    if (!sesion) return;
    const q = cuentaAtras(sesion.caduca);
    estado.textContent = `Conectado a ${sesion.equipo} · se cierra en ${q}`;
    estado.classList.toggle('aviso', q === 'menos de 1 min');
  }

  async function abrir() {
    msg.textContent = ''; nota.textContent = '';
    if (!datos.llaves || !miLlave()) { acciones.replaceWith(tarjetaLlave(refrescar)); return; }
    abrirBoton.disabled = true;
    try {
      const asercion = await conLaCara({ accion: 'terminal', equipo: elegido });
      const r = await api('/api/terminal/abrir', { equipo: elegido, asercion });
      sesion = { id: r.id, equipo: elegido, desde: 0, caduca: r.caduca, vista: yo }; bruto.t = ''; cerrada = null;
      poner(); pintar('', true); empezarReloj();
      leer();
    } catch (ex) { msg.textContent = fallo(ex, 'Vuelve a intentarlo.'); }
    abrirBoton.disabled = false;
  }
  function empezarReloj() { clearInterval(sesion.cuenta); sesion.cuenta = setInterval(actualizarCuenta, 1000); }
  async function leer() {
    const mia = sesion; if (!mia || mia.vista !== yo) return;
    try {
      const s = await api('/api/terminal/salida', { id: mia.id, desde: mia.desde });
      if (sesion !== mia || mia.vista !== yo) return;
      if (s.datos) { bruto.t += s.datos; pintar(limpiar(bruto.t)); }
      mia.desde = s.siguiente; mia.caduca = s.caduca ?? mia.caduca;
      if (!s.vivo) { fin(s.motivo || 'La sesión se ha cerrado.'); return; }
    } catch (ex) { if (ex.status === 404 || ex.status === 403 || ex.status === 410) { fin(ex.texto); return; } }
    mia.reloj = setTimeout(leer, 400);
  }
  // Al acabar (por la persona, por el reloj de 10 minutos o por el Mac) la pantalla se queda y se dice por qué se cerró.
  function fin(motivo) {
    const s = sesion; if (!s) return;
    clearTimeout(s.reloj); clearInterval(s.cuenta); sesion = null;
    cerrada = { equipo: s.equipo, texto: limpiar(bruto.t), motivo };
    soltarTeclado(); poner();
  }
  async function mandar(d) { if (!sesion) return; try { await api('/api/terminal/entrada', { id: sesion.id, datos: d }); pantalla.scrollTop = pantalla.scrollHeight; } catch (ex) { msg.textContent = ex.texto; } }

  // Manda lo pegado con las mismas comprobaciones, venga del portapapeles o de pegar en la línea. Los avisos son tranquilos (sin rojo).
  async function ejecutar(texto) {
    const t = texto.replace(/\r\n?/g, '\n');
    if (!sesion) { nota.textContent = 'La sesión se ha cerrado. Ábrela otra vez.'; return; }
    if (!t.trim()) { nota.textContent = 'No hay nada copiado.'; return; }
    if (t.length > MAX_PEGAR) { nota.textContent = `Es demasiado largo (máximo ${MAX_PEGAR} letras). Pégalo por partes.`; return; }
    const limpio = t.trim(), lineas = limpio.split('\n').length;
    if (lineas > 1 && !confirm(`Vas a ejecutar ${lineas} líneas en ${sesion.equipo}:\n\n${limpio.slice(0, 300)}${limpio.length > 300 ? '…' : ''}\n\n¿Seguimos?`)) return;
    if (!sesion) { nota.textContent = 'La sesión se ha cerrado. Ábrela otra vez.'; return; }
    await mandar(t.endsWith('\n') ? t : `${t}\n`);
  }
  async function pegar() {
    if (pegado.ocupado) return;
    pegado.ocupado = true; pegarBoton.disabled = true;
    msg.textContent = ''; nota.textContent = ''; pegado.desarmar();
    try {
      await pegarDesdeToque({ leer: () => navigator.clipboard?.readText?.(), enfocar: () => linea.focus(), ejecutar, armar: () => pegado.armar() });
    } finally { pegado.ocupado = false; pegarBoton.disabled = false; }
  }
  linea.addEventListener('paste', (e) => {
    const t = e.clipboardData?.getData('text/plain') ?? '';
    if (pegado.decidir(t) === 'normal') return;  // un solo renglón: se pega en la línea y se envía con «Intro»
    e.preventDefault(); pegado.desarmar(); nota.textContent = '';
    ejecutar(t.replace(/[\r\n]+$/, ''));
  });
  async function cerrar() { const s = sesion; fin('Cerraste la sesión.'); if (s) await api('/api/terminal/cerrar', { id: s.id }).catch(() => {}); }

  // Teclado en el móvil: la caja se ajusta a lo que queda visible encima del teclado y la barra de abajo se esconde mientras se escribe.
  function soltarTeclado() {
    caja.style.height = '';
    if (teclado?.de !== yo) return;  // si el teclado ya es de otra vista, ni su oyente ni la clase son míos
    teclado.quitar(); teclado = null; document.body.classList.remove('escribiendo');
  }
  function ponerTeclado() {
    const vv = window.visualViewport;
    if (!vv || teclado?.de === yo || !matchMedia('(max-width: 899px)').matches) return;
    teclado?.quitar(); teclado = null;
    const ajustar = () => {
      if (!caja.isConnected) { soltarTeclado(); return; }  // la vista ya no está en pantalla
      caja.style.height = `${altoConTeclado(vv.height)}px`;
      caja.scrollIntoView({ block: 'start' });
      pantalla.scrollTop = pantalla.scrollHeight;
    };
    // Solo «resize» (el teclado sube o baja): escuchar también «scroll» haría bucle con scrollIntoView en el iPhone.
    vv.addEventListener('resize', ajustar);
    teclado = { de: yo, quitar: () => vv.removeEventListener('resize', ajustar) };
    document.body.classList.add('escribiendo'); ajustar();
  }
  linea.addEventListener('focus', ponerTeclado);
  linea.addEventListener('blur', () => { soltarTeclado(); pegado.desarmar(); });

  // Si ya había una sesión abierta (se cambió de pestaña), se sigue donde estaba.
  if (sesion) { sesion.vista = yo; bruto.t = ''; sesion.desde = 0; clearTimeout(sesion.reloj); empezarReloj(); leer(); }
  poner();
  return [...cabeza, ...(ayuda ? [ayuda] : []), selector, caja, el('div', { class: 'term-mandos' }, acciones), pie, comoSeUsa];
}
