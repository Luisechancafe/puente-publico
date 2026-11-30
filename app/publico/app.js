// Puente. Una sola app para iPhone y Mac. Sin librerías.
// Pantallas: Inicio (lo que espera de ti y lo que se está haciendo) · Pendientes (aprobar y contestar) · Avisos · Terminal · Ajustes
// y la de «Más»: Encargos. La barra de abajo la pinta navegacion.js.
// Decir que sí o contestar pide Face ID (iPhone) o Touch ID (Mac) con WebAuthn. Decir que no y cerrar un aviso, no.
import { $, LLAVE, api, boton, ejemplo, el, estado, estadoRed, fallo, firmar, hace, horaCorta, mezcla, miLlave, reducido, svg, tarjetaLlave, tostada } from './base.js';
import { aplicarTema, asistente, vistaAjustes } from './ajustes.js';
import { CATALOGO, pintarBarra } from './navegacion.js';
const CATALOGO_NOMBRE = Object.fromEntries(Object.entries(CATALOGO).map(([k, v]) => [k, v.nombre]));
import { vistaTerminal } from './terminal.js';

const MODELO = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' };
const ESFUERZO = { low: 'rápido', medium: 'normal', high: 'a fondo', xhigh: 'muy a fondo', max: 'máximo' };

let datos = null, ultimaRuta = '';

// ---------- Hoja (sale de abajo; se cierra arrastrando, con la X o con Esc) ----------
const hoja = $('#hoja'), velo = $('#velo');
let alCerrarHoja = null, focoAntes = null, relojCierre = null;
function abrirHoja(contenido, { alCerrar } = {}) {
  clearTimeout(relojCierre);  // si se estaba cerrando la anterior, ya no se esconde
  focoAntes = document.activeElement;
  $('#hoja-cuerpo').replaceChildren(...contenido.flat().filter(Boolean));
  alCerrarHoja = alCerrar;
  hoja.hidden = false; velo.hidden = false; hoja.classList.remove('cerrando');
  requestAnimationFrame(() => { hoja.classList.add('abierta'); velo.classList.add('abierta'); });
  setTimeout(() => (hoja.querySelector('h2') ?? hoja).focus?.(), 60);
}
function cerrarHoja() {
  if (hoja.hidden) return;
  hoja.classList.remove('abierta'); hoja.classList.add('cerrando'); velo.classList.remove('abierta');
  hoja.style.transform = '';
  const fin = () => { hoja.hidden = true; velo.hidden = true; hoja.classList.remove('cerrando'); };
  relojCierre = setTimeout(fin, matchMedia('(prefers-reduced-motion: reduce)').matches ? 200 : 300);
  const f = alCerrarHoja; alCerrarHoja = null; f?.();
  focoAntes?.focus?.();
}
$('#hoja-cerrar').addEventListener('click', cerrarHoja);
velo.addEventListener('click', cerrarHoja);
addEventListener('keydown', (e) => { if (e.key === 'Escape') cerrarHoja(); });
// Arrastrar el asa: la hoja sigue al dedo 1:1; al soltar decide por la velocidad (no solo por la distancia).
(() => {
  const asa = $('#hoja-asa');
  let y0 = 0, dy = 0, puntos = [];
  asa.addEventListener('pointerdown', (e) => { asa.setPointerCapture(e.pointerId); y0 = e.clientY; dy = 0; puntos = [[e.clientY, e.timeStamp]]; hoja.classList.add('arrastrando'); });
  asa.addEventListener('pointermove', (e) => {
    if (!hoja.classList.contains('arrastrando')) return;
    dy = e.clientY - y0;
    const visto = dy < 0 ? -Math.sqrt(-dy) * 2 : dy;  // hacia arriba, con resistencia
    hoja.style.transform = `translateY(${visto}px)`;
    puntos.push([e.clientY, e.timeStamp]); if (puntos.length > 5) puntos.shift();
  });
  const soltar = () => {
    if (!hoja.classList.contains('arrastrando')) return;
    hoja.classList.remove('arrastrando');
    const [a, b] = [puntos[0], puntos.at(-1)];
    const v = b && a && b[1] > a[1] ? (b[0] - a[0]) / (b[1] - a[1]) * 1000 : 0;  // px/s
    const proyectado = dy + (v / 1000) * 0.998 / (1 - 0.998);
    if (proyectado > hoja.offsetHeight * 0.4) cerrarHoja(); else hoja.style.transform = '';
  };
  asa.addEventListener('pointerup', soltar); asa.addEventListener('pointercancel', soltar);
})();

