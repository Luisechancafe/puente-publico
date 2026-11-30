# Protocolo del puente (fase 1)

Contrato entre el **conector** (Cloudflare Worker, carpeta `worker/`) y el **programa del Mac** (carpeta `mac/`).
Si cambias algo aquí, cambia los dos lados.

## Piezas

- **Conector MCP** remoto en Cloudflare Workers. Inicio de sesión OAuth con GitHub (plantilla oficial
  `cloudflare/ai/demos/remote-mcp-github-oauth`). Solo acepta el login de GitHub de `ALLOWED_GITHUB_LOGIN`
  (tu usuario de GitHub). Cualquier otro login recibe 403.
- **Buzón**: un Durable Object con SQLite (`Buzon`, una sola instancia `idFromName("buzon")`).
  Tablas: `encargos`, `sesiones`, `historial`.
- **Programa del Mac** (Node, sin dependencias, launchd). Sale a buscar trabajo; el Mac nunca abre puertos.

## Encargo

```json
{
  "id": "enc_<uuid>",
  "equipo": "mac-1",
  "sesion": "Google",
  "tipo": "encargo | respuesta | modelo",
  "texto": "…",
  "contexto": "resumen de lo decidido, ruta de la maqueta, reglas (opcional)",
  "modelo": "opus | sonnet | haiku | fable | null",
  "esfuerzo": "low | medium | high | xhigh | max | null",
  "nueva": { "proyecto": "proyecto-a", "rama": "opcional" },
  "creado": "2026-11-03T15:00:00.000Z"
}
```

- `nueva` solo cuando se abre una sesión nueva; si no, `null`. El Mac traduce `proyecto` a carpeta con su
  registro local: **el conector nunca manda rutas**.
- `tipo = modelo`: solo cambia modelo/esfuerzo de la sesión (no ejecuta nada). `texto` vacío.
- `tipo = respuesta`: respuesta de quien administra el Puente a una duda; se entrega a la misma sesión como un encargo más.
- Límites (los valida el conector y otra vez el Mac): `sesion` cumple `^[\p{L}\p{N} _-]{1,40}$`,
  `texto` ≤ 20 000 caracteres, `contexto` ≤ 10 000, `equipo` cumple `^[a-z0-9-]{1,30}$`.
- Nunca viajan claves ni contraseñas. El texto **nunca se ejecuta** como comando: el Mac solo lo pasa
  como mensaje a Claude Code.

## Firma

- El conector firma cada encargo con Ed25519. Clave privada: secreto `FIRMA_PRIVADA` (PKCS8, base64).
- Mensaje firmado = `JSON.stringify` del encargo con las claves **en el orden de arriba**
  (`id, equipo, sesion, tipo, texto, contexto, modelo, esfuerzo, nueva, creado`), campos ausentes como `null`.
  `nueva`, si no es `null`, se escribe siempre como `{"proyecto":…,"rama":…}` (en ese orden, `rama` puede ser `null`).
  Ejemplo exacto en `mac/puente.test.mjs` («el orden de claves del mensaje firmado es fijo»).
- El Mac tiene la clave pública (SPKI, base64) en su configuración y **rechaza** todo encargo sin firma
  válida, con `equipo` distinto al suyo, con `creado` de hace más de 24 h, o con un `id` ya visto.
- Rechazo = estado `fallo` con resumen `firma no válida` (y el Mac no ejecuta nada).

## Estados

`pendiente → entregado → en_curso → (duda | esperando) → hecho | fallo`

- `entregado`: el Mac lo recogió.
- `esperando`: la sesión está abierta por quien administra el Puente; el encargo espera (el Mac avisa en pantalla).
- `duda`: la sesión terminó con una pregunta para quien administra el Puente. Se contesta con `responder_duda`.

## API para los Macs (`/mac/*`)

Autenticación: `Authorization: Bearer <llave del equipo>`. El conector guarda solo hashes:
secreto `EQUIPOS` = JSON `{"mac-1":"<sha256 hex de la llave>"}`. Revocar = quitar la entrada.
El equipo de la petición sale de la llave, nunca del cuerpo.

