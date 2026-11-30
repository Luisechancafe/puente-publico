#!/usr/bin/env node
// Exportador de la cola del Puente → disco, para que la app la lea.
//
//   node exportador-cola.mjs          una vuelta: lee /app/cola del Puente y escribe <centro>/puente/cola.json
//
// SOLO LEE el Puente (GET /app/cola: ni cambia nada ni escribe historial). Escribe solo:
//   <centro>/puente/cola.json        la cola (permisos 600). Sin llaves: solo los campos conocidos de cada encargo.
//   <centro>/estado/cola-puente.json latido { pieza, estado, detalle, hora }
// Si falla, NO toca cola.json: la App ve que se ha quedado vieja y lo dice.
// Interruptor: si existe <centro>/cola-puente.off, no pregunta al Puente (solo deja el latido «apagado»).
// Llave: Llavero (puente / app-llave) o PUENTE_APP_LLAVE. Dirección: PUENTE_URL (obligatoria: sin ella no pregunta a nadie y lo dice).
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crearPuente } from './lib/puente.mjs';

export const PIEZA = 'cola-puente';
export const MAX_ENCARGOS = 200, MAX_TEXTO = 20_000;
const ACCIONES = ['confirmar', 'cancelar', 'editar', 'subir', 'bajar', 'mover', 'cerrar', 'pausar', 'parar', 'retomar'];
const txt = (x, n = 300) => (typeof x === 'string' ? x.slice(0, n) : null);
const num = (x) => (Number.isFinite(x) ? x : null);
// La orden que el Mac frenó y que este «sí» permite (contrato del buzón: { comando, sha256 }). ENTERA: si se cortara, se aprobaría algo que no se ve.
// Lo que venga mal formado pasa como null: la app lo ve incompleto y no deja aprobar.
const accionPendiente = (a) => (a && typeof a === 'object'
  ? { comando: typeof a.comando === 'string' ? a.comando : null, sha256: typeof a.sha256 === 'string' && /^[0-9a-f]{64}$/.test(a.sha256) ? a.sha256 : null } : null);

// De lo que contesta el Puente, solo lo conocido y con su tipo. Nada se copia tal cual.
export function normalizarCola(r, ahora = Date.now()) {
  const encargos = (Array.isArray(r?.cola) ? r.cola : []).filter((e) => typeof e?.id === 'string' && e.id).slice(0, MAX_ENCARGOS).map((e) => ({
    id: txt(e.id, 100), equipo: txt(e.equipo, 40), sesion: txt(e.sesion, 200) ?? '', tipo: txt(e.tipo, 40), texto: txt(e.texto, MAX_TEXTO) ?? '',
    proyecto: txt(e.proyecto, 100), estado: txt(e.estado, 40), creado: txt(e.creado, 40), actualizado: txt(e.actualizado, 40),
    puesto: num(e.puesto), motivo: txt(e.motivo, 300), acciones: (Array.isArray(e.acciones) ? e.acciones : []).filter((a) => ACCIONES.includes(a)),
    nivel: [1, 2, 3].includes(e.nivel) ? e.nivel : null, coste_estimado: num(e.coste_estimado),
    ...('accion_pendiente' in e ? { accion_pendiente: accionPendiente(e.accion_pendiente) } : {}) }));
  const equipos = (Array.isArray(r?.equipos) ? r.equipos : []).slice(0, 10).filter((e) => typeof e?.equipo === 'string')
    .map((e) => ({ equipo: txt(e.equipo, 40), visto: txt(e.visto, 40), hace_segundos: num(e.hace_segundos), version: num(e.version) }));
  return { hora: new Date(ahora).toISOString(), fuente: 'puente', candado: r?.candado === true, encargos, equipos };
}

const escribir = (f, datos) => {
  writeFileSync(`${f}.tmp`, JSON.stringify(datos, null, 1) + '\n', { mode: 0o600 });
  renameSync(`${f}.tmp`, f);
};

export function latido(centro, estado, detalle, ahora = Date.now()) {
  mkdirSync(join(centro, 'estado'), { recursive: true });
  escribir(join(centro, 'estado', `${PIEZA}.json`), { pieza: PIEZA, estado, detalle: String(detalle).slice(0, 200), hora: new Date(ahora).toISOString() });
}

// Una vuelta. Devuelve { hecho, estado, detalle }. Nunca lanza: lo malo va al latido.
export async function exportar({ centro, puente, ahora = Date.now }) {
  if (existsSync(join(centro, `${PIEZA}.off`))) {
    latido(centro, 'atento', `Apagado a mano (${PIEZA}.off): la cola no se actualiza`, ahora());
    return { hecho: false, estado: 'apagado', detalle: 'interruptor puesto' };
  }
  try {
    const cola = normalizarCola(await puente.leerCola(), ahora());
    mkdirSync(join(centro, 'puente'), { recursive: true, mode: 0o700 });
    escribir(join(centro, 'puente', 'cola.json'), cola);
    const tuyos = cola.encargos.filter((e) => e.estado === 'por_confirmar').length;
    const detalle = `${cola.encargos.length} en la cola · ${tuyos} esperan tu sí${cola.candado ? '' : ' · candado apagado'}`;
    latido(centro, 'ok', detalle, ahora());
    return { hecho: true, estado: 'ok', detalle };
  } catch (e) {
    const detalle = `No pude leer la cola: ${e.message}`;
    try { latido(centro, 'mal', detalle, ahora()); } catch { /* sin disco: solo queda la salida */ }
    return { hecho: false, estado: 'mal', detalle };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const centro = process.env.PUENTE_APP_DIR ?? join(homedir(), '.puente-app');
  const r = await exportar({ centro, puente: crearPuente({ url: process.env.PUENTE_URL }) });
  console.log(`[${new Date().toISOString()}] ${PIEZA}: ${r.estado} · ${r.detalle}`);
  process.exit(r.estado === 'mal' ? 1 : 0);
}
