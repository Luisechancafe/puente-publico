import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buzon, type Env } from "./env";
import { GitHubHandler } from "./github-handler";
import { registrarHerramientas } from "./herramientas";
import { atenderApp, atenderMac } from "./mac";
import type { Props } from "./utils";

export { Buzon } from "./buzon";
import type { RespuestaHerramienta } from "./buzon";

export class PuenteMCP extends McpAgent<Env, Record<string, never>, Props> {
  server = new McpServer({ name: "puente", version: "1.0.0" });

  async init() {
    registrarHerramientas(this.server, async (nombre, entrada) => {
      // El tipo RPC de un Record genérico es demasiado hondo para TypeScript: se fija a mano.
      const respuesta = await buzon(this.env).herramienta(this.props?.login ?? "", nombre, entrada) as unknown as RespuestaHerramienta;
      const datos = respuesta.ok ? respuesta.resultado : { error: respuesta.error, status: respuesta.status };
      return {
        content: [{ type: "text", text: JSON.stringify(datos) }],
        structuredContent: datos,
        ...(respuesta.ok ? {} : { isError: true }),
      };
    });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Estas rutas salen antes de OAuth: el Mac solo presenta su propia llave.
    const ruta = new URL(request.url).pathname;
    if (ruta.startsWith("/mac/")) return atenderMac(request, env);
    if (ruta.startsWith("/app/")) return atenderApp(request, env);
    const oauth = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: PuenteMCP.serve("/mcp", { binding: "MCP_OBJECT" }),
      authorizeEndpoint: "/authorize",
      clientRegistrationEndpoint: "/register",
      defaultHandler: GitHubHandler,
      tokenEndpoint: "/token",
      resourceMetadata: { resource: env.MCP_RESOURCE },
    });
    return oauth.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