| Método y ruta | Cuerpo | Respuesta |
|---|---|---|
| `GET /mac/siguiente` | — | `200 {"encargo":{…},"firma":"<base64>"}` o `204`. Marca `entregado`. Devuelve primero los `pendiente` más antiguos de ese equipo. |
| `POST /mac/estado` | `{"id","estado","resumen?","coste_usd?","session_id?"}` | `204`. Solo para encargos de ese equipo. `resumen` ≤ 20 000. |
| `POST /mac/sesiones` | `{"sesiones":[{"nombre","proyecto","rama","estado":"libre|ocupada|abierta","modelo","esfuerzo"}]}` | `204`. Sustituye la lista de ese equipo y guarda la hora. |

Un encargo `entregado` que lleva más de 10 min sin pasar a `en_curso` vuelve a `pendiente`.

## Herramientas MCP (exactamente seis)

| Herramienta | Entrada | Qué hace |
|---|---|---|
| `ver_sesiones` | — | Lista por equipo: sesiones, estado y hace cuánto se vio el Mac. |
| `mandar_encargo` | `sesion, texto, contexto?, modelo?, esfuerzo?, equipo? (def. mac-1), nueva_proyecto?, nueva_rama?` | Crea el encargo `pendiente`. Devuelve `id`. |
| `ver_estado` | `id?` o `sesion?` | Estado del encargo (o del último de esa sesión). |
| `leer_resultado` | `id` | Resumen final o la duda. |
| `responder_duda` | `id, respuesta` | Solo si `id` está en `duda`: crea un encargo `respuesta` a la misma sesión. |
| `cambiar_modelo` | `sesion, modelo, esfuerzo?, equipo?` | Crea un encargo `modelo`. |

Cada llamada (MCP o `/mac/*`) deja una fila en `historial`: `ts, quien (login o equipo), accion, encargo_id, detalle`.
Excepción: las vueltas vacías del Mac no dejan fila. Son `GET /mac/siguiente` sin encargo (204) y `POST /mac/sesiones` correcto (204). Motivo: llenaban el cupo gratis de 100.000 filas escritas al día. Los errores, las entregas y los cambios de estado sí se guardan.

## Lo que pide aprobación (fase 1)

El Mac lanza Claude Code sin permiso para fusionar, desplegar a producción, borrar ni cambiar permisos
(`--disallowedTools` + `--permission-prompts none`). Si una sesión lo necesita, termina en `duda`.
La aprobación desde el iPhone llega en la fase 2.

## Fase 2 — control de la cola (buzón versión 2)

**La cola vive en el buzón, no en la memoria del Mac.** Antes el Mac recogía todo al momento y lo guardaba
en memoria (`esperando`): nadie podía cancelarlo, editarlo ni moverlo. Ahora el Mac (versión 2) solo recoge lo
que puede empezar ya. Lo demás se queda `pendiente` en el buzón, donde sí se puede tocar.

### Estados nuevos

`por_confirmar → pendiente → entregado → en_curso → (duda) → hecho | fallo`, y `cancelado` (final).

- `por_confirmar`: candado «mándalo». Con `CANDADO = "si"` (variable del worker), todo lo que crea el chat
  (`mandar_encargo`, `responder_duda`) nace aquí y **el Mac no lo ve**. Solo pasa a `pendiente` con la
  acción `confirmar` de la app del Puente (`/app/accion`). El chat no tiene herramienta para confirmar.
  `cambiar_modelo` no pasa por el candado (no ejecuta nada).
- Excepción: una respuesta a una duda abierta entra directa (`pendiente`) si tiene como mucho 2.000 caracteres
  y la duda tiene menos de 24 h. Siempre va a la misma sesión y Mac (`nueva = null`), y una duda solo la crea un Mac al
  terminar un encargo que ya pasó el candado. Si el chat la edita después, vuelve a `por_confirmar`.
