// Candado por acción dentro del buzón: estado al nacer, etiquetas, registro, modo desde la app y aprobación de una acción.
import { env, SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Buzon, type RespuestaHerramienta } from "../src/buzon";
import { buzon, type Env } from "../src/env";

const stub = () => buzon(env);
type R = RespuestaHerramienta;
// El modo se lee de env: otra instancia sobre el MISMO almacenamiento, con el candado que toque.
const con = (vars: Partial<Env>) => (nombre: string, entrada: unknown = {}) => runInDurableObject(stub(), (_obj, ctx) =>
  new Buzon(ctx, { ...env, ...vars }).herramienta("usuario-prueba", nombre, entrada)) as unknown as Promise<R>;
const niveles = con({ CANDADO: "niveles" });
const interruptor = con({ CANDADO: "niveles", CANDADO_TOTAL: "si" });
const resultado = (r: R) => { if (!r.ok) throw new Error(r.error); return r.resultado; };
function mac(ruta: string, cuerpo?: unknown, llave = "llave-test-uno") {
  return SELF.fetch(`https://puente.test/mac/${ruta}`, {
    method: cuerpo === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${llave}`, "Content-Type": "application/json" },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
}
const sesion = (nombre: string, proyecto = "proyecto-a", rama: string | null = `puente/${nombre.toLowerCase()}`) =>
  ({ nombre, proyecto, rama, estado: "libre", modelo: null, esfuerzo: null });
type Candado = { modo: string; cara: boolean; accion: string | null; firma: string };
const siguiente = async () => {
  const r = await mac(`siguiente?v=2&no=${encodeURIComponent("[]")}`);
  return r.status === 204 ? null : (await r.json<{ encargo: Record<string, unknown>; candado: Candado }>());
};
const app = (ruta: string, cuerpo?: unknown) => SELF.fetch(`https://puente.test/app/${ruta}`, {
  method: cuerpo === undefined ? "GET" : "POST", headers: { Authorization: "Bearer llave-test-app", "Content-Type": "application/json" },
  body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo) });
const HUELLA = "a".repeat(64);
/** Deja un encargo en «duda»; con `accion`, como si el Mac hubiera frenado una acción que pide la cara. */
async function enDuda(sesionNombre: string, resumen: string, accion?: { comando: string; sha256: string }) {
  const id = resultado(await niveles("mandar_encargo", { sesion: sesionNombre, texto: "Haz un informe" })).id as string;
  await siguiente();
  await mac("estado", { id, estado: "en_curso" });
  expect((await mac("estado", { id, estado: "duda", resumen, ...(accion ? { accion_pendiente: accion } : {}) })).status).toBe(204);
  return id;
}
async function filas(sql: string) {
  return runInDurableObject(stub(), (_obj, ctx) => ctx.storage.sql.exec(sql).toArray());
}

beforeEach(async () => {
  await runInDurableObject(stub(), async (obj, ctx) => {
    (obj as unknown as { estimas: Map<string, unknown> }).estimas.clear();
    ctx.storage.sql.exec("DELETE FROM encargos; DELETE FROM sesiones; DELETE FROM historial; DELETE FROM ajustes;");
    (obj as unknown as { modoApp: unknown }).modoApp = null;
    await ctx.storage.deleteAlarm();
  });
  await mac("sesiones", { sesiones: [sesion("Estudio"), sesion("Web"), sesion("Tienda", "proyecto-cara-tienda"), sesion("Suelta", "proyecto-a", null),
    sesion("EnMain", "proyecto-a", "main")], version: 4, proyectos: ["proyecto-a", "proyecto-cara-tienda", "proyecto-b"] });
  await mac("sesiones", { sesiones: [sesion("Estudio"), sesion("Cara", "proyecto-cara-tienda")], version: 2, proyectos: ["proyecto-a", "proyecto-cara-tienda"] }, "llave-test-dos");
});

