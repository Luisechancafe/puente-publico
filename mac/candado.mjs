// Candado por acción del Mac: clasifica cada herramienta por lo que HACE (libre / cara / prohibido), tapa claves
// y resuelve rutas. Sin dependencias y sin efectos: lo usa mac/candado-hook.mjs.
//
// Adaptado de Suparagent (Apache-2.0), ver NOTICE:
//   - backend/app/services/safety_floor.py: leer el comando partido por operadores, quitar envoltorios y tratar lo
//     que no se puede leer como «no claro» (aquí reescrito en JavaScript y con otra tabla de reglas).
//   - backend/app/services/agent_memory.py (redact_secrets): formas de claves conocidas y «NOMBRE=valor».
//   - backend/app/services/approval_allowlist.py: una aprobación vale para el comando exacto, letra por letra.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');

// ---------- tapar claves ----------

export const TAPADO = '[tapado]';
// Formas conocidas: toda la coincidencia es la clave.
const FORMAS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g, // Anthropic, OpenAI y parecidas
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, /\bxapp-[A-Za-z0-9-]{10,}/g, // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, /\bAIza[0-9A-Za-z_-]{30,}/g, // AWS, Google
  /\bhf_[A-Za-z0-9]{30,}/g, /\bnpm_[A-Za-z0-9]{20,}/g, /\bglpat-[A-Za-z0-9_-]{20,}/g, /\bgsk_[A-Za-z0-9]{30,}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, /\bwhsec_[A-Za-z0-9]{16,}/g, // Stripe
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, // SendGrid
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, // bot de Telegram
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT (también las claves antiguas de Supabase)
  /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{16,}/g, /\bsbp_[a-f0-9]{30,}/g, // Supabase
  /\bcf(?:k|ut|at)_[A-Za-z0-9_-]{20,}/g, // Cloudflare
  /\bre_[A-Za-z0-9_]{20,}/g, /\bxkeysib-[a-f0-9]{32,}(?:-[A-Za-z0-9]+)?/g, // Resend, Brevo
];
// Solo el valor es secreto; el grupo 1 se conserva.
const ETIQUETADAS = [
  /(\bauthorization\s*[:=]\s*(?:basic|token|digest)\s+)[A-Za-z0-9._~+/-]{8,}=*/gi,
  /(\bbearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi,
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]{3,}(?=@)/g, // usuario:contraseña@servidor
  // Línea de .env: NOMBRE_CON_KEY/SECRET/TOKEN/PASSWORD=valor (nombre en mayúsculas).
  /^((?:export\s+)?[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|CREDENTIALS?)[A-Z0-9_]*\s*=\s*["']?)[^\s"']{6,}/gm,
];
// nombre: valor en cualquier texto. Solo si el valor parece una clave (16+ seguidos, con letras y cifras): así no se
// estropea el código que se lee («token = leerToken()» se queda como está).
const NOMBRE_VALOR = /(\b[A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|passphrase|contrasena|llave)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)([A-Za-z0-9_+/=.-]{16,})/gi;

/** El texto con todo lo que parece una clave cambiado por «[tapado]», y cuántas tapó. */
export function tapar(texto) {
  let n = 0;
  if (typeof texto !== 'string' || !texto) return { texto, n };
  for (const r of FORMAS) texto = texto.replace(r, () => { n++; return TAPADO; });
  for (const r of ETIQUETADAS) texto = texto.replace(r, (m, g1) => (m.slice(g1.length).startsWith(TAPADO) ? m : (n++, g1 + TAPADO)));
  texto = texto.replace(NOMBRE_VALOR, (m, g1, v) => (/[A-Za-z]/.test(v) && /\d/.test(v) && !v.startsWith(TAPADO) ? (n++, g1 + TAPADO) : m));
  return { texto, n };
}

/** Copia de un valor JSON con todas sus cadenas tapadas. Devuelve { valor, n }. */
export function taparJson(valor) {
  let n = 0;
  const ir = (v) => {
    if (typeof v === 'string') { const r = tapar(v); n += r.n; return r.texto; }
    if (Array.isArray(v)) return v.map(ir);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, ir(x)]));
    return v;
  };
  return { valor: ir(valor), n };
}

// ---------- rutas ----------

const expandir = (p, home) => p.replace(/^~(?=\/|$)/, home).replace(/\$\{HOME\}|\$HOME\b/g, home);

/** Ruta absoluta y real: sigue los enlaces simbólicos de la parte que ya existe (un enlace dentro de la carpeta que
 * apunta fuera cuenta como fuera). */
export function resolver(ruta, cwd, home = os.homedir()) {
  let abs = path.resolve(cwd, expandir(ruta, home));
  const resto = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(abs), ...resto); } catch {} // .native: en macOS devuelve el nombre con sus mayúsculas de verdad
    const padre = path.dirname(abs);
    if (padre === abs) return path.join(abs, ...resto);
    resto.unshift(path.basename(abs));
    abs = padre;
  }
}

export const dentro = (ruta, raices) => raices.some((r) => ruta === r || ruta.startsWith(r.endsWith('/') ? r : `${r}/`));
// El disco del Mac no distingue mayúsculas ni formas de escribir una tilde: «~/.SSH» es «~/.ssh». Para NEGAR (claves,
// carpetas protegidas) se compara sin mayúsculas; para PERMITIR (carpeta de trabajo) se sigue comparando tal cual.
const plegar = process.platform === 'darwin' ? (p) => p.normalize('NFC').toLowerCase() : (p) => p;

const NOMBRE_SECRETO = /^(\.env(\..+)?|\.envrc|\.dev\.vars(\..+)?|\.netrc|\.npmrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)(_\w+)?|.*\.(pem|p12|pfx|keystore)|credentials(\.json)?|service[-_]account.*\.json|hosts\.yml|auth\.json|\.credentials\.json)$/i;
const NOMBRES_TIPICOS = ['.env', '.env.local', '.env.production', '.envrc', '.dev.vars', '.netrc', '.npmrc', 'id_rsa', 'id_ed25519', 'clave.pem', 'cert.p12', 'credentials.json', 'credentials', 'config.json.env'];
const NOMBRE_PLANTILLA = /\.(example|sample|template|dist|defaults?)$/i;
/** Carpetas del usuario que solo guardan llaves o sesiones de servicios (relativas a la casa). */
export const CARPETAS_SECRETAS = ['.config/puente', '.local/state/puente', '.ssh', '.aws', '.gnupg', '.kube', '.docker/config.json',
  '.config/gcloud', '.config/gh', '.wrangler', '.config/.wrangler', 'Library/Preferences/.wrangler', '.vercel', '.supabase',
  'Library/Application Support/com.vercel.cli', '.config/op', 'Library/Keychains', '.puente-app'];
const SSH_PUBLICO = /^(config|known_hosts(\.old)?|authorized_keys|.*\.pub)$/i;

/** ¿Es un fichero de claves? Por nombre (.env, llaves, .pem…) o por carpeta (~/.ssh, la config del Puente…). */
export function esSecreto(ruta, { home = os.homedir(), protegidas = [] } = {}) {
  const nombre = path.basename(ruta), r = plegar(ruta);
  if (dentro(r, protegidas.map(plegar))) return true;
  for (const c of CARPETAS_SECRETAS) {
    const base = plegar(path.join(home, c));
    if (r === base || r.startsWith(`${base}/`)) return !(c === '.ssh' && SSH_PUBLICO.test(nombre));
  }
  if (r === plegar(path.join(home, '.claude.json'))) return true;
  return NOMBRE_SECRETO.test(nombre) && !NOMBRE_PLANTILLA.test(nombre);
}

// Dentro de la carpeta de trabajo, pero cambia lo que se ejecuta fuera de ella: todo .claude/ (ajustes, hooks, ayudantes,
// órdenes, skills), los conectores (.mcp.json), .git/ (config, hooks), CI. Sin distinguir mayúsculas, como el disco.
const DELICADO_DENTRO = /(^|\/)(\.claude\/|\.mcp\.json\/|\.git\/|\.github\/workflows\/|\.husky\/)/i;

// ---------- leer el comando ----------

const MARCA_HEREDOC = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|(\\?)([^\s;&|<>()]+))/;
/** Salta los cuerpos de los heredocs abiertos: i = principio de la línea siguiente. Devuelve dónde sigue la shell. */
function finHeredocs(s, i, pendientes, alCuerpo = () => {}) {
  for (const h of pendientes.splice(0)) {
    let fin = false, cuerpo = '';
    while (i < s.length && !fin) {
      let k = s.indexOf('\n', i); if (k < 0) k = s.length;
      const linea = s.slice(i, k);
      i = Math.min(k + 1, s.length);
      if ((h.tabs ? linea.replace(/^\t+/, '') : linea) === h.delim) fin = true; else cuerpo += `${linea}\n`;
    }
    alCuerpo(h, cuerpo);
  }
  return i;
}
const heredocDe = (m) => ({ delim: m[2] ?? m[3] ?? m[5], crudo: m[2] !== undefined || m[3] !== undefined || !!m[4], tabs: !!m[1] });