- Solo lectura: `mandar_encargo` con `solo_lectura: true` entra directo (`pendiente`), y también sus respuestas
  y ediciones. Se firma añadiendo `"solo_lectura":true` al final del mensaje, solo si es true (un Mac que no lo conoce
  responde «firma no válida» y no ejecuta). El Mac lo lanza con `--tools Read Grep Glob WebFetch WebSearch`,
  `--permission-mode dontAsk`, sin conectores ni skills, y con Bash/Edit/Write/Agent denegados. Si `git status` o `HEAD`
  de la carpeta cambian, el encargo pasa a `duda`.
- `cancelado`: quien administra el Puente lo cancela antes de empezar. El Mac nunca puede pasarlo a otro estado.
- `esperando`: solo lo usa el Mac viejo (versión 1). Con un Mac versión 2, los `esperando` que quedaran
  de antes vuelven a ser cola normal (nadie los tiene en memoria).

### Orden

Columna `orden` (entero creciente). La cola de cada equipo sale `ORDER BY orden`. Al confirmar o al mover a
otro Mac, el encargo va al final de esa cola. «Subir» y «bajar» intercambian el `orden` con el vecino
de la misma cola.

### Qué se puede hacer con cada estado

| Acción | `por_confirmar` | `pendiente` | `esperando` | resto |
|---|---|---|---|---|
| cancelar | sí | sí | sí (el Mac viejo ya no lo podrá arrancar) | no |
| editar, mover a otro Mac | sí | sí | solo si ese Mac es versión 2 | no |
| subir, bajar | no | sí | solo si ese Mac es versión 2 | no |
| confirmar (solo app) | sí | — | — | no |

- Editar o mover **vuelve a firmar** el encargo (mismo `id` y mismo `creado`; cambia `texto` o `equipo`).
- Editar desde el chat con el candado puesto lo devuelve a `por_confirmar`: el chat no puede cambiar un
  texto ya aprobado sin que quien administra el Puente lo vuelva a ver. Desde la app, el estado se queda igual.
- Mover a otro Mac: si el encargo es para una sesión que ya existe (`nueva = null`), el otro Mac tiene que
  tener esa sesión; si no, `409` y lo explica. Si abre sesión nueva (`nueva.proyecto`) y el otro Mac
  dice qué proyectos conoce, el proyecto tiene que estar entre ellos.

### Mac versión 2

- `POST /mac/sesiones` añade (opcional) `"version": 2` y `"proyectos": ["proyecto-a", …]` (identificadores,
  nunca rutas). Se guardan con la lista y solo se escriben si cambian.
- `GET /mac/siguiente?v=2&no=<JSON con nombres de sesión>`: entrega el primero por `orden` que esté
  `pendiente` (o `esperando` viejo) y cuya sesión **no** esté en `no` (ocupadas, abiertas por quien administra el Puente o
  aplazadas). Sin `v=2` funciona como antes.
- `POST /mac/estado` admite `estado: "pendiente"` solo desde `entregado`: «devolver a la cola» (el Mac lo
  recibió pero no puede empezarlo). `resumen` guarda el motivo.
- El Mac apunta un encargo como visto **al empezarlo**, no al recogerlo: así uno devuelto puede volver.

### Aviso de proyecto desconocido

`mandar_encargo` con `nueva_proyecto`: si el Mac de destino ha dicho qué proyectos conoce y no está, `400`
con la lista y cómo darlo de alta (añadirlo en `proyectos` de `~/.config/puente/config.json` de ese Mac y
reiniciar su Puente).

### Herramientas MCP nuevas (once en total)

| Herramienta | Entrada | Qué hace |
|---|---|---|
| `ver_cola` | `equipo?, desde?` | Cola por equipo con su puesto, el motivo de espera y qué se puede hacer; y el resumen de hoy (`desde`, ISO; por defecto las últimas 24 h). |
| `cancelar_encargo` | `id` | Cancela uno que no ha empezado. No toca los demás. |
| `editar_encargo` | `id, texto` | Cambia el texto de uno en espera. |
| `mover_en_cola` | `id, direccion: subir\|bajar` | Lo sube o lo baja un puesto. |
| `mover_a_equipo` | `id, equipo` | Lo pasa al otro Mac (va al final de su cola). |