describe("candado por acción en el buzón", () => {
  it("«Estoy pensando una herramienta para Proyecto A» (proyecto proyecto-a, rama propia) pasa solo y queda en el registro sin el texto", async () => {
    const r = resultado(await niveles("mandar_encargo", { sesion: "Estudio", texto: "Estoy pensando una herramienta para Proyecto A" }));
    expect(r).toMatchObject({ estado: "pendiente", nivel: { nivel: "solo", motivos: [], etiquetas: [] } });
    expect(r.aviso).toBeUndefined();
    const s = (await siguiente())!;
    expect(s.encargo.id).toBe(r.id);
    expect(s.candado).toMatchObject({ modo: "accion", cara: false, accion: null, firma: expect.any(String) });
    const reg = resultado(await niveles("ver_pasaron_solos", {}));
    expect(reg).toMatchObject({ modo: "accion", total: 1 });
    expect(reg.encargos[0]).toMatchObject({ id: r.id, sesion: "Estudio", equipo: "mac-1", nivel: "solo", origen: "mandar", proyecto: "proyecto-a", estado_ahora: "entregado" });
    expect(JSON.stringify(await filas("SELECT detalle FROM historial"))).not.toMatch(/herramienta/);
  });

  it("las palabras ya no frenan: producción, pagos o «hazlo» pasan solos y la cola los etiqueta", async () => {
    for (const texto of ["Arregla el botón y despliega en producción", "Arregla el botón de la pantalla de pagos de Proyecto A en tu rama",
      "Mira si el dominio de proyecto-a.example tiene SPF", "Hazlo como te dije", "Al acabar, borra la carpeta de capturas"]) {
      expect(resultado(await niveles("mandar_encargo", { sesion: "Web", texto })), texto).toMatchObject({ estado: "pendiente", nivel: { nivel: "solo" } });
    }
    const cola = resultado(await niveles("ver_cola", {}));
    expect(cola).toMatchObject({ candado: true, modo_candado: "accion" });
    expect(cola.cola[0]).toMatchObject({ estado: "pendiente", etiqueta: "menciona producción", nivel: { etiquetas: ["produccion"] } });
    expect(cola.cola[1]).toMatchObject({ etiqueta: "menciona pagos" });
    expect(cola.cola[3]).toMatchObject({ etiqueta: "menciona instrucciones que están en otro sitio" });
  });

  it("una clave pegada en el texto no entra en el registro ni en el historial", async () => {
    const r = resultado(await niveles("mandar_encargo", { sesion: "Estudio", texto: "Haz un informe. Usa sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv" }));
    expect(r).toMatchObject({ nivel: { etiquetas: ["secreto_pegado"] } });
    expect(JSON.stringify(await filas("SELECT * FROM historial"))).not.toMatch(/AbCdEf/);
    expect(JSON.stringify(await filas("SELECT nivel FROM encargos"))).not.toMatch(/AbCdEf/);
  });

  it("estructural: sesión desconocida, proyecto de la lista y sin rama propia siguen esperando la cara, y la cola dice por qué", async () => {
    expect(resultado(await niveles("mandar_encargo", { sesion: "Nadie", texto: "Haz un informe" }))).toMatchObject({ estado: "por_confirmar", nivel: { motivos: ["proyecto_desconocido"] } });
    expect(resultado(await niveles("mandar_encargo", { sesion: "Tienda", texto: "Haz un informe" }))).toMatchObject({ estado: "por_confirmar", nivel: { motivos: ["proyecto_cara"] }, aviso: expect.stringContaining("proyecto_cara") });
    expect(resultado(await niveles("mandar_encargo", { sesion: "Nueva", texto: "Haz un informe", nueva_proyecto: "proyecto-cara-tienda" }))).toMatchObject({ estado: "por_confirmar" });
    expect(resultado(await niveles("mandar_encargo", { sesion: "Tienda", nueva_proyecto: "proyecto-b", texto: "Revisa el informe" }))).toMatchObject({ estado: "por_confirmar", nivel: { motivos: ["proyecto_cara"] } });
    expect(resultado(await niveles("mandar_encargo", { sesion: "Suelta", texto: "Arregla el informe" }))).toMatchObject({ estado: "por_confirmar", nivel: { motivos: ["sin_rama_propia"] } });
    expect(resultado(await niveles("mandar_encargo", { sesion: "EnMain", texto: "Arregla el informe" }))).toMatchObject({ estado: "por_confirmar", nivel: { motivos: ["sin_rama_propia"] } });
    expect(resultado(await niveles("mandar_encargo", { sesion: "Otra", texto: "Arregla el informe", nueva_proyecto: "proyecto-a", nueva_rama: "main" }))).toMatchObject({ estado: "por_confirmar", nivel: { motivos: ["sin_rama_propia"] } });
    expect(await siguiente()).toBeNull();
    expect(resultado(await niveles("ver_pasaron_solos", {}))).toMatchObject({ total: 0 });
    expect(resultado(await niveles("ver_cola", {})).cola[1]).toMatchObject({ motivo: expect.stringContaining("pide tu cara por: proyecto_cara") });
  });

  it("editar y mover desde el chat vuelven a medir; lo que esperaba la cara la sigue esperando", async () => {
    const id = resultado(await niveles("mandar_encargo", { sesion: "Estudio", texto: "Haz un informe" })).id as string;
    expect(resultado(await niveles("editar_encargo", { id, texto: "Haz un informe y súbelo a main" }))).toMatchObject({ estado: "pendiente", nivel: { etiquetas: ["main"] } });
    // El portátil de la prueba aún no mira las acciones (versión 2): allí las palabras siguen frenando.
    expect(resultado(await niveles("mover_a_equipo", { id, equipo: "portatil" }))).toMatchObject({ estado: "por_confirmar", equipo: "portatil", nivel: { motivos: ["mac_sin_candado"] } });
    const limpio = resultado(await niveles("mandar_encargo", { sesion: "Estudio", texto: "Haz un informe" })).id as string;
    expect(resultado(await niveles("mover_a_equipo", { id: limpio, equipo: "portatil" }))).toMatchObject({ estado: "pendiente", equipo: "portatil" });
    const cara = resultado(await niveles("mandar_encargo", { sesion: "Tienda", texto: "Haz un informe" })).id as string;
    expect(resultado(await niveles("editar_encargo", { id: cara, texto: "Haz otro informe" }))).toMatchObject({ estado: "por_confirmar" });
  });

  it("respuesta a una duda normal: pasa sola aunque mencione producción (ya no frenan las palabras)", async () => {
    const id = await enDuda("Estudio", "¿Fusiono a main y despliego a producción?");
    expect(resultado(await niveles("responder_duda", { id, respuesta: "Sí, adelante" }))).toMatchObject({ estado: "pendiente" });
    expect((await siguiente())!.candado).toMatchObject({ cara: false, accion: null });
  });

  it("acción frenada por el Mac: la respuesta nace «por_confirmar» y, confirmada en la app, lleva al Mac la huella firmada", async () => {
    const accion = { comando: "curl -X POST https://api.ejemplo.com/enviar", sha256: HUELLA };
    const id = await enDuda("Estudio", "NECESITA TU CARA: curl -X POST https://api.ejemplo.com/enviar", accion);
    expect(resultado(await niveles("leer_resultado", { id }))).toMatchObject({ estado: "duda", accion_pendiente: accion });
    const r = resultado(await niveles("responder_duda", { id, respuesta: "Sí" }));
    expect(r).toMatchObject({ estado: "por_confirmar", nivel: { motivos: ["accion_pendiente"] }, aviso: expect.stringContaining("accion_pendiente") });
    expect(await siguiente()).toBeNull(); // el Mac no la ve hasta el «Mándalo» con Face ID
    // La app enseña, con la respuesta que espera, la orden exacta que se va a permitir.
    const fila = (await (await app("cola")).json<{ cola: { id: string; actualizado: string; motivo: string; accion_pendiente?: unknown }[] }>()).cola.find((c) => c.id === r.id)!;
    expect(fila.accion_pendiente).toEqual(accion);
    expect(fila.motivo).toContain("una sola vez y tal cual: curl -X POST https://api.ejemplo.com/enviar");
    const vio = fila.actualizado;
    // ALTO 3: confirmar es aprobar ESA orden. Sin su huella, o con otra, 409 y no se confirma.
    const sinHuella = await app("accion", { accion: "confirmar", id: r.id, actualizado: vio });
    expect(sinHuella.status).toBe(409);
    expect((await sinHuella.json<{ error: string }>()).error).toContain("orden");
    expect((await app("accion", { accion: "confirmar", id: r.id, actualizado: vio, accion_sha256: "b".repeat(64) })).status).toBe(409);
    expect((await app("accion", { accion: "confirmar", id: r.id, actualizado: vio, accion_sha256: "no-es-una-huella" })).status).toBe(400);
    expect(await siguiente()).toBeNull();
    expect(resultado(await niveles("ver_estado", { id: r.id }))).toMatchObject({ estado: "por_confirmar" });
    expect((await app("accion", { accion: "confirmar", id: r.id, actualizado: vio, accion_sha256: HUELLA })).status).toBe(200);
    const s = (await siguiente())!;
    expect(s.encargo).toMatchObject({ id: r.id, tipo: "respuesta", texto: "Sí" });
    expect(s.candado).toMatchObject({ modo: "accion", cara: true, accion: HUELLA });
    // La firma cubre id, modo, cara y huella, en ese orden: el Mac la comprueba con la clave pública de siempre.
    const clave = await crypto.subtle.importKey("spki", Uint8Array.from(atob(env.FIRMA_PUBLICA_TEST!), (c) => c.charCodeAt(0)), "Ed25519", false, ["verify"]);
    const dato = JSON.stringify({ id: r.id, modo: "accion", cara: true, accion: HUELLA });
    expect(await crypto.subtle.verify("Ed25519", clave, Uint8Array.from(atob(s.candado.firma), (c) => c.charCodeAt(0)), new TextEncoder().encode(dato))).toBe(true);
  });

  it("ALTO 3: la cola de la app lleva la orden ENTERA (sin cortar) y su huella; lo que no tiene acción pendiente se confirma como siempre", async () => {
    const comando = `curl -X POST https://api.ejemplo.com/enviar -d '${"x".repeat(3900)}' # fin`;
    const id = await enDuda("Estudio", "NECESITA TU CARA", { comando, sha256: HUELLA });
    const r = resultado(await niveles("responder_duda", { id, respuesta: "Sí" }));
    const fila = (await (await app("cola")).json<{ cola: { id: string; actualizado: string; accion_pendiente?: { comando: string; sha256: string } }[] }>()).cola.find((c) => c.id === r.id)!;
    expect(fila.accion_pendiente).toEqual({ comando, sha256: HUELLA });
    // Un encargo normal que espera la cara (proyecto de la lista) no tiene acción pendiente: no hace falta huella.
    const cara = resultado(await niveles("mandar_encargo", { sesion: "Tienda", texto: "Haz un informe" }));
    const filaCara = (await (await app("cola")).json<{ cola: { id: string; actualizado: string; accion_pendiente?: unknown }[] }>()).cola.find((c) => c.id === cara.id)!;
    expect(filaCara.accion_pendiente).toBeUndefined();
    expect((await app("accion", { accion: "confirmar", id: cara.id as string, actualizado: filaCara.actualizado })).status).toBe(200);
  });

  it("BAJO 11: si el chat edita una respuesta ya confirmada con la cara, la confirmación deja de valer (también con CANDADO=no)", async () => {
    const abierto = con({ CANDADO: "no" });
    const id = await enDuda("Estudio", "NECESITA TU CARA: x", { comando: "x", sha256: HUELLA });
    const r = resultado(await niveles("responder_duda", { id, respuesta: "No, eso no" }));
    const fila = (await (await app("cola")).json<{ cola: { id: string; actualizado: string }[] }>()).cola.find((c) => c.id === r.id)!;
    expect((await app("accion", { accion: "confirmar", id: r.id, actualizado: fila.actualizado, accion_sha256: HUELLA })).status).toBe(200);
    // El chat cambia el «No» por un «Sí» antes de que el Mac lo recoja: vuelve a esperar la cara.
    expect(resultado(await abierto("editar_encargo", { id: r.id, texto: "Sí" }))).toMatchObject({ estado: "por_confirmar" });
    expect(await siguiente()).toBeNull();
    // Un encargo normal confirmado con la cara y editado después por el chat ya no viaja como «confirmado con la cara».
    const cara = resultado(await niveles("mandar_encargo", { sesion: "Tienda", texto: "Haz un informe" }));
    const filaCara = (await (await app("cola")).json<{ cola: { id: string; actualizado: string }[] }>()).cola.find((c) => c.id === cara.id)!;
    expect((await app("accion", { accion: "confirmar", id: cara.id as string, actualizado: filaCara.actualizado })).status).toBe(200);
    resultado(await abierto("editar_encargo", { id: cara.id, texto: "Haz otra cosa distinta" }));
    const s = await siguiente();
    if (s) expect(s.candado.cara).toBe(false);
    expect(await filas(`SELECT nivel FROM encargos WHERE id = '${cara.id}'`)).not.toEqual([expect.objectContaining({ nivel: expect.stringContaining("confirmado") })]);
  });

  it("acción frenada: ni con el candado abierto (CANDADO=no) ni apagado pasa la respuesta sin la cara", async () => {
    const id = await enDuda("Estudio", "NECESITA TU CARA: x", { comando: "x", sha256: HUELLA });
    expect(resultado(await con({ CANDADO: "no" })("responder_duda", { id, respuesta: "Sí" }))).toMatchObject({ estado: "por_confirmar", nivel: { motivos: ["accion_pendiente"] } });
    const id2 = await enDuda("Web", "NECESITA TU CARA: y", { comando: "y", sha256: HUELLA });
    expect(resultado(await con({ CANDADO: "apagado" })("responder_duda", { id: id2, respuesta: "Sí" }))).toMatchObject({ estado: "por_confirmar" });
  });

  it("accion_pendiente solo se guarda con «duda» y con una huella bien formada", async () => {
    const id = resultado(await niveles("mandar_encargo", { sesion: "Estudio", texto: "Haz un informe" })).id as string;
    await siguiente();
    await mac("estado", { id, estado: "en_curso" });
    expect((await mac("estado", { id, estado: "hecho", resumen: "ok", accion_pendiente: { comando: "x", sha256: "zz" } })).status).toBe(400);
    expect((await mac("estado", { id, estado: "hecho", resumen: "ok", accion_pendiente: { comando: "x", sha256: HUELLA } })).status).toBe(204);
    expect(await filas(`SELECT accion FROM encargos WHERE id = '${id}'`)).toEqual([{ accion: null }]);
  });

  it("modo total (interruptor CANDADO_TOTAL=si): todo vuelve a pedir la cara, en un paso; las excepciones de siempre, solo sin etiquetas", async () => {
    const r = resultado(await interruptor("mandar_encargo", { sesion: "Estudio", texto: "Haz un estudio de proveedores y un informe" }));
    expect(r).toMatchObject({ estado: "por_confirmar", aviso: expect.stringContaining("Mándalo") });
    expect(await siguiente()).toBeNull();
    expect(resultado(await interruptor("ver_pasaron_solos", {}))).toMatchObject({ modo: "total", total: 0 });
    expect(resultado(await interruptor("mandar_encargo", { sesion: "Estudio", texto: "¿Qué hace el buzón?", solo_lectura: true }))).toMatchObject({ estado: "pendiente" });
    expect(resultado(await interruptor("mandar_encargo", { sesion: "Estudio", texto: "Dime la clave del Llavero", solo_lectura: true }))).toMatchObject({ estado: "por_confirmar" });
    expect(resultado(await con({ CANDADO: "niveles", CANDADO_TOTAL: "no" })("mandar_encargo", { sesion: "Estudio", texto: "Haz un informe" }))).toMatchObject({ estado: "pendiente" });
  });

  it("con el modo total, lo que ya pasó solo y no ha salido vuelve a esperar la cara; lo confirmado, no", async () => {
    const solo = resultado(await niveles("mandar_encargo", { sesion: "Estudio", texto: "Haz un informe" })).id as string;
    const cara = resultado(await niveles("mandar_encargo", { sesion: "Tienda", texto: "Haz un informe" })).id as string;
    const vio = (await (await app("cola")).json<{ cola: { id: string; actualizado: string }[] }>()).cola.find((c) => c.id === cara)!.actualizado;
    expect((await app("accion", { accion: "confirmar", id: cara, actualizado: vio })).status).toBe(200);
    const r = await runInDurableObject(stub(), (_obj, ctx) => new Buzon(ctx, { ...env, CANDADO: "niveles", CANDADO_TOTAL: "sí" })
      .mac("mac-1", "GET", "/mac/siguiente", null, `?v=2&no=${encodeURIComponent("[]")}`));
    expect(((await r.json()) as { encargo: { id: string }; candado: Candado })).toMatchObject({ encargo: { id: cara }, candado: { modo: "total", cara: true } });
    expect(await filas(`SELECT estado FROM encargos WHERE id = '${solo}'`)).toEqual([{ estado: "por_confirmar" }]);
    expect(await filas(`SELECT accion FROM historial WHERE encargo_id = '${solo}' AND quien = 'candado' ORDER BY id`)).toEqual([{ accion: "paso_solo" }, { accion: "frenado" }]);
  });

  it("la app ve el registro en /app/pasaron-solos (con su llave) y el chat no puede confirmar", async () => {
    const id = resultado(await niveles("mandar_encargo", { sesion: "Estudio", texto: "Haz un informe" })).id as string;
    expect((await SELF.fetch("https://puente.test/app/pasaron-solos")).status).toBe(401);
    const r = await app("pasaron-solos");
    expect(r.status).toBe(200);
    expect((await r.json<{ encargos: { id: string }[] }>()).encargos.map((e) => e.id)).toEqual([id]);
    expect(await niveles("confirmar_encargo", { id })).toMatchObject({ ok: false, status: 404 });
  });

  it("abierto (CANDADO=no) no mide ni registra: todo entra como antes", async () => {
    const r = resultado(await con({ CANDADO: "no" })("mandar_encargo", { sesion: "Tienda", texto: "despliega en producción" }));
    expect(r).toMatchObject({ estado: "pendiente" });
    expect(r.nivel).toBeUndefined();
    expect(await filas("SELECT * FROM historial WHERE accion = 'paso_solo'")).toEqual([]);
  });
});