// ---------- Pantallas ----------
function cabeceraEjemplo(...claves) {
  if (!datos || !claves.some((k) => datos.ejemplo[k])) return null;
  return el('p', { class: 'aviso-ejemplo' }, el('span', { class: 'marca-ejemplo' }, 'EJEMPLO'), 'Parte de lo que ves es de ejemplo: todavía no hay datos reales en este Mac.');
}

// La imagen que la persona haya elegido para su asistente. Sin ninguna no se pinta nada; en el saludo de Inicio queda el hueco libre.
const cara = (alt, clase) => { const a = asistente();
  if (a.imagen) return el('div', { class: `cara ${clase}` }, el('img', { src: a.imagen, alt, width: 256, height: 256 }));
  return clase === 'saludo-cara' ? el('div', { class: 'cara saludo-cara vacia', 'aria-hidden': 'true' }) : null; };
const ETIQUETA_TAREA = { por_confirmar: ['tuyo', 'Parada'], duda: ['tuyo', 'Parada'], en_curso: ['bien', 'Trabajando'], entregado: ['bien', 'Terminando'], pendiente: ['atento', 'En la lista'], esperando: ['atento', 'En la lista'], pausado: ['atento', 'En pausa'] };

// Una tarea en tres líneas: qué busca, qué hace ahora, qué espera de ti.
function tarjetaTarea(t) {
  const [nivel, palabra] = ETIQUETA_TAREA[t.estado] ?? ['bien', 'En marcha'];
  const contenido = [
    el('div', { class: 'fila-meta' }, el('span', { class: `estado ${nivel}` }, svg(nivel === 'tuyo' ? 'tuyo' : nivel === 'atento' ? 'callada' : 'bien'), palabra),
      t.equipo ? el('span', { class: 'meta' }, t.equipo) : null, ejemplo(t.ejemplo)),
    el('h3', {}, t.nombre),
    el('dl', { class: 'tres' }, el('dt', {}, 'Busca'), el('dd', {}, t.busca), el('dt', {}, 'Ahora'), el('dd', {}, t.ahora),
      el('dt', {}, 'De ti'), el('dd', { class: t.espera ? 'espera' : '' }, t.espera ?? 'Nada, va sola')),
    t.ir ? el('span', { class: 'ir' }, el('span', { class: 'oculto' }, 'Abrir'), svg('flecha')) : null];
  return t.ir ? el('a', { class: 'tarjeta tarjeta-toque cosa es-tuyo', href: `#/${t.ir}` }, ...contenido) : el('article', { class: 'tarjeta' }, ...contenido);
}

// ---------- Inicio ----------
const saludo = () => { const h = new Date().getHours(); return h < 6 ? 'Buenas noches' : h < 14 ? 'Buenos días' : h < 21 ? 'Buenas tardes' : 'Buenas noches'; };
// «04:30» si es de hoy, «ayer» o «hace 3 días»: cuándo pasó, en una palabra corta.
const cuando = (iso) => { const t = Date.parse(iso); if (!Number.isFinite(t)) return ''; const d = new Date(t), hoy = new Date();
  return d.toDateString() === hoy.toDateString() ? horaCorta(iso) : hace(iso); };
const SIGNIFICA = { mal: 'Falla', callada: 'Sin noticias', tuyo: 'Para ti', atento: 'Revisar' };

// Una cosa que espera: punto de color (y su palabra para quien no ve colores), qué pasa, de dónde viene y qué hacer.
function filaCosa(c) {
  const sub = c.tipo === 'cola' ? ['Lista de tareas', c.texto] : c.tipo === 'encargo' ? ['Candado', `Confírmalo con ${LLAVE}`] : c.tipo === 'duda' ? [c.texto, `Contéstala con ${LLAVE}`]
    : [c.origen, c.hora ? cuando(c.hora) : null, 'Toca para ver qué hacer'];
  return el('a', { class: 'cosa-fila', href: `#/${c.ir}` },
    el('span', { class: `punto ${c.nivel === 'mal' || c.nivel === 'callada' ? 'rojo' : 'ambar'}` }),
    el('span', { class: 'cosa-texto' }, el('span', { class: 'oculto' }, `${SIGNIFICA[c.nivel] ?? 'Revisar'}: `), el('strong', {}, c.titulo), el('span', { class: 'cosa-sub' }, sub.filter(Boolean).join(' · ')), ejemplo(c.ejemplo)),
    svg('flecha', 'chevron'));
}

