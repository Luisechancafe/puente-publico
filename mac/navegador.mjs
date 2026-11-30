// Navegador propio por sesión (2.6): si el proyecto usa Playwright MCP, cada sesión recibe su propio perfil
// (--user-data-dir) y su propia carpeta de salida (--output-dir), para que dos sesiones no se pisen ni compartan cookies.
// No toca otras configuraciones. Si algo falla, devuelve la original.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const slug = (t) => String(t).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sesion';
const esPlaywright = (s) => /playwright/i.test([s?.command, ...(s?.args ?? [])].join(' '));
const SIN = new Set(['--isolated', '--user-data-dir', '--output-dir', '--storage-state']); // lo que se sustituye

// Quita de args esas opciones (y su valor, tanto «--x v» como «--x=v»).
export function sinOpciones(args = []) {
  const sal = [];
  for (let i = 0; i < args.length; i++) {
    const nombre = String(args[i]).split('=')[0];
    if (SIN.has(nombre)) { if (!String(args[i]).includes('=') && SIN.has(args[i]) && args[i] !== '--isolated') i++; continue; }
    sal.push(args[i]);
  }
  return sal;
}

// mcp: ruta de un .json de configuración (o el JSON mismo). Devuelve la ruta a usar (la misma, o una copia aislada).
export function configAislada(mcp, { sesion, proyecto, dirEstado, dirCapturas = path.join(os.homedir(), 'Capturas-puente') }) {
  try {
    const texto = String(mcp).trim().startsWith('{') ? String(mcp) : fs.readFileSync(mcp, 'utf8');
    const conf = JSON.parse(texto);
    const servidores = conf.mcpServers ?? {};
    if (!Object.values(servidores).some(esPlaywright)) return mcp;
    const clave = `${slug(sesion)}-${createHash('sha256').update(String(sesion)).digest('hex').slice(0, 6)}`;
    const perfil = path.join(dirEstado, 'navegadores', clave);
    const salida = path.join(dirCapturas, slug(proyecto || 'otros'), slug(sesion));
    fs.mkdirSync(perfil, { recursive: true, mode: 0o700 });
    fs.mkdirSync(salida, { recursive: true });
    for (const s of Object.values(servidores)) {
      if (esPlaywright(s)) s.args = [...sinOpciones(s.args), '--user-data-dir', perfil, '--output-dir', salida];
    }
    const dir = path.join(dirEstado, 'mcp');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const destino = path.join(dir, `${clave}-${createHash('sha256').update(texto).digest('hex').slice(0, 6)}.json`);
    fs.writeFileSync(destino, JSON.stringify(conf, null, 2), { mode: 0o600 }); // puede llevar claves: solo para el dueño
    return destino;
  } catch { return mcp; }
}