describe("ajuste del candado desde la app (contrato fijo)", () => {
  const candado = async () => (await app("candado")).json<{ modo: string; cambiado: string | null; forzado?: boolean }>();

  it("GET /app/candado da el modo y cuándo se cambió; sin llave, 401", async () => {
    expect((await SELF.fetch("https://puente.test/app/candado")).status).toBe(401);
    expect(await candado()).toEqual({ modo: "apagado", cambiado: null }); // las pruebas arrancan con CANDADO="no"
  });

  it("POST /app/accion {accion:candado, modo} lo guarda, manda sobre la variable, sobrevive a un reinicio y va al historial", async () => {
    const r = await app("accion", { accion: "candado", modo: "total" });
    expect(r.status).toBe(200);
    const v = await r.json<{ modo: string; cambiado: string }>();
    expect(v).toEqual({ modo: "total", cambiado: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(await candado()).toEqual(v);
    // Total: lo que antes pasaba solo ahora espera la cara.
    expect(resultado(await niveles("mandar_encargo", { sesion: "Estudio", texto: "Haz un informe" }))).toMatchObject({ estado: "por_confirmar" });
    // Apagado: la cola solo frena lo estructural y el Mac recibe «apagado» con el encargo.
    expect((await app("accion", { accion: "candado", modo: "apagado" })).status).toBe(200);
    // Otra instancia sobre el mismo almacenamiento (como tras un reinicio) y con CANDADO="si": manda lo guardado.
    const tras = con({ CANDADO: "si" });
    const libre = resultado(await tras("mandar_encargo", { sesion: "Web", texto: "Arregla el botón y despliega en producción" }));
    expect(libre).toMatchObject({ estado: "pendiente" });
    expect(resultado(await tras("mandar_encargo", { sesion: "Tienda", texto: "Haz un informe" }))).toMatchObject({ estado: "por_confirmar", nivel: { motivos: ["proyecto_cara"] } });
    const s = await runInDurableObject(stub(), (_obj, ctx) => new Buzon(ctx, { ...env, CANDADO: "si" }).mac("mac-1", "GET", "/mac/siguiente", null, `?v=2&no=${encodeURIComponent("[]")}`));
    expect(((await s.json()) as { candado: Candado }).candado).toMatchObject({ modo: "apagado", cara: false });
    expect(await filas("SELECT quien, accion, detalle FROM historial WHERE accion = 'candado' ORDER BY id")).toEqual([
      { quien: "app", accion: "candado", detalle: JSON.stringify({ de: "abierto", a: "total" }) },
      { quien: "app", accion: "candado", detalle: JSON.stringify({ de: "total", a: "apagado" }) },
    ]);
  });

  it("un modo que no existe da 400 y no cambia nada; con el interruptor de emergencia solo se admite «total»", async () => {
    expect((await app("accion", { accion: "candado", modo: "abierto" })).status).toBe(400);
    expect((await app("accion", { accion: "candado", modo: "total", id: "x" })).status).toBe(400);
    expect(await candado()).toEqual({ modo: "apagado", cambiado: null });
    const forzado = (metodo: string, cuerpo: unknown) => runInDurableObject(stub(), (_obj, ctx) =>
      new Buzon(ctx, { ...env, CANDADO_TOTAL: "si" }).app(metodo, metodo === "GET" ? "/app/candado" : "/app/accion", cuerpo, ""));
    expect((await forzado("POST", { accion: "candado", modo: "apagado" })).status).toBe(409);
    expect(await (await forzado("GET", null)).json()).toEqual({ modo: "total", cambiado: null, forzado: true });
  });
});
