import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { equipoSchema, mensajeFirmado, type Encargo } from "./protocolo";

/** Marcadores de wrangler.jsonc sin cambiar («TU-USUARIO-GITHUB»…): nadie entra hasta que se pone un login de verdad. */
export const esMarcador = (valor: string) => /^(TU-|PON-AQUI|PEGA-AQUI)/i.test(valor.trim());

export function loginPermitido(login: unknown, permitido: string): boolean {
  return typeof login === "string" && !!permitido && !esMarcador(permitido) && login.toLowerCase() === permitido.toLowerCase();
}

export function desdeBase64(valor: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(valor), (c) => c.charCodeAt(0));
}

export function aBase64(valor: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(valor)));
}

const equiposSchema = z.record(equipoSchema, z.string().regex(/^[a-f0-9]{64}$/i));
export function equiposConfigurados(secreto: string): Record<string, string> {
  return equiposSchema.parse(JSON.parse(secreto));
}

export async function autenticarEquipo(authorization: string | null, secreto: string): Promise<string | null> {
  const equipos = equiposConfigurados(secreto);
  const match = /^Bearer ([^\s]+)$/i.exec(authorization ?? "");
  if (!match) return null;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1])));
  let equipo: string | null = null;
  let coincidencias = 0;
  // Se comparan TODOS los hashes de 32 bytes con la primitiva nativa, sin retorno anticipado.
  for (const [nombre, esperado] of Object.entries(equipos)) {
    const bytes = Uint8Array.from(esperado.match(/../g)!, (b) => parseInt(b, 16));
    if (timingSafeEqual(hash, bytes)) { equipo = nombre; coincidencias++; }
  }
  return coincidencias === 1 ? equipo : null;
}

/** Llave de la app del Puente: compara su sha256 con APP_LLAVE (hex) en tiempo constante. */
export async function autenticarApp(authorization: string | null, esperado: string | undefined): Promise<boolean> {
  const match = /^Bearer ([^\s]+)$/i.exec(authorization ?? "");
  if (!match || !/^[a-f0-9]{64}$/i.test(esperado ?? "")) return false;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1])));
  return timingSafeEqual(hash, Uint8Array.from(esperado!.match(/../g)!, (b) => parseInt(b, 16)));
}

export async function firmarTexto(texto: string, privada: string): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", desdeBase64(privada), "Ed25519", false, ["sign"]);
  return aBase64(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(texto)));
}

export const firmarEncargo = (encargo: Encargo, privada: string) => firmarTexto(mensajeFirmado(encargo), privada);
