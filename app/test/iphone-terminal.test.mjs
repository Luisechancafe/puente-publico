// Terminal en el iPhone: sin zoom solo al escribir, nada más ancho que la pantalla, caja que se encoge con el teclado.
// La prueba en pantalla de verdad (390 y 375 px) es herramientas/prueba-iphone-terminal.mjs; aquí, lo que se comprueba sin navegador.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const leer = (f) => readFileSync(new URL(`../publico/${f}`, import.meta.url), 'utf8');

test('el zoom del usuario no se bloquea (sin maximum-scale ni user-scalable)', () => {
  const m = /<meta name="viewport" content="([^"]*)"/.exec(leer('index.html'));
  assert.ok(m, 'hay meta viewport');
  assert.doesNotMatch(m[1], /maximum-scale|user-scalable/);
});

test('los campos de escribir tienen 16 px como mínimo y es la última regla que se aplica', () => {
  const css = leer('estilos.css');
  const reglas = [...css.matchAll(/([^{}]*\binput\b[^{}]*)\{([^}]*)\}/g)].filter((r) => /font-size|font:/.test(r[2]));
  const ultima = reglas.at(-1);
  assert.match(ultima[2], /font-size:\s*max\(16px,\s*1rem\)/, 'la última regla de letra de los campos fija 16 px');
  // ninguna regla de campo puede dar una letra menor de 16 px con más fuerza que la última
  for (const r of reglas) for (const px of r[2].matchAll(/font-size:\s*([\d.]+)(px|rem)/g)) assert.ok((px[2] === 'rem' ? px[1] * 16 : +px[1]) >= 16 || r === ultima, `letra pequeña en: ${r[1].trim()}`);
});

test('nada se sale a lo ancho: la página recorta, los flex del terminal pueden encogerse y la salida tiene su propio scroll', () => {
  const css = leer('estilos.css');
  assert.match(css, /html \{[^}]*overflow-x: hidden/);
  for (const sel of ['.term-caja', '.term-linea', '.term-mandos', '.term-acciones', '.term-teclas']) assert.match(css, new RegExp(`\\${sel}[^{]*\\{[^}]*min-width: 0`), `${sel} lleva min-width: 0`);
  assert.match(css, /\.term-salida \{[^}]*overflow: auto/);
  assert.match(css, /\.term-teclas button \{[^}]*min-width: 0/);
});
// El alto con el teclado abierto (altoConTeclado) se prueba en terminal-nuevo.test.mjs.
