// Service worker de Nepsus AI: deja pasar todas las peticiones a la red.
// No guarda nada en caché, así la app siempre carga la versión más reciente.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request));
});
