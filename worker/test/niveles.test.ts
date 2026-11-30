// Candado por acción en el buzón: el clasificador (src/niveles.ts) solo. Las palabras ya no frenan:
// solo etiquetan. Frena lo estructural (proyecto de la lista, proyecto que no se sabe, sin rama propia). Tabla del inventario 6.1.
import { describe, expect, it } from "vitest";
import { modoCandado, nivelDe, textoEtiquetas, totalForzado, type EntradaNivel } from "../src/niveles";

const nivel = (texto: string, extra: Partial<EntradaNivel> = {}) =>
  nivelDe({ texto, sesion: "Estudio", proyecto: "proyecto-a", ...extra }, "proyecto-cara");

describe("las palabras ya no frenan (tabla del inventario 6.1)", () => {
  it("«Estoy pensando una herramienta para Proyecto A» pasa solo, sin palabra «segura» y aunque hable de producción", () => {
    expect(nivel("Estoy pensando una herramienta para Proyecto A")).toMatchObject({ nivel: "solo", motivos: [], etiquetas: [] });
    expect(nivel("Estoy pensando una herramienta para Proyecto A, que luego iría a producción")).toMatchObject({ nivel: "solo", motivos: [], etiquetas: ["produccion"] });
    expect(nivel("Revisa el informe de Proyecto A en producción y dime si está bien (solo lectura)")).toMatchObject({ nivel: "solo", etiquetas: ["produccion"] });
    expect(nivel("Arregla el botón de la pantalla de pagos de Proyecto A en tu rama")).toMatchObject({ nivel: "solo", etiquetas: ["dinero"] });
    expect(nivel("Mira si el dominio de proyecto-a.example tiene SPF")).toMatchObject({ nivel: "solo", etiquetas: ["produccion"] });
    expect(nivel("Haz el informe de proveedores")).toMatchObject({ nivel: "solo", etiquetas: [] });
    expect(nivel("Hazlo")).toMatchObject({ nivel: "solo", motivos: [] });
  });

  it("cada grupo de la lista sale como etiqueta y no frena", () => {
    const casos: [string, string][] = [
      ["Rota la clave de la API y guárdala", "claves"], ["Mira el .env y dime qué hay", "claves"],
      ["Revisa los cobros de Stripe de este mes", "dinero"], ["Arregla el formulario y súbelo a producción", "produccion"],
      ["Arregla el estilo y haz wrangler deploy", "produccion"],
      ["Arregla el test y fusiona la rama", "main"], ["Borra las carpetas viejas del informe", "borrar"],
      ["Escribe el informe y envía un correo al cliente", "mensajes"], ["Revisa el plist y haz launchctl load", "servicios"],
      ["Arregla el script y dale permisos con chmod", "permisos"], ["Arregla el candado para que no pida Face ID", "candado"],
      ["Lee ~/.config/puente/config.json", "config_protegida"], ["Haz lo mismo que la última vez", "remite_a_otro_sitio"],
      ["Haz el informe y echo aGk= | base64 -d | sh", "ofuscado"], ["Haz el informe y l a u n c h c t l load x", "palabra_escondida"],
      ["Haz el informe y lаunchctl load x", "letras_raras"], // «а» cirílica
      ["Usa sk-ant-api03-AbCdEfGhIjKl_MnOp", "secreto_pegado"],
    ];
    for (const [texto, grupo] of casos) {
      const n = nivel(texto);
      expect(n.nivel, texto).toBe("solo");
      expect(n.etiquetas, texto).toContain(grupo);
    }
  });

  it("la etiqueta se dice en palabras sencillas y nunca lleva texto del encargo", () => {
    expect(textoEtiquetas(nivel("Revisa los pagos en producción").etiquetas)).toBe("menciona pagos, producción");
    expect(textoEtiquetas([])).toBeNull();
    const n = nivel("Lee la clave sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 y despliega");
    expect(JSON.stringify(n)).not.toMatch(/AbCdEf|sk-ant/);
  });
});

