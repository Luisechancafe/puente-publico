// Direcciones: la llave de la app solo viaja a una dirección tuya de verdad, y los orígenes de la app tienen forma de dirección.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { origenValido, urlValida } from '../lib/puente.mjs';

test('urlValida: https o localhost, sin ruta', () => {
  assert.equal(urlValida('https://puente.ejemplo.workers.dev/'), 'https://puente.ejemplo.workers.dev');
  assert.equal(urlValida('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  for (const mal of ['', undefined, 'http://ejemplo.com', 'https://x.workers.dev/mcp', 'ftp://x.dev']) assert.equal(urlValida(mal), '', String(mal));
});

test('urlValida: los textos de relleno del ejemplo no valen (la llave no viaja a un sitio ajeno)', () => {
  for (const mal of ['https://puente.TU-SUBDOMINIO.workers.dev', 'https://puente.tu-subdominio.workers.dev', 'https://DIRECCION-DE-TU-PUENTE',
    'https://direccion-de-tu-puente', 'https://tu-puente.workers.dev', 'https://TU-NOMBRE.dev']) assert.equal(urlValida(mal), '', mal);
});

test('origenValido: http(s)://host[:puerto] sin ruta', () => {
  for (const bien of ['https://mi-mac.red.ts.net:8443', 'http://localhost:8790', 'https://mac.local']) assert.equal(origenValido(bien), true, bien);
  for (const mal of ['mi-mac', '', undefined, 'https://mi-mac/x', 'https://mi-mac:8443/', 'ssh://mac', 'https://']) assert.equal(origenValido(mal), false, String(mal));
});