### API de la app (`/app/*`)

Para la app del Puente. `Authorization: Bearer <llave de la app>`; secreto `APP_LLAVE` = sha256 hex de la
llave. Sin `APP_LLAVE` configurado: `503`. Las lecturas (`GET /app/cola`) no dejan fila en `historial`
(cupo diario); las acciones sí.

| Método y ruta | Cuerpo | Respuesta |
|---|---|---|
| `GET /app/cola?desde=<ISO>` | — | `200` con `{candado, cola, equipos, hoy}` (abajo). |
| `POST /app/accion` | `{"accion":"confirmar\|cancelar\|editar\|subir\|bajar\|mover","id","texto?","equipo?"}` | `200 {"encargo":{…}}` o `{"error"}` con `400/404/409`. |

```json
{
  "candado": true,
  "cola": [{
    "id": "enc_…", "equipo": "mac-1", "sesion": "Google", "tipo": "encargo", "texto": "…",
    "proyecto": "proyecto-a", "estado": "pendiente", "creado": "…", "actualizado": "…",
    "puesto": 1, "motivo": "La sesión está abierta en el Mac: espera a que la cierres",
    "acciones": ["cancelar", "editar", "subir", "bajar", "mover"]
  }],
  "equipos": [{ "equipo": "mac-1", "visto": "…", "hace_segundos": 4, "version": 2, "proyectos": ["proyecto-a"] }],
  "hoy": { "desde": "…", "hechos": 17, "fallos": 1, "dudas": 2, "cancelados": 0, "coste_usd": 12.4,
           "terminados": [{ "id", "equipo", "sesion", "estado", "resumen_corto", "coste_usd", "actualizado" }] }
}
```

- `cola`: todo lo que no ha terminado (`por_confirmar`, `pendiente`, `esperando`, `entregado`, `en_curso`),
  por equipo y `orden`. `puesto` solo en lo que espera turno (`pendiente` y `esperando`); si no, `null`.
- `proyecto`: el de `nueva`, o el de la sesión en la lista de ese Mac; `null` si no se sabe.
- `hoy`: cuenta lo que terminó (`hecho`, `fallo`, `duda`, `cancelado`) con `actualizado >= desde`.
  `terminados` trae como mucho 50, el más nuevo primero.


## Prioridad 2 (buzón versión 3): pausar, parar, progreso, coste estimado y reparto

**Compatibilidad.** El buzón nuevo pone `X-Puente-Buzon: 3` en todas las respuestas `/mac/*`. El Mac nuevo solo usa lo de abajo
(versión 3, `/mac/progreso`, `solo_control`) si ve esa cabecera. Con el buzón publicado hoy (sin cabecera) se porta como la versión 2.
Con un Mac versión 2, el buzón nuevo no deja pausar ni parar (409, «hay que poner su Puente al día»); lo demás sigue igual.

- Estado nuevo `pausado` (solo desde `en_curso`, lo pone el Mac). Columnas `control` (`pausar` | `parar`) y `progreso` (JSON).
- `pausar_encargo`, `parar_encargo` (y `pausar`, `parar` en `/app/accion`): solo con `en_curso` y Mac versión 3. Ponen `control`.
  «parar» gana a «pausar». El Mac lo ve en la cabecera `X-Puente-Control: [{"id","control"}]` de `GET /mac/siguiente`
  (con el Mac lleno pregunta con `solo_control=1`, que no entrega encargos ni escribe nada). `visto` se escribe como mucho
  cada 30 s por Mac. Pausar, parar y retomar no exigen el `actualizado` de la app (el progreso no lo cambia, pero sí el control).
