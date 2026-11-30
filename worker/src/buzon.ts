import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import type { Env } from "./env";
import { ErrorPeticion, errorPublico } from "./errores";
import {
  ESTADOS, appAccionSchema, appCandadoSchema, macEstadoSchema, macProgresoSchema, macSesionesSchema, mensajeFirmado, puedeCambiarEstado,
  sesionSchema, toolSchemas, type Encargo, type Estado, type ToolName,
} from "./protocolo";
import { equiposConfigurados, firmarEncargo, firmarTexto, loginPermitido } from "./seguridad";
import { buscarRepetido } from "./duplicados";
import { modoCandado, nivelDe, textoEtiquetas, totalForzado, type ModoApp, type Nivel } from "./niveles";

type FilaEncargo = {
  id: string; equipo: string; sesion: string; payload: string; firma: string;
  estado: Estado; creado: string; actualizado: string; entregado_ms: number | null;
  resumen: string | null; coste_usd: number | null; session_id: string | null; respuesta_id: string | null;
  orden: number; control: string | null; progreso: string | null; nivel: string | null;
  /** En una duda: la acción que el Mac frenó y espera la cara, JSON {comando, sha256}. */
  accion: string | null;
};
type AccionPendiente = { comando: string; sha256: string };
type Progreso = { paso: string | null; archivos: string[]; turnos: number; coste_estimado_usd: number | null; tope_usd: number | null };
type FilaSesiones = { equipo: string; sesiones: string; visto: string; version: number | null; proyectos: string | null };
const DIEZ_MINUTOS = 10 * 60 * 1000;
type ListaSesiones = z.infer<typeof macSesionesSchema>["sesiones"];
type InfoEquipo = { equipo: string; sesiones: ListaSesiones; visto: string | null; hace_segundos: number | null; version: number | null; proyectos: string[] | null };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- datos JSON; «unknown» no pasa por el RPC del Durable Object
type ResultadoHerramienta = Record<string, any>;
export type RespuestaHerramienta =
  | { ok: true; resultado: ResultadoHerramienta }
  | { ok: false; status: number; error: string };
type Accion = z.infer<typeof appAccionSchema>["accion"];

const tablaEncargos = (nombre: string) => `CREATE TABLE ${nombre} (
  id TEXT PRIMARY KEY, equipo TEXT NOT NULL, sesion TEXT NOT NULL,
  payload TEXT NOT NULL, firma TEXT NOT NULL,
  estado TEXT NOT NULL CHECK (estado IN (${ESTADOS.map((e) => `'${e}'`).join(",")})),
  creado TEXT NOT NULL, actualizado TEXT NOT NULL, entregado_ms INTEGER,
  resumen TEXT, coste_usd REAL, session_id TEXT, respuesta_id TEXT, orden INTEGER,
  control TEXT, progreso TEXT, nivel TEXT, accion TEXT
)`;
const SIN_EMPEZAR = ["por_confirmar", "pendiente", "esperando"];
// Candado: una respuesta a una duda abierta no espera el «Mándalo» si es corta y la duda es reciente. Va siempre a la
// misma sesión y Mac (sin «nueva»), y la duda solo la crea un Mac al terminar un encargo que ya pasó el candado.
const RESPUESTA_LIBRE_MAX = 2000;
const RESPUESTA_LIBRE_MS = 24 * 3600 * 1000;
// El Mac corta cualquier encargo a las 6 h (MAX_DURACION_MS) y avisa. Pasado esto con margen, un «en_curso» está colgado.
const COLGADO_MS = 6 * 3600 * 1000 + 15 * 60 * 1000;
const VIVOS = ["por_confirmar", "pendiente", "esperando", "entregado", "en_curso", "pausado"];
// Un Mac con más encargos trabajando que esto está lleno (MAX_A_LA_VEZ de mac/puente.mjs).
const MAC_LLENO = 8;
const VERSION_BUZON = "4"; // cabecera X-Puente-Buzon: 3 = progreso y control; 4 = candado por acción (accion_pendiente)
const TEXTO_RETOMAR = "Sigue donde lo dejaste: se pausó este trabajo y ahora se te pide que continúes.";
const TEXTO_RETOMAR_PARADO = "Sigue donde lo dejaste: se paró este trabajo. Lee NOTA-PARADA.md (si existe) para ver por dónde ibas y continúa.";
const TERMINADOS = ["hecho", "fallo", "duda", "cancelado"];
const noSchema = z.array(sesionSchema).max(100);
const desdeSchema = z.iso.datetime();
const SIETE_DIAS = 7 * 24 * 3600 * 1000; // «desde» más antiguo: cada fila leída cuenta para el cupo diario

export function proyectoDesconocido(equipo: string, proyecto: string, conocidos: string[]) {
  return `El ${equipo} no conoce el proyecto «${proyecto}». Conoce: ${conocidos.join(", ") || "ninguno"}. `
    + `Para darlo de alta: en ese Mac, añade en ~/.config/puente/config.json, dentro de "proyectos", `
    + `"${proyecto}": {"carpeta": "/ruta/del/repo"}, y reinicia su Puente cuando no trabaje nada `
    + `(launchctl kickstart -k gui/$(id -u)/com.puente.mac).`;
}

export function respuestaLibre(texto: string, duda: { estado: string; actualizado: string }, ahora = Date.now()) {
  return duda.estado === "duda" && texto.length <= RESPUESTA_LIBRE_MAX && ahora - Date.parse(duda.actualizado) < RESPUESTA_LIBRE_MS;
}