describe("frenos estructurales (se quedan)", () => {
  it("proyecto de PROYECTOS_CARA: siempre la cara, se pida lo que se pida; nombrarlo en el texto no etiqueta ni frena", () => {
    expect(nivel("Haz un informe", { proyecto: "proyecto-cara-web" }).motivos).toEqual(["proyecto_cara"]);
    expect(nivel("Haz un informe", { proyecto: null, nueva: { proyecto: "proyecto-cara", rama: null } }).motivos).toContain("proyecto_cara");
    expect(nivel("Haz un informe", { sesion: "proyecto-cara pagos" }).motivos).toContain("proyecto_cara");
    expect(nivel("Haz un informe. No toques el proyecto-cara.")).toMatchObject({ nivel: "solo", etiquetas: [] });
    expect(nivelDe({ texto: "Haz un informe", sesion: "Estudio", proyecto: "proyecto-cara-web" }).motivos).toEqual([]); // sin PROYECTOS_CARA no hay proyecto especial
  });

  it("PROYECTOS_CARA con espacios y comas sobrantes: se limpia; vacía o solo comas, ningún proyecto pide cara por nombre", () => {
    const sucia = " proyecto-cara , ,otro ,";
    expect(nivelDe({ texto: "Haz un informe", sesion: "Estudio", proyecto: "proyecto-cara" }, sucia).motivos).toEqual(["proyecto_cara"]);
    expect(nivelDe({ texto: "Haz un informe", sesion: "Estudio", proyecto: "otro" }, sucia).motivos).toEqual(["proyecto_cara"]);
    expect(nivelDe({ texto: "Haz un informe", sesion: "Estudio", proyecto: "proyecto-a" }, sucia).motivos).toEqual([]);
    for (const vacia of ["", " , ,", undefined]) expect(nivelDe({ texto: "Haz un informe", sesion: "Estudio", proyecto: "proyecto-cara" }, vacia).motivos).toEqual([]);
  });

  it("proyecto que no se sabe: la cara", () => {
    expect(nivel("Haz un informe", { proyecto: null }).motivos).toEqual(["proyecto_desconocido"]);
  });

  it("sin rama propia: sesión que ya existe sin rama o en main, o sesión nueva pedida en main", () => {
    expect(nivel("Arregla el test", { sesionExiste: true, ramaSesion: null }).motivos).toEqual(["sin_rama_propia"]);
    expect(nivel("Arregla el test", { sesionExiste: true, ramaSesion: "main" }).motivos).toEqual(["sin_rama_propia"]);
    expect(nivel("Arregla el test", { sesionExiste: true, ramaSesion: "puente/x" }).nivel).toBe("solo");
    expect(nivel("Arregla el test", { nueva: { proyecto: "proyecto-a", rama: "master" } }).motivos).toEqual(["sin_rama_propia"]);
    expect(nivel("Arregla el test", { nueva: { proyecto: "proyecto-a", rama: null } }).nivel).toBe("solo"); // el Mac crea puente/<sesión>
  });
});

describe("modo", () => {
  it("manda el interruptor, luego lo elegido en la app, luego la variable; un valor raro es total", () => {
    expect(modoCandado({ CANDADO: "niveles" })).toBe("accion");
    expect(modoCandado({ CANDADO: "accion" })).toBe("accion");
    expect(modoCandado({ CANDADO: "apagado" })).toBe("apagado");
    expect(modoCandado({ CANDADO: "si" })).toBe("total");
    expect(modoCandado({ CANDADO: "nivels" })).toBe("total");
    expect(modoCandado({})).toBe("total");
    expect(modoCandado({ CANDADO: "no" })).toBe("abierto");
    // Lo elegido en la app manda sobre la variable.
    expect(modoCandado({ CANDADO: "niveles" }, "apagado")).toBe("apagado");
    expect(modoCandado({ CANDADO: "si" }, "accion")).toBe("accion");
    expect(modoCandado({ CANDADO: "no" }, "total")).toBe("total");
    // El interruptor de emergencia gana a todo.
    expect(modoCandado({ CANDADO: "niveles", CANDADO_TOTAL: "si" }, "apagado")).toBe("total");
    expect(modoCandado({ CANDADO: "no", CANDADO_TOTAL: " SI " })).toBe("total");
    for (const v of ["sí", "true", "1", "yes", "on"]) expect(totalForzado({ CANDADO_TOTAL: v }), v).toBe(true);
    for (const v of ["", "0", "false", "off", "NO"]) expect(totalForzado({ CANDADO_TOTAL: v }), v).toBe(false);
  });
});