/** Índice del «)» que cierra el «(» de la posición i, respetando comillas y heredocs. -1 si no cierra. */
function cierre(s, i) {
  let prof = 0;
  const pendientes = [];
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') { j++; continue; }
    if (c === "'") { j = s.indexOf("'", j + 1); if (j < 0) return -1; continue; }
    if (c === '"') {
      for (j++; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\') j++;
        else if (s[j] === '$' && s[j + 1] === '(') { j = cierre(s, j + 1); if (j < 0) return -1; }
      }
      if (j >= s.length) return -1;
      continue;
    }
    if (c === '<' && s[j + 1] === '<' && s[j + 2] !== '<') {
      const m = MARCA_HEREDOC.exec(s.slice(j, j + 300));
      if (m) { pendientes.push(heredocDe(m)); j += m[0].length - 1; continue; }
    }
    if (c === '\n' && pendientes.length) { j = finHeredocs(s, j + 1, pendientes) - 1; continue; }
    if (c === '(') prof++;
    if (c === ')' && --prof === 0) return j;
  }
  return -1;
}

const DINAMICO = '\u0001'; // marca en una palabra: aquí va el resultado de otra orden

/**
 * Parte una línea de shell en órdenes simples. Devuelve { cmds: [{ w: palabras, esc: adónde escribe (>), lee: de dónde
 * lee (<) }], ilegible: motivo | null }. Lo de dentro de $(…), `…` y <(…) sale como órdenes aparte. No expande
 * variables: una palabra con «$» se queda tal cual.
 */