export class Buzon extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private modoApp: { modo: ModoApp; cambiado: string } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`${tablaEncargos("IF NOT EXISTS encargos")};
      CREATE TABLE IF NOT EXISTS sesiones (
        equipo TEXT PRIMARY KEY, sesiones TEXT NOT NULL, visto TEXT NOT NULL, version INTEGER, proyectos TEXT
      );
      CREATE TABLE IF NOT EXISTS ajustes (clave TEXT PRIMARY KEY, valor TEXT NOT NULL, cambiado TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS marcas (marca TEXT PRIMARY KEY, encargo_id TEXT NOT NULL, creado TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS historial (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, quien TEXT NOT NULL,
        accion TEXT NOT NULL, encargo_id TEXT, detalle TEXT NOT NULL
      );
    `);
    const columnas = (tabla: string) => this.sql.exec<{ name: string }>(`PRAGMA table_info(${tabla})`).toArray().map((c) => c.name);
    // Una sola respuesta por duda (añadida tras la revisión de seguridad; ALTER por si la tabla ya existía).
    if (!columnas("encargos").includes("respuesta_id")) this.sql.exec("ALTER TABLE encargos ADD COLUMN respuesta_id TEXT");
    // Estados nuevos (el CHECK no se puede cambiar con ALTER): se rehace la tabla una vez, copiando las columnas que
    // ya tenga. Fase 2 añadió «cancelado» y «orden» (si no había orden, orden = rowid conserva la cola: creado, rowid);
    // prioridad 2 añade «pausado», «control» y «progreso». El código anterior sigue funcionando con la tabla nueva.
    const [def] = this.sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'encargos'").toArray();
    if (!def.sql.includes("'pausado'")) {
      const viejas = columnas("encargos");
      const comunes = viejas.filter((c) => c !== "orden").join(", ");
      ctx.storage.transactionSync(() => {
        this.sql.exec(tablaEncargos("encargos_v2"));
        this.sql.exec(`INSERT INTO encargos_v2 (rowid, ${comunes}, orden)
          SELECT rowid, ${comunes}, ${viejas.includes("orden") ? "orden" : "rowid"} FROM encargos`);
        this.sql.exec("DROP TABLE encargos");
        this.sql.exec("ALTER TABLE encargos_v2 RENAME TO encargos");
      });
    }
    // Candado por niveles: el nivel calculado al crear (JSON sin texto del encargo). ALTER basta: no cambia el CHECK.
    if (!columnas("encargos").includes("nivel")) this.sql.exec("ALTER TABLE encargos ADD COLUMN nivel TEXT");
    // Candado por acción: lo que el Mac frenó y espera la cara (solo en dudas). El código anterior ignora la columna.
    if (!columnas("encargos").includes("accion")) this.sql.exec("ALTER TABLE encargos ADD COLUMN accion TEXT");
    // Modo elegido en la app. En memoria: hay una sola instancia del buzón y así no se lee una fila en cada vuelta del Mac.
    const [guardado] = this.sql.exec<{ valor: string; cambiado: string }>("SELECT valor, cambiado FROM ajustes WHERE clave = 'candado'").toArray();
    const v = appCandadoSchema.shape.modo.safeParse(guardado?.valor);
    this.modoApp = v.success ? { modo: v.data, cambiado: guardado.cambiado } : null;
    // Si se volvió al código viejo un tiempo, sus encargos quedaron sin «orden» (NULL va primero): al final de la cola.
    this.sql.exec("UPDATE encargos SET orden = rowid + (SELECT COALESCE(MAX(orden), 0) FROM encargos) WHERE orden IS NULL");
    const deSesiones = columnas("sesiones");
    if (!deSesiones.includes("version")) this.sql.exec("ALTER TABLE sesiones ADD COLUMN version INTEGER");
    if (!deSesiones.includes("proyectos")) this.sql.exec("ALTER TABLE sesiones ADD COLUMN proyectos TEXT");
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS cola_orden ON encargos(equipo, estado, orden);
      CREATE INDEX IF NOT EXISTS ultimos ON encargos(sesion, creado);
      CREATE INDEX IF NOT EXISTS entregados ON encargos(estado, entregado_ms);
      CREATE INDEX IF NOT EXISTS por_estado ON encargos(estado, actualizado);
      CREATE INDEX IF NOT EXISTS por_orden ON encargos(orden);
    `);
  }

  registrar(quien: string, accion: string, encargoId: string | null, detalle: Record<string, unknown>) {
    this.sql.exec("INSERT INTO historial (ts, quien, accion, encargo_id, detalle) VALUES (?, ?, ?, ?, ?)",
      new Date().toISOString(), quien, accion, encargoId, JSON.stringify(detalle));
  }

  private visto(equipo: string) {
    // Como mucho una escritura cada 30 s por Mac (antes, 2 cada 10 s): «da señal» mira 120 s.
    this.sql.exec(`INSERT INTO sesiones (equipo, sesiones, visto) VALUES (?, '[]', ?)
      ON CONFLICT(equipo) DO UPDATE SET visto = excluded.visto WHERE sesiones.visto < ?`,
    equipo, new Date().toISOString(), new Date(Date.now() - 30_000).toISOString());
  }

  private reencolar() {
    const filas = this.sql.exec<{ id: string }>(`UPDATE encargos
      SET estado = 'pendiente', entregado_ms = NULL, actualizado = ?
      WHERE estado = 'entregado' AND entregado_ms < ? RETURNING id`,
      new Date().toISOString(), Date.now() - DIEZ_MINUTOS).toArray();
    for (const fila of filas) this.registrar("sistema", "reencolar", fila.id, { motivo: "entregado más de 10 min" });
  }

  private async programarAlarma() {
    const [fila] = this.sql.exec<{ proxima: number | null }>(
      "SELECT MIN(entregado_ms) AS proxima FROM encargos WHERE estado = 'entregado'",
    ).toArray();
    if (fila.proxima !== null) await this.ctx.storage.setAlarm(fila.proxima + DIEZ_MINUTOS + 1);
    else await this.ctx.storage.deleteAlarm();
  }

  async alarm() {
    this.reencolar();
    await this.programarAlarma();
  }

  private buscar(id: string): FilaEncargo {
    const [fila] = this.sql.exec<FilaEncargo>("SELECT * FROM encargos WHERE id = ?", id).toArray();
    if (!fila) throw new ErrorPeticion(404, "Encargo no encontrado");
    return fila;
  }

  private estado(fila: FilaEncargo) {
    return {
      id: fila.id, equipo: fila.equipo, sesion: fila.sesion, estado: fila.estado,
      creado: fila.creado, actualizado: fila.actualizado, resumen: fila.resumen,
      coste_usd: fila.coste_usd, session_id: fila.session_id,
      control: fila.control ?? null, progreso: fila.progreso ? JSON.parse(fila.progreso) as Progreso : null,
      // En una duda: la acción exacta que espera la cara (se aprueba respondiendo «Sí» y confirmando en la app).
      ...(fila.accion && fila.estado === "duda" ? { accion_pendiente: JSON.parse(fila.accion) as AccionPendiente } : {}),
    };
  }

  private get modo() { return modoCandado(this.env, this.modoApp?.modo); }
  private get candado() { return this.modo !== "abierto"; }

  /**
   * Candado por acción . Decide si lo que crea o cambia el chat pasa solo («pendiente») o espera la
   * cara («por_confirmar»). Ya no frena por palabras: solo por lo estructural (proyecto de PROYECTOS_CARA, proyecto que no se sabe, sin rama
   * propia) y por el modo «total», donde solo pasan las excepciones de siempre (solo_lectura y respuesta corta a una
   * duda) y además sin ninguna etiqueta. La respuesta a una duda con una acción pendiente SIEMPRE espera la cara, en
   * cualquier modo: es la aprobación de esa acción.
   */
  private decidir(e: Pick<Encargo, "equipo" | "sesion" | "texto" | "contexto" | "nueva" | "solo_lectura">,
    respuestaCorta = false, extraEstricto = "", accionPendiente = false): { estado: "pendiente" | "por_confirmar"; nivel: Nivel | null } {
    const modo = this.modo;
    if (modo === "abierto" && !accionPendiente) return { estado: "pendiente", nivel: null };
    // Si la sesión ya existe en ese Mac, el Mac la usa e ignora «nueva»: se mide SU proyecto y SU rama.
    const existente = this.info(e.equipo)?.sesiones.find((s) => s.nombre === e.sesion);
    const proyecto = existente ? existente.proyecto : e.nueva?.proyecto ?? null;
    const exento = e.solo_lectura === true || respuestaCorta;
    const medido = nivelDe({ texto: e.texto, contexto: e.contexto, sesion: e.sesion, nueva: e.nueva, proyecto,
      soloLectura: e.solo_lectura === true, respuestaCorta, extraEstricto,
      sesionExiste: !!existente, ramaSesion: existente?.rama ?? null }, this.env.PROYECTOS_CARA);
    const motivos = modo === "abierto" ? [] : medido.motivos; // abierto (CANDADO=no) no mide nada, como siempre
    // Un Mac que aún no mira las acciones (Puente viejo, o con su candado apagado a mano) no tiene ese muro:
    // para él las palabras siguen frenando, como antes. Con «apagado» elegido en la app, no.
    if (modo === "accion" && medido.etiquetas.length && (this.info(e.equipo)?.version ?? 0) < 4) motivos.push("mac_sin_candado");
    if (accionPendiente) motivos.push("accion_pendiente");
    const nivel: Nivel = { ...medido, motivos, nivel: motivos.length ? "cara" : "solo" };
    const pasa = nivel.nivel === "solo" && (modo !== "total" || (exento && !nivel.etiquetas.length));
    // «paso: niveles» = pasó solo sin ser una excepción de siempre: si se pone el modo total, vuelve a esperar la cara.
    return { estado: pasa ? "pendiente" : "por_confirmar", nivel: { ...nivel, ...(pasa && !exento ? { paso: "niveles" } : {}) } };
  }

  /** Guarda el nivel en la fila y, si pasó solo, lo apunta en el registro (sin texto: grupos, sesión y hora). */
  private anotarNivel(id: string, d: { estado: string; nivel: Nivel | null }, origen: string) {
    if (!d.nivel) return;
    // El proyecto lo escribe el chat (nueva_proyecto): si trae una clave pegada, no se guarda.
    if (d.nivel.etiquetas.includes("secreto_pegado")) d = { ...d, nivel: { ...d.nivel, proyecto: "[oculto]" } };
    this.sql.exec("UPDATE encargos SET nivel = ? WHERE id = ?", JSON.stringify({ ...d.nivel, modo: this.modo }), id);
    if (d.estado !== "pendiente") return;
    const [f] = this.sql.exec<{ equipo: string; sesion: string; payload: string }>("SELECT equipo, sesion, payload FROM encargos WHERE id = ?", id).toArray();
    const detalle = { equipo: f.equipo, sesion: f.sesion, tipo: (JSON.parse(f.payload) as Encargo).tipo, nivel: "solo",
      por_que: d.nivel!.senales, proyecto: d.nivel!.proyecto, modo: this.modo, origen };
    this.registrar("candado", "paso_solo", id, detalle);
    console.log(JSON.stringify({ candado: "paso_solo", id, ...detalle })); // también en los registros de Cloudflare
  }

  /**
   * Interruptor puesto (modo total): lo que pasó solo por los niveles y aún no ha salido al Mac vuelve a esperar la cara.
   * Lo confirmado por quien administra el Puente y las excepciones de siempre no llevan «paso: niveles» y no se tocan.
   */
  private frenarSiTotal() {
    if (this.modo !== "total") return;
    const filas = this.sql.exec<{ id: string }>(`UPDATE encargos SET estado = 'por_confirmar', entregado_ms = NULL, actualizado = ?
      WHERE estado IN ('pendiente', 'esperando') AND json_extract(nivel, '$.paso') = 'niveles' RETURNING id`,
    new Date().toISOString()).toArray();
    for (const f of filas) this.registrar("candado", "frenado", f.id, { motivo: "candado total" });
  }

  /** Registro de lo que pasó solo, para que quien administra el Puente lo revise. Sin texto de los encargos. */
  private pasaronSolos(desde?: string) {
    const minimo = new Date(Date.now() - SIETE_DIAS).toISOString();
    const desdeIso = desde ? (desde > minimo ? desde : minimo) : new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const filas = this.sql.exec<{ ts: string; encargo_id: string; detalle: string }>(`SELECT ts, encargo_id, detalle FROM historial
      WHERE quien = 'candado' AND accion = 'paso_solo' AND ts >= ? ORDER BY id DESC LIMIT 500`, desdeIso).toArray();
    const estados = new Map(this.sql.exec<{ id: string; estado: string }>(`SELECT id, estado FROM encargos
      WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(filas.map((f) => f.encargo_id))).toArray().map((f) => [f.id, f.estado]));
    return { modo: this.modo, desde: desdeIso, total: filas.length,
      encargos: filas.map((f) => ({ id: f.encargo_id, hora: f.ts, ...JSON.parse(f.detalle) as Record<string, unknown>,
        estado_ahora: estados.get(f.encargo_id) ?? null })) };
  }
  private siguienteOrden() {
    return this.sql.exec<{ n: number }>("SELECT COALESCE(MAX(orden), 0) + 1 AS n FROM encargos").one().n;
  }

  private infoEquipos(): InfoEquipo[] {
    const filas = this.sql.exec<FilaSesiones>("SELECT * FROM sesiones").toArray();
    return Object.keys(equiposConfigurados(this.env.EQUIPOS)).map((equipo) => {
      const f = filas.find((s) => s.equipo === equipo);
      return { equipo, sesiones: f ? JSON.parse(f.sesiones) as ListaSesiones : [], visto: f?.visto ?? null,
        hace_segundos: f ? Math.max(0, Math.floor((Date.now() - Date.parse(f.visto)) / 1000)) : null,
        version: f?.version ?? null, proyectos: f?.proyectos ? JSON.parse(f.proyectos) as string[] : null };
    });
  }
  private info(equipo: string) { return this.infoEquipos().find((i) => i.equipo === equipo); }

  // Con un Mac versión 2 nadie guarda encargos en memoria: los «esperando» que quedaran de antes son cola normal.
  private estadosEnTurno(equipo: string) {
    return (this.info(equipo)?.version ?? 0) >= 2 ? ["pendiente", "esperando"] : ["pendiente"];
  }

  private async crear(datos: Omit<Encargo, "id" | "creado">, estado: "pendiente" | "por_confirmar" = "pendiente") {
    if (!Object.hasOwn(equiposConfigurados(this.env.EQUIPOS), datos.equipo)) {
      throw new ErrorPeticion(400, "Equipo no configurado");
    }
    const encargo: Encargo = { ...datos, id: `enc_${crypto.randomUUID()}`, creado: new Date().toISOString() };
    // Se firma antes de insertar: una clave incorrecta nunca deja un encargo entregable sin firma.
    const payload = mensajeFirmado(encargo);
    const firma = await firmarEncargo(encargo, this.env.FIRMA_PRIVADA);
    this.sql.exec(`INSERT INTO encargos
      (id, equipo, sesion, payload, firma, estado, creado, actualizado, orden)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      encargo.id, encargo.equipo, encargo.sesion, payload, firma, estado, encargo.creado, encargo.creado, this.siguienteOrden());
    return { id: encargo.id, estado };
  }

  // ---------- control de la cola (chat y app) ----------

  private noSePuede(fila: FilaEncargo, que: string): never {
    const por: Record<string, string> = {
      entregado: "el Mac lo está recogiendo ahora mismo", en_curso: "ya ha empezado", duda: "ya terminó con una duda",
      hecho: "ya terminó", fallo: "ya terminó", cancelado: "ya está cancelado",
      esperando: "lo tiene en memoria el programa viejo del Mac; solo se puede cancelar hasta que se reinicie el Puente",
      por_confirmar: "aún no está en la cola: primero «Mándalo»",
    };
    throw new ErrorPeticion(409, `No se puede ${que}: ${por[fila.estado] ?? fila.estado}.`);
  }

  /** Cambia una fila solo si sigue en el estado que se miró (entre medias pudo recogerla el Mac). */
  private actualizar(fila: FilaEncargo, campos: Record<string, unknown>): FilaEncargo {
    const claves = Object.keys(campos);
    const [nueva] = this.sql.exec<FilaEncargo>(
      `UPDATE encargos SET ${claves.map((k) => `${k} = ?`).join(", ")}, actualizado = ?
        WHERE id = ? AND estado = ? AND payload = ? RETURNING *`,
      ...Object.values(campos), new Date().toISOString(), fila.id, fila.estado, fila.payload,
    ).toArray();
    if (!nueva) throw new ErrorPeticion(409, "El encargo cambió mientras tanto. Vuelve a mirar la cola.");
    return nueva;
  }

  private async refirmar(fila: FilaEncargo, cambios: Partial<Encargo>) {
    const e: Encargo = { ...JSON.parse(fila.payload) as Encargo, ...cambios };
    return { payload: mensajeFirmado(e), firma: await firmarEncargo(e, this.env.FIRMA_PRIVADA) };
  }

  /** Por qué no se puede cerrar como colgado, o null si se puede. */
  private noColgado(f: FilaEncargo, infos = this.infoEquipos()): string | null {
    if (f.estado !== "en_curso") return "solo se cierran los que salen «en curso»";
    const horas = (Date.now() - Date.parse(f.actualizado)) / 3600_000;
    if (Date.now() - Date.parse(f.actualizado) < COLGADO_MS) return `empezó hace ${horas.toFixed(1)} h y puede seguir trabajando (el Mac corta a las 6 h)`;
    // Si el Mac dice que esa sesión trabaja, su encargo más nuevo «en curso» puede ser el de verdad: no se toca.
    const ocupada = infos.find((i) => i.equipo === f.equipo)?.sesiones.some((s) => s.nombre === f.sesion && s.estado === "ocupada");
    if (ocupada) {
      const [nuevo] = this.sql.exec<{ id: string }>(`SELECT id FROM encargos WHERE equipo = ? AND sesion = ? AND estado = 'en_curso'
        ORDER BY creado DESC, rowid DESC LIMIT 1`, f.equipo, f.sesion).toArray();
      if (nuevo?.id === f.id) return "el Mac dice que esa sesión está trabajando ahora";
    }
    return null;
  }

  private cerrarColgado(f: FilaEncargo, origen: "chat" | "app") {
    const motivo = this.noColgado(f);
    if (motivo) throw new ErrorPeticion(409, `No lo cierro: ${motivo}.`);
    const dias = Math.round((Date.now() - Date.parse(f.actualizado)) / 86400_000);
    return this.actualizar(f, { estado: "fallo", resumen: `Cerrado por ti (${origen === "app" ? "desde la app" : "desde el chat"}): `
      + `llevaba ${dias > 0 ? `${dias} días` : "más de 6 h"} «en curso» sin señal y el Mac nunca dijo cómo acabó. No se paró nada en el Mac.` });
  }

  private async controlar(origen: "chat" | "app", accion: Accion, id: string,
    extra: { texto?: string; equipo?: string; actualizado?: string; accion_sha256?: string } = {}) {
    const fila = this.buscar(id);
    if (extra.actualizado && extra.actualizado !== fila.actualizado && !(accion === "confirmar" && fila.estado === "pendiente")
      && !["pausar", "parar", "retomar"].includes(accion)) {
      throw new ErrorPeticion(409, "El mensaje ha cambiado desde que lo viste. Míralo otra vez.");
    }
    const turno = this.estadosEnTurno(fila.equipo);
    const tocable = fila.estado === "por_confirmar" || turno.includes(fila.estado);
    switch (accion) {
      case "cancelar": {
        // Un pausado también se puede abandonar (no está trabajando).
        if (!SIN_EMPEZAR.includes(fila.estado) && !(fila.estado === "pausado" && !fila.respuesta_id)) this.noSePuede(fila, "cancelar");
        return this.actualizar(fila, { estado: "cancelado", entregado_ms: null,
          resumen: `Cancelado por ti (${origen === "app" ? "desde la app" : "desde el chat"}) ${fila.estado === "pausado" ? "estando pausado" : "antes de empezar"}.` });
      }
      case "confirmar": {
        if (origen !== "app") throw new ErrorPeticion(403, "Solo quien administra el Puente confirma, desde su app.");
        if (fila.estado === "pendiente") return fila; // reintento
        if (fila.estado !== "por_confirmar") this.noSePuede(fila, "confirmar");
        // Si es la respuesta que aprueba una acción frenada, confirmar es aprobar ESA orden: la app tiene que mandar la
        // huella de la orden que enseñó. Sin ella (app vieja, que no la enseña) o con otra, no se confirma.
        const [duda] = this.sql.exec<{ accion: string }>("SELECT accion FROM encargos WHERE respuesta_id = ? AND accion IS NOT NULL", fila.id).toArray();
        if (duda && (JSON.parse(duda.accion) as AccionPendiente).sha256 !== extra.accion_sha256) {
          throw new ErrorPeticion(409, "Este «Mándalo» da permiso para una orden concreta, y la app no ha dicho cuál ha enseñado. Actualiza la app, mira la orden entera y vuelve a intentarlo.");
        }
        // «creado» = ahora: el Mac rechaza lo de más de 24 h, y lo que se confirma hoy cuenta desde hoy.
        const firmado = await this.refirmar(fila, { creado: new Date().toISOString() });
        const nivelConfirmado = fila.nivel ? JSON.stringify({ ...JSON.parse(fila.nivel) as Record<string, unknown>, paso: "confirmado" }) : null;
        return this.actualizar(fila, { ...firmado, creado: JSON.parse(firmado.payload).creado, estado: "pendiente", orden: this.siguienteOrden(), nivel: nivelConfirmado });
      }
      case "editar": {
        if (!tocable) this.noSePuede(fila, "editar");
        const e = JSON.parse(fila.payload) as Encargo;
        if (e.tipo === "modelo") throw new ErrorPeticion(409, "Un cambio de modelo no tiene texto que editar.");
        const firmado = await this.refirmar(fila, { texto: extra.texto! });
        // Desde el chat, con candado, el texto nuevo se vuelve a medir: si no pasa solo, espera el «Mándalo» de quien administra el Puente.
        // Lo que ya esperaba la cara sigue esperándola. Desde la app lo edita quien administra el Puente: no cambia de estado.
        // Si es la respuesta que aprueba una acción frenada, el texto nuevo vuelve a esperar la cara en cualquier modo:
        // Quien administra el Puente confirmó el texto de antes, no este.
        const [aprueba] = this.sql.exec<{ id: string }>("SELECT id FROM encargos WHERE respuesta_id = ? AND accion IS NOT NULL", fila.id).toArray();
        const d = origen === "chat" ? this.decidir({ ...e, texto: extra.texto! }, false, "", !!aprueba) : { estado: "pendiente" as const, nivel: null };
        const estado = fila.estado === "por_confirmar" ? "por_confirmar" : d.estado;
        const nueva = this.actualizar(fila, { ...firmado, estado });
        this.anotarNivel(nueva.id, { ...d, estado }, "editar");
        // Editado por el chat sin volver a medirse (CANDADO=no): no puede seguir viajando como «confirmado con la cara».
        if (origen === "chat" && !d.nivel) this.sql.exec("UPDATE encargos SET nivel = NULL WHERE id = ?", nueva.id);
        return this.buscar(nueva.id);
      }
      case "mover": {
        if (!tocable) this.noSePuede(fila, "mover");
        const destino = extra.equipo!;
        if (!Object.hasOwn(equiposConfigurados(this.env.EQUIPOS), destino)) throw new ErrorPeticion(400, "Equipo no configurado");
        if (destino === fila.equipo) throw new ErrorPeticion(409, `Ya está en el ${destino}.`);
        const info = this.info(destino)!;
        if (!info.visto) throw new ErrorPeticion(409, `El ${destino} nunca se ha conectado al Puente.`);
        const e = JSON.parse(fila.payload) as Encargo;
        if (!e.nueva && !info.sesiones.some((s) => s.nombre === e.sesion)) {
          throw new ErrorPeticion(409, `La sesión «${e.sesion}» no existe en el ${destino}: allí empezaría sin su conversación. `
            + "Cancélalo y mándalo como encargo nuevo con nueva_proyecto.");
        }
        if (e.nueva && info.proyectos && !info.proyectos.includes(e.nueva.proyecto)) {
          throw new ErrorPeticion(409, proyectoDesconocido(destino, e.nueva.proyecto, info.proyectos));
        }
        const firmado = await this.refirmar(fila, { equipo: destino });
        // Desde el chat, con candado, se vuelve a medir con el proyecto del Mac de destino.
        const d = origen === "chat" ? this.decidir({ ...e, equipo: destino }) : { estado: "pendiente" as const, nivel: null };
        const estado = fila.estado === "por_confirmar" ? "por_confirmar" : d.estado;
        const nueva = this.actualizar(fila, { ...firmado, equipo: destino, orden: this.siguienteOrden(), resumen: null, estado });
        this.anotarNivel(nueva.id, { ...d, estado }, "mover");
        return this.buscar(nueva.id);
      }
      case "cerrar": return this.cerrarColgado(fila, origen);
      case "pausar": case "parar": {
        if (fila.estado !== "en_curso") this.noSePuede(fila, accion);
        if ((this.info(fila.equipo)?.version ?? 0) < 3) {
          throw new ErrorPeticion(409, `El ${fila.equipo} aún no sabe ${accion}: hay que poner al día el Puente en ese equipo. Mientras, solo se puede esperar o cerrar si se cuelga.`);
        }
        if (fila.control === "parar" || fila.control === accion) return fila; // reintento; «parar» gana a «pausar»
        return this.actualizar(fila, { control: accion });
      }
      case "retomar": {
        if (fila.estado !== "pausado") throw new ErrorPeticion(409, "Solo se retoma lo que está pausado.");
        if (fila.respuesta_id) return this.buscar(fila.respuesta_id); // reintento
        const e = JSON.parse(fila.payload) as Encargo;
        // Texto fijo del buzón (no del chat) y trabajo ya aprobado: no pasa por el candado. Va el primero de su cola.
        const sigue = await this.crear({ equipo: e.equipo, sesion: e.sesion, tipo: "encargo",
          texto: /^Parado por ti/.test(fila.resumen ?? "") ? TEXTO_RETOMAR_PARADO : TEXTO_RETOMAR,
          contexto: e.contexto, modelo: e.modelo, esfuerzo: e.esfuerzo, nueva: null, ...(e.solo_lectura ? { solo_lectura: true as const } : {}) });
        const [gana] = this.sql.exec<{ id: string }>(
          "UPDATE encargos SET respuesta_id = ? WHERE id = ? AND respuesta_id IS NULL AND estado = 'pausado' RETURNING id", sigue.id, fila.id).toArray();
        if (!gana) {
          this.sql.exec("DELETE FROM encargos WHERE id = ?", sigue.id);
          const ahora = this.buscar(fila.id);
          if (!ahora.respuesta_id) this.noSePuede(ahora, "retomar");
          return this.buscar(ahora.respuesta_id);
        }
        this.sql.exec("UPDATE encargos SET orden = (SELECT COALESCE(MIN(orden), 1) FROM encargos) - 1 WHERE id = ?", sigue.id);
        return this.buscar(sigue.id);
      }
      case "subir": case "bajar": {
        if (!turno.includes(fila.estado)) this.noSePuede(fila, accion);
        const subir = accion === "subir";
        const [vecino] = this.sql.exec<FilaEncargo>(`SELECT * FROM encargos WHERE equipo = ?
          AND estado IN (SELECT value FROM json_each(?)) AND orden ${subir ? "<" : ">"} ?
          ORDER BY orden ${subir ? "DESC" : "ASC"} LIMIT 1`, fila.equipo, JSON.stringify(turno), fila.orden).toArray();
        if (!vecino) throw new ErrorPeticion(409, subir ? "Ya es el primero de la cola." : "Ya es el último de la cola.");
        return this.ctx.storage.transactionSync(() => {
          this.actualizar(vecino, { orden: fila.orden });
          return this.actualizar(fila, { orden: vecino.orden });
        });
      }
    }
  }

  /** Coste estimado con lo que costaron los últimos encargos terminados del mismo modelo y esfuerzo (o del mismo
   * modelo, o de todos, si hay pocas muestras). null si no hay historial. */
  private estimas = new Map<string, { ts: number; valor: ReturnType<Buzon["calcularEstimado"]> }>();
  costeEstimado(modelo: string | null, esfuerzo: string | null) {
    // Caché de 5 min en memoria: cada fila leída cuenta para el cupo diario, y la app lee la cola a menudo.
    const k = `${modelo}|${esfuerzo}`, hit = this.estimas.get(k);
    if (hit && Date.now() - hit.ts < 5 * 60_000) return hit.valor;
    const valor = this.calcularEstimado(modelo, esfuerzo);
    this.estimas.set(k, { ts: Date.now(), valor });
    return valor;
  }
  private calcularEstimado(modelo: string | null, esfuerzo: string | null) {
    // Solo encargos normales de los últimos 60 días (sin respuestas, retomas ni solo lectura, que salen más baratos).
    const filas = this.sql.exec<{ c: number; m: string | null; f: string | null }>(`SELECT coste_usd AS c,
      json_extract(payload, '$.modelo') AS m, json_extract(payload, '$.esfuerzo') AS f FROM encargos
      WHERE estado IN ('hecho', 'fallo', 'duda') AND actualizado > ? AND coste_usd IS NOT NULL
      AND json_extract(payload, '$.tipo') = 'encargo' AND json_extract(payload, '$.solo_lectura') IS NULL
      AND json_extract(payload, '$.texto') NOT LIKE 'Sigue donde lo dejaste%'
      ORDER BY actualizado DESC LIMIT 300`, new Date(Date.now() - 60 * 86400_000).toISOString()).toArray();
    const grupos: [string, typeof filas][] = [
      ["mismo modelo y esfuerzo", filas.filter((x) => x.m === modelo && x.f === esfuerzo)],
      ["mismo modelo", filas.filter((x) => x.m === modelo)],
      ["todos los encargos", filas],
    ];
    const [base, lista] = grupos.find(([, l]) => l.length >= 3) ?? grupos[2];
    if (!lista.length) return null;
    const c = lista.slice(0, 30).map((x) => x.c).sort((a, b) => a - b);
    const q = (p: number) => Math.round(c[Math.min(c.length - 1, Math.floor((c.length - 1) * p))] * 100) / 100;
    return { usd: q(0.5), alto_usd: q(0.8), muestras: c.length, base };
  }

  /** Cola viva y resumen de lo terminado desde «desde». Una sola fuente para el chat y para la app. */
  private vistaCola(equipo?: string, desde?: string) {
    const infos = this.infoEquipos();
    const filas = this.sql.exec<FilaEncargo>(`SELECT * FROM encargos WHERE estado IN (SELECT value FROM json_each(?))
      AND NOT (estado = 'pausado' AND respuesta_id IS NOT NULL)
      ORDER BY equipo, orden`, JSON.stringify(VIVOS)).toArray(); // toda la cola: reparto y choques miran los dos Macs
    const estimas = new Map<string, ReturnType<Buzon["costeEstimado"]>>();
    const estima = (e: Encargo) => {
      const k = `${e.modelo}|${e.esfuerzo}`;
      if (!estimas.has(k)) estimas.set(k, this.costeEstimado(e.modelo, e.esfuerzo));
      return estimas.get(k)!;
    };
    const puestos = new Map<string, number>();
    // Respuestas que esperan la cara para aprobar una acción frenada: la orden exacta va con ellas, para enseñarla.
    const porAprobar = new Map(this.sql.exec<{ respuesta_id: string; accion: string }>(`SELECT respuesta_id, accion FROM encargos
      WHERE accion IS NOT NULL AND respuesta_id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(filas.filter((f) => f.estado === "por_confirmar").map((f) => f.id))).toArray().map((a) => [a.respuesta_id, JSON.parse(a.accion) as AccionPendiente]));
    const cola = filas.map((f) => {
      const info = infos.find((i) => i.equipo === f.equipo);
      const turno = (info?.version ?? 0) >= 2 ? ["pendiente", "esperando"] : ["pendiente"];
      const e = JSON.parse(f.payload) as Encargo;
      const enTurno = turno.includes(f.estado);
      const puesto = enTurno ? (puestos.get(f.equipo) ?? 0) + 1 : null;
      if (puesto) puestos.set(f.equipo, puesto);
      const sesion = info?.sesiones.find((s) => s.nombre === f.sesion);
      const colgado = f.estado === "en_curso" && !this.noColgado(f, infos);
      const progreso = f.progreso ? JSON.parse(f.progreso) as Progreso : null;
      const motivo = f.estado === "pausado" ? (f.resumen ?? "Pausado")
        : f.control === "parar" ? "Parando: guarda su trabajo y se detiene"
        : f.control === "pausar" ? "Pausando"
        : f.estado === "por_confirmar" && porAprobar.has(f.id) ? `Espera tu «Mándalo» en la app: es el permiso para hacer esto, una sola vez y tal cual: ${porAprobar.get(f.id)!.comando}`
        : f.estado === "por_confirmar" ? `Espera tu «Mándalo» en la app${f.nivel && (JSON.parse(f.nivel) as Nivel).motivos.length ? ` (pide tu cara por: ${(JSON.parse(f.nivel) as Nivel).motivos.join(", ")})` : ""}`
        : f.estado === "entregado" ? "El Mac lo está recogiendo"
        : colgado ? `Parece colgado: lleva ${Math.round((Date.now() - Date.parse(f.actualizado)) / 3600_000)} h sin señal. Se puede cerrar.`
        : f.estado === "en_curso" ? (progreso?.paso ? `Trabajando: ${progreso.paso}` : "Trabajando")
        : !enTurno ? (f.resumen ?? "Lo tiene en memoria el programa viejo del Mac: solo se puede cancelar")
        : info?.hace_segundos == null || info.hace_segundos > 120 ? `El ${f.equipo} no da señal`
        : sesion?.estado === "abierta" ? "La sesión está abierta en el Mac: espera a que la cierres"
        : sesion?.estado === "ocupada" ? "Espera a que esa sesión acabe lo que hace"
        : f.resumen ?? "En cola";
      const acciones: string[] = [];
      if (SIN_EMPEZAR.includes(f.estado)) acciones.push("cancelar");
      if (f.estado === "por_confirmar") acciones.push("confirmar");
      if (f.estado === "por_confirmar" || enTurno) acciones.push(...(e.tipo === "modelo" ? [] : ["editar"]), "mover");
      if (enTurno) acciones.push("subir", "bajar");
      if (colgado) acciones.push("cerrar");
      if (f.estado === "en_curso" && !colgado && (info?.version ?? 0) >= 3 && f.control !== "parar") acciones.push(...(f.control ? [] : ["pausar"]), "parar");
      if (f.estado === "pausado") acciones.push("retomar", "cancelar");
      return { id: f.id, equipo: f.equipo, sesion: f.sesion, tipo: e.tipo, texto: e.texto, solo_lectura: e.solo_lectura === true,
        proyecto: e.nueva?.proyecto ?? sesion?.proyecto ?? null, estado: f.estado, creado: f.creado, actualizado: f.actualizado,
        puesto, motivo, acciones, control: f.control, progreso, nivel: f.nivel ? JSON.parse(f.nivel) as Nivel : null,
        // Solo avisa, no frena: «menciona producción, pagos».
        etiqueta: f.nivel ? textoEtiquetas((JSON.parse(f.nivel) as Nivel).etiquetas) : null,
        ...(porAprobar.has(f.id) ? { accion_pendiente: porAprobar.get(f.id) } : {}),
        coste_estimado: ["por_confirmar", "pendiente", "esperando"].includes(f.estado) && e.tipo !== "modelo" ? estima(e) : null,
        _orden: f.orden, _turno: enTurno, _nueva: !!e.nueva };
    });
    // «subir» en el primero y «bajar» en el último no harían nada: no se ofrecen.
    for (const eq of new Set(cola.map((c) => c.equipo))) {
      const enCola = cola.filter((c) => c.equipo === eq && c._turno);
      if (enCola.length) {
        enCola[0].acciones = enCola[0].acciones.filter((a) => a !== "subir");
        enCola.at(-1)!.acciones = enCola.at(-1)!.acciones.filter((a) => a !== "bajar");
      }
    }
    const reparto = this.reparto(cola, infos).filter((r) => !equipo || r.de === equipo || r.a === equipo);
    const choques = this.choques(cola).filter((c) => !equipo || c.a.equipo === equipo || c.b.equipo === equipo);
    const minimo = new Date(Date.now() - SIETE_DIAS).toISOString();
    const desdeIso = desde && desde > minimo ? desde : desde ? minimo : new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const terminados = this.sql.exec<FilaEncargo>(`SELECT * FROM encargos WHERE estado IN (SELECT value FROM json_each(?))
      AND actualizado >= ? ${equipo ? "AND equipo = ?" : ""} ORDER BY actualizado DESC LIMIT 1000`,
      JSON.stringify(TERMINADOS), desdeIso, ...(equipo ? [equipo] : [])).toArray()
      .filter((f) => (JSON.parse(f.payload) as Encargo).tipo !== "modelo");
    const cuenta = (estado: string) => terminados.filter((f) => f.estado === estado).length;
    return {
      candado: this.candado, modo_candado: this.modo,
      cola: cola.filter((c) => !equipo || c.equipo === equipo).map(({ _orden, _turno, _nueva, ...c }) => c),
      reparto, choques,
      equipos: infos.filter((i) => !equipo || i.equipo === equipo)
        .map(({ equipo: eq, visto, hace_segundos, version, proyectos }) => ({ equipo: eq, visto, hace_segundos, version, proyectos })),
      hoy: { desde: desdeIso, hechos: cuenta("hecho"), fallos: cuenta("fallo"), dudas: cuenta("duda"), cancelados: cuenta("cancelado"),
        coste_usd: Math.round(terminados.reduce((s, f) => s + (f.coste_usd ?? 0), 0) * 100) / 100,
        terminados: terminados.slice(0, 50).map((f) => ({ id: f.id, equipo: f.equipo, sesion: f.sesion, estado: f.estado,
          resumen_corto: (f.resumen ?? "").slice(0, 200), coste_usd: f.coste_usd, actualizado: f.actualizado })) },
    };
  }

  /** Propone pasar al otro Mac lo que abre sesión nueva y espera en un Mac apagado o lleno. Solo propone: mover lo
   * decide quien administra el Puente (mover_a_equipo). */
  private reparto(cola: { id: string; equipo: string; estado: string; proyecto: string | null; _turno: boolean; _nueva: boolean }[], infos: InfoEquipo[]) {
    const vivo = (i?: InfoEquipo) => !!i && i.hace_segundos != null && i.hace_segundos <= 120 && (i.version ?? 0) >= 2;
    const carga = (eq: string) => cola.filter((c) => c.equipo === eq && ["entregado", "en_curso"].includes(c.estado)).length;
    const propuestas = [];
    for (const c of cola.filter((x) => x._turno && x._nueva)) {
      const de = infos.find((i) => i.equipo === c.equipo);
      const motivo = !vivo(de) ? `el ${c.equipo} no da señal` : carga(c.equipo) >= MAC_LLENO ? `el ${c.equipo} está lleno` : null;
      if (!motivo) continue;
      const a = infos.filter((i) => i.equipo !== c.equipo && vivo(i) && carga(i.equipo) < MAC_LLENO
        && (!c.proyecto || !i.proyectos || i.proyectos.includes(c.proyecto)))
        .sort((x, y) => carga(x.equipo) - carga(y.equipo))[0];
      if (a) propuestas.push({ id: c.id, de: c.equipo, a: a.equipo, motivo: `${motivo}; el ${a.equipo} tiene sitio (${carga(a.equipo)} trabajando)` });
    }
    return propuestas;
  }

  /** Encargos trabajando a la vez en el mismo proyecto que tocan los mismos archivos (según su progreso: lo cambiado en
   * su rama y lo que han editado). Sirve entre Macs distintos. */
  private choques(cola: { id: string; equipo: string; sesion: string; estado: string; proyecto: string | null; progreso: Progreso | null }[]) {
    const vivos = cola.filter((c) => c.estado === "en_curso" && c.proyecto && c.progreso?.archivos.length);
    const lista = [];
    for (let i = 0; i < vivos.length; i++) for (let j = i + 1; j < vivos.length; j++) {
      const [a, b] = [vivos[i], vivos[j]];
      if (a.proyecto !== b.proyecto) continue;
      const comunes = a.progreso!.archivos.filter((x) => b.progreso!.archivos.includes(x));
      if (comunes.length) lista.push({ proyecto: a.proyecto, a: { id: a.id, equipo: a.equipo, sesion: a.sesion },
        b: { id: b.id, equipo: b.equipo, sesion: b.sesion }, archivos: comunes.slice(0, 10), total: comunes.length });
    }
    return lista;
  }

  async herramienta(login: string, nombre: string, entrada: unknown): Promise<RespuestaHerramienta> {
    // Registrar antes de validar: también quedan las llamadas inválidas y desconocidas.
    this.registrar(login || "no_autenticado", nombre, this.idEntrada(entrada), { resultado: "recibida" });
    const auditoria = this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
    try {
      if (!loginPermitido(login, this.env.ALLOWED_GITHUB_LOGIN)) throw new ErrorPeticion(403, "Login no permitido");
      this.reencolar();
      if (!Object.hasOwn(toolSchemas, nombre)) throw new ErrorPeticion(404, "Herramienta desconocida");
      const resultado = await this.ejecutar(nombre as ToolName, entrada);
      const encargoId = "id" in resultado && typeof resultado.id === "string" ? resultado.id : this.idEntrada(entrada);
      this.sql.exec("UPDATE historial SET encargo_id = ?, detalle = ? WHERE id = ?", encargoId,
        JSON.stringify({ resultado: "ok" }), auditoria);
      return { ok: true as const, resultado };
    } catch (error) {
      const publico = errorPublico(error);
      this.sql.exec("UPDATE historial SET detalle = ? WHERE id = ?", JSON.stringify(publico), auditoria);
      return { ok: false as const, ...publico };
    }
  }

  private idEntrada(entrada: unknown): string | null {
    if (entrada && typeof entrada === "object" && "id" in entrada && typeof entrada.id === "string") {
      return entrada.id.slice(0, 100);
    }
    return null;
  }

  /** El encargo que ya existe con esa marca (en cualquier estado) o igual y todavía vivo, o undefined. */
  private encargoRepetido(datos: Parameters<typeof buscarRepetido>[1] & { equipo: string; sesion: string }, marca?: string) {
    if (marca) {
      const [f] = this.sql.exec<{ id: string; estado: string }>(
        "SELECT e.id, e.estado FROM marcas m JOIN encargos e ON e.id = m.encargo_id WHERE m.marca = ?", marca).toArray();
      if (f) return f;
    }
    return buscarRepetido(this.sql.exec<{ id: string; estado: string; payload: string }>(
      "SELECT id, estado, payload FROM encargos WHERE equipo = ? AND sesion = ?", datos.equipo, datos.sesion).toArray(), datos);
  }

  private conAviso(r: { id: string; estado: string }) {
    const [f] = this.sql.exec<{ nivel: string | null }>("SELECT nivel FROM encargos WHERE id = ?", r.id).toArray();
    const nivel = f?.nivel ? JSON.parse(f.nivel) as Nivel : null;
    const con = nivel ? { ...r, nivel: { nivel: nivel.nivel, motivos: nivel.motivos, etiquetas: nivel.etiquetas ?? [], senales: nivel.senales } } : r;
    if (r.estado !== "por_confirmar") return con;
    const por = nivel?.motivos.length ? ` Pide su cara por: ${nivel.motivos.join(", ")}.` : "";
    return { ...con, aviso: `Candado puesto: no empieza hasta que quien administra el Puente diga «Mándalo» en su app.${por} Díselo.` };
  }

  private async ejecutar(nombre: ToolName, entrada: unknown): Promise<ResultadoHerramienta> {
    switch (nombre) {
      case "ver_sesiones": {
        toolSchemas.ver_sesiones.parse(entrada);
        return { equipos: this.infoEquipos().map(({ equipo, sesiones, visto, hace_segundos }) => ({ equipo, sesiones, visto, hace_segundos })) };
      }
      case "mandar_encargo": {
        const v = toolSchemas.mandar_encargo.parse(entrada);
        const conocidos = this.info(v.equipo)?.proyectos;
        if (v.nueva_proyecto && conocidos && !conocidos.includes(v.nueva_proyecto)) {
          throw new ErrorPeticion(400, proyectoDesconocido(v.equipo, v.nueva_proyecto, conocidos));
        }
        const datos = { equipo: v.equipo, sesion: v.sesion, tipo: "encargo" as const, texto: v.texto,
          contexto: v.contexto ?? null, modelo: v.modelo ?? null, esfuerzo: v.esfuerzo ?? null,
          nueva: v.nueva_proyecto ? { proyecto: v.nueva_proyecto, rama: v.nueva_rama ?? null } : null,
          ...(v.solo_lectura ? { solo_lectura: true as const } : {}) };
        // El nivel se calcula ANTES de salir: nace ya «pendiente» o «por_confirmar».
        const repetido = this.encargoRepetido(datos, v.marca);
        if (repetido) return { id: repetido.id, estado: repetido.estado, repetido: true, aviso: "Ya existía este encargo: no se ha creado otro." };
        const d = this.decidir(datos);
        const r = await this.crear(datos, d.estado);
        this.anotarNivel(r.id, d, "mandar");
        if (v.marca) this.sql.exec("INSERT OR IGNORE INTO marcas (marca, encargo_id, creado) VALUES (?, ?, ?)", v.marca, r.id, new Date().toISOString());
        return { ...this.conAviso(r), coste_estimado: this.costeEstimado(v.modelo ?? null, v.esfuerzo ?? null) };
      }
      case "ver_estado": {
        const v = toolSchemas.ver_estado.parse(entrada);
        if (v.id) return this.estado(this.buscar(v.id));
        const [fila] = this.sql.exec<FilaEncargo>(
          "SELECT * FROM encargos WHERE sesion = ? ORDER BY creado DESC, rowid DESC LIMIT 1", v.sesion!,
        ).toArray();
        if (!fila) throw new ErrorPeticion(404, "No hay encargos para esa sesión");
        return this.estado(fila);
      }
      case "leer_resultado": {
        const v = toolSchemas.leer_resultado.parse(entrada);
        const fila = this.buscar(v.id);
        return { ...this.estado(fila), resumen: TERMINADOS.includes(fila.estado) ? fila.resumen : null };
      }
      case "responder_duda": {
        const v = toolSchemas.responder_duda.parse(entrada);
        const original = this.buscar(v.id);
        if (original.estado !== "duda") throw new ErrorPeticion(409, "El encargo no está en duda");
        // Reintento: misma respuesta, no otra. Si se canceló esa respuesta, se puede contestar de nuevo.
        if (original.respuesta_id) {
          const [previa] = this.sql.exec<{ estado: string }>("SELECT estado FROM encargos WHERE id = ?", original.respuesta_id).toArray();
          if (previa?.estado !== "cancelado") return { id: original.respuesta_id };
          this.sql.exec("UPDATE encargos SET respuesta_id = NULL WHERE id = ?", original.id);
        }
        const e = JSON.parse(original.payload) as Encargo;
        const datos = { equipo: e.equipo, sesion: e.sesion, tipo: "respuesta" as const, texto: v.respuesta,
          contexto: e.contexto, modelo: e.modelo, esfuerzo: e.esfuerzo, nueva: null, ...(e.solo_lectura ? { solo_lectura: true as const } : {}) };
        // La respuesta se mide junto con lo que contesta: «Sí, adelante» a «¿Fusiono a main?» pide la cara.
        // Si la duda trae una acción frenada por el Mac, esta respuesta es su aprobación: siempre espera la cara.
        const d = this.decidir(datos, respuestaLibre(v.respuesta, original), `${e.texto}\n${original.resumen ?? ""}`, !!original.accion);
        const respuesta = await this.crear(datos, d.estado);
        // Si otra llamada respondió mientras se firmaba, gana la primera y esta se descarta.
        const [gana] = this.sql.exec<{ id: string }>(
          "UPDATE encargos SET respuesta_id = ? WHERE id = ? AND respuesta_id IS NULL RETURNING id", respuesta.id, original.id).toArray();
        if (!gana) {
          this.sql.exec("DELETE FROM encargos WHERE id = ?", respuesta.id);
          return { id: this.buscar(original.id).respuesta_id! };
        }
        this.anotarNivel(respuesta.id, d, "responder");
        return this.conAviso(respuesta);
      }
      case "cambiar_modelo": {
        const v = toolSchemas.cambiar_modelo.parse(entrada);
        return this.crear({ equipo: v.equipo, sesion: v.sesion, tipo: "modelo", texto: "", contexto: null,
          modelo: v.modelo, esfuerzo: v.esfuerzo ?? null, nueva: null });
      }
      case "ver_cola": {
        const v = toolSchemas.ver_cola.parse(entrada);
        return this.vistaCola(v.equipo, v.desde);
      }
      case "cancelar_encargo": return this.estado(await this.controlar("chat", "cancelar", toolSchemas.cancelar_encargo.parse(entrada).id));
      case "editar_encargo": {
        const v = toolSchemas.editar_encargo.parse(entrada);
        const fila = await this.controlar("chat", "editar", v.id, { texto: v.texto });
        return this.conAviso(this.estado(fila));
      }
      case "mover_en_cola": {
        const v = toolSchemas.mover_en_cola.parse(entrada);
        return this.estado(await this.controlar("chat", v.direccion, v.id));
      }
      case "cerrar_colgado": return this.estado(this.cerrarColgado(this.buscar(toolSchemas.cerrar_colgado.parse(entrada).id), "chat"));
      case "cerrar_colgados": {
        const v = toolSchemas.cerrar_colgados.parse(entrada);
        const infos = this.infoEquipos();
        const filas = this.sql.exec<FilaEncargo>(`SELECT * FROM encargos WHERE estado = 'en_curso' ${v.equipo ? "AND equipo = ?" : ""}
          ORDER BY creado`, ...(v.equipo ? [v.equipo] : [])).toArray();
        const cerrados = [], respetados = [];
        for (const f of filas) {
          const motivo = this.noColgado(f, infos);
          if (motivo) respetados.push({ id: f.id, equipo: f.equipo, sesion: f.sesion, motivo });
          else { this.cerrarColgado(f, "chat"); cerrados.push({ id: f.id, equipo: f.equipo, sesion: f.sesion, desde: f.actualizado }); }
        }
        return { cerrados, respetados };
      }
      case "ver_pasaron_solos": return this.pasaronSolos(toolSchemas.ver_pasaron_solos.parse(entrada).desde);
      case "pausar_encargo": return this.estado(await this.controlar("chat", "pausar", toolSchemas.pausar_encargo.parse(entrada).id));
      case "parar_encargo": return this.estado(await this.controlar("chat", "parar", toolSchemas.parar_encargo.parse(entrada).id));
      case "retomar_encargo": return this.estado(await this.controlar("chat", "retomar", toolSchemas.retomar_encargo.parse(entrada).id));
      case "mover_a_equipo": {
        const v = toolSchemas.mover_a_equipo.parse(entrada);
        return this.conAviso(this.estado(await this.controlar("chat", "mover", v.id, { equipo: v.equipo })));
      }
    }
  }

  /** Rutas /app/* (app del Puente). Las lecturas no dejan historial: cada fila escrita cuenta para el cupo diario. */
  async app(metodo: string, ruta: string, entrada: unknown, consulta: string): Promise<Response> {
    const accion = `${metodo} ${ruta}`;
    let encargoId = this.idEntrada(entrada);
    try {
      this.reencolar();
      if (metodo === "GET" && ruta === "/app/cola") {
        const desde = new URLSearchParams(consulta).get("desde");
        return Response.json(this.vistaCola(undefined, desde ? desdeSchema.parse(desde) : undefined));
      }
      if (metodo === "GET" && ruta === "/app/pasaron-solos") {
        const desde = new URLSearchParams(consulta).get("desde");
        return Response.json(this.pasaronSolos(desde ? desdeSchema.parse(desde) : undefined));
      }
      if (metodo === "GET" && ruta === "/app/candado") return Response.json(this.vistaCandado());
      if (metodo === "POST" && ruta === "/app/accion" && (entrada as { accion?: unknown } | null)?.accion === "candado") {
        const { modo } = appCandadoSchema.parse(entrada);
        if (totalForzado(this.env) && modo !== "total") {
          throw new ErrorPeticion(409, "El interruptor de emergencia (CANDADO_TOTAL) está puesto: mientras siga, el candado es total. Se quita desde el Mac.");
        }
        const antes = this.modo, cambiado = new Date().toISOString();
        this.sql.exec(`INSERT INTO ajustes (clave, valor, cambiado) VALUES ('candado', ?, ?)
          ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, cambiado = excluded.cambiado`, modo, cambiado);
        this.modoApp = { modo, cambiado };
        this.registrar("app", "candado", null, { de: antes, a: modo });
        this.frenarSiTotal();
        return Response.json(this.vistaCandado());
      }
      if (metodo === "POST" && ruta === "/app/accion") {
        const v = appAccionSchema.parse(entrada);
        encargoId = v.id;
        const fila = await this.controlar("app", v.accion, v.id, { texto: v.texto, equipo: v.equipo, actualizado: v.actualizado, accion_sha256: v.accion_sha256 });
        this.registrar("app", `${accion} ${v.accion}`, v.id, { status: 200 });
        return Response.json({ encargo: this.estado(fila) });
      }
      const conocida = ["/app/cola", "/app/accion", "/app/pasaron-solos", "/app/candado"].includes(ruta);
      throw new ErrorPeticion(conocida ? 405 : 404, conocida ? "Método no permitido" : "Ruta no encontrada");
    } catch (error) {
      const publico = errorPublico(error);
      if (metodo === "POST") this.registrar("app", accion, encargoId, publico);
      return Response.json({ error: publico.error }, { status: publico.status });
    }
  }

  /** GET /app/candado: el modo que manda ahora y cuándo se cambió en la app (null si nunca). */
  private vistaCandado() {
    const modo = this.modo;
    return { modo: modo === "abierto" ? "apagado" : modo, cambiado: this.modoApp?.cambiado ?? null,
      ...(totalForzado(this.env) ? { forzado: true } : {}) };
  }

  /** Lo que el Mac necesita saber del candado para ESTE encargo, firmado: el modo, si lo confirmó quien administra el Puente con su cara
   * y, si es la respuesta a una duda con una acción frenada, la huella de esa acción (su aprobación de un solo uso). */
  private async candadoPara(fila: FilaEncargo) {
    const modo = this.modo === "apagado" ? "apagado" : this.modo === "total" ? "total" : "accion";
    const cara = !!fila.nivel && (JSON.parse(fila.nivel) as { paso?: string }).paso === "confirmado";
    const [duda] = cara ? this.sql.exec<{ accion: string | null }>("SELECT accion FROM encargos WHERE respuesta_id = ? AND accion IS NOT NULL", fila.id).toArray() : [];
    const accion = duda?.accion ? (JSON.parse(duda.accion) as AccionPendiente).sha256 : null;
    const dato = { id: fila.id, modo, cara, accion };
    return { modo, cara, accion, firma: await firmarTexto(JSON.stringify(dato), this.env.FIRMA_PRIVADA) };
  }

  private conCabecera(r: Response, extra: Record<string, string> = {}) {
    const h = new Headers(r.headers);
    h.set("X-Puente-Buzon", VERSION_BUZON);
    for (const [k, v] of Object.entries(extra)) h.set(k, v);
    return new Response(r.body, { status: r.status, headers: h });
  }

  /** POST /mac/progreso: sin historial ni «visto», y solo escribe si cambió (cupo diario de filas escritas). */
  private progreso(equipo: string, entrada: unknown): Response {
    const v = macProgresoSchema.safeParse(entrada);
    if (!v.success) return Response.json({ error: "Progreso no válido" }, { status: 400 });
    const texto = JSON.stringify(v.data.progreso);
    // Sin tocar «actualizado»: sería otra fila escrita (índice) y haría fallar el «pausar» de la app (409 por cambio).
    this.sql.exec(`UPDATE encargos SET progreso = ? WHERE id = ? AND equipo = ? AND estado = 'en_curso'
      AND progreso IS NOT ?`, texto, v.data.id, equipo, texto);
    return new Response(null, { status: 204 });
  }

  async mac(equipo: string, metodo: string, ruta: string, entrada: unknown, consulta = ""): Promise<Response> {
    const accion = `${metodo} ${ruta}`;
    let encargoId = this.idEntrada(entrada);
    try {
      this.reencolar();
      const q = new URLSearchParams(consulta);
      const v2 = q.get("v") === "2";
      if (metodo === "POST" && ruta === "/mac/progreso") return this.conCabecera(this.progreso(equipo, entrada));
      let no: string[] = [];
      if (v2) {
        try { no = JSON.parse(q.get("no") ?? "[]"); } catch { throw new ErrorPeticion(400, "«no» no es JSON"); }
        no = noSchema.parse(no);
      }
      if (metodo === "GET" && ruta === "/mac/siguiente") this.frenarSiTotal();
      let respuesta: Response;
      let entregada: FilaEncargo | null = null;
      // Seleccionar/marcar, reemplazar sesiones y guardar historial son transacciones síncronas.
      respuesta = this.ctx.storage.transactionSync(() => {
        if (q.get("solo_control") !== "1") this.visto(equipo); // solo_control no escribe nada
        if (metodo === "GET" && ruta === "/mac/siguiente") {
          // Versión 2: solo lo que el Mac puede empezar ya (su sesión no está en «no»). Los «esperando» de antes son cola.
          // «solo_control=1»: el Mac está lleno y solo pregunta si hay que pausar o parar algo (cabecera X-Puente-Control).
          const [fila] = q.get("solo_control") === "1" ? [] : this.sql.exec<FilaEncargo>(`SELECT * FROM encargos WHERE equipo = ?
            AND estado IN (SELECT value FROM json_each(?)) AND sesion NOT IN (SELECT value FROM json_each(?))
            ORDER BY orden, rowid LIMIT 1`, equipo, JSON.stringify(v2 ? ["pendiente", "esperando"] : ["pendiente"]),
          JSON.stringify(no)).toArray();
          if (fila) {
            encargoId = fila.id;
            this.sql.exec("UPDATE encargos SET estado = 'entregado', entregado_ms = ?, actualizado = ? WHERE id = ?",
              Date.now(), new Date().toISOString(), fila.id);
            entregada = fila;
            respuesta = Response.json({ encargo: JSON.parse(fila.payload), firma: fila.firma });
          } else respuesta = new Response(null, { status: 204 });
        } else if (metodo === "POST" && ruta === "/mac/estado") {
          const v = macEstadoSchema.parse(entrada);
          if (v.coste_usd != null) this.estimas.clear(); // un coste nuevo cambia el estimado
          const fila = this.buscar(v.id);
          if (fila.equipo !== equipo) throw new ErrorPeticion(404, "Encargo no encontrado");
          if (!puedeCambiarEstado(fila.estado, v.estado)) throw new ErrorPeticion(409, "Transición de estado no válida");
          this.sql.exec(`UPDATE encargos SET estado = ?, actualizado = ?, resumen = COALESCE(?, resumen),
            coste_usd = COALESCE(?, coste_usd), session_id = COALESCE(?, session_id),
            entregado_ms = CASE WHEN ? = 'pendiente' THEN NULL ELSE entregado_ms END,
            control = CASE WHEN ? = 'en_curso' THEN control ELSE NULL END,
            accion = CASE WHEN ? = 'duda' THEN ? ELSE accion END WHERE id = ?`,
            v.estado, new Date().toISOString(), v.resumen ?? null, v.coste_usd ?? null, v.session_id ?? null, v.estado, v.estado,
            v.estado, v.accion_pendiente ? JSON.stringify(v.accion_pendiente) : null, v.id);
          respuesta = new Response(null, { status: 204 });
        } else if (metodo === "POST" && ruta === "/mac/sesiones") {
          const v = macSesionesSchema.parse(entrada);
          const lista = JSON.stringify(v.sesiones);
          const proyectos = v.proyectos ? JSON.stringify(v.proyectos) : null;
          // Solo escribe si algo cambió: cada fila escrita cuenta para el cupo diario.
          this.sql.exec(`UPDATE sesiones SET sesiones = ?, version = ?, proyectos = ?
            WHERE equipo = ? AND (sesiones <> ? OR version IS NOT ? OR proyectos IS NOT ?)`,
          lista, v.version ?? null, proyectos, equipo, lista, v.version ?? null, proyectos);
          respuesta = new Response(null, { status: 204 });
        } else {
          const conocida = ["/mac/siguiente", "/mac/estado", "/mac/sesiones"].includes(ruta);
          throw new ErrorPeticion(conocida ? 405 : 404, conocida ? "Método no permitido" : "Ruta no encontrada");
        }
        // Las vueltas vacías del Mac (cada 10 s) no van al historial: llenaban el cupo gratis
        // de 100.000 filas escritas al día y el buzón dio 500.
        const vueltaVacia = respuesta.status === 204 && ruta !== "/mac/estado";
        if (!vueltaVacia) this.registrar(equipo, accion, encargoId, { status: respuesta.status });
        return respuesta;
      });
      await this.programarAlarma();
      // Fuera de la transacción (firmar es asíncrono): el candado de este encargo, firmado. Un Mac viejo lo ignora.
      if (entregada) {
        respuesta = Response.json({ encargo: JSON.parse((entregada as FilaEncargo).payload), firma: (entregada as FilaEncargo).firma,
          candado: await this.candadoPara(entregada) });
      }
      if (ruta === "/mac/siguiente") {
        // Lo que se pidió pausar o parar en este Mac. Solo lectura: no escribe nada.
        const control = this.sql.exec<{ id: string; control: string }>(`SELECT id, control FROM encargos
          WHERE equipo = ? AND estado = 'en_curso' AND control IS NOT NULL LIMIT 20`, equipo).toArray();
        if (control.length) return this.conCabecera(respuesta, { "X-Puente-Control": JSON.stringify(control) });
      }
      return this.conCabecera(respuesta);
    } catch (error) {
      const publico = errorPublico(error);
      this.registrar(equipo, accion, encargoId, publico);
      return this.conCabecera(Response.json({ error: publico.error }, { status: publico.status }));
    }
  }
}
