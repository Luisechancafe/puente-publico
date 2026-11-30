// Lo que enseña la app de Puente. Todo se LEE; nada de aquí escribe fuera de la carpeta de la app (<centro>/app/).
//   <centro>/*/avisos.jsonl       avisos: { clave, nivel: mal|atento, titulo, texto, pasos?, hora? }
//   cola del Puente (copia en disco, solo lectura): { hora, encargos: [{ id, sesion, proyecto, estado, texto, resumen?, ... }] }
// Lo que falta se rellena con datos de EJEMPLO, marcados como tales (ejemplo: true).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { avisosEjemplo, colaEjemplo } from './ejemplo.mjs';
import { huella } from './webauthn.mjs';

// La copia de la cola del Puente (la escribe exportador-cola.mjs cada minuto). Más vieja que esto: se dice.
export const COLA_VIEJA = 10 * 60_000;
export const NIVEL_ENCARGO = { 1: 'Sin riesgo', 2: 'Se puede deshacer', 3: 'Importante' };

const leerJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return undefined; } };
const lineas = (f) => { try { return readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { return []; } };
const carpetas = (d) => { try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
const t = (iso) => { const n = Date.parse(iso); return Number.isFinite(n) ? n : 0; };

export function rutas(centro, cola) {
  return { centro, app: join(centro, 'app'), cola: cola ?? join(centro, 'puente', 'cola.json'),
    decisiones: join(centro, 'app', 'decisiones.jsonl'), avisosApp: join(centro, 'app', 'avisos.json'), llaves: join(centro, 'app', 'llaves.json') };
}

const orden = (n) => ({ mal: 0, atento: 1 })[n] ?? 2;

// La cola. Cuatro casos, y cada uno se dice:
//   no hay fichero → EJEMPLO (o vacía, sin ejemplo) · roto → vacía y «Mal» (nunca ejemplo: taparía el fallo)
//   viejo (más de COLA_VIEJA) → se enseña, con aviso; el Puente rechaza el «sí» si el encargo cambió · bien → tal cual.
export function leerCola(r, ahora, conEjemplo) {
  if (!existsSync(r.cola)) {
    return conEjemplo ? { ejemplo: true, estado: 'ejemplo', ...colaEjemplo(ahora) } : { ejemplo: false, estado: 'falta', hora: null, encargos: [], falta: true };
  }
  const c = leerJson(r.cola);
  if (!c || typeof c !== 'object' || !Array.isArray(c.encargos)) return { ejemplo: false, estado: 'rota', hora: null, encargos: [] };
  // Sin «hora» (fichero escrito a mano) no se sabe su edad: se enseña sin más. El exportador siempre la pone.
  const vieja = !!t(c.hora) && ahora - t(c.hora) > COLA_VIEJA;
  return { ejemplo: false, estado: vieja ? 'vieja' : 'ok', hora: c.hora ?? null, fuente: c.fuente ?? null,
    candado: c.candado ?? null, encargos: c.encargos, equipos: Array.isArray(c.equipos) ? c.equipos : [] };
}

export function leerAvisos(r, ahora, conEjemplo) {
  const porClave = new Map();
  for (const d of [...carpetas(r.centro).filter((x) => x !== 'app'), '.']) {
    for (const a of lineas(join(r.centro, d, 'avisos.jsonl'))) {
      if (a && typeof a.clave === 'string' && typeof a.titulo === 'string') porClave.set(a.clave, { ...a, pieza: a.pieza ?? (d === '.' ? null : d) });
    }
  }
  let lista = [...porClave.values()];
  const ejemplo = !lista.length && conEjemplo;
  if (ejemplo) lista = avisosEjemplo(ahora);
  const app = leerJson(r.avisosApp) ?? {};
  const vivos = lista.filter((a) => { const e = app[a.clave]; return !e || (!e.cerrado && !(t(e.hasta) > ahora)); });
  return { ejemplo, lista: vivos.map((a) => ({ clave: a.clave, nivel: a.nivel === 'mal' ? 'mal' : 'atento', titulo: String(a.titulo).slice(0, 140),
    texto: String(a.texto ?? '').slice(0, 600), pasos: Array.isArray(a.pasos) ? a.pasos.slice(0, 6).map(String) : [], hora: a.hora ?? null, pieza: a.pieza ?? null, ejemplo: !!a.ejemplo }))
    .sort((a, b) => orden(a.nivel) - orden(b.nivel) || t(b.hora) - t(a.hora)) };
}

export function leerDecisiones(r) { return lineas(r.decisiones); }

// Huella de lo que se aprueba: si el texto del encargo cambia, la firma vieja ya no vale.
// Con copia real del Puente también va su versión (`actualizado`) y el Mac: lo que se firma es justo lo que el Puente confirmará.
// Si el «sí» permite una orden frenada (accion_pendiente), la orden exacta también entra: lo que se firma es lo que se ha leído.
export const huellaEncargo = (e) => huella({ id: e.id, sesion: e.sesion, proyecto: e.proyecto ?? null, texto: e.texto ?? '', contexto: e.contexto ?? null,
  ...(e.actualizado ? { equipo: e.equipo ?? null, actualizado: e.actualizado } : {}),
  ...(e.accion_pendiente ? { accion: { comando: e.accion_pendiente.comando ?? null, sha256: e.accion_pendiente.sha256 ?? null } } : {}) });
// La orden frenada, solo si está ENTERA: su sha256 tiene que salir del texto que se va a enseñar (el Mac permite la orden con esa huella, no otra).
export function accionEntera(e) {
  const a = e.accion_pendiente;
  if (!a || typeof a.comando !== 'string' || !a.comando || typeof a.sha256 !== 'string') return null;
  return createHash('sha256').update(a.comando).digest('hex') === a.sha256 ? { comando: a.comando, sha256: a.sha256 } : null;
}
// Una respuesta a una pregunta (tipo «respuesta») puede ser el permiso de una orden frenada. Sin la orden entera delante, desde aquí no se aprueba.
export const SIN_ORDEN = 'No puedo enseñarte entera la orden que esto permite, así que aquí no se puede aprobar. Di que no y pide que te lo pregunte otra vez.';
// Solo si hay orden pendiente y no llegó entera; el buzón además exige accion_sha256 (409 si falta).
const sinOrden = (e) => e.accion_pendiente != null && !accionEntera(e);
// Cada tarea que trabaja o espera, en tres líneas: qué busca, qué hace ahora y qué espera de ti. Las ya decididas aquí no salen como «esperando».
const FRASE_AHORA = { pendiente: 'En la lista, esperando su turno', esperando: 'En la lista, esperando su turno', en_curso: 'Trabajando ahora mismo',
  pausado: 'En pausa', entregado: 'Terminando: entregando el resultado', por_confirmar: 'Parada: no empieza sin tu permiso', duda: 'Parada: te hace una pregunta' };
const PESO = { por_confirmar: 0, duda: 0, en_curso: 1, entregado: 1, pendiente: 2, esperando: 2, pausado: 3 };
const resumirTexto = (x, n) => { const t = String(x ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
export function sesionesDe(encargos, aprobar, dudas, ejemplo) {
  const pide = new Set([...aprobar, ...dudas].map((x) => x.id));
  return encargos.filter((e) => e && typeof e.id === 'string' && FRASE_AHORA[e.estado] && (!['por_confirmar', 'duda'].includes(e.estado) || pide.has(e.id)))
    .map((e) => {
      const duda = e.estado === 'duda', permiso = e.estado === 'por_confirmar';
      return { id: e.id, nombre: String(e.sesion || 'Tarea sin nombre'), equipo: e.equipo ?? null, estado: e.estado, ejemplo: !!e.ejemplo || !!ejemplo,
        busca: resumirTexto(e.texto || e.resumen, 160) || 'Sin descripción', ahora: FRASE_AHORA[e.estado],
        espera: permiso ? 'Tu permiso para empezar' : duda ? `Tu respuesta: ${resumirTexto(e.resumen, 100)}` : null,
        ir: permiso || duda ? `encargos/${encodeURIComponent(e.id)}` : null };
    }).sort((a, b) => PESO[a.estado] - PESO[b.estado]).slice(0, 30);
}

export const huellaDuda = (e) => huella({ id: e.id, pregunta: e.resumen ?? '' });

export function construir({ centro, cola, ahora = Date.now(), ejemplo = true }) {
  const r = rutas(centro, cola);
  const c = leerCola(r, ahora, ejemplo);
  const avisos = leerAvisos(r, ahora, ejemplo);
  const decididas = new Set(leerDecisiones(r).map((d) => `${d.id}|${d.huella}`));

  const aprobar = [], dudas = [];
  for (const e of c.encargos) {
    if (!e || typeof e.id !== 'string') continue;
    const base = { id: e.id, sesion: String(e.sesion ?? ''), proyecto: e.proyecto ?? null, equipo: e.equipo ?? null, modelo: e.modelo ?? null,
      esfuerzo: e.esfuerzo ?? null, creado: e.creado ?? null, actualizado: e.actualizado ?? null, ejemplo: !!e.ejemplo || c.ejemplo };
    if (e.estado === 'por_confirmar') {
      const h = huellaEncargo(e);
      if (!decididas.has(`${e.id}|${h}`)) aprobar.push({ ...base, texto: String(e.texto ?? ''), contexto: e.contexto ?? null, nivel: e.nivel ?? null,
        nivelTexto: NIVEL_ENCARGO[e.nivel] ?? null, quien: e.quien ?? null, huella: h, accion: accionEntera(e), noAprobable: sinOrden(e) ? SIN_ORDEN : null });
    } else if (e.estado === 'duda') {
      const h = huellaDuda(e);
      if (!decididas.has(`${e.id}|${h}`)) dudas.push({ ...base, pregunta: String(e.resumen ?? ''), opciones: Array.isArray(e.opciones) ? e.opciones.slice(0, 4).map(String) : [],
        texto: String(e.texto ?? ''), huella: h });
    }
  }
  const enMarcha = c.encargos.filter((e) => e && ['pendiente', 'esperando', 'entregado', 'en_curso', 'pausado'].includes(e.estado)).length;
  const hace = c.hora ? Math.round((ahora - t(c.hora)) / 60_000) : null;
  const avisoCola = c.estado === 'rota' ? { nivel: 'mal', titulo: 'No puedo leer la lista de tareas', texto: 'El fichero de la lista está roto. No enseño tareas hasta que se arregle.' }
    : c.estado === 'vieja' ? { nivel: 'atento', titulo: 'La lista de tareas no se actualiza', texto: `Lo último es de hace ${hace} min. Puede que ya haya cambiado.` } : null;

  // «Hoy»: lo que le toca al dueño, por orden. Si no hay nada: «Todo bien».
  const cosas = [
    ...(avisoCola?.nivel === 'mal' ? [{ tipo: 'cola', ...avisoCola, ir: 'encargos', boton: 'Ver', ejemplo: false }] : []),
    ...avisos.lista.filter((a) => a.nivel === 'mal').map((a) => ({ tipo: 'aviso', nivel: 'mal', titulo: a.titulo, texto: a.texto, origen: a.pieza ?? null, hora: a.hora, ir: `avisos/${encodeURIComponent(a.clave)}`, boton: 'Ver qué hacer', ejemplo: a.ejemplo })),
    ...dudas.map((d) => ({ tipo: 'duda', id: d.id, nivel: 'tuyo', titulo: d.pregunta || `${d.sesion} te pregunta algo`, texto: d.sesion, ir: `encargos/${encodeURIComponent(d.id)}`, boton: 'Contestar', ejemplo: d.ejemplo })),
    ...aprobar.map((e) => ({ tipo: 'encargo', id: e.id, nivel: 'tuyo', titulo: `«${e.sesion}» espera tu sí`, texto: e.texto, ir: `encargos/${encodeURIComponent(e.id)}`, boton: 'Revisar', ejemplo: e.ejemplo })),
    ...(avisoCola?.nivel === 'atento' ? [{ tipo: 'cola', ...avisoCola, ir: 'encargos', boton: 'Ver', ejemplo: false }] : []),
    ...avisos.lista.filter((a) => a.nivel === 'atento').map((a) => ({ tipo: 'aviso', nivel: 'atento', titulo: a.titulo, texto: a.texto, origen: a.pieza ?? null, hora: a.hora, ir: `avisos/${encodeURIComponent(a.clave)}`, boton: 'Ver', ejemplo: a.ejemplo })),
  ];

  return {
    hora: new Date(ahora).toISOString(),
    ejemplo: { cola: c.ejemplo, avisos: avisos.ejemplo },
    hoy: { todoBien: cosas.length === 0, cosas: cosas.slice(0, 3), todas: cosas.slice(0, 40), total: cosas.length, enMarcha },
    sesiones: sesionesDe(c.encargos, aprobar, dudas, c.ejemplo),
    aprobar, dudas, avisos: avisos.lista, colaHora: c.hora,
    cola: { estado: c.estado, hora: c.hora, real: c.fuente === 'puente', aviso: avisoCola },
  };
}
