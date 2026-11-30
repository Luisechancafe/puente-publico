import type { Buzon } from "./buzon";
import type { PuenteMCP } from "./index";

export interface Env {
  OAUTH_KV: KVNamespace;
  MCP_OBJECT: DurableObjectNamespace<PuenteMCP>;
  BUZON: DurableObjectNamespace<Buzon>;
  ALLOWED_GITHUB_LOGIN: string;
  MCP_RESOURCE: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;
  FIRMA_PRIVADA: string;
  EQUIPOS: string;
  /** "niveles" o "accion" = candado por acción (la cola solo frena lo estructural); "apagado"; "si" = total;
   * "no" = abierto. Cualquier otro valor = total. Lo elegido en la app (tabla «ajustes») manda sobre esta variable. */
  CANDADO?: string;
  /** Interruptor: "si" = candado total, gane lo que gane CANDADO. Se pone desde el Mac con
   * `printf si | npx wrangler secret put CANDADO_TOTAL` (scripts/candado-total.sh). */
  CANDADO_TOTAL?: string;
  /** Proyectos o sesiones (separados por comas) que siempre piden la cara. Vacío por defecto. */
  PROYECTOS_CARA?: string;
  /** sha256 hex de la llave de la app del Puente (rutas /app/*). Sin él, /app/* da 503. */
  APP_LLAVE?: string;
}

export function buzon(env: Env) {
  return env.BUZON.get(env.BUZON.idFromName("buzon"));
}
