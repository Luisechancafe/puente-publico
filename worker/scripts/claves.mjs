#!/usr/bin/env node
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";

const equipo = process.argv[2] ?? "mac-1";
if (!/^[a-z0-9-]{1,30}$/.test(equipo)) {
  console.error("Equipo no válido: usa 1–30 letras minúsculas, cifras o guiones.");
  process.exit(1);
}
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const llave = randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(llave).digest("hex");
// Solo stdout; nunca se escriben claves en disco.
console.log(`FIRMA_PRIVADA=${privateKey.export({ type: "pkcs8", format: "der" }).toString("base64")}`);
console.log(`FIRMA_PUBLICA=${publicKey.export({ type: "spki", format: "der" }).toString("base64")}`);
console.log(`LLAVE_EQUIPO=${llave}`);
console.log(`SHA256=${hash}`);
console.log(`EQUIPOS=${JSON.stringify({ [equipo]: hash })}`);
// Llave de la app web (../app): la app guarda la llave; el Worker solo su SHA-256 (secreto APP_LLAVE).
const llaveApp = randomBytes(32).toString("base64url");
console.log(`LLAVE_APP=${llaveApp}`);
console.log(`APP_LLAVE=${createHash("sha256").update(llaveApp).digest("hex")}`);
