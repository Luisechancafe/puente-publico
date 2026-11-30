// La parte que se instala (PWA) y las reglas de diseño que se pueden medir: contraste, icono + palabra, sin estilos en línea.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const P = new URL('../publico/', import.meta.url);
const leer = (f) => readFileSync(new URL(f, P), 'utf8');

test('manifest instalable: nombre, inicio, standalone, la estrella en 180 y 512', () => {
  const m = JSON.parse(leer('manifest.webmanifest'));
  assert.equal(m.display, 'standalone');
  assert.equal(m.lang, 'es-ES');
  assert.equal(m.background_color, '#0E0E0F');
  assert.ok(m.start_url && m.scope && m.name && m.short_name);
  assert.deepEqual(m.icons.map((i) => i.src), ['/estrella-180.png', '/estrella-512.png']);
  for (const i of m.icons) {
    const png = readFileSync(new URL(i.src.slice(1), P));  // ancho y alto van en la cabecera del PNG
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, i.sizes, i.src);
  }
  assert.match(m.icons[1].purpose, /maskable/);
  assert.match(leer('index.html'), /rel="apple-touch-icon" href="\/estrella-180\.png"/);
  assert.match(leer('index.html'), /rel="icon" href="\/estrella-180\.png"/);
  assert.match(leer('sw.js'), /showNotification\([^\n]*icon: '\/estrella-180\.png'/);
  for (const i of m.icons) assert.match(leer('sw.js'), new RegExp(`const APP = \\[[^\\]]*'${i.src}'`), `${i.src} se guarda para abrir sin el Mac`);
});