const AHORA_CORTO = { en_curso: 'trabajando', entregado: 'entregando el resultado', pendiente: 'esperando su turno', esperando: 'esperando su turno', pausado: 'en pausa' };
function tarjetaTrabajo(t) {
  const [nivel, palabra] = ETIQUETA_TAREA[t.estado] ?? ['bien', 'En marcha'];
  return el('div', { class: 'trabajo' },
    el('div', { class: 'trabajo-cabeza' }, el('strong', {}, t.nombre), el('span', { class: `estado-suelto ${nivel}` }, svg(nivel === 'atento' ? 'callada' : 'bien'), palabra)),
    el('span', { class: 'cosa-sub' }, [t.equipo ? `En ${t.equipo}` : null, `Ahora: ${AHORA_CORTO[t.estado] ?? 'en marcha'}`, 'De ti: nada'].filter(Boolean).join(' · ')), ejemplo(t.ejemplo));
}

function vistaHoy() {
  const h = datos.hoy, n = h.total;
  const todas = h.todas, [primeras, resto] = [todas.slice(0, verTodas ? 40 : 3), todas.length - 3];
  const malo = h.cosas.some((c) => c.nivel === 'mal' || c.nivel === 'callada');
  const marcha = datos.sesiones.filter((t) => !t.espera);
  const nombre = asistente().nombre;
  const titulo = h.todoBien ? el('span', { class: 'saludo-titulo' }, 'Todo en orden')
    : el('span', { class: 'saludo-titulo' }, 'Tienes ', el('em', {}, n === 1 ? '1 cosa' : `${n} cosas`), ' que mirar');
  return el('div', { class: 'inicio' }, cabeceraEjemplo('cola', 'avisos'),
    el('section', { class: 'saludo' }, cara(nombre, 'saludo-cara'),
      el('div', { class: 'saludo-texto' }, el('span', { class: 'saludo-hola' }, saludo()), titulo,
        el('span', { class: 'saludo-sub' }, h.todoBien ? 'No hay nada que mirar. Yo vigilo.' : malo ? 'Empieza por las rojas. Lo demás va bien.' : 'Míralo cuando puedas. Lo demás va solo.'))),
    todas.length ? el('section', { class: 'bloque' }, el('h2', { class: 'etiqueta' }, 'Espera de ti'),
      el('div', { class: 'cosas' }, primeras.map(filaCosa)),
      resto > 0 ? boton(verTodas ? 'Ver menos' : `Ver las ${resto} que faltan`, 'secundario ancho', () => { verTodas = !verTodas; pintarFondo(); }) : null) : null,
    el('section', { class: 'bloque' }, el('h2', { class: 'etiqueta' }, 'Trabajando ahora'),
      marcha.length ? el('div', { class: 'cosas' }, marcha.slice(0, 3).map(tarjetaTrabajo)) : el('p', { class: 'meta' }, 'Ahora no hay ninguna tarea en marcha.'),
      marcha.length > 3 ? el('a', { class: 'enlace', href: '#/s/encargos' }, `Ver las ${marcha.length} tareas`, svg('flecha')) : null),
    el('p', { class: 'pie-hoy' }, el('span', {}, `Al día · ${horaCorta(datos.hora)}`)));
}
let verTodas = false;

function tarjetaAviso(a, resaltar) {
  const t = el('article', { class: `tarjeta ${a.nivel === 'mal' ? 'es-mal' : ''}`, id: `aviso-${a.clave}` },
    el('div', { class: 'fila-meta' }, estado(a.nivel), a.hora ? el('span', { class: 'meta' }, hace(a.hora)) : null, ejemplo(a.ejemplo)),
    el('h3', {}, a.titulo),
    a.texto ? el('p', { class: 'texto' }, a.texto) : null,
    a.pasos.length ? el('ol', { class: 'pasos', 'aria-label': 'Qué hacer' }, a.pasos.map((p) => el('li', {}, p))) : null,
    el('div', { class: 'botones' },
      boton('Mañana', 'secundario', () => accionAviso('/api/aviso/manana', a, 'Te lo recuerdo mañana.')),
      boton('Ya está', 'secundario', () => accionAviso('/api/aviso/cerrar', a, 'Aviso cerrado.'))));
  if (resaltar === a.clave) requestAnimationFrame(() => { t.classList.add('resaltada'); t.scrollIntoView({ block: 'center', behavior: reducido() ? 'auto' : 'smooth' }); });
  return t;
}