export function leer(src, prof = 0) {
  const cmds = [];
  let ilegible = prof > 4 ? 'demasiado anidado' : null;
  let cur = { w: [], esc: [], lee: [] }, palabra = null, espera = null;
  const pendientes = []; // heredocs abiertos en esta línea
  const funciones = []; // nombre() { … } definidas aquí
  let enCase = 0, patron = false; // dentro de case…esac, lo de antes de cada «)» es un patrón, no una orden
  const anota = (m) => { ilegible ??= m; };
  const cierraPalabra = () => {
    if (palabra === null) return;
    const p = palabra, era = espera;
    palabra = null; espera = null;
    if (era === 'dato') return; // texto de <<<: no es una ruta
    if (era) { cur[era].push(p); return; }
    cur.w.push(p);
    if (cur.w.length === 1 && p === 'case') enCase++;
    else if (enCase && p === 'in' && cur.w[0] === 'case') { cur = { w: [], esc: [], lee: [] }; patron = true; }
    else if (enCase && cur.w.length === 1 && p === 'esac') { enCase--; cur = { w: [], esc: [], lee: [] }; }
  };
  const cierraCmd = () => {
    cierraPalabra();
    if (cur.w.length || cur.esc.length || cur.lee.length) cmds.push(cur);
    cur = { w: [], esc: [], lee: [] }; espera = null;
  };
  const dentroDe = (texto) => { const r = leer(texto, prof + 1); cmds.push(...r.cmds); funciones.push(...r.funciones); if (r.ilegible) anota(r.ilegible); palabra = (palabra ?? '') + DINAMICO; };
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (patron) { // salta el patrón de case hasta su «)»
      if (/\s/.test(c)) { i++; continue; }
      patron = false;
      if (src.startsWith('esac', i)) continue;
      let k = i;
      for (; k < n && src[k] !== ')'; k++) {
        if (src[k] === '\\') k++;
        else if (src[k] === "'" || src[k] === '"') { const f = src.indexOf(src[k], k + 1); if (f < 0) { k = n; break; } k = f; }
      }
      if (k >= n) { anota('case sin cerrar'); break; }
      i = k + 1; continue;
    }
    if (c === '(' && /^\(\s*\)/.test(src.slice(i, i + 12)) && ((palabra !== null && !cur.w.length) || (palabra === null && cur.w.length === 1 && !cur.esc.length))) {
      funciones.push(palabra ?? cur.w[0]); // nombre() { … }: el cuerpo se lee como órdenes normales
      palabra = null; cur = { w: [], esc: [], lee: [] };
      i += /^\(\s*\)/.exec(src.slice(i, i + 12))[0].length; continue;
    }
    if (c === '\\') { if (src[i + 1] !== '\n') palabra = (palabra ?? '') + (src[i + 1] ?? ''); i += 2; continue; }
    if (c === '$' && src[i + 1] === "'") { // $'…': comillas con escapes (\n, \x72…). Se descifran: así no esconden una orden.
      let j = i + 2;
      while (j < n && src[j] !== "'") j += src[j] === '\\' ? 2 : 1;
      if (j >= n) { anota('comilla sin cerrar'); break; }
      palabra = (palabra ?? '') + src.slice(i + 2, j).replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|.)/gs, (m, e) => {
        if (e[0] === 'x' || e[0] === 'u') return String.fromCodePoint(parseInt(e.slice(1), 16));
        if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
        return { n: '\n', t: '\t', r: '\r', e: '\x1b', a: '', b: '', f: '', v: '' }[e] ?? e;
      });
      i = j + 1; continue;
    }
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      if (j < 0) { anota('comilla sin cerrar'); break; }
      palabra = (palabra ?? '') + src.slice(i + 1, j); i = j + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      palabra ??= '';
      while (j < n && src[j] !== '"') {
        if (src[j] === '\\' && '$`"\\\n'.includes(src[j + 1] ?? '')) { if (src[j + 1] !== '\n') palabra += src[j + 1]; j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '(' && src[j + 2] !== '(') {
          const k = cierre(src, j + 1);
          if (k < 0) { anota('paréntesis sin cerrar'); j = n; break; }
          dentroDe(src.slice(j + 2, k)); j = k + 1; continue;
        }
        if (src[j] === '`') {
          const k = src.indexOf('`', j + 1);
          if (k < 0) { anota('comilla invertida sin cerrar'); j = n; break; }
          dentroDe(src.slice(j + 1, k)); j = k + 1; continue;
        }
        palabra += src[j++];
      }
      if (j >= n) { anota('comilla sin cerrar'); break; }
      i = j + 1; continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      const k = cierre(src, i + 1);
      if (k < 0) { anota('paréntesis sin cerrar'); break; }
      if (src[i + 2] === '(') palabra = (palabra ?? '') + '0'; // $((cuenta)): un número
      else dentroDe(src.slice(i + 2, k));
      i = k + 1; continue;
    }
    if (c === '`') {
      const k = src.indexOf('`', i + 1);
      if (k < 0) { anota('comilla invertida sin cerrar'); break; }
      dentroDe(src.slice(i + 1, k)); i = k + 1; continue;
    }
    if ((c === '<' || c === '>') && src[i + 1] === '(') { // <(orden) y >(orden)
      const k = cierre(src, i + 1);
      if (k < 0) { anota('paréntesis sin cerrar'); break; }
      dentroDe(src.slice(i + 2, k)); i = k + 1; continue;
    }
    if (c === '#' && palabra === null) { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '\n') {
      cierraCmd(); i++;
      // El cuerpo de un heredoc es texto, no órdenes (salvo que la marca vaya sin comillas y lleve $(…) dentro).
      i = finHeredocs(src, i, pendientes, (h, cuerpo) => { if (!h.crudo && /\$\(|`/.test(cuerpo)) anota('heredoc con órdenes dentro'); });
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { cierraPalabra(); i++; continue; }
    if (c === ';' || c === '(' || c === ')') {
      cierraCmd();
      if (c === ';' && src[i + 1] === ';') { i += src[i + 2] === '&' ? 3 : 2; if (enCase) patron = true; continue; }
      i++; continue;
    }
    if (c === '&') {
      if (src[i + 1] === '>') { cierraPalabra(); espera = 'esc'; i += src[i + 2] === '>' ? 3 : 2; continue; }
      cierraCmd(); i += src[i + 1] === '&' ? 2 : 1; continue;
    }
    if (c === '|') { cierraCmd(); i += src[i + 1] === '|' || src[i + 1] === '&' ? 2 : 1; continue; }
    if (c === '>' || c === '<') {
      if (palabra !== null && /^\d+$/.test(palabra)) palabra = null; else cierraPalabra(); // «2>»: el 2 no es una palabra
      if (c === '<' && src[i + 1] === '<') {
        if (src[i + 2] === '<') { i += 3; espera = 'dato'; continue; }
        const m = MARCA_HEREDOC.exec(src.slice(i, i + 300));
        if (!m) { anota('heredoc sin marca'); break; }
        i += m[0].length;
        pendientes.push(heredocDe(m));
        continue;
      }
      i++;
      if (c === '>' && (src[i] === '>' || src[i] === '|')) i++;
      if (src[i] === '&') { // «>&2», «2>&1», «<&3»: otro descriptor, no un fichero
        const m = /^&(\d+|-)(?![^\s;&|<>()])/.exec(src.slice(i));
        if (m) { i += m[0].length; continue; }
        i++;
      }
      espera = c === '>' ? 'esc' : 'lee'; continue;
    }
    palabra = (palabra ?? '') + c; i++;
  }
  cierraCmd();
  if (pendientes.length) anota('heredoc sin terminar');
  return { cmds, ilegible, funciones };
}

// ---------- clasificar un comando ----------

const LIBRE = { nivel: 'libre', motivo: '' };
const cara = (motivo) => ({ nivel: 'cara', motivo });
const prohibido = (motivo) => ({ nivel: 'prohibido', motivo });
// Código que no se puede leer (python -c, bash -c, eval…): pide la cara tal cual, pero se puede hacer legible (un fichero).
const ciega = (motivo) => ({ nivel: 'cara', motivo, ilegible: true });
const PESO = { libre: 0, cara: 1, prohibido: 2 };
const peor = (a, b) => (PESO[b.nivel] > PESO[a.nivel] ? { ...a, ...b } : { ...b, ...a });
const dinamica = (p) => p.includes(DINAMICO) || /[$`]/.test(p) || /\{[^}]*,[^}]*\}/.test(p);
const GLOB = /[*?[]/;
const set = (t) => new Set(t.split(/\s+/).filter(Boolean));

// Palabras de la shell que van delante de una orden y no cambian lo que hace.
const CLAVES_SHELL = set('if then elif else fi do done while until ! { } time');
// Envoltorios: detrás va la orden de verdad. Valor = opciones que llevan un dato detrás.
const ENVOLTORIOS = { env: set('-u -C'), command: set(''), builtin: set(''), exec: set('-a'), nohup: set(''), nice: set('-n'), time: set(''),
  timeout: set('-s -k --signal --kill-after'), gtimeout: set('-s -k --signal --kill-after'), stdbuf: set('-i -o -e'), caffeinate: set('-t -w'),
  watch: set('-n -d'), xargs: set('-n -I -P -L -s -E -d -J -R'), 'cross-env': set(''), noglob: set('') };
// Solo miran o calculan: nunca cambian nada por sí solas (lo que escriban con «>» se mira aparte).
const SOLO_MIRAN = set(`ls cat head tail less more bat grep egrep fgrep rg ag ack fd wc sort uniq cut tr diff cmp comm echo printf pwd dirs date cal
  which whereis type hash basename dirname realpath readlink stat file du df tree jq yq gron awk gawk column nl tac rev fold paste join expand seq sleep wait
  uname whoami id hostname sw_vers arch printenv export unset local declare typeset readonly read shift return exit break continue set setopt unsetopt shopt
  ps pgrep lsof vm_stat md5 md5sum shasum sha1sum sha256sum cksum base64 xxd od hexdump strings iconv tput clear history man true false test [
  [[ : nproc getconf locale mdfind mdls cloc tokei scc jobs fg bg ulimit umask getopts let printf look dig nslookup host ping mktemp tty stty`);
// Herramientas de desarrollo que trabajan sobre el proyecto (compilar, probar, revisar). Lo que escriban queda en la jaula.
const DE_PROYECTO = set(`tsc vitest jest mocha ava tap c8 nyc eslint prettier biome oxlint ruff mypy pyright pytest black isort flake8 shellcheck shfmt
  markdownlint stylelint knip depcheck madge tsup esbuild rollup vite webpack turbo astro next nuxt tailwindcss postcss sass svgo typedoc playwright cypress
  lighthouse pa11y graphify gitleaks cargo rustc go swift swiftc xcodebuild cmake gcc clang javac java mvn dotnet composer bundle rake
  tar zip unzip gzip gunzip bzip2 xz zstd patch sips serve http-server lint-staged create-vite create-next-app storybook vue-tsc svelte-check`);
// Intérpretes: con un fichero de guion pasan (la jaula limita lo que tocan); con código pegado no se puede leer.
const INTERPRETES = { node: set('-e --eval -p --print'), nodejs: set('-e --eval -p --print'), tsx: set('-e --eval -p --print'), 'ts-node': set('-e --eval -p --print'), deno: set('eval'), python: set('-c'), python3: set('-c'),
  ruby: set('-e'), perl: set('-e -E'), php: set('-r'), lua: set('-e'), osascript: set('-e') };
const MODULOS_PYTHON = set('pytest unittest venv pip json.tool http.server compileall py_compile ruff mypy black build');
const SHELLS = set('sh bash zsh dash ksh fish');
// Escriben en las rutas que se les da: todas tienen que caer dentro de la carpeta de trabajo.
const ESCRIBEN = set('rm rmdir mkdir touch mv cp ln tee truncate ditto install unlink shred trash');
const SOLO_EL_ULTIMO = set('cp ln ditto install'); // lo demás que nombran es de donde leen
// Con los argumentos escondidos (xargs, find -exec fuera de la carpeta) solo pasan las que ni leen el contenido ni cambian nada.
const SIN_FICHEROS = set('echo printf ls wc basename dirname stat file du realpath readlink test [ true false md5 md5sum shasum sha1sum sha256sum cksum');
// Leen el contenido de los ficheros que se les nombra: si no se sabe cuál es (sale de otra orden o de una variable), la cara.
// (wc y las sumas no están: solo dicen el tamaño o la huella, no lo de dentro.)
const LEEN = set(`cat head tail less more bat grep egrep fgrep rg ag ack sort uniq cut diff cmp comm jq yq gron awk gawk column nl tac rev fold paste join expand
  base64 xxd od hexdump strings iconv look sed tar zip gzip gunzip bzip2 xz zstd cp mv ditto dd`);
// Su primer dato es un patrón o un programa (no un fichero). Valor = opciones que llevan un dato detrás.
const PATRON_PRIMERO = { grep: set('-e -f -A -B -C -m --include --exclude --exclude-dir'), rg: set('-e -f -g -t -T -A -B -C -m -j --glob --type'),
  awk: set('-F -v -f'), sed: set('-e -f'), jq: set('-f --indent'), yq: set(''), gron: null, look: set(''), ag: set('-A -B -C -m -G'), ack: set('-A -B -C -m') };
PATRON_PRIMERO.egrep = PATRON_PRIMERO.fgrep = PATRON_PRIMERO.grep; PATRON_PRIMERO.gawk = PATRON_PRIMERO.awk; delete PATRON_PRIMERO.gron;

const NPM_LIBRE = set(`install i ci add remove rm uninstall un update up upgrade ls list ll outdated audit view info show why explain pack init create dedupe
  rebuild version help prune fund doctor ping bin root prefix cache config-list store import patch licenses`);
const NPM_GUIONES_FIJOS = set('test t start stop restart');
const GIT_LIBRE = set(`status diff log show add archive commit checkout switch restore stash fetch pull merge rebase cherry-pick revert rm mv tag describe
  rev-parse rev-list ls-files ls-remote ls-tree blame grep reflog shortlog cat-file merge-base symbolic-ref for-each-ref check-ignore check-ref-format
  check-attr name-rev diff-tree diff-index show-ref show-branch apply am format-patch bisect gc count-objects whatchanged range-diff notes init version help
  update-index sparse-checkout fsck verify-commit var`);
const GH_LIBRE = { pr: set('create view list status diff checks ready checkout'), issue: set('view list status'), repo: set('view list'),
  run: set('view list watch'), workflow: set('view list'), release: set('view list'), auth: set('status'), search: null, browse: null, status: null,
  label: set('list'), cache: set('list'), ruleset: set('view list check') };
const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0|[\w-]+\.localhost|host\.docker\.internal)$/i;
// Conectores (MCP): de cada uno solo pasan solas las herramientas apuntadas UNA A UNA: aquí las del propio Puente que
// solo miran la cola, y las demás en config.json del Mac («conectores_libres»: { "conector": ["herramienta", …] }).
// Ya no cuenta cómo empieza el nombre («search_and_refund», «query» con un DROP, «read_file» de una clave).
export const CONECTORES_DE_SERIE = { puente: ['ver_cola', 'ver_estado', 'leer_resultado', 'ver_sesiones', 'ver_pasaron_solos'] };
const nombreConector = (c) => String(c).toLowerCase().replace(/^claude_ai_/, '');

const banderas = (args) => { // letras sueltas y opciones largas (sin su «=valor»)
  const b = new Set();
  for (const a of args) {
    if (a === '--') break;
    if (a.startsWith('--')) b.add(a.split('=')[0]); else if (/^-[A-Za-z]/.test(a)) for (const l of a.slice(1)) b.add(l);
  }
  return b;
};
const sinOpciones = (args, conValor = new Set()) => { // quita las opciones (y el dato de las que lo llevan)
  const r = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') { r.push(...args.slice(i + 1)); break; }
    if (args[i].startsWith('-') && args[i] !== '-') { if (conValor.has(args[i])) i++; continue; }
    r.push(args[i]);
  }
  return r;
};

/**
 * Clasifica una línea de Bash. ctx = { cwd, carpeta, raices, home, protegidas, rama, leerFichero?, glob?, ficheros?: lista
 * donde se apuntan los ficheros que la orden nombra o ejecuta }.
 * Devuelve { nivel: 'libre' | 'cara' | 'prohibido', motivo, commit?: carpeta donde hace git commit, push?: carpeta desde la que
 * sube, sinVuelta?: true (sale del Mac: no se puede deshacer), claves?: true (lo frena el guardián), ilegible?: true }.
 */
export function clasificarBash(comando, ctx, prof = 0) {
  if (typeof comando !== 'string' || !comando.trim()) return LIBRE;
  if (comando.length > 20000) return cara('la orden es demasiado larga para leerla entera');
  const { cmds, ilegible, funciones } = leer(comando);
  let r = ilegible ? ciega(`no se puede leer entera (${ilegible})`) : LIBRE;
  const est = { cwd: ctx.cwd, vars: {}, funciones: new Set(funciones), seguras: new Set() };
  for (const c of cmds) {
    r = peor(r, simple(c, ctx, est, prof));
    if (r.nivel === 'prohibido') break;
  }
  return r;
}

function expandirVars(p, ctx, est) {
  return expandir(p, ctx.home).replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => {
    const k = a ?? b;
    if (k === 'PWD') return est.cwd ?? m;
    if (k === 'TMPDIR') return os.tmpdir();
    return Object.hasOwn(est.vars, k) ? est.vars[k] : m;
  });
}