- El Mac manda SIGINT a Claude (sale en ~1 s y guarda la conversación) y a sus ayudantes. Pausar: `POST /mac/estado`
  `{estado: "pausado", session_id, resumen: "Pausado por ti…"}`. Parar: antes, un turno de 2 min con `--resume` que escribe
  `NOTA-PARADA.md` y hace un commit WIP si la rama no es main/master (sin push); resumen «Parado por ti…». Al salir de
  `en_curso`, el buzón borra `control`.
- `retomar_encargo` (y `retomar`): sobre un `pausado`, crea un encargo nuevo para la misma sesión con un texto fijo del buzón
  («Sigue donde lo dejaste…», que menciona NOTA-PARADA.md si fue parado), sin pasar por el candado, el primero de su cola.
  El original guarda su id en `respuesta_id` y deja de salir en la cola. Un `pausado` también se puede cancelar.
- `POST /mac/progreso {id, progreso: {paso, archivos, turnos, coste_estimado_usd, tope_usd}}`: sin `visto` ni historial; solo escribe
  si cambia, solo en un `en_curso` de ese Mac y sin tocar `actualizado`. El Mac lo manda cada 30 s si cambió. `paso` no lleva datos
  privados: de Bash solo el nombre del programa (o «Bash»), de un archivo solo su nombre y de lo demás solo la herramienta.
  `archivos` = lo editado por la sesión + `git diff --name-only origin/HEAD...HEAD` + lo que esté sin guardar (relativos al repo).
  El Mac avisa (registro `tope` y notificación) al 80 % del tope con el gasto estimado; al acabar no repite el aviso.
- `mandar_encargo` devuelve `coste_estimado {usd (mediana), alto_usd (percentil 80), muestras, base}` sacado de los últimos
  encargos normales terminados con coste en los últimos 60 días (sin respuestas, retomas ni solo lectura): mismo modelo y esfuerzo,
  o mismo modelo, o todos (se usa el primero con 3 muestras). Caché de 5 min en memoria; se vacía al llegar un coste nuevo.
  `ver_cola` / `/app/cola` lo dan en lo que espera.
- `ver_cola` / `/app/cola` añaden `reparto` (pasar al otro Mac lo que abre sesión nueva y espera en un Mac sin señal o lleno,
  si el otro da señal, tiene sitio y conoce el proyecto; solo propone) y `choques` (encargos `en_curso` del mismo proyecto,
  aunque estén en Macs distintos, con archivos en común según su progreso). Cada fila trae `control` y `progreso`.

## Candado por niveles (anterior al candado por acción)

Decisión de diseño: los encargos seguros pasan solos; los peligrosos siguen pidiendo su cara. Detalle,
tabla de palabras y modos en este apartado. Código: `worker/src/niveles.ts` (clasificador) y `decidir()` en `worker/src/buzon.ts`.

- `CANDADO` (variable): `"niveles"` (esta rama), `"si"` (total), `"no"` (abierto). Otro valor = total.
- `CANDADO_TOTAL` (secreto, opcional): `"si"` = total, gane lo que gane `CANDADO`. Interruptor de un paso:
  `zsh worker/scripts/candado-total.sh si|no|estado`.
- El nivel se calcula antes de crear la fila, con el texto, el contexto, la sesión, `nueva` y el proyecto
  (el de `nueva` o el que el Mac dice de esa sesión). Pasa solo si no hay NINGUNA palabra de la lista estricta
  (también en negativo), el proyecto se conoce y no está en `PROYECTOS_CARA`, y hay al menos una señal de la lista «pasa solo».
- Total: solo pasan las excepciones de siempre (`solo_lectura` y respuesta corta a una duda), y ahora además
  tienen que pasar la misma medida. Por eso el total nunca deja pasar más que los niveles.
- Editar o mover desde el chat vuelve a medir. Lo que ya esperaba el «Mándalo» lo sigue esperando.
  Desde la app no se mide (lo hace quien administra el Puente). `cambiar_modelo` y `retomar_encargo` no pasan por el candado (como antes).
