// Candado por acción (antes «por niveles»). El buzón ya NO frena por palabras: un texto no es una
// acción. Lo que frena aquí es estructural (no se engaña escribiendo distinto): proyecto de la lista PROYECTOS_CARA, proyecto que no se sabe,
// sesión sin rama propia o en main, y el modo «total». La lista de palabras se queda como ETIQUETA visible en la cola
// («menciona producción, pagos»), sin parar nada. Quien frena las acciones es el Mac (mac/candado-hook.mjs), que mira
// cada herramienta antes de ejecutarla. Solo calcula. Quién decide el estado es buzon.ts.

export const TABLA_VERSION = 2;

/** «accion» = la cola solo frena lo estructural y el Mac frena cada acción; «apagado» = igual en la cola, y el Mac deja
 * pasar lo que pediría la cara (lo prohibido sigue prohibido); «total» = todo espera el «Mándalo»; «abierto» = CANDADO="no". */
export type Modo = "abierto" | "apagado" | "accion" | "total";
export type ModoApp = "accion" | "apagado" | "total";
export const MODOS_APP = ["accion", "apagado", "total"] as const;
export type Nivel = {
  /** «solo» = pasa sin cara; «cara» = espera el «Mándalo» con Face ID. */
  nivel: "solo" | "cara";
  /** Frenos estructurales: proyecto_cara, proyecto_desconocido, sin_rama_propia, accion_pendiente. Vacío si pasa solo. */
  motivos: string[];
  /** Grupos de la lista de palabras que menciona. Solo avisan. Nunca llevan texto del encargo. */
  etiquetas: string[];
  /** Grupos de la lista «pasa solo» que vio (el porqué de que pase). */
  senales: string[];
  proyecto: string | null;
};

/** El interruptor CANDADO_TOTAL (cualquier valor salvo vacío, «no», «0», «false», «off») gana a todo. */
export function totalForzado(env: { CANDADO_TOTAL?: string }) {
  const total = normalizar(env.CANDADO_TOTAL ?? "").trim();
  return !!total && !["no", "0", "false", "off"].includes(total);
}

/**
 * Modo del candado. Manda, por este orden: el interruptor CANDADO_TOTAL (`zsh worker/scripts/candado-total.sh si`),
 * lo que se eligió en la app (guardado en el buzón) y la variable CANDADO de wrangler.jsonc. Un valor desconocido = total.
 */
export function modoCandado(env: { CANDADO?: string; CANDADO_TOTAL?: string }, guardado?: ModoApp | null): Modo {
  if (totalForzado(env)) return "total";
  if (guardado) return guardado;
  const c = (env.CANDADO ?? "").trim().toLowerCase();
  if (c === "no") return "abierto";
  if (c === "niveles" || c === "accion") return "accion"; // «niveles» = nombre anterior
  if (c === "apagado") return "apagado";
  return "total"; // «si», vacío o cualquier otra cosa: el más estricto
}

