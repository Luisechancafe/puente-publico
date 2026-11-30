// Reglas fijas que se comprueban solas al acabar cada encargo (2.3). Si falta algo, no se da por «hecho del todo»:
// se añade a «puntos» como no hecho y sale como «falta X» (la línea `falta` y el título de la notificación, que ya existían).
import fs from 'node:fs';
import path from 'node:path';

const pideInforme = (e) => /\binforme\b/i.test(`${e.texto ?? ''}\n${e.contexto ?? ''}`);

// Carpeta de informes del proyecto: <raíz>/<proyecto>/informes (sin distinguir mayúsculas). La raíz es «carpeta_informes»
// de la config. null si no hay raíz o no se puede saber dónde está.
export function carpetaInformes(proyecto, raiz) {
  if (!raiz || !proyecto) return null;
  try {
    const dir = fs.readdirSync(raiz).find((d) => d.toLowerCase() === String(proyecto).toLowerCase());
    return dir ? path.join(raiz, dir, 'informes') : null;
  } catch { return null; }
}

const hayNuevo = (dir, desde) => {
  try { return fs.readdirSync(dir).some((f) => !f.startsWith('.') && fs.statSync(path.join(dir, f)).mtimeMs >= desde); } catch { return false; }
};

// Reglas opcionales de la config («reglas_cierre» en config.json). Todas apagadas por defecto: solo cuenta lo que sea `true`.
//   handoff: exigir HANDOFF.md tocado si cambia código · notion: exigir usar Notion si la sesión lo tenía
//   revision_ayudantes: pedir a la sesión que revise su trabajo con ayudantes antes de darlo por hecho
export const reglasDe = (config) => {
  const r = config?.reglas_cierre && typeof config.reglas_cierre === 'object' ? config.reglas_cierre : {};
  return { handoff: r.handoff === true, notion: r.notion === true, revision_ayudantes: r.revision_ayudantes === true };
};

// Devuelve las faltas: [{ pedido, nota }]. Lo que no se puede comprobar (sin carpeta_informes) ni lo que esté apagado cuenta como falta.
//  e: encargo · desde: ms de inicio · proyecto: nombre del proyecto · archivos: lo que cambió la rama (archivosGit)
//  tuvoNotion: la sesión tenía herramienta de Notion · usoNotion: llamó a alguna · reglas: ver reglasDe
export function faltasDeCierre({ e, desde, proyecto, archivos = [], tuvoNotion = false, usoNotion = false, raizInformes, reglas = {} }) {
  const faltas = [];
  if (e.solo_lectura === true) return faltas; // no puede escribir nada: no se le exige
  if (pideInforme(e)) {
    const dir = carpetaInformes(proyecto, raizInformes);
    if (dir && !hayNuevo(dir, desde)) faltas.push({ pedido: 'Informe en la carpeta de informes del proyecto', nota: 'el encargo pedía informe y no hay ninguno nuevo' });
  }
  const codigo = archivos.filter((f) => !/\.(md|txt)$/i.test(f) && !/^(docs|plantillas)\//i.test(f));
  if (reglas.handoff === true && codigo.length && !archivos.some((f) => path.basename(f).toUpperCase() === 'HANDOFF.MD')) {
    faltas.push({ pedido: 'HANDOFF.md al día en la rama', nota: `cambió código (${codigo.length} archivos) y HANDOFF.md no está tocado` });
  }
  if (reglas.notion === true && tuvoNotion && !usoNotion) faltas.push({ pedido: 'Tablero de Notion al día', nota: 'la sesión tenía Notion y no lo usó' });
  return faltas;
}

// Suma las faltas al resultado ya leído (leerResultado): mismo formato que los puntos sin hacer del propio Claude.
export function conFaltas(r, faltas) {
  if (!faltas.length) return r;
  const lista = faltas.map((x) => `${x.pedido} (${x.nota})`).join('; ');
  const puntos = (r.puntos ?? 0) + faltas.length;
  const faltan = (r.faltan ?? 0) + faltas.length;
  const sinAviso = r.resumen.replace(/^⚠️ Falta [^\n]*\n\n/, '');
  return { ...r, puntos, faltan, resumen: `⚠️ Falta ${faltan} de ${puntos}: ${lista}${r.faltan ? ` · y lo que ya decía la sesión` : ''}\n\n${sinAviso}`.slice(0, 20000) };
}

// ¿Alguno de los ficheros de configuración MCP del proyecto nombra a Notion?
export function tieneNotion(mcp = []) {
  return mcp.some((m) => { try { return /notion/i.test(String(m).trim().startsWith('{') ? m : fs.readFileSync(m, 'utf8')); } catch { return false; } });
}

// Solo si «revision_ayudantes» está encendida: en encargos que cambian código, la sesión revisa su trabajo antes de darlo por hecho.
export const reglasCodigo = (reglas = {}) => reglas.revision_ayudantes !== true ? '' : `Si este encargo cambia código, antes de dar nada por hecho:
1. Mira lo hecho dos veces con ojos distintos, con los ayudantes de revisión que haya en .claude/agents (si no hay, hazlo tú): su única misión es tumbar el resultado (casos raros, seguridad, datos, lo que se rompe). Arregla lo que encuentren o apúntalo.
2. Pasa a un revisor que solo vea el encargo y el cambio (git diff), nunca tu razonamiento. Puntúa de 0 a 10: cumple lo pedido, funciona y está probado, seguridad y datos, textos sencillos para el usuario, tamaño y claridad, no rompe lo que había. Pasa si ningún criterio baja de 7 y la media es 8 o más.
3. Si no pasa, arregla lo señalado y vuelve a pasarlo (máximo 3 vueltas). Si tras 3 sigue sin pasar, termina en «duda» con las notas.
4. Solo si cambiaste código: en «puntos» incluye «Revisión aprobada» (hecho: true solo si pasó) con las notas en «nota». Si no cambiaste código (un texto, un informe), no pongas ese punto.`;
