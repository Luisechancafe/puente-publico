# Puente

Mandas un encargo desde el chat de Claude y una sesión de Claude Code de tu Mac lo hace, sin copiar ni pegar.
El resultado vuelve al chat. Antes de hacer algo delicado (publicar, borrar, mandar algo fuera), la sesión se para
y te pide que digas «sí» con Face ID desde el móvil.

```
Chat de Claude ──(conector MCP, solo tu cuenta de GitHub)──▶ Worker de Cloudflare (buzón y cola)
                                                                  ▲          ▲
                      tu Mac sale a buscar trabajo (no abre puertos) ┘          │
Mac: mac/puente.mjs ──▶ claude -p ──▶ resultado al buzón           app web (Face ID, avisos, terminal)
```

Puente es un proyecto independiente. No está afiliado, patrocinado ni respaldado por Anthropic.
«Claude» y «Claude Code» son marcas de Anthropic, PBC; se citan solo para decir con qué herramientas funciona.
Las demás marcas citadas (Cloudflare, GitHub, Tailscale, Apple) pertenecen a sus dueños.

## Las tres piezas

| Carpeta | Qué es | Dónde corre |
|---|---|---|
| `worker/` | El **buzón**: conector MCP para el chat, cola de encargos, candado y aprobaciones | Tu cuenta de Cloudflare |
| `mac/` | El **programa del Mac**: recoge encargos, lanza Claude Code y vigila cada acción (candado por acción, guardián de claves, jaula, diario con Deshacer) | Cada Mac que trabaje |
| `app/` | La **app web** para el iPhone y el Mac: aprobar con Face ID, ver las dudas, avisos en el móvil y terminal | Un Mac, dentro de tu red de Tailscale |

`PROTOCOLO.md` es el contrato entre las piezas y manda sobre el código.

## Qué necesitas

