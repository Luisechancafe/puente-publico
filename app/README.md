# App de Puente (`app/`)

Una web que se instala en el iPhone o el Mac (PWA). Enseña lo que espera tu permiso (tareas por aprobar y preguntas), los avisos
y, si lo enciendes, un terminal. Para decir que sí pide **Face ID** (iPhone) o **Touch ID** (Mac). Sin dependencias: solo Node 22 o más.

Servidor: `servidor.mjs` · pantallas: `publico/` · pruebas: `npm test` · arranque a mano: `npm start`.

## Qué necesitas antes

- Tu Puente ya publicado (la carpeta `../worker`) y su dirección, por ejemplo `https://DIRECCION-DE-TU-PUENTE`. **No hay dirección por defecto**: sin ella la app no manda nada a ningún sitio y solo enseña datos de ejemplo.
- La llave de la app: la línea `LLAVE_APP=` que imprime `node ../worker/scripts/claves.mjs` (el Worker guarda solo su
  SHA-256, en el secreto `APP_LLAVE`). **Todo lo que imprime ese script es secreto**: no lo pegues en chats, capturas ni correos. Ponla en una de estas dos formas:
  - variable `PUENTE_APP_LLAVE`, o
  - Llavero de macOS: `security add-generic-password -s puente -a app-llave -w`
- Tailscale en el Mac y en tus aparatos (para abrir la app desde el iPhone con HTTPS).

## Arrancar

A mano, para probar:

```bash
PUENTE_URL=https://DIRECCION-DE-TU-PUENTE node servidor.mjs
```

Abre `http://localhost:8790`. Como servicio (se arranca solo al encender el Mac):

```bash
PUENTE_URL=https://DIRECCION-DE-TU-PUENTE PUENTE_APP_ORIGENES=https://NOMBRE-DE-TU-MAC.TU-RED:8443 zsh instalar.sh
```

Esto crea `~/.puente-app` (solo tú puedes entrar), rellena las plantillas de `plantillas/` y las carga en launchd
(`com.puente.app` y `com.puente.app-cola`, que copia tu lista de tareas cada minuto). Sin `PUENTE_URL` instala la app pero **no** la cola, y lo dice.
Para pararlo: `zsh instalar.sh --quitar` (no borra tus datos).

Para abrirla desde el iPhone: `tailscale serve --https=8443 http://127.0.0.1:8790`. Nunca uses `tailscale funnel`: dejaría la app abierta a internet.

### Variables

| Variable | Para qué |
|---|---|
| `PUENTE_URL` | Dirección de tu Puente (obligatoria para aprobar de verdad) |
| `PUENTE_APP_LLAVE` | Llave de la app, si no está en el Llavero |
| `PUENTE_APP_DIR` | Carpeta de la app (por defecto `~/.puente-app`) |
| `PUENTE_APP_ORIGENES` | Direcciones desde las que se abre la app, separadas por comas (la de `tailscale serve`) |
| `PUENTE_APP_PUERTO` | Puerto local (por defecto 8790) |
| `PUENTE_PUSH_SUB` | Un correo tuyo con el formato `mailto:tu@correo.com`, como contacto en los avisos del móvil. Por defecto va `mailto:puente@localhost`, que no es un contacto real: conviene poner el tuyo porque Apple puede rechazar avisos sin un contacto válido (NO CONFIRMADO) |
| `PUENTE_PERSONA` | Nombre por defecto de quien crea una llave de Face ID (si no, «Tu Puente») |
| `PUENTE_EJEMPLO=0` | No enseñar datos de ejemplo cuando aún no hay datos reales |
| `PUENTE_PUSH=0` | Apagar los avisos en el móvil |
| `PUENTE_COLA`, `PUENTE_COLA_FRESCA=0` | Para pruebas: otra copia de la cola, o no refrescarla al abrir |

## Emparejar un aparato (activar Face ID / Touch ID)

Hay que estar delante del Mac donde corre la app. **No emparejes en un Mac que compartas con otras cuentas de usuario**: el código de emparejar es un fichero de tu carpeta y quien tenga acceso a ese Mac podría llegar a verlo. **Cada persona y cada aparato crea su propia llave**: no se comparten.

1. En el aparato (iPhone o Mac), abre la app → **Ajustes** → «Activar Face ID» (o Touch ID).
2. En el Mac, mira el código de 10 letras y números:
   ```bash
   cat ~/.puente-app/app/codigo-emparejar.txt
   ```
   Vale 10 minutos y una sola vez. Da igual mayúsculas o minúsculas, y el guion no hace falta.
   El código **no** se escribe en el registro (`registro/app.log`): ahí solo queda dónde mirar y sus dos primeros caracteres.
   Si la app se arrancó a mano en una Terminal, el código sale también en esa Terminal.
3. Escribe el código en el aparato y pon la cara o el dedo.

