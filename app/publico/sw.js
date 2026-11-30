// Service worker de Puente: la app abre aunque el Mac no conteste, con lo último que vio.
// Lo de la app (HTML, estilos, letra): de la caché, y se refresca por detrás. Lo de /api/todo: siempre del Mac; si no hay Mac, lo último guardado.
// Aprobar, contestar y cerrar avisos NUNCA van por la caché: sin Mac no se decide nada.
const VERSION = 'puente-v3';  // sube cuando cambian los ficheros de la app, para que no se quede la copia vieja
const APP = ['/', '/index.html', '/estilos.css', '/tema.js', '/app.js', '/base.js', '/ajustes.js', '/navegacion.js', '/terminal.js', '/manifest.webmanifest', '/estrella-180.png', '/estrella-512.png',
  '/fuentes/newsreader.woff2'];

self.addEventListener('install', (e) => { e.waitUntil(caches.open(VERSION).then((c) => c.addAll(APP)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname === '/api/todo') {
    e.respondWith(fetch(e.request).then((r) => {
      if (r.ok) { const copia = r.clone(); caches.open(VERSION).then((c) => c.put('/api/todo', copia)); }
      return r;
    }).catch(() => caches.match('/api/todo').then((r) => {
      if (!r) return new Response(JSON.stringify({ error: 'Sin conexión con el Mac' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
      const h = new Headers(r.headers); h.set('X-Desde-Cache', '1');
      return r.blob().then((b) => new Response(b, { status: 200, headers: h }));
    })));
    return;
  }
  if (url.pathname.startsWith('/api/')) return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((guardado) => {
    const red = fetch(e.request).then((r) => { if (r.ok) { const copia = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copia)); } return r; }).catch(() => guardado);
    return guardado || red;
  }));
});

// Avisos en el móvil (Web Push). En iPhone, sin aviso visible Apple corta el canal: siempre se enseña.
self.addEventListener('push', (e) => {
  let a = {}; try { a = e.data?.json() ?? {}; } catch {}
  e.waitUntil(self.registration.showNotification(String(a.titulo || 'Puente').slice(0, 80), { body: String(a.texto || '').slice(0, 200), icon: '/estrella-180.png', tag: 'puente', data: { abrir: /^#\/[\w\-./%]{0,200}$/.test(a.abrir) ? a.abrir : '#/hoy' } }));
});
// Un toque abre la app justo en ese sitio (si ya estaba abierta, la trae delante y le dice dónde ir).
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const ir = e.notification.data?.abrir || '#/hoy';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    const c = cs.find((x) => new URL(x.url).origin === self.location.origin);
    if (c) { c.postMessage({ ir }); return c.focus(); }
    return self.clients.openWindow(`/${ir}`);
  }));
});
