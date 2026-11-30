import { buzon, type Env } from "./env";
import { autenticarApp, autenticarEquipo } from "./seguridad";
import { ErrorPeticion, errorPublico } from "./errores";

export async function atenderMac(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const ruta = url.pathname;
  let equipo: string | null = null;
  try {
    equipo = await autenticarEquipo(request.headers.get("Authorization"), env.EQUIPOS);
    if (!equipo) throw new ErrorPeticion(401, "Llave de equipo no válida");
    let entrada: unknown = null;
    if (request.method === "POST") {
      // Límite de tamaño antes de interpretar nada (el cuerpo legítimo más grande ronda los 40 KB).
      const texto = await request.text();
      if (texto.length > 100_000) throw new ErrorPeticion(413, "Cuerpo demasiado grande");
      try { entrada = JSON.parse(texto); }
      catch { throw new ErrorPeticion(400, "JSON no válido"); }
    }
    return await buzon(env).mac(equipo, request.method, ruta, entrada, url.search);
  } catch (error) {
    const publico = errorPublico(error);
    // Las peticiones sin llave válida no tocan el buzón: así un visitante no puede llenar el historial.
    // No guardar Authorization, hashes ni cuerpos: pueden contener secretos por error.
    if (equipo) await buzon(env).registrar(equipo, `${request.method} ${ruta}`.slice(0, 100), null, publico);
    return Response.json({ error: publico.error }, {
      status: publico.status,
      headers: publico.status === 401 ? { "WWW-Authenticate": "Bearer" } : {},
    });
  }
}

/** Rutas de la app del Puente. Sin llave válida no se toca el buzón. */
export async function atenderApp(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (!env.APP_LLAVE) return Response.json({ error: "La app no está configurada (falta APP_LLAVE)" }, { status: 503 });
  if (!(await autenticarApp(request.headers.get("Authorization"), env.APP_LLAVE))) {
    return Response.json({ error: "Llave de la app no válida" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }
  let entrada: unknown = null;
  if (request.method === "POST") {
    const texto = await request.text();
    if (texto.length > 100_000) return Response.json({ error: "Cuerpo demasiado grande" }, { status: 413 });
    try { entrada = JSON.parse(texto); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
  }
  return buzon(env).app(request.method, url.pathname, entrada, url.search);
}