La primera llave pide siempre ese código. Las siguientes piden otro código del Mac, o la firma de una llave que ya esté puesta.
Con esto el aparato ya puede aprobar tareas. **Todavía no puede abrir el terminal**: falta el paso siguiente.

## Encender el terminal y apuntar una llave

> **Ojo: el terminal da una shell de tu Mac.** Quien lo abra puede hacer en él lo mismo que tú. Por eso solo se abre
> **después de `tailscale serve`** (dentro de tu red privada de Tailscale) y con una llave apuntada a mano. **Nunca lo dejes expuesto a internet**
> (nada de `tailscale funnel`, ni abrir el puerto en el router).

El terminal solo lo abren las llaves apuntadas a mano en `~/.puente-app/terminal.json`. Una llave recién emparejada
no vale hasta que alguien, con el Mac delante, la apunta. Si falta el fichero, o `logins` o `llaves` están vacías, el terminal está apagado.

1. La primera vez, copia el ejemplo desde esta carpeta (`app/`):
   ```bash
   cp terminal.ejemplo.json ~/.puente-app/terminal.json && chmod 600 ~/.puente-app/terminal.json
   ```
2. Mira el id de la llave que acabas de emparejar (la de `alta` más reciente):
   ```bash
   node herramientas/ver-llaves.mjs
   ```
   Cada línea trae la fecha de alta, la persona, la dirección donde se creó y el id (el texto largo del final). Comprueba que la fecha es la de ahora.
3. Edita `~/.puente-app/terminal.json`:
   - `llaves`: pega el id entre comillas, en lugar del texto de relleno. Varias llaves: `["id1", "id2"]`.
   - `logins`: tu cuenta de Tailscale (la que sale en `tailscale status`). Obligatorio.
   - `equipos`: `"local"` para este Mac, o `"ssh usuario@nombre-de-tailscale"` para los demás.
4. Reinicia la app (Ajustes → «Reiniciar la app», o `launchctl kickstart -k gui/$(id -u)/com.puente.app`). El fichero solo se lee al arrancar.

Quitar el permiso a un aparato: borra su id de `llaves` y reinicia. Apagar el terminal: deja `llaves` vacía o mueve `terminal.json` a otra carpeta.

## Cómo se protege el terminal

- Solo llega por `tailscale serve` (a `127.0.0.1`, con la cabecera `Tailscale-User-Login` de una cuenta de `logins`). Esto protege de la red, no de un programa de este mismo Mac, que puede inventarse la cabecera: por eso la barrera de verdad es la llave apuntada.
- Cada apertura pide la cara con una llave de `llaves` y queda apuntada en `~/.puente-app/app/decisiones.jsonl` (`tipo: "terminal"`, equipo, id de la llave y cuenta de Tailscale). Un intento con una llave no apuntada queda como `terminal-rechazado`. Lo que se escribe en el terminal no se guarda.
- La sesión se cierra sola a los 10 minutos, a los 3 sin teclear, al reiniciar la app y al parar el servicio. Lo lanzado con `nohup` o `disown` sigue vivo, como en cualquier terminal.

## Avisos en el móvil

Desde otro programa del Mac: `node herramientas/avisar.mjs "Título" "Texto" [#/ruta]`. Primero se lo pide a la app (con un secreto que vive en
`~/.puente-app/app/avisar.secreto`, solo legible por ti); si la app no está en marcha, lo manda desde ahí con sus claves. En el iPhone, primero añade la app
a la pantalla de inicio y luego activa los avisos en Ajustes.

## Qué lee y qué escribe

Lee la copia de tu lista de tareas (`~/.puente-app/puente/cola.json`, la deja `exportador-cola.mjs`) y los avisos de `~/.puente-app/*/avisos.jsonl`.
Lo único que manda fuera es el «sí» con Face ID de una tarea real. Escribe solo en `~/.puente-app/app/`: `decisiones.jsonl`, `avisos.json`, `llaves.json` (solo llaves públicas) y `push.json`.
Si existe `~/.puente-app/puente-si.off`, el «sí» no viaja (la app lo dice).

El icono de la app (pantalla de inicio y avisos) es una estrella. Para poner el tuyo:

1. Sustituye `publico/estrella-180.png` y `publico/estrella-512.png` por dos imágenes PNG con el mismo nombre, de 180×180 y 512×512 puntos.
2. En `publico/sw.js`, sube el número de `VERSION` (por ejemplo de `puente-v3` a `puente-v4`) para que no se quede la copia vieja.
3. El icono antiguo puede tardar hasta un día en cambiar. Si ya tenías la app en la pantalla de inicio y sigue igual, quítala y vuelve a añadirla; puede que tengas que activar otra vez los avisos.

La estrella de arriba a la izquierda es un dibujo aparte (en `publico/index.html`).

La app no trae fotos. En Ajustes → «Tu asistente» puedes poner tu foto o un color con tu inicial: se ve dentro de la app, no cambia
el icono.
