# HANDOFF — Puente público (técnico)

Estado al 30/11/2026. Solo lo técnico.

## Qué es

Copia limpia del Puente para instalar con llaves propias. Tres piezas: `worker/` (Cloudflare: MCP, buzón, cola,
candado por niveles, API `/app/*`), `mac/` (programa del Mac + candado por acción), `app/` (web app: aprobar con
Face ID, dudas, avisos push, terminal). Contrato: `PROTOCOLO.md`.

Copia sin historial de un Puente anterior.

## Construcción (hecho)

- Variables `PUENTE_*`; carpeta de la app `~/.puente-app`; launchd `com.puente.mac`, `com.puente.vigilante`,
  `com.puente.app`, `com.puente.app-cola`; Llavero servicio `puente`, cuenta `app-llave`. Equipos de ejemplo `mac-1`,
  `portatil`. Estados «Pausado/Parado por ti» (Mac y Worker cambian juntos).
- Worker: `PROYECTOS_CARA` (lista, vacía) y motivo `proyecto_cara`. Marcadores en `wrangler.jsonc`; `loginPermitido`
  falla cerrado con `TU-USUARIO-GITHUB`. `scripts/claves.mjs` imprime también `LLAVE_APP` y `APP_LLAVE` (sha256).
  La pantalla de autorizar ya no carga un logo de fuera.
- Mac: `config.ejemplo.json` documentado; `carpetas_extra`, `carpeta_informes` (opcional), `avisos_ntfy` (sin tema fijo),
  `reglas_cierre` (apagadas). `comprobar-config.mjs` decide si la config está rellena. `ajustar-hook.mjs`.
  Capturas del navegador en `~/Capturas-puente`.
- App: pantallas Inicio, Pendientes, Terminal, Avisos, «Más» (Encargos) y Ajustes. `urlValida` rechaza marcadores;
  `instalar.sh` valida `PUENTE_URL` y `PUENTE_APP_ORIGENES`; `cargarEquipos` rechaza datos de ejemplo. Face ID:
  `user.id` aleatorio por registro, `persona` opcional (`PUENTE_PERSONA`, «Tu Puente»). Sin `PUENTE_URL` no manda nada.
- Imagen: estrella SVG en la cabecera (`.marca .estrella`). La app no lleva fotos: el saludo de Inicio deja un hueco
  (`.cara.vacia`); solo se pinta imagen si la persona pone la suya en Ajustes. Icono de la app: la misma estrella en
  `publico/estrella-180.png` y `estrella-512.png` (RGB, 512 «maskable»), usada en manifest, `apple-touch-icon`,
  favicon y aviso push. Caché del service worker `puente-v3`. Si cambian los PNG, actualizar su huella en el guion de
  subida.
- Licencias: `LICENSE` Apache-2.0; `NOTICE` (Suparagent, plantilla MIT de Cloudflare, fuente); OFL completa en
  `app/publico/fuentes/OFL.txt`.

## Pruebas (en un entorno que no deja abrir puertos ni arrancar un navegador)

- `mac` (`node --test`): 90, pasan 83; los 7 fallos son del entorno (`spawn EPERM` y `$TMPDIR` tratado como libre).
- `app`, todo menos `terminal-nuevo`: 100/100, con un apaño que sustituye los puertos por llamadas en memoria.
  Sin el apaño (`npm test`) fallan por `listen EPERM`. `test/terminal-nuevo.test.mjs`: 16/18 (lanzar `expect`, SIGTERM).
- `worker`: `npm ci` y `npx tsc --noEmit` sin errores. `npm test` no arranca (`listen EPERM`).
- Instaladores (`mac/instalar.sh`, `mac/instalar-vigilante.sh`, `app/instalar.sh`): no ejecutados.
- La app no se ha visto en un navegador tras el cambio de imagen.

## Falta

1. `npm test` de `worker/`, `mac/` y `app/` en un Mac normal, y probar los tres instaladores.
2. Prueba de punta a punta: chat → Worker → Mac → app (Face ID en iPhone, avisos push, terminal).
3. Contestar una duda desde la app solo la apunta en el Mac (`decisiones.jsonl`): no viaja a la sesión.
4. Ver el icono y la instalación en iPhone y Android reales (NO CONFIRMADO en aparato).
5. «Sin candado» se activa sin aviso del efecto y no caduca. «No», «Ya está» y «Mañana» no tienen deshacer.
   Rechazar, cerrar avisos y dar de baja avisos no piden Face ID dentro de la red de Tailscale.
6. El Worker no purga nunca su historial.
