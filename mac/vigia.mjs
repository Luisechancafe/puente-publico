// Vigía de encargos SIN IA: mira el flujo stream-json de cada encargo y avisa de lo que se ve torcido.
// Adaptado de Suparagent (Apache-2.0), backend/app/services/sentinel.py (retry_loop, repeated_denial, tool_error).
// No llama a ningún modelo, no cambia nada del encargo, y nunca guarda lo que la sesión leyó o escribió:
// solo el nombre de la herramienta y cuántas veces.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const UMBRALES = {
  sin_moverse_min: 20, // sin ninguna línea nueva. shortcut: un comando muy largo (build, pruebas) puede dar un falso aviso; subir con config.vigia
  bucle: 4,            // la misma herramienta con la misma entrada, seguida
  negaciones: 2,       // la misma llamada negada por el candado (Suparagent: REPEATED_DENIAL_MIN)
  fallos: 3,           // la misma herramienta fallando igual (Suparagent: RETRY_LOOP_MIN)
};
const NEGADO = /permission|denied|haven't granted|not allowed|blocked|prohibid|bloquead|no tienes permiso/i;
const hash = (x) => createHash('sha256').update(JSON.stringify(x ?? null)).digest('hex').slice(0, 12);
// El error sin lo propio de este trabajo (rutas, números, citas), para que dos veces el mismo fallo se lean igual.
export const normalizar = (t) => String(t).replace(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g, '<q>').replace(/(?:~|\.{0,2})?(?:\/[^\s/:'",)]+)+\/?/g, '<ruta>')
  .replace(/\d+/g, '<n>').replace(/\s+/g, ' ').trim().slice(0, 80);
const textoDe = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join(' ') : '');

export class Vigia {
  constructor({ umbrales = {}, alAviso = () => {}, ahora = () => Date.now() } = {}) {
    this.u = { ...UMBRALES, ...umbrales }; this.alAviso = alAviso; this.ahora = ahora;
    this.encargos = new Map();
  }

  #estado(e) {
    if (!this.encargos.has(e.id)) {
      this.encargos.set(e.id, { sesion: e.sesion, ultimo: this.ahora(), llamadas: new Map(), clave: null, seguidas: 0,
        negadas: new Map(), fallos: new Map(), avisados: new Set(), usadas: new Set() });
    }
    return this.encargos.get(e.id);
  }

  #avisar(id, st, tipo, clave, texto) {
    const marca = `${tipo}:${clave}`;
    if (st.avisados.has(marca)) return;
    st.avisados.add(marca);
    this.alAviso({ tipo, id, sesion: st.sesion, texto, hora: new Date(this.ahora()).toISOString() });
  }

  // Una línea del stream-json de ese encargo.
  linea(e, texto) {
    const st = this.#estado(e);
    st.ultimo = this.ahora();
    for (const k of [...st.avisados]) if (k.startsWith('parado:')) st.avisados.delete(k); // se movió: puede volver a avisar si se para otra vez
    let j;
    try { j = JSON.parse(texto); } catch { return; }
    const contenido = Array.isArray(j?.message?.content) ? j.message.content : [];
    if (j?.type === 'assistant') {
      for (const c of contenido) {
        if (c?.type !== 'tool_use' || c.name === 'StructuredOutput') continue;
        const clave = `${c.name}|${hash(c.input)}`;
        st.usadas.add(c.name);
        st.llamadas.set(c.id, { nombre: c.name, clave });
        st.seguidas = clave === st.clave ? st.seguidas + 1 : 1;
        st.clave = clave;
        if (st.seguidas >= this.u.bucle) this.#avisar(e.id, st, 'bucle', clave, `Repite ${st.seguidas} veces la misma acción (${c.name}) sin avanzar.`);
      }
    } else if (j?.type === 'user') {
      for (const c of contenido) {
        if (c?.type !== 'tool_result' || c.is_error !== true) continue;
        const llamada = st.llamadas.get(c.tool_use_id) ?? { nombre: 'una herramienta', clave: c.tool_use_id };
        const t = textoDe(c.content);
        if (NEGADO.test(t)) {
          const n = (st.negadas.get(llamada.clave) ?? 0) + 1; st.negadas.set(llamada.clave, n);
          if (n >= this.u.negaciones) this.#avisar(e.id, st, 'negaciones', llamada.clave, `El candado negó ${n} veces lo mismo (${llamada.nombre}) y sigue pidiéndolo.`);
        } else {
          const clave = `${llamada.nombre}|${normalizar(t)}`;
          const n = (st.fallos.get(clave) ?? 0) + 1; st.fallos.set(clave, n);
          if (n >= this.u.fallos) this.#avisar(e.id, st, 'fallos', clave, `${llamada.nombre} falla ${n} veces igual.`);
        }
      }
    }
  }

  // Cada pocos segundos: avisa de los que llevan demasiado sin moverse.
  revisar() {
    for (const [id, st] of this.encargos) {
      const min = (this.ahora() - st.ultimo) / 60000;
      if (min >= this.u.sin_moverse_min) this.#avisar(id, st, 'parado', 'x', `Lleva ${Math.floor(min)} min sin moverse.`);
    }
  }

  usadas(id) { return this.encargos.get(id)?.usadas ?? new Set(); }
  cerrar(id) { this.encargos.delete(id); }
}
// Deja el aviso donde la app lo puede leer (vigia.json, los 50 últimos) y en el registro, con el mismo formato que «falta».
// Sin osascript ni ntfy: no hace falta que nadie esté delante.
export function guardarAviso(dir, aviso, log = () => {}) {
  const f = path.join(dir, 'vigia.json');
  let datos = { avisos: [] };
  try { datos = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
  const avisos = [...(Array.isArray(datos.avisos) ? datos.avisos : []), aviso].slice(-50);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ actualizado: aviso.hora, avisos }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, f);
  log('vigia', aviso.tipo, aviso.id, `${aviso.sesion} · ${aviso.texto}`);
}

// Aviso a todos los dispositivos: config.avisar = ["orden", "arg", …] (sin shell); se le añaden título y texto.
// Si la app está en otro Mac: ["ssh","usuario@mac-casa","/ruta/a/node","<carpeta de la app>/herramientas/avisar.mjs"].
export function avisarDispositivos(orden, aviso, lanzar = spawn) {
  if (!Array.isArray(orden) || !orden.length || !orden.every((x) => typeof x === 'string')) return false;
  const titulo = `Puente · ${aviso.tipo}`.slice(0, 80), texto = `${aviso.sesion ?? ''} · ${aviso.texto ?? ''}`.slice(0, 300);
  // por ssh los argumentos pasan por la shell remota: se citan
  const cita = (t) => (orden[0] === 'ssh' ? `'${t.replace(/'/g, "'\\''")}'` : t);
  try { const h = lanzar(orden[0], [...orden.slice(1), cita(titulo), cita(texto), '#/hoy'], { stdio: 'ignore', detached: true }); h.on?.('error', () => {}); h.unref?.(); return true; } catch { return false; }
}