function encabezado(titulo, ayuda) { return [el('h1', { class: 'titulo' }, titulo), el('p', { class: 'subtitulo' }, ayuda)]; }
function vistaSeccion(clave) {
  if (clave !== 'encargos') { location.hash = '#/hoy'; return []; }
  return vistaTodasLasTareas();
}

function vistaTodasLasTareas() {
  const t = datos.sesiones;
  return [cabeceraEjemplo('cola'), avisoCola(), ...encabezado('Encargos', 'Todo el trabajo: lo que se está haciendo y lo que espera su turno.'),
    t.length ? el('ul', { class: 'lista entra-lista' }, t.map((x) => el('li', {}, tarjetaTarea(x)))) : el('p', { class: 'vacio' }, 'Ahora no hay ninguna tarea.')];
}

function quienPide(e) {
  return [e.equipo, e.modelo && `${MODELO[e.modelo] ?? e.modelo}${e.esfuerzo ? `, ${ESFUERZO[e.esfuerzo] ?? e.esfuerzo}` : ''}`, e.creado && hace(e.creado)].filter(Boolean).join(' · ');
}

// Si la copia de la cola está rota o vieja, se dice arriba (con icono y palabra, como todo estado).
function avisoCola() {
  const a = datos.cola?.aviso;
  if (!a) return null;
  return el('p', { class: 'aviso-ejemplo', role: 'status' }, estado(a.nivel), `${a.titulo}. ${a.texto}`);
}

function vistaEncargos() {
  const { aprobar, dudas } = datos;
  const fuera = [];
  if (!aprobar.length && !dudas.length) {
    return [cabeceraEjemplo('cola'), avisoCola(), el('h1', { class: 'titulo' }, 'Pendientes'),
      el('section', { class: 'hoy-cabeza' }, cara('', 'pequena'),
        el('p', { class: 'subtitulo' }, 'No hay nada por aprobar ni por contestar.'))];
  }
  fuera.push(cabeceraEjemplo('cola'), avisoCola(), el('h1', { class: 'titulo' }, 'Pendientes'),
    el('p', { class: 'subtitulo' }, `Para decir que sí te pido ${LLAVE}. Para decir que no, basta un toque.`));
  if (aprobar.length) {
    fuera.push(el('h2', { class: 'seccion' }, `Por aprobar · ${aprobar.length}`),
      el('ul', { class: 'lista entra-lista' }, aprobar.map((e) => el('li', {}, el('a', { class: 'tarjeta tarjeta-toque es-tuyo', href: `#/encargos/${encodeURIComponent(e.id)}` },
        el('div', { class: 'fila-meta' }, estado('tuyo'), e.nivelTexto ? el('span', { class: 'meta' }, e.nivelTexto) : null, ejemplo(e.ejemplo)),
        el('h3', {}, e.sesion || 'Tarea'),
        el('p', { class: 'texto recorte' }, e.texto),
        el('p', { class: 'meta' }, quienPide(e)))))));
  }
  if (dudas.length) {
    fuera.push(el('h2', { class: 'seccion' }, `Preguntas · ${dudas.length}`),
      el('ul', { class: 'lista entra-lista' }, dudas.map((d) => el('li', {}, el('a', { class: 'tarjeta tarjeta-toque es-tuyo', href: `#/encargos/${encodeURIComponent(d.id)}` },
        el('div', { class: 'fila-meta' }, estado('tuyo'), el('span', { class: 'meta' }, 'Pregunta'), ejemplo(d.ejemplo)),
        el('h3', {}, d.pregunta || `${d.sesion} te pregunta algo`),
        el('p', { class: 'meta' }, [d.sesion, quienPide(d)].filter(Boolean).join(' · ')))))));
  }
  return fuera;
}

