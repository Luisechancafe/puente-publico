#!/usr/bin/env node
// Lista las llaves de Face ID / Touch ID de la app: fecha de alta, persona, dirección donde se creó e id. Solo lee, no cambia nada.
//   node herramientas/ver-llaves.mjs        (lee PUENTE_APP_DIR o ~/.puente-app, fichero app/llaves.json)
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const centro = process.env.PUENTE_APP_DIR ?? join(homedir(), '.puente-app');
const fichero = join(centro, 'app', 'llaves.json');
let llaves;
try { llaves = JSON.parse(readFileSync(fichero, 'utf8')).llaves ?? []; } catch {
  console.error(`No hay llaves todavía (o no se puede leer ${fichero}). Activa Face ID en la app primero.`);
  process.exit(1);
}
if (!llaves.length) console.log('No hay ninguna llave.');
for (const l of llaves) console.log([l.alta ?? '?', l.persona ?? '-', l.rpId ?? '?', l.id].join('\t'));
