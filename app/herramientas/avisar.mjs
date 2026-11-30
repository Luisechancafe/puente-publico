#!/usr/bin/env node
// Manda un aviso a todos los móviles y Mac apuntados en Puente. Para otros procesos del Mac (el vigilante, el aviso final de una sesión).
//   node herramientas/avisar.mjs "Título" "Texto" [#/ruta]      (ruta: dónde abre el toque; por defecto #/hoy)
// Primero se lo pide a la app (POST /api/avisar en 127.0.0.1, con el secreto de <centro>/app/avisar.secreto, permisos 600): así solo la app escribe push.json.
// Si la app no está en marcha, lo manda desde aquí con las claves de <centro>/app/push.json (PUENTE_APP_DIR o ~/.puente-app).
// Puerto de la app: PUENTE_APP_PUERTO, o 8790.
import { homedir } from 'node:os';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Push, secretoAvisar } from '../lib/push.mjs';

export async function avisar(centro, titulo, texto, ruta, { puerto = process.env.PUENTE_APP_PUERTO ?? 8790 } = {}) {
  if (puerto) try {
    const r = await fetch(`http://127.0.0.1:${puerto}/api/avisar`, { method: 'POST', signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json', 'X-Puente-Secreto': secretoAvisar(centro) }, body: JSON.stringify({ titulo, texto, ruta }) });
    if (r.ok) return await r.json();
  } catch { /* la app no está: se manda desde aquí */ }
  return new Push(join(centro, 'app', 'push.json')).avisar({ titulo, texto, ruta });
}
if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const [titulo, texto = '', ruta] = process.argv.slice(2);
  if (!titulo) { console.error('Uso: avisar.mjs "Título" "Texto" [#/ruta]'); process.exit(2); }
  const r = await avisar(process.env.PUENTE_APP_DIR ?? join(homedir(), '.puente-app'), titulo, texto, ruta);
  console.log(`Avisos enviados: ${r.enviados}${r.fallidos ? ` · sin llegar: ${r.fallidos}` : ''}`);
  process.exit(r.enviados || !r.fallidos ? 0 : 1);
}
