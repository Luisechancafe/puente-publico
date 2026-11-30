// Marca única por encargo (2.1): un encargo repetido no arranca dos veces.
// Dos formas de ser «el mismo»: la misma marca que manda quien lo manda, o el mismo texto, proyecto y sesión mientras
// el primero sigue vivo. Un encargo interrumpido (en curso, o ya entregado al Mac) NO se vuelve a lanzar solo:
// el buzón solo reencola lo «entregado» que el Mac ni llegó a empezar, y el Mac apunta en vistos.json lo que empezó.
import type { Encargo } from "./protocolo";

export const VIVOS_DUP = ["por_confirmar", "pendiente", "esperando", "entregado", "en_curso", "pausado"];

type Fila = { id: string; estado: string; payload: string };

/** Mismo texto, contexto, proyecto nuevo y modo de lectura (la sesión y el equipo ya vienen filtrados por la consulta). */
export function mismoEncargo(a: Pick<Encargo, "texto" | "contexto" | "nueva" | "solo_lectura">, payload: string): boolean {
  let b: Partial<Encargo>;
  try { b = JSON.parse(payload) as Partial<Encargo>; } catch { return false; }
  return b.texto === a.texto && (b.contexto ?? null) === (a.contexto ?? null)
    && (b.nueva?.proyecto ?? null) === (a.nueva?.proyecto ?? null) && (b.nueva?.rama ?? null) === (a.nueva?.rama ?? null)
    && (b.solo_lectura === true) === (a.solo_lectura === true);
}

export const buscarRepetido = (filas: Fila[], datos: Pick<Encargo, "texto" | "contexto" | "nueva" | "solo_lectura">) =>
  filas.find((f) => VIVOS_DUP.includes(f.estado) && mismoEncargo(datos, f.payload));
