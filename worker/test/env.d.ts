import type { Env } from "../src/env";
declare global {
  namespace Cloudflare {
    interface Env extends importEnv { FIRMA_PUBLICA_TEST?: string }
  }
}
type importEnv = Env;