function hojaEncargo(e) {
  let listo = null;
  const prep = async () => { try { listo = { ...(await api('/api/reto', { accion: 'aprobar', id: e.id })), hasta: Date.now() + 90_000 }; } catch { listo = null; } };
  if (datos.llaves && miLlave() && !e.noAprobable) prep();
  const msg = el('p', { class: 'error', role: 'alert' });
  const si = el('button', { type: 'button', class: 'principal ancho' }, svg('faceid'), 'Sí, hazlo');
  const no = boton('No', 'secundario ancho', () => { zonaNo.hidden = false; botones.hidden = true; motivo.focus(); });
  const motivo = el('textarea', { id: 'motivo', rows: 2, maxlength: 500 });
  const zonaNo = el('div', { hidden: true, class: 'botones-col' },
    el('label', { for: 'motivo' }, 'Por qué no (si quieres)'), motivo,
    el('div', { class: 'botones' }, boton('Volver', 'secundario', () => { zonaNo.hidden = true; botones.hidden = false; }),
      boton('Decir que no', 'peligro', async () => {
        try { await api('/api/rechazar', { id: e.id, motivo: motivo.value });
          listoYa('Vale, no se hace.', false, 'Apuntado. La tarea sigue sin aprobar: no empieza sin tu sí.'); } catch (ex) { msg.textContent = ex.texto; }
      })));
  // Sin la orden entera delante no hay «sí»: solo se puede decir que no.
  const botones = e.noAprobable ? el('div', { class: 'botones-col' }, el('p', { class: 'error' }, e.noAprobable), no)
    : el('div', { class: 'botones-col' }, el('div', { class: 'botones' }, no, si), el('p', { class: 'porque' }, `Te pido ${LLAVE} para estar seguro de que eres tú.`));
  const cuerpo = el('div', { class: 'botones-col' });

  si.addEventListener('click', async () => {
    msg.textContent = '';
    if (!datos.llaves || !miLlave()) { cuerpo.replaceChildren(tarjetaLlave(() => { refrescar(); cuerpo.replaceChildren(botones); prep(); })); return; }
    si.disabled = true;
    try {
      const r = listo && listo.hasta > Date.now() ? listo : await api('/api/reto', { accion: 'aprobar', id: e.id });
      listo = null;
      const fin = await api('/api/aprobar', { id: e.id, asercion: await firmar(r.reto, r.permitidas) });
      listoYa(`Aprobado con ${LLAVE}.`, true, fin.puente ? 'Ya está en la lista. Un Mac la recoge en su turno.' : null);
    } catch (ex) { msg.textContent = fallo(ex, 'Toca «Sí, hazlo» otra vez.'); si.disabled = false; prep(); }
  });

  function listoYa(texto, bien, real) {
    cuerpo.replaceChildren(el('div', { class: 'hecho', role: 'status' }, bien ? svg('bien') : svg('mal'), el('p', {}, texto),
      el('p', { class: 'meta' }, e.ejemplo ? 'Era un EJEMPLO: no ha ido a ningún sitio.' : real ?? 'Apuntado aquí.')));
    refrescar();
    const yo = $('#hoja-cuerpo').firstChild;
    setTimeout(() => { if ($('#hoja-cuerpo').firstChild === yo) cerrarHoja(); }, 1600);
  }

  cuerpo.append(botones, zonaNo);
  return [el('div', { class: 'fila-meta' }, el('span', { class: 'eyebrow' }, 'Tarea'), e.nivelTexto ? estado('tuyo') : null, ejemplo(e.ejemplo)),
    el('h2', { id: 'hoja-titulo', tabindex: '-1' }, e.sesion || 'Tarea'),
    el('p', { class: 'meta' }, quienPide(e)),
    el('p', { class: 'meta' }, e.accion || e.noAprobable ? 'La respuesta que se manda:' : 'Lo que hará, palabra por palabra:'),
    el('pre', { class: 'orden' }, e.texto),
    // La orden que el Mac frenó: entera y tal cual (texto, nunca HTML), con su propio scroll.
    e.accion ? el('p', { class: 'meta' }, 'Con tu sí, el Mac hará esto una sola vez, tal cual:') : null,
    e.accion ? el('pre', { class: 'orden', tabindex: '0', 'aria-label': 'La orden exacta que se permite' }, e.accion.comando) : null,
    e.contexto ? el('details', {}, el('summary', { class: 'meta' }, 'Ver el contexto'), el('pre', { class: 'orden' }, e.contexto)) : null,
    el('dl', { class: 'ficha' }, el('dt', {}, 'Riesgo'), el('dd', {}, e.nivelTexto ?? 'Sin indicar'), el('dt', {}, 'Proyecto'), el('dd', {}, e.proyecto ?? '—')),
    msg, cuerpo];
}

