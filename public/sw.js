// Service worker de Crecimiento Futuro: hace la página instalable como app.
// - Archivos estáticos (estilos, scripts, logo e íconos): desde caché,
//   refrescados en segundo plano.
// - Páginas (la lista de clientes de la cartera, etc.): primero la red; la
//   última copia vista se guarda para que la app ABRA sin conexión y el
//   asesor pueda seguir registrando. Los pagos y marcas que registra sin
//   conexión se guardan en el celular y se envían solos al volver el
//   internet (ver «Modo sin conexión» en app.js); nada se aplica en el
//   servidor hasta que llega la sincronización.
// - Notificaciones push: muestra los avisos que manda el servidor (cierre
//   del día y recordatorio de cobranza) y al tocarlos abre la página.
const CACHE = 'crecimientofuturo-estaticos-v21';
const PAGINAS = 'crecimientofuturo-paginas-v21';
const ESTATICOS = [
  '/style.css',
  '/app.js',
  '/logo.png',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-180.png',
  '/icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  // Cada estático se cachea por separado: con addAll, si UN archivo falla
  // (red inestable en el celular del asesor), la instalación ENTERA del
  // service worker falla y Chrome nunca ofrece «Instalar app». Aquí un
  // fallo individual no impide que el worker se instale y se active.
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.allSettled(ESTATICOS.map((url) => cache.add(url))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== PAGINAS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Páginas: red primero y copia guardada como respaldo sin conexión.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const copia = res.clone();
            caches.open(PAGINAS).then((cache) => cache.put(event.request, copia));
          }
          return res;
        })
        .catch(async () => {
          const cache = await caches.open(PAGINAS);
          const guardada = await cache.match(event.request);
          return guardada || cache.match('/');
        })
    );
    return;
  }

  if (event.request.method !== 'GET') return;
  if (!ESTATICOS.includes(url.pathname)) return; // Todo lo demás va directo a la red.
  // Estáticos: responder desde caché y refrescar en segundo plano.
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(event.request);
      const network = fetch(event.request)
        .then((res) => { if (res.ok) cache.put(event.request, res.clone()); return res; })
        .catch(() => cached);
      return cached || network;
    })
  );
});

// ---------- Notificaciones push ----------
self.addEventListener('push', (event) => {
  let datos = { title: 'Crecimiento Futuro', body: '', url: '/' };
  if (event.data) {
    try { datos = Object.assign(datos, event.data.json()); }
    catch (e) { datos.body = event.data.text(); }
  }
  event.waitUntil(self.registration.showNotification(datos.title, {
    body: datos.body,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: datos.url || '/' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const destino = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ventanas) => {
      for (const v of ventanas) {
        if ('focus' in v) { if ('navigate' in v) v.navigate(destino); return v.focus(); }
      }
      return self.clients.openWindow(destino);
    })
  );
});
