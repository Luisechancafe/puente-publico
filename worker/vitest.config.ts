import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createHash, generateKeyPairSync } from "node:crypto";

// Claves efímeras: solo existen en memoria durante esta ejecución de pruebas.
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const hash = (valor: string) => createHash("sha256").update(valor).digest("hex");

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: "./wrangler.jsonc" },
    miniflare: {
      compatibilityDate: "2026-11-03",
      bindings: {
        GITHUB_CLIENT_ID: "test-client", GITHUB_CLIENT_SECRET: "test-secret",
        COOKIE_ENCRYPTION_KEY: "test-cookie-secret-not-for-production",
        FIRMA_PRIVADA: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
        FIRMA_PUBLICA_TEST: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
        EQUIPOS: JSON.stringify({ "mac-1": hash("llave-test-uno"), portatil: hash("llave-test-dos") }),
        APP_LLAVE: hash("llave-test-app"),
        ALLOWED_GITHUB_LOGIN: "usuario-prueba", // wrangler.jsonc trae un marcador con el que no entra nadie
        PROYECTOS_CARA: "proyecto-cara", // un proyecto de ejemplo que siempre pide la cara
        CANDADO: "no", // las pruebas lo ponen en «si» a propósito (conCandado); wrangler.jsonc ya lo trae encendido
      },
    },
  })],
});