function hojaDuda(d) {
  let reto = null, firmado = { texto: null, valor: null };
  const prep = async () => { try { reto = { ...(await api('/api/reto', { accion: 'responder', id: d.id })), hasta: Date.now() + 90_000 }; calcular(); } catch { reto = null; } };
  if (datos.llaves && miLlave()) prep();
  const msg = el('p', { class: 'error', role: 'alert' });
  const caja = el('textarea', { id: 'respuesta', rows: 3, maxlength: 4000, oninput: () => calcular() });
  // La mezcla se calcula mientras escribes: en el toque, Face ID sale al momento.
  async function calcular() {
    const t = caja.value.trim();
    if (!reto || !t) return;
    const v = await mezcla(reto.reto, t);
    if (caja.value.trim() === t) firmado = { texto: t, valor: v };
  }
  const chips = d.opciones.length ? el('div', { class: 'chips', role: 'group', 'aria-label': 'Respuestas rápidas' }, d.opciones.map((o) => {
    const c = el('button', { type: 'button', class: 'chip', 'aria-pressed': 'false', onclick: () => {
      chips.querySelectorAll('.chip').forEach((x) => x.setAttribute('aria-pressed', String(x === c)));
      caja.value = o; calcular();
    } }, o);
    return c;
  })) : null;
  const mandar = el('button', { type: 'button', class: 'principal ancho' }, svg('faceid'), 'Apuntar respuesta');
  const porque = el('p', { class: 'porque' }, `Te pido ${LLAVE}. De momento solo se apunta: contéstale también desde el chat de Claude.`);
  const cuerpo = el('div', { class: 'botones-col' }, mandar, porque);
  mandar.addEventListener('click', async () => {
    msg.textContent = '';
    const t = caja.value.trim();
    if (!t) { msg.textContent = 'Escribe la respuesta o elige una.'; caja.focus(); return; }
    if (!datos.llaves || !miLlave()) { cuerpo.replaceChildren(tarjetaLlave(() => { refrescar(); cuerpo.replaceChildren(mandar, porque); prep(); })); return; }
    mandar.disabled = true;
    try {
      if (!reto || reto.hasta < Date.now()) { await prep(); }
      const valor = firmado.texto === t ? firmado.valor : await mezcla(reto.reto, t);
      const usado = reto; reto = null;
      await api('/api/responder', { id: d.id, respuesta: t, reto: usado.reto, asercion: await firmar(valor, usado.permitidas) });
      cuerpo.replaceChildren(el('div', { class: 'hecho', role: 'status' }, svg('bien'), el('p', {}, 'Respuesta apuntada.'),
        el('p', { class: 'meta' }, d.ejemplo ? 'Era un EJEMPLO: no ha ido a ningún sitio.' : 'Se guarda en este Mac, pero todavía no le llega a la sesión. Contéstale también desde el chat de Claude.')));
      refrescar();
      const yo = $('#hoja-cuerpo').firstChild;
      setTimeout(() => { if ($('#hoja-cuerpo').firstChild === yo) cerrarHoja(); }, 1600);
    } catch (ex) { msg.textContent = fallo(ex, 'Toca «Apuntar respuesta» otra vez.'); mandar.disabled = false; prep(); }
  });
  return [el('div', { class: 'fila-meta' }, el('span', { class: 'eyebrow' }, `${asistente().nombre} pregunta`), ejemplo(d.ejemplo)),
    el('h2', { id: 'hoja-titulo', tabindex: '-1' }, d.pregunta || `${d.sesion} te pregunta algo`),
    el('p', { class: 'meta' }, [d.sesion, quienPide(d)].filter(Boolean).join(' · ')),
    d.texto ? el('details', {}, el('summary', { class: 'meta' }, 'Qué estaba haciendo la tarea'), el('pre', { class: 'orden' }, d.texto)) : null,
    chips, el('div', {}, el('label', { for: 'respuesta' }, 'Tu respuesta'), caja), msg, cuerpo];
}

