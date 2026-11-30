import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { GitHubHandler } from "../src/github-handler";
import { bindStateToSession, createOAuthState } from "../src/workers-oauth-utils";

beforeEach(() => { vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Petición externa inesperada"); })); });
afterEach(() => { vi.unstubAllGlobals(); });

const oauthReq: AuthRequest = {
  clientId: "cliente-prueba", redirectUri: "https://cliente.test/callback",
  scope: [], state: "estado-cliente", responseType: "code",
};

async function callback(login: string, conCookie = true) {
  const { stateToken } = await createOAuthState(oauthReq, env.OAUTH_KV);
  const { setCookie } = await bindStateToSession(stateToken);
  const completeAuthorization = vi.fn().mockResolvedValue({ redirectTo: "https://cliente.test/callback?code=test" });
  if (conCookie) {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://github.com/login/oauth/access_token") return new Response("access_token=token-test", {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      });
      if (url === "https://api.github.com/user") return Response.json({ login, name: "Usuario", email: null });
      throw new Error(`Petición externa inesperada: ${url}`);
    }));
  }
  const request = new Request(`https://puente.test/callback?state=${stateToken}&code=github-code`, {
    headers: conCookie ? { Cookie: setCookie.split(";")[0] } : {},
  });
  const response = await GitHubHandler.fetch(request, {
    ...env, OAUTH_PROVIDER: { completeAuthorization } as unknown as OAuthHelpers,
  });
  return { response, completeAuthorization, request, stateToken };
}

describe("callback GitHub real", () => {
  it("devuelve 403 al login ajeno y nunca emite un token MCP", async () => {
    const { response, completeAuthorization, stateToken } = await callback("intruso");
    expect(response.status).toBe(403);
    expect(completeAuthorization).not.toHaveBeenCalled();
    expect(await env.OAUTH_KV.get(`oauth:state:${stateToken}`)).toBeNull();
  });
  it("permite el login exacto ignorando mayúsculas, sin guardar el token GitHub", async () => {
    const { response, completeAuthorization } = await callback("USUARIO-PRUEBA");
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("https://cliente.test/callback?code=test");
    expect(completeAuthorization).toHaveBeenCalledOnce();
    const props = completeAuthorization.mock.calls[0][0].props;
    expect(props.login).toBe("USUARIO-PRUEBA");
    expect(props).not.toHaveProperty("accessToken");
  });
  it("rechaza estado sin cookie del navegador antes de contactar GitHub", async () => {
    const { response, completeAuthorization } = await callback("usuario-prueba", false);
    expect(response.status).toBe(400);
    expect(completeAuthorization).not.toHaveBeenCalled();
  });
});
