// La barra de abajo (Pendientes, Terminal, Avisos, Más) y el panel «Más» con el resto de secciones.
// Mantener pulsada una sección del panel la pasa a la barra, en el hueco que la persona elija; la que sale vuelve al panel.
// La elección se guarda solo en este aparato (localStorage, con try/catch: si no se puede guardar, la barra vuelve a su sitio al reabrir).
import { $, el, reducido, svg } from './base.js';

// ruta = lo que va detrás de «#/». «ayuda» = una línea que explica la pantalla a quien nunca la ha visto.
export const CATALOGO = {
  pendientes: { ruta: 'encargos', nombre: 'Pendientes', icono: 'pendientes' },
  terminal: { ruta: 'terminal', nombre: 'Terminal', icono: 'terminal' },
  avisos: { ruta: 'avisos', nombre: 'Avisos', icono: 'avisos' },
  encargos: { ruta: 's/encargos', nombre: 'Encargos', icono: 'encargos' },
};
export const BARRA_INICIAL = ['pendientes', 'terminal', 'avisos'];
const CLAVE = 'puente-barra', ESPERA_LARGA = 450;

// Qué botón de la barra (o del panel) corresponde a la pantalla que se está viendo.
export const itemDeRuta = (sec, id) => (sec === 'encargos' ? 'pendientes' : sec === 's' ? id : CATALOGO[sec] ? sec : null);

export function leerBarra() {
  try {
    const b = JSON.parse(localStorage.getItem(CLAVE));
    if (Array.isArray(b) && b.length === 3 && new Set(b).size === 3 && b.every((k) => CATALOGO[k])) return b;
  } catch {}
  return [...BARRA_INICIAL];
}
const guardarBarra = (b) => { try { localStorage.setItem(CLAVE, JSON.stringify(b)); } catch {} };
const esInicial = (b) => b.every((k, i) => k === BARRA_INICIAL[i]);

const icono = (k) => svg(CATALOGO[k].icono);
let estado = { chapas: {}, sec: null, id: null };

// ---------- La barra ----------
export function pintarBarra(nuevo = {}) {
  estado = { ...estado, ...nuevo };
  const barra = leerBarra(), actual = itemDeRuta(estado.sec, estado.id);
  const abierto = !$('#mas').hidden;
  const boton = (k) => {
    const n = estado.chapas[k];
    return el('a', { href: `#/${CATALOGO[k].ruta}`, 'aria-current': actual === k && !abierto ? 'page' : null },
      el('span', { class: 'icono-barra' }, icono(k), n ? el('b', { class: 'chapa', 'aria-label': `${n} ${k === 'avisos' ? 'avisos' : 'pendientes'}` }, n) : null),
      el('span', {}, CATALOGO[k].nombre));
  };
  const mas = el('button', { type: 'button', class: 'barra-mas', 'data-mas': '', 'aria-haspopup': 'dialog', 'aria-expanded': String(abierto),
    'aria-current': abierto || (actual && !barra.includes(actual)) ? 'page' : null, onclick: () => (abierto ? cerrarMas() : abrirMas()) },
  el('span', { class: 'icono-barra' }, svg('mas')), el('span', {}, 'Más'));
  $('#barra').replaceChildren(...barra.map(boton), mas);
}

// ---------- El panel «Más» ----------
const panel = () => $('#mas');
export function abrirMas() {
  const p = panel(); clearTimeout(abrirMas.reloj);
  pintarRejilla();
  p.hidden = false; $('#mas-velo').hidden = false;
  requestAnimationFrame(() => { p.classList.add('abierto'); $('#mas-velo').classList.add('abierto'); });
  pintarBarra();
  setTimeout(() => $('#mas-titulo').focus?.(), 60);
}
export function cerrarMas() {
  const p = panel(); if (p.hidden) return;
  p.classList.remove('abierto'); $('#mas-velo').classList.remove('abierto');
  abrirMas.reloj = setTimeout(() => { p.hidden = true; $('#mas-velo').hidden = true; pintarBarra(); }, reducido() ? 120 : 260);
  $('#mas-titulo').textContent = 'Más';
}

function pintarRejilla() {
  const barra = leerBarra(), fuera = Object.keys(CATALOGO).filter((k) => !barra.includes(k)), actual = itemDeRuta(estado.sec, estado.id);
  $('#mas-titulo').textContent = 'Más'; $('#mas-titulo').tabIndex = -1;
  $('#mas-nota').hidden = false; $('#mas-nota').textContent = 'Mantén pulsado un botón para pasarlo a la barra de abajo.';
  $('#mas-reset').hidden = esInicial(barra);
  $('#mas-rejilla').replaceChildren(...fuera.map((k) => baldosa(k, actual)));
}

// Un toque abre la pantalla; mantener pulsado (o el menú de contexto del teclado) pregunta en qué hueco de la barra va.
function baldosa(k, actual) {
  let reloj = null, largo = false;
  const parar = () => { clearTimeout(reloj); reloj = null; };
  const a = el('a', { class: 'baldosa', href: `#/${CATALOGO[k].ruta}`, 'aria-current': actual === k ? 'page' : null,
    'aria-label': `${CATALOGO[k].nombre}. Mantén pulsado para pasarlo a la barra de abajo.`,
    onpointerdown: () => { largo = false; parar(); reloj = setTimeout(() => { largo = true; elegirHueco(k); }, ESPERA_LARGA); },
    onpointerup: parar, onpointerleave: parar, onpointercancel: parar, onpointermove: (e) => { if (Math.abs(e.movementX) + Math.abs(e.movementY) > 6) parar(); },
    onclick: (e) => { if (largo) { e.preventDefault(); largo = false; } else cerrarMas(); },
    oncontextmenu: (e) => { e.preventDefault(); parar(); largo = false; elegirHueco(k); } },
  icono(k), el('span', {}, CATALOGO[k].nombre));
  return a;
}

// «¿En lugar de cuál?»: el panel enseña los tres huecos de la barra. Nada cambia hasta que se elige uno; «Cancelar» lo deja todo como estaba.
function elegirHueco(k) {
  navigator.vibrate?.(12);
  const barra = leerBarra();
  $('#mas-titulo').textContent = `Poner «${CATALOGO[k].nombre}» en la barra`;
  $('#mas-nota').hidden = false; $('#mas-nota').textContent = 'Elige a cuál sustituye. El que salga vuelve a «Más».';
  $('#mas-reset').hidden = true;
  $('#mas-rejilla').replaceChildren(...barra.map((s, i) => el('button', { type: 'button', class: 'baldosa hueco', onclick: () => {
    const nueva = [...barra]; nueva[i] = k; guardarBarra(nueva); pintarBarra(); pintarRejilla(); $('#mas-titulo').focus?.();
  } }, icono(s), el('span', {}, `En lugar de ${CATALOGO[s].nombre}`))),
  el('button', { type: 'button', class: 'baldosa hueco cancelar', onclick: () => pintarRejilla() }, svg('cerrar'), el('span', {}, 'Cancelar')));
}

$('#mas-cerrar').addEventListener('click', cerrarMas);
$('#mas-velo').addEventListener('click', cerrarMas);
$('#mas-reset').addEventListener('click', () => { guardarBarra([...BARRA_INICIAL]); pintarBarra(); pintarRejilla(); });
addEventListener('keydown', (e) => { if (e.key === 'Escape') cerrarMas(); });
// Al ir a otra pantalla (un toque en el panel, atrás, un aviso), el panel se esconde.
addEventListener('hashchange', cerrarMas);
