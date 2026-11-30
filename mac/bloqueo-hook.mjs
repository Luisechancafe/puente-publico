#!/usr/bin/env node
// Hook UserPromptSubmit de Claude Code: si el Puente está trabajando en esta sesión,
// no deja escribir hasta que acabe (el Puente avisa al terminar).
// Ante cualquier error deja pasar: este hook nunca debe romper una sesión normal.
import { leerBloqueo } from './puente.mjs';

let entrada = '';
process.stdin.on('data', (d) => { entrada += d; });
process.stdin.on('end', () => {
  try {
    const { session_id } = JSON.parse(entrada);
    const b = session_id && leerBloqueo(session_id);
    if (!b || b.encargo === process.env.PUENTE_ENCARGO) return; // libre, o es el propio encargo del Puente
    console.log(JSON.stringify({
      decision: 'block',
      reason: `El Puente está trabajando en esta sesión («${b.sesion}», encargo ${b.encargo}, desde ${b.desde}). ` +
        'Espera a que termine: te llegará una notificación. Tu mensaje no se ha enviado.',
    }));
  } catch { /* deja pasar */ }
});
