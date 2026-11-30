import { env, SELF, runInDurableObject, createExecutionContext } from "cloudflare:test";
import { expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registrarHerramientas } from "../src/herramientas";
import { buzon } from "../src/env";
import { PuenteMCP } from "../src/index";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

it("el cliente MCP ve exactamente diecisiete herramientas; llamadas inválidas se auditan", async () => {
  const server = new McpServer({ name: "puente", version: "test" });
  registrarHerramientas(server, async (nombre, entrada) => {
    const r = await buzon(env).herramienta("usuario-prueba", nombre, entrada);
    return { content: [{ type: "text", text: JSON.stringify(r) }], isError: !r.ok };
  });
  const client = new Client({ name: "prueba", version: "test" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "cambiar_modelo", "cancelar_encargo", "cerrar_colgado", "cerrar_colgados", "editar_encargo", "leer_resultado", "mandar_encargo", "mover_a_equipo",
      "mover_en_cola", "parar_encargo", "pausar_encargo", "responder_duda", "retomar_encargo", "ver_cola", "ver_estado", "ver_pasaron_solos", "ver_sesiones",
    ]);
    const mandar = tools.find((t) => t.name === "mandar_encargo")!;
    expect(mandar.inputSchema.properties?.texto).toMatchObject({ maxLength: 20_000 });
    expect(mandar.inputSchema.properties?.contexto).toMatchObject({ maxLength: 10_000 });
    const resultado = await client.callTool({ name: "mandar_encargo", arguments: { sesion: "x", texto: "x".repeat(20_001) } });
    expect(resultado.isError).toBe(true);
    const filas = await runInDurableObject(buzon(env), (_obj, ctx) => ctx.storage.sql.exec(
      "SELECT * FROM historial WHERE accion = 'mandar_encargo' ORDER BY id DESC LIMIT 1",
    ).toArray());
    expect(JSON.parse(String(filas[0].detalle))).toMatchObject({ status: 400 });
    expect((await client.callTool({ name: "add", arguments: {} })).isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
  }
});

it("/mcp requiere OAuth aunque /mac/* use llaves independientes", async () => {
  const r = await SELF.fetch("https://puente.test/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer llave-test-uno" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  expect(r.status).toBe(401);
});

it("McpAgent real recibe la identidad OAuth y sirve las diecisiete herramientas por HTTP", async () => {
  const handler = PuenteMCP.serve("/mcp", { binding: "MCP_OBJECT" });
  const transport = new StreamableHTTPClientTransport(new URL("https://puente.test/mcp"), {
    fetch: async (input, init) => {
      const ctx = createExecutionContext();
      Object.assign(ctx, { props: { login: "usuario-prueba", name: "Persona", email: null } });
      return handler.fetch(new Request(input, init), env, ctx);
    },
  });
  const client = new Client({ name: "prueba-http", version: "test" });
  await client.connect(transport);
  try {
    expect((await client.listTools()).tools).toHaveLength(17);
    const resultado = await client.callTool({ name: "cambiar_modelo", arguments: { sesion: "Prueba HTTP", modelo: "sonnet" } });
    expect(resultado.isError).not.toBe(true);
    expect(resultado.structuredContent).toHaveProperty("id");
  } finally {
    await transport.terminateSession();
    await client.close();
  }
});