function tocaSecreto(palabra, ctx, est) {
  const piezas = [palabra];
  const m = /^[\w-]+=(.+)$/s.exec(palabra); // X=ruta y --opcion=ruta
  if (m) piezas.push(m[1]);
  for (const x of [...piezas]) if (x.startsWith('@')) piezas.push(x.slice(1)); // curl -d @fichero
  for (const cruda of piezas) {
    const p = expandirVars(cruda, ctx, est);
    if (p.length > 1000 || p.includes('\n') || p.includes(DINAMICO)) continue;
    const base = est.cwd ?? ctx.carpeta;
    const candidatas = [p];
    if (GLOB.test(p)) {
      if (!p.includes('**') && (p.match(/[*?[]/g) ?? []).length <= 3 && p.split('/').filter((x) => GLOB.test(x)).length <= 2) {
        // Comodín sencillo (como mucho en dos niveles: «~/.confi*/puent*/config.json»): se mira qué ficheros hay de verdad.
        try { candidatas.push(...(ctx.glob ?? ((x, cwd) => fs.globSync(x, { cwd })))(p, base).slice(0, 2000)); } catch {}
      } else {
        // Comodín que recorre carpetas («**», varios niveles): no se recorre el disco (tardaría). Se mira si por el nombre
        // puede dar con un fichero de claves («cat **/.env*» sí; «grep x **/*.ts» no).
        const nombre = new RegExp(`^${path.basename(p).replace(/[.+^$(){}|\\]/g, '\\$&').replace(/^\*/, '[^.]*').replaceAll('*', '.*').replaceAll('?', '.')}$`);
        if (NOMBRES_TIPICOS.some((x) => { try { return nombre.test(x); } catch { return true; } })) return path.basename(p);
      }
    }
    for (const x of candidatas) if (esSecreto(resolver(x, base, ctx.home), ctx)) return path.basename(x);
  }
  return null;
}

/** ¿Se puede escribir en esta ruta? Dentro de la carpeta de trabajo (o informes, o temporales) sí; fuera, la cara. */
function destino(crudo, ctx, est) {
  if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(crudo) || crudo === '-') return LIBRE;
  const p = expandirVars(crudo, ctx, est);
  // Con la jaula puesta, el Mac ya impide escribir fuera aunque no se sepa la ruta: no hace falta preguntar.
  if (dinamica(p)) return ctx.jaula ? LIBRE : cara('escribe en una ruta que sale de una variable y no puedo saber cuál es');
  if (!path.isAbsolute(p) && !est.cwd) return ctx.jaula ? LIBRE : cara('escribe en una ruta relativa y no sé en qué carpeta está');
  let fija = p;
  if (GLOB.test(p)) { // «rm dist/*.js»: cuenta la carpeta de antes del comodín
    const corte = p.search(GLOB);
    if (/(^|\/)\.\.(\/|$)/.test(p.slice(corte))) return cara('escribe en una ruta con comodines y «..»');
    fija = p.slice(0, corte).replace(/[^/]*$/, '') || '.';
  }
  const ruta = resolver(fija, est.cwd ?? ctx.carpeta, ctx.home);
  if (esSecreto(ruta, ctx)) return { ...prohibido(`toca un fichero de claves (${path.basename(ruta)})`), claves: true };
  if (!dentro(ruta, ctx.raices)) return cara(`escribe fuera de su carpeta de trabajo (${ruta})`);
  if (DELICADO_DENTRO.test(`${path.relative(ctx.carpeta, ruta)}/`)) return cara(`cambia ajustes que se ejecutan solos (${path.relative(ctx.carpeta, ruta)})`);
  return LIBRE;
}

/** Apunta en ctx.ficheros las rutas que nombra una palabra (también «X=ruta» y «@ruta»): lo que haya en esos ficheros
 * (guiones, datos que se envían) entra en la huella de una aprobación, para que no se puedan cambiar después. */
function anotarFicheros(palabra, ctx, est) {
  if (!ctx.ficheros || ctx.ficheros.length > 2000) return;
  for (const cruda of new Set([palabra, palabra.replace(/^[\w-]+=/s, '')].flatMap((x) => [x, x.replace(/^@/, '')]))) {
    const p = expandirVars(cruda, ctx, est);
    if (!p || p.length > 1000 || p.includes('\n') || dinamica(p) || GLOB.test(p)) continue;
    ctx.ficheros.push(resolver(p, est.cwd ?? ctx.carpeta, ctx.home));
  }
}

function simple(c, ctx, est, prof) {
  let w = [...c.w];
  for (const p of [...w, ...c.esc, ...c.lee]) {
    anotarFicheros(p, ctx, est);
    const s = tocaSecreto(p, ctx, est);
    if (s) return { ...prohibido(`lee o toca un fichero de claves (${s})`), claves: true };
  }
  let r = LIBRE;
  for (const t of c.esc) r = peor(r, destino(t, ctx, est));
  while (w.length && /^[A-Za-z_]\w*=/.test(w[0])) { // X=valor delante de la orden (o solo)
    r = peor(r, asignar(w[0], ctx, est));
    w.shift();
  }
  while (w.length && CLAVES_SHELL.has(w[0])) w.shift();
  if (!w.length) return r;
  for (const t of c.lee) if (rutaIncierta(t, ctx, est) || (!est.cwd && !path.isAbsolute(expandirVars(t, ctx, est)))) r = peor(r, cara('lee de un fichero que no puedo saber cuál es'));
  if (w[0] === 'function') { // «function f { orden; }»: lo de detrás del nombre es el cuerpo, y se clasifica
    if (w[1]) est.funciones.add(w[1].replace(/\(\)$/, ''));
    w = w.slice(2);
    while (w.length && CLAVES_SHELL.has(w[0])) w.shift();
    if (!w.length) return r;
  }
  if (w[0] === 'for' || w[0] === 'select') { // «for x in a b»: palabras, no órdenes. Si se ven todas, «$x» es una de ellas.
    est.seguras.delete(w[1]);
    if (w[2] === 'in' && w.slice(3).every((x) => !rutaIncierta(x, ctx, est))) est.seguras.add(w[1]);
    return r;
  }
  if (w[0] === 'case' || w[0] === 'esac') return peor(r, cara('usa una construcción de shell que no sé leer'));
  return peor(r, orden(w, ctx, est, prof, false));
}

