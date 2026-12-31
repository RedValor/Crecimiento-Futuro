// Service worker de Crecimiento Futuro: hace la página instalable como app.
// - Archivos estáticos (estilos, scripts, logo e íconos): desde caché,
//   refrescados en segundo plano.
// - Páginas (la lista de clientes de la cartera, etc.): primero la red; la
//   última copia vista se guarda para que la app ABRA sin conexión y el
//   asesor pueda seguir registrando. Los pagos y marcas que registra sin
//   conexión se guardan en el celular y se envían solos al volver el
//   internet (ver «Modo sin conexión» en app.js); nada se aplica en el
//   servidor hasta que llega la sincronización.
// - Si el servidor responde con ERROR (p. ej. el 502 que Render muestra
//   mientras el servicio se reinicia tras un despliegue), la navegación
//   sirve la COPIA GUARDADA de la página, no la pantalla de error del
//   servidor: para el asesor la app sigue abriendo normal y cualquier
//   registro que haga queda en la cola sin conexión del celular. Y si
//   no hubiera ninguna copia guardada, se sirve una pantalla propia de
//   «sin conexión» de la app, nunca la página gris del navegador.
// - Notificaciones push: muestra los avisos que manda el servidor (cierre
//   del día y recordatorio de cobranza) y al tocarlos abre la página.
const CACHE = 'crecimientofuturo-estaticos-v100';
const PAGINAS = 'crecimientofuturo-paginas-v100';
// Último recurso cuando no hay red ni ninguna página guardada: una
// pantalla propia y breve de la app (con su logo y el aviso de que los
// registros del celular se envían solos al volver el internet), en vez
// de la página de error del navegador.
const PAGINA_SIN_CONEXION = `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Crecimiento Futuro — Sin conexión</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #f3f4f6; color: #333; display: flex; min-height: 100vh; align-items: center; justify-content: center; }
  .caja { background: #fff; border-radius: 16px; padding: 28px 24px; margin: 16px; max-width: 420px; text-align: center; box-shadow: 0 4px 24px rgba(0,0,0,.08); }
  img { width: 120px; height: auto; }
  h1 { font-size: 1.25rem; color: #571222; margin: 14px 0 8px; }
  p { line-height: 1.45; margin: 8px 0; }
  button { margin-top: 14px; background: #7a1e2c; color: #fff; border: 0; border-radius: 10px; padding: 12px 22px; font-size: 1rem; font-weight: 700; cursor: pointer; }
</style></head><body>
<div class="caja">
  <img src="/logo.png" alt="Crecimiento Futuro">
  <h1>📴 Sin conexión por el momento</h1>
  <p>La app no pudo comunicarse con el servidor. Si registraste algo y quedó guardado en tu celular, <b>se enviará solo</b> cuando vuelva el internet.</p>
  <p>Espera unos segundos y vuelve a intentarlo.</p>
  <button onclick="location.reload()">Reintentar</button>
</div>
</body></html>`;
const ESTATICOS = [
  '/style.css',
  '/app.js',
  '/logo.png',
  '/logo-blanco.png',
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
  // La copia también se sirve cuando el servidor responde con error
  // (4xx/5xx, como el 502 del reinicio tras un despliegue): esa pantalla
  // de error NUNCA llega al asesor si hay una copia guardada.
  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(PAGINAS);
      try {
        const res = await fetch(event.request);
        if (res.ok) {
          cache.put(event.request, res.clone());
          return res;
        }
        const guardada = (await cache.match(event.request)) || (await cache.match('/'));
        return guardada || res;
      } catch (e) {
        const guardada = (await cache.match(event.request)) || (await cache.match('/'));
        if (guardada) return guardada;
        return new Response(PAGINA_SIN_CONEXION, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
    })());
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
  // Al tocar un aviso se abre LA CARTERA de ese aviso (la url la pone el
  // servidor según la cartera del asesor). La dirección va absoluta y la
  // navegación se espera: con la dirección relativa y sin esperar, en
  // iPhone el toque abría la app pero se quedaba en la pantalla anterior
  // en vez de cambiar a la cartera (Víctor, 2026-12-26).
  const ruta = (event.notification.data && event.notification.data.url) || '/';
  const destino = new URL(ruta, self.location.origin).href;
  event.waitUntil((async () => {
    const ventanas = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const v of ventanas) {
      if (v.url === destino && 'focus' in v) return v.focus();
    }
    for (const v of ventanas) {
      if ('focus' in v) {
        if ('navigate' in v) {
          try { await v.navigate(destino); return v.focus(); }
          catch (e) { /* si no deja navegar, se abre ventana nueva abajo */ }
        } else {
          return v.focus();
        }
      }
    }
    return self.clients.openWindow(destino);
  })());
});
