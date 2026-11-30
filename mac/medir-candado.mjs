#!/usr/bin/env node
// Mide el candado por acción contra lo que YA hicieron sesiones reales de este Mac (inventario 6.5): lee las
// conversaciones guardadas de Claude Code, pasa cada herramienta por el clasificador y cuenta cuántas habrían pasado
// solas, cuántas habrían pedido la cara y cuántas están prohibidas. Solo lee. No imprime comandos enteros (pueden
// llevar datos): solo el motivo y el nombre del programa.
//   node mac/medir-candado.mjs [carpeta de proyectos de Claude, por defecto ~/.claude/projects] [--solo-puente] [--max 400]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clasificar, raicesDe } from './candado.mjs';

const args = process.argv.slice(2);
const soloPuente = args.includes('--solo-puente');
const max = Number(args[args.indexOf('--max') + 1]) || 400;
const raiz = args.find((a) => !a.startsWith('--') && a !== String(max)) ?? path.join(os.homedir(), '.claude/projects');
const home = os.homedir();

const ficheros = fs.readdirSync(raiz).flatMap((d) => {
  try { return fs.readdirSync(path.join(raiz, d)).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(raiz, d, f)); } catch { return []; }
}).map((f) => ({ f, t: fs.statSync(f).mtimeMs })).sort((a, b) => b.t - a.t).slice(0, max);

const cuenta = { libre: 0, cara: 0, prohibido: 0 }, motivos = new Map(), porSesion = [];
let sesiones = 0;
for (const { f } of ficheros) {
  let texto;
  try { texto = fs.readFileSync(f, 'utf8'); } catch { continue; }
  if (soloPuente && !/llega por el Puente/.test(texto)) continue;
  const raices = new Map();
  const propia = { libre: 0, cara: 0, prohibido: 0 };
  for (const linea of texto.split('\n')) {
    if (!linea.includes('"tool_use"')) continue;
    let j;
    try { j = JSON.parse(linea); } catch { continue; }
    const cwd = j.cwd;
    if (j.type !== 'assistant' || typeof cwd !== 'string') continue;
    for (const c of j.message?.content ?? []) {
      if (c?.type !== 'tool_use') continue;
      if (!raices.has(cwd)) raices.set(cwd, raicesDe({ carpeta: cwd, proyecto: path.basename(cwd), home }));
      const ctx = { cwd, carpeta: cwd, raices: raices.get(cwd), home, protegidas: [], rama: null, ramaActual: () => 'puente/medida' };
      let r;
      try { r = clasificar(c.name, c.input, ctx); } catch (e) { r = { nivel: 'cara', motivo: `error del clasificador: ${e.message}` }; }
      cuenta[r.nivel]++; propia[r.nivel]++;
      if (r.nivel !== 'libre') {
        // Sin rutas ni datos: del motivo, solo las primeras palabras y sin lo que va entre paréntesis.
        const m = `${r.nivel} · ${c.name.startsWith('mcp__') ? 'conector' : c.name} · ${r.motivo.replace(/\(.*$/s, '').replace(/[«»]/g, '').replace(/\/\S+/g, '…').slice(0, 70)}`;
        motivos.set(m, (motivos.get(m) ?? 0) + 1);
      }
    }
  }
  const total = propia.libre + propia.cara + propia.prohibido;
  if (total) { sesiones++; porSesion.push(propia); }
}
const total = cuenta.libre + cuenta.cara + cuenta.prohibido;
const pct = (n) => (total ? `${((100 * n) / total).toFixed(1)} %` : '—');
console.log(`Sesiones medidas: ${sesiones} · herramientas: ${total}`);
console.log(`Pasan solas: ${cuenta.libre} (${pct(cuenta.libre)}) · pedirían la cara: ${cuenta.cara} (${pct(cuenta.cara)}) · prohibidas: ${cuenta.prohibido} (${pct(cuenta.prohibido)})`);
console.log(`Sesiones sin ninguna pregunta: ${porSesion.filter((s) => !s.cara && !s.prohibido).length} de ${sesiones}`);
console.log('\nPor qué (los 40 motivos más repetidos):');
for (const [m, n] of [...motivos].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`${String(n).padStart(6)}  ${m}`);