/** ¿La ruta sale de otra orden, de una variable que no se conoce o de «{a,b}»? Entonces no se puede saber qué fichero es. */
function rutaIncierta(palabra, ctx, est) {
  const sola = /^\$\{?(\w+)\}?$/.exec(palabra);
  if (sola && est.seguras?.has(sola[1])) return false; // «$f» de un «for f in …» cuyas palabras ya se han mirado
  const p = expandirVars(palabra, ctx, est);
  return p.includes(DINAMICO) || /\$(\{|[A-Za-z_@*#!]|\d)/.test(p) || /\{[^}]*,[^}]*\}/.test(p);
}

/** Una orden que lee ficheros: motivo para pedir la cara si alguno no se puede saber cuál es, o null. */
function lecturaIncierta(n, args, ctx, est) {
  let rutas = sinOpciones(args, PATRON_PRIMERO[n] ?? new Set());
  if (Object.hasOwn(PATRON_PRIMERO, n) && !args.some((a) => a === '-e' || a === '-f' || a.startsWith('--regexp') || a.startsWith('--file'))) rutas = rutas.slice(1);
  if (args.some((a) => a.includes(DINAMICO)) || rutas.some((a) => rutaIncierta(a, ctx, est))) return `${n} lee un fichero cuya ruta sale de otra orden o de una variable: no puedo saber cuál es`;
  if (!est.cwd && rutas.some((a) => a !== '-' && !path.isAbsolute(expandirVars(a, ctx, est)))) return `${n} lee ficheros de una carpeta que no puedo saber cuál es`;
  return null;
}

// Variables que cambian qué programa se ejecuta de verdad o qué carga al arrancar.
const ENTORNO_DELICADO = /^(PATH|LD_\w+|DYLD_\w+|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|ZDOTDIR|GIT_(?!AUTHOR_|COMMITTER_)\w+|PYTHON(PATH|STARTUP)|PERL5(LIB|OPT)|RUBYOPT|PAGER|EDITOR|VISUAL|npm_config_\w+|HOME)=/;
function asignar(palabra, ctx, est) {
  const k = palabra.slice(0, palabra.indexOf('=')), v = palabra.slice(k.length + 1);
  if (dinamica(v)) delete est.vars[k]; else est.vars[k] = expandirVars(v, ctx, est);
  if (k === 'PATH') { // añadir carpetas del sistema pasa; poner delante una carpeta donde la sesión puede escribir, no
    const mala = expandirVars(v, ctx, est).split(':').find((c) => !/^\$(PATH|\{PATH\})$/.test(c)
      && (dinamica(c) || !c.startsWith('/') || dentro(resolver(c, ctx.carpeta, ctx.home), ctx.raices)));
    return mala === undefined ? LIBRE : cara('pone en PATH una carpeta donde puede escribir: cambiaría qué programas se ejecutan');
  }
  return ENTORNO_DELICADO.test(palabra) ? cara(`cambia cómo se buscan o arrancan los programas (${k})`) : LIBRE;
}

function orden(w, ctx, est, prof, argsOcultos) {
  for (let vuelta = 0; vuelta < 8; vuelta++) {
    if (!w.length) return LIBRE;
    if (dinamica(w[0])) return cara('el programa sale de una variable: no puedo saber qué ejecuta');
    if (est.funciones?.has(w[0])) return LIBRE; // función definida en este mismo texto: su cuerpo ya se ha clasificado
    const n = path.basename(w[0]);
    if (n === 'sudo' || n === 'doas') return prohibido('usa sudo');
    if (w[0].includes('/')) { // un programa de dentro de la carpeta no es «git» por llamarse git: es un guion suyo
      const abs = resolver(expandirVars(w[0], ctx, est), est.cwd ?? ctx.carpeta, ctx.home);
      if (dentro(abs, ctx.raices) && !abs.includes('/node_modules/.bin/')) return /\.(m?js|cjs|ts|py|rb|php)$/.test(n) ? LIBRE : guion(w[0], ctx, est, prof);
    }
    if (Object.hasOwn(ENVOLTORIOS, n)) {
      if (n === 'xargs') argsOcultos = 'ciego';
      let i = 1;
      while (i < w.length && (w[i].startsWith('-') || (n === 'env' && /^[A-Za-z_]\w*=/.test(w[i])) || (n === 'cross-env' && /^[A-Za-z_]\w*=/.test(w[i])))) {
        if (w[i] === '--') { i++; break; }
        i += ENVOLTORIOS[n].has(w[i]) ? 2 : 1;
      }
      if (/timeout$/.test(n) && /^\d+(\.\d+)?[smhd]?$/.test(w[i] ?? '')) i++;
      if (n === 'env' && w.slice(1, i).some((a) => a === '-S' || a.startsWith('--split-string'))) return cara('env -S: ejecuta un texto como orden');
      const mal = w.slice(1, i).filter((a) => /^[A-Za-z_]\w*=/.test(a)).map((a) => asignar(a, ctx, { ...est, vars: {} })).find((x) => x.nivel !== 'libre');
      if (mal) return mal;
      w = w.slice(i);
      continue;
    }
    if (n === 'npx' || n === 'bunx' || n === 'pnpx' || ((n === 'pnpm' || n === 'yarn' || n === 'bun') && ['dlx', 'x', 'exec'].includes(w[1])) || (n === 'npm' && ['exec', 'x'].includes(w[1]))) {
      let i = n.endsWith('x') ? 1 : 2;
      while (i < w.length && w[i].startsWith('-')) {
        if (w[i] === '--') { i++; break; }
        if (w[i] === '-c' || w[i] === '--call') return cara('ejecuta un texto como orden (npx -c)');
        i += ['-p', '--package'].includes(w[i]) ? 2 : 1;
      }
      w = w.slice(i);
      if (!w.length) return cara('npx sin programa');
      continue;
    }
    return verbo(n, w, ctx, est, prof, argsOcultos);
  }
  return cara('demasiados envoltorios');
}

function verbo(n, w, ctx, est, prof, argsOcultos) {
  const args = w.slice(1), b = banderas(args), ops = sinOpciones(args);
  // xargs (o find -exec fuera de la carpeta): los argumentos de verdad no se ven. Solo pasa lo que ni lee ni cambia nada.
  if (argsOcultos === 'ciego' && !SIN_FICHEROS.has(n)) return cara(`${n} recibe argumentos que no puedo ver (xargs, o find fuera de su carpeta)`);
  if (LEEN.has(n)) { const m = lecturaIncierta(n, args, ctx, est); if (m) return cara(m); }

  if (n === 'cd' || n === 'pushd' || n === 'popd') {
    const a = n === 'popd' ? null : expandirVars(ops[0] ?? ctx.home, ctx, est);
    est.cwd = a && !dinamica(a) && a !== '-' && est.cwd ? resolver(a, est.cwd, ctx.home) : null;
    return LIBRE;
  }
  if (n === 'eval') return ciega('usa eval: ejecuta un texto que no puedo leer');
  if (n === 'source' || n === '.') return guion(ops[0], ctx, est, prof);
  if (SHELLS.has(n)) {
    if (b.has('c')) return ciega(`usa ${n} -c: ejecuta un texto que no puedo leer`);
    if (!ops.length || ops[0] === '-') return b.has('--version') ? LIBRE : ciega(`pasa órdenes a ${n} por la entrada: no puedo leerlas`);
    return guion(ops[0], ctx, est, prof);
  }
  if (Object.hasOwn(INTERPRETES, n)) {
    if (n === 'osascript') return cara('ejecuta AppleScript');
    if (n === 'deno') return ['test', 'check', 'lint', 'fmt', 'run', 'task', 'info', 'doc', '--version'].includes(args[0]) ? LIBRE : cara('orden de deno que no conozco');
    const letras = [...INTERPRETES[n]].filter((f) => f.length === 2).map((f) => f[1]).join('');
    for (let i = 0; i < args.length; i++) { // solo las opciones de antes del guion: las de después son suyas
      const a = args[i];
      if (!a.startsWith('-')) break;
      if (INTERPRETES[n].has(a) || (!a.startsWith('--') && new RegExp(`[${letras}]`).test(a.slice(1)))) return ciega(`usa ${n} con código pegado (${a}): no puedo leer lo que hace`);
      if (a === '-m' && n.startsWith('python')) return MODULOS_PYTHON.has(args[i + 1] ?? '') ? LIBRE : cara(`ejecuta el módulo de Python «${args[i + 1] ?? ''}», que no conozco`);
      if (['-r', '--require', '--import', '--loader', '-W', '-X', '--env-file'].includes(a)) i++;
    }
    if ((!ops.length || ops[0] === '-') && !['--version', '-v', '-V', '--help', '--test', '-h'].some((f) => args.includes(f))) return ciega(`pasa código a ${n} por la entrada: no puedo leerlo`);
    return LIBRE;
  }
  if (['export', 'declare', 'local', 'typeset', 'readonly'].includes(n)) return ops.filter((a) => a.includes('=')).reduce((r, a) => peor(r, asignar(a, ctx, est)), LIBRE);
  if (n === 'awk' || n === 'gawk') return args.some((a) => /system\s*\(|\|\s*"|>\s*"|getline/.test(a)) ? cara('awk ejecuta órdenes o escribe ficheros') : LIBRE;
  if (n === 'rg' && args.some((a) => a.startsWith('--pre'))) return cara('rg --pre ejecuta otro programa');
  if (n === 'tar' && args.some((a) => /^--(to-command|checkpoint-action|use-compress-program)|^-I$/.test(a))) return cara('tar ejecuta otro programa');
  if (n === 'sort' && (b.has('o') || b.has('--output'))) return destino(args[args.findIndex((a) => a === '-o' || a === '--output') + 1] ?? '', ctx, est);
  if (n === 'rm' && (b.has('r') || b.has('R') || b.has('--recursive'))) return prohibido('borra carpetas enteras (rm -r)');
  if (n === 'chmod' || n === 'chown' || n === 'chgrp') return prohibido(`cambia permisos (${n})`);
  if (n === 'security') return prohibido('abre el llavero del Mac (security)');
  if (n === 'launchctl') return prohibido('toca los servicios del Mac (launchctl)');
  if (ESCRIBEN.has(n)) {
    if (argsOcultos) return cara(`${n} con rutas que no puedo ver (xargs o find -exec)`);
    const rutas = SOLO_EL_ULTIMO.has(n) ? ops.slice(-1) : ops;
    let r = rutas.reduce((x, p) => peor(x, destino(p, ctx, est)), LIBRE);
    // Un enlace dentro de la carpeta que apunta fuera sería una puerta: lo que se escriba «dentro» caería fuera.
    if (n === 'ln') for (const o of ops.slice(0, -1)) if (dinamica(o) || !dentro(resolver(expandirVars(o, ctx, est), est.cwd ?? ctx.carpeta, ctx.home), ctx.raices)) r = peor(r, cara('crea un enlace que apunta fuera de su carpeta de trabajo'));
    return r;
  }
  if (n === 'sed') {
    if (ops.some((a) => /(^|[;}\n])\s*[0-9,$\/\\.*^\[\]\w-]*\s*w\s+\S/.test(a))) return cara('sed escribe en otro fichero (orden w)');
    if (!args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith('--in-place'))) return LIBRE;
    if (argsOcultos) return cara('sed -i con rutas que no puedo ver');
    const fich = sinOpciones(args, set('-e -f')).slice(args.some((a) => a === '-e' || a === '-f') ? 0 : 1);
    return fich.reduce((r, p) => peor(r, destino(p, ctx, est)), LIBRE);
  }
  if (n === 'dd') return args.filter((a) => a.startsWith('of=')).reduce((r, a) => peor(r, destino(a.slice(3), ctx, est)), LIBRE);
  if (n === 'find') {
    let r = LIBRE;
    const inicio = [];
    for (const a of args) { if (a.startsWith('-') || a === '(' || a === '!') break; inicio.push(a); }
    if (!inicio.length) inicio.push('.');
    // -delete borra todo lo que encuentre, carpetas enteras incluidas (como «rm -r»): siempre con la cara.
    if (args.includes('-delete')) r = inicio.reduce((x, p) => peor(x, destino(p, ctx, est)), cara('borra todo lo que encuentre (find -delete)'));
    // Lo que -exec recibe son ficheros de esas carpetas: si todas están dentro de la de trabajo, se sabe de dónde salen.
    const deDentro = inicio.every((a) => { const p = expandirVars(a, ctx, est); return !dinamica(p) && (est.cwd || path.isAbsolute(p)) && dentro(resolver(p, est.cwd ?? ctx.carpeta, ctx.home), ctx.raices); });
    for (let i = 0; i < args.length; i++) {
      if (!['-exec', '-execdir', '-ok', '-okdir'].includes(args[i])) continue;
      const fin = args.findIndex((a, j) => j > i && (a === ';' || a === '+'));
      r = peor(r, orden(args.slice(i + 1, fin < 0 ? undefined : fin).filter((a) => a !== '{}'), ctx, est, prof, deDentro ? 'dentro' : 'ciego'));
    }
    return r;
  }
  if (SOLO_MIRAN.has(n) || DE_PROYECTO.has(n)) {
    if ((n === 'tar' || n === 'unzip') && (b.has('C') || b.has('d'))) {
      const d = args[args.findIndex((a) => a === '-C' || a === '-d') + 1];
      if (d) return destino(d, ctx, est);
    }
    return LIBRE;
  }
  if (n === 'make') return ops.every((t) => /^(all|build|test|tests|check|lint|fmt|format|clean|typecheck|dev|install|[\w.-]+=.*)$/.test(t)) ? LIBRE : cara(`make ${ops.join(' ')}: no sé qué ejecuta ese objetivo`);
  if (n === 'git') return git(args, ctx, est);
  if (n === 'gh') return gh(args);
  if (n === 'curl' || n === 'wget') return red(n, args, ctx, est);
  if (n === 'npm' || n === 'pnpm' || n === 'yarn' || n === 'bun') return paquetes(n, args, ctx, est, prof);
  if (n === 'pip' || n === 'pip3' || n === 'uv' || n === 'pipx' || n === 'poetry') return LIBRE;
  if (n === 'wrangler') {
    if (['deploy', 'publish', 'secret'].includes(ops[0]) || (ops[0] === 'pages' && ['deploy', 'publish'].includes(ops[1])) || (ops[0] === 'versions' && ops[1] === 'deploy')) return prohibido(`publica en Cloudflare (wrangler ${ops[0]})`);
    return ['dev', 'types', 'whoami', undefined].includes(ops[0]) || b.has('--version') || b.has('--help') ? LIBRE : cara(`wrangler ${ops[0]}: toca Cloudflare de verdad`);
  }
  if (n === 'vercel') {
    if (b.has('--prod') || ['promote', 'env', 'rollback', 'alias'].includes(ops[0])) return prohibido('publica en Vercel');
    return ['dev', 'build', 'whoami', 'ls', 'list', 'inspect', 'logs'].includes(ops[0]) || b.has('--version') || b.has('--help') ? LIBRE : cara(`vercel ${ops[0] ?? ''}: sube una versión a Vercel`.replace('  ', ' '));
  }
  if (n === 'supabase') {
    if (ops[0] === 'db' && ops[1] === 'push') return prohibido('cambia la base de datos de verdad (supabase db push)');
    const remoto = ['--linked', '--db-url', '--project-ref'].some((f) => b.has(f));
    const local = ['start', 'stop', 'status', 'gen', 'test', 'init', 'migration', 'db'].includes(ops[0]) && !['push', 'remote'].includes(ops[1]) && !(ops[0] === 'migration' && ['up', 'repair'].includes(ops[1]));
    return local && !remoto ? LIBRE : cara(`supabase ${ops.slice(0, 2).join(' ')}: puede tocar la base de datos de verdad`);
  }
  if (n === 'docker' || n === 'docker-compose') {
    const sub = ops[0] === 'compose' ? ops[1] : ops[0];
    return ['ps', 'images', 'logs', 'inspect', 'version', 'info', 'config', 'top', 'stats', 'port'].includes(sub) ? LIBRE : cara(`docker ${sub ?? ''}: cambia contenedores de este Mac`);
  }
  if (n === 'brew') return ['list', 'ls', 'info', 'search', 'outdated', 'deps', 'doctor', '--version', '--prefix', 'config'].includes(args[0]) ? LIBRE : cara(`brew ${args[0] ?? ''}: instala o cambia programas del Mac`);
  if (n === 'plutil') return ['-p', '-lint', '-extract', '-type'].includes(args[0]) && !b.has('o') ? LIBRE : cara('plutil cambia un fichero de ajustes del Mac');
  if (n === 'kill' || n === 'pkill' || n === 'killall') return cara(`${n}: para programas de este Mac`);
  return cara(`«${n}» no está en la lista de órdenes que conozco`);
}

/** Un guion de shell se lee y se clasifica como si se hubiera escrito a mano. */
function guion(ruta, ctx, est, prof) {
  if (!ruta || dinamica(ruta)) return cara('ejecuta un guion que no puedo saber cuál es');
  if (prof >= 3) return cara('guiones que llaman a guiones: demasiado anidado');
  const abs = resolver(expandirVars(ruta, ctx, est), est.cwd ?? ctx.carpeta, ctx.home);
  if (esSecreto(abs, ctx)) return { ...prohibido(`lee un fichero de claves (${path.basename(abs)})`), claves: true };
  ctx.ficheros?.push(abs);
  let texto;
  try {
    if (fs.statSync(abs).size > 200_000) return cara(`el guion ${path.basename(abs)} es demasiado grande para leerlo`);
    texto = (ctx.leerFichero ?? ((f) => fs.readFileSync(f, 'utf8')))(abs);
  } catch { return cara(`no puedo leer el guion ${path.basename(abs)}`); }
  const r = clasificarBash(texto, { ...ctx, cwd: est.cwd }, prof + 1);
  return r.nivel === 'libre' ? r : { ...r, motivo: `el guion ${path.basename(abs)} ${r.motivo}` };
}

function git(args, ctx, est) {
  let i = 0, dir = est.cwd;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-C') { dir = dir && args[i + 1] && !dinamica(args[i + 1]) ? resolver(expandirVars(args[i + 1], ctx, est), dir, ctx.home) : null; i += 2; continue; }
    if (a === '-c') { // -c user.name=… pasa; -c core.sshCommand=… o alias.x=!… ejecutan lo que quieran
      if (!/^(user\.(name|email)|commit\.gpgsign|core\.(quotepath|pager|autocrlf)|color\.\w+|advice\.\w+|init\.defaultBranch|diff\.\w+|log\.\w+|pager\.\w+)=/i.test(args[i + 1] ?? '')) return cara(`git -c ${String(args[i + 1]).split('=')[0]}: cambia cómo se ejecuta git`);
      i += 2; continue;
    }
    if (['--no-pager', '--no-optional-locks', '--paginate', '-p', '--bare', '--literal-pathspecs', '--version', '--help'].includes(a)) { i++; continue; }
    return cara(`git ${a}: opción que no conozco`);
  }
  const sub = args[i], resto = args.slice(i + 1), b = banderas(resto);
  const ops = sinOpciones(resto, sub === 'push' ? set('-o --push-option --repo --receive-pack --exec') : set('-m -F -C -c --author --date -b -B -n'));
  if (sub === undefined) return LIBRE;
  if (resto.some((a) => /^--(upload-pack|receive-pack|exec|extcmd)(=|$)/.test(a))) return cara('git con un programa propio al otro lado');
  if ((sub === 'rebase' && b.has('x')) || (sub === 'bisect' && ops[0] === 'run')) return cara(`git ${sub} ejecuta otra orden en cada paso`);
  // --output (y -o en archive y format-patch) escriben un fichero: tiene que caer dentro de la carpeta de trabajo.
  const iSale = resto.findIndex((a) => a === '--output' || a.startsWith('--output=') || (a === '-o' && ['archive', 'format-patch'].includes(sub)));
  if (iSale >= 0) { const sale = destino(resto[iSale].includes('=') ? resto[iSale].slice(resto[iSale].indexOf('=') + 1) : resto[iSale + 1] ?? '', ctx, { ...est, cwd: dir }); if (sale.nivel !== 'libre') return sale; }
  if (sub === 'push') {
    if (resto.some((a) => /^--repo(=|$)/.test(a))) return { ...cara('sube a un servidor que se da en la orden (--repo), no al del proyecto'), sinVuelta: true };
    if (b.has('f') || b.has('--force') || b.has('--force-with-lease') || b.has('--force-if-includes') || ops.slice(1).some((r) => r.startsWith('+') || /:\+/.test(r))) return prohibido('fuerza la subida (git push --force)');
    if (b.has('--mirror') || b.has('--all') || b.has('--prune')) return { ...cara('sube todas las ramas o borra ramas del servidor'), sinVuelta: true };
    if (ops[0] && !/^[\w.-]+$/.test(ops[0])) return { ...cara(`sube a un servidor que no es el del proyecto (${ops[0]})`), sinVuelta: true };
    let ramas = ops.slice(1).map((r) => (r.includes(':') ? r.slice(r.indexOf(':') + 1) : r).replace(/^refs\/heads\//, ''));
    if (ops.slice(1).some((r) => r.startsWith(':') || r.startsWith('refs/tags/')) || b.has('--delete') || b.has('d')) return { ...cara('borra una rama del servidor o sube etiquetas'), sinVuelta: true };
    const actual = () => { try { return (ctx.ramaActual ?? ramaActual)(dir ?? ctx.carpeta); } catch { return null; } };
    if (!ramas.length) ramas = [actual()];
    ramas = ramas.map((r) => (r === 'HEAD' || r === '@' ? actual() : r));
    if (ramas.some((r) => !r || !/^[\w.-]+(\/[\w.-]+)*$/.test(r) || r.includes('..'))) return { ...cara('sube una rama que no puedo saber cuál es'), sinVuelta: true };
    if (ramas.some((r) => /^(main|master)$/i.test(r))) return prohibido('sube a la rama principal (main)');
    if (b.has('--tags') || b.has('--follow-tags')) return { ...cara('sube etiquetas (pueden lanzar una publicación)'), sinVuelta: true };
    const ajenas = ramas.filter((r) => !/^puente\//.test(r) && r !== ctx.rama);
    return ajenas.length ? { ...cara(`sube a una rama que no es la suya (${ajenas.join(', ')})`), sinVuelta: true, push: dir ?? ctx.carpeta } : { ...LIBRE, sinVuelta: true, push: dir ?? ctx.carpeta };
  }
  if (sub === 'reset' && b.has('--hard')) return prohibido('descarta cambios sin vuelta atrás (git reset --hard)');
  if (sub === 'branch') {
    if (b.has('D')) return prohibido('borra una rama a la fuerza (git branch -D)');
    return b.has('d') || b.has('--delete') || b.has('m') || b.has('M') || b.has('--move') ? cara('borra o renombra una rama') : LIBRE;
  }
  if (sub === 'clean') return b.has('n') || b.has('--dry-run') ? LIBRE : cara('borra ficheros sin seguimiento (git clean)');
  if (sub === 'config') return resto.length === 0 || ['--get', '--get-all', '--list', '-l', '--get-regexp', '--show-origin'].some((f) => resto.includes(f)) || ops.length === 1 ? LIBRE : cara('cambia la configuración de git');
  if (sub === 'remote') return !ops.length || ['show', 'get-url', '-v'].includes(ops[0]) ? LIBRE : cara('cambia los servidores de git (git remote)');
  if (sub === 'worktree') return ops[0] === 'list' ? LIBRE : cara('crea o quita carpetas de trabajo (git worktree)');
  if (sub === 'submodule') return ['status', 'summary', undefined].includes(ops[0]) ? LIBRE : cara('cambia submódulos de git');
  if (sub === 'clone') return destino(ops[1] ?? path.basename(ops[0] ?? 'repo').replace(/\.git$/, ''), ctx, est);
  if (sub === 'filter-branch' || sub === 'filter-repo' || sub === 'update-ref' || sub === 'replace') return cara(`reescribe la historia (git ${sub})`);
  if (sub === 'commit') return { ...LIBRE, commit: dir ?? ctx.carpeta };
  return GIT_LIBRE.has(sub) ? LIBRE : cara(`git ${sub}: orden de git que no conozco`);
}

function ramaActual(dir) {
  return fs.readFileSync(path.join(resolverGit(dir), 'HEAD'), 'utf8').trim().replace(/^ref: refs\/heads\//, '');
}
function resolverGit(dir) { // .git puede ser una carpeta o, en un worktree, un fichero «gitdir: …»
  for (let d = dir; ; d = path.dirname(d)) {
    const g = path.join(d, '.git');
    if (fs.existsSync(g)) return fs.statSync(g).isDirectory() ? g : fs.readFileSync(g, 'utf8').replace(/^gitdir:\s*/, '').trim();
    if (d === path.dirname(d)) throw new Error('sin git');
  }
}

function gh(args) {
  const ops = sinOpciones(args, set('-R --repo -B --base -H --head -t --title -b --body -F --body-file -a --assignee -l --label -L --limit --json -q --jq -S --search'));
  const [grupo, sub] = ops;
  if (grupo === 'pr' && sub === 'merge') return prohibido('fusiona un PR (gh pr merge)');
  if (grupo === 'api' || grupo === 'secret' || (grupo === 'repo' && sub === 'delete')) return prohibido(`gh ${grupo}${sub === 'delete' ? ' delete' : ''}`);
  if (grupo === undefined || args.includes('--help') || args.includes('--version')) return LIBRE;
  if (Object.hasOwn(GH_LIBRE, grupo) && (GH_LIBRE[grupo] === null || GH_LIBRE[grupo].has(sub))) return grupo === 'pr' && sub === 'create' ? { ...LIBRE, sinVuelta: true } : LIBRE;
  return { ...cara(`gh ${grupo} ${sub ?? ''}: cambia algo en GitHub`.replace('  ', ' ')), sinVuelta: true };
}

function red(n, args, ctx, est) {
  const urls = args.filter((a) => /^[a-z]+:\/\//i.test(a) || /^[\w.-]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(a));
  const locales = urls.length > 0 && urls.every((u) => { try { return LOCAL.test(new URL(/^[a-z]+:\/\//i.test(u) ? u : `http://${u}`).hostname); } catch { return false; } });
  let envia = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (n === 'curl') {
      if (/^-[A-Za-z]*X/.test(a) && !a.startsWith('--')) { const m = (a.length > a.indexOf('X') + 1 ? a.slice(a.indexOf('X') + 1) : args[i + 1] ?? '').toUpperCase(); if (!['GET', 'HEAD', 'OPTIONS'].includes(m)) envia = true; }
      if (a === '--request' || a.startsWith('--request=')) { const m = (a.includes('=') ? a.split('=')[1] : args[i + 1] ?? '').toUpperCase(); if (!['GET', 'HEAD', 'OPTIONS'].includes(m)) envia = true; }
      if (/^--(data|data-\w+|json|form|form-string|upload-file|config|netrc|netrc-file|cert|key|user|oauth2-bearer|proxy-user|variable|expand-\w+)(=|$)/.test(a)) envia = true;
      if (/^-[A-Za-z]*[dFTKnEu]/.test(a) && !a.startsWith('--')) envia = true;
    } else if (/^--(post-data|post-file|method|body-data|body-file|user|password|http-user|http-password|config|execute|input-file|load-cookies)(=|$)/.test(a) || /^-[A-Za-z]*[ei]/.test(a)) envia = true;
  }
  if (envia && !locales) return { ...cara(`${n} envía datos a un servicio de fuera`), sinVuelta: true };
  // «curl https://sitio/?d=$(orden)»: lo que sale de la otra orden viaja en la dirección. No se puede ver qué es.
  if (!locales && args.some((a) => a.includes(DINAMICO))) return { ...cara(`${n} manda a un servicio de fuera algo que sale de otra orden y no puedo ver`), sinVuelta: true };
  const salida = args.findIndex((a) => (n === 'curl' ? a === '-o' || a === '--output' : a === '-O' || a === '-P' || a === '--output-document' || a === '--directory-prefix'));
  return salida >= 0 && args[salida + 1] ? destino(args[salida + 1], ctx, est) : LIBRE;
}

const NPM_REGISTRO = set('publish login logout adduser token owner access unpublish deprecate dist-tag link team org profile hook star');
function paquetes(n, args, ctx, est, prof) {
  const b = banderas(args), conDir = ['--prefix', '-C', '--dir', '--cwd'];
  const corte = args.indexOf('--');
  const propios = corte < 0 ? args : args.slice(0, corte), extra = corte < 0 ? [] : args.slice(corte + 1);
  const ops = sinOpciones(propios, set('--prefix -C --dir --cwd --filter -F -w --workspace'));
  if (b.has('g') || b.has('--global') || b.has('--location')) return cara(`${n} -g: instala o cambia programas de todo el Mac`);
  if (!ops.length) return LIBRE; // «npm» solo, o «yarn» (instalar)
  const esRun = ['run', 'run-script'].includes(ops[0]);
  const nombre = esRun ? ops[1] : ops[0];
  if (nombre === undefined) return LIBRE; // «npm run» lista los guiones
  if (!esRun && !NPM_GUIONES_FIJOS.has(nombre)) {
    if (NPM_REGISTRO.has(nombre)) return { ...cara(`${n} ${nombre}: toca el registro público de paquetes`), sinVuelta: true };
    if (nombre === 'config' || nombre === 'set') return ['get', 'list', 'ls'].includes(ops[1]) ? LIBRE : cara(`${n} config: cambia la configuración de ${n}`);
    if (NPM_LIBRE.has(nombre)) return LIBRE;
    if (n === 'npm') return cara(`npm ${nombre}: orden que no conozco`);
    if (n === 'bun' && (b.has('e') || b.has('--eval'))) return cara('usa bun con código pegado');
    if (n === 'bun' && /\.(m?[jt]sx?|cjs)$/.test(nombre)) return LIBRE; // bun fichero.ts
  }
  // Un guion de package.json se lee y se clasifica: «npm run deploy» vale lo que valga lo que ejecuta.
  const iDir = propios.findIndex((a) => conDir.includes(a));
  let dir = iDir < 0 ? est.cwd : est.cwd && propios[iDir + 1] && !dinamica(propios[iDir + 1]) ? resolver(expandirVars(propios[iDir + 1], ctx, est), est.cwd, ctx.home) : null;
  const iPaq = propios.findIndex((a) => ['-w', '--workspace', '--filter', '-F'].includes(a) || /^--(workspace|filter)=/.test(a));
  if (iPaq >= 0 && dir) { // el guion es de otro paquete del repo: vale si se da su carpeta
    const v = propios[iPaq].includes('=') ? propios[iPaq].split('=')[1] : propios[iPaq + 1] ?? '';
    dir = !dinamica(v) && fs.existsSync(path.join(dir, v, 'package.json')) ? path.join(dir, v) : null;
  }
  if (!dir) return cara(`${n} ${nombre}: no sé en qué carpeta se ejecuta`);
  if (prof >= 3) return cara('guiones que llaman a guiones: demasiado anidado');
  let guiones;
  ctx.ficheros?.push(path.join(dir, 'package.json'));
  try { guiones = JSON.parse((ctx.leerFichero ?? ((f) => fs.readFileSync(f, 'utf8')))(path.join(dir, 'package.json'))).scripts ?? {}; } catch { guiones = null; }
  const cuerpos = guiones ? [`pre${nombre}`, nombre, `post${nombre}`].filter((k) => typeof guiones[k] === 'string').map((k) => guiones[k]) : [];
  if (!cuerpos.length) {
    if (!esRun && NPM_GUIONES_FIJOS.has(nombre)) return LIBRE; // «npm test» sin guion, «bun test»
    // «pnpm vitest run», «yarn wrangler deploy»: ejecuta ese programa, con sus opciones tal cual.
    if (!esRun && n !== 'npm') return orden(propios.slice(propios.indexOf(nombre)), ctx, { ...est, cwd: dir }, prof, false);
    return cara(guiones ? `${n} run ${nombre}: ese guion no existe en package.json` : `${n} run ${nombre}: no puedo leer package.json`);
  }
  const cola = extra.length ? ` ${extra.map((x) => `'${x.replaceAll("'", "'\\''")}'`).join(' ')}` : '';
  let r = LIBRE;
  for (const c of cuerpos) r = peor(r, clasificarBash(c + cola, { ...ctx, cwd: dir }, prof + 1));
  return r.nivel === 'libre' ? r : { ...r, motivo: `el guion «${nombre}» de package.json ${r.motivo}` };
}

// ---------- clasificar cualquier herramienta ----------

const EDITAN = set('Write Edit MultiEdit NotebookEdit');
// Herramientas propias de Claude Code que actúan fuera de la sesión (programan tareas, avisan, abren otras carpetas).
const INTERNAS_CARA = set('CronCreate CronDelete RemoteTrigger PushNotification EnterWorktree ExitWorktree DesignSync');

/** La acción exacta, en una sola cadena: es lo que se enseña, lo que se apunta y de lo que se saca la huella. */
export function accionDe(herramienta, entrada) {
  if (typeof entrada?.command === 'string') return entrada.command;
  const orden = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, orden(v[k])])) : v);
  return `${herramienta} ${JSON.stringify(orden(entrada ?? {}))}`;
}

/** Clasifica una llamada a herramienta. Devuelve { nivel, motivo, ruta?: fichero que va a cambiar, commit?, sinVuelta? }. */
export function clasificar(herramienta, entrada, ctx) {
  entrada ??= {};
  if (typeof entrada.command === 'string' && !herramienta.startsWith('mcp__')) return clasificarBash(entrada.command, ctx); // Bash, Monitor…
  const f = entrada.file_path ?? entrada.notebook_path ?? entrada.path;
  if (herramienta === 'Read' || herramienta === 'Grep' || herramienta === 'Glob' || herramienta === 'LS' || herramienta === 'NotebookRead') {
    if (typeof f === 'string' && esSecreto(resolver(f, ctx.cwd, ctx.home), ctx)) return { ...prohibido(`lee un fichero de claves (${path.basename(f)})`), claves: true };
    // Buscar texto en una carpeta que tiene dentro una de claves (Grep en ~/.config) las leería.
    if (herramienta === 'Grep' && typeof f === 'string') {
      const donde = plegar(resolver(f, ctx.cwd, ctx.home));
      if ([...(ctx.protegidas ?? []), ...CARPETAS_SECRETAS.map((x) => path.join(ctx.home, x))].some((x) => plegar(x).startsWith(`${donde}/`))) return { ...prohibido('busca dentro de carpetas de claves'), claves: true };
    }
    const filtro = typeof entrada.glob === 'string' ? path.basename(entrada.glob).replace(/[*?]+$/, '') : '';
    if (herramienta === 'Grep' && filtro && NOMBRE_SECRETO.test(filtro) && !NOMBRE_PLANTILLA.test(filtro)) return { ...prohibido('busca dentro de ficheros de claves'), claves: true };
    return LIBRE;
  }
  if (EDITAN.has(herramienta)) {
    if (typeof f !== 'string') return cara('cambia un fichero que no puedo saber cuál es');
    const ruta = resolver(f, ctx.cwd, ctx.home);
    return { ...destino(ruta, ctx, { cwd: ctx.cwd, vars: {} }), ruta };
  }
  if (herramienta.startsWith('mcp__')) {
    const [, conector = '', ...resto] = herramienta.split('__');
    const nombre = resto.join('__');
    // Ninguna herramienta de conector lee ficheros de claves, esté o no en la lista.
    const cadenas = (v, lista = []) => { if (typeof v === 'string') lista.push(v); else if (v && typeof v === 'object') for (const x of Object.values(v)) cadenas(x, lista); return lista; };
    for (const v of cadenas(entrada).slice(0, 300)) {
      if (v.length < 1000 && /^(~|\.{0,2}\/)/.test(v) && esSecreto(resolver(v, ctx.cwd, ctx.home), ctx)) return { ...prohibido(`el conector lee un fichero de claves (${path.basename(v)})`), claves: true };
    }
    const deConfig = Object.entries(ctx.conectores ?? {}).filter(([k, l]) => nombreConector(k) === nombreConector(conector) && Array.isArray(l)).flatMap(([, l]) => l);
    const libres = [...(Object.hasOwn(CONECTORES_DE_SERIE, nombreConector(conector)) ? CONECTORES_DE_SERIE[nombreConector(conector)] : []), ...deConfig];
    return libres.includes(nombre) ? LIBRE : { ...cara(`la herramienta «${nombre}» del conector «${conector}» no está en la lista de las que pasan solas`), sinVuelta: true };
  }
  if (INTERNAS_CARA.has(herramienta)) return cara(`la herramienta «${herramienta}» actúa fuera de esta sesión`);
  // Una herramienta que no conozco pero que trae un fichero y algo que escribir en él se trata como una edición.
  if (typeof f === 'string' && ['content', 'contents', 'new_string', 'new_source', 'edits', 'text', 'data'].some((k) => k in entrada)) {
    const ruta = resolver(f, ctx.cwd, ctx.home);
    return { ...destino(ruta, ctx, { cwd: ctx.cwd, vars: {} }), ruta };
  }
  if (['code', 'script', 'cmd'].some((k) => typeof entrada[k] === 'string')) return ciega(`la herramienta «${herramienta}» ejecuta código que no puedo leer`);
  // Resto de herramientas propias de Claude Code (listas de tareas, ayudantes y la entrega de su informe, el resultado
  // final…): sin orden, sin código y sin fichero, no tocan nada. No se listan una a una: cambian con cada versión, y
  // frenar una que no se conoce rompe la sesión (p. ej. «SubagentHandback» dejaría a los ayudantes sin poder responder).
  // Lo que haga un ayudante pasa por este mismo hook, herramienta a herramienta.
  return LIBRE;
}

/** Rutas de la config: solo textos, sin vacíos, y «~» / «~/» es tu carpeta personal. Lo que no sea texto se ignora. */
export function rutasDe(lista, home = os.homedir()) {
  if (!Array.isArray(lista)) lista = [lista];
  return lista.filter((p) => typeof p === 'string' && p.trim()).map((p) => (p === '~' || p.startsWith('~/') ? path.join(home, p.slice(1)) : p));
}

/** Rutas donde una sesión del Puente puede escribir: su carpeta, las capturas del navegador, las carpetas extra de la config y lo temporal. */
export function raicesDe({ carpeta, home = os.homedir(), extra = [] }) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const r = [carpeta, path.join(home, 'Capturas-puente'), '/tmp', '/private/tmp', os.tmpdir(), ...rutasDe(extra, home)];
  return [...new Set(r.flatMap((p) => [p, real(p)]).filter(Boolean))];
}

/** Las carpetas de escritura que no son la de trabajo ni lo temporal (para decírselo a la sesión). */
export function carpetasExtraDe(raices, carpeta) {
  const propias = new Set(['/tmp', '/private/tmp', os.tmpdir(), carpeta].flatMap((p) => { try { return [p, fs.realpathSync(p)]; } catch { return [p]; } }));
  return raices.filter((r) => !propias.has(r));
}
