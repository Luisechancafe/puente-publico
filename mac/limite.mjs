// Uso del plan mensual (2.7): el Puente no recoge encargos nuevos al acercarse al límite.
// Fuente fiable y gratis: la línea `rate_limit_event` que Claude Code escribe en el stream-json de cada encargo
// (unifiedWindows.<ventana>.utilization, de 0 a 1, y resetsAt en segundos). Se guarda el último dato visto.
// Respaldo: ~/.claude/plan-uso.json, que la barra de estado escribe mientras haya una sesión abierta (used_percentage 0-100).
import fs from 'node:fs';
import path from 'node:path';

// five_hour = ventana de 5 horas; el resto (seven_day, seven_day_opus…) se trata como semana.
export const UMBRAL = { cinco_horas: 0.9, semana: 0.95 };
const MAX_EDAD_MS = 12 * 3600 * 1000; // sin datos más recientes que esto, se ignora (si no, un 90 % viejo bloquearía para siempre)

// Línea del stream → { ventanas: { five_hour: { uso, resetsAt }, … } } o null.
export function leerEvento(linea) {
  if (!linea.includes('rate_limit_event')) return null;
  let j;
  try { j = JSON.parse(linea); } catch { return null; }
  if (j?.type !== 'rate_limit_event') return null;
  const info = j.rate_limit_info ?? {};
  const ventanas = {};
  for (const [k, v] of Object.entries(info.unifiedWindows ?? {})) {
    if (typeof v?.utilization === 'number') ventanas[k] = { uso: v.utilization, resetsAt: v.resetsAt ?? null };
  }
  if (!Object.keys(ventanas).length && typeof info.utilization === 'number' && info.rateLimitType) {
    ventanas[info.rateLimitType] = { uso: info.utilization, resetsAt: info.resetsAt ?? null };
  }
  return Object.keys(ventanas).length ? { ventanas } : null;
}

export function leerPlanUso(fichero) {
  try {
    const d = JSON.parse(fs.readFileSync(fichero, 'utf8'));
    const ventanas = {};
    for (const [k, v] of Object.entries(d.rate_limits ?? {})) {
      if (typeof v?.used_percentage === 'number') ventanas[k] = { uso: v.used_percentage / 100, resetsAt: v.resets_at ?? null };
    }
    return { ts: d.ts * 1000, ventanas };
  } catch { return null; }
}

export function guardarLimite(dir, ventanas, ahora = Date.now()) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'limite.json');
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ts: ahora, ventanas }), { mode: 0o600 });
  fs.renameSync(tmp, f);
}

// Junta las fuentes (la más reciente de cada ventana gana) y dice si hay que dejar de recoger encargos.
// → { pausar: bool, motivo: string|null }. Una ventana ya renovada (resetsAt pasado) no cuenta.
export function decidirLimite(fuentes, umbral = {}, ahora = Date.now()) {
  const u = { ...UMBRAL, ...umbral };
  const mejor = {};
  for (const f of fuentes) {
    if (!f?.ventanas || !(ahora - f.ts < MAX_EDAD_MS)) continue;
    for (const [k, v] of Object.entries(f.ventanas)) if (!mejor[k] || f.ts > mejor[k].ts) mejor[k] = { ...v, ts: f.ts };
  }
  for (const [k, v] of Object.entries(mejor)) {
    if (v.resetsAt && v.resetsAt * 1000 <= ahora) continue;
    const tope = k.startsWith('five') ? u.cinco_horas : u.semana;
    if (v.uso >= tope) {
      const hasta = v.resetsAt ? ` Se renueva sobre las ${new Date(v.resetsAt * 1000).toLocaleString('es-ES', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })}.` : '';
      return { pausar: true, motivo: `Plan al ${Math.round(v.uso * 100)} % (${k.startsWith('five') ? 'ventana de 5 horas' : 'semana'}), tope ${Math.round(tope * 100)} %. No recojo encargos nuevos.${hasta}` };
    }
  }
  return { pausar: false, motivo: null };
}