function vistaAvisos(resaltar) {
  const lista = datos.avisos;
  if (!lista.length) {
    return [cabeceraEjemplo('avisos'), el('h1', { class: 'titulo' }, 'Avisos'),
      el('section', { class: 'hoy-cabeza' }, cara('', 'pequena'),
        el('p', { class: 'subtitulo' }, 'Sin avisos. Todo tranquilo.'))];
  }
  return [cabeceraEjemplo('avisos'), el('h1', { class: 'titulo' }, 'Avisos'),
    el('p', { class: 'subtitulo' }, '«Ya está» lo quita para siempre. «Mañana» lo esconde hasta mañana.'),
    el('ul', { class: 'lista entra-lista' }, lista.map((a) => el('li', {}, tarjetaAviso(a, resaltar))))];
}
async function accionAviso(ruta, a, texto) {
  try { await api(ruta, { clave: a.clave }); tostada(texto); await refrescar(); } catch (ex) { tostada(ex.texto); }
}

// ---------- Rutas: #/hoy (Inicio) · #/encargos[/id] (Pendientes) · #/avisos[/clave] · #/terminal · #/ajustes · #/s/encargos (la de «Más») ----------
const SECCIONES = ['hoy', 'encargos', 'avisos', 'terminal', 'ajustes', 's'];
const TITULO = { hoy: 'Inicio', encargos: 'Pendientes', avisos: 'Avisos', terminal: 'Terminal', ajustes: 'Ajustes' };
const rutaActual = () => { const [, sec, resto] = location.hash.match(/^#\/([a-z]+)(?:\/(.+))?$/) ?? []; return { sec: SECCIONES.includes(sec) ? sec : 'hoy', id: resto ? decodeURIComponent(resto) : null }; };
const seccionActual = () => rutaActual().sec;
const vistas = (id) => ({ hoy: vistaHoy, encargos: vistaEncargos, avisos: () => vistaAvisos(id), s: () => vistaSeccion(id),
  terminal: () => vistaTerminal({ datos, refrescar: () => refrescar(true) }), ajustes: () => vistaAjustes({ datos, refrescar: () => refrescar(true), repintar: () => pintarFondo(), cambiarAsistente: () => { marca(); } }) });

function pintar() {
  if (!datos) return;
  const { sec, id } = rutaActual();
  pintarBarra({ sec, id });
  $('#vista').replaceChildren(...[vistas(id)[sec]()].flat(3).filter(Boolean));
  document.title = `${(sec === 's' ? CATALOGO_NOMBRE[id] : TITULO[sec]) ?? 'Puente'} · ${asistente().nombre}`;

  const rutaNueva = location.hash;
  if (sec === 'encargos' && id && rutaNueva !== ultimaRuta) {
    const e = datos.aprobar.find((x) => x.id === id), d = datos.dudas.find((x) => x.id === id);
    if (e || d) abrirHoja(e ? hojaEncargo(e) : hojaDuda(d), { alCerrar: () => { if (location.hash === rutaNueva) history.replaceState(null, '', '#/encargos'); ultimaRuta = '#/encargos'; } });
    else { tostada('Eso ya está decidido.'); history.replaceState(null, '', '#/encargos'); }
  } else if (!(sec === 'encargos' && id) && !hoja.hidden && rutaNueva !== ultimaRuta) cerrarHoja();
  if (rutaNueva !== ultimaRuta && !(sec === 'encargos' && id)) $('#vista').focus({ preventScroll: true });
  ultimaRuta = location.hash;
}

// Nombre e imagen del asistente en la cabecera (una estrella si no ha elegido otra cosa).
function marca() {
  const a = asistente(), estrella = $('.marca .estrella'), viejo = $('.marca .avatar');
  $('.marca .nombre').textContent = a.nombre;
  viejo?.remove();
  estrella?.toggleAttribute('hidden', !!a.imagen);  // es un SVG: la propiedad .hidden no le sirve
  if (a.imagen) estrella?.after(el('span', { class: 'avatar' }, el('img', { src: a.imagen, alt: '' })));
  if (datos) pintarFondo();
}

function chapas() {
  const n = datos.aprobar.length + datos.dudas.length, a = datos.avisos.length;
  pintarBarra({ chapas: { pendientes: n, avisos: a } });
  if ('setAppBadge' in navigator) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
}

// `manual`: la persona ha tirado hacia abajo (o tocado un botón): se repinta aunque esté en Ajustes o en el Terminal.
async function refrescar(manual = false) {
  const con = $('#conexion');
  try {
    datos = await api('/api/todo');
    const desdeCache = estadoRed.desdeCache;
    con.hidden = !desdeCache;  // conectado no hace falta decirlo (Inicio dice «Al día»); sin conexión, sí, en todas las pantallas
    con.textContent = `Sin conexión con el Mac · lo último, ${hace(datos.hora)}`;
    // Si el Mac no tiene ninguna llave, la de este aparato ya no vale (se borró allí).
    if (!desdeCache && !datos.llaves) localStorage.removeItem('puente-llave');
    chapas();
    // Escribiendo en el terminal o cambiando ajustes no se repinta solo cada 30 s (se perdería lo que haces).
    if (!manual && ['terminal', 'ajustes'].includes(seccionActual())) return;
    if (hoja.hidden) pintar(); else { const r = ultimaRuta; pintarFondo(); ultimaRuta = r; }
  } catch (ex) {
    con.hidden = false; con.textContent = 'Sin conexión con el Mac';
    if (!datos) $('#vista').replaceChildren(el('section', { class: 'hoy-cabeza' },
      cara(asistente().nombre, 'pequena'),
      el('h1', { class: 'gran-estado toca' }, svg('atento'), 'No llego al Mac'),
      el('p', { class: 'subtitulo' }, 'Mira que el Mac esté encendido y que el Puente esté en marcha. Lo intento otra vez solo.')));
  }
}
// Con la hoja abierta: se repinta lo de detrás sin tocar la hoja.
function pintarFondo() {
  if (!datos) return;
  const { sec, id } = rutaActual();
  $('#vista').replaceChildren(...[vistas(sec === 'encargos' ? null : id)[sec]()].flat(3).filter(Boolean));
}

// ---------- Tirar hacia abajo para recargar (con «menos movimiento»: sin animación, solo el aviso) ----------
(() => {
  const tira = $('#tira'), UMBRAL = 70;
  let y0 = null, dy = 0, cargando = false;
  const enTope = () => window.scrollY <= 0 && hoja.hidden && !(document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName));
  const poner = (d) => { tira.style.opacity = String(Math.min(1, d / UMBRAL)); if (!reducido()) tira.style.transform = `translateY(${d}px) rotate(${d * 3}deg)`; };
  const quitar = () => { tira.style.opacity = '0'; tira.style.transform = ''; tira.classList.remove('girando'); };
  document.addEventListener('touchstart', (e) => { y0 = !cargando && e.touches.length === 1 && enTope() ? e.touches[0].clientY : null; dy = 0; }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (y0 === null) return;
    const d = e.touches[0].clientY - y0;
    if (d <= 0) { dy = 0; quitar(); return; }
    dy = d * 0.5;  // resistencia: cuanto más tiras, menos sigue el dedo
    poner(Math.min(dy, UMBRAL * 1.4));
  }, { passive: true });
  const soltar = async () => {
    if (y0 === null) return;
    const llega = dy >= UMBRAL; y0 = null; dy = 0;
    if (!llega) { quitar(); return; }
    cargando = true; tira.classList.add('girando'); tira.style.opacity = '1'; tira.style.transform = reducido() ? '' : `translateY(${UMBRAL * 0.6}px)`;
    if (reducido()) tostada('Actualizando…');
    await refrescar(true);
    cargando = false; quitar();
  };
  document.addEventListener('touchend', soltar); document.addEventListener('touchcancel', soltar);
})();

// Un toque en un aviso del móvil: el service worker nos dice a qué sitio ir.
navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.ir && /^#\/[\w\-./%]*$/.test(e.data.ir)) { location.hash = e.data.ir; refrescar(); } });

aplicarTema();
pintarBarra();
marca();
addEventListener('hashchange', pintar);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refrescar(); });
setInterval(() => { if (!document.hidden) refrescar(); }, 30_000);
if (!location.hash) history.replaceState(null, '', '#/hoy');
refrescar();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
