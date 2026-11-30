import { env, SELF, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { buzon } from "../src/env";
import { desdeBase64 } from "../src/seguridad";
import type { RespuestaHerramienta } from "../src/buzon";

const stub = () => buzon(env);
const herramienta = (nombre: string, entrada: unknown = {}) =>
  stub().herramienta("usuario-prueba", nombre, entrada) as unknown as Promise<RespuestaHerramienta>;
let n = 0; // texto distinto cada vez: dos encargos iguales a la misma sesión cuentan como repetidos (2.1)
async function crear(equipo = "mac-1", sesion = "Google") {
  const r = await herramienta("mandar_encargo", { sesion, texto: `Revisa el proyecto ${++n}`, equipo });
  if (!r.ok) throw new Error(r.error);
  if (!("id" in r.resultado)) throw new Error("Falta id del encargo");
  return r.resultado.id as string;
}
function mac(ruta: string, cuerpo?: unknown, llave = "llave-test-uno") {
  return SELF.fetch(`https://puente.test/mac/${ruta}`, {
    method: cuerpo === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${llave}`, "Content-Type": "application/json" },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
}
async function filas(tabla: "encargos" | "sesiones" | "historial") {
  return runInDurableObject(stub(), (_obj, ctx) => ctx.storage.sql.exec(`SELECT * FROM ${tabla}`).toArray());
}

beforeEach(async () => {
  await runInDurableObject(stub(), async (_obj, ctx) => {
    ctx.storage.sql.exec("DELETE FROM encargos; DELETE FROM sesiones; DELETE FROM historial;");
    await ctx.storage.deleteAlarm();
  });
});

describe("rutas Mac y buzón SQLite", () => {
  it("rechaza llave mala con 401, sin redirección OAuth, y deja historial sin secretos", async () => {
    const r = await mac("siguiente", undefined, "llave-incorrecta");
    expect(r.status).toBe(401);
    expect(r.headers.get("Location")).toBeNull();
    // Sin llave válida no se escribe nada: un visitante no puede llenar el historial.
    expect(await filas("historial")).toHaveLength(0);
  });
  it("rechaza cuerpos enormes con 413 sin interpretarlos", async () => {
    const r = await mac("sesiones", { sesiones: [], relleno: "x".repeat(120_000) });
    expect(r.status).toBe(413);
  });
  it("una duda solo admite una respuesta: el reintento devuelve la misma", async () => {
    const id = await crear();
    await mac("siguiente");
    expect((await mac("estado", { id, estado: "en_curso" })).status).toBe(204);
    expect((await mac("estado", { id, estado: "duda", resumen: "¿A o B?" })).status).toBe(204);
    const a = await herramienta("responder_duda", { id, respuesta: "A" });
    const b = await herramienta("responder_duda", { id, respuesta: "B" });
    expect(a.ok && b.ok).toBe(true);
    expect(a.ok && "id" in a.resultado && a.resultado.id).toBe(b.ok && "id" in b.resultado && b.resultado.id);
    expect((await filas("encargos")).filter((f) => f.estado === "pendiente")).toHaveLength(1);
  });
  it("devuelve 204 vacío y entrega FIFO solo al equipo autenticado con firma verificable", async () => {
    expect((await mac("siguiente")).status).toBe(204);
    await crear("portatil");
    const primero = await crear();
    const segundo = await crear();
    const r = await mac("siguiente");
    expect(r.status).toBe(200);
    const body = await r.json<{ encargo: Record<string, unknown>; firma: string }>();
    expect(body.encargo.id).toBe(primero);
    expect(body.encargo.equipo).toBe("mac-1");
    const publica = await crypto.subtle.importKey("spki", desdeBase64(env.FIRMA_PUBLICA_TEST!), "Ed25519", false, ["verify"]);
    expect(await crypto.subtle.verify("Ed25519", publica, desdeBase64(body.firma), new TextEncoder().encode(JSON.stringify(body.encargo)))).toBe(true);
    expect((await (await mac("siguiente")).json<{ encargo: { id: string } }>()).encargo.id).toBe(segundo);
    expect((await mac("siguiente")).status).toBe(204);
    expect((await herramienta("ver_estado", { id: primero }))).toMatchObject({ ok: true, resultado: { estado: "entregado" } });
  });
  it("dos recogidas concurrentes nunca entregan el mismo encargo", async () => {
    await crear();
    const resultados = await Promise.all([mac("siguiente"), mac("siguiente")]);
    expect(resultados.map((r) => r.status).sort()).toEqual([200, 204]);
  });
  it("impide modificar encargos ajenos y rechaza equipo del cuerpo y transiciones inválidas", async () => {
    const id = await crear("portatil");
    expect((await mac("estado", { id, estado: "en_curso" })).status).toBe(404);
    expect((await mac("estado", { id, estado: "en_curso", equipo: "portatil" })).status).toBe(400);
    expect((await mac("estado", { id, estado: "hecho" }, "llave-test-dos")).status).toBe(409);
    expect((await herramienta("ver_estado", { id }))).toMatchObject({ ok: true, resultado: { estado: "pendiente" } });
  });
  it("guarda progreso, resultado, coste y session_id sin borrar campos en reintentos", async () => {
    const id = await crear();
    await mac("siguiente");
    expect((await mac("estado", { id, estado: "en_curso", session_id: "claude-123" })).status).toBe(204);
    expect((await mac("estado", { id, estado: "hecho", resumen: "Todo bien", coste_usd: 0.12 })).status).toBe(204);
    expect((await mac("estado", { id, estado: "hecho" })).status).toBe(204);
    expect(await herramienta("leer_resultado", { id })).toMatchObject({ ok: true, resultado: {
      estado: "hecho", resumen: "Todo bien", coste_usd: 0.12, session_id: "claude-123",
    } });
    expect((await mac("estado", { id, estado: "en_curso" })).status).toBe(409);
  });
  it("responder_duda exige duda y crea respuesta en la misma sesión sin abrir otra", async () => {
    const id = await crear("portatil", "Ventas");
    expect(await herramienta("responder_duda", { id, respuesta: "Sí" })).toMatchObject({ ok: false, status: 409 });
    await mac("siguiente", undefined, "llave-test-dos");
    await mac("estado", { id, estado: "en_curso" }, "llave-test-dos");
    await mac("estado", { id, estado: "duda", resumen: "¿Qué rama?" }, "llave-test-dos");
    expect(await herramienta("leer_resultado", { id })).toMatchObject({ ok: true, resultado: { resumen: "¿Qué rama?" } });
    expect(await herramienta("responder_duda", { id, respuesta: "La rama prueba" })).toMatchObject({ ok: true });
    const body = await (await mac("siguiente", undefined, "llave-test-dos")).json<{ encargo: Record<string, unknown> }>();
    expect(body.encargo).toMatchObject({ equipo: "portatil", sesion: "Ventas", tipo: "respuesta", texto: "La rama prueba", nueva: null });
  });
  it("cambiar_modelo entrega texto vacío y solo los ajustes solicitados", async () => {
    expect(await herramienta("cambiar_modelo", { sesion: "Google", modelo: "fable", esfuerzo: "max" })).toMatchObject({ ok: true });
    const body = await (await mac("siguiente")).json<{ encargo: Record<string, unknown> }>();
    expect(body.encargo).toMatchObject({ tipo: "modelo", texto: "", modelo: "fable", esfuerzo: "max", nueva: null });
  });
  it("sustituye sesiones por equipo y conserva presencia aunque la lista quede vacía", async () => {
    const sesion = { nombre: "Google", proyecto: "proyecto-a", rama: "feature/test", estado: "libre", modelo: "opus", esfuerzo: "high" };
    expect((await mac("sesiones", { sesiones: [sesion] })).status).toBe(204);
    await mac("sesiones", { sesiones: [{ ...sesion, nombre: "Ventas" }] }, "llave-test-dos");
    expect((await mac("sesiones", { sesiones: [] })).status).toBe(204);
    const r = await herramienta("ver_sesiones");
    expect(r).toMatchObject({ ok: true, resultado: { equipos: [
      { equipo: "mac-1", sesiones: [], hace_segundos: expect.any(Number) },
      { equipo: "portatil", sesiones: [{ nombre: "Ventas" }], hace_segundos: expect.any(Number) },
    ] } });
    expect((await mac("sesiones", { sesiones: [{ ...sesion, nombre: "x".repeat(41) }] })).status).toBe(400);
    expect((await filas("sesiones")).find((f) => f.equipo === "mac-1")?.sesiones).toBe("[]");
  });
  it("reencola entregados de más de 10 min mediante alarma, sin tocar en_curso", async () => {
    const reentregar = await crear();
    const activo = await crear();
    await mac("siguiente");
    await mac("siguiente");
    await mac("estado", { id: activo, estado: "en_curso" });
    await runInDurableObject(stub(), (_obj, ctx) => {
      ctx.storage.sql.exec("UPDATE encargos SET entregado_ms = ?", Date.now() - 600_001);
    });
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect(await herramienta("ver_estado", { id: reentregar })).toMatchObject({ ok: true, resultado: { estado: "pendiente" } });
    expect(await herramienta("ver_estado", { id: activo })).toMatchObject({ ok: true, resultado: { estado: "en_curso" } });
    const body = await (await mac("siguiente")).json<{ encargo: { id: string } }>();
    expect(body.encargo.id).toBe(reentregar);
  });
  it("reencola al consultar aunque la alarma no haya corrido; no antes del límite", async () => {
    const id = await crear();
    await mac("siguiente");
    await runInDurableObject(stub(), (_obj, ctx) => {
      ctx.storage.sql.exec("UPDATE encargos SET entregado_ms = ? WHERE id = ?", Date.now() - 590_000, id);
    });
    expect((await mac("siguiente")).status).toBe(204);
    await runInDurableObject(stub(), (_obj, ctx) => {
      ctx.storage.sql.exec("UPDATE encargos SET entregado_ms = ? WHERE id = ?", Date.now() - 600_001, id);
    });
    expect((await mac("siguiente")).status).toBe(200);
  });
  it("las vueltas vacías del Mac no escriben historial; entregar un encargo y cambiar su estado, sí", async () => {
    expect((await mac("siguiente")).status).toBe(204);
    expect((await mac("sesiones", { sesiones: [] })).status).toBe(204);
    expect(await filas("historial")).toHaveLength(0);
    const id = await crear();
    expect((await mac("siguiente")).status).toBe(200);
    expect((await mac("estado", { id, estado: "en_curso" })).status).toBe(204);
    expect((await filas("historial")).map((r) => r.accion)).toEqual(["mandar_encargo", "GET /mac/siguiente", "POST /mac/estado"]);
  });
  it("cada llamada, incluso inválida o desconocida, deja exactamente una fila de historial (menos las vueltas vacías)", async () => {
    await herramienta("mandar_encargo", { sesion: "Google", texto: "x".repeat(20_001) });
    await herramienta("inventada");
    await herramienta("ver_sesiones");
    await stub().herramienta("intruso", "ver_sesiones", {});
    await mac("sesiones", { sesiones: [] });
    await mac("desconocida");
    await SELF.fetch("https://puente.test/mac/estado", { method: "POST", headers: { Authorization: "Bearer llave-test-uno" }, body: "{" });
    const historial = await filas("historial");
    expect(historial).toHaveLength(6);
    expect(historial.map((r) => r.accion)).toEqual([
      "mandar_encargo", "inventada", "ver_sesiones", "ver_sesiones", "GET /mac/desconocida", "POST /mac/estado",
    ]);
    expect(historial.every((r) => typeof r.ts === "string" && typeof r.detalle === "string")).toBe(true);
    expect(await filas("encargos")).toHaveLength(0);
  });
});
