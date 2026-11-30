// Mira si config.json está rellena de verdad. Solo mira los campos reales (las explicaciones «_como_…» se ignoran).
// Uso: node comprobar-config.mjs [ruta/a/config.json]   (sale con 0 si está bien, con 1 si falta algo)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MARCADOR = /PEGA AQU[ÍI]|TU-SUBDOMINIO|TU-USUARIO|DIRECCION-DE|\/Users\/x(\/|$)/i;

export const conMarcador = (v) => typeof v === 'string' && MARCADOR.test(v);

/** ¿La dirección del Worker vale? https://, o http://localhost / 127.0.0.1 para pruebas. Devuelve null si vale, o el motivo. */
export function problemaDeUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return 'está vacía';
  if (conMarcador(url) || /TU-|DIRECCION-DE/i.test(url)) return 'todavía lleva el texto de ejemplo; pon la dirección de tu Worker';
  let u;
  try { u = new URL(url); } catch { return 'no es una dirección válida'; }
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return null;
  return 'tiene que empezar por https:// (la llave de este equipo no puede viajar sin cifrar)';
}

/** Lista de problemas en palabras sencillas: [{ campo, texto }]. Vacía = todo bien. */
export function problemasDeConfig(config) {
  const fallos = [];
  const falta = (campo, texto) => fallos.push({ campo, texto });
  if (!config || typeof config !== 'object') return [{ campo: 'config.json', texto: 'no se puede leer o está vacío' }];
  const relleno = (campo, que) => {
    const v = config[campo];
    if (typeof v !== 'string' || !v.trim()) falta(campo, `falta: ${que}`);
    else if (conMarcador(v)) falta(campo, `todavía lleva el texto de ejemplo: ${que}`);
  };
  relleno('equipo', 'el nombre de este Mac (el mismo que pusiste en el Worker)');
  const pu = problemaDeUrl(config.url);
  if (pu) falta('url', `la dirección de tu Worker ${pu}`);
  relleno('llave', 'la llave de este equipo');
  relleno('clave_publica', 'la clave pública del conector');
  if (config.claude != null && (typeof config.claude !== 'string' || conMarcador(config.claude))) falta('claude', 'pon la ruta real de Claude Code en este Mac (o quita el campo)');
  const proyectos = config.proyectos && typeof config.proyectos === 'object' ? Object.entries(config.proyectos) : [];
  if (!proyectos.length) falta('proyectos', 'falta al menos un proyecto con su carpeta');
  for (const [nombre, p] of proyectos) {
    const c = p?.carpeta;
    if (typeof c !== 'string' || !c.trim()) falta(`proyectos.${nombre}.carpeta`, 'falta la carpeta del proyecto');
    else if (conMarcador(c)) falta(`proyectos.${nombre}.carpeta`, 'todavía lleva la ruta de ejemplo; pon la carpeta real del proyecto');
  }
  return fallos;
}

export const textoDeProblemas = (fallos, ruta = 'config.json') =>
  `Falta rellenar ${ruta}:\n${fallos.map((f) => `  - ${f.campo}: ${f.texto}`).join('\n')}`;

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const ruta = process.argv[2] ?? path.join(process.env.PUENTE_CONFIG ?? path.join(os.homedir(), '.config', 'puente'), 'config.json');
  let config = null;
  try { config = JSON.parse(fs.readFileSync(ruta, 'utf8')); } catch {}
  const fallos = problemasDeConfig(config);
  if (fallos.length) { console.error(textoDeProblemas(fallos, ruta)); process.exit(1); }
}
