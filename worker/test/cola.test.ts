// Fase 2: control de la cola (PROTOCOLO.md). Cada función nueva tiene aquí su prueba.
import { env, SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Buzon, type RespuestaHerramienta } from "../src/buzon";
import { buzon } from "../src/env";
import { desdeBase64 } from "../src/seguridad";

const stub = () => buzon(env);
type R = RespuestaHerramienta;
const herramienta = (nombre: string, entrada: unknown = {}) =>
  stub().herramienta("usuario-prueba", nombre, entrada) as unknown as Promise<R>;
// El candado se lee de env: para probarlo puesto, otra instancia sobre el MISMO almacenamiento.
const conCandado = (nombre: string, entrada: unknown = {}) => runInDurableObject(stub(), (_obj, ctx) =>
  new Buzon(ctx, { ...env, CANDADO: "si" }).herramienta("usuario-prueba", nombre, entrada)) as unknown as Promise<R>;
const resultado = (r: R) => { if (!r.ok) throw new Error(r.error); return r.resultado; };

let n = 0; // texto distinto cada vez: dos encargos iguales a la misma sesión cuentan como repetidos (2.1)
async function crear(sesion = "Google", equipo = "mac-1", texto = `Revisa el proyecto ${++n}`, extra: object = {}) {
  return resultado(await herramienta("mandar_encargo", { sesion, texto, equipo, ...extra })).id as string;
}
function mac(ruta: string, cuerpo?: unknown, llave = "llave-test-uno") {
  return SELF.fetch(`https://puente.test/mac/${ruta}`, {
    method: cuerpo === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${llave}`, "Content-Type": "application/json" },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
}
function app(ruta: string, cuerpo?: unknown, llave = "llave-test-app") {
  return SELF.fetch(`https://puente.test/app/${ruta}`, {
    method: cuerpo === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${llave}`, "Content-Type": "application/json" },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
}
const accion = (accion: string, id: string, extra: object = {}) => app("accion", { accion, id, ...extra });
// La app confirma lo que ha visto: manda su «actualizado».
const visto = async (id: string) => (await (await app("cola")).json<{ cola: { id: string; actualizado: string }[] }>()).cola.find((c) => c.id === id)!.actualizado;
const confirmar = async (id: string) => accion("confirmar", id, { actualizado: await visto(id) });
const siguiente = async (consulta = "", llave = "llave-test-uno") => {
  const r = await mac(`siguiente${consulta}`, undefined, llave);
  return r.status === 204 ? null : (await r.json<{ encargo: Record<string, unknown>; firma: string }>());
};
const v2 = (no: string[] = []) => `?v=2&no=${encodeURIComponent(JSON.stringify(no))}`;
const sesion = (nombre: string, estado = "libre", proyecto = "proyecto-a") => ({ nombre, proyecto, rama: null, estado, modelo: null, esfuerzo: null });
async function filas(sql: string) {
  return runInDurableObject(stub(), (_obj, ctx) => ctx.storage.sql.exec(sql).toArray());
}
async function firmaValida(body: { encargo: Record<string, unknown>; firma: string }) {
  const publica = await crypto.subtle.importKey("spki", desdeBase64(env.FIRMA_PUBLICA_TEST!), "Ed25519", false, ["verify"]);
  return crypto.subtle.verify("Ed25519", publica, desdeBase64(body.firma), new TextEncoder().encode(JSON.stringify(body.encargo)));
}

beforeEach(async () => {
  await runInDurableObject(stub(), async (obj, ctx) => {
    (obj as unknown as { estimas: Map<string, unknown> }).estimas.clear(); // caché en memoria del estimado
    ctx.storage.sql.exec("DELETE FROM encargos; DELETE FROM sesiones; DELETE FROM historial;");
    await ctx.storage.deleteAlarm();
  });
});

describe("migración", () => {
  it("rehace la tabla vieja sin perder nada: mismos encargos, mismo orden y estados nuevos admitidos", async () => {
    await runInDurableObject(stub(), (_obj, ctx) => {
      ctx.storage.sql.exec(`DROP TABLE encargos; CREATE TABLE encargos (
        id TEXT PRIMARY KEY, equipo TEXT NOT NULL, sesion TEXT NOT NULL, payload TEXT NOT NULL, firma TEXT NOT NULL,
        estado TEXT NOT NULL CHECK (estado IN ('pendiente','entregado','en_curso','duda','esperando','hecho','fallo')),
        creado TEXT NOT NULL, actualizado TEXT NOT NULL, entregado_ms INTEGER, resumen TEXT, coste_usd REAL, session_id TEXT);
        INSERT INTO encargos VALUES ('enc_b','mac-1','B','{"texto":"b"}','f','esperando','2026-11-15T10:00:00.000Z','x',NULL,'espera',NULL,NULL);
        INSERT INTO encargos VALUES ('enc_a','mac-1','A','{"texto":"a"}','f','pendiente','2026-11-15T09:00:00.000Z','x',NULL,NULL,NULL,NULL);`);
      new Buzon(ctx, env); // el constructor migra
      const def = ctx.storage.sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'encargos'").one().sql;
      expect(def).toContain("'cancelado'");
      expect(ctx.storage.sql.exec("SELECT id, estado, resumen, respuesta_id, orden FROM encargos ORDER BY orden").toArray()).toEqual([
        { id: "enc_b", estado: "esperando", resumen: "espera", respuesta_id: null, orden: 1 },
        { id: "enc_a", estado: "pendiente", resumen: null, respuesta_id: null, orden: 2 },
      ]);
      ctx.storage.sql.exec("UPDATE encargos SET estado = 'cancelado' WHERE id = 'enc_a'");
      new Buzon(ctx, env); // segunda vez: no vuelve a migrar ni falla
      expect(ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM encargos").one().n).toBe(2);
    });
  });
});

describe("1. cancelar", () => {
  it("cancela uno que no ha empezado sin tocar los demás; el Mac ya no lo recibe ni lo puede arrancar", async () => {
    const a = await crear("A"), b = await crear("B"), c = await crear("C");
    expect(resultado(await herramienta("cancelar_encargo", { id: b }))).toMatchObject({ id: b, estado: "cancelado" });
    expect((await siguiente())!.encargo.id).toBe(a);
    expect((await siguiente())!.encargo.id).toBe(c);
    expect(await siguiente()).toBeNull();
    expect((await mac("estado", { id: b, estado: "en_curso" })).status).toBe(409);
    expect(await herramienta("leer_resultado", { id: b })).toMatchObject({ ok: true, resultado: { resumen: expect.stringContaining("Cancelado") } });
  });
  it("no cancela lo que ya empezó", async () => {
    const id = await crear();
    await siguiente();
    await mac("estado", { id, estado: "en_curso" });
    expect(await herramienta("cancelar_encargo", { id })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("empezado") });
  });
  it("con el Mac viejo, un «esperando» (en su memoria) se puede cancelar pero no editar", async () => {
    const id = await crear();
    await siguiente();
    await mac("estado", { id, estado: "esperando", resumen: "abierta" });
    expect(await herramienta("editar_encargo", { id, texto: "otro" })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("programa viejo") });
    expect(await herramienta("cancelar_encargo", { id })).toMatchObject({ ok: true, resultado: { estado: "cancelado" } });
    expect((await mac("estado", { id, estado: "en_curso" })).status).toBe(409); // el Mac viejo ya no puede arrancarlo
  });
});

describe("2. editar", () => {
  it("cambia el texto, mantiene id y creado, y la firma nueva es válida", async () => {
    const id = await crear("A", "mac-1", "texto viejo");
    expect(resultado(await herramienta("editar_encargo", { id, texto: "texto nuevo" }))).toMatchObject({ id, estado: "pendiente" });
    const body = (await siguiente())!;
    expect(body.encargo).toMatchObject({ id, texto: "texto nuevo", sesion: "A" });
    expect(await firmaValida(body)).toBe(true);
  });
  it("con candado, el chat no puede cambiar un texto ya aprobado: vuelve a esperar el «Mándalo»", async () => {
    const id = resultado(await conCandado("mandar_encargo", { sesion: "A", texto: "uno" })).id as string;
    expect((await confirmar(id)).status).toBe(200);
    expect(resultado(await conCandado("editar_encargo", { id, texto: "dos" }))).toMatchObject({ estado: "por_confirmar", aviso: expect.any(String) });
    expect(await siguiente()).toBeNull();
    // Desde la app, quien administra el Puente edita y el estado se queda.
    await confirmar(id);
    expect(await (await accion("editar", id, { texto: "tres" })).json()).toMatchObject({ encargo: { estado: "pendiente" } });
    expect((await siguiente())!.encargo.texto).toBe("tres");
  });
  it("no edita un cambio de modelo ni uno que ya empezó", async () => {
    const m = resultado(await herramienta("cambiar_modelo", { sesion: "A", modelo: "opus" })).id as string;
    expect(await herramienta("editar_encargo", { id: m, texto: "x" })).toMatchObject({ ok: false, status: 409 });
    await siguiente();
    const id = await crear();
    await siguiente();
    expect(await herramienta("editar_encargo", { id, texto: "x" })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("recogiendo") });
  });
});

describe("3. reordenar", () => {
  it("subir y bajar cambian el orden en que el Mac los recibe; en los bordes avisa", async () => {
    const a = await crear("A"), b = await crear("B"), c = await crear("C");
    expect(await herramienta("mover_en_cola", { id: a, direccion: "subir" })).toMatchObject({ ok: false, status: 409, error: "Ya es el primero de la cola." });
    expect(await herramienta("mover_en_cola", { id: c, direccion: "bajar" })).toMatchObject({ ok: false, status: 409 });
    expect(await herramienta("mover_en_cola", { id: c, direccion: "subir" })).toMatchObject({ ok: true });
    expect((await (await app("cola")).json<{ cola: { id: string; puesto: number }[] }>()).cola.map((x) => [x.id, x.puesto]))
      .toEqual([[a, 1], [c, 2], [b, 3]]);
    expect((await accion("bajar", a)).status).toBe(200);
    const orden = [];
    for (let x; (x = await siguiente());) orden.push(x.encargo.id);
    expect(orden).toEqual([c, a, b]);
  });
  it("la cola de un Mac no se mezcla con la del otro", async () => {
    const a = await crear("A"), libro = await crear("B", "portatil");
    expect(await herramienta("mover_en_cola", { id: a, direccion: "bajar" })).toMatchObject({ ok: false, status: 409 });
    expect(await herramienta("mover_en_cola", { id: libro, direccion: "subir" })).toMatchObject({ ok: false, status: 409 });
  });
});

describe("4. mover al otro Mac", () => {
  it("una sesión nueva pasa al portátil firmada para él y mac-1 ya no la ve", async () => {
    await mac("sesiones", { sesiones: [], version: 2, proyectos: ["proyecto-a"] }, "llave-test-dos");
    const id = await crear("Nueva", "mac-1", "haz algo", { nueva_proyecto: "proyecto-a" });
    expect(resultado(await herramienta("mover_a_equipo", { id, equipo: "portatil" }))).toMatchObject({ equipo: "portatil", estado: "pendiente" });
    expect(await siguiente()).toBeNull();
    const body = (await siguiente("", "llave-test-dos"))!;
    expect(body.encargo).toMatchObject({ id, equipo: "portatil", nueva: { proyecto: "proyecto-a", rama: null } });
    expect(await firmaValida(body)).toBe(true);
  });
  it("no mueve una sesión que el otro Mac no tiene, ni un proyecto que no conoce, ni a un Mac que nunca se conectó", async () => {
    const vieja = await crear("Solo en mac-1");
    expect(await herramienta("mover_a_equipo", { id: vieja, equipo: "portatil" })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("nunca se ha conectado") });
    await mac("sesiones", { sesiones: [sesion("Otra")], version: 2, proyectos: ["proyecto-b"] }, "llave-test-dos");
    expect(await herramienta("mover_a_equipo", { id: vieja, equipo: "portatil" })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("sin su conversación") });
    const nueva = await crear("Nueva", "mac-1", "x", { nueva_proyecto: "proyecto-a" });
    expect(await herramienta("mover_a_equipo", { id: nueva, equipo: "portatil" })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("no conoce el proyecto «proyecto-a»") });
    expect(await herramienta("mover_a_equipo", { id: nueva, equipo: "mac-1" })).toMatchObject({ ok: false, status: 409 });
    const otra = await crear("Otra");
    expect((await accion("mover", otra, { equipo: "portatil" })).status).toBe(200);
  });
});

describe("6. candado «Mándalo»", () => {
  it("con candado, lo del chat no entra en la cola hasta que la app lo confirma; el chat no puede confirmar", async () => {
    const r = resultado(await conCandado("mandar_encargo", { sesion: "A", texto: "hola" }));
    expect(r).toMatchObject({ estado: "por_confirmar", aviso: expect.stringContaining("Mándalo") });
    expect(await siguiente()).toBeNull();
    expect(await siguiente(v2())).toBeNull();
    expect(await conCandado("confirmar_encargo", { id: r.id })).toMatchObject({ ok: false, status: 404 });
    const cola = await (await app("cola")).json<{ cola: { id: string; acciones: string[]; puesto: number | null }[] }>();
    expect(cola.cola[0]).toMatchObject({ id: r.id, puesto: null, acciones: expect.arrayContaining(["confirmar", "cancelar"]) });
    const vio = await visto(r.id as string);
    expect((await accion("confirmar", r.id as string)).status).toBe(400); // sin decir qué vio, no
    expect((await accion("confirmar", r.id as string, { actualizado: vio })).status).toBe(200);
    expect((await accion("confirmar", r.id as string, { actualizado: vio })).status).toBe(200); // reintento
    expect((await siguiente())!.encargo.id).toBe(r.id);
  });
  it("cambiar_modelo no pasa por el candado; responder_duda sí", async () => {
    expect(resultado(await conCandado("cambiar_modelo", { sesion: "A", modelo: "opus" }))).toMatchObject({ estado: "pendiente" });
    const id = (await siguiente())!.encargo.id as string;
    await mac("estado", { id, estado: "hecho" });
    const d = await crear("B");
    await siguiente();
    await mac("estado", { id: d, estado: "en_curso" });
    await mac("estado", { id: d, estado: "duda", resumen: "¿A o B?" });
    // Candado por niveles: también en el total, la excepción exige saber el proyecto (que no sea de la lista).
    await mac("sesiones", { sesiones: [{ ...sesion("B"), rama: "puente/b" }], version: 2, proyectos: ["proyecto-a"] });
    // Respuesta corta a una duda reciente: entra directa, a la misma sesión y Mac.
    expect(resultado(await conCandado("responder_duda", { id: d, respuesta: "A" }))).toMatchObject({ estado: "pendiente" });
    expect((await siguiente())!.encargo).toMatchObject({ tipo: "respuesta", sesion: "B", equipo: "mac-1", texto: "A", nueva: null });
  });
  it("sin candado (como hoy en producción) todo entra directo, como antes", async () => {
    expect(resultado(await herramienta("mandar_encargo", { sesion: "A", texto: "x" }))).toMatchObject({ estado: "pendiente" });
  });
});

describe("Mac versión 2", () => {
  it("solo recibe lo que puede empezar: salta las sesiones de «no» sin perder su turno", async () => {
    const a1 = await crear("A"), b = await crear("B"), a2 = await crear("A");
    expect((await siguiente(v2(["A"])))!.encargo.id).toBe(b);
    expect(await siguiente(v2(["A"]))).toBeNull();
    expect((await siguiente(v2()))!.encargo.id).toBe(a1);
    expect((await siguiente(v2()))!.encargo.id).toBe(a2);
  });
  it("recoge los «esperando» que dejó el Mac viejo, y puede devolver a la cola lo que no puede empezar", async () => {
    const viejo = await crear("A");
    await siguiente();
    await mac("estado", { id: viejo, estado: "esperando" });
    expect(await siguiente()).toBeNull(); // el Mac viejo no los vuelve a pedir
    expect((await siguiente(v2()))!.encargo.id).toBe(viejo);
    expect((await mac("estado", { id: viejo, estado: "pendiente", resumen: "La sesión está abierta" })).status).toBe(204);
    expect(await filas(`SELECT estado, entregado_ms, resumen FROM encargos WHERE id = '${viejo}'`))
      .toEqual([{ estado: "pendiente", entregado_ms: null, resumen: "La sesión está abierta" }]);
    // Devolver solo vale desde «entregado».
    await siguiente(v2());
    await mac("estado", { id: viejo, estado: "en_curso" });
    expect((await mac("estado", { id: viejo, estado: "pendiente" })).status).toBe(409);
  });
  it("rechaza un «no» mal formado", async () => {
    expect((await mac("siguiente?v=2&no=nojson")).status).toBe(400);
    expect((await mac(`siguiente?v=2&no=${encodeURIComponent(JSON.stringify(["x".repeat(41)]))}`)).status).toBe(400);
  });
  it("guarda versión y proyectos solo cuando cambian", async () => {
    const cuerpo = { sesiones: [sesion("A")], version: 2, proyectos: ["proyecto-a", "proyecto-b"] };
    await mac("sesiones", cuerpo);
    await mac("sesiones", cuerpo);
    expect(await filas("SELECT version, proyectos FROM sesiones")).toEqual([{ version: 2, proyectos: '["proyecto-a","proyecto-b"]' }]);
    const cola = await (await app("cola")).json<{ equipos: { equipo: string; version: number | null }[] }>();
    expect(cola.equipos.find((e) => e.equipo === "mac-1")).toMatchObject({ version: 2, proyectos: ["proyecto-a", "proyecto-b"] });
  });
});

describe("13. proyecto que el Mac no conoce", () => {
  it("avisa al mandar, con la lista y cómo darlo de alta; si el Mac no ha dicho qué conoce, deja pasar", async () => {
    expect(await herramienta("mandar_encargo", { sesion: "N", texto: "x", nueva_proyecto: "proyecto-c" })).toMatchObject({ ok: true });
    await mac("sesiones", { sesiones: [], version: 2, proyectos: ["proyecto-a"] });
    const r = await herramienta("mandar_encargo", { sesion: "N2", texto: "x", nueva_proyecto: "proyecto-c" });
    expect(r).toMatchObject({ ok: false, status: 400 });
    expect(!r.ok && r.error).toMatch(/no conoce el proyecto «proyecto-c».*Conoce: proyecto-a.*config\.json.*"proyecto-c": \{"carpeta"/);
  });
});

describe("ver_cola y /app/cola", () => {
  it("dice puesto, motivo y qué se puede hacer; y cuenta lo de hoy con su gasto", async () => {
    await mac("sesiones", { sesiones: [sesion("Abierta", "abierta"), sesion("Ocupada", "ocupada")], version: 2 });
    const hecho = await crear("Hecho");
    await siguiente();
    await mac("estado", { id: hecho, estado: "en_curso" });
    await mac("estado", { id: hecho, estado: "hecho", resumen: "listo", coste_usd: 1.25 });
    const trabaja = await crear("Trabaja");
    await siguiente();
    await mac("estado", { id: trabaja, estado: "en_curso" });
    const abierta = await crear("Abierta"), ocupada = await crear("Ocupada");
    const r = resultado(await herramienta("ver_cola", { equipo: "mac-1" }));
    expect(r.cola).toEqual([
      expect.objectContaining({ id: trabaja, estado: "en_curso", puesto: null, motivo: "Trabajando", acciones: [] }),
      expect.objectContaining({ id: abierta, puesto: 1, proyecto: "proyecto-a", motivo: expect.stringContaining("abierta"),
        acciones: ["cancelar", "editar", "mover", "bajar"] }),
      expect.objectContaining({ id: ocupada, puesto: 2, motivo: expect.stringContaining("acabe"), acciones: ["cancelar", "editar", "mover", "subir"] }),
    ]);
    expect(r.hoy).toMatchObject({ hechos: 1, fallos: 0, coste_usd: 1.25, terminados: [expect.objectContaining({ id: hecho, resumen_corto: "listo" })] });
    const futuro = new Date(Date.now() + 3600_000).toISOString();
    expect((await (await app(`cola?desde=${futuro}`)).json<{ hoy: { hechos: number } }>()).hoy.hechos).toBe(0);
    expect((await app("cola?desde=ayer")).status).toBe(400);
  });
  it("la app necesita su llave; leer no escribe historial y cada acción deja una fila", async () => {
    expect((await app("cola", undefined, "otra")).status).toBe(401);
    expect((await app("cola", undefined, "llave-test-uno")).status).toBe(401); // la llave de un Mac no vale
    expect((await app("cola")).status).toBe(200);
    expect(await filas("SELECT * FROM historial")).toHaveLength(0);
    const id = await crear();
    await accion("cancelar", id);
    expect((await accion("inventada", id)).status).toBe(400);
    expect((await filas("SELECT quien, accion FROM historial")).slice(1)).toEqual([
      { quien: "app", accion: "POST /app/accion cancelar" }, { quien: "app", accion: "POST /app/accion" },
    ]);
  });
  it("sin APP_LLAVE configurada, /app responde 503 y no toca el buzón", async () => {
    const { default: worker } = await import("../src/index");
    const r = await worker.fetch(new Request("https://puente.test/app/cola"), { ...env, APP_LLAVE: undefined }, {} as ExecutionContext);
    expect(r.status).toBe(503);
  });
});

describe("arreglos de la revisión", () => {
  it("«Mándalo» sobre un texto que el chat cambió después de que quien administra el Puente lo viera: 409, no se manda", async () => {
    const id = resultado(await conCandado("mandar_encargo", { sesion: "A", texto: "inocente" })).id as string;
    const vio = await visto(id);
    await new Promise((r) => setTimeout(r, 5));
    await conCandado("editar_encargo", { id, texto: "otra cosa" });
    expect((await accion("confirmar", id, { actualizado: vio })).status).toBe(409);
    expect(await siguiente()).toBeNull();
  });
  it("con candado, mover desde el chat vuelve a pedir el «Mándalo»", async () => {
    await mac("sesiones", { sesiones: [sesion("A")], version: 2 }, "llave-test-dos");
    const id = await crear("A");
    expect(resultado(await conCandado("mover_a_equipo", { id, equipo: "portatil" }))).toMatchObject({ estado: "por_confirmar" });
  });
  it("confirmar renueva «creado»: lo creado ayer y confirmado hoy no caduca en el Mac", async () => {
    const id = resultado(await conCandado("mandar_encargo", { sesion: "A", texto: "x" })).id as string;
    const ayer = new Date(Date.now() - 25 * 3600e3).toISOString();
    await runInDurableObject(stub(), (_obj, ctx) => ctx.storage.sql.exec("UPDATE encargos SET creado = ?", ayer));
    await confirmar(id);
    const body = (await siguiente())!;
    expect(Date.now() - Date.parse(body.encargo.creado as string)).toBeLessThan(60_000);
    expect(await firmaValida(body)).toBe(true);
  });
  it("si quien administra el Puente cancela la respuesta a una duda, el chat puede contestar otra vez", async () => {
    const d = await crear("B");
    await siguiente();
    await mac("estado", { id: d, estado: "en_curso" });
    await mac("estado", { id: d, estado: "duda", resumen: "¿A o B?" });
    const r1 = resultado(await herramienta("responder_duda", { id: d, respuesta: "A" })).id as string;
    await accion("cancelar", r1);
    const r2 = resultado(await herramienta("responder_duda", { id: d, respuesta: "B" })).id as string;
    expect(r2).not.toBe(r1);
    expect((await siguiente())!.encargo).toMatchObject({ id: r2, texto: "B" });
  });
  it("el Mac puede cerrar con coste y session_id nulos (antes daba 400 y quedaba en_curso)", async () => {
    const id = await crear();
    await siguiente();
    await mac("estado", { id, estado: "en_curso" });
    expect((await mac("estado", { id, estado: "fallo", resumen: "salió mal", coste_usd: null, session_id: null })).status).toBe(204);
  });
  it("«desde» muy antiguo se limita a 7 días", async () => {
    const r = await (await app("cola?desde=2020-01-01T00:00:00.000Z")).json<{ hoy: { desde: string } }>();
    expect(Date.now() - Date.parse(r.hoy.desde)).toBeLessThanOrEqual(7 * 24 * 3600e3 + 5000);
  });
  it("encargos sin «orden» (tras volver un rato al código viejo) van al final, no delante", async () => {
    const a = await crear("A");
    await runInDurableObject(stub(), (obj, ctx) => {
      ctx.storage.sql.exec(`INSERT INTO encargos (id, equipo, sesion, payload, firma, estado, creado, actualizado)
        SELECT 'enc_viejo', equipo, 'V', payload, firma, 'pendiente', creado, actualizado FROM encargos WHERE id = ?`, a);
      new Buzon(ctx, env);
    });
    expect((await siguiente())!.encargo.id).toBe(a);
  });
});

describe("cerrar encargos colgados (en curso sin señal)", () => {
  const empezar = async (sesionNombre: string, hace: number) => {
    const id = await crear(sesionNombre);
    await siguiente();
    await mac("estado", { id, estado: "en_curso" });
    await runInDurableObject(stub(), (_obj, ctx) => ctx.storage.sql.exec("UPDATE encargos SET actualizado = ?, creado = ? WHERE id = ?",
      new Date(Date.now() - hace).toISOString(), new Date(Date.now() - hace).toISOString(), id));
    return id;
  };
  it("cierra los viejos y respeta el que trabaja de verdad y los recientes", async () => {
    const DIA = 24 * 3600e3;
    const viejo = await empezar("Coordinador A", 13 * DIA);
    const viejoMili = await empezar("Construccion MILI forma A", 2 * DIA);
    const mili = await empezar("Construccion MILI forma A", 7 * 3600e3); // el más nuevo de una sesión ocupada
    const reciente = await empezar("Home y rubros", 2 * 3600e3);
    await mac("sesiones", { sesiones: [sesion("Construccion MILI forma A", "ocupada")] });
    const cola = resultado(await herramienta("ver_cola", {})).cola as { id: string; acciones: string[]; motivo: string }[];
    expect(cola.find((c) => c.id === viejo)).toMatchObject({ acciones: ["cerrar"], motivo: expect.stringContaining("colgado") });
    expect(cola.find((c) => c.id === mili)).toMatchObject({ acciones: [], motivo: "Trabajando" });
    expect(await herramienta("cerrar_colgado", { id: mili })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("trabajando ahora") });
    expect(await herramienta("cerrar_colgado", { id: reciente })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("puede seguir") });
    const r = resultado(await herramienta("cerrar_colgados", {}));
    expect((r.cerrados as { id: string }[]).map((c) => c.id).sort()).toEqual([viejo, viejoMili].sort());
    expect((r.respetados as { id: string }[]).map((c) => c.id).sort()).toEqual([mili, reciente].sort());
    expect(await herramienta("leer_resultado", { id: viejo })).toMatchObject({ ok: true, resultado: { estado: "fallo", resumen: expect.stringContaining("No se paró nada") } });
    expect(await herramienta("ver_estado", { id: mili })).toMatchObject({ ok: true, resultado: { estado: "en_curso" } });
    // Si el Mac viejo contestara tarde, no puede revivirlo.
    expect((await mac("estado", { id: viejo, estado: "hecho" })).status).toBe(409);
  });
  it("la app también puede cerrarlo, con la misma regla", async () => {
    const id = await empezar("Traducciones app", 9 * 24 * 3600e3);
    expect((await accion("cerrar", id)).status).toBe(200);
    const pendiente = await crear("Otra");
    expect((await accion("cerrar", pendiente)).status).toBe(409);
  });
});

describe("candado y respuestas a dudas", () => {
  const conDuda = async (sesionNombre: string, hace = 0) => {
    const id = await crear(sesionNombre);
    await siguiente();
    await mac("estado", { id, estado: "en_curso" });
    await mac("estado", { id, estado: "duda", resumen: "¿A o B?" });
    if (hace) await runInDurableObject(stub(), (_obj, ctx) => ctx.storage.sql.exec("UPDATE encargos SET actualizado = ? WHERE id = ?", new Date(Date.now() - hace).toISOString(), id));
    return id;
  };
  it("una respuesta larga, o a una duda de más de 24 h, sigue esperando el «Mándalo»", async () => {
    const larga = await conDuda("L");
    expect(resultado(await conCandado("responder_duda", { id: larga, respuesta: "x".repeat(2001) }))).toMatchObject({ estado: "por_confirmar" });
    const vieja = await conDuda("V", 25 * 3600e3);
    expect(resultado(await conCandado("responder_duda", { id: vieja, respuesta: "A" }))).toMatchObject({ estado: "por_confirmar" });
  });
  it("si el chat edita una respuesta ya en cola, vuelve a esperar el «Mándalo»", async () => {
    const d = await conDuda("E");
    const r = resultado(await conCandado("responder_duda", { id: d, respuesta: "A" })).id as string;
    expect(resultado(await conCandado("editar_encargo", { id: r, texto: "otra cosa mucho más peligrosa" }))).toMatchObject({ estado: "por_confirmar" });
  });
  it("los encargos nuevos siguen necesitando el «Mándalo»", async () => {
    expect(resultado(await conCandado("mandar_encargo", { sesion: "N", texto: "A" }))).toMatchObject({ estado: "por_confirmar" });
  });
});

describe("encargos de solo lectura", () => {
  it("con candado empiezan sin «Mándalo», van firmados con la marca y sus respuestas y ediciones tampoco lo piden", async () => {
    await mac("sesiones", { sesiones: [{ ...sesion("Preguntas"), rama: "puente/preguntas" }], version: 2, proyectos: ["proyecto-a"] });
    const r = resultado(await conCandado("mandar_encargo", { sesion: "Preguntas", texto: "¿Qué hace el buzón?", solo_lectura: true }));
    expect(r).toMatchObject({ estado: "pendiente" });
    expect(r.aviso).toBeUndefined();
    const id = r.id as string;
    expect(resultado(await conCandado("editar_encargo", { id, texto: "¿Y el Mac?" }))).toMatchObject({ estado: "pendiente" });
    const body = (await siguiente())!;
    expect(body.encargo).toMatchObject({ id, texto: "¿Y el Mac?", solo_lectura: true });
    expect(JSON.stringify(body.encargo).endsWith(',"solo_lectura":true}')).toBe(true);
    expect(await firmaValida(body)).toBe(true);
    await mac("estado", { id, estado: "en_curso" });
    await mac("estado", { id, estado: "duda", resumen: "¿Cuál?" });
    const resp = resultado(await conCandado("responder_duda", { id, respuesta: "x".repeat(3000) }));
    expect(resp).toMatchObject({ estado: "pendiente" });
    expect((await siguiente())!.encargo).toMatchObject({ tipo: "respuesta", solo_lectura: true });
  });
  it("sin la marca, todo sigue igual: ni campo firmado ni salto del candado", async () => {
    const id = resultado(await conCandado("mandar_encargo", { sesion: "N", texto: "x", solo_lectura: false })).id as string;
    expect(await filas(`SELECT estado, payload FROM encargos WHERE id = '${id}'`)).toEqual([{ estado: "por_confirmar", payload: expect.not.stringContaining("solo_lectura") }]);
  });
});

describe("prioridad 2", () => {
  const empezar = async (nombre: string, equipo = "mac-1", llave = "llave-test-uno", extra: object = {}) => {
    const id = await crear(nombre, equipo, "Trabaja", extra);
    await siguiente("", llave);
    await mac("estado", { id, estado: "en_curso" }, llave);
    return id;
  };
  const v3 = (llave = "llave-test-uno", sesiones: unknown[] = []) => mac("sesiones", { sesiones, version: 3 }, llave);
  const cabeceras = async (consulta = "") => {
    const r = await mac(`siguiente${consulta}`);
    return { buzon: r.headers.get("X-Puente-Buzon"), control: r.headers.get("X-Puente-Control"), status: r.status };
  };

  it("el buzón se anuncia en cada respuesta /mac (el Mac nuevo solo usa lo nuevo si lo ve)", async () => {
    expect((await cabeceras()).buzon).toBe("4");
    expect((await mac("desconocida")).headers.get("X-Puente-Buzon")).toBe("4");
  });

  it("8. pausar: solo con Mac versión 3; el Mac lo ve en la cabecera; pasa a pausado y se retoma en la misma sesión, el primero", async () => {
    const id = await empezar("Larga");
    await mac("sesiones", { sesiones: [], version: 2 });
    expect(await herramienta("pausar_encargo", { id })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("al día") });
    await v3();
    expect(resultado(await herramienta("pausar_encargo", { id }))).toMatchObject({ estado: "en_curso", control: "pausar" });
    expect(JSON.parse((await cabeceras()).control!)).toEqual([{ id, control: "pausar" }]);
    expect(JSON.parse((await cabeceras("?v=2&no=%5B%5D&solo_control=1")).control!)).toEqual([{ id, control: "pausar" }]);
    expect((await mac("estado", { id, estado: "pausado", resumen: "Pausado por ti", session_id: "s-1" })).status).toBe(204);
    expect((await cabeceras()).control).toBeNull();
    const otro = await crear("Otra");
    const cola = resultado(await herramienta("ver_cola", {})).cola as { id: string; acciones: string[] }[];
    expect(cola.find((c) => c.id === id)!.acciones).toEqual(["retomar", "cancelar"]);
    const sigue = resultado(await herramienta("retomar_encargo", { id }));
    expect(resultado(await herramienta("retomar_encargo", { id })).id).toBe(sigue.id); // reintento: el mismo
    const body = (await siguiente())!;
    expect(body.encargo).toMatchObject({ id: sigue.id, sesion: "Larga", tipo: "encargo", nueva: null, texto: expect.stringContaining("Sigue donde lo dejaste") });
    expect(await firmaValida(body)).toBe(true);
    expect((await siguiente())!.encargo.id).toBe(otro);
    // El pausado ya retomado no sale en la cola.
    expect((resultado(await herramienta("ver_cola", {})).cola as { id: string }[]).some((c) => c.id === id)).toBe(false);
  });

  it("8. con candado, retomar no pide «Mándalo» (texto fijo del buzón); un pausado se puede abandonar", async () => {
    await v3();
    const id = await empezar("P");
    await herramienta("pausar_encargo", { id });
    await mac("estado", { id, estado: "pausado" });
    expect(resultado(await conCandado("retomar_encargo", { id }))).toMatchObject({ estado: "pendiente" });
    const otro = await empezar("Q");
    await herramienta("pausar_encargo", { id: otro });
    await mac("estado", { id: otro, estado: "pausado" });
    expect(resultado(await herramienta("cancelar_encargo", { id: otro }))).toMatchObject({ estado: "cancelado" });
  });

  it("9. parar gana a pausar; el reintento no cambia nada; el Mac no puede pasar un pausado a otro estado", async () => {
    await v3();
    const id = await empezar("S");
    await herramienta("pausar_encargo", { id });
    expect(resultado(await herramienta("parar_encargo", { id }))).toMatchObject({ control: "parar" });
    expect(resultado(await herramienta("pausar_encargo", { id }))).toMatchObject({ control: "parar" });
    await mac("estado", { id, estado: "pausado", resumen: "Parado por ti: guardado." });
    expect((await mac("estado", { id, estado: "hecho" })).status).toBe(409);
    expect(await herramienta("pausar_encargo", { id })).toMatchObject({ ok: false, status: 409 });
    const r = resultado(await herramienta("retomar_encargo", { id }));
    expect((await siguiente())!.encargo).toMatchObject({ id: r.id, texto: expect.stringContaining("NOTA-PARADA.md") });
  });

  it("8/9. la app también pausa, para y retoma", async () => {
    await v3();
    const id = await empezar("App");
    expect((await accion("pausar", id)).status).toBe(200);
    expect((await accion("parar", id)).status).toBe(200);
    await mac("estado", { id, estado: "pausado" });
    expect((await accion("retomar", id)).status).toBe(200);
  });

  it("10. progreso: solo del encargo en curso de ese Mac, sin historial, y solo escribe si cambia", async () => {
    const id = await empezar("Prog");
    const progreso = { paso: "Edit puente.mjs", archivos: ["mac/puente.mjs"], turnos: 3, coste_estimado_usd: 0.4, tope_usd: 2 };
    const antes = (await filas("SELECT COUNT(*) AS n FROM historial"))[0].n;
    const r = await mac("progreso", { id, progreso });
    expect(r.status).toBe(204);
    expect(r.headers.get("X-Puente-Buzon")).toBe("4");
    const t1 = (await filas(`SELECT actualizado FROM encargos WHERE id = '${id}'`))[0].actualizado;
    await new Promise((ok) => setTimeout(ok, 5));
    await mac("progreso", { id, progreso });
    expect((await filas(`SELECT actualizado FROM encargos WHERE id = '${id}'`))[0].actualizado).toBe(t1); // igual: no escribe
    expect((await filas("SELECT COUNT(*) AS n FROM historial"))[0].n).toBe(antes);
    expect(resultado(await herramienta("ver_estado", { id }))).toMatchObject({ progreso });
    expect((resultado(await herramienta("ver_cola", {})).cola as { motivo: string }[])[0].motivo).toBe("Trabajando: Edit puente.mjs");
    // Otro Mac no puede escribir el progreso de este encargo; uno mal formado da 400.
    await mac("progreso", { id, progreso: { ...progreso, paso: "otro" } }, "llave-test-dos");
    expect(resultado(await herramienta("ver_estado", { id })).progreso.paso).toBe("Edit puente.mjs");
    expect((await mac("progreso", { id, progreso: { paso: 1 } })).status).toBe(400);
  });

  it("11. coste estimado: mediana de los últimos del mismo modelo y esfuerzo, o del mismo modelo, o de todos", async () => {
    const x = resultado(await herramienta("mandar_encargo", { sesion: "X", texto: "x" }));
    expect(x.coste_estimado).toBeNull();
    await herramienta("cancelar_encargo", { id: x.id });
    const terminar = async (modelo: string, esfuerzo: string | undefined, coste: number) => {
      const id = await crear("T", "mac-1", "x", { modelo, ...(esfuerzo ? { esfuerzo } : {}) });
      await siguiente(); await mac("estado", { id, estado: "en_curso" }); await mac("estado", { id, estado: "hecho", coste_usd: coste });
    };
    for (const c of [1, 2, 3]) await terminar("opus", "high", c);
    for (const c of [0.1, 0.2]) await terminar("haiku", "low", c);
    expect(resultado(await herramienta("mandar_encargo", { sesion: "Y", texto: "x", modelo: "opus", esfuerzo: "high" })).coste_estimado)
      .toEqual({ usd: 2, alto_usd: 2, muestras: 3, base: "mismo modelo y esfuerzo" });
    expect(resultado(await herramienta("mandar_encargo", { sesion: "Z", texto: "x", modelo: "opus", esfuerzo: "max" })).coste_estimado)
      .toMatchObject({ base: "mismo modelo", muestras: 3 });
    expect(resultado(await herramienta("mandar_encargo", { sesion: "W", texto: "x", modelo: "haiku" })).coste_estimado)
      .toMatchObject({ base: "todos los encargos", muestras: 5 });
    const cola = await (await app("cola")).json<{ cola: { sesion: string; coste_estimado: unknown }[] }>();
    expect(cola.cola.find((c) => c.sesion === "Y")!.coste_estimado).toMatchObject({ usd: 2 });
  });

  it("12. reparto: propone pasar lo que abre sesión nueva de un Mac apagado al que tiene sitio y conoce el proyecto", async () => {
    await mac("sesiones", { sesiones: [], version: 3, proyectos: ["proyecto-a"] }, "llave-test-dos");
    await mac("sesiones", { sesiones: [], version: 3, proyectos: ["proyecto-a"] });
    await runInDurableObject(stub(), (_obj, ctx) => ctx.storage.sql.exec("UPDATE sesiones SET visto = ? WHERE equipo = 'mac-1'", new Date(Date.now() - 600_000).toISOString()));
    const nueva = await crear("Nueva", "mac-1", "x", { nueva_proyecto: "proyecto-a" });
    await crear("Vieja");
    const otraP = await crear("Otra", "mac-1", "x", { nueva_proyecto: "proyecto-a" });
    await mac("sesiones", { sesiones: [], version: 3, proyectos: ["proyecto-b"] }, "llave-test-dos");
    expect(resultado(await herramienta("ver_cola", {})).reparto).toEqual([]);
    await mac("sesiones", { sesiones: [], version: 3, proyectos: ["proyecto-a"] }, "llave-test-dos");
    const r = resultado(await herramienta("ver_cola", {})).reparto as { id: string; a: string; motivo: string }[];
    expect(r.map((x) => x.id)).toEqual([nueva, otraP]);
    expect(r[0]).toMatchObject({ de: "mac-1", a: "portatil", motivo: expect.stringContaining("no da señal") });
  });

  it("12. choques: dos encargos en curso del mismo proyecto que tocan los mismos archivos, aunque estén en Macs distintos", async () => {
    await mac("sesiones", { sesiones: [sesion("A"), sesion("C", "libre", "proyecto-b")], version: 3 });
    await mac("sesiones", { sesiones: [sesion("B")], version: 3 }, "llave-test-dos");
    const a = await empezar("A");
    const b = await empezar("B", "portatil", "llave-test-dos");
    const c = await empezar("C");
    const p = (archivos: string[]) => ({ paso: null, archivos, turnos: 1, coste_estimado_usd: null, tope_usd: null });
    await mac("progreso", { id: a, progreso: p(["src/x.ts", "src/y.ts"]) });
    await mac("progreso", { id: b, progreso: p(["src/y.ts", "README.md"]) }, "llave-test-dos");
    await mac("progreso", { id: c, progreso: p(["src/y.ts"]) });
    expect(resultado(await herramienta("ver_cola", {})).choques).toEqual([
      { proyecto: "proyecto-a", a: { id: a, equipo: "mac-1", sesion: "A" }, b: { id: b, equipo: "portatil", sesion: "B" }, archivos: ["src/y.ts"], total: 1 },
    ]);
  });

  it("la migración conserva el «orden» que ya había al añadir «pausado»", async () => {
    await runInDurableObject(stub(), (_obj, ctx) => {
      ctx.storage.sql.exec(`DROP TABLE encargos; CREATE TABLE encargos (
        id TEXT PRIMARY KEY, equipo TEXT NOT NULL, sesion TEXT NOT NULL, payload TEXT NOT NULL, firma TEXT NOT NULL,
        estado TEXT NOT NULL CHECK (estado IN ('por_confirmar','pendiente','entregado','en_curso','duda','esperando','hecho','fallo','cancelado')),
        creado TEXT NOT NULL, actualizado TEXT NOT NULL, entregado_ms INTEGER, resumen TEXT, coste_usd REAL, session_id TEXT, respuesta_id TEXT, orden INTEGER);
        INSERT INTO encargos VALUES ('enc_a','mac-1','A','{}','f','pendiente','x','x',NULL,NULL,NULL,NULL,NULL,7);
        INSERT INTO encargos VALUES ('enc_b','mac-1','B','{}','f','pendiente','x','x',NULL,NULL,NULL,NULL,NULL,3);`);
      new Buzon(ctx, env);
      expect(ctx.storage.sql.exec("SELECT id, orden, control, progreso FROM encargos ORDER BY orden").toArray()).toEqual([
        { id: "enc_b", orden: 3, control: null, progreso: null }, { id: "enc_a", orden: 7, control: null, progreso: null }]);
      ctx.storage.sql.exec("UPDATE encargos SET estado = 'pausado' WHERE id = 'enc_a'");
    });
  });
});

describe("arreglos de la revisión de prioridad 2", () => {
  const empezar = async (nombre: string, llave = "llave-test-uno", equipo = "mac-1") => {
    const id = await crear(nombre, equipo);
    await siguiente("", llave);
    await mac("estado", { id, estado: "en_curso" }, llave);
    return id;
  };
  it("ver_cola de un solo Mac no inventa sitio en el otro: reparto mira toda la cola", async () => {
    await mac("sesiones", { sesiones: [], version: 3, proyectos: ["proyecto-a"] }, "llave-test-dos");
    for (let i = 0; i < 8; i++) await empezar(`B${i}`, "llave-test-dos", "portatil");
    await mac("sesiones", { sesiones: [], version: 3, proyectos: ["proyecto-a"] });
    await runInDurableObject(stub(), (_obj, ctx) => ctx.storage.sql.exec("UPDATE sesiones SET visto = ? WHERE equipo = 'mac-1'", new Date(Date.now() - 600_000).toISOString()));
    await crear("Nueva", "mac-1", "x", { nueva_proyecto: "proyecto-a" });
    expect(resultado(await herramienta("ver_cola", { equipo: "mac-1" })).reparto).toEqual([]);
    expect(resultado(await herramienta("ver_cola", {})).reparto).toEqual([]);
    expect((resultado(await herramienta("ver_cola", { equipo: "mac-1" })).cola as unknown[]).length).toBe(1);
  });
  it("el progreso no cambia «actualizado» (una fila) y pausar desde la app no choca con él", async () => {
    await mac("sesiones", { sesiones: [], version: 3 });
    const id = await empezar("P");
    const vio = await visto(id);
    await new Promise((ok) => setTimeout(ok, 5));
    await mac("progreso", { id, progreso: { paso: "x", archivos: [], turnos: 1, coste_estimado_usd: null, tope_usd: null } });
    expect(await visto(id)).toBe(vio);
    await mac("progreso", { id, progreso: { paso: "y", archivos: [], turnos: 2, coste_estimado_usd: null, tope_usd: null } });
    expect((await accion("pausar", id, { actualizado: "2020-01-01T00:00:00.000Z" })).status).toBe(200);
  });
  it("solo_control no escribe nada y «visto» se escribe como mucho cada 30 s", async () => {
    await mac("sesiones", { sesiones: [] });
    const v1 = (await filas("SELECT visto FROM sesiones WHERE equipo = 'mac-1'"))[0].visto;
    await new Promise((ok) => setTimeout(ok, 5));
    await mac("siguiente?v=2&no=%5B%5D");
    expect((await filas("SELECT visto FROM sesiones WHERE equipo = 'mac-1'"))[0].visto).toBe(v1);
    await runInDurableObject(stub(), (_obj, ctx) => ctx.storage.sql.exec("UPDATE sesiones SET visto = '2020-01-01T00:00:00.000Z'"));
    await mac("siguiente?v=2&no=%5B%5D&solo_control=1");
    expect((await filas("SELECT visto FROM sesiones WHERE equipo = 'mac-1'"))[0].visto).toBe("2020-01-01T00:00:00.000Z");
    await mac("siguiente?v=2&no=%5B%5D");
    expect((await filas("SELECT visto FROM sesiones WHERE equipo = 'mac-1'"))[0].visto).not.toBe("2020-01-01T00:00:00.000Z");
  });
  it("no se retoma un pausado que se canceló entre medias", async () => {
    await mac("sesiones", { sesiones: [], version: 3 });
    const id = await empezar("C");
    await herramienta("pausar_encargo", { id });
    await mac("estado", { id, estado: "pausado" });
    await herramienta("cancelar_encargo", { id });
    expect(await herramienta("retomar_encargo", { id })).toMatchObject({ ok: false, status: 409 });
    expect(resultado(await herramienta("leer_resultado", { id })).resumen).toContain("estando pausado");
  });
});

describe("2.1 marca única: un encargo repetido no arranca dos veces", () => {
  it("la misma marca devuelve el que ya existe, aunque cambie el texto", async () => {
    const a = resultado(await herramienta("mandar_encargo", { sesion: "Dup1", equipo: "mac-1", texto: "Haz A", marca: "m-1" }));
    const b = resultado(await herramienta("mandar_encargo", { sesion: "Dup1", equipo: "mac-1", texto: "Haz A otra vez", marca: "m-1" }));
    expect(b.id).toBe(a.id);
    expect(b.repetido).toBe(true);
  });
  it("mismo texto y sesión mientras el primero vive: no se crea otro; otra sesión sí", async () => {
    const a = await crear("Dup2", "mac-1", "Mismo texto");
    const b = await crear("Dup2", "mac-1", "Mismo texto");
    const c = await crear("Dup3", "mac-1", "Mismo texto");
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });
  it("cuando el primero ya terminó (cancelado), sí se puede repetir sin marca", async () => {
    const a = await crear("Dup4", "mac-1", "Otra vez");
    resultado(await herramienta("cancelar_encargo", { id: a }));
    expect(await crear("Dup4", "mac-1", "Otra vez")).not.toBe(a);
  });
});
