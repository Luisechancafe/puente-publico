#!/usr/bin/env node
// Pone o quita el hook de bloqueo en ~/.claude/settings.json (lo llama instalar.sh).
//   node ajustar-hook.mjs <settings.json> <poner|quitar> [<orden del hook>]
// Solo toca el hook UserPromptSubmit que apunta a bloqueo-hook.mjs; lo demás de los ajustes queda igual.
import fs from 'node:fs';

export function ajustar(ajustes, modo, orden) {
  const s = structuredClone(ajustes);
  s.hooks ??= {};
  const lista = (s.hooks.UserPromptSubmit ?? []).filter((g) => !g.hooks?.some((h) => h.command?.includes('bloqueo-hook.mjs')));
  if (modo === 'poner') lista.push({ hooks: [{ type: 'command', command: orden, timeout: 10 }] });
  if (lista.length) s.hooks.UserPromptSubmit = lista; else delete s.hooks.UserPromptSubmit;
  return s;
}

if (process.argv[1] && import.meta.url === new URL(`file://${fs.realpathSync(process.argv[1])}`).href) {
  const [fichero, modo, orden] = process.argv.slice(2);
  if (!fichero || !['poner', 'quitar'].includes(modo) || (modo === 'poner' && !orden)) {
    console.error('Uso: node ajustar-hook.mjs <settings.json> <poner|quitar> [<orden del hook>]');
    process.exit(2);
  }
  const ajustes = JSON.parse(fs.readFileSync(fichero, 'utf8'));
  fs.writeFileSync(fichero, `${JSON.stringify(ajustar(ajustes, modo, orden), null, 2)}\n`);
}