test('imagen: una estrella arriba, ningún icono ni foto que falte, y el saludo deja el hueco libre', () => {
  const h = leer('index.html'), app = leer('app.js');
  assert.match(h, /<svg class="estrella"/);
  // Cada ruta local que pidan la página, el service worker o el código tiene que existir.
  for (const f of ['index.html', 'sw.js', 'app.js', 'ajustes.js', 'manifest.webmanifest']) {
    for (const [ruta] of leer(f).matchAll(/\/[\w\-/]+\.(?:png|webp|jpg|ico|woff2)/g)) assert.ok(existsSync(new URL(ruta.slice(1), P)), `${f} pide ${ruta}`);
  }
  assert.match(app, /class: 'cara saludo-cara vacia'/);
  assert.match(app, /estrella\?\.toggleAttribute\('hidden'/);
  assert.match(h, /<svg class="estrella"[^>]*><path d="M[\d.\s\-LlHhVvz]+"/, 'la estrella tiene dibujo');
  const css = leer('estilos.css');
  assert.match(css, /\.marca \.estrella \{[^}]*fill: var\(--acento\)/);
  assert.match(css, /\.cara\.vacia \{ background: none; box-shadow: none; \}/);
  // Las fotos del asistente anterior no vuelven, ni escritas como plantilla.
  for (const f of ['index.html', 'sw.js', 'app.js', 'ajustes.js', 'manifest.webmanifest']) assert.doesNotMatch(leer(f), /caras\/|icono-\d/, f);
  assert.ok(!existsSync(new URL('caras/', P)));
});

test('index: viewport con muesca, modo app, registra el service worker', () => {
  const h = leer('index.html');
  assert.match(h, /viewport-fit=cover/);
  assert.match(h, /apple-mobile-web-app-capable/);
  assert.match(leer('app.js'), /serviceWorker\.register\('\/sw\.js'\)/);
  assert.doesNotMatch(h, /style="/, 'la CSP no deja estilos en línea');
  assert.doesNotMatch(h, /<script>(?!<\/script>)/, 'la CSP no deja scripts en línea');
});

test('service worker: guarda la app, nunca decide sin el Mac', () => {
  const sw = leer('sw.js');
  for (const f of sw.match(/'\/[^']*'/g).map((s) => s.slice(2, -1)).filter((f) => f && !f.startsWith('api'))) assert.ok(existsSync(new URL(f, P)), f);
  assert.match(sw, /method !== 'GET'/);
});

test('estados: cada uno con icono Y palabra', () => {
  const js = leer('base.js'), html = leer('index.html');
  for (const n of ['bien', 'atento', 'mal', 'callada', 'tuyo']) assert.match(html, new RegExp(`id="i-${n}"`));
  assert.match(js, /PALABRA = \{ bien: 'Bien', atento: 'Revisar', mal: 'Falla', callada: 'Sin noticias', tuyo: 'Para ti' \}/);
  assert.match(js, /const estado = \(nivel\) => el\('span'.*svg\(ICONO\[nivel\].*PALABRA\[nivel\]/);
});

test('aprobar y contestar pasan por WebAuthn con verificación del usuario; decir que no, no', () => {
  const js = leer('app.js');
  assert.match(leer('base.js'), /userVerification: 'required'/);
  assert.match(js, /api\('\/api\/aprobar', \{ id: e\.id, asercion: await firmar/);
  assert.match(js, /api\('\/api\/responder', \{ id: d\.id, respuesta: t, reto: usado\.reto, asercion: await firmar/);
});

// Contraste WCAG medido con los colores del CSS.
const lum = (hex) => { const c = hex.match(/\w\w/g).map((x) => parseInt(x, 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
export const contraste = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const NARANJA = '#D97757';
const colores = (css) => { const bloque = (ini) => { const i = css.indexOf(ini); return css.slice(i, css.indexOf('}', i)); };
  const f = (b) => Object.fromEntries([...b.matchAll(/--(\w[\w-]*): (#[0-9A-Fa-f]{6})/g)].map((m) => [m[1], m[2]]));
  const oscuro = f(bloque(':root {')); return { oscuro, claro: { ...oscuro, ...f(bloque(':root[data-tema="claro"]')) } }; };
test('contraste: todo el texto pasa 4,5:1 sobre el fondo y sobre las tarjetas, en el tema oscuro y en el claro', () => {
  const { oscuro, claro } = colores(leer('estilos.css'));
  for (const [nombre, v] of [['oscuro', oscuro], ['claro', claro]]) {
    for (const fondo of ['fondo', 'tarjeta', 'suave']) {
      for (const t of ['texto', 'apagado', 'acento-texto', 'verde', 'rojo', 'ambar']) {
        const c = contraste(v[t], v[fondo]);
        assert.ok(c >= 4.5, `${nombre}: ${t} sobre ${fondo}: ${c.toFixed(2)}:1`);
      }
    }
    assert.ok(contraste(v['sobre-acento'], v.acento) >= 4.5, `${nombre}: texto sobre el botón naranja (${contraste(v['sobre-acento'], v.acento).toFixed(2)}:1)`);
  }
});

test('el naranja es el de Claude (#D97757) en toda la app, y el texto blanco sobre él NO llega a 4,5:1 (por eso lleva texto oscuro)', () => {
  const { oscuro, claro } = colores(leer('estilos.css'));
  assert.equal(oscuro.acento, NARANJA); assert.equal(claro.acento, NARANJA); assert.equal(oscuro['acento-texto'], NARANJA);
  assert.ok(contraste('#FFFFFF', NARANJA) < 4.5, `blanco sobre naranja: ${contraste('#FFFFFF', NARANJA).toFixed(2)}:1`);
  assert.ok(contraste(oscuro['sobre-acento'], NARANJA) >= 4.5);
  // Ningún otro naranja suelto en la app (ni en el CSS, ni en el HTML, ni en el JS).
  for (const f of ['estilos.css', 'index.html', 'app.js', 'ajustes.js', 'terminal.js', 'navegacion.js', 'tema.js']) {
    const t = leer(f);
    assert.doesNotMatch(t, /#E8794A|#F2762E|#B4441A|232, 121, 74/i, `${f}: queda un naranja viejo`);
  }
});

test('tema: oscuro por defecto, se pone antes de pintar y la CSP no necesita scripts en línea', () => {
  assert.match(leer('index.html'), /<script src="\/tema\.js"><\/script>\s*<link rel="stylesheet"/);
  assert.match(leer('tema.js'), /\?\? |getItem\('puente-tema'\)/);
  assert.match(leer('ajustes.js'), /localStorage\.getItem\('puente-tema'\) \?\? 'oscuro'/);
});

test('menos movimiento: la tira de recargar y las animaciones lo respetan', () => {
  assert.match(leer('app.js'), /reducido\(\)/);
  assert.match(leer('estilos.css'), /prefers-reduced-motion: reduce\) \{ \.tira\.girando/);
});

test('navegación: la barra tiene Pendientes, Terminal, Avisos y Más; cada sección de «Más» tiene su pantalla; «Hoy» ya no es una pestaña', async () => {
  const nav = leer('navegacion.js'), app = leer('app.js'), html = leer('index.html');
  assert.match(html, /id="barra"/);
  assert.doesNotMatch(html, /data-pestana="hoy"|>Hoy</);
  assert.match(nav, /BARRA_INICIAL = \['pendientes', 'terminal', 'avisos'\]/);
  const claves = [...nav.matchAll(/^  (\w+): \{ ruta: 's\/(\w+)'/gm)].map((m) => m[1]);
  assert.deepEqual(claves, ['encargos']);
  for (const k of claves) assert.match(app, new RegExp(`'${k}'|\\b${k}: \\{ titulo`), `la sección «${k}» no tiene pantalla`);
  for (const k of claves) assert.match(html, new RegExp(`id="i-${k}"`), `falta el icono de «${k}»`);
  assert.match(nav, /localStorage\.getItem\(CLAVE\)[\s\S]*catch/, 'la barra se lee con try/catch');
  assert.match(nav, /try \{ localStorage\.setItem\(CLAVE/, 'y se guarda con try/catch');
});

// El nombre del asistente original no puede aparecer en ningún texto de la app (se arma por partes para que ni esta prueba lo lleve escrito).
const PROHIBIDO = ['Dan', 'te'].join('');
test(`«${PROHIBIDO}» no aparece en ningún texto que vea la persona (la app ni los avisos)`, () => {
  for (const f of ['index.html', 'app.js', 'ajustes.js', 'terminal.js', 'navegacion.js', 'base.js']) {
    const t = leer(f).split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n').replace(/\/\/ .*$/gm, '');
    assert.doesNotMatch(t, new RegExp(`\\b${PROHIBIDO}\\b`, 'i'), `${f}: dice «${PROHIBIDO}»`);
  }
});