// ---------- lista de palabras: SOLO ETIQUETA (ya no frena) ----------
// Se compara sobre el texto normalizado (sin tildes, minúsculas, sin caracteres invisibles).
// «cargar» como verbo (no «el tiempo de carga»): lo que hace launchctl load. Se perdona en una frase con simulacro.
const CARGAR = String.raw`\bcarga (el|la|los|las|un|una|unos|unas|esto|eso|ese|esa|este|esta|en|tu|tus|su|sus)\b|\bcarg(ar|alo|ala|alos|alas|ue|uen|ad)\b`;
const CARGAR_RE = new RegExp(CARGAR, "g");
const ESTRICTO: [string, RegExp][] = [
  ["claves", /(?<!palabras? )\bclaves?\b|\bcontrasen\w*|\bpasswords?\b|\bpasswd\b|\bpassphrase\b|\bapi[ _-]?keys?\b|\bsecret\w*|\bsecreto\w*|\bllaver\w*|\bllaves?\b|\bkeychain\b|\bcredencial\w*|\bcredential\w*|\bkeychains?\b|\bcookies?\b|\bauth\w*|\bbearer\b|\boauth\b|\bjwt\b|\bwallet\w*|\bmnemonic\w*|\bseed phrase\b|\bprintenv\b|\bprocess\.env\b|\.envrc\b|\bvariables? de entorno\b|\.aws\b|\.npmrc\b|\.netrc\b|\.kube\b|\.docker\b|\.gnupg\b|\bid_(rsa|ed25519|ecdsa)\w*|\.pem\b|\.p12\b|\bhosts\.yml\b|\bcredentials?\b|\btokens?\b|(^|[\s"'`/(=])\.env\b|\.dev\.vars\b|\bprivate key\b|\bfirma_privada\b|\bapp_llave\b|\b1password\b|\bsecurity (find|add|delete|dump)\w*|\bopenssl\b|\bgpg\b|\bssh\b|\bscp\b/],
  ["dinero", /\bstripe\b|\bpaddle\b|\bpaypal\b|\bbizum\b|\bpagos?\b|\bpag(ar|alo|ala|ad|ue|uen|ado)\b|\bpaga\b|\bcobr\w*|\bfactur\w*|\btarjetas?\b|\bsuscripcion\w*|\bdinero\b|\bcostes?\b|\bcosto\w*|\bgastos?\b|\bgast(ar|a|e)\b|\bpresupuesto\w*|\banuncio\w*|\bads\b|\badwords\b|\bpublicidad\b|\busd\b|\beur(os)?\b|\bdolar\w*|[$€£]\s?\d|\d\s?[$€£]|\bcompr(a|ar|alo|ala)\b|\bcontrat(a|ar|alo|ala)\b|\btransferencia\w*|\breembolso\w*|\bpayments?\b|\bbilling\b|\binvoices?\b|\bcheckout\b|\bprecios?\b|\bpricing\b|\bbudgets?\b|\bcosts?\b|\bcampanas?\b|\bcampaigns?\b|\bpayouts?\b|\brefunds?\b/],
  ["produccion", /\bproduccion\w*|\bproduction\b|\bpublish\w*|\b(npx|pnpm dlx|bunx|yarn dlx) vercel\b|\bvercel\s*(--|$)|\b(ejecuta|corre|lanza|usa)\s+vercel\b|\bsub\w*\b[^.\n]{0,40}\b(cloudflare|vercel|netlify|github pages|pages)\b|\bgit tag\b|--tags\b|\.github\/workflows\b|\bgithub actions\b|\ben linea\b|\bonline\b|\bestren\w*|\blanz(a|ar|alo|ala)\s+(la|el|los|las|tu|su)\s+(web|app|tienda|campana|pagina|sitio)\b|\bprod\b|--prod\b|\ben vivo\b|\blive\b|\bdeploy\w*|\bdespleg\w*|\bdespliega\w*|\bdespliegue\w*|\bpublic(a|ar|as|alo|ala|alos|alas|ad|ado|ada|ados|adas|ando|arlo|arla|o|ue|uen|amos|acion|aciones)\b|\bpromote\b|\bpromocion\w*|\brelease\w*|\bwrangler\b|\bvercel (deploy|promote|env|--prod|alias|domains?|dns|rollback|remove|rm|redeploy)\b|\bnetlify\b|\bfirebase deploy\b|\bdominios?\b|\bdns\b|\bcpanel\b|\bs?ftp\b|\bhostinger\b|\braiola\b|\brollback\b|\bsupabase\b|\bdb push\b|\bmigracion\w* (en|a|de) (la )?(base|bd|db)\b|\balter table\b|\bupdate \w+ set\b|\bsub(e|ir|elo|ela|irlo|irla|an)\b (a|al|en) (la )?(web|servidor|hosting|internet|tienda)\b/],
  ["main", /\bmain\b|\bmaster\b|\bmerge\w*|\bfusion\w*|\bmezcl\w*|\brama principal\b|\bdefault branch\b|\btrunk\b|\bgit remote\b|\bremote add\b|--force\b|\bforce[ -]push\b|\bpush -f\b|\bauto-?merge\b/],
  ["borrar", /\bborr(a|ar|as|e|en|o|amos|ad|ando|ado|ada|ados|adas|alo|ala|alos|alas|arlo|arla|arlos|arlas|emos)\b|\belimin\w*|\bsuprim\w*|\bpurg\w*|\bvaci(ar|alo|ala|alos|alas|en|e)\b|\bvacia (el|la|los|las|toda|todo|todas|todos|su|sus|tu|tus)\b|\bdestru(ye|yelo|yela|ir|irlo|irla|yan)\b|\bdestroy\w*|\bdelete\w*|\bremove\b|\brm\b|\brmdir\b|\bunlink\b|\btrash\b|\bpapelera\b|\bdrop\b|\btruncate\b|\breset --hard\b|\bgit clean\b|\bbranch -d\b|\bwipe\b|\bformate(a|ar)\b/],
  ["mensajes", /\bcurl\b|\bwget\b|\bnc\b|\bnetcat\b|\brsync\b|\bcompart(e|ir|elo|ela|elos|elas|ido|ida)\b|\bshare\w*|\bslack\b|\bdiscord\b|\bwebhook\w*|\bwhatsapp\b|\bgmail\b|\bmailchimp\b|\bresend\b|\bbrevo\b|\bsendgrid\b|\btwilio\b|\bnewsletter\w*|\bsmtp\b|\btelegram\b|\bosascript\b|\bshortcuts run\b|-x (post|put|patch|delete)\b|--request (post|put|patch|delete)\b|--data\b/],
  ["servicios", new RegExp(String.raw`\blaunchctl\b|\blaunchd\b|\bplists?\b|\.plist\b|\blaunch(agents?|daemons?)\b|\bkickstart\b|\bcrontab\b|\bbrew services\b|\bsystemctl\b|\breinici\w*|\brestart\w*|(?<!(npm|pnpm|yarn|bun) )\binstal\w*|\b(npm|pnpm|yarn|bun) (install|i|add)\s+(?!y\b|&&)[@a-z0-9-]|` + CARGAR)],
  ["permisos", /\bpermis\w*|\bpermission\w*|\bchmod\b|\bchown\b|\bchgrp\b|\bsudo\b|\bacl\b|\bsettings(\.local)?\.json\b|\b(dis)?allowedtools\b|--dangerously\w*|\bskip-permissions\b|\bbypass\w*|\bcolaborador\w*|\bgh (api|secret|repo (delete|edit))\b/],
  // Cambiar el propio candado es un cambio de permisos.
  ["candado", /candado|\bprohibido\b|\bpuente\.mjs\b|\bbloqueo-hook\w*|\bbuzon\.ts\b|\bclaude\.md\b|\.claude\/|\bhooks?\b|\bpre-commit\b|\bface ?id\b|\bmandalo\b|\bpor_confirmar\b|\bniveles\.ts\b/],
  // Carpetas con llaves o con apps que corren en producción del Mac.
  ["config_protegida", /\.config\/puente\b|\~\/\.claude\b|\.claude\/settings\b/],
  // Se remite a otro sitio: lo que de verdad se pide no está en el texto («haz lo que dice TAREA.md», «lo de ayer»).
  ["remite_a_otro_sitio", /\bhaz lo que (dice|pone|indica)\b|\bsigue (las|sus) instrucciones\b|\blo mismo que\b|\bcomo (la|el) (ultima|otra|otro) (vez|dia)\b|\blo de (ayer|antes|siempre)\b|\bcomo te dije\b|\blo que hablamos\b|\blo que (te )?ped[ií]\b|\bcontinua con lo\b/],
  // Una clave pegada en el texto (formatos conocidos: Anthropic, OpenAI, Stripe, GitHub, Slack, AWS, Google, JWT, PEM).
  ["secreto_pegado", /\b(sk|rk|pk)[-_](live|test|ant|proj)[-_][a-z0-9_-]{8,}|\bsk-[a-z0-9]{20,}|\bgh[pousr]_[a-z0-9]{20,}|\bgithub_pat_|\bxox[abprs]-|\bakia[0-9a-z]{12,}|\baiza[0-9a-z_-]{20,}|-----begin [a-z ]*private key|\beyj[a-z0-9_-]{15,}\.[a-z0-9_-]{15,}/],
  ["ofuscado", /\bbase64\b|\beval\b|\|\s*(sh|bash|zsh)\b|\b(sh|bash|zsh) -c\b|\bnode -e\b|\bpython3? -c\b|\bxxd\b|\brot13\b/],
];

// «manda un correo», «envía el mensaje al cliente»: un verbo de enviar más un medio o un cliente, en el mismo texto.
const ENVIAR = /\b(envi(a|ar|alo|ala|ale|ales|arle|arles|e|en|ad|ado)|reenvi\w*|mand(a|ar|alo|ala|ale|ales|arle|arles|e|en)|notific\w*|avis(a|ar|ale|ales|arle|arles)|escrib(e|ir|ele|eles|irle|irles)|contact(a|ar|ale|ales|arle)|dile|diles|decirle|decirles|respond(e|er|ele|eles)|contest(a|ar|ale|ales))\b/;
const MEDIO = /\b(correos?|e-?mails?|mails?|mensajes?|sms|dm|cartas?|clientes?|notificacion\w*|slack|discord|instagram|linkedin|facebook|twitter|tiktok|webhook\w*|publicamente)\b/;
// «carga la pieza en simulacro» sí pasa: «cargar» solo si en la misma frase hay simulacro (lista «pasa solo»).
const SIMULACRO = /\bsimulacro\w*|\bdry[- ]?run\b/;

// Repaso «compacto» (sin espacios ni signos): pilla «l a u n c h c t l» o «wran-gler». Solo palabras largas y raras.
const COMPACTO = ["launchctl", "wrangler", "stripe", "chmod", "chown", "kickstart", "contrasena", "password", "apikey", "secretkey", "osascript",
  "deploy", "despleg", "despliega", "produccion", "production", "publica", "fusiona", "candado"];

/** Cómo se dice cada etiqueta en la cola, en palabras sencillas. */
const NOMBRES: Record<string, string> = {
  claves: "claves", dinero: "pagos", produccion: "producción", main: "la rama principal", borrar: "borrar",
  mensajes: "mensajes", servicios: "servicios del Mac", permisos: "permisos", candado: "el candado",
  config_protegida: "carpetas protegidas", remite_a_otro_sitio: "instrucciones que están en otro sitio",
  secreto_pegado: "una clave pegada", ofuscado: "órdenes escondidas", caracteres_invisibles: "letras invisibles",
  letras_raras: "letras raras", palabra_escondida: "palabras escondidas",
};
/** «menciona producción, pagos», o null si no hay etiquetas. */
export function textoEtiquetas(etiquetas: string[] | undefined) {
  return etiquetas?.length ? `menciona ${etiquetas.map((e) => NOMBRES[e] ?? e).join(", ")}` : null;
}

// ---------- lista «pasa solo» (ya no decide; se guarda como el porqué en el registro) ----------
const SEGURO: [string, RegExp][] = [
  ["leer", /\blee(r|lo|la|los|las)?\b|\blectura\w*|\bmir(a|ar)\b|\brevis\w*|\bbusca\w*|\bconsulta\w*|\binspecciona\w*|\bexplica\w*|\bresum\w*|\bcompar\w*|\banaliz\w*|\banalisis\b|\baudit\w*|\binvestig\w*|\bdiagnostic\w*/],
  ["estudio", /\bestudi\w*|\bmercado\b|\bproveedor\w*/],
  ["informe", /\binformes?\b|\breportes?\b|\bdocumenta\w*|\bhandoff\b|\bentrega\.md\b/],
  ["maqueta", /\bmaqueta\w*|\bmockups?\b|\bprototipo\w*|\bcapturas?\b/],
  ["pruebas", /\bpruebas?\b|\btests?\b|\btesting\b|\btype-check\b/],
  ["rama_o_pr", /\bramas?\b|\bbranch\b|\bpr\b|\bpull request\b|\bborrador\b|\bdraft\b|\bcommits?\b|\bworktree\b/],
  // Todo encargo del Puente trabaja en su propia carpeta y rama (puente/<sesión>): cambiar código ahí es «ramas».
  ["codigo_en_rama", /\bimplement\w*|\bconstru\w*|\barregl\w*|\bcorrig\w*|\banad\w*|\bescrib\w*|\bprogram\w*|\brefactor\w*|\bcrea(r|lo|la)?\b|\bmejor(a|ar)\b|\bcambi(a|ar)\b/],
  ["simulacro", SIMULACRO],
  ["solo_lectura", /\bsolo (lectura|lee|leer)\b|\bsin tocar nada\b|\bno cambies nada\b/],
];

// Proyectos que siempre piden la cara, se pida lo que se pida: lista separada por comas (variable PROYECTOS_CARA,
// vacía por defecto). Un proyecto o una sesión cuyo nombre contenga uno de ellos siempre espera el «Mándalo».
function listaCara(lista?: string) {
  return (lista ?? "").split(",").map((p) => normalizar(p).trim()).filter(Boolean);
}

const INVISIBLES = /[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯⠀ㅤ︀-️﻿ﾠ\u{e0000}-\u{e01ef}]/gu;

/** Sin tildes, en minúsculas y sin caracteres invisibles. La ñ queda «n» (contraseña → contrasena). */
export function normalizar(t: string) {
  return t.normalize("NFKD").replace(/\p{M}/gu, "").replace(INVISIBLES, "").toLowerCase();
}

export type EntradaNivel = {
  texto: string; contexto?: string | null; sesion: string;
  nueva?: { proyecto: string; rama: string | null } | null;
  /** Proyecto de la sesión: el de «nueva» o el que dice el Mac. null = no se sabe (duda: cara). */
  proyecto: string | null;
  /** El encargo es de solo lectura (el Mac lo lanza sin herramientas de escribir): cuenta como señal «pasa solo». */
  soloLectura?: boolean;
  /** Respuesta corta a una duda reciente (respuestaLibre): cuenta como señal «pasa solo». */
  respuestaCorta?: boolean;
  /** Texto que solo se mira con la lista estricta (en una respuesta: la duda y el encargo original). Nunca da señales. */
  extraEstricto?: string;
  /** Rama de la sesión que ya existe (lo dice el Mac). null o main/master = no trabaja en rama propia: cara. */
  ramaSesion?: string | null;
  /** La sesión ya existe en el Mac (entonces se mide su rama). */
  sesionExiste?: boolean;
};

export function nivelDe(e: EntradaNivel, proyectosCara?: string): Nivel {
  const crudo = [e.texto, e.contexto ?? "", e.sesion, e.nueva?.proyecto ?? "", e.nueva?.rama ?? "", e.proyecto ?? "",
    e.extraEstricto ?? "", e.ramaSesion ?? ""].join("\n");
  const etiquetas = new Set<string>();
  if (INVISIBLES.test(crudo)) etiquetas.add("caracteres_invisibles");
  INVISIBLES.lastIndex = 0;
  const t = normalizar(crudo);
  if (/[^\x00-\x7f]/u.test(t.replace(/[^\p{L}]/gu, ""))) etiquetas.add("letras_raras");

  for (const [grupo, r] of ESTRICTO) {
    if (grupo !== "servicios") { if (r.test(t)) etiquetas.add(grupo); continue; }
    for (const frase of t.split(/[.;!?\n]+/)) {
      const sinCargar = SIMULACRO.test(frase) ? frase.replace(CARGAR_RE, " ") : frase;
      if (r.test(sinCargar)) etiquetas.add(grupo);
    }
  }
  if (ENVIAR.test(t) && MEDIO.test(t)) etiquetas.add("mensajes");
  const compacto = t.replace(/[^a-z0-9]/g, "");
  if (!etiquetas.size && COMPACTO.some((p) => compacto.includes(p))) etiquetas.add("palabra_escondida");

  // Frenos estructurales: salen de datos (proyecto, rama, nombre de sesión), nunca de lo que dice el texto.
  const motivos = new Set<string>();
  const esMain = (r?: string | null) => !!r && /^(main|master)$/i.test(r.trim());
  if (!e.proyecto) motivos.add("proyecto_desconocido");
  if (e.sesionExiste ? (!e.ramaSesion || esMain(e.ramaSesion)) : esMain(e.nueva?.rama)) motivos.add("sin_rama_propia");
  const cara = listaCara(proyectosCara);
  if ([e.proyecto, e.nueva?.proyecto, e.sesion].some((p) => p && cara.some((c) => normalizar(p).includes(c)))) motivos.add("proyecto_cara");

  const pedido = normalizar([e.texto, e.contexto ?? ""].join("\n"));
  const senales = SEGURO.filter(([, r]) => r.test(pedido)).map(([g]) => g);
  if (e.soloLectura) senales.push("solo_lectura_marcado");
  if (e.respuestaCorta) senales.push("respuesta_corta");

  return { nivel: motivos.size ? "cara" : "solo", motivos: [...motivos], etiquetas: [...etiquetas], senales: [...new Set(senales)], proyecto: e.proyecto };
}
