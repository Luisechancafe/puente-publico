import { z } from "zod";

export const equipoSchema = z.string().regex(/^[a-z0-9-]{1,30}$/u);
export const sesionSchema = z.string().regex(/^[\p{L}\p{N} _-]{1,40}$/u);
export const modeloSchema = z.enum(["opus", "sonnet", "haiku", "fable"]);
export const esfuerzoSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export const idSchema = z.string().regex(/^enc_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
export const textoSchema = z.string().max(20_000);
// El contrato usa identificadores de proyecto, nunca rutas. No se inventa un máximo.
export const proyectoSchema = z.string().min(1).max(40).regex(/^[\p{L}\p{N}_-]+$/u);
const ramaSchema = z.string().min(1).max(200);
const destino = { sesion: sesionSchema, equipo: equipoSchema.default("mac-1") };
const ajustes = { modelo: modeloSchema.optional(), esfuerzo: esfuerzoSchema.optional() };

export const toolSchemas = {
  ver_sesiones: z.strictObject({}),
  mandar_encargo: z.strictObject({
    ...destino, texto: textoSchema, contexto: z.string().max(10_000).optional(),
    ...ajustes, nueva_proyecto: proyectoSchema.optional(), nueva_rama: ramaSchema.optional(),
    // Solo leer y contestar: empieza sin «Mándalo» y el Mac lo lanza sin herramientas que cambien nada.
    solo_lectura: z.boolean().optional(),
    // Marca única: el mismo valor dos veces devuelve el encargo que ya existe en vez de crear otro.
    marca: z.string().min(1).max(80).optional(),
  }).refine((v) => !v.nueva_rama || !!v.nueva_proyecto, {
    message: "nueva_rama requiere nueva_proyecto", path: ["nueva_rama"],
  }),
  ver_estado: z.strictObject({ id: idSchema.optional(), sesion: sesionSchema.optional() })
    .refine((v) => Boolean(v.id) !== Boolean(v.sesion), { message: "Indica id o sesion, solo uno" }),
  leer_resultado: z.strictObject({ id: idSchema }),
  responder_duda: z.strictObject({ id: idSchema, respuesta: textoSchema }),
  cambiar_modelo: z.strictObject({ ...destino, modelo: modeloSchema, esfuerzo: esfuerzoSchema.optional() }),
  ver_cola: z.strictObject({ equipo: equipoSchema.optional(), desde: z.iso.datetime().optional() }),
  cancelar_encargo: z.strictObject({ id: idSchema }),
  editar_encargo: z.strictObject({ id: idSchema, texto: textoSchema.min(1) }),
  mover_en_cola: z.strictObject({ id: idSchema, direccion: z.enum(["subir", "bajar"]) }),
  mover_a_equipo: z.strictObject({ id: idSchema, equipo: equipoSchema }),
  cerrar_colgado: z.strictObject({ id: idSchema }),
  cerrar_colgados: z.strictObject({ equipo: equipoSchema.optional() }),
  pausar_encargo: z.strictObject({ id: idSchema }),
  parar_encargo: z.strictObject({ id: idSchema }),
  retomar_encargo: z.strictObject({ id: idSchema }),
  ver_pasaron_solos: z.strictObject({ desde: z.iso.datetime().optional() }),
};
export const LECTURAS: ToolName[] = ["ver_sesiones", "ver_estado", "leer_resultado", "ver_cola", "ver_pasaron_solos"];
export type ToolName = keyof typeof toolSchemas;

export const ESTADOS = ["por_confirmar", "pendiente", "entregado", "en_curso", "duda", "esperando", "hecho", "fallo", "cancelado", "pausado"] as const;
export const estadoSchema = z.enum(ESTADOS);
export type Estado = z.infer<typeof estadoSchema>;
export const macEstadoSchema = z.strictObject({
  id: idSchema,
  // «pendiente» = el Mac devuelve a la cola lo que recibió y no puede empezar (solo desde «entregado»).
  estado: estadoSchema.exclude(["por_confirmar", "entregado", "cancelado"]),
  resumen: textoSchema.optional(),
  // nullish: si Claude sale sin JSON, el Mac manda null; antes eso daba 400 y el encargo se quedaba «en_curso».
  coste_usd: z.number().finite().nonnegative().nullish(),
  session_id: z.string().min(1).max(100).nullish(),
  // Buzón 4: con «duda», la acción exacta que el Mac frenó y que espera la cara (candado por acción).
  accion_pendiente: z.strictObject({ comando: z.string().min(1).max(4000), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).optional(),
});
export const macSesionesSchema = z.strictObject({
  sesiones: z.array(z.strictObject({
    nombre: sesionSchema, proyecto: proyectoSchema, rama: ramaSchema.nullish(),
    estado: z.enum(["libre", "ocupada", "abierta"]),
    modelo: modeloSchema.nullish(), esfuerzo: esfuerzoSchema.nullish(),
  })).max(100).refine((v) => new Set(v.map((s) => s.nombre)).size === v.length, "Nombres de sesión duplicados"),
  // Mac versión 2: dice qué proyectos conoce (identificadores, nunca rutas).
  // Versión 3: sabe pausar y parar, y manda el progreso. Solo la manda a un buzón que dijo entenderla (cabecera X-Puente-Buzon).
  // Versión 4: tiene el candado por acción encendido (mira cada herramienta antes de ejecutarla).
  version: z.union([z.literal(2), z.literal(3), z.literal(4)]).optional(),
  proyectos: z.array(proyectoSchema).max(200).optional(),
});
const textoCorto = (n: number) => z.string().max(n);
/** Progreso en directo de un encargo (POST /mac/progreso). Sin historial; solo se escribe si cambia. */
export const macProgresoSchema = z.strictObject({
  id: idSchema,
  progreso: z.strictObject({
    paso: textoCorto(300).nullable(),
    archivos: z.array(textoCorto(300)).max(50),
    turnos: z.number().int().nonnegative(),
    coste_estimado_usd: z.number().finite().nonnegative().nullable(),
    tope_usd: z.number().finite().positive().nullable(),
  }),
});
export const appAccionSchema = z.strictObject({
  accion: z.enum(["confirmar", "cancelar", "editar", "subir", "bajar", "mover", "cerrar", "pausar", "parar", "retomar"]),
  id: idSchema, texto: textoSchema.min(1).optional(), equipo: equipoSchema.optional(),
  // «actualizado» que vio la app: si el encargo cambió después (p. ej. el chat lo editó), 409. Obligatorio al confirmar.
  actualizado: z.iso.datetime().optional(),
  // Al confirmar la respuesta que aprueba una acción frenada: la huella de la orden que la app enseñó (accion_pendiente.sha256).
  accion_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).refine((v) => v.accion !== "editar" || !!v.texto, { message: "editar requiere texto", path: ["texto"] })
  .refine((v) => v.accion !== "confirmar" || !!v.actualizado, { message: "confirmar requiere actualizado", path: ["actualizado"] })
  .refine((v) => v.accion !== "mover" || !!v.equipo, { message: "mover requiere equipo", path: ["equipo"] });

/** Ajuste del candado desde la app (contrato fijo con la app del Puente). */
export const appCandadoSchema = z.strictObject({ accion: z.literal("candado"), modo: z.enum(["accion", "apagado", "total"]) });

export type Encargo = {
  id: string;
  equipo: string;
  sesion: string;
  tipo: "encargo" | "respuesta" | "modelo";
  texto: string;
  contexto: string | null;
  modelo: z.infer<typeof modeloSchema> | null;
  esfuerzo: z.infer<typeof esfuerzoSchema> | null;
  nueva: { proyecto: string; rama: string | null } | null;
  solo_lectura?: true;
  creado: string;
};

/** Única representación firmada: orden del PROTOCOLO.md, sin estado ni firma. */
export function mensajeFirmado(e: Partial<Encargo>): string {
  return JSON.stringify({
    id: e.id ?? null, equipo: e.equipo ?? null, sesion: e.sesion ?? null,
    tipo: e.tipo ?? null, texto: e.texto ?? null, contexto: e.contexto ?? null,
    modelo: e.modelo ?? null, esfuerzo: e.esfuerzo ?? null,
    nueva: e.nueva ? { proyecto: e.nueva.proyecto, rama: e.nueva.rama ?? null } : null,
    creado: e.creado ?? null,
    // Solo se firma si es true: un Mac que no lo conoce da «firma no válida» y no ejecuta nada (falla seguro).
    ...(e.solo_lectura === true ? { solo_lectura: true } : {}),
  });
}

export function puedeCambiarEstado(actual: Estado, siguiente: Estado): boolean {
  if (actual === siguiente) return true; // Reintento del Mac.
  const transiciones: Record<Estado, Estado[]> = {
    por_confirmar: [], cancelado: [],
    pendiente: [],
    entregado: ["pendiente", "en_curso", "esperando", "hecho", "fallo"], // «hecho»: cambio de modelo
    en_curso: ["duda", "esperando", "hecho", "fallo", "pausado"],
    esperando: ["en_curso", "duda", "hecho", "fallo"],
    duda: [], hecho: [], fallo: [], pausado: [],
  };
  return transiciones[actual].includes(siguiente);
}