- Columna nueva `encargos.nivel` (JSON: `nivel`, `motivos`, `senales`, `proyecto`, `modo`; nunca texto).
  `ALTER TABLE ADD COLUMN`: el código anterior funciona con la tabla nueva.
- Registro: cada encargo que pasa solo deja en `historial` una fila `quien = 'candado'`, `accion = 'paso_solo'`
  con equipo, sesión, tipo, `por_que` (señales), proyecto, modo y origen (`mandar`, `responder`, `editar`, `mover`).
  Sin texto. También sale en los registros de Cloudflare (`console.log`).
- Herramienta nueva `ver_pasaron_solos {desde?}` (17 en total) y ruta `GET /app/pasaron-solos?desde=<ISO>`
  (llave de la app): `{modo, desde, total, encargos: [{id, hora, equipo, sesion, tipo, nivel, por_que, proyecto, modo, origen, estado_ahora}]}`.
  Por defecto 24 h; como mucho 7 días; 500 filas.
- `mandar_encargo`, `responder_duda`, `editar_encargo` y `mover_a_equipo` devuelven `nivel: {nivel, motivos, senales}`;
  si queda `por_confirmar`, el `aviso` dice los motivos. `GET /app/cola` añade `modo_candado` y `cola[].nivel`.
- Techo en el Mac sin cambios: `PROHIBIDO` en `mac/puente.mjs` sigue bloqueando desplegar, fusionar, launchctl,
  secretos, permisos y borrados, pase el encargo solo o con cara.
- Tras la revisión independiente: si la sesión ya existe en ese Mac, cuenta su proyecto (no `nueva`) y su rama
  (vacía o `main`/`master` = cara). Una respuesta se mide junto con el texto original y el `resumen` de la duda.
  `CANDADO_TOTAL` con cualquier valor salvo vacío/`no`/`0`/`false`/`off` = total. En total, `GET /mac/siguiente`
  devuelve a `por_confirmar` lo `pendiente`/`esperando` cuyo `nivel.paso` es `"niveles"` (historial `frenado`);
  confirmar pone `paso: "confirmado"`, y eso ya no se frena.

## Candado por acción (buzón versión 4)

Sustituye al freno por palabras del candado por niveles. Para volver atrás, `CANDADO` = `"no"`.

**Buzón**
- `nivelDe()` ya no frena por palabras. `nivel.motivos` = solo frenos estructurales: `proyecto_cara` (el proyecto o la sesión contiene un nombre de la variable `PROYECTOS_CARA`, lista separada por comas, vacía por defecto), `proyecto_desconocido`,
  `sin_rama_propia` (sesión sin rama o en `main`/`master`, o `nueva_rama` = `main`/`master`), `accion_pendiente` y
  `mac_sin_candado`. La lista de palabras sale en `nivel.etiquetas` y, en la cola, en `cola[].etiqueta`
  («menciona producción, pagos»). No frena.
- `mac_sin_candado`: si el Mac de destino no ha dicho `version: 4` en `/mac/sesiones`, las etiquetas siguen frenando
  para ese Mac (no tiene el muro de las acciones). Con el modo `apagado`, no.
- Modo: `accion` | `apagado` | `total` (+ `abierto` si `CANDADO="no"` y nada elegido). Orden de mando: secreto
  `CANDADO_TOTAL` → lo elegido en la app (tabla `ajustes`, clave `candado`) → variable `CANDADO` (`niveles` = `accion`).
- App (contrato fijo): `GET /app/candado` → `{"modo", "cambiado"}` (`cambiado` = ISO o `null`; con el interruptor de
  emergencia añade `"forzado": true`). `POST /app/accion {"accion":"candado","modo":"accion"|"apagado"|"total"}` →
  lo mismo; `400` si el modo no existe; `409` si el interruptor de emergencia está puesto y se pide otro que `total`.
  Cada cambio deja en `historial`: `quien = app`, `accion = candado`, `detalle = {de, a}`.
