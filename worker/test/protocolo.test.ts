import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  equipoSchema, sesionSchema, toolSchemas, macEstadoSchema, macSesionesSchema,
  mensajeFirmado, type Encargo,
} from "../src/protocolo";
import { autenticarEquipo, desdeBase64, firmarEncargo, loginPermitido } from "../src/seguridad";

const id = "enc_01234567-89ab-4cde-8f01-234567890abc";
const encargo: Encargo = {
  creado: "2026-11-03T15:00:00.000Z", id, sesion: "Google", equipo: "mac-1",
  tipo: "encargo", texto: "Comprueba la maqueta 🧭", nueva: null, contexto: null, modelo: null, esfuerzo: null,
};

describe("firma y autenticación", () => {
  it("firma bytes canónicos verificables con la pública SPKI, y detecta modificaciones", async () => {
    const firma = await firmarEncargo(encargo, env.FIRMA_PRIVADA);
    const publica = await crypto.subtle.importKey("spki", desdeBase64(env.FIRMA_PUBLICA_TEST!), "Ed25519", false, ["verify"]);
    // Vector independiente: no usar mensajeFirmado para generar lo que verifica la prueba.
    const canonico = JSON.stringify({ id, equipo: "mac-1", sesion: "Google", tipo: "encargo",
      texto: "Comprueba la maqueta 🧭", contexto: null, modelo: null, esfuerzo: null,
      nueva: null, creado: "2026-11-03T15:00:00.000Z" });
    expect(await crypto.subtle.verify("Ed25519", publica, desdeBase64(firma), new TextEncoder().encode(canonico))).toBe(true);
    expect(await crypto.subtle.verify("Ed25519", publica, desdeBase64(firma), new TextEncoder().encode(canonico.replace("Google", "Otra")))).toBe(false);
  });
  it("incluye todos los campos ausentes como null, en orden", () => {
    expect(mensajeFirmado({ id })).toBe(`{"id":"${id}","equipo":null,"sesion":null,"tipo":null,"texto":null,"contexto":null,"modelo":null,"esfuerzo":null,"nueva":null,"creado":null}`);
  });
  it("firma «nueva» igual que el Mac (mismo vector que mac/puente.test.mjs)", () => {
    expect(mensajeFirmado({ creado: "x", id: "y", nueva: { rama: "r", proyecto: "p" } })).toBe('{"id":"y","equipo":null,"sesion":null,"tipo":null,"texto":null,"contexto":null,"modelo":null,"esfuerzo":null,"nueva":{"proyecto":"p","rama":"r"},"creado":"x"}');
    expect(mensajeFirmado({ nueva: { proyecto: "p" } as Encargo["nueva"] })).toContain('"nueva":{"proyecto":"p","rama":null}');
  });
  it("deriva el equipo solo de la llave y permite revocarla", async () => {
    expect(await autenticarEquipo("Bearer llave-test-uno", env.EQUIPOS)).toBe("mac-1");
    expect(await autenticarEquipo("Bearer llave-test-dos", env.EQUIPOS)).toBe("portatil");
    for (const llave of [null, "Bearer incorrecta", "Basic llave-test-uno", "Bearer "]) {
      expect(await autenticarEquipo(llave, env.EQUIPOS)).toBeNull();
    }
    expect(await autenticarEquipo("Bearer llave-test-uno", "{}")).toBeNull();
    const hash = JSON.parse(env.EQUIPOS)["mac-1"];
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(await autenticarEquipo("Bearer llave-test-uno", JSON.stringify({ uno: hash, dos: hash }))).toBeNull();
  });
  it("acepta solo el login completo, sin distinguir mayúsculas", () => {
    expect(loginPermitido("uSUARIO-pruebA", "usuario-prueba")).toBe(true);
    for (const login of ["otro", "usuario-prueba-mal", " usuario-prueba", "", null]) {
      expect(loginPermitido(login, "usuario-prueba")).toBe(false);
    }
  });
  it("con el marcador de wrangler.jsonc sin cambiar no entra nadie", () => {
    for (const marcador of ["TU-USUARIO-GITHUB", "tu-usuario-github", "PON-AQUI-TU-LOGIN", ""]) {
      expect(loginPermitido(marcador, marcador)).toBe(false);
    }
  });
});

describe("límites del protocolo", () => {
  it("sesion: Unicode, 1–40 caracteres, sin rutas ni metacaracteres", () => {
    expect(sesionSchema.safeParse("Árbol 東京 3_- ").success).toBe(true);
    expect(sesionSchema.safeParse("x".repeat(40)).success).toBe(true);
    for (const nombre of ["", "x".repeat(41), "../tmp", "a;b", "a\nb"]) {
      expect(sesionSchema.safeParse(nombre).success).toBe(false);
    }
  });
  it("equipo: 1–30 caracteres de la clase exacta", () => {
    expect(equipoSchema.safeParse("x".repeat(30)).success).toBe(true);
    for (const equipo of ["", "x".repeat(31), "MacMini", "mac_mini", "mac/mini"]) {
      expect(equipoSchema.safeParse(equipo).success).toBe(false);
    }
  });
  it("texto/respuesta/resumen: 20000; contexto: 10000; exceso rechazado", () => {
    const base = { sesion: "Google", texto: "x".repeat(20_000), contexto: "x".repeat(10_000) };
    expect(toolSchemas.mandar_encargo.parse(base).equipo).toBe("mac-1");
    expect(toolSchemas.mandar_encargo.safeParse({ ...base, texto: base.texto + "x" }).success).toBe(false);
    expect(toolSchemas.mandar_encargo.safeParse({ ...base, contexto: base.contexto + "x" }).success).toBe(false);
    for (const n of [20_000, 20_001]) {
      expect(toolSchemas.responder_duda.safeParse({ id, respuesta: "x".repeat(n) }).success).toBe(n === 20_000);
      expect(macEstadoSchema.safeParse({ id, estado: "hecho", resumen: "x".repeat(n) }).success).toBe(n === 20_000);
    }
  });
  it("rechaza modelo/esfuerzo inválidos, rutas de proyecto y selección de equipo en el cuerpo Mac", () => {
    const base = { sesion: "Google", texto: "" };
    for (const extra of [{ modelo: "gpt" }, { esfuerzo: "ultra" }, { nueva_proyecto: "/tmp" }, { nueva_rama: "main" }]) {
      expect(toolSchemas.mandar_encargo.safeParse({ ...base, ...extra }).success).toBe(false);
    }
    expect(toolSchemas.ver_estado.safeParse({}).success).toBe(false);
    expect(toolSchemas.ver_estado.safeParse({ id, sesion: "Google" }).success).toBe(false);
    expect(macEstadoSchema.safeParse({ id, estado: "hecho", equipo: "portatil" }).success).toBe(false);
    expect(macEstadoSchema.safeParse({ id, estado: "por_confirmar" }).success).toBe(false);
    expect(macEstadoSchema.safeParse({ id, estado: "cancelado" }).success).toBe(false);
    expect(macEstadoSchema.safeParse({ id, estado: "pendiente" }).success).toBe(true); // devolver a la cola
    expect(macEstadoSchema.safeParse({ id, estado: "hecho", coste_usd: -1 }).success).toBe(false);
    expect(macSesionesSchema.safeParse({ sesiones: [{ nombre: "x", proyecto: "p", estado: "roto" }] }).success).toBe(false);
  });
});