- Un Mac con macOS, Node 22 o más y [Claude Code](https://claude.com/claude-code) instalado y con tu propia cuenta.
- Una cuenta de Cloudflare (el plan gratis vale para empezar) y una de GitHub (para entrar en el conector).
- [Tailscale](https://tailscale.com) en el Mac y en el iPhone, para abrir la app desde el móvil sin abrirla a internet.
- Un iPhone con Face ID (o un Mac con Touch ID) para aprobar.

Todo se instala con **tus** llaves. El código no trae ninguna llave, cuenta ni dirección de nadie.

## Instalar, paso a paso

### 1. El buzón (Cloudflare)

Sigue `worker/README.md`. En resumen:

1. Crea una OAuth App en GitHub (te pide la dirección de tu Worker, `https://puente.TU-SUBDOMINIO.workers.dev`).
2. En `worker/wrangler.jsonc` cambia los marcadores `TU-USUARIO-GITHUB`, `tu-subdominio` (en minúsculas) y `PON-AQUI-EL-ID-DE-TU-KV`.
   Mientras quede `TU-USUARIO-GITHUB`, nadie puede entrar.
3. `node worker/scripts/claves.mjs mac-1` imprime todas las llaves (no las guarda en ningún sitio).
   Súbelas como secretos con `npx wrangler secret put`: `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`,
   `COOKIE_ENCRYPTION_KEY`, `FIRMA_PRIVADA`, `EQUIPOS` y `APP_LLAVE`.
4. `npm ci && npm test && npx wrangler deploy` dentro de `worker/`.
5. En el chat de Claude, añade un conector con la dirección `https://puente.TU-SUBDOMINIO.workers.dev/mcp`.

### 2. El programa del Mac

```bash
cd mac && zsh instalar.sh
```

La primera vez copia `mac/config.ejemplo.json` a `~/.config/puente/config.json` y se para. Rellena ahí
los textos «PEGA AQUÍ…» (la dirección del Worker, la llave de este equipo y la clave pública, todo sale del paso 1.3)
y tus proyectos, y vuelve a ejecutarlo. Cada campo lleva su explicación en el propio fichero.
Para quitarlo: `zsh instalar.sh --quitar`.

Opcional: `zsh instalar-vigilante.sh` avisa al móvil (por ntfy) si el programa deja de responder. Necesita
`avisos_ntfy` en la config.

### 3. La app web (aprobar con Face ID)

Sigue `app/README.md`. En resumen:

1. Guarda la llave de la app (la línea `LLAVE_APP=` del paso 1.3) en el Llavero:
   `security add-generic-password -s puente -a app-llave -w`
2. `cd app && PUENTE_URL=https://puente.TU-SUBDOMINIO.workers.dev PUENTE_APP_ORIGENES=https://TU-MAC.TU-RED.ts.net:8443 zsh instalar.sh`
3. `tailscale serve --https=8443 http://127.0.0.1:8790` y abre esa dirección en el iPhone. Añádela a la pantalla de inicio.
4. **Primer arranque:** en la app, Ajustes → «Activar Face ID». El Mac enseña un código de 10 letras en
   `~/.puente-app/app/codigo-emparejar.txt`. Escríbelo en el iPhone y pon la cara. Así creas **tu propia llave**:
   cada persona y cada aparato tiene la suya, y nadie puede emparejar un aparato sin tener el Mac delante.

### 4. El terminal (opcional, apagado al principio)

La app trae un terminal para abrir una shell de tus Macs desde el móvil. **Viene apagado** y sigue apagado hasta
que tú creas `~/.puente-app/terminal.json` (hay un ejemplo en `app/terminal.ejemplo.json`) con tus equipos, tu cuenta
de Tailscale y el id de tu llave de Face ID. Pasos en `app/README.md`.

Ojo: cualquier aparato de tu red de Tailscale puede ver tu lista de tareas, decir que no a una tarea y cerrar o
posponer avisos (aprobar sí pide Face ID). No compartas tu red de Tailscale, ni ese Mac, con quien no deba hacerlo.
Contestar una duda en la app solo la apunta en el Mac: **todavía no le llega a la sesión**; contéstala desde el chat.

Quien abre el terminal puede hacer en tu Mac lo mismo que tú. Úsalo solo dentro de Tailscale
(`tailscale serve`), nunca con `tailscale funnel` ni abriendo puertos en el router.

## Seguridad, en corto

- El Mac nunca abre puertos: sale él a buscar trabajo al buzón. Cada encargo viaja firmado y el Mac comprueba la firma.
- **Candado por acción:** cada herramienta que usa la sesión pasa por un filtro. Lo normal pasa solo; lo delicado
  (publicar, borrar, tocar claves, mandar datos fuera) espera tu «sí» con Face ID; lo peligroso de verdad, no se hace nunca.
- **Guardián de claves:** la sesión no puede leer ni subir ficheros de claves. **Jaula:** solo escribe en su carpeta
  de trabajo y en las que tú pongas. **Diario:** cada decisión queda apuntada y se puede deshacer
  (`node mac/deshacer.mjs --lista`).
- Interruptor de emergencia: `zsh worker/scripts/candado-total.sh si` hace que todo espere tu «sí».

### Qué datos guarda

En tu Mac: `~/.config/puente` (config y sesiones), `~/.local/state/puente` (registro y diario de decisiones),
`~/.puente-app` (llaves públicas de Face ID con el nombre que les pongas, decisiones de la app y avisos).
En tu Cloudflare: la cola de encargos, sus resultados y un historial de accesos con el usuario de GitHub.
Nada se manda a terceros salvo lo que tú configures (Cloudflare, ntfy, Apple para los avisos push).
Si usas el Puente con datos de otras personas, eres tú quien responde de ellos (RGPD).

## Sin comprobar

- **NO CONFIRMADO:** si las condiciones de Anthropic permiten que otras personas usen sus suscripciones de Claude
  (Pro o Max) con el Puente, que lanza Claude Code de forma automática. Léelas antes de usarlo y, si dudas,
  usa una clave de la API de Anthropic.
- Los instaladores no se han probado en un Mac limpio. Pasa las pruebas en tu Mac antes de fiarte.

## Pruebas

```bash
cd mac && node --test
cd worker && npm ci && npm test && npx tsc --noEmit
cd app && npm test
```

## Licencia

Apache License 2.0 (ver `LICENSE`). Incluye partes adaptadas de Suparagent (Apache-2.0) y de la plantilla de
Cloudflare (MIT): detalles en `NOTICE`.
