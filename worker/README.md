# Puente — conector MCP

Worker TypeScript basado en la [plantilla oficial de Cloudflare](https://github.com/cloudflare/ai/tree/34a8f4c00c0871883215a7114e9a7f3e7747ee1b/demos/remote-mcp-github-oauth).
Contrato: [`../PROTOCOLO.md`](../PROTOCOLO.md). `McpAgent` + OAuth GitHub en `/mcp`;
`Buzon` SQLite único (`idFromName("buzon")`) con `encargos`, `sesiones`, `historial`.

Solo admite al usuario de GitHub puesto en `ALLOWED_GITHUB_LOGIN` (comparación del login completo, sin distinguir mayúsculas).
Expone exactamente `ver_sesiones`, `mandar_encargo`, `ver_estado`, `leer_resultado`,
`responder_duda` y `cambiar_modelo`. Las rutas `/mac/*` usan la llave de equipo y no OAuth.

## Desarrollo y pruebas

Node 22 o posterior y npm:

```sh
npm install
npm test
npx tsc --noEmit
npm run dev
```

Las pruebas corren en Workers con SQLite real y claves efímeras en memoria. Usan
`@cloudflare/vitest-plugin`, sucesor oficial de `@cloudflare/vitest-pool-workers`.
La plantilla actual usa SDK v2; se ha adaptado a `McpAgent` + SDK v1 compatible,
como exige el contrato. No se incluyen herramientas de ejemplo ni binding de IA.

Para `dev`, rellena `.dev.vars` a partir de `.dev.vars.example` con credenciales de
una OAuth App de desarrollo (callback `http://localhost:8788/callback`). No lo subas a git.

## Configuración y despliegue manual

1. En GitHub → Settings → Developer settings → OAuth Apps → New OAuth App:
   - Nombre: `puente`.
   - Homepage: `https://puente.TU-SUBDOMINIO.workers.dev`.
   - Callback: `https://puente.TU-SUBDOMINIO.workers.dev/callback`.
   - Guarda el Client ID y genera el Client secret.
2. Autentícate con `npx wrangler login`. Crea KV con
   `npx wrangler kv namespace create OAUTH_KV` y coloca su ID en `wrangler.jsonc`.
   Cambia `MCP_RESOURCE` a `https://puente.TU-SUBDOMINIO.workers.dev/mcp` y `ALLOWED_GITHUB_LOGIN` a tu usuario de GitHub.
   Opcional: `PROYECTOS_CARA` (lista separada por comas) son los proyectos que siempre piden tu cara (Face ID) antes de empezar; vacío por defecto.
   Escribe el nombre igual que el id del proyecto en tu Mac (`proyectos` de `config.json`). Vacía significa que ningún proyecto pide la cara **por su nombre**:
   siguen los otros frenos (proyecto que no se conoce, encargo sin rama propia y lo que frena el Mac acción por acción).
   Ojo con el equipo: `mandar_encargo` sin «equipo» usa `mac-1`. Si tu equipo se llama de otra forma, pásalo siempre en cada encargo o llámalo `mac-1`.
3. Ejecuta `node scripts/claves.mjs mac-1` en una terminal privada. Imprime un par
   Ed25519, una llave aleatoria de 32 bytes, su SHA-256 y el JSON de `EQUIPOS`;
   **no escribe archivos**. Conserva la privada de firma en Cloudflare y la pública
   SPKI + llave del equipo en la configuración local del Mac. No pegues claves en chats.
4. Configura estos secretos con `npx wrangler secret put NOMBRE` (los cinco primeros son obligatorios; `APP_LLAVE` solo si usas la app web):

   | Secreto | Valor |
   |---|---|
   | `GITHUB_CLIENT_ID` | Client ID de la OAuth App |
   | `GITHUB_CLIENT_SECRET` | Client secret de la OAuth App |
   | `COOKIE_ENCRYPTION_KEY` | Aleatorio independiente, por ejemplo `openssl rand -hex 32` |
   | `FIRMA_PRIVADA` | Base64 DER PKCS8 del script |
   | `EQUIPOS` | JSON `{"mac-1":"<sha256 hex de su llave>"}`; nunca la llave en claro |
   | `APP_LLAVE` (opcional, para la app web `../app`) | La línea `APP_LLAVE=` del mismo script: el SHA-256 en hexadecimal, nunca la llave en claro |

   La llave en claro de la app (`LLAVE_APP=`) va solo en el Mac de la app (Llavero, servicio `puente`, cuenta
   `app-llave`). Sin el secreto `APP_LLAVE`, las rutas `/app/*` contestan 503 y la app no puede aprobar nada.

5. Ejecuta `npm test` y `npx tsc --noEmit`. Después, con autorización para publicar,
   ejecuta `npx wrangler deploy`. Las migraciones crean `PuenteMCP` y `Buzon` con SQLite.
   Conecta el cliente MCP a `https://puente.TU-SUBDOMINIO.workers.dev/mcp`.


## Comportamiento

- El buzón firma al encolar y devuelve exactamente ese JSON y su firma al recogerlo.
  Campos superiores ausentes son `null`, en el orden del contrato. Rotar la clave de
  firma exige coordinar la pública del Mac con los encargos ya firmados en cola.
- Un `entregado` de más de 10 minutos vuelve a `pendiente` por alarma y también al
  consultar el buzón. Nunca se reencola `en_curso` automáticamente.
- El equipo sale exclusivamente de `Authorization: Bearer <llave>`. Revocación:
  elimina su entrada de `EQUIPOS`. Las comparaciones usan `timingSafeEqual` sobre
  hashes SHA-256 de 32 bytes; llaves duplicadas entre equipos se rechazan.
- `ver_estado(sesion)` devuelve el último encargo de ese nombre entre todos los equipos;
  usa `id` para desambiguar. La presencia se actualiza con cualquier petición Mac válida.
- Cada llamada de herramienta y petición Mac se audita, también errores y rechazos.
  Excepción: las vueltas vacías del Mac (`/mac/siguiente` sin encargo y `/mac/sesiones` correcto) no se guardan.
  Una petición sin identidad válida figura como `no_autenticado`. No se guardan llaves,
  tokens ni cuerpos completos en `historial`; sí el resultado, estado HTTP y encargo asociado.
- `responder_duda` conserva sesión/equipo y ajustes, con `nueva: null`. Los cambios de
  estado inválidos reciben 409; un encargo de otro equipo, 404.

Pendiente para producción: OAuth App, KV, secretos, dominio definitivo, despliegue
y prueba conjunta con el programa del Mac y credenciales reales.