- `POST /mac/estado` admite `accion_pendiente: {comando (≤ 4000), sha256 (64 hex)}`; solo se guarda con `estado: "duda"`
  (columna `encargos.accion`). `ver_estado` / `leer_resultado` / `/app/accion` lo devuelven en la duda.
- (Revisión de seguridad) `POST /app/accion {"accion":"confirmar", …}` sobre la respuesta a una duda con
  `accion_pendiente` exige `accion_sha256` igual a `accion_pendiente.sha256` (la orden que la app enseñó entera). Si
  falta o no coincide: `409` y no se confirma. `GET /app/cola` da `cola[].accion_pendiente = {comando, sha256}` entero.
- `responder_duda` a una duda con `accion_pendiente`: la respuesta nace **siempre** `por_confirmar` (motivo
  `accion_pendiente`), en cualquier modo, también `abierto` y `apagado`. En la cola lleva `accion_pendiente` y su
  `motivo` dice la orden exacta.
- `GET /mac/siguiente` añade `candado: {modo, cara, accion, firma}`: `modo` = `accion` | `apagado` | `total`;
  `cara` = lo confirmó la app (`nivel.paso = "confirmado"`); `accion` = `sha256` de la acción pendiente de la duda que
  esta respuesta contesta (solo si `cara`), o `null`. `firma` = Ed25519 (misma clave que los encargos) sobre
  `JSON.stringify({id, modo, cara, accion})`, en ese orden.

**Mac** (`mac/candado.mjs`, `mac/candado-hook.mjs`, `mac/puente.mjs`)
- Cada sesión se lanza con un hook `PreToolUse` + `PostToolUse` y la jaula nativa de Claude Code, en el mismo
  `--settings` (no se instala nada en `~/.claude`). Estado del encargo para el hook:
  `~/.local/state/puente/candado/<id>.json` (0600; se borra al acabar).
- El hook clasifica cada herramienta: `libre` (sigue el camino normal de permisos), `cara` (se deniega con
  «NECESITA TU CARA: <orden>» y queda en `<id>.pendiente.json`) o `prohibido` (se deniega siempre). Los ficheros de
  claves se deniegan siempre («CLAVES: …»). Si el hook no puede decidir, deniega.
- Si la sesión acaba en `duda` y hay una acción pendiente, el Mac antepone al resumen «🔐 NECESITA TU CARA…» y manda
  `accion_pendiente` (solo a un buzón ≥ 4).
- Aprobación de un solo uso: llega una `respuesta` con `candado.cara = true`, `candado.accion` y firma válida, y su
  texto empieza por «sí» (o «vale», «ok», «adelante»…). Vale 30 minutos, para la orden cuyo `sha256` coincide, una vez.
- `candado.modo = "apagado"`: `cara` pasa; `prohibido` y claves, no. `total` en el Mac = `accion`.
- El Mac dice `version: 4` solo si el buzón es ≥ 4 y `candado_accion` está encendido (ni apagado ni «apunta»).
- Diario: `~/.local/state/puente/diario/AAAA-MM-DD.jsonl` (0600). Copias para deshacer:
  `~/.local/state/puente/copias/<id>/`; `node mac/deshacer.mjs <id>`.

## Marca única (buzón versión 4)

`mandar_encargo` acepta `marca` (texto de 1 a 80 caracteres, opcional). El buzón guarda `marca → encargo` en la tabla `marcas`.
Si llega otra vez la misma marca, devuelve el encargo que ya existe (cualquier estado) con `repetido: true` y no crea otro.
Sin marca, un encargo con el mismo texto, contexto, proyecto nuevo, rama y modo de lectura para la misma sesión y Mac,
mientras el primero siga vivo (`por_confirmar`, `pendiente`, `esperando`, `entregado`, `en_curso`, `pausado`), también devuelve el existente.
La marca no va en el mensaje firmado: el Mac no cambia. Un encargo interrumpido no se repite solo: el buzón reencola únicamente
lo `entregado` que el Mac no llegó a empezar, y el Mac rechaza (`encargo repetido`) lo que ya empezó.
