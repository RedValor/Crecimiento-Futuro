'use strict';
const express = require('express');
const path = require('path');
const crypto = require('node:crypto');
const db = require('./db');
const auth = require('./auth');
const stats = require('./stats');
const pdfs = require('./pdf');
const push = require('./push');
const {
  fmtMoney, parsePesosToCents, fmtCuotas, todayKey,
  fmtFechaCorta, fmtFechaLarga, fmtHora, fmtFechaHora, addDaysKey, esc, waLink, creditoDesdeMonto, ajustarMontoCerrado, metodoPagoLabel, desglosePago, metodoPagoTexto, normalizarTexto,
  TIPOS_CREDITO, tipoCredito, carteraTiposCompletos, tiposVentaDe, carteraSelectorTasaSemanal, factorSemanalElegible, tipoDe, factorDe, totalPagosDe, diaPagoNombre, diasPagoLabel, marcaDiasPago, etiquetaCredito, tocaPagar,
  atrasoPagos, nivelAtraso, fmtAtrasoPesos, primerDiaPago,
} = require('./util');

const app = express();
app.use(express.urlencoded({ extended: true, limit: '3mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));
// El manifiesto también se sirve como /manifest.json: algunas versiones
// de Chrome/Android y herramientas de instalación buscan esa ruta y un
// 404 ahí puede impedir que se ofrezca «Instalar app».
app.get('/manifest.json', (req, res) => {
  res.type('application/manifest+json');
  res.sendFile(path.join(__dirname, '..', 'public', 'manifest.webmanifest'));
});
app.use(auth.attachUser);

// ---------- CSRF sencillo (token derivado de la sesión) ----------
function csrfToken(req) {
  const raw = (req.sessionCookie || '').split('.')[0] || 'anon';
  return crypto.createHmac('sha256', 'csrf-crecimiento-futuro').update(raw).digest('hex').slice(0, 32);
}
function csrfField(req) {
  return `<input type="hidden" name="_csrf" value="${csrfToken(req)}">`;
}
app.use((req, res, next) => {
  if (req.method === 'POST' && req.path !== '/login') {
    if (!req.user) return res.redirect('/login');
    if (req.body._csrf !== csrfToken(req)) return res.status(403).send(auth.forbiddenPage());
  }
  next();
});

// ---------- Coordinador: supervisión + registro de pagos ----------
// El rol «coordinador» supervisa: ve todas las carteras, el panel con
// totales y la bitácora. Desde el 2026-12-07 (Víctor: Arturo cubre la
// cartera de Daniel y debe capturar sus pagos) TAMBIÉN puede registrar
// pagos en cualquier cartera, con su propia cuenta y quedando como
// autor del pago. Todo lo demás sigue cerrado: cualquier POST que no
// sea de su propia sesión (salir, su contraseña, sus notificaciones),
// el registro de un pago o la sincronización sin conexión se rechaza
// con 403 aquí, en un solo lugar, para que ninguna otra ruta de
// operación (marcas, adelantos, movimientos, cajas, altas, ediciones,
// condonaciones…) quede abierta por descuido. La sincronización además
// se limita por dentro a operaciones de pago (ver /sync-offline). Las
// rutas de administración ya exigen rol admin además.
app.use((req, res, next) => {
  if (req.method === 'POST' && req.user && req.user.role === 'coordinador') {
    const permitidas = ['/logout', '/cambiar-clave', '/push/suscribir', '/push/desuscribir', '/sync-offline'];
    const esPago = /^\/cliente\/\d+\/pago$/.test(req.path);
    // Editar un pago también se le permite: la ruta misma verifica que
    // sea un pago registrado por él (Víctor, 2026-12-08).
    const esEditarPago = /^\/pago\/\d+\/editar$/.test(req.path);
    if (!permitidas.includes(req.path) && !esPago && !esEditarPago) {
      const esJson = req.path.startsWith('/api/') || String(req.headers['content-type'] || '').includes('json');
      if (esJson) return res.status(403).json({ error: 'El coordinador solo puede registrar pagos: no puede registrar otras operaciones.' });
      return res.status(403).send(auth.forbiddenPage());
    }
  }
  next();
});

// ---------- Layout ----------
// Etiquetas para que la página se pueda instalar como app (PWA) en el
// celular: manifiesto, color del tema e íconos para Android y iPhone.
const PWA_HEAD = `
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#571222">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Crecimiento Futuro">
<link rel="apple-touch-icon" href="/icons/icon-180.png">
<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">
<script>
// Registro del service worker desde la PRIMERA página que abre el asesor
// (incluida la de inicio de sesión): así la app ya es instalable cuando
// entra, sin depender de que cargue completo el app.js de las pantallas
// internas. Es el mismo registro que hace app.js; repetirlo es inocuo.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(function () {});
}
</script>`;

// ---------- Menú lateral (se abre al tocar el logo de Crecimiento Futuro) ----------
// Muestra el resumen del día de la cartera en pantalla (cuando la ruta lo
// prepara en req.drawerData) y los accesos principales. El saldo total por
// recaudar YA NO va en el menú para nadie (Víctor, 2026-12-02): vive en la
// página «Resumen del día», solo para la cuenta maestra. La mora sí va en
// el menú, pero SOLO con su porcentaje (el detalle completo también está
// en el Resumen del día).
function drawerHtml(req) {
  const user = req.user;
  if (!user) return '';
  const d = req.drawerData || null;
  const carteras = auth.accessiblePortfolios(user);
  const opciones = carteras.map(p => `<option value="${p.id}"${d && d.portfolio.id === p.id ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
  let seccion = '';
  if (d) {
    const s = d.s;
    // El total del menú es el saldo de caja del cuadre: incluye los
    // movimientos capturados a mano, igual que la página de Movimientos.
    const cuadre = cuadreCaja(d.portfolio.id, s.dayKey, s);
    // Control de apertura y cierre de la caja (Víctor, 2026-12-02): la
    // caja la abre y la cierra SOLO la cuenta maestra, así que aquí se
    // muestra cuándo abrió la caja del día en pantalla y cuándo se
    // cerró, y quién hizo cada cosa (fecha y hora siempre: la caja puede
    // ser de un día calendario anterior). Sin caja ese día: si hubo corte
    // sin caja (días anteriores a las cajas) la apertura va «sin
    // registro»; si ni caja ni corte, la caja está cerrada sin apertura.
    const aperturaTxt = s.apertura
      ? `${fmtFechaHora(s.apertura.opened_at)}${s.apertura.usuario ? ` · ${esc(s.apertura.usuario)}` : ''}`
      : (s.cierre ? 'sin registro' : 'Caja cerrada · sin apertura registrada');
    const cierreTxt = s.cierre
      ? `${fmtFechaHora(s.cierre.closed_at)}${s.cierre.usuario ? ` · ${esc(s.cierre.usuario)}` : ''}`
      : (s.apertura ? 'Día abierto · aún sin cierre' : 'Caja cerrada · aún sin cierre');
    const estadoDrawer = s.cerrado ? 'Día cerrado ✔'
      : (s.caja && s.caja.day_key === s.dayKey) ? 'Día abierto' : 'Caja cerrada';
    seccion = `
    <div class="drawer-sec">
      <label class="drawer-label">CARTERA
        <select id="drawer-cartera">${opciones}</select>
      </label>
      <div class="drawer-rows">
        <div class="drow"><span>Clientes</span><b data-drow="clientes">${s.conteos.activos}</b></div>
        <div class="drow"><span>Pagos hoy</span><b data-drow="pagaron">${s.conteos.pagaron}</b></div>
        <div class="drow"><span>No pagos</span><b data-drow="nopagos">${s.conteos.noDieronPago}</b></div>
        <div class="drow"><span>Sin registrar</span><b data-drow="sinregistrar">${s.conteos.sinRegistrar}</b></div>
        <div class="drow"><span>Esperado hoy</span><b data-drow="esperado">${fmtMoney(s.esperado)}</b></div>
        <a class="drow drow-link${s.moraSaldoCents ? ' mora' : ''}" href="/cartera/${d.portfolio.id}/mora"><span>Mora de la cartera</span><b data-drow="mora">${s.moraSaldoCents ? `${s.pctMoraSaldo.toFixed(1)}%` : '0%'} ›</b></a>
      </div>
      <div class="drawer-dinero">
        <span class="drawer-label">DINERO DEL DÍA</span>
        <div class="dband entra"><span class="dband-ico">💵</span><span class="dband-txt">+ Recaudo del día</span><b data-dinero="recaudado" data-current-cents="${s.recaudado}">${fmtMoney(s.recaudado)}</b></div>
        <div class="dband det"><span class="dband-ico">💵</span><span class="dband-txt">En efectivo</span><b data-dinero="efectivo" data-current-cents="${s.recaudadoEfectivo}">${fmtMoney(s.recaudadoEfectivo)}</b></div>
        <div class="dband det"><span class="dband-ico">🏦</span><span class="dband-txt">Por transferencia</span><b data-dinero="transferencia" data-current-cents="${s.recaudadoTransferencia}">${fmtMoney(s.recaudadoTransferencia)}</b></div>
        <div class="dband sale"><span class="dband-ico">💸</span><span class="dband-txt">− Desembolsado hoy</span><b data-dinero="desembolsado" data-current-cents="${s.desembolsado}">${fmtMoney(s.desembolsado)}</b></div>
        <span class="drawer-label drawer-sub">MOVIMIENTOS</span>
        <div class="dband entra"><span class="dband-ico">📈</span><span class="dband-txt">+ Ingresos</span><b data-dinero="ingman" data-current-cents="${cuadre.ingMan}">${fmtMoney(cuadre.ingMan)}</b></div>
        <div class="dband sale"><span class="dband-ico">📉</span><span class="dband-txt">− Egresos</span><b data-dinero="egrman" data-current-cents="${cuadre.egrMan}">${fmtMoney(cuadre.egrMan)}</b></div>
        <div class="dmov-list" data-mov-lista>${movManualesListaHtml(cuadre)}</div>
        ${s.condonaciones.length ? `<div class="dband det"><span class="dband-ico">💙</span><span class="dband-txt">Deudas condonadas</span><b>${s.condonaciones.length} · ${fmtMoney(s.condonadoCents)}</b></div>` : ''}
        <div class="dband total${cuadre.saldo < 0 ? ' neg' : ''}"><span class="dband-ico">💰</span><span class="dband-txt">Saldo de caja</span><b data-dinero="saldo" data-current-cents="${cuadre.saldo}">${fmtMoney(cuadre.saldo)}</b></div>
      </div>
      <div class="drawer-avance" data-progress data-recaudado-cents="${s.recaudado}" data-esperado-cents="${s.esperado}" data-cerrado="${s.cerrado ? 1 : 0}">
        <div class="progress mini drawer-progress"><div class="fill" data-fill style="width:${s.esperado > 0 ? Math.min(100, (s.recaudado / s.esperado) * 100).toFixed(0) : 0}%"></div></div>
        <p class="muted">Avance del día: <b data-pct>${s.pctCobrado.toFixed(0)}%</b> · ${estadoDrawer}</p>
      </div>
      <div class="drawer-rows drawer-horas">
        <div class="drow"><span>🟢 Apertura</span><b>${aperturaTxt}</b></div>
        <div class="drow"><span>🔴 Cierre</span><b>${cierreTxt}</b></div>
      </div>
    </div>`;
  } else if (carteras.length) {
    seccion = `
    <div class="drawer-sec">
      <label class="drawer-label">IR A UNA CARTERA
        <select id="drawer-cartera"><option value="">Elige una cartera…</option>${opciones}</select>
      </label>
    </div>`;
  }
  return `
  <div class="drawer-overlay" id="drawer-overlay" hidden></div>
  <aside class="drawer" id="drawer" aria-hidden="true">
    <div class="drawer-head">
      <img src="/logo-horizontal-sin-fondo.png" alt="Crecimiento Futuro" class="drawer-logo-h">
      <div class="drawer-title"><b>${esc(user.display_name)}</b><span>${esc(user.display_name)} · ${user.role === 'admin' ? 'Cuenta maestra' : user.role === 'coordinador' ? 'Coordinador' : 'Asesor'}</span></div>
      <button type="button" class="drawer-close" id="drawer-close" aria-label="Cerrar menú">✕</button>
    </div>
    ${seccion}
    <nav class="drawer-nav">
      <a href="/carteras">Carteras</a>
      ${d ? `<span class="drawer-label drawer-sep">OPCIONES DE LA CARTERA</span>
      <a href="/cartera/${d.portfolio.id}">🛒 Ventas</a>
      <a href="/cartera/${d.portfolio.id}/directorio">👤 Clientes</a>
      <a href="/cartera/${d.portfolio.id}/terminados">✅ Terminados${d.s && d.s.terminados && d.s.terminados.length ? ` (${d.s.terminados.length})` : ''}</a>
      <a href="/cartera/${d.portfolio.id}/resumen">📋 Resumen del día</a>
      ${user.role !== 'admin' ? `<a href="/cartera/${d.portfolio.id}/corte">✂️ Corte del día</a>` : ''}
      <a href="/cartera/${d.portfolio.id}/semana">🎯 Clientes por quincena</a>
      <a href="/cartera/${d.portfolio.id}/lista">🖨️ Lista imprimible</a>
      ${user.role !== 'admin' ? `<a href="/cartera/${d.portfolio.id}/resumen-ayer">📊 Tu resumen de ayer</a>` : ''}
      <a href="/cartera/${d.portfolio.id}/movimientos">💸 Movimientos</a>` : ''}
      ${auth.esSupervision(user) ? '<a href="/resumen-carteras">🧾 Resumen de carteras</a>' : ''}${user.role === 'admin' ? '<a href="/admin">Administración</a>' : ''}${auth.esSupervision(user) ? '<a href="/bitacora">Bitácora</a>' : ''}
      <a href="/cambiar-clave">Mi contraseña</a>
      <form method="post" action="/logout">${csrfField(req)}<button class="drawer-linkbtn" type="submit">Salir</button></form>
      <button type="button" class="drawer-linkbtn instalar" id="btn-notificaciones" hidden>🔔 Activar notificaciones</button>
      <button type="button" class="drawer-linkbtn instalar" id="btn-instalar" hidden>Instalar la app en este celular</button>
    </nav>
  </aside>`;
}

function layout(req, title, body, extra = '') {
  const user = req.user;
  // Barra de datos del asesor (Víctor, 2026-12-21): en el lugar de las
  // opciones de arriba, el asesor ve su mora, sus clientes con el avance
  // de la quincena (+/− del bono) y sus clientes sanos. Maestra y
  // coordinadores conservan sus píldoras.
  let topnavHtml = '';
  if (user && user.role === 'asesor') {
    const ps = db.prepare('SELECT * FROM portfolios ORDER BY id').all().filter(x => auth.canAccessPortfolio(user, x.id));
    topnavHtml = ps.map(x => {
      const st = stats.statsCartera(x, stats.diaDeTrabajo(x.id) || todayKey());
      const av = stats.avanceQuincena(x.id);
      const delta = av.crecimiento > 0 ? ` <span class="td-mas">+${av.crecimiento}</span>` : av.crecimiento < 0 ? ` <span class="td-menos">${av.crecimiento}</span>` : '';
      const sanos = st.conteos.activos - st.moraClientes;
      const nom = ps.length > 1 ? `<span class="td-nom">${esc(x.name)}</span> ` : '';
      return `<a class="tdato mora" href="/cartera/${x.id}/mora">${nom}Mora <b>${st.pctMoraSaldo.toFixed(1)}%</b></a><a class="tdato" href="/cartera/${x.id}/semana">${nom}Clientes <b>${av.actuales}</b>${delta}</a><span class="tdato">Sanos <b>${sanos}</b></span>`;
    }).join('');
  } else if (user && user.role === 'admin') {
    // La maestra ve la barra igual que los asesores: dentro de una
    // cartera, los datos de ESA cartera; fuera, el total global
    // (Víctor, 2026-12-21).
    const ps = db.prepare('SELECT * FROM portfolios ORDER BY id').all();
    const mCartera = /^\/cartera\/(\d+)(\/|$)/.exec(req.path || '');
    const pVista = mCartera ? ps.find(x => x.id === Number(mCartera[1])) : null;
    if (pVista) {
      const st = stats.statsCartera(pVista, stats.diaDeTrabajo(pVista.id) || todayKey());
      const av = stats.avanceQuincena(pVista.id);
      const delta = av.crecimiento > 0 ? ` <span class="td-mas">+${av.crecimiento}</span>` : av.crecimiento < 0 ? ` <span class="td-menos">${av.crecimiento}</span>` : '';
      const sanos = st.conteos.activos - st.moraClientes;
      topnavHtml = `<a class="tdato mora" href="/cartera/${pVista.id}/mora">Mora <b>${st.pctMoraSaldo.toFixed(1)}%</b></a><a class="tdato" href="/cartera/${pVista.id}/semana">Clientes <b>${av.actuales}</b>${delta}</a><span class="tdato">Sanos <b>${sanos}</b></span>`;
    } else {
      let moraSaldo = 0, saldoTotal = 0, clientes = 0, crecimiento = 0, sanos = 0;
      for (const x of ps) {
        const st = stats.statsCartera(x, stats.diaDeTrabajo(x.id) || todayKey());
        const av = stats.avanceQuincena(x.id);
        moraSaldo += st.moraSaldoCents; saldoTotal += st.saldoPorRecaudar;
        clientes += av.actuales; crecimiento += av.crecimiento;
        sanos += st.conteos.activos - st.moraClientes;
      }
      const pct = saldoTotal > 0 ? (moraSaldo / saldoTotal * 100) : 0;
      const delta = crecimiento > 0 ? ` <span class="td-mas">+${crecimiento}</span>` : crecimiento < 0 ? ` <span class="td-menos">${crecimiento}</span>` : '';
      topnavHtml = `<a class="tdato mora" href="/resumen-carteras">Mora <b>${pct.toFixed(1)}%</b></a><a class="tdato" href="/resumen-carteras">Clientes <b>${clientes}</b>${delta}</a><span class="tdato">Sanos <b>${sanos}</b></span>`;
    }
  } else if (user) {
    topnavHtml = `<a class="nav-pill" href="/carteras">🗂️ Carteras</a>${auth.esSupervision(user) ? '<a class="nav-pill" href="/resumen-carteras">🧾 Resumen de carteras</a>' : ''}${auth.esSupervision(user) ? '<a class="nav-pill" href="/bitacora">📋 Bitácora</a>' : ''}<a class="nav-pill" href="/cambiar-clave">🔑 Mi contraseña</a>`;
  }
  const nav = user ? `
    <header class="topbar">
      <button class="brand brand-btn" id="btn-menu" type="button" aria-label="Abrir menú"><img src="/logo-horizontal-sin-fondo.png" alt="Crecimiento Futuro" class="brand-logo-h"></button>
      <nav class="topnav">${topnavHtml}</nav>
    </header>
    ${drawerHtml(req)}` : '';
  const msg = req.query.msg ? `<div class="flash ok">${esc(req.query.msg)}</div>` : '';
  const err = req.query.err ? `<div class="flash error">${esc(req.query.err)}</div>` : '';
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Crecimiento Futuro</title>
<link rel="stylesheet" href="/style.css">
${PWA_HEAD}
${extra}
</head>
<body${user ? ` data-rol="${user.role}"` : ''}>
${nav}
<main class="container">
${msg}${err}
${body}
</main>
<script src="/app.js"></script>
</body>
</html>`;
}
function back(url, params) {
  const q = new URLSearchParams(params || {});
  const s = q.toString();
  return s ? `${url}?${s}` : url;
}

// ---------- Acceso a cartera ----------
function getPortfolio(req, res, id) {
  const portfolio = db.prepare('SELECT * FROM portfolios WHERE id = ?').get(Number(id));
  if (!portfolio) { res.status(404).send('Cartera no encontrada'); return null; }
  if (!auth.canAccessPortfolio(req.user, portfolio.id)) { res.status(403).send(auth.forbiddenPage()); return null; }
  return portfolio;
}
function getClient(req, res, id) {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(Number(id));
  if (!client) { res.status(404).send('Cliente no encontrado'); return null; }
  if (!auth.canAccessPortfolio(req.user, client.portfolio_id)) { res.status(403).send(auth.forbiddenPage()); return null; }
  return client;
}
// ---------- Bitácora de actividad y ubicación ----------
// Todo lo importante que hace cada usuario queda registrado para la cuenta
// maestra (página /bitacora). Registrar nunca debe tumbar la operación.
function logActividad(user, accion, detalle, extra = {}) {
  try {
    db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(user ? user.id : null, user ? user.username : null,
        extra.portfolioId ?? null, extra.clientId ?? null,
        accion, detalle || null, extra.lat ?? null, extra.lng ?? null);
  } catch { /* la bitácora es secundaria: si falla, la operación sigue */ }
}
// ---------- Cajas explícitas por cartera (Víctor, 2026-12-02) ----------
// La caja de cada cartera la abre y la cierra SOLO la cuenta maestra
// (rutas /cartera/:id/abrir-caja y /cartera/:id/cerrar-dia). El día de
// trabajo de la cartera es el day_key de su caja abierta (stats.
// diaDeTrabajo): la caja NO rueda a medianoche. Sin caja abierta, los
// registros (pago, marca, movimiento, condonación, alta, desembolso) se
// rechazan con este aviso, claro y el mismo en todas partes:
const MSJ_SIN_CAJA = 'La caja de esta cartera está cerrada; Víctor debe abrirla.';
// Coordenadas que manda el navegador (GPS del celular); null si no llegaron
// o no son válidas. La ubicación nunca bloquea un registro.
function coordsDe(req) {
  const lat = Number(req.body && req.body.lat);
  const lng = Number(req.body && req.body.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && (lat !== 0 || lng !== 0)) return { lat, lng };
  return { lat: null, lng: null };
}
function mapaLink(lat, lng) {
  return `https://www.google.com/maps?q=${lat},${lng}`;
}
// Crecimiento Futuro NO cobra un día fijo por cartera: cada cliente
// paga en su(s) día(s) según su tipo de crédito (diario = lunes a
// viernes; semanal = su día elegido; 2x15 = sus dos días). Los textos
// que antes decían el día de la cartera ahora dicen esto.
function diaCobranzaNombre(portfolio) {
  return 'Según el día de pago de cada cliente';
}
// Total del crédito y avance, generalizados al tipo de cada cliente:
// el total es su pago × su nº total de pagos (25, 8 o 15).
function totalCreditoDe(c) {
  return (Number(c.cuota_cents) || 0) * totalPagosDe(c);
}
function progresoDe(c) {
  const total = totalPagosDe(c);
  const hechas = Math.min(total, Math.max(0, total - (Number(c.cuotas_restantes) || 0)));
  return { total, hechas, pct: total > 0 ? Math.round((hechas / total) * 100) : 0 };
}
// Campos de tipo de crédito y día(s) de pago de un formulario (alta,
// edición o redesembolso): valida que el semanal traiga su día y que
// el 2x15 traiga dos días distintos, ambos de lunes a viernes.
function datosTipoCredito(body) {
  const tipo = tipoCredito(body.tipo_credito).key;
  const d1 = Number(body.dia_pago) || null;
  const d2 = Number(body.dia_pago2) || null;
  const validoDia = d => d >= 1 && d <= 5;
  if (tipo === 'semanal' && !validoDia(d1)) return { error: 'El crédito semanal necesita el día de pago del cliente (lunes a viernes).' };
  if (tipo === '2x15' && (!validoDia(d1) || !validoDia(d2) || d1 === d2)) return { error: 'El crédito 2x15 necesita dos días de pago distintos (lunes a viernes).' };
  return { tipo, diaPago: tipo === 'diario' ? null : d1, diaPago2: tipo === '2x15' ? d2 : null };
}
// Selects de tipo de crédito y día(s) de pago para los formularios.
function camposTipoCreditoHtml(c = {}, prefijo = '') {
  const tipo = (c && c.tipo_credito) || 'semanal';
  const optTipo = Object.values(TIPOS_CREDITO).map(x => `<option value="${x.key}"${x.key === tipo ? ' selected' : ''}>${x.label} — ${x.pagos} pagos · interés ${(x.tasa * 100).toFixed(1).replace('.0', '')}%</option>`).join('');
  const optDia = sel => [1, 2, 3, 4, 5].map(d => `<option value="${d}"${Number(sel) === d ? ' selected' : ''}>${diaPagoNombre(d)}</option>`).join('');
  return `
        <label>Tipo de crédito<select name="tipo_credito" id="${prefijo}tipo-credito">${optTipo}</select></label>
        <label>Día de pago (semanal y 2x15)<select name="dia_pago" id="${prefijo}dia-pago"><option value="">Elige el día…</option>${optDia(c.dia_pago)}</select></label>
        <label>Segundo día de pago (solo 2x15)<select name="dia_pago2" id="${prefijo}dia-pago2"><option value="">Elige el día…</option>${optDia(c.dia_pago2)}</select></label>`;
}

// Hora y ubicación (GPS) junto a un pago, para el Corte y el estado de cuenta.
function pagoExtraHtml(p) {
  if (!p) return '';
  const hora = fmtHora(p.created_at);
  const pin = p.lat ? ` · <a target="_blank" rel="noopener" href="${mapaLink(p.lat, p.lng)}">Ver ubicación</a>` : '';
  const linea = (hora || pin) ? ` <span class="muted">${hora}${pin}</span>` : '';
  const desc = p.descripcion ? `<div class="pago-desc">📝 ${esc(p.descripcion)}</div>` : '';
  return linea + desc;
}

function validDay(req) {
  const d = req.query.day || todayKey();
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : todayKey();
}
// Día que muestran las páginas de una cartera (Resumen, Corte,
// Movimientos, lista y sus PDF): el ?day= pedido si es válido; si no, el
// día de trabajo de la cartera (su caja abierta), y solo sin caja abierta
// el día calendario. Así, con la caja abierta desde ayer, esas páginas
// siguen mostrando el día de la caja y no ruedan a medianoche.
function diaVista(req, portfolioId) {
  const q = req.query.day;
  if (q && /^\d{4}-\d{2}-\d{2}$/.test(q)) return q;
  return stats.diaDeTrabajo(portfolioId) || todayKey();
}

// ---------- Tarjeta de cliente (tablero y respuesta AJAX al registrar pago) ----------
// Enlace de WhatsApp al cliente con el mensaje de pago ya escrito (plantilla
// pedida por Víctor). Es solo un enlace wa.me con el texto codificado: abre el
// chat con el mensaje listo y el asesor lo envía; no se manda nada solo.
// Devuelve null si el cliente no tiene teléfono registrado.
function waMensajePagoLink(c) {
  if (!c.phone) return null;
  const texto = `Buen día, ${c.name}. Me comunico de la financiera Crecimiento Futuro. Le escribo para recordarle amablemente su pago: su pago (${etiquetaCredito(c).toLowerCase()}) es de ${fmtMoney(c.cuota_cents)}. Quedamos al pendiente. ¡Que tenga un excelente día!`;
  return waLink(c.phone, texto);
}
// Iniciales para el avatar de la tarjeta (primeras letras de nombre y apellido).
function inicialesNombre(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const a = parts[0].charAt(0);
  const b = parts.length > 1 ? parts[1].charAt(0) : '';
  return (a + b).toUpperCase();
}
// Fondos pastel suaves para el avatar de iniciales de la lista «Clientes»:
// el color varía por cliente de forma determinística (por su id), como en
// la app de referencia que mostró Víctor.
const AVA_PASTELES = ['#fde8e0', '#e2f0cb', '#cde7f0', '#f9e7b2', '#ead9f5', '#d5f0e0', '#fde0ec', '#dde7fb', '#e6f4d7', '#fbe9d5'];
function colorAvatar(c) {
  const base = String(c.id != null ? c.id : c.name || '');
  let h = 0;
  for (let i = 0; i < base.length; i++) h = (h * 31 + base.charCodeAt(i)) >>> 0;
  return AVA_PASTELES[h % AVA_PASTELES.length];
}
// ---------- Datos personales en campos divididos (Víctor, 2026-12-02) ----------
// Los formularios nuevos (persona sin crédito en «Clientes» y alta de
// venta en Ventas) capturan Nombre y Apellido por separado y la dirección
// en Calle, Colonia y Municipio; al guardar se componen el nombre completo
// y la dirección de siempre («Calle, Colonia, Municipio», solo las partes
// llenas). Al editar se dividen de vuelta con el criterio inverso.
function txtLimpio(v) { return String(v || '').trim() || null; }
function componerNombre(nombre, apellido) {
  return [nombre, apellido].map(x => String(x || '').trim()).filter(Boolean).join(' ');
}
function componerDireccion(calle, colonia, municipio) {
  return [calle, colonia, municipio].map(x => String(x || '').trim()).filter(Boolean).join(', ') || null;
}
function dividirNombre(nombreCompleto) {
  const parts = String(nombreCompleto || '').trim().split(/\s+/).filter(Boolean);
  return { nombre: parts[0] || '', apellido: parts.slice(1).join(' ') };
}
function dividirDireccion(direccion) {
  const parts = String(direccion || '').split(',').map(s => s.trim()).filter(Boolean);
  return { calle: parts[0] || '', colonia: parts[1] || '', municipio: parts.slice(2).join(', ') };
}
// Campos del formulario de datos personales (SOLO persona, sin crédito ni
// foto): tarjetas con icono estilo «Nuevo movimiento». Se usa en el alta
// de persona sin crédito de «Clientes» y en su edición. Con
// ambosRequeridos, Nombre y Apellido llevan «required» (el alta nueva);
// al editar solo el Nombre, para no bloquear a quien tenga un solo nombre.
function camposPersonaHtml(v = {}, ambosRequeridos = false) {
  const campo = (ico, label, input) => `<div class="campo-card"><div class="campo-ico">${ico}</div><div class="campo-main"><div class="campo-label">${label}</div>${input}</div></div>`;
  const inp = (name, extra = '') => `<input class="campo-input" name="${name}" value="${esc(v[name] || '')}" autocomplete="off" ${extra}>`;
  return `
    ${campo('👤', 'Nombre *', inp('nombre', 'required'))}
    ${campo('👥', 'Apellido *', inp('apellido', ambosRequeridos ? 'required' : ''))}
    ${campo('📱', 'Número de teléfono (WhatsApp)', inp('phone', 'inputmode="tel"'))}
    ${campo('🛣️', 'Calle', inp('calle'))}
    ${campo('🏘️', 'Colonia', inp('colonia'))}
    ${campo('🏙️', 'Municipio', inp('municipio'))}
    ${campo('📝', 'Referencia', inp('referencia'))}
    ${campo('🧑', 'Nombre de referencia', inp('referencia_nombre'))}
    ${campo('📞', 'Número de referencia', inp('referencia_telefono', 'inputmode="tel"'))}`;
}
const PIN_SVG = '<svg class="pin" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 21s-7-5.6-7-11a7 7 0 1 1 14 0c0 5.4-7 11-7 11z"/><circle cx="12" cy="10" r="2.6"/></svg>';
// Ícono de WhatsApp para el acceso directo en la tarjeta de Ventas: abre el
// chat con el mismo mensaje de recordatorio de waMensajePagoLink (nombre y
// solo el monto del pago, nunca el saldo), sin entrar a la hoja del cliente.
const WA_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 0 0-3.48-8.413Z"/></svg>';
function clienteCardHtml(req, c, s, soloLectura = false) {
  // El «hoy» de la tarjeta es el día de las cifras (s.dayKey): con la caja
  // abierta desde un día anterior, la tarjeta sigue hablando del día de
  // la caja aunque el calendario ya haya cambiado. En soloLectura (sin
  // caja abierta) la hoja del cliente no ofrece registrar pago, marcas ni
  // condonar: solo consulta (estado de cuenta, recibos, información).
  // El coordinador (2026-12-07) registra pagos como el asesor cuando la
  // caja está abierta, pero su hoja es reducida: solo «Registrar pago»
  // (sin Adelanto, sin «No dio pago», sin quitar pagos ni marcas).
  const esCoordinador = req.user.role === 'coordinador';
  const day = s.dayKey;
  // ¿Hoy le toca pagar a este cliente? La lista de Ventas muestra a
  // TODOS los activos (2026-12-03): los de hoy llevan la insignia
  // «Hoy» y todos llevan la de su(s) día(s) de pago (marcaDiasPago),
  // para distinguir la ruta del día de los que solo están por si
  // quieren adelantar.
  const tocaHoy = tocaPagar(c, day);
  const pagosHoy = s.pagos.filter(p => p.client_id === c.id);
  const totalPagadoHoy = pagosHoy.reduce((a, p) => a + p.amount_cents, 0);
  const marca = s.marcas.find(m => m.client_id === c.id);
  const desembolsoHoy = s.desembolsos.find(d => d.client_id === c.id);
  // Condonaciones de hoy de este cliente (vienen en s.condonaciones). Si la
  // de hoy lo dejó en $0, la venta quedó condonada: su tarjeta se queda
  // visible en la lista de hoy con la leyenda de «Venta condonada» y sale
  // de la lista al cerrar el día, como cualquier terminado (ver la ruta de
  // la cartera). Si la condonación fue parcial, solo va una nota discreta.
  const condonadoHoyCents = (s.condonaciones || []).filter(cd => cd.client_id === c.id).reduce((a, cd) => a + cd.amount_cents, 0);
  const condonadaHoy = c.termino_day_key === day && c.termino_motivo === 'condonacion';
  // Venta saldada hoy: el cliente liquidó su saldo con pagos hoy y su
  // crédito terminó hoy, pero NO sale de la lista mientras el día sigue
  // abierto (Víctor, 2026-12-03: «si la venta se salda no la quites
  // automáticamente… que aparezca venta saldada y una vez cerrado el
  // día desaparecerá de la lista»): su tarjeta se queda en el apartado
  // de pagados con el sello «Venta saldada» y su «Quitar pago» a la
  // mano, para corregir errores como un pago duplicado. Al cerrar el
  // día sale de Ventas como cliente terminado, igual que siempre (ver
  // vistaCartera, que solo la incluye en la lista con el día abierto).
  const saldadaHoy = c.termino_day_key === day && c.termino_motivo !== 'condonacion';
  const condonacionesHoyCliente = (s.condonaciones || []).filter(cd => cd.client_id === c.id);
  // Adelantos del cliente (marca de control, sin dinero): la marca
  // cubre EL MISMO DÍA en que se registra, así que si tiene una marca
  // del día en pantalla, hoy está cubierto («Pagado con adelanto»): no
  // le toca pagar este día, y su tarjeta lleva la nota naranja.
  const pagadoConAdelanto = (s.pagadosConAdelanto || []).includes(c.id);
  const adelantosHoyCliente = (s.adelantos || []).filter(a => a.client_id === c.id);
  // Estado de hoy para los filtros: pagó / no pagó / desembolsó / sin registrar.
  let status = 'sin-registrar';
  if (pagosHoy.length) status = 'pagado';
  else if (pagadoConAdelanto) status = 'pagado';
  else if (marca) status = marca.reason === 'sin_pago' ? 'nopago' : 'desembolso';
  if (condonadaHoy) status = 'condonado';
  // Progreso del crédito, según el tipo del cliente (25, 8 o 15 pagos).
  const totalCredito = totalCreditoDe(c);
  // El renglón bajo SALDO ACTUAL muestra el crédito SIN intereses: el
  // monto otorgado (neto desembolsado), no el total con intereses
  // (Víctor, 2026-12-04: «pon solamente por cuánto fue el crédito, no
  // contando los intereses»). El total con intereses sigue mandando en
  // saldo, pagado, progreso y mora; es solo lo que ese renglón dice.
  // Misma fórmula del capital que en «Información de la venta».
  const capitalCredito = c.monto_otorgado_cents != null ? c.monto_otorgado_cents : Math.round(totalCredito / tipoDe(c).factor);
  const pagadoTotal = Math.max(0, totalCredito - c.saldo_cents);
  const prog = progresoDe(c);
  const progreso = prog.hechas;
  const pctProgreso = prog.pct;
  const progresoTxt = fmtCuotas(Math.round(progreso * 100) / 100);
  const cuotaBtn = c.saldo_cents < c.cuota_cents
    ? `<button class="btn small primary" type="submit" name="modo" value="cuota">Pagar todo el saldo (${fmtMoney(c.saldo_cents)})</button>`
    : `<button class="btn small primary" type="submit" name="modo" value="cuota">Cuota completa (${fmtMoney(c.cuota_cents)})</button>`;
  // Semáforo de Crecimiento Futuro: por ATRASO ACUMULADO medido al
  // cierre del día anterior al de la caja (no por faltas; la mora se
  // cuenta a partir del día siguiente, ver statsCartera): atraso > 0
  // = Atrasado; 2 o más pagos de atraso = Crítico. data-faltas lleva
  // el NIVEL (0/1/2) para que el filtro «Críticos» del navegador
  // siga funcionando igual.
  const atraso = s.atrasoPorCliente ? (s.atrasoPorCliente[c.id] || 0) : 0;
  const nivelSem = nivelAtraso(atraso);
  // El atraso se PRESENTA en pesos (atraso × cuota del cliente), no en
  // pagos fraccionarios (Víctor, 2026-12-03); el nivel sale del atraso
  // en pagos, como siempre.
  const semaforo = nivelSem === 2
    ? `<span class="cc-badge critico">Crítico · ${fmtAtrasoPesos(atraso, c.cuota_cents)} de atraso</span>`
    : nivelSem === 1 ? `<span class="cc-badge atrasado">Atrasado · ${fmtAtrasoPesos(atraso, c.cuota_cents)} de atraso</span>` : '';
  // El recibo del pago del día va promovido a botón mediano con emoji
  // en la hoja (fila .sheet-btnrow, abajo): apunta al registro del día
  // — el pago único fusionado; si una condonación intermedia dejó un
  // segundo registro, al más reciente (pagosHoy viene por id ASC). Sin
  // pago hoy no hay botón: no existe recibo que mandar, como siempre.
  const pagoReciboDia = pagosHoy.length ? pagosHoy[pagosHoy.length - 1] : null;
  // «Quitar pago» se queda en su grupo «Pago de hoy:», junto al pago al
  // que corrige. En la tarjeta del condonado de hoy no se ofrece:
  // quitar un pago de un crédito ya condonado desacomodaría el saldo
  // que la condonación dejó en $0; tampoco en modo consulta ni con el
  // día cerrado. Al coordinador tampoco: él solo registra pagos, no los
  // quita (si captura mal, lo corrige el asesor o la cuenta maestra).
  const quitarPagoHtml = (condonadaHoy || soloLectura || esCoordinador) ? '' : pagosHoy.map(p =>
    (p.saldo_antes_cents != null || !p.applied) && !s.cerrado ? `<form method="post" action="/pago/${p.id}/eliminar" class="inline" onsubmit="return confirm('¿Quitar este pago? El saldo del cliente se regresa a como estaba.')">${csrfField(req)}<button class="btn small danger" type="submit">🗑️ Quitar pago</button></form>` : ''
  ).join(' ');
  // «Editar pago»: corregir el registro del día SIN borrarlo ni volver
  // a capturarlo. Desde el 2026-12-16 (Víctor) ya no existe el
  // formulario aparte de tres campos (monto/efectivo/transferencia)
  // que se desplegaba en el lugar: el botón abre UNA SOLA pantalla con
  // el MISMO menú de «Registrar pago» (la vista sheet-view-editarpago
  // de abajo, precargada con el pago de hoy) y lo que se capture ahí
  // REEMPLAZA el pago — el servidor ajusta el saldo por la diferencia
  // (POST /pago/:id/editar) — en vez de sumarse como pasaba cuando,
  // tras corregir, se capturaba otro monto en el menú normal de pago
  // (el registro único del día fusiona lo nuevo). El botón va en el
  // mismo grupo «Pago de hoy:» y se ofrece en las mismas condiciones
  // en que se puede quitar (caja del día abierta) y solo a quien lo
  // registró o a la cuenta maestra; el coordinador sí puede editar los
  // suyos (aunque «Quitar pago» no se le ofrece).
  const pagosEditables = (condonadaHoy || soloLectura) ? [] : pagosHoy.filter(p => {
    if (!((p.saldo_antes_cents != null || !p.applied) && !s.cerrado)) return false;
    return req.user.role === 'admin' || (p.user_id != null && p.user_id === req.user.id);
  });
  const editarPagoHtml = pagosEditables.map(p =>
    `<button type="button" class="btn small abrir-editar-pago" data-editar-pago="${p.id}">✏️ Editar pago</button>`
  ).join(' ');
  // La pantalla de edición de cada pago editable: el mismo menú de
  // «Registrar pago» (resumen, tipo de pago, pago total, adelantar
  // cuotas, valor, fecha, descripción) con los datos del pago de hoy.
  // El formulario NO lleva la clase pay-form a propósito: su envío va
  // a la ruta de edición (reemplaza) y jamás a la cola sin conexión de
  // pagos nuevos (que sumaría el monto). Su «saldo» para el stepper es
  // el saldo de ANTES del pago (el actual más este pago): es el tope
  // que la ruta acepta, así «Pago total» y las cuotas calculan sobre
  // la deuda completa que este pago corrige. Si el pago de hoy traía
  // desglose mixto (capturas en efectivo y transferencia fusionadas),
  // el tipo arranca en el método del registro y al guardar el monto
  // queda completo en el tipo elegido, como en un pago nuevo.
  const editarPagoViewsHtml = pagosEditables.map(p => {
    const desg = desglosePago(p);
    const metodoActual = desg.transferencia > 0 && desg.efectivo === 0 ? 'transferencia'
      : desg.efectivo > 0 && desg.transferencia === 0 ? 'efectivo'
      : (p.metodo === 'transferencia' ? 'transferencia' : 'efectivo');
    const saldoBase = p.saldo_antes_cents != null ? p.saldo_antes_cents : c.saldo_cents + p.amount_cents;
    const nCuotasIni = c.cuota_cents ? Math.max(1, Math.round(p.amount_cents / c.cuota_cents)) : 1;
    return `<div class="sheet-view sheet-view-editarpago" data-editar-vista="${p.id}" hidden>
        <form method="post" action="/pago/${p.id}/editar" class="editarpago-form sheet-pay" data-cliente="${c.id}" data-editar-form="${p.id}" data-cuota-cents="${c.cuota_cents}" data-saldo-cents="${saldoBase}" data-n-cuotas="${nCuotasIni}">
          ${csrfField(req)}
          <div class="pago-resumen">
            <div><span>Pagos</span><b>${progresoTxt}/${prog.total}</b></div>
            <div><span>Pago</span><b>${fmtMoney(c.cuota_cents)}</b></div>
            <div><span>Saldo</span><b>${fmtMoney(c.saldo_cents)}</b></div>
            <div><span>Progreso</span><b>${pctProgreso}%</b></div>
            <div><span>Pagado</span><b>${fmtMoney(pagadoTotal)}</b></div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">💳</div>
            <div class="campo-main">
              <div class="campo-label">Tipo de pago *</div>
              <div class="sheet-metodo" role="radiogroup" aria-label="Forma de pago">
                <label><input type="radio" name="metodo" value="efectivo"${metodoActual === 'efectivo' ? ' checked' : ''}> 💵 Efectivo</label>
                <label><input type="radio" name="metodo" value="transferencia"${metodoActual === 'transferencia' ? ' checked' : ''}> 🏦 Transferencia</label>
              </div>
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">✔️</div>
            <div class="campo-main campo-row">
              <div><div class="campo-titulo">Pago total de la deuda</div>
              <div class="campo-ayuda">Carga el saldo completo en el valor. Al guardar, la deuda queda en 0.</div></div>
              <label class="switch"><input type="checkbox" class="pago-total-toggle"><span></span></label>
            </div>
          </div>
          <div class="campo-card adelantar">
            <div class="campo-ico">🧾</div>
            <div class="campo-main">
              <div class="campo-titulo">Adelantar cuotas</div>
              <div class="campo-ayuda">Sube o baja cuántas cuotas cargar en el valor. También puedes escribir el monto a mano.</div>
              <div class="stepper">
                <button type="button" class="step-btn" data-step="-1" aria-label="Quitar una cuota">−</button>
                <div class="step-centro"><div class="step-n" data-step-n>${nCuotasIni}</div><div class="step-u">${nCuotasIni === 1 ? 'CUOTA' : 'CUOTAS'}</div></div>
                <button type="button" class="step-btn mas" data-step="1" aria-label="Agregar una cuota">+</button>
              </div>
              <div class="step-total" data-step-total></div>
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">💵</div>
            <div class="campo-main">
              <div class="campo-label">Valor *</div>
              <input class="campo-input pago-monto" type="number" name="monto" step="0.01" min="0" inputmode="decimal" value="${(p.amount_cents / 100).toFixed(2)}">
              <div class="campo-ayuda">Este valor <b>reemplaza</b> el pago de hoy (${fmtMoney(p.amount_cents)}): el saldo se ajusta por la diferencia, sin borrar el pago y sin sumar otro.</div>
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">📅</div>
            <div class="campo-main">
              <div class="campo-label">Fecha del pago</div>
              <div class="campo-valor">${fmtFechaLarga(day)}</div>
              <div class="campo-ayuda">La corrección se aplica al pago de este día; conserva su hora y su autor.</div>
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">📝</div>
            <div class="campo-main">
              <div class="campo-label">Descripción</div>
              <input class="campo-input" type="text" name="descripcion" maxlength="200" placeholder="Descripción del pago (opcional)" autocomplete="off" value="${esc(p.descripcion || '')}">
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">📍</div>
            <div class="campo-main">
              <div class="campo-label">Ubicación GPS</div>
              <div class="campo-valor">Se conserva la ubicación con la que se registró el pago.</div>
            </div>
          </div>
          <button class="btn primary big pago-guardar" type="submit">Guardar pago</button>
        </form>
        </div>`;
  }).join('');
  const pagoHoyGrupoHtml = (quitarPagoHtml || editarPagoHtml) ? `<div class="sheet-group"><span class="sheet-group-title">Pago de hoy:</span> ${editarPagoHtml} ${quitarPagoHtml}</div>` : '';
  let statusBar = '';
  // El sello de pago de la tarjeta muestra SOLO lo que pagó hoy
  // («✓ Pago: $275»), como estaba antes. La cuota junto al pago va en
  // el Resumen y en el Corte del día, NO en Ventas (corrección de
  // Víctor, 2026-12-17: «en el apartado de ventas estaba bien… el
  // apartado de ventas déjalo como estaba»; se revierte el agregado
  // del SW v37).
  if (pagosHoy.length) statusBar = `<div class="cc-status pagado">✓ Pago: ${fmtMoney(totalPagadoHoy)}</div>`;
  else if (pagadoConAdelanto) statusBar = `<div class="cc-status adelanto">🟠 Pagado con adelanto</div>`;
  else if (marca && marca.reason === 'sin_pago') statusBar = '<div class="cc-status nopago">✕ No dio pago</div>';
  else if (marca && marca.reason === 'nuevo_desembolso') statusBar = `<div class="cc-status desembolso">Desembolsó de nuevo${desembolsoHoy ? ': ' + fmtMoney(desembolsoHoy.monto_cents) : ''}</div>`;
  // Barra de la venta condonada (manda sobre las demás) y nota discreta de
  // condonación parcial de hoy, bajo la barra de estado del día.
  let condNota = '';
  if (condonadaHoy) {
    statusBar = `<div class="cc-status condonada">💙 Venta condonada · Condonación: ${fmtMoney(condonadoHoyCents)}</div><p class="cc-leyenda">Después del corte del día ya no aparecerá en esta lista.</p>`;
  } else if (condonadoHoyCents > 0) {
    condNota = `<div class="cc-cond-nota">💙 Condonación hoy: ${fmtMoney(condonadoHoyCents)}</div>`;
  }
  // Barra de la venta saldada: manda sobre la de pago normal (el cliente
  // ya no debe nada) y muestra el monto con que liquidó (lo que pagó
  // hoy, que es el total de su registro único del día).
  if (saldadaHoy) {
    statusBar = `<div class="cc-status saldada">✅ Venta saldada · Liquidó con ${fmtMoney(totalPagadoHoy)}</div><p class="cc-leyenda">Después del corte del día ya no aparecerá en esta lista.</p>`;
  }
  // Nota naranja del adelanto, bajo la barra de estado: si su marca es
  // de hoy, hoy no paga (la cobertura es del mismo día del registro).
  let adelantoNota = '';
  if (adelantosHoyCliente.length) {
    adelantoNota = `<div class="cc-adelanto-nota">🟠 Adelanto: no paga hoy</div>`;
  }
  // Grupos extra de la hoja del cliente: los adelantos de hoy (la marca
  // registrada hoy ya lo cubre hoy) con su «Quitar adelanto», y las
  // condonaciones de hoy con su «Quitar condonación» (solo la cuenta
  // maestra). Quitar sigue la regla de siempre: solo con la caja de ese
  // día abierta y sin cerrar.
  const puedeQuitar = !soloLectura && !s.cerrado && !esCoordinador;
  const adelantoGrupoFilas = [
    ...adelantosHoyCliente.map(a => `<span class="sheet-group-title">Adelanto de hoy:</span> cubierto, hoy no paga${puedeQuitar ? ` <form method="post" action="/adelanto/${a.id}/quitar" class="inline" onsubmit="return confirm('¿Quitar el adelanto de hoy? El cliente vuelve a contar como sin registrar hoy.')">${csrfField(req)}<button class="btn small danger" type="submit">🗑️ Quitar adelanto</button></form>` : ''}`),
  ];
  const adelantoSheetHtml = adelantoGrupoFilas.length ? `<div class="sheet-group">${adelantoGrupoFilas.join('<br>')}</div>` : '';
  const condSheetHtml = condonacionesHoyCliente.length ? `<div class="sheet-group"><span class="sheet-group-title">Condonación de hoy:</span> ${condonacionesHoyCliente.map(cd => `${fmtMoney(cd.amount_cents)}${req.user.role === 'admin' && puedeQuitar ? ` <form method="post" action="/condonacion/${cd.id}/cancelar" class="inline" onsubmit="return confirm('¿Quitar esta condonación? El saldo del cliente sube de vuelta a como estaba.')">${csrfField(req)}<button class="btn small danger" type="submit">🗑️ Quitar condonación</button></form>` : ''}`).join(' · ')}</div>` : '';
  // «Editar venta» (solo la cuenta maestra, Víctor, 2026-12-08):
  // formulario compacto estilo «Nueva Venta» dentro de la misma hoja,
  // sin pasar por la ficha completa del cliente: solo los datos de la
  // venta (monto otorgado, fecha de desembolso y tipo de crédito) con
  // su resumen en vivo. Al guardar, el crédito se recalcula conservando
  // los pagos (y las condonaciones) ya registrados: el saldo nuevo es
  // el total nuevo menos lo ya aplicado (ver POST /cliente/:id/editar-venta).
  // El selector de tipo solo va en las carteras con tipos completos
  // (Luis y Rafaela), como en la Nueva Venta; en las demás la venta
  // conserva su tipo y solo se corrigen monto y fecha.
  let editarVentaHtml = '';
  if (req.user.role === 'admin') {
    const pagadoReal = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS t FROM payments WHERE client_id = ?').get(c.id).t;
    const condonadoReal = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS t FROM condonaciones WHERE client_id = ?').get(c.id).t;
    const disbVenta = db.prepare('SELECT * FROM disbursements WHERE client_id = ? ORDER BY id DESC LIMIT 1').get(c.id);
    const totalReal = pagadoReal + condonadoReal + c.saldo_cents;
    const montoActual = c.monto_otorgado_cents != null ? c.monto_otorgado_cents : Math.round(totalReal / factorDe(c));
    const factorActual = factorDe(c);
    const totalCalc = Math.round(montoActual * factorActual);
    const cuotaCalc = Math.round(totalCalc / totalPagosDe(c));
    const fechaTopeEv = disbVenta ? disbVenta.day_key : day;
    const tiposCompletosEv = carteraTiposCompletos(s.portfolio);
    const optTipoEv = Object.values(TIPOS_CREDITO).map(x => `<option value="${x.key}"${x.key === tipoDe(c).key ? ' selected' : ''}>${x.label} — ${x.pagos} pagos · interés ${(x.tasa * 100).toFixed(1).replace('.0', '')}%</option>`).join('');
    const optDiaEv = sel => [1, 2, 3, 4, 5].map(d => `<option value="${d}"${Number(sel) === d ? ' selected' : ''}>${diaPagoNombre(d)}</option>`).join('');
    const primeraEv = primerDiaPago(c);
    editarVentaHtml = `<div class="sheet-view sheet-view-editarventa" hidden>
        <form method="post" action="/cliente/${c.id}/editar-venta" class="venta-editar-form sheet-pay" data-cliente="${c.id}" data-tipo-actual="${tipoDe(c).key}" data-factor-pref="${c.factor || ''}" data-pagado-cents="${pagadoReal}" data-condonado-cents="${condonadoReal}">
          ${csrfField(req)}
          <div class="pago-resumen">
            <div><span>Monto</span><b>${fmtMoney(montoActual)}</b></div>
            <div><span>Total</span><b>${fmtMoney(totalReal)}</b></div>
            <div><span>Pago</span><b>${fmtMoney(c.cuota_cents)}</b></div>
            <div><span>Saldo</span><b>${fmtMoney(c.saldo_cents)}</b></div>
            <div><span>Pagado</span><b>${fmtMoney(pagadoReal)}</b></div>
          </div>
          <div class="campo-card"><div class="campo-ico">💵</div><div class="campo-main"><div class="campo-label">Monto otorgado $ *</div><input class="campo-input ev-monto" type="number" name="monto" step="0.01" min="0" inputmode="decimal" value="${(montoActual / 100).toFixed(2)}"></div></div>
          <div class="campo-card"><div class="campo-ico">🗓️</div><div class="campo-main"><div class="campo-label">Fecha de desembolso</div><input class="campo-input ev-fecha" type="date" name="fecha" value="${esc(c.fecha_desembolso)}" max="${esc(fechaTopeEv)}"></div></div>
          ${tiposCompletosEv ? `
          <div class="campo-card"><div class="campo-ico">📅</div><div class="campo-main"><div class="campo-label">Tipo de crédito</div><select class="campo-input ev-tipo" name="tipo_credito">${optTipoEv}</select></div></div>
          <div class="campo-card ev-dia1-card"><div class="campo-ico">🗓️</div><div class="campo-main"><div class="campo-label ev-dia1-label">Día de pago del cliente</div><select class="campo-input ev-dia-pago" name="dia_pago"><option value="">Elige el día…</option>${optDiaEv(c.dia_pago)}</select></div></div>
          <div class="campo-card ev-dia2-card" hidden><div class="campo-ico">🗓️</div><div class="campo-main"><div class="campo-label">Segundo día de pago (2x15)</div><select class="campo-input ev-dia-pago2" name="dia_pago2"><option value="">Elige el día…</option>${optDiaEv(c.dia_pago2)}</select></div></div>` : `
          <div class="campo-card"><div class="campo-ico">📅</div><div class="campo-main"><div class="campo-label">Tipo de crédito</div><div class="campo-fijo">${esc(etiquetaCredito(c))}</div><input type="hidden" name="tipo_credito" value="${tipoDe(c).key}"><input type="hidden" name="dia_pago" value="${c.dia_pago || ''}"><input type="hidden" name="dia_pago2" value="${c.dia_pago2 || ''}"></div></div>`}
          <div class="venta-pie ev-pie">
            <div class="venta-pie-row"><span>Valor neto</span><b class="ev-neto">${fmtMoney(montoActual)}</b></div>
            <div class="venta-pie-row"><span class="ev-interes-label">Interés (${((factorActual - 1) * 100).toFixed(1).replace('.0', '')}%)</span><b class="ev-interes">${fmtMoney(totalCalc - montoActual)}</b></div>
            <div class="venta-pie-row total"><span>Total a pagar</span><b class="ev-total">${fmtMoney(totalCalc)}</b></div>
            <div class="venta-pie-row"><span>Pagos</span><b class="ev-cuotas">${totalPagosDe(c)} pagos de ${fmtMoney(cuotaCalc)}</b></div>
            <div class="venta-pie-row"><span>Primera cuota</span><b class="ev-primera">${primeraEv ? esc(fmtFechaCorta(primeraEv)) : '—'}</b></div>
            <div class="venta-pie-row"><span>Saldo tras la edición</span><b class="ev-saldo">${fmtMoney(Math.max(0, totalCalc - pagadoReal - condonadoReal))}</b></div>
          </div>
          <p class="campo-ayuda">Los pagos ya registrados se conservan aplicados: el saldo nuevo es el total nuevo menos lo ya pagado${condonadoReal ? ' y lo condonado' : ''}.</p>
          <button class="btn primary big venta-editar-guardar" type="submit">Guardar venta</button>
        </form>
        </div>`;
  }
  // «Nuevo» para el filtro de la lista: dado de alta hoy O con un desembolso
  // de hoy (un redesembolso es de un cliente ya registrado: su created_at no
  // es de hoy, pero su desembolso sí, y ahí se consulta ahora que la tarjeta
  // de «Desembolsos de hoy» salió de la página).
  const esNuevo = c.created_at === day || !!desembolsoHoy;
  // Bajo el nombre de la tarjeta solo va la ubicación (Víctor, 2026-12-04):
  // el teléfono ya tiene su botón de WhatsApp en la tarjeta, y el renglón
  // de desembolso y el de «Crédito: … · N pagos · día» sobran porque abajo
  // ya vienen las cuotas («Le faltan X pagos», «Progreso: n/N»).
  return `<div class="card client-card cc" data-client-id="${c.id}" data-name="${esc(c.name.toLowerCase())}" data-status="${status}" data-faltas="${nivelSem}" data-nuevo="${esNuevo ? '1' : '0'}" data-cond="${condonadoHoyCents > 0 ? '1' : '0'}" data-adelanto="${pagadoConAdelanto ? '1' : '0'}" data-restan="${Number(c.cuotas_restantes) || 0}" data-pagohora="${pagosHoy.length ? (pagosHoy[0].created_at || '') : ''}" data-hoy="${tocaHoy ? '1' : '0'}" data-resumen="Cuota ${fmtMoney(c.cuota_cents)} · Saldo ${fmtMoney(c.saldo_cents)}">
      <div class="cc-head">
        <div class="cc-toprow">
          <div class="cc-name">${esc(c.name)}</div>
          ${c.foto ? `<div class="cc-avatar foto"><img src="/cliente/${c.id}/foto" alt="Foto de ${esc(c.name)}" loading="lazy"></div>` : `<div class="cc-avatar">${esc(inicialesNombre(c.name))}</div>`}
          ${c.phone ? `<a class="cc-wa" target="_blank" rel="noopener" href="${waMensajePagoLink(c)}" title="Enviar mensaje por WhatsApp" aria-label="Enviar mensaje por WhatsApp a ${esc(c.name)}">${WA_SVG}</a>` : ''}
        </div>
        <div class="cc-addr">${PIN_SVG}<span>${c.direccion ? esc(c.direccion) : 'Sin registrar'}</span></div>
        ${tocaHoy ? '<span class="cc-badge hoy">● Hoy</span>' : ''} <span class="cc-badge dias">${esc(marcaDiasPago(c))}</span>
        ${esNuevo ? '<span class="cc-badge nuevo">nuevo</span>' : ''}
        ${marca && marca.reason === 'nuevo_desembolso' ? '<span class="cc-badge">Desembolsó de nuevo</span>' : ''}
        ${semaforo}
      </div>
      <div class="cc-cols">
        <div>
          <div class="cc-line"><span class="cc-label">PAGO</span><span class="cc-amount">${fmtMoney(c.cuota_cents)}</span></div>
          <div class="cc-sub">Le faltan ${fmtCuotas(c.cuotas_restantes)} pagos</div>
        </div>
        <div>
          <div class="cc-line"><span class="cc-label">SALDO ACTUAL</span><span class="cc-amount navy">${fmtMoney(c.saldo_cents)}</span></div>
          <div class="cc-sub">Crédito: ${fmtMoney(capitalCredito)}</div>
        </div>
      </div>
      <div class="progress cc-progress"><div class="fill" style="width:${pctProgreso.toFixed(1)}%"></div></div>
      <p class="cc-progress-txt">Progreso: <b>${progresoTxt}/${prog.total}</b> (${pctProgreso}%) · Pagado: <b>${fmtMoney(pagadoTotal)}</b></p>
      <div class="cc-tap">${soloLectura ? 'Toca la tarjeta para ver su información' : (condonadaHoy || saldadaHoy) ? 'Toca la tarjeta para ver sus opciones' : 'Toca la tarjeta para registrar el pago u otras opciones'}</div>
      ${statusBar}
      ${condNota}
      ${adelantoNota}
      <div class="sheet-data" hidden>
        <div class="sheet-view sheet-view-pago" hidden>
        <form method="post" action="/cliente/${c.id}/pago" class="pay-form sheet-pay" data-cliente="${c.id}" data-cuota-cents="${c.cuota_cents}" data-saldo-cents="${c.saldo_cents}">
          ${csrfField(req)}
          <input type="hidden" name="reg_id" value="${crypto.randomUUID()}">
          <input type="hidden" name="lat" class="pago-lat">
          <input type="hidden" name="lng" class="pago-lng">
          <div class="pago-resumen">
            <div><span>Pagos</span><b>${progresoTxt}/${prog.total}</b></div>
            <div><span>Pago</span><b>${fmtMoney(c.cuota_cents)}</b></div>
            <div><span>Saldo</span><b>${fmtMoney(c.saldo_cents)}</b></div>
            <div><span>Progreso</span><b>${pctProgreso}%</b></div>
            <div><span>Pagado</span><b>${fmtMoney(pagadoTotal)}</b></div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">💳</div>
            <div class="campo-main">
              <div class="campo-label">Tipo de pago *</div>
              <div class="sheet-metodo" role="radiogroup" aria-label="Forma de pago">
                <label><input type="radio" name="metodo" value="efectivo" checked> 💵 Efectivo</label>
                <label><input type="radio" name="metodo" value="transferencia"> 🏦 Transferencia</label>
              </div>
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">✔️</div>
            <div class="campo-main campo-row">
              <div><div class="campo-titulo">Pago total de la deuda</div>
              <div class="campo-ayuda">Carga el saldo completo en el valor. Al guardar, la deuda queda en 0.</div></div>
              <label class="switch"><input type="checkbox" class="pago-total-toggle"><span></span></label>
            </div>
          </div>
          <div class="campo-card adelantar">
            <div class="campo-ico">🧾</div>
            <div class="campo-main">
              <div class="campo-titulo">Adelantar cuotas</div>
              <div class="campo-ayuda">Sube o baja cuántas cuotas cargar en el valor. También puedes escribir el monto a mano.</div>
              <div class="stepper">
                <button type="button" class="step-btn" data-step="-1" aria-label="Quitar una cuota">−</button>
                <div class="step-centro"><div class="step-n" data-step-n>1</div><div class="step-u">CUOTA</div></div>
                <button type="button" class="step-btn mas" data-step="1" aria-label="Agregar una cuota">+</button>
              </div>
              <div class="step-total" data-step-total></div>
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">💵</div>
            <div class="campo-main">
              <div class="campo-label">Valor *</div>
              <input class="campo-input pago-monto" type="number" name="monto" step="0.01" min="0" inputmode="decimal" value="${(Math.min(c.cuota_cents, c.saldo_cents) / 100).toFixed(2)}">
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">📅</div>
            <div class="campo-main">
              <div class="campo-label">Fecha del pago</div>
              <div class="campo-valor">${fmtFechaLarga(day)}</div>
              <div class="campo-ayuda">El pago se registra en el día de la caja abierta.${tocaHoy ? '' : ' Hoy no le toca pagar: queda como pago normal de hoy y cubre su próximo pago.'}</div>
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">📝</div>
            <div class="campo-main">
              <div class="campo-label">Descripción</div>
              <input class="campo-input" type="text" name="descripcion" maxlength="200" placeholder="Descripción del pago (opcional)" autocomplete="off">
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">📍</div>
            <div class="campo-main">
              <div class="campo-label">Ubicación GPS</div>
              <div class="campo-valor gps-estado">Se guardará con el pago si el celular la comparte.</div>
            </div>
          </div>
          <button class="btn primary big pago-guardar" type="submit" name="modo" value="monto">Guardar pago</button>
        </form>
        </div>
        <div class="sheet-view sheet-view-adelanto" hidden>
        <form method="post" action="/cliente/${c.id}/adelanto" class="adelanto-form sheet-pay" data-cliente="${c.id}">
          ${csrfField(req)}
          <div class="pago-resumen">
            <div><span>Pagos</span><b>${progresoTxt}/${prog.total}</b></div>
            <div><span>Pago</span><b>${fmtMoney(c.cuota_cents)}</b></div>
            <div><span>Saldo</span><b>${fmtMoney(c.saldo_cents)}</b></div>
            <div><span>Progreso</span><b>${pctProgreso}%</b></div>
            <div><span>Pagado</span><b>${fmtMoney(pagadoTotal)}</b></div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">🟠</div>
            <div class="campo-main">
              <div class="campo-ayuda">Este cliente <b>NO pagará en este día de cobro</b> (el de la caja abierta). El dinero ya se registró antes; esto es solo el control.</div>
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">📅</div>
            <div class="campo-main">
              <div class="campo-label">Fecha del adelanto</div>
              <div class="campo-valor">${fmtFechaLarga(day)}</div>
              <div class="campo-ayuda">Se registra en el día de la caja abierta y cubre al cliente ese mismo día: hoy no paga.</div>
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">📝</div>
            <div class="campo-main">
              <div class="campo-label">Descripción</div>
              <input class="campo-input" type="text" name="descripcion" maxlength="200" placeholder="Descripción del adelanto (opcional)" autocomplete="off">
            </div>
          </div>
          <button class="btn adelanto big adelanto-guardar" type="submit">Guardar adelanto</button>
        </form>
        </div>
        <div class="sheet-view sheet-view-opciones">
        ${soloLectura ? `<p class="muted">🔒 Caja cerrada: esta cartera está en modo de consulta. Víctor debe abrir la caja para registrar pagos o marcas.</p>`
        : condonadaHoy ? `<p class="muted">💙 Venta condonada hoy por ${fmtMoney(condonadoHoyCents)}. Después del corte del día ya no aparecerá en la lista.</p>` : saldadaHoy ? (esCoordinador ? `<p class="muted">✅ <b>Venta saldada</b>: liquidó hoy con ${fmtMoney(totalPagadoHoy)} y su saldo quedó en $0. Después del corte del día ya no aparecerá en esta lista.</p>` : `<p class="muted">✅ <b>Venta saldada</b>: liquidó hoy con ${fmtMoney(totalPagadoHoy)} y su saldo quedó en $0. Si fue un error, quita el pago de hoy aquí abajo y el cliente vuelve a estar activo con su saldo. Después del corte del día ya no aparecerá en esta lista.</p>`) : pagosHoy.length ? `<p class="muted">✅ <b>Ya pagó hoy: ${fmtMoney(totalPagadoHoy)}</b>. Ya no se puede registrar otro pago; para corregirlo, usa «Editar pago» aquí abajo.</p>` : `<button type="button" class="btn primary big abrir-pago">💵 Registrar pago</button>
        ${esCoordinador ? '' : tocaHoy ? '<button type="button" class="btn adelanto big abrir-adelanto">🟠 Adelanto</button>' : ''}
        ${esCoordinador ? ''
          : marca ? `<form method="post" action="/cliente/${c.id}/quitar-nopago">${csrfField(req)}<button class="btn big danger" type="submit">Quitar marca</button></form>`
          : tocaHoy ? `<form method="post" action="/cliente/${c.id}/nopago">${csrfField(req)}<input type="hidden" name="reason" value="sin_pago"><button class="btn big nopago" type="submit">No dio pago</button></form>` : ''}
        ${!tocaHoy && !marca ? `<p class="muted">Hoy no le toca pagar (${esc(marcaDiasPago(c))}). Si paga hoy, se registra como pago normal en la caja de hoy y cubre su próximo pago${esCoordinador ? '.' : '; por eso aquí no van «No dio pago» ni «Adelanto»: hoy no debe pago.'}</p>` : ''}`}
        <div class="sheet-btnrow">
          ${pagoReciboDia ? `<a class="btn sheet-mid" href="/pago/${pagoReciboDia.id}/recibo">🧾 Recibo del pago del día</a>` : ''}
          <a class="btn sheet-mid" href="/cliente/${c.id}/estado">📄 Estado de cuenta</a>
        </div>
        ${pagoHoyGrupoHtml}
        ${adelantoSheetHtml}
        ${condSheetHtml}
        ${c.phone ? `<a class="sheet-opt" target="_blank" rel="noopener" href="${waMensajePagoLink(c)}">💬 Enviar mensaje por WhatsApp</a>` : ''}
        <button type="button" class="sheet-opt-btn abrir-mas">⋮ Más opciones</button>
        </div>
        <div class="sheet-view sheet-view-mas" hidden>
          <button type="button" class="sheet-opt-btn volver-opciones">‹ Atrás</button>
          <button type="button" class="sheet-opt-btn abrir-info">ℹ️ Información de la venta</button>
          ${c.phone ? `<a class="sheet-opt" target="_blank" rel="noopener" href="${waMensajePagoLink(c)}">💬 Enviar mensaje por WhatsApp</a>` : ''}
          ${req.user.role === 'admin' ? '<button type="button" class="sheet-opt-btn abrir-editar-venta">✏️ Editar venta</button>' : ''}
          ${req.user.role === 'admin' ? `<form method="post" action="/cliente/${c.id}/eliminar-venta" onsubmit="return confirm('¿Eliminar la venta de ${esc(c.name)}? Se borrará el crédito con su desembolso, pagos y registros. La persona queda registrada. Es solo para corregir una venta capturada por error.')">${csrfField(req)}<button class="sheet-opt-btn danger" type="submit">🗑️ Eliminar venta</button></form>` : ''}
          ${req.user.role === 'admin' && !c.termino_day_key && !soloLectura ? '<button type="button" class="sheet-opt-btn abrir-condonar">💙 Condonar deuda</button>' : ''}
        </div>
        <div class="sheet-view sheet-view-info" hidden>
          <button type="button" class="sheet-opt-btn volver-mas">‹ Atrás</button>
          ${infoVentaHtml(c, s)}
        </div>
        ${req.user.role === 'admin' && !c.termino_day_key && !soloLectura ? `<div class="sheet-view sheet-view-condonar" hidden>
        <form method="post" action="/cliente/${c.id}/condonar" class="condonar-form sheet-pay" data-cliente="${c.id}" data-cuota-cents="${c.cuota_cents}" data-saldo-cents="${c.saldo_cents}">
          ${csrfField(req)}
          <div class="pago-resumen">
            <div><span>Pagos</span><b>${progresoTxt}/${prog.total}</b></div>
            <div><span>Pago</span><b>${fmtMoney(c.cuota_cents)}</b></div>
            <div><span>Saldo</span><b>${fmtMoney(c.saldo_cents)}</b></div>
            <div><span>Progreso</span><b>${pctProgreso}%</b></div>
            <div><span>Pagado</span><b>${fmtMoney(pagadoTotal)}</b></div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">💙</div>
            <div class="campo-main">
              <div class="campo-label">Monto a condonar *</div>
              <div class="cond-atajos" role="group" aria-label="Atajos de condonación">
                <button type="button" class="cond-atajo" data-cond="1">1 pago</button>
                <button type="button" class="cond-atajo" data-cond="2">2 pagos</button>
                <button type="button" class="cond-atajo activo" data-cond="todo">Todo el saldo</button>
              </div>
              <input class="campo-input condonar-monto" type="number" name="monto" step="0.01" min="0" inputmode="decimal" value="${(c.saldo_cents / 100).toFixed(2)}">
              <div class="campo-ayuda">La deuda baja por este monto en el momento. Si queda en $0, el cliente termina hoy.</div>
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">📝</div>
            <div class="campo-main">
              <div class="campo-label">Descripción / motivo</div>
              <input class="campo-input" type="text" name="descripcion" maxlength="200" placeholder="Motivo de la condonación (opcional)" autocomplete="off">
            </div>
          </div>
          <div class="campo-card">
            <div class="campo-ico">ℹ️</div>
            <div class="campo-main">
              <div class="campo-ayuda">Este dinero <b>no entró a la caja</b>: la condonación solo baja la deuda. No cuenta como pago ni como recaudado, y queda guardada en el historial del cliente.</div>
            </div>
          </div>
          <button class="btn primary big condonar-guardar" type="submit">Guardar condonación</button>
        </form>
        </div>` : ''}
        ${editarVentaHtml}
        ${editarPagoViewsHtml}
      </div>
    </div>`;
}

// ---------- Créditos de una misma persona (renovaciones) ----------
// Todos los créditos enlazados a la persona del cliente, excepto el
// indicado: cada uno con su cartera, fecha de desembolso, total (pagado +
// condonado + saldo, la misma fórmula del estado de cuenta) y su estado
// (activo / terminó / condonado). Sirve para la sección «Créditos de este
// cliente» de la Información de la venta y del estado de cuenta, y para el
// buscador de renovaciones del alta.
function creditosDePersona(personaId, excluirClientId) {
  if (!personaId) return [];
  const rows = db.prepare(`SELECT c.*, p.name AS portfolio_name FROM clients c
                           JOIN portfolios p ON p.id = c.portfolio_id
                           WHERE c.persona_id = ? AND c.id != ?
                           ORDER BY c.fecha_desembolso ASC, c.id ASC`)
    .all(personaId, excluirClientId || 0);
  return rows.map(c => {
    const pagado = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS t FROM payments WHERE client_id = ?').get(c.id).t;
    const condonado = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS t FROM condonaciones WHERE client_id = ?').get(c.id).t;
    return {
      id: c.id,
      cartera: c.portfolio_name,
      portfolio_id: c.portfolio_id,
      fecha: c.fecha_desembolso,
      saldo: c.saldo_cents,
      cuota: c.cuota_cents,
      restan: c.cuotas_restantes,
      total: pagado + condonado + c.saldo_cents,
      activo: !c.termino_day_key,
      estado: !c.termino_day_key ? 'Activo' : c.termino_motivo === 'condonacion' ? 'Condonado' : 'Terminó',
    };
  });
}

// ---------- Información de la venta (panel «Más opciones» de la hoja) ----------
// Los datos completos del crédito del cliente, como la pantalla de la app
// de referencia que mostró Víctor: capital, total, interés, cuota, pagos
// hechos y por cobrar, pagado, saldo, estado y datos de contacto.
function infoVentaHtml(c, s) {
  // Totales reales del historial: lo pagado de verdad y lo condonado se
  // consultan aparte, para que el «total pagado» no incluya condonaciones.
  const pagadoTotal = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS t FROM payments WHERE client_id = ?').get(c.id).t;
  const condonadoTotal = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS t FROM condonaciones WHERE client_id = ?').get(c.id).t;
  const totalCredito = pagadoTotal + condonadoTotal + c.saldo_cents;
  const capital = c.monto_otorgado_cents != null ? c.monto_otorgado_cents : Math.round(totalCredito / tipoDe(c).factor);
  const interes = Math.max(0, totalCredito - capital);
  const progreso = progresoDe(c).hechas;
  const estado = !c.termino_day_key ? 'Activo'
    : c.termino_motivo === 'condonacion' ? 'Crédito condonado' : 'Terminó de pagar';
  const fila = (k, v) => `<div class="info-row"><span>${k}</span><b>${v}</b></div>`;
  // Si la persona tiene más créditos enlazados (renovaciones), se listan
  // aquí para que se vea su historial completo en Crecimiento Futuro.
  const otrosCreditos = creditosDePersona(c.persona_id, c.id);
  const seccionCreditos = otrosCreditos.length ? `
    <div class="info-sub">Créditos de este cliente</div>
    ${otrosCreditos.map(cr => `<a class="info-credito" href="/cliente/${cr.id}/estado"><span>${esc(cr.cartera)} · ${fmtFechaCorta(cr.fecha)} · Total ${fmtMoney(cr.total)}</span><b>${cr.estado}</b></a>`).join('')}` : '';
  return `<div class="info-venta">
    ${fila('Cliente', esc(c.name))}
    ${fila('Cartera', esc(s.portfolio.name))}
    ${fila('Fecha de desembolso', fmtFechaCorta(c.fecha_desembolso))}
    ${fila('Monto otorgado (capital)', fmtMoney(capital))}
    ${fila('Total del crédito', fmtMoney(totalCredito))}
    ${fila('Interés', fmtMoney(interes))}
    ${fila('Tipo de crédito', esc(tipoDe(c).label))}
    ${fila('Días de pago', esc(diasPagoLabel(c)))}
    ${fila('Pago', fmtMoney(c.cuota_cents))}
    ${fila('Pagos realizados', `${fmtCuotas(Math.round(progreso * 100) / 100)} de ${totalPagosDe(c)}`)}
    ${fila('Pagos por cobrar', fmtCuotas(c.cuotas_restantes))}
    ${fila('Total pagado', fmtMoney(pagadoTotal))}
    ${condonadoTotal ? fila('Deuda condonada', fmtMoney(condonadoTotal)) : ''}
    ${fila('Saldo actual', fmtMoney(c.saldo_cents))}
    ${fila('Estado', estado)}
    ${c.direccion ? fila('Dirección', esc(c.direccion)) : ''}
    ${c.phone ? fila('WhatsApp', esc(c.phone)) : ''}
    ${(c.referencia_nombre || c.referencia_telefono) ? fila('Referencia', [c.referencia_nombre, c.referencia_telefono].filter(Boolean).map(esc).join(' · ')) : ''}
    ${c.referencia ? fila('Referencia (nota)', esc(c.referencia)) : ''}
    ${seccionCreditos}
  </div>`;
}

// ---------- Avance del día ----------
// La barra de avance vive SOLO en el menú lateral (ver drawerHtml, con los
// hooks data-progress para que se actualice en vivo al registrar pagos);
// la página de la cartera ya no trae tarjeta de avance (Víctor, 2026-12-01).

// ---------- Mora por saldo (indicador por cartera, definición pedida por Víctor) ----------
// Clientes en mora: los que van EN ATRASO acumulado (regla de CF,
// 2026-12-03: pagos programados según su(s) día(s) menos pagos
// equivalentes hechos; ver atrasoPagos en util.js). Monto en mora: el
// SALDO TOTAL actual de esos clientes (capital + interés completo, no
// solo la cuota del día).
// Porcentaje: monto en mora ÷ saldo total por recaudar de la cartera. Es una
// definición distinta de la mora del día (la de la conciliación), que sigue
// contando solo la cuota del día de quienes no dieron pago hoy.
function moraTexto(s) {
  if (!s.moraSaldoCents) return 'Mora: 0% · Sin mora';
  const n = s.moraClientes;
  return `Mora: ${s.pctMoraSaldo.toFixed(1)}% · ${fmtMoney(s.moraSaldoCents)} en mora · ${n} cliente${n === 1 ? '' : 's'}`;
}
function moraDetalle(s) {
  if (!s.moraSaldoCents) return 'Sin mora';
  const n = s.moraClientes;
  return `${fmtMoney(s.moraSaldoCents)} en mora · ${n} cliente${n === 1 ? '' : 's'}`;
}
function moraCardHtml(s) {
  const hay = s.moraSaldoCents > 0;
  return `<div class="card stat${hay ? ' mora-on' : ''}" data-mora-card><span>Mora</span><b data-mora-pct>${hay ? s.pctMoraSaldo.toFixed(1) : '0'}%</b><small data-mora-detalle>${moraDetalle(s)}</small></div>`;
}
function moraLineaHtml(s) {
  return `<div class="mora-line${s.moraSaldoCents > 0 ? ' alerta' : ''}">${moraTexto(s)}</div>`;
}
function diffSemanaHtml(d) {
  if (d === null || d === undefined) return '<span class="diff none">—</span>';
  if (d > 0) return `<span class="diff up">▲ +${d}</span>`;
  if (d < 0) return `<span class="diff down">▼ ${d}</span>`;
  return '<span class="diff same">— 0</span>';
}

// ================= Autenticación =================
app.get('/login', (req, res) => {
  if (req.user) return res.redirect('/');
  res.send(`<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Entrar — Crecimiento Futuro</title><link rel="stylesheet" href="/style.css">${PWA_HEAD}</head>
<body><main class="login-wrap">
  <div class="card login-card">
    <img src="/logo.png" alt="Crecimiento Futuro" class="login-logo">
    <h1>CRECIMIENTO FUTURO</h1>
    <p class="muted">Tablero de cobranza</p>
    ${req.query.err ? `<div class="flash error">${esc(req.query.err)}</div>` : ''}
    <form method="post" action="/login">
      <label>Usuario<input name="username" autocomplete="username" required></label>
      <label>Contraseña<input name="password" type="password" autocomplete="current-password" required></label>
      <button class="btn primary big" type="submit">Entrar</button>
    </form>
  </div>
</main></body></html>`);
});
app.post('/login', (req, res) => {
  const { username, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim());
  if (!user || !user.active || !auth.verifyPassword(password || '', user.password_hash)) {
    return res.redirect('/login?err=' + encodeURIComponent('Usuario o contraseña incorrectos.'));
  }
  const cookie = auth.createSession(user.id);
  logActividad(user, 'Inicio de sesión', '');
  res.setHeader('Set-Cookie', `rv_session=${encodeURIComponent(cookie)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`);
  res.redirect('/');
});
app.post('/logout', auth.requireLogin, (req, res) => {
  auth.destroySession(req.sessionCookie);
  res.setHeader('Set-Cookie', 'rv_session=; Path=/; HttpOnly; Max-Age=0');
  res.redirect('/login');
});
app.get('/cambiar-clave', auth.requireLogin, (req, res) => {
  res.send(layout(req, 'Mi contraseña', `
    <h1>Cambiar mi contraseña</h1>
    <div class="card">
      <form method="post" action="/cambiar-clave">
        ${csrfField(req)}
        <label>Contraseña actual<input type="password" name="actual" required autocomplete="current-password"></label>
        <label>Contraseña nueva<input type="password" name="nueva" required minlength="6" autocomplete="new-password"></label>
        <label>Confirmar la nueva<input type="password" name="confirmar" required minlength="6" autocomplete="new-password"></label>
        <button class="btn primary" type="submit">Guardar contraseña</button>
      </form>
    </div>`));
});
app.post('/cambiar-clave', auth.requireLogin, (req, res) => {
  const { actual, nueva, confirmar } = req.body;
  if (!auth.verifyPassword(actual || '', req.user.password_hash)) {
    return res.redirect(back('/cambiar-clave', { err: 'La contraseña actual no es correcta.' }));
  }
  if (String(nueva).length < 6) return res.redirect(back('/cambiar-clave', { err: 'La contraseña nueva debe tener al menos 6 caracteres.' }));
  if (nueva !== confirmar) return res.redirect(back('/cambiar-clave', { err: 'La confirmación no coincide.' }));
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(nueva), req.user.id);
  logActividad(req.user, 'Cambió su contraseña', '');
  res.redirect(back('/', { msg: 'Contraseña actualizada.' }));
});

// ---------- Círculo de avance (SVG) ----------
// El arco se llena según el porcentaje y el número va al centro, como en la
// app de referencia de Víctor. Se usa en las tarjetas de cartera del
// inicio.
function anillo(pct, color, etiqueta, detalle) {
  const p = Math.max(0, Math.min(100, pct || 0));
  const C = 163.4; // Circunferencia del círculo (r = 26).
  const off = (C * (1 - p / 100)).toFixed(1);
  return `<div class="anillo-item">
      <svg class="anillo" viewBox="0 0 64 64" aria-hidden="true">
        <circle class="anillo-fondo" cx="32" cy="32" r="26"></circle>
        <circle class="anillo-arco" cx="32" cy="32" r="26" stroke="${color}" stroke-dasharray="${C}" stroke-dashoffset="${off}"></circle>
        <text x="32" y="37" text-anchor="middle" class="anillo-pct">${p.toFixed(0)}%</text>
      </svg>
      <div class="anillo-info"><b>${etiqueta}</b><span>${detalle}</span></div>
    </div>`;
}

// ================= Inicio: carteras =================
// Entrada a la app: directo a la última cartera que el usuario abrió
// (users.last_portfolio_id, se guarda al entrar a su Ventas); si aún
// no tiene ninguna registrada o ya no tiene acceso a ella, entra a la
// PRIMERA de su lista. La lista completa de carteras vive en /carteras.
app.get('/', auth.requireLogin, (req, res) => {
  const portfolios = auth.accessiblePortfolios(req.user);
  if (!portfolios.length) return res.redirect('/carteras');
  const ultima = req.user.last_portfolio_id
    ? portfolios.find(p => p.id === req.user.last_portfolio_id)
    : null;
  res.redirect(`/cartera/${(ultima || portfolios[0]).id}`);
});

app.get('/carteras', auth.requireLogin, (req, res) => {
  stats.ensureWeeklySnapshots();
  const day = todayKey();
  const portfolios = auth.accessiblePortfolios(req.user);
  const cards = portfolios.map(p => {
    // El «hoy» de cada tarjeta es el día de su caja abierta (la caja no
    // rueda a medianoche); sin caja abierta se usa el día calendario y la
    // tarjeta se marca «Caja cerrada».
    const s = stats.statsCartera(p, stats.diaDeTrabajo(p.id) || day);
    const pct = s.esperado > 0 ? Math.min(100, (s.recaudado / s.esperado) * 100) : 0;
    const estadoCard = s.caja ? 'Día abierto' : (s.cerrado ? 'Día cerrado ✔' : 'Caja cerrada');
    return `<a class="card portfolio-card" href="/cartera/${p.id}">
      <h2>${esc(p.name)}</h2>
      <div class="big-num" data-count-cents="${s.recaudado}">${fmtMoney(s.recaudado)}</div>
      <div class="muted">recaudado hoy · ${s.conteos.activos} clientes${auth.esSupervision(req.user) ? ` · saldo por recaudar ${fmtMoney(s.saldoPorRecaudar)}` : ''}</div>
      <div data-progress data-recaudado-cents="${s.recaudado}" data-esperado-cents="${s.esperado}" data-cerrado="${s.cerrado ? 1 : 0}">
        <div class="progress mini"><div class="fill" data-fill style="width:0%"></div></div>
        <div class="muted"><b data-pct>${pct.toFixed(0)}%</b> del esperado de hoy · <span data-motivador></span></div>
      </div>
      <div class="card-rings">
        ${anillo(s.conteos.aVisitar > 0 ? (s.conteos.visitados / s.conteos.aVisitar) * 100 : 0, '#1d9e4b', 'Visitas hoy', `${s.conteos.visitados} de ${s.conteos.aVisitar} clientes`)}
        ${anillo(s.pctCobrado, '#0d2b52', 'Recaudo hoy', `${fmtMoney(s.recaudado)} de ${fmtMoney(s.esperado)}`)}
      </div>
      ${moraLineaHtml(s)}
      <div class="cartera-card-pie"><span class="rc-chip ${s.caja ? 'abierta' : s.cerrado ? 'info' : 'cerrada'}">${estadoCard}</span><span class="muted">Desembolsado hoy: ${fmtMoney(s.desembolsado)}</span></div>
    </a>`;
  }).join('');
  res.send(layout(req, 'Carteras', `
    <h1>Carteras</h1>
    <p class="muted">${esc(fmtFechaLarga(day))}</p>
    <div class="grid">${cards || '<p>No tienes carteras asignadas.</p>'}</div>
    ${auth.esSupervision(req.user) ? '<p><a class="btn" href="/resumen-carteras">🧾 Ver Resumen de carteras</a></p>' : ''}
  `));
});

// ================= Ventas (página de la cartera) =================
// ---------- Vista de la cartera (Ventas): datos compartidos ----------
// El día de trabajo de la cartera es el de su caja abierta: la caja NO
// rueda a medianoche, así que con la caja abierta desde ayer la página
// sigue mostrando y trabajando ese día. Sin caja abierta, la cartera
// queda en modo de consulta (solo lectura) con las cifras del día
// calendario. Estos datos los comparten la página de la cartera y el
// endpoint de actualización en vivo (/cartera/:id/estado), para que el
// refresco sin recargar pinte EXACTAMENTE lo mismo que una recarga.

// Panel de pagos por forma (Víctor, 2026-12-28): al tocar «Efectivo» o
// «Transferencia» en el recuadro de Ventas se despliega la lista de los
// pagos del día que entraron por esa forma, con su hora y monto. Un
// pago mixto aparece en las dos listas, cada una con su parte.
function formaPanelHtml(s, pagosDia) {
  const partes = (pagosDia || []).map(p => ({ p, d: desglosePago(p) }));
  const bloque = (esTransf) => {
    const ps = partes.filter(x => esTransf ? x.d.transferencia > 0 : x.d.efectivo > 0);
    const monto = (x) => esTransf ? x.d.transferencia : x.d.efectivo;
    const tot = ps.reduce((a, x) => a + monto(x), 0);
    const filas = ps.length
      ? ps.map(x => '<div class="fp-row"><span class="fp-nom">' + esc(x.p.client_name) + '</span><span class="fp-hora">' + esc(String(x.p.created_at || '').slice(11, 16)) + '</span><b>' + fmtMoney(monto(x)) + '</b></div>').join('')
      : '<p class="fp-vacio">Sin pagos ' + (esTransf ? 'por transferencia' : 'en efectivo') + ' hoy.</p>';
    return '<div class="fp-lista" data-lista-forma="' + (esTransf ? 'transferencia' : 'efectivo') + '" hidden><div class="fp-head">' + (esTransf ? 'Pagos por transferencia' : 'Pagos en efectivo') + ' · ' + ps.length + ' · ' + fmtMoney(tot) + '</div>' + filas + '</div>';
  };
  return bloque(false) + bloque(true);
}
function vistaCartera(portfolio) {
  const caja = stats.cajaAbierta(portfolio.id);
  const day = caja ? caja.day_key : todayKey();
  const s = stats.statsCartera(portfolio, day);
  const soloLectura = !caja;
  const activos = s.activosAhora;
  // Los condonados de hoy (saldo $0 por una condonación total de hoy) se
  // quedan visibles en la lista mientras el día está abierto, con su
  // leyenda de «Venta condonada» (Víctor, 2026-12-01). Al cerrar el día
  // salen de la lista y quedan solo en «Ya terminaron», como cualquier
  // terminado; su estado de cuenta sigue accesible desde ahí.
  const condonadosHoy = s.cerrado ? [] : s.terminadosHoy.filter(c => c.termino_motivo === 'condonacion');
  const idsCondonadosHoy = new Set(condonadosHoy.map(c => c.id));
  // Los que LIQUIDARON hoy con pagos (venta saldada) también se quedan
  // visibles en la lista mientras el día está abierto, con su sello
  // «Venta saldada» y su «Quitar pago» a la mano (Víctor, 2026-12-03:
  // «si la venta se salda no la quites automáticamente… que aparezca
  // venta saldada y una vez cerrado el día desaparecerá de la lista»).
  // Antes, al llegar el saldo a $0 el cliente salía de Ventas en el
  // acto y un pago duplicado ya no se podía corregir desde la lista
  // (el caso de Jorge Libert en la cartera de Mayra). Al cerrar el día
  // salen de la lista y quedan en «Ya terminaron», como siempre.
  const saldadosHoy = s.cerrado ? [] : s.terminadosHoy.filter(c => c.termino_motivo !== 'condonacion');
  const idsSaldadosHoy = new Set(saldadosHoy.map(c => c.id));
  // Terminados de hoy que NO se repiten en «Ya terminaron» porque ya
  // van en la lista principal (condonados y saldados de hoy).
  const idsOcultarTerminados = new Set([...idsCondonadosHoy, ...idsSaldadosHoy]);
  // Crecimiento Futuro: la lista de Ventas muestra a TODOS los clientes
  // activos de la cartera (instrucción de Víctor, 2026-12-03 por la
  // tarde: «quiero que aparezcan todos, pero marcados los días que les
  // toca, por si algún cliente quiere adelantar»). Antes la lista era
  // solo la de «por visitar hoy» (los que les toca pagar hoy, más los
  // ya atendidos hoy) y en las carteras Semanal/2x15 se veían pocos
  // clientes (Luis mostraba 23 de 68 un jueves; Rafaela, 10 de 63).
  // Ahora cada tarjeta trae marcado su día o días de pago (ver
  // marcaDiasPago y la insignia «Hoy» en clienteCardHtml) y el orden
  // pone primero a los que les toca HOY — la ruta del día se sigue
  // viendo de un vistazo — y después a los demás por su próximo día
  // de pago y el orden de siempre (cuotas restantes, nombre).
  // Registrar un pago a un cliente que hoy NO le toca es un pago
  // normal del día (ver la nota en la hoja del cliente): entra a lo
  // recaudado y a la caja y baja su saldo/cuotas al momento, y en el
  // atraso acumulado cuenta como pago hecho que cubre su próximo día
  // programado; lo ESPERADO del día NO cambia (sigue siendo solo la
  // suma de los que les toca hoy, statsCartera no se tocó).
  const idsAtendidosHoy = new Set([
    ...s.pagos.map(x => x.client_id), ...s.marcas.map(x => x.client_id),
    ...s.desembolsos.map(x => x.client_id), ...s.adelantos.map(x => x.client_id),
    ...s.condonaciones.map(x => x.client_id),
  ]);
  const porVisitarHoy = activos.filter(c => tocaPagar(c, day) || idsAtendidosHoy.has(c.id));
  const diasHastaProximoPago = (c) => {
    for (let i = 1; i <= 7; i++) if (tocaPagar(c, addDaysKey(day, i))) return i;
    return 8;
  };
  const listaClientes = activos.slice().sort((a, b) => {
    const ga = tocaPagar(a, day) ? 0 : 1;
    const gb = tocaPagar(b, day) ? 0 : 1;
    if (ga !== gb) return ga - gb;
    if (ga === 1) return diasHastaProximoPago(a) - diasHastaProximoPago(b);
    return 0;
  }).concat(condonadosHoy, saldadosHoy);
  const idsPagaron = new Set(s.pagos.map(p => p.client_id));
  const idsPagaronAdelanto = new Set(s.pagadosConAdelanto || []);
  // «Pagaron» se cuenta sobre la lista completa con el mismo predicado
  // que el navegador aplica a las tarjetas (data-status «pagado»: pagó
  // o quedó cubierto por adelanto, y no es un condonado de hoy, cuya
  // tarjeta lleva estado «condonado»): así cuentan también los
  // saldados de hoy, que ya no están en activos.
  const nPagaron = listaClientes.filter(c => (idsPagaron.has(c.id) || idsPagaronAdelanto.has(c.id)) && !idsCondonadosHoy.has(c.id)).length;
  const nNoPagaron = s.sinPago.length;
  // Conteo del chip «Sin registrar» de la lista: las tarjetas cuyo
  // estado de hoy es «sin-registrar» (sin pago, sin marca, sin
  // adelanto y sin condonación total de hoy), el MISMO predicado con
  // que el navegador reconteo los chips desde los data-* de las
  // tarjetas, para que el conteo del servidor y el del navegador
  // coincidan. Con la lista completa incluye también a los clientes
  // que hoy no les toca pagar y aún no se registran. (El «Sin
  // registrar» del Resumen del día y del menú lateral es otro: el de
  // la ruta de hoy, s.sinRegistrar, solo los que les toca pagar hoy.)
  const idsMarcasHoy = new Set(s.marcas.map(m => m.client_id));
  const nSinRegistrar = listaClientes.filter(c => !idsPagaron.has(c.id) && !idsPagaronAdelanto.has(c.id) && !idsMarcasHoy.has(c.id) && !idsCondonadosHoy.has(c.id)).length;
  const nCriticos = activos.filter(c => (s.atrasoPorCliente[c.id] || 0) >= 2).length;
  // «Nuevos» cuenta igual que el data-nuevo de las tarjetas: altas de hoy y
  // clientes con desembolso de hoy (incluye redesembolsos).
  const idsDesembolsoHoy = new Set(s.desembolsos.map(d => d.client_id));
  const nNuevos = listaClientes.filter(c => c.created_at === day || idsDesembolsoHoy.has(c.id)).length;
  // Conteo del filtro «Condonaciones»: clientes de la lista con alguna
  // condonación registrada hoy (parcial o total). Se cuenta solo sobre la
  // lista visible, igual que el reconteo del navegador (data-cond).
  const idsLista = new Set(listaClientes.map(c => c.id));
  const idsCondonacionesHoy = new Set(s.condonaciones.filter(cd => idsLista.has(cd.client_id)).map(cd => cd.client_id));
  const nCondonaciones = idsCondonacionesHoy.size;
  // Conteo del filtro «Adelantos»: clientes de la lista cubiertos por
  // adelanto hoy (su marca se registró hoy y hoy no pagan). Mismo
  // criterio que el data-adelanto de las tarjetas y su reconteo.
  const nAdelantos = listaClientes.filter(c => idsPagaronAdelanto.has(c.id)).length;
  // Conteo del chip «Todos»: desde 2026-12-03 «Todos» ya no es la lista
  // completa, sino solo los clientes SIN registro hoy (los pendientes):
  // sin pago, sin marca, sin adelanto y sin condonación de hoy. Mismo
  // criterio que el predicado del navegador sobre los data-* de las
  // tarjetas (data-status «sin-registrar», data-cond y data-adelanto en
  // 0), para que el conteo del servidor y el reconteo coincidan. Con la
  // lista completa de activos (2026-12-03), «Todos» muestra a todos los
  // pendientes de registrar, les toque pagar hoy o no.
  // Desde 2026-12-30 (Víctor): los clientes NUEVOS (el mismo criterio
  // del chip «Nuevos»: alta de hoy o desembolso de hoy) NO cuentan en
  // «Todos» ni aparecen en ese apartado, para que no se confundan con
  // la ruta de cobro; se consultan solo en «Nuevos».
  const nPendientes = listaClientes.filter(c => !idsPagaron.has(c.id) && !idsPagaronAdelanto.has(c.id) && !idsMarcasHoy.has(c.id) && !idsCondonacionesHoy.has(c.id) && !idsCondonadosHoy.has(c.id) && !(c.created_at === day || idsDesembolsoHoy.has(c.id))).length;
  return {
    caja, day, s, soloLectura, activos, porVisitarHoy, condonadosHoy, idsCondonadosHoy, saldadosHoy, idsSaldadosHoy, idsOcultarTerminados, listaClientes,
    conteos: { nPagaron, nNoPagaron, nSinRegistrar, nCriticos, nNuevos, nCondonaciones, nAdelantos, nPendientes },
  };
}

// La lista de terminados ya NO va al final de Ventas (Víctor,
// 2026-12-17: está de más ahí): los créditos cerrados se consultan en
// el apartado «✅ Terminados» de las Opciones de la cartera
// (/cartera/:id/terminados). Los terminados de hoy —condonados y
// saldados— siguen en la lista principal de Ventas mientras el día
// está abierto, con su sello en «Pagaron» (ver listaClientes).

// Sello de versión de la vista de la cartera: cambia cuando cambia
// cualquier dato que la página muestra (pagos, marcas, desembolsos,
// condonaciones, adelantos, movimientos manuales, saldos/estados/fotos
// de los clientes visibles y terminados, semáforo, cierre del día o
// estado de la caja). El endpoint de actualización en vivo lo compara
// con el sello de la página abierta: si es el mismo, responde mínimo y
// el navegador no toca nada; si cambió, manda la vista nueva completa.
function selloVistaCartera(v, cuadre) {
  const s = v.s;
  const fotoFp = (c) => (c.foto ? `${String(c.foto).length}:${String(c.foto).slice(-16)}` : '');
  const fp = {
    day: v.day,
    cerrado: s.cerrado ? 1 : 0,
    caja: v.caja ? [v.caja.id, v.caja.day_key, v.caja.opened_at] : null,
    pagos: s.pagos.map(p => [p.id, p.client_id, p.amount_cents, p.metodo || '', p.applied, p.saldo_antes_cents == null ? 0 : 1, p.efectivo_cents || 0, p.transferencia_cents || 0]),
    marcas: s.marcas.map(m => [m.id, m.client_id, m.reason]),
    desembolsos: s.desembolsos.map(d => [d.id, d.client_id, d.monto_cents, d.cuota_cents]),
    condonaciones: s.condonaciones.map(cd => [cd.id, cd.client_id, cd.amount_cents]),
    adelantos: s.adelantos.map(a => [a.id, a.client_id]),
    manuales: (cuadre && cuadre.manuales ? cuadre.manuales : []).map(m => [m.id, m.tipo, m.monto_cents, m.descripcion, m.created_at]),
    clientes: v.listaClientes.map(c => [c.id, c.name, c.direccion || '', c.phone || '', c.fecha_desembolso, c.created_at || '', c.saldo_cents, c.cuota_cents, c.cuotas_restantes, c.termino_day_key || '', c.termino_motivo || '', c.tipo_credito || '', c.dia_pago || '', c.dia_pago2 || '', fotoFp(c)]),
    terminados: s.terminados.map(c => [c.id, c.name, c.termino_day_key || '', c.termino_motivo || '']),
    faltas: s.faltasPorCliente,
    atraso: s.atrasoPorCliente,
    esperado: s.esperado,
    recaudado: s.recaudado,
  };
  return crypto.createHash('sha256').update(JSON.stringify(fp)).digest('hex').slice(0, 32);
}

app.get('/cartera/:id', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  // Última cartera del usuario: queda guardada para que la próxima
  // vez que entre a la app abra directo aquí (ver la ruta «/»).
  if (req.user.last_portfolio_id !== portfolio.id) {
    db.prepare('UPDATE users SET last_portfolio_id = ? WHERE id = ?').run(portfolio.id, req.user.id);
    req.user.last_portfolio_id = portfolio.id;
  }
  stats.ensureWeeklySnapshots();
  const v = vistaCartera(portfolio);
  const { caja, day, s, soloLectura, idsCondonadosHoy, idsOcultarTerminados, listaClientes } = v;
  const { nPagaron, nNoPagaron, nSinRegistrar, nCriticos, nNuevos, nCondonaciones, nAdelantos, nPendientes } = v.conteos;
  req.drawerData = { portfolio, s };
  // La lista se muestra completa: el buscador y los filtros de estado de hoy
  // trabajan en el navegador sobre las tarjetas (ver public/app.js).
  // Sello de la vista tal como se sirve: la actualización en vivo lo
  // compara para saber si lo que la página muestra ya cambió en el
  // servidor (ver el endpoint /cartera/:id/estado).
  const selloPagina = selloVistaCartera(v, cuadreCaja(portfolio.id, day, s));
  // Dar de alta un cliente es otorgar un crédito: solo la cuenta maestra.
  // «Nueva Venta» (Víctor, 2026-12-02): el botón flotante «+» abre la
  // pantalla completa estilo la app de referencia, que REEMPLAZA al
  // formulario de alta anterior. Sección CLIENTE: el campo «Seleccionar
  // cliente» abre su propia pantalla con buscador, la tarjeta «Crear
  // cliente» y la lista de TODAS las personas registradas (de todas las
  // carteras, incluidas las sin crédito); elegir una enlaza la venta a
  // su registro (renovación, sin recapturar datos) y «Crear cliente»
  // abre el mismo formulario de datos personales del «+» de Clientes y
  // deja a la persona creada y seleccionada. Sección CONDICIONES: tipo
  // de cobro SEMANAL fijo (sin diario), fecha de la venta (día de la
  // caja, editable), primer cobro informativo (+7 días) y monto
  // otorgado; el pie trae el resumen en vivo (valor neto, el interés del tipo elegido,
  // su total y su nº de pagos). Guardar usa el MISMO endpoint y las mismas
  // reglas de siempre (POST /cartera/:id/clientes): solo cambia la
  // interfaz y el flujo (ver public/app.js).
  // Tipos al vender (Víctor, 2026-12-03; por ID de cartera desde el
  // 2026-12-21, ver tiposVentaDe en src/util.js): la cartera 7 (Antonio
  // Eslava) ofrece SOLO Semanal y 2x15 — y su Semanal trae selector de
  // interés 52% / 44% preferencial —; la de Rafaela Ficachi, los tres
  // tipos; en todas las demás la venta es únicamente DIARIO — sin
  // selector y sin pedir día, porque el Diario cobra de lunes a
  // viernes — y el servidor lo impone igual en el alta.
  // Fecha de desembolso elegible (Víctor, 2026-12-08): el campo viene
  // preseleccionado con el día de la caja abierta, pero la maestra puede
  // escoger un día ANTERIOR (una venta hecha la semana pasada que se
  // registra hoy): el crédito nace con esa fecha y todo su calendario
  // (primer pago, vencimientos, atraso) se calcula desde ahí. El egreso
  // del desembolso se queda en la caja abierta actual (el renglón de
  // disbursements lleva el day_key de la caja, no el de la fecha
  // elegida) y la fecha nunca puede ser posterior al día de la caja
  // (el servidor lo valida; el input trae max = día de la caja). El
  // resumen en vivo ya recalcula el primer cobro desde la fecha
  // elegida según el tipo y el/los día(s) de pago (ver public/app.js).
  const tiposVenta = tiposVentaDe(portfolio);
  const tiposCompletos = tiposVenta.length > 1;
  const selectorTasaSemanal = carteraSelectorTasaSemanal(portfolio);
  const TXT_TIPO_VENTA = {
    diario: 'Diario — 25 pagos, lunes a viernes · interés 37.5%',
    semanal: 'Semanal — 8 pagos · interés 52%',
    '2x15': '2x15 — 15 pagos, dos por semana · interés 57.5%',
  };
  const optTipoVenta = tiposVenta.map(k => `<option value="${k}"${k === 'semanal' ? ' selected' : ''}>${TXT_TIPO_VENTA[k]}</option>`).join('\n          ');
  const primerCobroVenta = tiposCompletos ? addDaysKey(day, 7) : (primerDiaPago({ fecha_desembolso: day, tipo_credito: 'diario' }) || addDaysKey(day, 1));
  const agregarClienteHtml = (req.user.role !== 'admin' || soloLectura) ? '' : `
    <button type="button" class="fab" id="venta-add" aria-label="Nueva venta">+</button>
    <div class="mov-overlay" id="venta-overlay" hidden>
      <div class="mov-form-head">
        <button type="button" class="sheet-head-btn" id="venta-cancel">‹ Volver</button>
        <div class="mov-form-title">Nueva Venta</div>
        <button type="submit" form="form-venta" class="sheet-save">✓ Guardar</button>
      </div>
      <form method="post" action="/cartera/${portfolio.id}/clientes" id="form-venta">
        ${csrfField(req)}
        <input type="hidden" name="persona_id" id="venta-persona-id" value="">
        <input type="hidden" name="name" id="venta-name" value="">
        <input type="hidden" name="phone" id="venta-phone" value="">
        <input type="hidden" name="direccion" id="venta-direccion" value="">
        <input type="hidden" name="referencia_nombre" id="venta-ref-nombre" value="">
        <input type="hidden" name="referencia_telefono" id="venta-ref-telefono" value="">
        <input type="hidden" name="modo" value="credito">
        <div class="venta-sec">Cliente</div>
        <button type="button" class="venta-cliente-campo" id="venta-cliente-campo">
          <span class="venta-cliente-txt" id="venta-cliente-txt">👤 Seleccionar cliente</span>
          <span class="venta-cliente-flecha">›</span>
        </button>
        <div id="venta-cliente-detalle" class="venta-cliente-detalle" hidden></div>
        <p class="venta-aviso" id="venta-aviso" hidden></p>
        <div class="venta-sec">Condiciones</div>
        ${tiposCompletos ? `
        <div class="campo-card"><div class="campo-ico">📅</div><div class="campo-main"><div class="campo-label">Tipo de crédito</div><select class="campo-input" name="tipo_credito" id="venta-tipo">
          ${optTipoVenta}
        </select></div></div>
        ${selectorTasaSemanal ? `
        <div class="campo-card" id="venta-tasa-card"><div class="campo-ico">%</div><div class="campo-main"><div class="campo-label">Interés del crédito semanal</div><select class="campo-input" name="tasa_semanal" id="venta-tasa">
          <option value="52" selected>52% — el de siempre</option>
          <option value="44">44% — preferencial</option>
        </select></div></div>` : ''}
        <div class="campo-card" id="venta-dia1-card"><div class="campo-ico">🗓️</div><div class="campo-main"><div class="campo-label" id="venta-dia1-label">Día de pago del cliente</div><select class="campo-input" name="dia_pago" id="venta-dia-pago">
          <option value="">Elige el día…</option><option value="1">Lunes</option><option value="2">Martes</option><option value="3">Miércoles</option><option value="4">Jueves</option><option value="5">Viernes</option>
        </select></div></div>
        <div class="campo-card" id="venta-dia2-card" hidden><div class="campo-ico">🗓️</div><div class="campo-main"><div class="campo-label">Segundo día de pago (2x15)</div><select class="campo-input" name="dia_pago2" id="venta-dia-pago2">
          <option value="">Elige el día…</option><option value="1">Lunes</option><option value="2">Martes</option><option value="3">Miércoles</option><option value="4">Jueves</option><option value="5">Viernes</option>
        </select></div></div>` : `
        <div class="campo-card"><div class="campo-ico">📅</div><div class="campo-main"><div class="campo-label">Tipo de crédito</div><div class="campo-fijo">Diario — 25 pagos, lunes a viernes · interés 37.5%</div><input type="hidden" name="tipo_credito" id="venta-tipo" value="diario"></div></div>`}
        <div class="campo-card"><div class="campo-ico">🗓️</div><div class="campo-main"><div class="campo-label">Fecha de desembolso</div><input class="campo-input" type="date" name="fecha" id="venta-fecha" value="${day}" max="${day}"></div></div>
        <div class="campo-card"><div class="campo-ico">🔔</div><div class="campo-main"><div class="campo-label">Primer cobro</div><div class="campo-fijo" id="venta-primer-cobro">${esc(fmtFechaCorta(primerCobroVenta))}</div></div></div>
        <div class="campo-card"><div class="campo-ico">💵</div><div class="campo-main"><div class="campo-label">Monto otorgado $</div><input class="campo-input" type="number" name="monto" id="venta-monto" step="0.01" min="0" inputmode="decimal" placeholder="0.00"></div></div>
        <div class="venta-pie" id="venta-pie">
          <div class="venta-pie-row"><span>Valor neto</span><b id="vp-neto">$0.00</b></div>
          <div class="venta-pie-row"><span id="vp-interes-label">Interés (${tiposCompletos ? '52%' : '37.5%'})</span><b id="vp-interes">$0.00</b></div>
          <div class="venta-pie-row total"><span>Total a pagar</span><b id="vp-total">$0.00</b></div>
          <div class="venta-pie-row"><span>Pagos</span><b id="vp-cuotas">${tiposCompletos ? '8' : '25'} pagos de $0.00</b></div>
          <div class="venta-pie-row"><span>Primera cuota</span><b id="vp-primera">${esc(fmtFechaCorta(primerCobroVenta))}</b></div>
        </div>
        <button class="btn primary big" type="submit">Guardar venta</button>
      </form>
    </div>
    <div class="mov-overlay" id="selector-overlay" hidden>
      <div class="mov-form-head">
        <button type="button" class="sheet-head-btn" id="selector-cancel">‹ Volver</button>
        <div class="mov-form-title">Seleccionar cliente</div>
      </div>
      <div class="cc-search">
        <input type="search" id="sel-buscar" placeholder="Buscar cliente" autocomplete="off">
      </div>
      <button type="button" class="sel-crear-card" id="sel-crear">
        <span class="sel-crear-ico">➕</span>
        <span class="sel-crear-txt"><b>Crear cliente</b><span>Si no está en la lista, créalo aquí</span></span>
      </button>
      <div class="sel-lista" id="sel-lista"><p class="muted">Cargando clientes…</p></div>
    </div>
    <div class="mov-overlay" id="crear-overlay" hidden>
      <div class="mov-form-head">
        <button type="button" class="sheet-head-btn" id="crear-cancel">‹ Volver</button>
        <div class="mov-form-title">Crear cliente</div>
        <button type="button" class="sheet-save" id="crear-guardar">Guardar</button>
      </div>
      <form id="form-crear-persona" data-cartera="${portfolio.id}">
        <p class="muted">Solo los datos de la persona. Al guardar queda registrada y <b>seleccionada para esta venta</b>; el crédito se captura en la pantalla de la venta.</p>
        ${camposPersonaHtml({}, true)}
        <div id="crear-aviso" class="aviso-duplicado" hidden></div>
        <button class="btn primary big" type="button" id="crear-guardar-2">Guardar y seleccionar</button>
      </form>
    </div>`;

  res.send(layout(req, portfolio.name, `
    <p><a href="/carteras">← Carteras</a></p>
    <div class="ventas-hero">
      <div class="ventas-hero-fondo"><img class="ventas-hero-logo" src="/logo-blanco.png" alt="" aria-hidden="true"></div>
      <div class="ventas-hero-cont">
      <div class="ventas-hero-cabecera">
    <div class="cartera-switch" id="cartera-switch">
      <button type="button" class="cartera-switch-btn" id="cartera-switch-btn" aria-haspopup="true" aria-expanded="false" aria-label="Cambiar de cartera"><span class="cartera-switch-nombre">${esc(portfolio.name)}</span><span class="cartera-switch-flecha">▾</span></button>
      <div class="cartera-switch-lista" id="cartera-switch-lista" hidden>
        ${auth.accessiblePortfolios(req.user).map(p => p.id === portfolio.id
          ? `<span class="cartera-switch-item actual"><span class="cs-check">✓</span>${esc(p.name)}</span>`
          : `<a class="cartera-switch-item" href="/cartera/${p.id}"><span class="cs-check"></span>${esc(p.name)}</a>`).join('')}
      </div>
    </div>
    <script>
    // Selector de cartera: su enlace vive AQUÍ, en la propia página, y no
    // en app.js (corrección 2026-12-02). Las páginas se sirven red-primero
    // (siempre frescas), pero app.js viaja en el caché del service worker
    // y puede llegar una versión vieja junto con el HTML nuevo: en el
    // iPhone de Víctor el botón quedaba sin ningún enlace y los toques
    // solo hacían el zoom de doble toque de iOS, sin desplegar la lista.
    // Este script se enlaza ANTES que app.js y usa
    // stopImmediatePropagation, así que aunque un app.js viejo en caché
    // también enlace el botón, el estado cambia una sola vez por toque.
    (function () {
      var btn = document.getElementById('cartera-switch-btn');
      var lista = document.getElementById('cartera-switch-lista');
      var wrap = document.getElementById('cartera-switch');
      if (!btn || !lista) return;
      function poner(abrir) {
        lista.hidden = !abrir;
        btn.setAttribute('aria-expanded', abrir ? 'true' : 'false');
        if (wrap) wrap.classList.toggle('abierto', abrir);
      }
      btn.addEventListener('click', function (e) {
        e.stopImmediatePropagation();
        e.stopPropagation();
        poner(lista.hidden);
      });
      lista.addEventListener('click', function (e) { e.stopPropagation(); });
      document.addEventListener('click', function () { poner(false); });
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape') poner(false); });
    })();
    </script>
      <div class="drow"><span>Día</span><b>${esc(fmtFechaLarga(day))}</b></div>
      <div class="cartera-estado-pie">${caja ? `<span class="rc-chip abierta">🟢 Caja abierta desde ${esc(fmtFechaHora(caja.opened_at))}</span>` : s.cerrado ? '<span class="rc-chip info">Día cerrado ✔</span>' : '<span class="rc-chip cerrada">🔒 Caja cerrada</span>'}</div>
      </div>
        <div class="ventas-hero-label">RECAUDADO HOY</div>
        <div class="ventas-hero-cifra"><b data-forma="recaudado">${fmtMoney(s.recaudado)}</b></div>
        <div class="ventas-hero-pagos">Pagos hoy: <b data-forma="pagaron">${s.conteos.pagaronClientes}</b> de <b data-forma="esperados">${s.conteos.esperados}</b></div>
        <div class="ventas-hero-pastillas">
          <div class="ventas-hero-pastilla" data-ver-forma="efectivo"><span>EFECTIVO</span><b data-forma="efectivo">${fmtMoney(s.recaudadoEfectivo)}</b></div>
          <div class="ventas-hero-pastilla" data-ver-forma="transferencia"><span>TRANSFERENCIA</span><b data-forma="transferencia">${fmtMoney(s.recaudadoTransferencia)}</b></div>
        </div>
      </div>
    </div>
    ${soloLectura ? `<div class="card caja-cerrada-aviso"><b>🔒 Caja cerrada.</b> <span>Esta cartera está en modo de consulta: no se pueden registrar pagos, marcas ni movimientos hasta que se abra la caja. ${req.user.role === 'admin' ? 'Ábrela desde <b>Resumen de carteras</b>.' : 'Víctor la abre desde su panel de carteras.'}</span></div>` : ''}
    <div class="forma-panel" id="forma-panel" hidden>${formaPanelHtml(s, stats.pagosDelDia(portfolio.id, day))}</div>
    ${req.user.role === 'asesor' ? bonoQuincenaHtml(portfolio) : ''}
    <div class="actions-row">
      <a class="btn" href="/cartera/${portfolio.id}/corte">Corte del día</a>
    </div>

${agregarClienteHtml}

    <h2 id="clientes-titulo">Clientes (${listaClientes.length})</h2>
    <div class="sticky-tools">
      <div class="cc-search">
        <input type="search" id="buscar-cliente" placeholder="Buscar cliente..." value="${esc(req.query.q || '')}" autocomplete="off">
      </div>
      <div class="chips-row" id="chips-filtro">
        <button type="button" class="fchip active" data-filter="todos">Todos <b data-count="todos">${nPendientes}</b></button>
        <button type="button" class="fchip" data-filter="pagado">Pagaron <b data-count="pagado">${nPagaron}</b></button>
        <button type="button" class="fchip" data-filter="nopago">No pagaron <b data-count="nopago">${nNoPagaron}</b></button>
        <button type="button" class="fchip" data-filter="sin-registrar">Sin registrar <b data-count="sin-registrar">${nSinRegistrar}</b></button>
        <button type="button" class="fchip nuevo" data-filter="nuevos">Nuevos <b data-count="nuevos">${nNuevos}</b></button>
        <button type="button" class="fchip cond" data-filter="condonaciones">Condonaciones <b data-count="condonaciones">${nCondonaciones}</b></button>
        <button type="button" class="fchip adelanto" data-filter="adelantos">Adelantos <b data-count="adelantos">${nAdelantos}</b></button>
        <button type="button" class="fchip crit" data-filter="criticos">Críticos <b data-count="criticos">${nCriticos}</b></button>
      </div>
      <div class="orden-row" id="orden-row">
        <span class="orden-label">Ordenar por:</span>
        <button type="button" class="ochip" data-orden="mas-restan">Más pagos restantes</button>
        <button type="button" class="ochip" data-orden="menos-restan">Menos pagos restantes</button>
        <button type="button" class="ochip" data-orden="hora-pago">Hora de pago</button>
      </div>
    </div>
    <div id="lista-clientes" data-sello="${selloPagina}" data-day="${day}" data-cerrado="${s.cerrado ? 1 : 0}" data-caja="${caja ? 1 : 0}">
    ${listaClientes.map(c => clienteCardHtml(req, c, s, soloLectura)).join('') || '<p class="muted">Sin clientes.</p>'}
    </div>
    <p class="muted" id="sin-resultados" hidden>Ningún cliente coincide con el filtro.</p>
    <div class="sheet-overlay" id="sheet-overlay" hidden></div>
    <div class="sheet" id="client-sheet" hidden>
      <div class="sheet-head">
        <button type="button" class="sheet-head-btn" id="sheet-back" hidden>‹ Volver</button>
        <div class="sheet-titles"><div class="sheet-title" id="sheet-title"></div><div class="sheet-sub" id="sheet-sub"></div></div>
        <button type="button" class="sheet-x" id="sheet-close" aria-label="Cerrar">✕</button>
        <button type="button" class="sheet-save" id="sheet-save" hidden>Guardar</button>
      </div>
      <div class="sheet-body" id="sheet-body"></div>
      <button type="button" class="sheet-cancel" id="sheet-cancel">Cancelar</button>
    </div>
  `));
});

// ============ Actualización en vivo de la vista de la cartera ============
// La página de la cartera abierta consulta este endpoint cada ~20 s con
// el sello de lo que está mostrando (Víctor, 2026-12-03: «cuando estoy
// dentro de una cartera y el asesor está agregando pagos no se me
// actualizan automáticamente»). Si nada cambió, la respuesta es mínima
// ({ cambiado: false }) y el navegador no toca la página. Si algo cambió
// (un pago, una marca, un adelanto, un movimiento, un alta registrados
// por OTRA persona), manda las tarjetas ya renderizadas con la misma
// función de la página y los mismos totales que usa el registro de pago
// en vivo, para repintar SIN recargar: la conciliación y los totales del
// refresco son los de una recarga normal porque salen del mismo cálculo
// (vistaCartera + statsCartera + cuadreCaja).

app.get('/cartera/:id/estado', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  res.set('Cache-Control', 'no-store');
  const v = vistaCartera(portfolio);
  const s = v.s;
  const cuadre = cuadreCaja(portfolio.id, v.day, s);
  const sello = selloVistaCartera(v, cuadre);
  if (String(req.query.sello || '') === sello) {
    return res.json({ ok: true, sello, cambiado: false });
  }
  res.json({
    ok: true,
    cambiado: true,
    sello,
    dayKey: v.day,
    cerrado: s.cerrado,
    cajaAbierta: !!v.caja,
    totalClientes: v.listaClientes.length,
    cardsHtml: v.listaClientes.map(c => clienteCardHtml(req, c, s, v.soloLectura)).join('') || '<p class="muted">Sin clientes.</p>',
    formasHtml: formaPanelHtml(s, stats.pagosDelDia(portfolio.id, v.day)),
    // Mismos totales que la respuesta en vivo del registro de pago: la
    // tira de efectivo/transferencia, las bandas «DINERO DEL DÍA» del
    // menú lateral y la barra de avance se repintan con actualizarTotales.
    stats: {
      recaudado: s.recaudado, esperado: s.esperado, desembolsado: s.desembolsado,
      recaudadoEfectivo: s.recaudadoEfectivo, recaudadoTransferencia: s.recaudadoTransferencia,
      saldoCaja: cuadre.saldo, ingMan: cuadre.ingMan, egrMan: cuadre.egrMan,
      movimientosHtml: movManualesListaHtml(cuadre),
      // El saldo total por recaudar de la cartera solo viaja a la
      // supervisión (cuenta maestra y coordinador), nunca al asesor.
      ...(auth.esSupervision(req.user) ? { saldoPorRecaudar: s.saldoPorRecaudar } : {}),
      pctCobrado: s.pctCobrado, cerrado: s.cerrado,
      moraSaldoCents: s.moraSaldoCents, pctMoraSaldo: s.pctMoraSaldo, moraClientes: s.moraClientes,
      pagaronClientes: s.conteos.pagaronClientes, esperadosHoy: s.conteos.esperados,
    },
    // Conteos del menú lateral (renglones con data-drow) y su mora.
    drawer: {
      clientes: s.conteos.activos, pagaron: s.conteos.pagaron,
      noDieronPago: s.conteos.noDieronPago, sinRegistrar: s.conteos.sinRegistrar,
      esperado: s.esperado,
      moraPct: s.moraSaldoCents ? `${s.pctMoraSaldo.toFixed(1)}%` : '0%',
      moraHay: s.moraSaldoCents > 0,
    },
  });
});

// ================= Acciones de cliente =================
// Foto de una persona: la suya si la trae, o la de su crédito más
// reciente que tenga foto (la foto se captura por cliente en Editar).
function fotoDePersona(p) {
  if (p.foto) return p.foto;
  const row = db.prepare(`SELECT foto FROM clients WHERE persona_id = ? AND foto IS NOT NULL
                          ORDER BY fecha_desembolso DESC, id DESC LIMIT 1`).get(p.id);
  return row ? row.foto : null;
}
// Forma de una persona para los buscadores (renovaciones y la pantalla
// «Seleccionar cliente» de Nueva Venta): en qué carteras ha estado, si
// tiene un crédito activo ahora (aviso, no bloqueo: puede ser el caso
// en que el saldo anterior se descuenta del nuevo desembolso) y si aún
// no tiene ningún crédito («Sin crédito», registrada desde «Clientes»).
function personaBuscador(p) {
  const creditos = creditosDePersona(p.id, 0);
  const activos = creditos.filter(cr => cr.activo);
  const activo = activos[0] || null;
  return {
    id: p.id,
    nombre: p.nombre,
    phone: p.phone || '',
    direccion: p.direccion || '',
    referencia: p.referencia || '',
    referencia_nombre: p.referencia_nombre || '',
    referencia_telefono: p.referencia_telefono || '',
    tieneFoto: !!fotoDePersona(p),
    carteras: [...new Set(creditos.map(cr => cr.cartera))],
    numCreditos: creditos.length,
    activoEn: activo ? activo.cartera : null,
    // Detalle del crédito activo (Víctor, 2026-12-20): el aviso de la
    // venta nueva muestra saldo y pagos restantes del crédito anterior,
    // para que se vea que está por terminar y se cierre antes de dar la
    // venta nueva (si no, la persona queda con dos créditos activos).
    activoDetalle: activo ? { cartera: activo.cartera, portfolio_id: activo.portfolio_id, saldo: activo.saldo, cuota: activo.cuota, restan: activo.restan, fecha: activo.fecha } : null,
    numActivos: activos.length,
    sinCredito: creditos.length === 0,
    registradaEn: p.portfolio_id
      ? (db.prepare('SELECT name FROM portfolios WHERE id = ?').get(p.portfolio_id) || {}).name || null
      : null,
  };
}
// Buscador de personas ya registradas: filtra en vivo por nombre (sin
// acentos ni mayúsculas) o por teléfono. Solo la cuenta maestra: es
// parte del alta. Sin texto (q vacío) devuelve la lista COMPLETA: es
// la que pinta la pantalla «Seleccionar cliente». Con ?cartera=:id la
// lista se limita a las personas DE ESA CARTERA (las que tienen al
// menos un crédito ahí, más las «sin crédito» registradas desde esa
// cartera): es el alcance que usa «Nueva Venta», para que al vender en
// una cartera no salgan las personas exclusivas de otra.
app.get('/api/personas', auth.requireLogin, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Solo la cuenta maestra.' });
  const crudo = String(req.query.q || '');
  const q = normalizarTexto(crudo);
  const qTel = crudo.replace(/\D/g, '');
  let personas = db.prepare('SELECT * FROM personas ORDER BY nombre COLLATE NOCASE ASC').all();
  const carteraId = Number(req.query.cartera) || null;
  if (carteraId) {
    personas = personas.filter(p => {
      const creditos = creditosDePersona(p.id, 0);
      if (creditos.some(cr => cr.portfolio_id === carteraId)) return true;
      return creditos.length === 0 && p.portfolio_id === carteraId;
    });
  }
  if (!crudo.trim()) return res.json(personas.slice(0, 500).map(personaBuscador));
  if (q.length < 2 && qTel.length < 3) return res.json([]);
  const salida = [];
  for (const p of personas) {
    const coincideNombre = q.length >= 2 && normalizarTexto(p.nombre).includes(q);
    const coincideTel = qTel.length >= 3 && p.phone && String(p.phone).replace(/\D/g, '').includes(qTel);
    if (!coincideNombre && !coincideTel) continue;
    salida.push(personaBuscador(p));
    if (salida.length >= 15) break;
  }
  res.json(salida);
});
// Crear una persona desde «Crear cliente» de la pantalla «Seleccionar
// cliente» (Nueva Venta): las MISMAS reglas del alta de persona de
// «Clientes» (nombre y dirección compuestos, asociada a la cartera,
// anti-duplicados), pero responde JSON para dejarla seleccionada en la
// venta sin recargar la página. NO mueve dinero: no exige caja abierta.
app.post('/api/personas', auth.requireLogin, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Solo la cuenta maestra.' });
  const portfolioId = Number(req.body.portfolio_id) || null;
  const portfolio = portfolioId ? db.prepare('SELECT * FROM portfolios WHERE id = ?').get(portfolioId) : null;
  const nombreCompleto = componerNombre(req.body.nombre, req.body.apellido);
  if (!nombreCompleto || !String(req.body.nombre || '').trim() || !String(req.body.apellido || '').trim()) {
    return res.status(400).json({ error: 'El nombre y el apellido son obligatorios.' });
  }
  const norm = normalizarTexto(nombreCompleto);
  const existe = db.prepare('SELECT * FROM personas').all().find(p => normalizarTexto(p.nombre) === norm);
  if (existe) {
    return res.status(409).json({
      error: `Ya existe una persona registrada como «${existe.nombre}». No se creó un registro doble.`,
      existente: personaBuscador(existe),
    });
  }
  const r = db.prepare(`INSERT INTO personas (nombre, phone, direccion, referencia, referencia_nombre, referencia_telefono, foto, created_at, portfolio_id)
              VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
    .run(nombreCompleto, txtLimpio(req.body.phone),
      componerDireccion(req.body.calle, req.body.colonia, req.body.municipio),
      txtLimpio(req.body.referencia), txtLimpio(req.body.referencia_nombre), txtLimpio(req.body.referencia_telefono),
      todayKey(), portfolio ? portfolio.id : null);
  const nueva = db.prepare('SELECT * FROM personas WHERE id = ?').get(Number(r.lastInsertRowid));
  logActividad(req.user, 'Registró una persona sin crédito', `${nombreCompleto}${portfolio ? ` (${portfolio.name})` : ''} — desde Nueva Venta`, portfolio ? { portfolioId: portfolio.id } : {});
  res.status(201).json(personaBuscador(nueva));
});
// Foto de una persona registrada (la misma que trae su crédito más
// reciente), para mostrarla al elegirla en el buscador de renovaciones.
app.get('/persona/:id/foto', auth.requireLogin, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  const p = db.prepare('SELECT * FROM personas WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).send('Sin foto');
  const foto = fotoDePersona(p);
  if (!foto) return res.status(404).send('Sin foto');
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(foto);
  if (!m) return res.status(404).send('Sin foto');
  res.set('Content-Type', m[1]);
  res.set('Cache-Control', 'private, max-age=300');
  res.send(Buffer.from(m[2], 'base64'));
});

app.post('/cartera/:id/clientes', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  // Dar de alta un cliente es otorgar un crédito nuevo: solo la cuenta maestra.
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  // Y exige la caja abierta de la cartera: el alta es un desembolso del
  // día de trabajo (el de la caja), no del día calendario.
  const diaCaja = stats.diaDeTrabajo(portfolio.id);
  if (!diaCaja) return res.redirect(back(`/cartera/${portfolio.id}`, { err: MSJ_SIN_CAJA }));
  const { name, phone, modo } = req.body;
  if (!name || !String(name).trim()) return res.redirect(back(`/cartera/${portfolio.id}`, { err: 'El nombre es obligatorio.' }));
  let tipoDatos = datosTipoCredito(req.body);
  // Regla de tipos por cartera (Víctor, 2026-12-03; por ID de cartera
  // desde el 2026-12-21, ver tiposVentaDe en src/util.js): cada cartera
  // vende SOLO los tipos de su lista. En las de un solo tipo (Diario)
  // el servidor lo impone aunque la petición traiga otro tipo o días,
  // sin exigir día de pago (el Diario cobra de lunes a viernes). En
  // las de varios tipos, uno fuera de su lista se RECHAZA: en la
  // cartera 7 (Antonio Eslava) no se vende Diario, solo Semanal y
  // 2x15; Rafaela Ficachi conserva los tres tipos.
  const tiposVenta = tiposVentaDe(portfolio);
  if (modo !== 'lista' && tiposVenta.length === 1) {
    tipoDatos = { tipo: tiposVenta[0], diaPago: null, diaPago2: null };
  } else if (modo !== 'lista' && tipoDatos.error) return res.redirect(back(`/cartera/${portfolio.id}`, { err: tipoDatos.error }));
  else if (modo !== 'lista' && !tiposVenta.includes(tipoDatos.tipo)) {
    return res.redirect(back(`/cartera/${portfolio.id}`, { err: `En esta cartera las ventas nuevas son solo ${tiposVenta.map(k => TIPOS_CREDITO[k].label).join(' y ')}: no se vende ${TIPOS_CREDITO[tipoDatos.tipo].label}.` }));
  }
  let data;
  if (modo === 'lista') {
    const saldo = parsePesosToCents(req.body.saldo);
    const cuota = parsePesosToCents(req.body.cuota);
    const cuotas = Number(req.body.cuotas);
    if (!saldo || !cuota || !Number.isFinite(cuotas) || cuotas <= 0) {
      return res.redirect(back(`/cartera/${portfolio.id}`, { err: 'Revisa los datos de la lista: saldo, cuota y pagos por cobrar.' }));
    }
    data = { fecha: req.body.fecha_lista || diaCaja, cuotas, saldo, cuota, monto: null, tipo: tipoDatos.error ? 'semanal' : tipoDatos.tipo, diaPago: tipoDatos.diaPago, diaPago2: tipoDatos.diaPago2, factor: null };
  } else {
    const monto = ajustarMontoCerrado(parsePesosToCents(req.body.monto));
    if (!monto) return res.redirect(back(`/cartera/${portfolio.id}`, { err: 'Escribe el monto otorgado.' }));
    // Fecha de desembolso elegida (Víctor, 2026-12-08): puede ser un día
    // anterior al de la caja abierta (venta hecha antes que se registra
    // hoy), pero NUNCA posterior al día de la caja ni una fecha
    // inexistente. El crédito nace con esa fecha; el egreso se queda en
    // la caja abierta (ver el INSERT de disbursements, day_key = diaCaja).
    const fechaElegida = String(req.body.fecha || '').trim();
    if (fechaElegida && (!/^\d{4}-\d{2}-\d{2}$/.test(fechaElegida) || addDaysKey(fechaElegida, 0) !== fechaElegida)) {
      return res.redirect(back(`/cartera/${portfolio.id}`, { err: 'La fecha de desembolso no es válida.' }));
    }
    if (fechaElegida && fechaElegida > diaCaja) {
      return res.redirect(back(`/cartera/${portfolio.id}`, { err: 'La fecha de desembolso no puede ser posterior al día de la caja abierta.' }));
    }
    // Interés elegible del Semanal SOLO en la cartera 7 (Antonio
    // Eslava, Víctor 2026-12-21): se escoge 52% (el de siempre) o 44%
    // preferencial; si el dato no viene manda el 52%, y una tasa
    // distinta se rechaza. La elegida manda en el cálculo y queda
    // guardada como factor del crédito, igual que los preferenciales
    // que ya existen en esa cartera (factor 1.44). El 2x15 queda fijo
    // en 57.5%, sin selector.
    let factorVenta = null;
    if (carteraSelectorTasaSemanal(portfolio) && tipoDatos.tipo === 'semanal') {
      factorVenta = factorSemanalElegible(req.body.tasa_semanal);
      if (!factorVenta) return res.redirect(back(`/cartera/${portfolio.id}`, { err: 'El interés del crédito semanal en esta cartera solo puede ser 52% o 44%.' }));
    }
    const c = creditoDesdeMonto(monto, tipoDatos.tipo, factorVenta);
    data = { fecha: fechaElegida || diaCaja, cuotas: c.cuotas, saldo: c.saldoCents, cuota: c.cuotaCents, monto, tipo: c.tipo, diaPago: tipoDatos.diaPago, diaPago2: tipoDatos.diaPago2, factor: factorVenta };
  }
  // Persona del cliente: si el alta eligió un registro existente en el
  // buscador de renovaciones, el crédito nuevo queda ENLAZADO a esa
  // persona (y hereda su foto); si no, se crea la persona con los datos
  // capturados. Así los créditos de una misma persona se ven juntos en su
  // historial y no se duplica su registro por un error de dedo.
  const nombreAlta = String(name).trim();
  const telAlta = String(phone || '').trim() || null;
  const dirAlta = String(req.body.direccion || '').trim() || null;
  const refNomAlta = String(req.body.referencia_nombre || '').trim() || null;
  const refTelAlta = String(req.body.referencia_telefono || '').trim() || null;
  const personaElegida = Number(req.body.persona_id) || null;
  let nuevoClienteId = null;
  let esRenovacion = false;
  let condonacionInfo = null;
  db.tx(() => {
    let personaId = null;
    let fotoAlta = null;
    const persona = personaElegida
      ? db.prepare('SELECT * FROM personas WHERE id = ?').get(personaElegida)
      : null;
    if (persona) {
      personaId = persona.id;
      esRenovacion = true;
      fotoAlta = persona.foto || null;
      // El registro de la persona se refresca con los datos capturados en
      // esta alta cuando traen algo (el buscador mostrará lo más nuevo).
      db.prepare(`UPDATE personas SET phone = COALESCE(?, phone), direccion = COALESCE(?, direccion),
                  referencia_nombre = COALESCE(?, referencia_nombre), referencia_telefono = COALESCE(?, referencia_telefono)
                  WHERE id = ?`)
        .run(telAlta, dirAlta, refNomAlta, refTelAlta, persona.id);
    } else {
      const r = db.prepare(`INSERT INTO personas (nombre, phone, direccion, referencia_nombre, referencia_telefono, foto, created_at)
                            VALUES (?, ?, ?, ?, ?, NULL, ?)`)
        .run(nombreAlta, telAlta, dirAlta, refNomAlta, refTelAlta, todayKey());
      personaId = Number(r.lastInsertRowid);
    }
    // Condonar el crédito activo anterior dentro del mismo proceso
    // (Víctor, 2026-12-20): si en la venta nueva marcó «Condonar este
    // crédito al guardar la venta nueva» y la persona tiene otro
    // crédito activo en ESTA cartera, se condona completo (todo su
    // saldo) antes de crear el nuevo, en la misma transacción y con el
    // día de la caja, igual que la condonación normal.
    if (String(req.body.condonar_activo || '') === '1' && personaId) {
      const otro = creditosDePersona(personaId, 0)
        .find(cr => cr.activo && cr.portfolio_id === portfolio.id);
      if (otro) {
        const viejo = db.prepare('SELECT * FROM clients WHERE id = ?').get(otro.id);
        if (viejo && viejo.saldo_cents > 0) {
          const antes = aplicarCondonacionAlCliente(viejo, viejo.saldo_cents, diaCaja);
          db.prepare('INSERT INTO condonaciones (client_id, portfolio_id, day_key, amount_cents, descripcion, user_id, saldo_antes_cents, cuotas_antes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(viejo.id, portfolio.id, diaCaja, antes.saldoAntes, 'Condonada al dar la venta nueva', req.user.id, antes.saldoAntes, antes.cuotasAntes);
          db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(viejo.id, diaCaja);
          condonacionInfo = { clientId: viejo.id, nombre: viejo.name, monto: antes.saldoAntes };
        }
      }
    }
    const infoAlta = db.prepare(`INSERT INTO clients (portfolio_id, name, phone, direccion, referencia_nombre, referencia_telefono, foto, persona_id, fecha_desembolso, cuotas_restantes, saldo_cents, cuota_cents, monto_otorgado_cents, created_at, tipo_credito, dia_pago, dia_pago2, total_pagos, factor)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(portfolio.id, nombreAlta, telAlta, dirAlta, refNomAlta, refTelAlta, fotoAlta, personaId, data.fecha, data.cuotas, data.saldo, data.cuota, data.monto, diaCaja, data.tipo, data.diaPago, data.diaPago2, Math.round(data.cuotas), data.factor != null ? data.factor : null);
    nuevoClienteId = Number(infoAlta.lastInsertRowid);
    // Un crédito nuevo otorgado también es un desembolso: se registra en
    // disbursements para que cuente en «Desembolsado hoy», en el filtro
    // «Nuevos» de la lista y en el corte del día. Su day_key es el día de
    // la caja abierta (la fecha de desembolso del crédito es data.fecha).
    // El modo «lista» no trae monto otorgado (es una carga de datos, no
    // un desembolso) y no genera registro.
    if (data.monto) {
      db.prepare(`INSERT INTO disbursements (client_id, portfolio_id, day_key, monto_cents, saldo_cents, cuota_cents, cuotas, fecha_desembolso, prev_cuota_cents, prev_saldo_cents, created_at, tipo_credito, dia_pago, dia_pago2, factor)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, datetime('now'), ?, ?, ?, ?)`)
        .run(nuevoClienteId, portfolio.id, diaCaja, data.monto, data.saldo, data.cuota, data.cuotas, data.fecha, data.tipo, data.diaPago, data.diaPago2, data.factor != null ? data.factor : null);
    }
  });
  logActividad(req.user, esRenovacion ? 'Agregó un cliente (renovación)' : 'Agregó un cliente',
    `${nombreAlta} (${portfolio.name})${esRenovacion ? ' — enlazado a su registro anterior' : ''}${data.monto && data.fecha !== diaCaja ? ` — fecha de desembolso: ${fmtFechaCorta(data.fecha)} (registrada en la caja del ${fmtFechaCorta(diaCaja)})` : ''}`, { portfolioId: portfolio.id });
  // Aviso de dos créditos activos (Víctor, 2026-12-20): si la persona
  // quedó con OTRO crédito activo en la MISMA cartera, el mensaje de
  // éxito lo avisa corto; si marcó condonarlo en la misma venta, ya
  // quedó condonado y el mensaje lo confirma.
  let avisoDosCreditos = '';
  if (personaElegida && !condonacionInfo) {
    const otroActivo = creditosDePersona(personaElegida, nuevoClienteId)
      .find(cr => cr.activo && cr.portfolio_id === portfolio.id);
    if (otroActivo) {
      avisoDosCreditos = ` ⚠️ Ojo: ${nombreAlta} quedó con DOS créditos activos en ${portfolio.name}: el anterior aún debe ${fmtMoney(otroActivo.saldo)} (le restan ${otroActivo.restan} ${otroActivo.restan === 1 ? 'pago' : 'pagos'}).`;
    }
  }
  if (condonacionInfo) {
    logActividad(req.user, 'Condonó deuda', `${condonacionInfo.nombre}: ${fmtMoney(condonacionInfo.monto)} — al dar la venta nueva`, { portfolioId: portfolio.id, clientId: condonacionInfo.clientId });
  }
  res.redirect(back(`/cartera/${portfolio.id}`, { msg: (esRenovacion ? `Cliente agregado (renovación): ${nombreAlta}` : `Cliente agregado: ${nombreAlta}`) + (condonacionInfo ? ` Se condonó su crédito anterior (${fmtMoney(condonacionInfo.monto)}).` : '') + avisoDosCreditos }));
});

app.get('/cliente/:id/editar', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  // El coordinador no edita clientes: ni siquiera abre el formulario.
  if (req.user.role === 'coordinador') return res.status(403).send(auth.forbiddenPage());
  // Asesores: el formulario solo trae los datos de contacto del Directorio.
  // Los datos del crédito (nombre, saldo, cuota, pagos, fecha) no se muestran
  // como campos y el servidor tampoco acepta cambios a ellos de un asesor.
  if (req.user.role !== 'admin') {
    return res.send(layout(req, 'Datos de contacto', `
    <p><a href="/cartera/${c.portfolio_id}/directorio">← Volver a Clientes</a></p>
    <h1>Datos de contacto</h1>
    <p class="muted">Cliente: <b>${esc(c.name)}</b>. Aquí solo se actualizan la dirección, el WhatsApp y la referencia del cliente; los datos de su crédito los maneja la oficina.</p>
    <div class="card">
      <form method="post" action="/cliente/${c.id}/editar">
        ${csrfField(req)}
        <input type="hidden" name="volver" value="directorio">
        <label>Teléfono WhatsApp<input name="phone" value="${esc(c.phone || '')}" inputmode="tel"></label>
        <label>Dirección<input name="direccion" value="${esc(c.direccion || '')}"></label>
        <label>Nombre de la referencia<input name="referencia_nombre" value="${esc(c.referencia_nombre || '')}"></label>
        <label>Teléfono de la referencia<input name="referencia_telefono" value="${esc(c.referencia_telefono || '')}" inputmode="tel"></label>
        <button class="btn primary" type="submit">Guardar datos de contacto</button>
      </form>
    </div>
    ${fotoClienteHtml(req, c, 'directorio')}
    ${ubicacionClienteHtml(req, c, 'directorio')}`));
  }
  const desdeDirectorio = req.query.volver === 'directorio';
  const urlVolver = desdeDirectorio ? `/cartera/${c.portfolio_id}/directorio` : `/cartera/${c.portfolio_id}`;
  const campoVolver = desdeDirectorio ? '<input type="hidden" name="volver" value="directorio">' : '';
  res.send(layout(req, 'Editar cliente', `
    <p><a href="${urlVolver}">← Volver ${desdeDirectorio ? 'a Clientes' : 'a la cartera'}</a></p>
    <h1>Editar cliente</h1>
    <div class="card">
      <form method="post" action="/cliente/${c.id}/editar">
        ${csrfField(req)}
        ${campoVolver}
        <label>Nombre completo<input name="name" value="${esc(c.name)}" required></label>
        <label>Teléfono WhatsApp<input name="phone" value="${esc(c.phone || '')}" inputmode="tel"></label>
        <label>Dirección<input name="direccion" value="${esc(c.direccion || '')}"></label>
        <label>Nombre de la referencia<input name="referencia_nombre" value="${esc(c.referencia_nombre || '')}"></label>
        <label>Teléfono de la referencia<input name="referencia_telefono" value="${esc(c.referencia_telefono || '')}" inputmode="tel"></label>
        <label>Fecha de desembolso<input type="date" name="fecha" value="${esc(c.fecha_desembolso)}" required></label>
        <label>Pagos por cobrar<input type="number" name="cuotas" step="0.00001" min="0" value="${c.cuotas_restantes}" required></label>
        <label>Saldo restante $<input type="number" name="saldo" step="0.01" min="0" value="${(c.saldo_cents / 100).toFixed(2)}" required></label>
        <label>Pago $<input type="number" name="cuota" step="0.01" min="0" value="${(c.cuota_cents / 100).toFixed(2)}" required></label>
        ${camposTipoCreditoHtml(c, 'editar-')}
        <button class="btn primary" type="submit">Guardar cambios</button>
      </form>
      <form method="post" action="/cliente/${c.id}/eliminar" onsubmit="return confirm('¿Eliminar a ${esc(c.name)}? Se borrarán también sus pagos y registros.')">
        ${csrfField(req)}
        ${campoVolver}
        <button class="btn danger" type="submit">Eliminar cliente</button>
      </form>
    </div>
    ${fotoClienteHtml(req, c, desdeDirectorio ? 'directorio' : '')}
    ${ubicacionClienteHtml(req, c, desdeDirectorio ? 'directorio' : '')}`));
});
app.post('/cliente/:id/editar', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  // Los asesores solo pueden actualizar los datos de contacto del Directorio.
  // Cualquier campo de crédito que venga en el envío se ignora por completo.
  if (req.user.role !== 'admin') {
    db.prepare('UPDATE clients SET phone = ?, direccion = ?, referencia_nombre = ?, referencia_telefono = ? WHERE id = ?')
      .run(String(req.body.phone || '').trim() || null,
        String(req.body.direccion || '').trim() || null,
        String(req.body.referencia_nombre || '').trim() || null,
        String(req.body.referencia_telefono || '').trim() || null,
        c.id);
    logActividad(req.user, 'Actualizó datos de contacto', c.name, { portfolioId: c.portfolio_id, clientId: c.id });
    return res.redirect(back(`/cartera/${c.portfolio_id}/directorio`, { msg: 'Datos de contacto actualizados.' }));
  }
  const saldo = parsePesosToCents(req.body.saldo);
  const cuota = parsePesosToCents(req.body.cuota);
  const cuotas = Number(req.body.cuotas);
  const desdeDirectorio = req.body.volver === 'directorio';
  if (!req.body.name.trim() || saldo === null || cuota === null || !Number.isFinite(cuotas) || cuotas < 0) {
    const q = new URLSearchParams({ err: 'Revisa los datos del cliente.' });
    if (desdeDirectorio) q.set('volver', 'directorio');
    return res.redirect(`/cliente/${c.id}/editar?${q.toString()}`);
  }
  const tipoEdit = datosTipoCredito(req.body);
  if (tipoEdit.error) {
    const q = new URLSearchParams({ err: tipoEdit.error });
    if (desdeDirectorio) q.set('volver', 'directorio');
    return res.redirect(`/cliente/${c.id}/editar?${q.toString()}`);
  }
  db.prepare('UPDATE clients SET name = ?, phone = ?, direccion = ?, referencia_nombre = ?, referencia_telefono = ?, fecha_desembolso = ?, cuotas_restantes = ?, saldo_cents = ?, cuota_cents = ?, tipo_credito = ?, dia_pago = ?, dia_pago2 = ? WHERE id = ?')
    .run(req.body.name.trim(), String(req.body.phone || '').trim() || null,
      String(req.body.direccion || '').trim() || null,
      String(req.body.referencia_nombre || '').trim() || null,
      String(req.body.referencia_telefono || '').trim() || null,
      req.body.fecha, cuotas, saldo, cuota, tipoEdit.tipo, tipoEdit.diaPago, tipoEdit.diaPago2, c.id);
  logActividad(req.user, 'Editó los datos del cliente', c.name, { portfolioId: c.portfolio_id, clientId: c.id });
  res.redirect(back(desdeDirectorio ? `/cartera/${c.portfolio_id}/directorio` : `/cartera/${c.portfolio_id}`, { msg: 'Cliente actualizado.' }));
});
// ---------- Foto del cliente (identificación en tarjeta y Directorio) ----------
// La foto es un dato de identificación, como los de contacto: la captura el
// asesor en campo o la cuenta maestra. El navegador la reduce a 480px antes
// de subirla y viaja como data URI en un campo oculto; se guarda en la BD.
function fotoClienteHtml(req, c, volver) {
  const volverInput = volver ? `<input type="hidden" name="volver" value="${esc(volver)}">` : '';
  const actual = c.foto
    ? `<img class="foto-actual" src="/cliente/${c.id}/foto" alt="Foto de ${esc(c.name)}">`
    : `<div class="foto-actual foto-vacia">${esc(inicialesNombre(c.name))}</div>`;
  return `<div class="card foto-card">
    <h2>Foto del cliente</h2>
    <div class="foto-flex">
      ${actual}
      <div class="foto-acciones">
        <form method="post" action="/cliente/${c.id}/foto" class="foto-form">
          ${csrfField(req)}
          ${volverInput}
          <label class="btn small">Tomar o elegir foto<input type="file" accept="image/*" class="foto-input" hidden></label>
          <input type="hidden" name="foto_data" class="foto-data">
          <img class="foto-preview" alt="Vista previa de la foto" hidden>
          <button class="btn small primary foto-guardar" type="submit" disabled>Guardar foto</button>
          <p class="muted">La foto aparece en la tarjeta del cliente y en el Directorio, para identificarlo mejor.</p>
        </form>
        ${c.foto ? `<form method="post" action="/cliente/${c.id}/foto" onsubmit="return confirm('¿Quitar la foto de este cliente?')">${csrfField(req)}${volverInput}<input type="hidden" name="quitar" value="1"><button class="btn small danger" type="submit">Quitar foto</button></form>` : ''}
      </div>
    </div>
  </div>`;
}

// ---------- Ubicación del cliente (punto GPS de su domicilio) ----------
// Se captura con el GPS del celular estando en el domicilio; sirve para la
// ruta en mapa y para «Cómo llegar». La guardan asesores y cuenta maestra.
function ubicacionClienteHtml(req, c, volver) {
  const volverInput = volver ? `<input type="hidden" name="volver" value="${esc(volver)}">` : '';
  const estado = c.lat
    ? `<p>Ubicación guardada${c.ubicacion_en ? ` el ${fmtFechaCorta(String(c.ubicacion_en).slice(0, 10))}` : ''}. <a target="_blank" rel="noopener" href="${mapaLink(c.lat, c.lng)}">Ver en el mapa</a></p>`
    : '<p class="muted">Este cliente aún no tiene ubicación guardada.</p>';
  return `<div class="card">
    <h2>Ubicación del cliente</h2>
    ${estado}
    <form method="post" action="/cliente/${c.id}/ubicacion" class="ubicacion-form">
      ${csrfField(req)}
      ${volverInput}
      <input type="hidden" name="lat" class="ubi-lat">
      <input type="hidden" name="lng" class="ubi-lng">
      <button class="btn small primary" type="submit">Guardar mi ubicación actual como la del cliente</button>
      <p class="muted">Hazlo estando en el domicilio del cliente: el celular toma el punto GPS de donde estás parado.</p>
    </form>
  </div>`;
}

app.get('/cliente/:id/foto', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  if (!c.foto) return res.status(404).send('Sin foto');
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(c.foto);
  if (!m) return res.status(404).send('Sin foto');
  res.set('Content-Type', m[1]);
  res.set('Cache-Control', 'private, max-age=300');
  res.send(Buffer.from(m[2], 'base64'));
});

app.post('/cliente/:id/foto', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  const volver = req.body.volver === 'directorio' ? 'directorio' : '';
  const destino = volver ? `/cliente/${c.id}/editar?volver=directorio` : `/cliente/${c.id}/editar`;
  if (req.body.quitar) {
    db.prepare('UPDATE clients SET foto = NULL WHERE id = ?').run(c.id);
    logActividad(req.user, 'Quitó la foto del cliente', c.name, { portfolioId: c.portfolio_id, clientId: c.id });
    return res.redirect(back(destino, { msg: 'Foto eliminada.' }));
  }
  const data = String(req.body.foto_data || '');
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 900000) {
    return res.redirect(back(destino, { err: 'No se pudo guardar la foto. Elige una imagen válida.' }));
  }
  db.prepare('UPDATE clients SET foto = ? WHERE id = ?').run(data, c.id);
  logActividad(req.user, 'Actualizó la foto del cliente', c.name, { portfolioId: c.portfolio_id, clientId: c.id });
  res.redirect(back(destino, { msg: 'Foto guardada.' }));
});

app.post('/cliente/:id/ubicacion', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  const volver = req.body.volver === 'directorio' ? 'directorio' : '';
  const destino = volver ? `/cliente/${c.id}/editar?volver=directorio` : `/cliente/${c.id}/editar`;
  const coords = coordsDe(req);
  if (!coords.lat) return res.redirect(back(destino, { err: 'No llegó la ubicación del celular. Activa el GPS y acepta el permiso de ubicación.' }));
  db.prepare("UPDATE clients SET lat = ?, lng = ?, ubicacion_en = datetime('now') WHERE id = ?").run(coords.lat, coords.lng, c.id);
  logActividad(req.user, 'Guardó la ubicación del cliente', c.name, { portfolioId: c.portfolio_id, clientId: c.id, lat: coords.lat, lng: coords.lng });
  res.redirect(back(destino, { msg: 'Ubicación del cliente guardada.' }));
});

app.post('/cliente/:id/eliminar', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  // Eliminar un cliente borra su crédito y su historial: solo la cuenta maestra.
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  db.prepare('DELETE FROM clients WHERE id = ?').run(c.id);
  logActividad(req.user, 'Eliminó un cliente', c.name, { portfolioId: c.portfolio_id, clientId: c.id });
  const destino = req.body.volver === 'directorio' ? `/cartera/${c.portfolio_id}/directorio` : `/cartera/${c.portfolio_id}`;
  res.redirect(back(destino, { msg: 'Cliente eliminado.' }));
});

// ================= Editar venta (solo la cuenta maestra) =================
// Corrección directa de la VENTA desde el menú «Más opciones» de la hoja
// del cliente en Ventas (Víctor, 2026-12-08): un formulario compacto
// como el de «Nueva Venta» — monto otorgado, fecha de desembolso y, en
// las carteras con tipos completos, tipo de crédito — sin pasar por la
// ficha completa del cliente. El crédito se recalcula desde el monto
// con el factor del crédito (su tasa preferencial si la trae y el tipo
// no cambia; si el tipo cambia, manda el factor del tipo nuevo) y los
// pagos y condonaciones ya registrados SE CONSERVAN aplicados: el
// saldo nuevo es el total nuevo menos lo ya pagado y condonado, y se
// valida que no quede negativo. El desembolso más reciente del crédito
// se actualiza con los mismos términos (su day_key no se toca: el
// egreso se queda en la caja donde se registró). Queda en bitácora
// como «Editó una venta», con el monto anterior y el nuevo.
app.post('/cliente/:id/editar-venta', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  const portfolio = db.prepare('SELECT * FROM portfolios WHERE id = ?').get(c.portfolio_id);
  const wantsJson = String(req.body.ajax || '') === '1' || String(req.headers.accept || '').includes('application/json');
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(back(`/cartera/${c.portfolio_id}`, { err: msg }));
  const monto = ajustarMontoCerrado(parsePesosToCents(req.body.monto));
  if (!monto) return fail('Escribe el monto otorgado de la venta.');
  // Tipo de crédito: en las carteras sin tipos completos la venta
  // conserva el suyo (la misma regla de la Nueva Venta); en las de
  // tipos completos se toma el del formulario, con su validación.
  const tipoDatos = carteraTiposCompletos(portfolio)
    ? datosTipoCredito(req.body)
    : { tipo: tipoDe(c).key, diaPago: c.dia_pago || null, diaPago2: c.dia_pago2 || null };
  if (tipoDatos.error) return fail(tipoDatos.error);
  const disb = db.prepare('SELECT * FROM disbursements WHERE client_id = ? ORDER BY id DESC LIMIT 1').get(c.id);
  const fecha = String(req.body.fecha || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || addDaysKey(fecha, 0) !== fecha) return fail('La fecha de desembolso no es válida.');
  const fechaTope = disb ? disb.day_key : todayKey();
  if (fecha > fechaTope) return fail(`La fecha de desembolso no puede ser posterior al día en que se registró la venta (${fmtFechaCorta(fechaTope)}).`);
  const tipoCambio = tipoDatos.tipo !== tipoDe(c).key;
  const factor = tipoCambio ? tipoCredito(tipoDatos.tipo).factor : factorDe(c);
  const pagosN = tipoCredito(tipoDatos.tipo).pagos;
  const nuevoTotal = Math.round(monto * factor);
  const nuevaCuota = Math.round(nuevoTotal / pagosN);
  const pagado = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS t FROM payments WHERE client_id = ?').get(c.id).t;
  const condonado = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS t FROM condonaciones WHERE client_id = ?').get(c.id).t;
  const nuevoSaldo = nuevoTotal - pagado - condonado;
  if (nuevoSaldo < 0) {
    return fail(`El monto nuevo no alcanza: el total del crédito quedaría en ${fmtMoney(nuevoTotal)}, pero ya se pagaron ${fmtMoney(pagado)}${condonado ? ` y se condonaron ${fmtMoney(condonado)}` : ''} de esta venta. Sube el monto o revisa la venta.`);
  }
  const nuevasCuotas = nuevoSaldo === 0 ? 0 : Math.round((nuevoSaldo / nuevaCuota) * 100) / 100;
  const totalAnterior = pagado + condonado + c.saldo_cents;
  const montoAnterior = c.monto_otorgado_cents != null ? c.monto_otorgado_cents : Math.round(totalAnterior / factorDe(c));
  db.tx(() => {
    // Si el saldo nuevo es $0, la venta queda terminada (con el día de
    // la caja abierta o el de hoy si no hay caja); si vuelve a tener
    // saldo, la venta revive (se le quita el término).
    let terminoDay = c.termino_day_key;
    let terminoMotivo = c.termino_motivo;
    if (nuevoSaldo > 0) { terminoDay = null; terminoMotivo = null; }
    else if (!terminoDay) { terminoDay = stats.diaDeTrabajo(c.portfolio_id) || todayKey(); }
    db.prepare(`UPDATE clients SET monto_otorgado_cents = ?, fecha_desembolso = ?, saldo_cents = ?, cuota_cents = ?, cuotas_restantes = ?, total_pagos = ?, tipo_credito = ?, dia_pago = ?, dia_pago2 = ?, termino_day_key = ?, termino_motivo = ?${tipoCambio ? ', factor = NULL' : ''} WHERE id = ?`)
      .run(monto, fecha, nuevoSaldo, nuevaCuota, nuevasCuotas, pagosN, tipoDatos.tipo, tipoDatos.diaPago, tipoDatos.diaPago2, terminoDay, terminoMotivo, c.id);
    if (disb) {
      db.prepare(`UPDATE disbursements SET monto_cents = ?, saldo_cents = ?, cuota_cents = ?, cuotas = ?, fecha_desembolso = ?, tipo_credito = ?, dia_pago = ?, dia_pago2 = ?${tipoCambio ? ', factor = NULL' : ''} WHERE id = ?`)
        .run(monto, nuevoTotal, nuevaCuota, pagosN, fecha, tipoDatos.tipo, tipoDatos.diaPago, tipoDatos.diaPago2, disb.id);
    }
  });
  logActividad(req.user, 'Editó una venta', `${c.name}: monto ${fmtMoney(montoAnterior)} → ${fmtMoney(monto)} (total ${fmtMoney(totalAnterior)} → ${fmtMoney(nuevoTotal)}, pago ${fmtMoney(nuevaCuota)})`, { portfolioId: c.portfolio_id, clientId: c.id });
  const msg = `Venta actualizada: ${c.name} — monto ${fmtMoney(monto)}, total ${fmtMoney(nuevoTotal)}, pago ${fmtMoney(nuevaCuota)}, saldo ${fmtMoney(nuevoSaldo)}.`;
  if (wantsJson) return respuestaTarjeta(req, res, c.id, c.portfolio_id, stats.diaDeTrabajo(c.portfolio_id) || todayKey(), msg);
  res.redirect(back(`/cartera/${c.portfolio_id}`, { msg }));
});

// ================= Eliminar venta (solo la cuenta maestra) =================
// Borra el CRÉDITO con su desembolso, pagos y registros (las tablas
// hijas caen en cascada); la PERSONA queda registrada y su historial
// de otros créditos no se toca. Es solo para corregir una venta
// capturada por error, como la de Red Valor. Queda en bitácora.
app.post('/cliente/:id/eliminar-venta', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  db.prepare('DELETE FROM clients WHERE id = ?').run(c.id);
  logActividad(req.user, 'Eliminó una venta', c.name, { portfolioId: c.portfolio_id, clientId: c.id });
  res.redirect(back(`/cartera/${c.portfolio_id}`, { msg: 'Venta eliminada.' }));
});

// Aplica un pago al saldo del cliente EN EL MOMENTO del registro (Víctor lo
// pidió el 2026-12-01 para que no haya confusiones con los clientes: antes
// el saldo bajaba hasta que se cerraba el día). Devuelve el saldo y las
// cuotas de ANTES del pago, que se guardan en el renglón del pago para
// poder revertirlo exacto si el pago se quita el mismo día. El saldo baja
// por el monto (sin pasar de $0) y las cuotas que faltan se recalculan del
// saldo (saldo ÷ cuota, con decimales cuando el pago fue parcial), que es
// la misma convención de la lista de clientes: así un pago que cubre
// varias cuotas (adelanto) las descuenta todas, y si el saldo llega a $0
// el cliente termina ese día.
function aplicarPagoAlCliente(c, amount, dayKey) {
  const saldoAntes = c.saldo_cents;
  const cuotasAntes = c.cuotas_restantes;
  const saldo = Math.max(0, saldoAntes - amount);
  let cuotas = saldo === 0 ? 0 : Math.round((saldo / c.cuota_cents) * 100) / 100;
  let termino = c.termino_day_key;
  if (saldo === 0) termino = dayKey;
  db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ? WHERE id = ?')
    .run(saldo, cuotas, termino, c.id);
  return { saldoAntes, cuotasAntes };
}

// Aplica una condonación al saldo del cliente EN EL MOMENTO, con la misma
// mecánica de un pago (el saldo baja por el monto sin pasar de $0 y las
// cuotas que faltan se recalculan del saldo), pero el dinero NUNCA entró:
// no se crea ningún pago ni movimiento de caja. Si el saldo llega a $0 el
// cliente termina ese día y su término queda marcado como condonación,
// para que el estado lo muestre «Crédito condonado» y no «terminó de
// pagar». Devuelve el saldo y las cuotas de ANTES, que se guardan en el
// renglón de la condonación.
// ============ Un solo registro de pago por cliente y día (Víctor, 2026-12-03) ============
// Caso real que lo motivó: la asesora Mayra registró DOS VECES el pago
// de Jorge Libert Torres Jimenez ($275 + $275 sobre un saldo de $550);
// los dos registros lo liquidaron, el cliente salió de Ventas como
// terminado y ya no se podía corregir desde la lista. Instrucción de
// Víctor: «sí puede dar más pagos pero solamente registrarlo en una
// sola, en un solo apartado». Desde ahora, si el cliente ya tiene un
// pago registrado en el día de la caja y se le registra otro ese mismo
// día, el monto se SUMA al mismo registro:
// - Un solo renglón en Ventas, en el Corte y en el Resumen, y un solo
//   «Quitar pago» que retira el registro completo y revierte el efecto
//   total: el registro conserva el saldo y las cuotas de ANTES de la
//   primera captura del día, así que quitarlo regresa al cliente a
//   como amaneció.
// - El registro conserva la hora, el GPS y la descripción de la PRIMERA
//   captura (si la primera no traía descripción y una posterior sí, se
//   adopta; si ambas traen, se concatenan). Cada captura queda además
//   asentada por separado en la bitácora (monto, método, hora y quién
//   la registró), así que la trazabilidad de cada cobro no se pierde
//   aunque el registro sea uno.
// - El desglose efectivo/transferencia del registro se acumula captura
//   por captura en sus columnas efectivo_cents / transferencia_cents,
//   así que el desglose del Corte sigue exacto aunque las capturas
//   traigan métodos distintos (la columna metodo del registro queda
//   con el método de la primera captura).
// Solo NO se fusiona cuando fusionar rompería la reversión exacta: si
// después del último registro del día hubo una condonación del mismo
// cliente (su saldo de antes ya trae el pago aplicado), la captura
// nueva va en su propio renglón, con las reglas de siempre. Los pagos
// del historial importado o del modelo anterior (saldo_antes en NULL)
// nunca son destino de fusión.
// Devuelve el registro destino de fusión, o null si la captura debe
// crear su propio renglón.
function pagoFusionableDelDia(clientId, dayKey) {
  const p = db.prepare(`SELECT * FROM payments WHERE client_id = ? AND day_key = ?
                        AND applied = 1 AND saldo_antes_cents IS NOT NULL
                        ORDER BY id DESC LIMIT 1`).get(clientId, dayKey);
  if (!p) return null;
  const condPosterior = db.prepare('SELECT 1 AS ok FROM condonaciones WHERE client_id = ? AND day_key = ? AND created_at >= ?')
    .get(clientId, dayKey, p.created_at);
  return condPosterior ? null : p;
}

// Registra un pago del día del cliente: lo aplica al saldo en el momento
// (aplicarPagoAlCliente) y lo guarda fusionándolo con el registro que
// el cliente ya tenga hoy, si lo hay (ver la regla de arriba). createdAt
// solo lo pasa la sincronización sin conexión (la hora de campo); en
// línea el registro nace con la hora del servidor. userId es quien
// captura (desde 2026-12-07 el coordinador también registra pagos y el
// pago debe quedar atribuido a él): se guarda al crear el registro; si
// la captura se fusiona con un registro ya existente, el autor del
// renglón sigue siendo el de la primera captura y esta queda en la
// bitácora, como siempre. Devuelve { pagoId, fusionado, total } con el
// total del registro del día.
function registrarPagoDelDia(c, dayKey, amount, metodo, coords, descripcion, createdAt, userId) {
  const existente = pagoFusionableDelDia(c.id, dayKey);
  const antes = aplicarPagoAlCliente(c, amount, dayKey);
  if (existente) {
    const desg = desglosePago(existente);
    const ef = desg.efectivo + (metodo === 'efectivo' ? amount : 0);
    const tr = desg.transferencia + (metodo === 'transferencia' ? amount : 0);
    let desc = existente.descripcion || null;
    if (descripcion) desc = !desc ? descripcion : (desc === descripcion ? desc : `${desc} · ${descripcion}`.slice(0, 200));
    db.prepare('UPDATE payments SET amount_cents = ?, efectivo_cents = ?, transferencia_cents = ?, descripcion = ? WHERE id = ?')
      .run(existente.amount_cents + amount, ef, tr, desc, existente.id);
    return { pagoId: existente.id, fusionado: true, total: existente.amount_cents + amount };
  }
  const ef0 = metodo === 'efectivo' ? amount : 0;
  const tr0 = metodo === 'transferencia' ? amount : 0;
  let info;
  if (createdAt) {
    info = db.prepare('INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, lat, lng, created_at, metodo, saldo_antes_cents, cuotas_antes, descripcion, efectivo_cents, transferencia_cents, user_id) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.id, c.portfolio_id, dayKey, amount, coords.lat, coords.lng, createdAt, metodo, antes.saldoAntes, antes.cuotasAntes, descripcion, ef0, tr0, userId || null);
  } else {
    info = db.prepare('INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, lat, lng, metodo, saldo_antes_cents, cuotas_antes, descripcion, efectivo_cents, transferencia_cents, user_id) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.id, c.portfolio_id, dayKey, amount, coords.lat, coords.lng, metodo, antes.saldoAntes, antes.cuotasAntes, descripcion, ef0, tr0, userId || null);
  }
  return { pagoId: Number(info.lastInsertRowid), fusionado: false, total: amount };
}

function aplicarCondonacionAlCliente(c, amount, dayKey) {
  const saldoAntes = c.saldo_cents;
  const cuotasAntes = c.cuotas_restantes;
  const saldo = Math.max(0, saldoAntes - amount);
  const cuotas = saldo === 0 ? 0 : Math.round((saldo / c.cuota_cents) * 100) / 100;
  if (saldo === 0) {
    db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ?, termino_motivo = ? WHERE id = ?')
      .run(saldo, cuotas, dayKey, 'condonacion', c.id);
  } else {
    db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?')
      .run(saldo, cuotas, c.id);
  }
  return { saldoAntes, cuotasAntes };
}

// Condonar deuda (Víctor, 2026-12-01): sirve para sacar una venta cuando
// al cliente se le descuenta un pago o dos de su nuevo desembolso. La
// deuda baja (o queda en 0) pero ese dinero no entró, así que la
// condonación vive en su propia tabla y NO cuenta en lo recaudado, en el
// desglose efectivo/transferencia, en la caja ni en la conciliación. El
// cliente condonado a $0 sale de las ventas activas al cerrar el día,
// como cualquier cliente terminado, y su historial queda guardado igual.
// Requiere internet (no entra al modo sin conexión), como los desembolsos.
// Respuesta JSON para las acciones de la hoja del cliente hechas sin
// recargar la página (Víctor, 2026-12-06): al registrar o quitar un
// pago, una marca «No dio pago», un adelanto o una condonación desde
// Ventas, la página NO se recarga y el asesor se queda en el mismo
// lugar de la lista donde estaba trabajando (antes varias de estas
// acciones recargaban y lo devolvían hasta arriba). El cuerpo trae la
// tarjeta del cliente ya actualizada y los totales del día, igual que
// la respuesta del registro de pago.
function respuestaTarjeta(req, res, clientId, portfolioId, day, msg) {
  const portfolio = db.prepare('SELECT * FROM portfolios WHERE id = ?').get(portfolioId);
  const s = stats.statsCartera(portfolio, day);
  const cuadre = cuadreCaja(portfolio.id, day, s);
  const actualizado = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
  return res.json({
    ok: true,
    msg,
    cardHtml: clienteCardHtml(req, actualizado, s),
    stats: {
      recaudado: s.recaudado, esperado: s.esperado, desembolsado: s.desembolsado,
      recaudadoEfectivo: s.recaudadoEfectivo, recaudadoTransferencia: s.recaudadoTransferencia,
      saldoCaja: cuadre.saldo, ingMan: cuadre.ingMan, egrMan: cuadre.egrMan,
      movimientosHtml: movManualesListaHtml(cuadre),
      ...(req.user.role === 'admin' ? { saldoPorRecaudar: s.saldoPorRecaudar } : {}),
      pctCobrado: s.pctCobrado, cerrado: s.cerrado,
      moraSaldoCents: s.moraSaldoCents, pctMoraSaldo: s.pctMoraSaldo, moraClientes: s.moraClientes,
      pagaronClientes: s.conteos.pagaronClientes, esperadosHoy: s.conteos.esperados,
    },
  });
}

app.post('/cliente/:id/condonar', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  const wantsJson = String(req.body.ajax || '') === '1' || String(req.headers.accept || '').includes('application/json');
  // Condonar deuda es facultad solo de la cuenta maestra (Víctor lo
  // confirmó el 2026-12-01), igual que registrar desembolsos: el asesor
  // ni ve la opción en la hoja ni puede usar la ruta directamente.
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  // La condonación es un registro del día de trabajo: exige caja abierta
  // y queda con el day_key de la caja.
  const day = stats.diaDeTrabajo(c.portfolio_id);
  const destino = `/cartera/${c.portfolio_id}`;
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(back(destino, { err: msg }));
  if (!day) return fail(MSJ_SIN_CAJA);
  if (c.termino_day_key) return fail('Este cliente ya terminó; no tiene deuda que condonar.');
  let amount = parsePesosToCents(req.body.monto);
  if (!amount || amount <= 0) return fail('Escribe el monto a condonar.');
  if (amount > c.saldo_cents) amount = c.saldo_cents;
  const descripcion = String(req.body.descripcion || '').trim().slice(0, 200) || null;
  let saldoDespues = 0;
  db.tx(() => {
    const antes = aplicarCondonacionAlCliente(c, amount, day);
    saldoDespues = Math.max(0, c.saldo_cents - amount);
    db.prepare('INSERT INTO condonaciones (client_id, portfolio_id, day_key, amount_cents, descripcion, user_id, saldo_antes_cents, cuotas_antes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.id, c.portfolio_id, day, amount, descripcion, req.user.id, antes.saldoAntes, antes.cuotasAntes);
  });
  // Igual que un pago: condonar quita la marca de «No dio pago» de hoy.
  db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(c.id, day);
  logActividad(req.user, 'Condonó deuda', `${c.name}: ${fmtMoney(amount)}${descripcion ? ` · ${descripcion}` : ''}`, { portfolioId: c.portfolio_id, clientId: c.id });
  if (wantsJson) return respuestaTarjeta(req, res, c.id, c.portfolio_id, day, `Deuda condonada a ${c.name}: ${fmtMoney(amount)}.`);
  res.redirect(back(destino, { msg: `Deuda condonada a ${c.name}: ${fmtMoney(amount)}. Su saldo quedó en ${fmtMoney(saldoDespues)} (ese dinero no entró a la caja).` }));
});

// ================= Adelanto (Víctor, 2026-12-02) =================
// SOLO UNA MARCA DE CONTROL, sin dinero (corrección de Víctor del mismo
// día: «el adelanto es 0, no hay que poner ningún saldo porque el dinero
// ya está; solo es para llevar el control de que la persona no le toca
// pagar ese día»). Se usa cuando al desembolsar se le descuenta el
// primer pago (ese pago se registra normal) o cuando un día el cliente
// paga doble. Corrección final de Víctor (2026-12-02 13:59): «el que no
// paga es el del día que está abierto la caja, no el siguiente» — la
// marca cubre al cliente EL MISMO DÍA de la caja en que se registra:
// al guardarla, el cliente queda cubierto de inmediato para ese día
// («Pagado con adelanto»), su cuota sale de lo esperado del día y no
// cuenta como sin registrar ni como no pago. Al registrarla: no se
// captura monto ni forma de pago, el saldo y las cuotas NO se mueven,
// no entra a la caja ni a ningún total. La marca no se arrastra a días
// posteriores. Lo registran asesor y cuenta maestra, como los pagos, y
// viaja en la cola del modo sin conexión con sus reglas.
app.post('/cliente/:id/adelanto', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  const wantsJson = String(req.body.ajax || '') === '1' || String(req.headers.accept || '').includes('application/json');
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(back(`/cartera/${c.portfolio_id}`, { err: msg }));
  // El adelanto se registra en el día de trabajo (el de la caja abierta);
  // sin caja abierta no se registra nada, como los pagos.
  const day = stats.diaDeTrabajo(c.portfolio_id);
  if (!day) return fail(MSJ_SIN_CAJA);
  if (c.termino_day_key) return fail('Este cliente ya terminó de pagar.');
  const descripcion = String(req.body.descripcion || '').trim().slice(0, 200) || null;
  // Solo nace la marca del día: amount_cents queda en 0 y las columnas
  // estado/applied_day_key quedan con su valor por omisión (son de los
  // modelos anteriores y ya no se usan para nada). La cobertura es del
  // mismo day_key del registro: no hay aplicación posterior.
  const info = db.prepare('INSERT INTO adelantos (client_id, portfolio_id, day_key, amount_cents, metodo, descripcion, user_id, lat, lng) VALUES (?, ?, ?, 0, NULL, ?, ?, NULL, NULL)')
    .run(c.id, c.portfolio_id, day, descripcion, req.user.id);
  logActividad(req.user, 'Adelanto registrado', `${c.name}: no paga hoy`, { portfolioId: c.portfolio_id, clientId: c.id });
  const carteraAdelanto = db.prepare('SELECT name FROM portfolios WHERE id = ?').get(c.portfolio_id);
  push.avisarAdelanto({ portfolioId: c.portfolio_id, portfolioNombre: carteraAdelanto ? carteraAdelanto.name : 'Cartera', clienteNombre: c.name, usuarioQueRegistro: req.user }).catch(() => {});
  if (wantsJson) {
    const portfolio = db.prepare('SELECT * FROM portfolios WHERE id = ?').get(c.portfolio_id);
    const s = stats.statsCartera(portfolio, day);
    const cuadreAdelanto = cuadreCaja(portfolio.id, day, s);
    const actualizado = db.prepare('SELECT * FROM clients WHERE id = ?').get(c.id);
    return res.json({
      ok: true,
      adelantoId: Number(info.lastInsertRowid),
      msg: `¡Adelanto registrado! ${c.name}: no paga hoy`,
      cardHtml: clienteCardHtml(req, actualizado, s),
      stats: {
        recaudado: s.recaudado, esperado: s.esperado, desembolsado: s.desembolsado,
        recaudadoEfectivo: s.recaudadoEfectivo, recaudadoTransferencia: s.recaudadoTransferencia,
        saldoCaja: cuadreAdelanto.saldo, ingMan: cuadreAdelanto.ingMan, egrMan: cuadreAdelanto.egrMan,
        movimientosHtml: movManualesListaHtml(cuadreAdelanto),
        ...(req.user.role === 'admin' ? { saldoPorRecaudar: s.saldoPorRecaudar } : {}),
        pctCobrado: s.pctCobrado, cerrado: s.cerrado,
        moraSaldoCents: s.moraSaldoCents, pctMoraSaldo: s.pctMoraSaldo, moraClientes: s.moraClientes,
      pagaronClientes: s.conteos.pagaronClientes, esperadosHoy: s.conteos.esperados,
      },
    });
  }
  res.redirect(back(`/cartera/${c.portfolio_id}`, { msg: `Adelanto registrado: ${c.name} no paga hoy.` }));
});

app.post('/cliente/:id/pago', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  const wantsJson = String(req.body.ajax || '') === '1' || String(req.headers.accept || '').includes('application/json');
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(back(`/cartera/${c.portfolio_id}`, { err: msg }));
  // El pago se registra en el día de trabajo (el de la caja abierta), no
  // en el día calendario: la caja no rueda a medianoche. Sin caja abierta
  // no se registra nada. La hora real del registro queda en created_at.
  const day = stats.diaDeTrabajo(c.portfolio_id);
  if (!day) return fail(MSJ_SIN_CAJA);
  // Respuesta de éxito (la comparten el registro normal y el aviso de
  // duplicado): para la interfaz en vivo trae los totales del día y la
  // tarjeta del cliente ya actualizada, sin recargar la página; sin
  // AJAX lleva al recibo del registro del día.
  const responderOk = (pagoId, msgAjax, msgRecibo) => {
    if (!wantsJson) return res.redirect(`/pago/${pagoId}/recibo?msg=${encodeURIComponent(msgRecibo)}`);
    const portfolio = db.prepare('SELECT * FROM portfolios WHERE id = ?').get(c.portfolio_id);
    const s = stats.statsCartera(portfolio, day);
    // Cuadre de caja del día: alimenta las bandas «DINERO DEL DÍA» del menú
    // lateral (saldo de caja y movimientos manuales) en la vista en vivo.
    const cuadrePago = cuadreCaja(portfolio.id, day, s);
    const actualizado = db.prepare('SELECT * FROM clients WHERE id = ?').get(c.id);
    return res.json({
      ok: true,
      pagoId,
      msg: msgAjax,
      cardHtml: clienteCardHtml(req, actualizado, s),
      stats: {
        recaudado: s.recaudado, esperado: s.esperado, desembolsado: s.desembolsado,
        recaudadoEfectivo: s.recaudadoEfectivo, recaudadoTransferencia: s.recaudadoTransferencia,
        saldoCaja: cuadrePago.saldo, ingMan: cuadrePago.ingMan, egrMan: cuadrePago.egrMan,
        movimientosHtml: movManualesListaHtml(cuadrePago),
        // El saldo total por recaudar de la cartera solo viaja a la cuenta maestra.
        ...(req.user.role === 'admin' ? { saldoPorRecaudar: s.saldoPorRecaudar } : {}),
        pctCobrado: s.pctCobrado, cerrado: s.cerrado,
        moraSaldoCents: s.moraSaldoCents, pctMoraSaldo: s.pctMoraSaldo, moraClientes: s.moraClientes,
      pagaronClientes: s.conteos.pagaronClientes, esperadosHoy: s.conteos.esperados,
      },
    });
  };
  // Protección contra el doble envío del mismo registro (Víctor,
  // 2026-12-03): el formulario de pago trae un identificador único por
  // captura (reg_id, generado al pintar la tarjeta). Si ese identificador
  // ya quedó registrado en sync_ops —la misma tabla que usa la
  // sincronización sin conexión para no aplicar dos veces una
  // operación—, este envío es el mismo registro repetido (doble toque,
  // reintento del navegador o la respuesta que se perdió y el celular
  // reenvió): se responde como éxito SIN volver a registrarlo. Una
  // segunda captura intencional usa el formulario nuevo que la interfaz
  // pinta tras cada registro, con un identificador nuevo, y sí entra
  // (fusionándose con el registro del día, ver registrarPagoDelDia).
  const regId = String(req.body.reg_id || '');
  const regKey = /^[A-Za-z0-9-]{8,64}$/.test(regId) ? regId : null;
  if (regKey && db.prepare('SELECT 1 FROM sync_ops WHERE op_id = ?').get(regKey)) {
    const existente = db.prepare('SELECT * FROM payments WHERE client_id = ? AND day_key = ? ORDER BY id DESC LIMIT 1').get(c.id, day);
    if (!existente) return res.redirect(back(`/cartera/${c.portfolio_id}`, { msg: 'Ese pago ya estaba registrado; no se duplicó.' }));
    return responderOk(existente.id,
      `Ese pago ya estaba registrado: ${c.name} (no se duplicó).`,
      'Ese pago ya estaba registrado; no se duplicó.');
  }
  if (c.termino_day_key) return fail('Este cliente ya terminó de pagar.');
  // Un solo pago por cliente y día (Víctor, 2026-12-21): si el cliente
  // ya tiene un pago aplicado hoy, NO se registra otro. Antes la
  // segunda captura se sumaba al registro del día y así nacían los
  // «pagos dobles» cuando al asesor no le cargaba la pantalla y volvía
  // a capturar. La corrección es con «Editar pago», que reemplaza el
  // monto. El reenvío del MISMO formulario ya quedó atendido arriba
  // (reg_id); esto frena la captura nueva.
  const pagoYaHoy = db.prepare('SELECT * FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1 ORDER BY id DESC LIMIT 1').get(c.id, day);
  if (pagoYaHoy) return fail(`Este cliente ya tiene un pago hoy (${fmtMoney(pagoYaHoy.amount_cents)}). Para corregirlo usa «Editar pago».`);
  let amount;
  if (req.body.modo === 'cuota') amount = Math.min(c.cuota_cents, c.saldo_cents);
  else amount = parsePesosToCents(req.body.monto);
  if (!amount || amount <= 0) return fail('Escribe el monto del pago o usa Cuota completa.');
  const coords = coordsDe(req);
  const metodo = req.body.metodo === 'transferencia' ? 'transferencia' : 'efectivo';
  // Descripción opcional del pago: cualquier detalle que anote el asesor.
  // Nunca bloquea el registro; sin texto queda NULL.
  const descripcion = String(req.body.descripcion || '').trim().slice(0, 200) || null;
  // El pago se aplica al saldo del cliente en este momento y se guarda
  // en el registro único del día del cliente (fusionado si ya tenía uno
  // hoy). El identificador de la captura queda en sync_ops dentro de la
  // misma transacción, para que un reenvío idéntico no lo duplique.
  let reg;
  db.tx(() => {
    reg = registrarPagoDelDia(c, day, amount, metodo, coords, descripcion, null, req.user.id);
    if (regKey) db.prepare('INSERT INTO sync_ops (op_id, user_id) VALUES (?, ?)').run(regKey, req.user.id);
  });
  logActividad(req.user, 'Pago registrado', `${c.name}: ${fmtMoney(amount)}${metodo === 'transferencia' ? ' · Transferencia' : ''}${reg.fusionado ? ` (sumado a su pago de hoy: ${fmtMoney(reg.total)})` : ''}`, { portfolioId: c.portfolio_id, clientId: c.id, lat: coords.lat, lng: coords.lng });
  // Aviso push a la cuenta maestra: Víctor sigue en vivo los pagos que
  // registran los asesores (sin bloquear la respuesta).
  const carteraPago = db.prepare('SELECT name FROM portfolios WHERE id = ?').get(c.portfolio_id);
  push.avisarPago({ portfolioId: c.portfolio_id, portfolioNombre: carteraPago ? carteraPago.name : 'Cartera', clienteNombre: c.name, monto: amount, metodo, usuarioQuePago: req.user }).catch(() => {});
  // Registrar un pago quita la marca de no pago de ese día
  db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(c.id, day);
  return responderOk(reg.pagoId,
    reg.fusionado
      ? `¡Pago registrado! ${c.name}: ${fmtMoney(amount)} (se sumó a su pago de hoy: ${fmtMoney(reg.total)})`
      : `¡Pago registrado! ${c.name}: ${fmtMoney(amount)}`,
    reg.fusionado
      ? `Pago registrado: ${fmtMoney(amount)} (sumado a su pago de hoy: ${fmtMoney(reg.total)})`
      : 'Pago registrado: ' + fmtMoney(amount));
});
app.post('/pago/:id/eliminar', auth.requireLogin, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).send('Pago no encontrado');
  if (!auth.canAccessPortfolio(req.user, p.portfolio_id)) return res.status(403).send(auth.forbiddenPage());
  const cliPago = db.prepare('SELECT name FROM clients WHERE id = ?').get(p.client_id);
  const nombreCli = cliPago ? cliPago.name : 'Cliente';
  const wantsJson = String(req.body.ajax || '') === '1' || String(req.headers.accept || '').includes('application/json');
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(back(`/cartera/${p.portfolio_id}`, { err: msg }));
  if (p.saldo_antes_cents == null) {
    // Pago de antes de la aplicación inmediata (o del historial importado):
    // si ya se aplicó al cerrar su día no se puede quitar; si quedó
    // pendiente de su cierre, se quita sin tocar el saldo (nunca se aplicó).
    if (p.applied) return fail('Ese pago ya se aplicó al cerrar el día; no se puede quitar.');
    db.prepare('DELETE FROM payments WHERE id = ?').run(p.id);
    logActividad(req.user, 'Pago eliminado', `${nombreCli}: ${fmtMoney(p.amount_cents)}`, { portfolioId: p.portfolio_id, clientId: p.client_id, lat: p.lat, lng: p.lng });
    if (wantsJson) return respuestaTarjeta(req, res, p.client_id, p.portfolio_id, stats.diaDeTrabajo(p.portfolio_id) || p.day_key, 'Pago eliminado.');
    return res.redirect(back(`/cartera/${p.portfolio_id}`, { msg: 'Pago eliminado.' }));
  }
  // Pago nuevo: ya se aplicó al saldo en el momento del registro. Solo se
  // puede quitar mientras la caja de su día sigue abierta (el día de
  // trabajo de la cartera), revirtiendo su efecto.
  const day = stats.diaDeTrabajo(p.portfolio_id);
  if (!day || p.day_key !== day || stats.diaCerrado(p.portfolio_id, day)) {
    return fail('Ese pago ya quedó en una caja cerrada; no se puede quitar.');
  }
  // Los pagos se quitan del más reciente al más antiguo: si este cliente
  // tiene un pago posterior, primero hay que quitar ese.
  const posterior = db.prepare('SELECT 1 AS ok FROM payments WHERE client_id = ? AND id > ?').get(p.client_id, p.id);
  if (posterior) return fail('Este cliente tiene un pago más reciente; quita primero ese.');
  db.tx(() => {
    db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = NULL, termino_motivo = NULL WHERE id = ?')
      .run(p.saldo_antes_cents, p.cuotas_antes, p.client_id);
    db.prepare('DELETE FROM payments WHERE id = ?').run(p.id);
  });
  logActividad(req.user, 'Pago eliminado', `${nombreCli}: ${fmtMoney(p.amount_cents)} (saldo revertido)`, { portfolioId: p.portfolio_id, clientId: p.client_id, lat: p.lat, lng: p.lng });
  if (wantsJson) return respuestaTarjeta(req, res, p.client_id, p.portfolio_id, day, 'Pago eliminado y saldo actualizado.');
  res.redirect(back(`/cartera/${p.portfolio_id}`, { msg: 'Pago eliminado y saldo actualizado.' }));
});

// Editar un pago ya registrado (Víctor, 2026-12-08): corregir el monto
// y el desglose efectivo/transferencia SIN borrar el registro ni
// volverlo a capturar (quitarlo y re-capturarlo devolvía al asesor
// hasta arriba de la lista de la cartera). Desde el 2026-12-16 la
// pantalla es el mismo menú de «Registrar pago» y la ruta acepta el
// tipo (metodo) además del desglose explícito anterior. El registro conserva su
// hora, su GPS y a su autor; el saldo y las cuotas del cliente se
// recalculan exactos desde el saldo de ANTES del pago
// (saldo_antes_cents), así la corrección cuadra aunque el pago hubiera
// liquidado el crédito. Reglas: solo con la caja del día del pago
// abierta (la misma que para quitarlo); solo si es el último
// movimiento de dinero del cliente en el día (con un pago o una
// condonación posteriores, primero se corrige eso); el monto nuevo es
// mayor a $0 y no pasa del saldo actual más el monto del pago; y solo
// lo edita quien lo registró o la cuenta maestra (el coordinador, solo
// los suyos). Queda en bitácora como «Editó un pago», con el monto
// anterior y el nuevo. En Crecimiento Futuro el registro es el único
// del cliente en el día (fusionado), con su desglose por captura.
app.post('/pago/:id/editar', auth.requireLogin, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).send('Pago no encontrado');
  if (!auth.canAccessPortfolio(req.user, p.portfolio_id)) return res.status(403).send(auth.forbiddenPage());
  const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(p.client_id);
  if (!cli) return res.status(404).send('Cliente no encontrado');
  const wantsJson = String(req.body.ajax || '') === '1' || String(req.headers.accept || '').includes('application/json');
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(back(`/cartera/${p.portfolio_id}`, { err: msg }));
  const esAutor = p.user_id != null && p.user_id === req.user.id;
  if (req.user.role !== 'admin' && !esAutor) return fail('Solo quien registró este pago (o la cuenta maestra) puede editarlo.');
  const parseParte = (v) => {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const n = Number(String(v).replace(/[$,\s]/g, ''));
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.round(n * 100);
  };
  const nuevoTotal = parseParte(req.body.monto);
  let nuevoEf = parseParte(req.body.efectivo);
  let nuevoTr = parseParte(req.body.transferencia);
  if (!nuevoTotal || nuevoTotal <= 0) return fail('Escribe el monto del pago (debe ser mayor a $0).');
  if (nuevoEf === null && nuevoTr === null) {
    // Desde el 2026-12-16 la pantalla de edición es el mismo menú de
    // «Registrar pago»: trae solo el tipo (efectivo o transferencia) y
    // el monto completo va a ese tipo. El desglose explícito del
    // formulario anterior se sigue aceptando si llega.
    if (req.body.metodo === 'transferencia') { nuevoEf = 0; nuevoTr = nuevoTotal; }
    else if (req.body.metodo === 'efectivo') { nuevoEf = nuevoTotal; nuevoTr = 0; }
  }
  if (nuevoEf === null || nuevoTr === null) return fail('Elige el tipo de pago (efectivo o transferencia).');
  if (nuevoEf + nuevoTr !== nuevoTotal) return fail('El efectivo y la transferencia deben sumar el monto total del pago.');
  const nuevoMetodo = nuevoEf > 0 && nuevoTr > 0 ? p.metodo : (nuevoTr > 0 ? 'transferencia' : 'efectivo');
  // La descripción también se puede corregir desde el mismo menú; si
  // el campo no llega (formulario anterior), se conserva la del pago.
  const nuevaDesc = typeof req.body.descripcion === 'string' ? req.body.descripcion.trim().slice(0, 200) : null;
  const actualizarPago = () => {
    if (nuevaDesc !== null) {
      db.prepare('UPDATE payments SET amount_cents = ?, efectivo_cents = ?, transferencia_cents = ?, metodo = ?, descripcion = ? WHERE id = ?')
        .run(nuevoTotal, nuevoEf, nuevoTr, nuevoMetodo, nuevaDesc, p.id);
    } else {
      db.prepare('UPDATE payments SET amount_cents = ?, efectivo_cents = ?, transferencia_cents = ?, metodo = ? WHERE id = ?')
        .run(nuevoTotal, nuevoEf, nuevoTr, nuevoMetodo, p.id);
    }
  };
  if (p.saldo_antes_cents == null) {
    // Pago del historial (su saldo nunca se aplicó desde la app): si ya
    // se aplicó al cerrar su día no se puede tocar; si sigue pendiente,
    // se corrige el renglón sin mover el saldo, igual que al quitarlo.
    if (p.applied) return fail('Ese pago ya se aplicó al cerrar el día; no se puede editar.');
    actualizarPago();
    logActividad(req.user, 'Editó un pago', `${cli.name}: ${fmtMoney(p.amount_cents)} → ${fmtMoney(nuevoTotal)}`, { portfolioId: p.portfolio_id, clientId: p.client_id, lat: p.lat, lng: p.lng });
    if (wantsJson) return respuestaTarjeta(req, res, p.client_id, p.portfolio_id, stats.diaDeTrabajo(p.portfolio_id) || p.day_key, `Pago editado: ${cli.name} ahora es de ${fmtMoney(nuevoTotal)}.`);
    return res.redirect(back(`/cartera/${p.portfolio_id}`, { msg: 'Pago editado.' }));
  }
  // Pago aplicado en el momento del registro: solo con la caja de su
  // día abierta (el día de trabajo de la cartera), como al quitarlo.
  const day = stats.diaDeTrabajo(p.portfolio_id);
  if (!day || p.day_key !== day || stats.diaCerrado(p.portfolio_id, day)) {
    return fail('Ese pago ya quedó en una caja cerrada; no se puede editar.');
  }
  const posterior = db.prepare('SELECT 1 AS ok FROM payments WHERE client_id = ? AND id > ?').get(p.client_id, p.id);
  if (posterior) return fail('Este cliente tiene un pago más reciente; edita primero ese.');
  const condPosterior = db.prepare('SELECT 1 AS ok FROM condonaciones WHERE client_id = ? AND day_key = ? AND created_at >= ?').get(p.client_id, p.day_key, p.created_at);
  if (condPosterior) return fail('Este cliente tiene una condonación registrada después de este pago; primero cancela esa condonación.');
  const tope = cli.saldo_cents + p.amount_cents;
  if (nuevoTotal > tope) return fail(`El monto no puede pasar de ${fmtMoney(tope)} (el saldo actual más este pago).`);
  const nuevoSaldo = Math.max(0, p.saldo_antes_cents - nuevoTotal);
  const nuevasCuotas = nuevoSaldo === 0 ? 0 : Math.round((nuevoSaldo / cli.cuota_cents) * 100) / 100;
  db.tx(() => {
    let terminoDay = cli.termino_day_key;
    let terminoMotivo = cli.termino_motivo;
    if (nuevoSaldo === 0) terminoDay = p.day_key;
    else if (terminoDay === p.day_key && terminoMotivo !== 'condonacion') { terminoDay = null; terminoMotivo = null; }
    db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ?, termino_motivo = ? WHERE id = ?')
      .run(nuevoSaldo, nuevasCuotas, terminoDay, terminoMotivo, cli.id);
    actualizarPago();
  });
  logActividad(req.user, 'Editó un pago', `${cli.name}: ${fmtMoney(p.amount_cents)} → ${fmtMoney(nuevoTotal)}`, { portfolioId: p.portfolio_id, clientId: p.client_id, lat: p.lat, lng: p.lng });
  if (wantsJson) return respuestaTarjeta(req, res, p.client_id, p.portfolio_id, day, `Pago editado: ${cli.name} ahora es de ${fmtMoney(nuevoTotal)} y su saldo quedó en ${fmtMoney(nuevoSaldo)}.`);
  res.redirect(back(`/cartera/${p.portfolio_id}`, { msg: `Pago editado: ${cli.name} ahora es de ${fmtMoney(nuevoTotal)}.` }));
});

// Quitar un adelanto (marca de control, sin dinero): como la marca no
// mueve saldos ni caja, quitarla es solo borrar el renglón. Ya no hay
// distinción pendiente/aplicado: la marca cubre el mismo día de su
// registro, así que solo se puede quitar ese día y mientras la caja de
// ese día siga abierta; al borrarla el cliente vuelve a contar como
// «sin registrar» de hoy, igual que al quitar una marca de no pago.
app.post('/adelanto/:id/quitar', auth.requireLogin, (req, res) => {
  const a = db.prepare('SELECT * FROM adelantos WHERE id = ?').get(Number(req.params.id));
  if (!a) return res.status(404).send('Adelanto no encontrado');
  if (!auth.canAccessPortfolio(req.user, a.portfolio_id)) return res.status(403).send(auth.forbiddenPage());
  const cliAd = db.prepare('SELECT name FROM clients WHERE id = ?').get(a.client_id);
  const nombreAd = cliAd ? cliAd.name : 'Cliente';
  const destino = `/cartera/${a.portfolio_id}`;
  const wantsJson = String(req.body.ajax || '') === '1' || String(req.headers.accept || '').includes('application/json');
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(back(destino, { err: msg }));
  const day = stats.diaDeTrabajo(a.portfolio_id);
  if (!day || a.day_key !== day || stats.diaCerrado(a.portfolio_id, day)) {
    return fail('Ese adelanto ya quedó en una caja cerrada; no se puede quitar.');
  }
  db.prepare('DELETE FROM adelantos WHERE id = ?').run(a.id);
  logActividad(req.user, 'Quitó un adelanto', `${nombreAd}: vuelve a contar como sin registrar hoy`, { portfolioId: a.portfolio_id, clientId: a.client_id });
  if (wantsJson) return respuestaTarjeta(req, res, a.client_id, a.portfolio_id, day, 'Adelanto quitado: el cliente vuelve a contar como sin registrar hoy.');
  res.redirect(back(destino, { msg: 'Adelanto quitado: el cliente vuelve a contar como sin registrar hoy.' }));
});

// Cancelar una condonación (Víctor, 2026-12-02): SOLO la cuenta maestra
// y SOLO mientras la caja del día de la condonación siga abierta. El
// saldo y las cuotas vuelven EXACTO a los valores que la condonación
// guardó de antes (la misma mecánica de «Quitar pago»); si el crédito
// había terminado por esa condonación, el cliente vuelve a estar activo.
// El renglón se borra: las cifras del día (sección Condonaciones, ajuste
// de lo esperado, nota de la tarjeta) se calculan desde la tabla, así
// que la condonación cancelada desaparece de todo como si no hubiera
// existido y la conciliación sigue cerrando exacta. Se llega desde la
// hoja del cliente en Ventas («Quitar condonación») o desde el estado de
// cuenta («Cancelar condonación», con volver=estado).
app.post('/condonacion/:id/cancelar', auth.requireLogin, (req, res) => {
  const cd = db.prepare('SELECT * FROM condonaciones WHERE id = ?').get(Number(req.params.id));
  if (!cd) return res.status(404).send('Condonación no encontrada');
  if (!auth.canAccessPortfolio(req.user, cd.portfolio_id)) return res.status(403).send(auth.forbiddenPage());
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  const volverEstado = req.body.volver === 'estado';
  const destino = volverEstado ? `/cliente/${cd.client_id}/estado` : `/cartera/${cd.portfolio_id}`;
  const wantsJson = String(req.body.ajax || '') === '1' || String(req.headers.accept || '').includes('application/json');
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(back(destino, { err: msg }));
  const day = stats.diaDeTrabajo(cd.portfolio_id);
  if (!day || cd.day_key !== day || stats.diaCerrado(cd.portfolio_id, day)) {
    return fail('La caja de ese día ya está cerrada; ya no se puede cancelar la condonación.');
  }
  const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(cd.client_id);
  if (!cli) return res.status(404).send('Cliente no encontrado');
  // Las condonaciones se cancelan de la más reciente a la más antigua, y
  // tampoco puede haber un pago posterior a esta condonación (su saldo
  // de antes se calculó ya con la condonación aplicada): primero hay que
  // quitar lo posterior, igual que con los pagos.
  const posteriorCond = db.prepare('SELECT 1 AS ok FROM condonaciones WHERE client_id = ? AND id > ?').get(cd.client_id, cd.id);
  if (posteriorCond) return fail('Este cliente tiene una condonación más reciente; cancela primero esa.');
  const saldoTrasCond = cd.saldo_antes_cents != null ? Math.max(0, cd.saldo_antes_cents - cd.amount_cents) : null;
  const pagoPosterior = db.prepare(`SELECT 1 AS ok FROM payments WHERE client_id = ? AND day_key = ?
    AND (created_at > ? OR (created_at = ? AND saldo_antes_cents = ?))`)
    .get(cd.client_id, cd.day_key, cd.created_at, cd.created_at, saldoTrasCond);
  if (pagoPosterior) return fail('Este cliente tiene un pago registrado después de la condonación; quita primero ese pago.');
  let saldoRestaurado;
  db.tx(() => {
    // Si el término del cliente vino de ESTA condonación, se limpia: el
    // cliente vuelve a estar activo. Cualquier otro término no se toca.
    const limpiaTermino = cli.termino_day_key === cd.day_key && cli.termino_motivo === 'condonacion';
    if (cd.saldo_antes_cents != null) {
      saldoRestaurado = cd.saldo_antes_cents;
      db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ?, termino_motivo = ? WHERE id = ?')
        .run(cd.saldo_antes_cents, cd.cuotas_antes,
          limpiaTermino ? null : cli.termino_day_key, limpiaTermino ? null : cli.termino_motivo, cd.client_id);
    } else {
      // Respaldo (la tabla siempre guarda los valores de antes): el saldo
      // sube por el monto y las cuotas se recalculan desde el saldo.
      saldoRestaurado = cli.saldo_cents + cd.amount_cents;
      const cuotas = saldoRestaurado === 0 ? 0 : Math.round((saldoRestaurado / cli.cuota_cents) * 100) / 100;
      db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ?, termino_motivo = ? WHERE id = ?')
        .run(saldoRestaurado, cuotas,
          limpiaTermino ? null : cli.termino_day_key, limpiaTermino ? null : cli.termino_motivo, cd.client_id);
    }
    db.prepare('DELETE FROM condonaciones WHERE id = ?').run(cd.id);
  });
  logActividad(req.user, 'Canceló una condonación', `${cli.name}: ${fmtMoney(cd.amount_cents)} (su saldo volvió a ${fmtMoney(saldoRestaurado)})`, { portfolioId: cd.portfolio_id, clientId: cd.client_id });
  if (wantsJson) return respuestaTarjeta(req, res, cd.client_id, cd.portfolio_id, day, `Condonación cancelada: ${cli.name} vuelve a deber ${fmtMoney(saldoRestaurado)}.`);
  res.redirect(back(destino, { msg: `Condonación cancelada: ${cli.name} vuelve a deber ${fmtMoney(saldoRestaurado)}.` }));
});

app.post('/cliente/:id/nopago', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  const wantsJson = String(req.body.ajax || '') === '1' || String(req.headers.accept || '').includes('application/json');
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(back(`/cartera/${c.portfolio_id}`, { err: msg }));
  // La marca va al día de trabajo (el de la caja abierta); sin caja no
  // se marca nada.
  const day = stats.diaDeTrabajo(c.portfolio_id);
  if (!day) return fail(MSJ_SIN_CAJA);
  // La marca «Desembolsó de nuevo» implica un crédito nuevo: solo la maestra.
  if (req.user.role !== 'admin' && req.body.reason === 'nuevo_desembolso') {
    return res.status(403).send(auth.forbiddenPage());
  }
  const reason = req.body.reason === 'nuevo_desembolso' ? 'nuevo_desembolso' : 'sin_pago';
  // Un cliente cubierto por adelanto hoy (su marca se registró hoy) no
  // puede contar como «No dio pago»: ese día no le tocaba pagar.
  if (reason === 'sin_pago') {
    const cubierto = db.prepare('SELECT 1 AS ok FROM adelantos WHERE client_id = ? AND day_key = ?').get(c.id, day);
    if (cubierto) return fail(`${c.name} está cubierto por adelanto hoy; no se puede marcar como no pago.`);
  }
  db.prepare(`INSERT INTO no_payments (client_id, portfolio_id, day_key, reason) VALUES (?, ?, ?, ?)
              ON CONFLICT(client_id, day_key) DO UPDATE SET reason = excluded.reason`)
    .run(c.id, c.portfolio_id, day, reason);
  logActividad(req.user, reason === 'sin_pago' ? 'Marcó «No dio pago»' : 'Marcó «Desembolsó de nuevo»', c.name, { portfolioId: c.portfolio_id, clientId: c.id });
  if (wantsJson) return respuestaTarjeta(req, res, c.id, c.portfolio_id, day, `${c.name}: marcado como ${reason === 'sin_pago' ? 'No dio pago' : 'Desembolsó de nuevo'}.`);
  res.redirect(back(`/cartera/${c.portfolio_id}`, { msg: `${c.name}: marcado como ${reason === 'sin_pago' ? 'No dio pago' : 'Desembolsó de nuevo'}.` }));
});
app.post('/cliente/:id/quitar-nopago', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  const wantsJson = String(req.body.ajax || '') === '1' || String(req.headers.accept || '').includes('application/json');
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(back(`/cartera/${c.portfolio_id}`, { err: msg }));
  const day = stats.diaDeTrabajo(c.portfolio_id);
  if (!day) return fail(MSJ_SIN_CAJA);
  db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(c.id, day);
  logActividad(req.user, 'Quitó la marca', c.name, { portfolioId: c.portfolio_id, clientId: c.id });
  if (wantsJson) return respuestaTarjeta(req, res, c.id, c.portfolio_id, day, 'Marca quitada.');
  res.redirect(back(`/cartera/${c.portfolio_id}`, { msg: 'Marca quitada.' }));
});

// ---------- Modo sin conexión: sincronizar lo guardado en el celular ----------
// Sin internet, el celular del asesor guarda pagos y marcas «No dio pago» en
// una cola y los manda en lote al volver la conexión. Cada operación trae un
// id único (opId) que queda registrado en sync_ops: si el lote se reenvía
// porque la respuesta se perdió, lo ya aplicado se reporta «duplicado» y NO
// se registra dos veces. El día y la hora que cuentan son los del momento en
// que se registró en campo (op.ts), no los de la sincronización. Si ese día
// ya se cerró, la operación se rechaza con el motivo para que se resuelva a
// mano, nunca se aplica en silencio sobre un corte cerrado.
// ---------- Notificaciones push ----------
// El celular pide la clave pública, se suscribe con el navegador y manda su
// suscripción aquí; SOLO la primera vez (suscripción nueva) se le envía un
// aviso de prueba a ese celular. Si la suscripción ya existía (refresco en
// cada visita o segundo toque del botón), no se manda otra prueba: Víctor
// recibió tres idénticas el 2026-12-01 y pidió que no lleguen siempre así.
app.get('/push/clave', auth.requireLogin, (req, res) => {
  res.json({ key: push.clavePublica() });
});

app.post('/push/suscribir', auth.requireLogin, async (req, res) => {
  const sub = req.body && req.body.subscription;
  if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return res.status(400).json({ ok: false, error: 'Suscripción incompleta' });
  }
  const yaExistia = !!db.prepare('SELECT 1 FROM push_subs WHERE endpoint = ?').get(sub.endpoint);
  push.guardarSuscripcion(req.user.id, sub);
  if (yaExistia) return res.json({ ok: true, prueba: false, yaActiva: true });
  const llego = await push.enviarASuscripcion(
    { endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    { title: '🔔 Notificaciones activadas', body: 'Así te llegarán los avisos de Crecimiento Futuro.', url: '/' }
  );
  res.json({ ok: true, prueba: llego, yaActiva: false });
});

app.post('/push/desuscribir', auth.requireLogin, (req, res) => {
  if (req.body && req.body.endpoint) push.quitarSuscripcion(req.body.endpoint);
  res.json({ ok: true });
});

app.post('/sync-offline', auth.requireLogin, (req, res) => {
  const ops = Array.isArray(req.body.ops) ? req.body.ops.slice(0, 200) : [];
  const resultados = [];
  const pagosSync = new Map(); // pagos aplicados por cartera, para el aviso push resumido
  const adelantosSync = new Map(); // adelantos aplicados por cartera, para su aviso resumido
  for (const op of ops) {
    const opId = String((op && op.opId) || '');
    const r = { opId, status: 'rechazado', error: 'Operación no válida.' };
    resultados.push(r);
    try {
      if (!/^[A-Za-z0-9-]{8,64}$/.test(opId)) throw new Error('Operación no válida.');
      if (db.prepare('SELECT 1 FROM sync_ops WHERE op_id = ?').get(opId)) {
        r.status = 'duplicado'; delete r.error; continue;
      }
      const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(Number(op.clientId));
      if (!c) throw new Error('El cliente ya no existe.');
      if (!auth.canAccessPortfolio(req.user, c.portfolio_id)) throw new Error('Sin acceso a esa cartera.');
      const ts = Number(op.ts);
      if (!Number.isFinite(ts) || ts <= 0) throw new Error('Sin hora de registro.');
      const fecha = new Date(ts);
      const opDay = todayKey(fecha);
      // Con las cajas explícitas (Víctor, 2026-12-02): si la caja de la
      // cartera sigue abierta, el registro entra al día de la caja,
      // aunque en el celular se haya capturado ya cambiado el calendario
      // (la caja no rueda a medianoche). Si Víctor ya cerró esa caja, o
      // el registro es de una caja anterior, se rechaza con el aviso de
      // siempre para resolverlo a mano, nunca se aplica sobre lo cerrado.
      const cajaSync = stats.cajaAbierta(c.portfolio_id);
      if (!cajaSync) {
        throw new Error('La caja de esta cartera está cerrada; avisa a Víctor para registrarlo a mano.');
      }
      if (opDay < cajaSync.day_key || stats.diaCerrado(c.portfolio_id, opDay)) {
        throw new Error('Ese día ya está cerrado; avisa a Víctor para registrarlo a mano.');
      }
      const dayKey = cajaSync.day_key;
      const coords = coordsDe({ body: op });
      const marcarAplicada = () => db.prepare('INSERT INTO sync_ops (op_id, user_id) VALUES (?, ?)').run(opId, req.user.id);
      // El coordinador solo sincroniza PAGOS (Víctor, 2026-12-07): la
      // ruta le está permitida por la guarda global, pero su cola sin
      // conexión solo puede traer pagos; cualquier otra operación suya
      // se rechaza aquí.
      if (req.user.role === 'coordinador' && op.tipo !== 'pago') {
        throw new Error('El coordinador solo puede registrar pagos.');
      }
      if (op.tipo === 'pago') {
        if (c.termino_day_key) throw new Error('Este cliente ya terminó de pagar.');
        let amount;
        if (op.modo === 'cuota') amount = Math.min(c.cuota_cents, c.saldo_cents);
        else amount = Math.round(Number(op.montoCents));
        if (!amount || amount <= 0) throw new Error('Monto no válido.');
        if (amount > c.saldo_cents) amount = c.saldo_cents;
        const createdAt = fecha.toISOString().slice(0, 19).replace('T', ' ');
        const metodoSync = op.metodo === 'transferencia' ? 'transferencia' : 'efectivo';
        const descripcionSync = String(op.descripcion || '').trim().slice(0, 200) || null;
        // Un solo pago por cliente y día (Víctor, 2026-12-21): si el
        // cliente ya tiene un pago aplicado en el día de la caja, esta
        // captura sin conexión se RECHAZA; ya no se suma al registro
        // del día como antes. La corrección es con «Editar pago». El
        // reenvío del mismo lote sigue reportándose «duplicado» por el
        // opId en sync_ops (revisión de arriba) y no llega hasta aquí.
        const pagoYaSync = db.prepare('SELECT 1 AS ok FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1').get(c.id, dayKey);
        if (pagoYaSync) throw new Error('Este cliente ya tiene un pago ese día; para corregirlo usa «Editar pago».');
        let regSync;
        db.tx(() => {
          regSync = registrarPagoDelDia(c, dayKey, amount, metodoSync, coords, descripcionSync, createdAt, req.user.id);
          db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(c.id, dayKey);
          marcarAplicada();
        });
        logActividad(req.user, 'Pago registrado (sin conexión)', `${c.name}: ${fmtMoney(amount)}${metodoSync === 'transferencia' ? ' · Transferencia' : ''}${regSync.fusionado ? ` (sumado a su pago de hoy: ${fmtMoney(regSync.total)})` : ''}`, { portfolioId: c.portfolio_id, clientId: c.id, lat: coords.lat, lng: coords.lng });
        const accSync = pagosSync.get(c.portfolio_id) || { cantidad: 0, total: 0 };
        accSync.cantidad++; accSync.total += amount;
        pagosSync.set(c.portfolio_id, accSync);
      } else if (op.tipo === 'adelanto') {
        // El adelanto viaja en la cola con las mismas reglas de los pagos
        // (id único anti-duplicados y rechazo si la caja ya cerró, en las
        // revisiones de arriba). Es solo una marca de control del día de
        // la caja (dayKey): cubre al cliente ese mismo día y no lleva
        // monto ni forma de pago (las operaciones guardadas por versiones
        // anteriores de la app pueden traerlos; se ignoran).
        if (c.termino_day_key) throw new Error('Este cliente ya terminó de pagar.');
        const createdAt = fecha.toISOString().slice(0, 19).replace('T', ' ');
        const descripcionSync = String(op.descripcion || '').trim().slice(0, 200) || null;
        db.tx(() => {
          db.prepare('INSERT INTO adelantos (client_id, portfolio_id, day_key, amount_cents, metodo, descripcion, user_id, lat, lng, created_at) VALUES (?, ?, ?, 0, NULL, ?, ?, NULL, NULL, ?)')
            .run(c.id, c.portfolio_id, dayKey, descripcionSync, req.user.id, createdAt);
          marcarAplicada();
        });
        logActividad(req.user, 'Adelanto registrado (sin conexión)', `${c.name}: no paga hoy`, { portfolioId: c.portfolio_id, clientId: c.id });
        const accAd = adelantosSync.get(c.portfolio_id) || { cantidad: 0 };
        accAd.cantidad++;
        adelantosSync.set(c.portfolio_id, accAd);
      } else if (op.tipo === 'sin_pago') {
        const pago = db.prepare('SELECT 1 FROM payments WHERE client_id = ? AND day_key = ?').get(c.id, dayKey);
        if (pago) throw new Error('Ese cliente ya tiene un pago ese día.');
        const cubiertoSync = db.prepare('SELECT 1 AS ok FROM adelantos WHERE client_id = ? AND day_key = ?').get(c.id, dayKey);
        if (cubiertoSync) throw new Error('Ese cliente está cubierto por adelanto ese día; no cuenta como no pago.');
        db.tx(() => {
          db.prepare(`INSERT INTO no_payments (client_id, portfolio_id, day_key, reason) VALUES (?, ?, ?, 'sin_pago')
                      ON CONFLICT(client_id, day_key) DO UPDATE SET reason = 'sin_pago'`)
            .run(c.id, c.portfolio_id, dayKey);
          marcarAplicada();
        });
        logActividad(req.user, 'Marcó «No dio pago» (sin conexión)', c.name, { portfolioId: c.portfolio_id, clientId: c.id });
      } else if (op.tipo === 'quitar_marca') {
        db.tx(() => {
          db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(c.id, dayKey);
          marcarAplicada();
        });
        logActividad(req.user, 'Quitó la marca (sin conexión)', c.name, { portfolioId: c.portfolio_id, clientId: c.id });
      } else {
        throw new Error('Tipo de operación desconocido.');
      }
      r.status = 'aplicado'; delete r.error;
    } catch (e) {
      r.status = 'rechazado';
      r.error = (e && e.message) || 'No se pudo aplicar.';
    }
  }
  // Aviso push a la cuenta maestra: un solo resumen por cartera con los
  // pagos que llegaron de la sincronización sin conexión.
  for (const [portfolioId, accSync] of pagosSync) {
    const pSync = db.prepare('SELECT name FROM portfolios WHERE id = ?').get(portfolioId);
    push.avisarPagosSincronizados({ portfolioId, portfolioNombre: pSync ? pSync.name : 'Cartera', cantidad: accSync.cantidad, total: accSync.total, usuario: req.user }).catch(() => {});
  }
  for (const [portfolioId, accAd] of adelantosSync) {
    const pAd = db.prepare('SELECT name FROM portfolios WHERE id = ?').get(portfolioId);
    push.avisarAdelantosSincronizados({ portfolioId, portfolioNombre: pAd ? pAd.name : 'Cartera', cantidad: accAd.cantidad, usuario: req.user }).catch(() => {});
  }
  res.json({ ok: true, resultados });
});

app.post('/cliente/:id/desembolso', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  // Registrar un nuevo crédito por redesembolso: solo la cuenta maestra.
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  // Y con la caja abierta: el desembolso entra al día de la caja.
  const day = stats.diaDeTrabajo(c.portfolio_id);
  if (!day) return res.redirect(back(`/cartera/${c.portfolio_id}`, { err: MSJ_SIN_CAJA }));
  const monto = ajustarMontoCerrado(parsePesosToCents(req.body.monto));
  if (!monto) return res.redirect(back(`/cartera/${c.portfolio_id}`, { err: 'Escribe el monto otorgado del nuevo crédito.' }));
  const pagoHoy = db.prepare('SELECT 1 AS ok FROM payments WHERE client_id = ? AND day_key = ?').get(c.id, day);
  if (pagoHoy) return res.redirect(back(`/cartera/${c.portfolio_id}`, { err: `${c.name} ya tiene un pago registrado hoy; no se le puede registrar un desembolso.` }));
  const tipoRe = (req.body.tipo_credito || req.body.dia_pago || req.body.dia_pago2)
    ? datosTipoCredito(req.body)
    : { tipo: tipoDe(c).key, diaPago: c.dia_pago || null, diaPago2: c.dia_pago2 || null };
  if (tipoRe.error) return res.redirect(back(`/cartera/${c.portfolio_id}`, { err: tipoRe.error }));
  const nc = creditoDesdeMonto(monto, tipoRe.tipo);
  const fecha = req.body.fecha || day;
  db.tx(() => {
    db.prepare(`INSERT INTO disbursements (client_id, portfolio_id, day_key, monto_cents, saldo_cents, cuota_cents, cuotas, fecha_desembolso, prev_cuota_cents, prev_saldo_cents, created_at, tipo_credito, dia_pago, dia_pago2)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?)`)
      .run(c.id, c.portfolio_id, day, monto, nc.saldoCents, nc.cuotaCents, nc.cuotas, fecha, c.cuota_cents, c.saldo_cents, nc.tipo, tipoRe.diaPago, tipoRe.diaPago2);
    db.prepare(`UPDATE clients SET saldo_cents = ?, cuota_cents = ?, cuotas_restantes = ?, fecha_desembolso = ?, monto_otorgado_cents = ?, termino_day_key = NULL, termino_motivo = NULL, tipo_credito = ?, dia_pago = ?, dia_pago2 = ?, total_pagos = ? WHERE id = ?`)
      .run(nc.saldoCents, nc.cuotaCents, nc.cuotas, fecha, monto, nc.tipo, tipoRe.diaPago, tipoRe.diaPago2, nc.cuotas, c.id);
    db.prepare(`INSERT INTO no_payments (client_id, portfolio_id, day_key, reason) VALUES (?, ?, ?, 'nuevo_desembolso')
                ON CONFLICT(client_id, day_key) DO UPDATE SET reason = 'nuevo_desembolso'`)
      .run(c.id, c.portfolio_id, day);
  });
  logActividad(req.user, 'Registró nuevo crédito (desembolso)', `${c.name}: ${fmtMoney(monto)}`, { portfolioId: c.portfolio_id, clientId: c.id });
  res.redirect(back(`/cartera/${c.portfolio_id}`, { msg: `Nuevo crédito registrado para ${c.name}: saldo ${fmtMoney(nc.saldoCents)}, pago ${fmtMoney(nc.cuotaCents)}.` }));
});

// (Ya no hay «aplicación» de adelantos al abrir la caja: la marca cubre
// el MISMO día en que se registra — ver la ruta del adelanto —, así que
// abrir o reabrir una caja no activa ni arrastra ninguna cobertura.)

// ================= Abrir la caja (solo cuenta maestra) =================
// La caja de una cartera la abre SOLO Víctor: crea el renglón en cajas
// con el day_key de hoy (America/Chihuahua) y queda en la bitácora como
// «Abrió la caja». Máximo una caja abierta por cartera: si ya hay una,
// se avisa y no se crea otra. Si la caja de hoy se cerró y se quiere
// seguir trabajando, «abrir» REABRE esa misma caja (se le quita el
// cierre y se retira el corte del día), para que el día quede otra vez
// abierto tal como estaba.
// Destino tras abrir o cerrar una caja: los formularios del «Resumen de
// carteras» (la tarjeta del panel y el detalle de la cartera) mandan el
// campo «volver» con la ruta del resumen y la acción REGRESA ahí mismo,
// porque Víctor abre y cierra todas las cajas en una sola pasada desde
// el resumen y no quiere que cada acción lo meta a la cartera (Víctor,
// 2026-12-03). La ruta se valida contra el patrón exacto del resumen
// para no aceptar destinos arbitrarios; sin «volver» válido se usa el
// destino de siempre de cada ruta (Ventas al abrir, el Corte al cerrar).
function destinoTrasCaja(req, destinoNormal) {
  const v = String((req.body && req.body.volver) || '');
  // Destinos internos permitidos tras abrir/cerrar caja: el panel de
  // carteras y, desde el 2026-12-20 (Víctor), el apartado de
  // Movimientos de la cartera, que trae sus propios botones de
  // abrir/cerrar para no tener que salirse al panel.
  return /^(\/resumen-carteras(\/\d+)?|\/cartera\/\d+\/movimientos)$/.test(v) ? v : destinoNormal;
}

app.post('/cartera/:id/abrir-caja', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  const destino = destinoTrasCaja(req, `/cartera/${portfolio.id}`);
  const abierta = stats.cajaAbierta(portfolio.id);
  if (abierta) {
    return res.redirect(back(destino, { err: `La caja de ${portfolio.name} ya está abierta (desde ${fmtFechaHora(abierta.opened_at)}, día ${fmtFechaCorta(abierta.day_key)}).` }));
  }
  const hoy = todayKey();
  const cerradaHoy = stats.cajaDelDia(portfolio.id, hoy);
  if (cerradaHoy) {
    db.tx(() => {
      db.prepare('UPDATE cajas SET closed_at = NULL, closed_by = NULL WHERE id = ?').run(cerradaHoy.id);
      db.prepare('DELETE FROM day_closes WHERE portfolio_id = ? AND day_key = ?').run(portfolio.id, hoy);
    });
    logActividad(req.user, 'Reabrió la caja', `${portfolio.name} · día ${hoy}`, { portfolioId: portfolio.id });
    return res.redirect(back(destino, { msg: `Caja reabierta: ${portfolio.name} sigue trabajando el día ${fmtFechaCorta(hoy)}.` }));
  }
  db.prepare('INSERT INTO cajas (portfolio_id, day_key, opened_by) VALUES (?, ?, ?)').run(portfolio.id, hoy, req.user.id);
  logActividad(req.user, 'Abrió la caja', `${portfolio.name} · día ${hoy}`, { portfolioId: portfolio.id });
  res.redirect(back(destino, { msg: `Caja abierta: ${portfolio.name} · día ${fmtFechaCorta(hoy)}.` }));
});

// ================= Cerrar el día (solo cuenta maestra) =================
// Cerrar el día también es SOLO de Víctor: los asesores ni ven el botón
// y la ruta les devuelve 403. El día a cerrar es el que mande el
// formulario (el botón del Corte trae el día en pantalla; el del menú
// lateral, el día de la caja); sin día explícito se cierra el día de la
// caja abierta, o el de hoy si no hay caja. Al cerrar: se crea el corte
// (day_closes) como siempre y, si la caja abierta es de ese día, la caja
// queda marcada cerrada con su hora y autor. Cerrar un día pasado que
// nunca tuvo caja (p. ej. un día trabajado antes de esta función) sigue
// siendo posible desde el Corte de ese día: su corte queda sin caja y su
// apertura se muestra «sin registro».
app.post('/cartera/:id/cerrar-dia', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  const caja = stats.cajaAbierta(portfolio.id);
  const diaForm = /^\d{4}-\d{2}-\d{2}$/.test(req.body.day || '') ? req.body.day : null;
  const day = diaForm || (caja ? caja.day_key : todayKey());
  const s = stats.statsCartera(portfolio, day); // cifras del día, para el aviso push del cierre
  const pendientes = db.prepare('SELECT * FROM payments WHERE portfolio_id = ? AND day_key = ? AND applied = 0 ORDER BY id ASC').all(portfolio.id, day);
  db.tx(() => {
    for (const p of pendientes) {
      const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(p.client_id);
      if (!c) continue;
      // Pagos viejos que quedaron pendientes de aplicar: se aplican con la
      // misma función de los pagos nuevos (saldo y cuotas al momento).
      aplicarPagoAlCliente(c, p.amount_cents, day);
      db.prepare('UPDATE payments SET applied = 1 WHERE id = ?').run(p.id);
    }
    // El cierre guarda hora exacta (closed_at) y quién cerró, para el
    // control de apertura y cierre de cada cartera.
    db.prepare('INSERT OR IGNORE INTO day_closes (portfolio_id, day_key, closed_by, closed_by_name) VALUES (?, ?, ?, ?)')
      .run(portfolio.id, day, req.user.id, req.user.display_name);
    // Si la caja abierta es la de este día, queda cerrada en el mismo
    // momento y con el mismo autor.
    if (caja && caja.day_key === day) {
      db.prepare("UPDATE cajas SET closed_at = datetime('now'), closed_by = ? WHERE id = ?").run(req.user.id, caja.id);
    }
  });
  stats.ensureWeeklySnapshots(true);
  logActividad(req.user, 'Cerró el día', `${portfolio.name}: se aplicaron ${pendientes.length} pagos`, { portfolioId: portfolio.id });
  // Aviso push a la cuenta maestra (sin bloquear la respuesta).
  push.avisarCierreDia({ portfolio, s, usuarioQueCerro: req.user }).catch(() => {});
  const destinoCierre = destinoTrasCaja(req, `/cartera/${portfolio.id}/corte?day=${day}`);
  res.redirect(back(destinoCierre, { msg: pendientes.length ? `Día cerrado: se aplicaron ${pendientes.length} pagos que estaban pendientes.` : 'Día cerrado.' }));
});

// ================= Movimientos de caja (cuadre por cartera) =================
// Apartado para cuadrar cada cartera: junta los movimientos automáticos
// del día (pagos = ingresos, desembolsos = egresos) con los movimientos
// capturados a mano, cada uno con su descripción de qué ingreso o egreso
// es. La caja de cada día abre en $0: al cerrar el día el saldo se entrega
// y el siguiente día de corte empieza de cero.
function movimientosDelDia(portfolioId, dayKey) {
  return db.prepare('SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(portfolioId, dayKey);
}
// Lista chica de los movimientos capturados a mano, para el sub-apartado
// «MOVIMIENTOS» del bloque de caja (menú lateral y detalle del panel
// «Resumen de carteras»): un renglón por movimiento con descripción, hora
// y monto con signo, para ver de un vistazo qué entró y qué salió a mano.
function movManualesListaHtml(cuadre) {
  if (!cuadre || !cuadre.manuales || !cuadre.manuales.length) return '';
  return cuadre.manuales.map(m => {
    const ing = m.tipo === 'ingreso';
    const hora = m.created_at ? fmtHora(m.created_at) : '';
    return `<div class="dmov-row ${ing ? 'ing' : 'egr'}"><span class="dmov-desc">${esc(m.descripcion)}</span>${hora ? `<span class="dmov-hora">${esc(hora)}</span>` : ''}<b class="dmov-monto">${ing ? '+' : '−'}${fmtMoney(m.monto_cents)}</b></div>`;
  }).join('');
}
function cuadreCaja(portfolioId, dayKey, s) {
  const manuales = movimientosDelDia(portfolioId, dayKey);
  const ingMan = manuales.filter(m => m.tipo === 'ingreso').reduce((t, m) => t + m.monto_cents, 0);
  const egrMan = manuales.filter(m => m.tipo === 'egreso').reduce((t, m) => t + m.monto_cents, 0);
  // Los adelantos NO entran aquí: son marcas de control sin dinero (el
  // dinero de esos clientes entró como pago normal el día que se
  // registró), así que la caja solo suma pagos y movimientos manuales.
  const ingresos = s.recaudado + ingMan;
  const egresos = s.desembolsado + egrMan;
  return { manuales, ingMan, egrMan, ingresos, egresos, saldo: ingresos - egresos };
}
function diaCerradoDb(portfolioId, dayKey) {
  return !!db.prepare('SELECT 1 AS ok FROM day_closes WHERE portfolio_id = ? AND day_key = ?').get(portfolioId, dayKey);
}

app.get('/cartera/:id/movimientos', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const day = diaVista(req, portfolio.id);
  const s = stats.statsCartera(portfolio, day);
  req.drawerData = { portfolio, s };
  const cuadre = cuadreCaja(portfolio.id, day, s);
  // Se captura solo en el día de la caja abierta mientras siga abierta.
  // El coordinador no edita movimientos: para él la lista nunca es
  // editable (él solo registra pagos, desde Ventas).
  const editable = !!s.caja && day === s.caja.day_key && !s.cerrado && req.user.role !== 'coordinador';
  // Presentación (Víctor, 2026-12-08): hasta arriba van, uno por uno,
  // los movimientos que opera la cuenta maestra (los desembolsos y los
  // movimientos capturados a mano: ingresos, egresos, ajustes y
  // cuadres); los pagos ya no se listan uno por uno, se agrupan en una
  // sola línea por quien los registró (asesor o coordinador) con su
  // total y su número de pagos. Es solo la presentación: el cuadre
  // (ingresos, egresos y saldo de la caja) se calcula igual que siempre
  // desde statsCartera y los movimientos manuales, y el saldo corrido
  // de cada renglón se acumula en el orden mostrado hasta cerrar en el
  // mismo balance de arriba.
  const itemsMaestra = [];
  // Los adelantos no aparecen en Movimientos: son marcas de control sin
  // dinero, no movimientos de caja.
  for (const d of s.desembolsos) itemsMaestra.push({ ts: d.created_at || '', tipo: 'egreso', desc: `Desembolso a ${d.client_name}`, detalle: d.prev_saldo_cents ? 'Desembolsó de nuevo' : 'Cliente nuevo', monto: d.monto_cents });
  for (const m of cuadre.manuales) itemsMaestra.push({ ts: m.created_at || '', tipo: m.tipo, desc: m.descripcion, detalle: `Registrado por ${m.username || '—'}`, monto: m.monto_cents, manualId: m.id, manualDesc: m.descripcion });
  itemsMaestra.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  // Pagos agrupados por autor: los registros sin autor asentado (los de
  // antes de que el pago guardara quién lo capturó) se atribuyen al
  // asesor de la cartera, que es quien los cobra.
  const asesorCartera = db.prepare(`SELECT u.display_name FROM user_portfolios up JOIN users u ON u.id = up.user_id WHERE up.portfolio_id = ? AND u.role = 'asesor' ORDER BY u.id ASC LIMIT 1`).get(portfolio.id);
  const gruposPagos = new Map();
  for (const p of s.pagos) {
    const clave = p.user_id || 0;
    if (!gruposPagos.has(clave)) gruposPagos.set(clave, { nombre: p.autor_nombre || (asesorCartera ? asesorCartera.display_name : 'Asesor'), total: 0, n: 0 });
    const g = gruposPagos.get(clave);
    g.total += p.amount_cents; g.n += 1;
  }
  const itemsPagos = [...gruposPagos.values()].map(g => ({ ts: '', tipo: 'ingreso', desc: `Pagos de ${g.nombre}`, detalle: `${g.n} pago${g.n === 1 ? '' : 's'}`, monto: g.total }));
  const totalEventos = s.pagos.length + itemsMaestra.length;
  let acumulado = 0;
  const filaHtml = (it) => {
    acumulado += it.tipo === 'ingreso' ? it.monto : -it.monto;
    return `<div class="mov-card">
      <span class="mov-ico ${it.tipo}">${it.tipo === 'ingreso' ? '↑' : '↓'}</span>
      <div class="mov-info"><b>${esc(it.desc)}</b>
        <div class="mov-fecha">📅 ${it.ts ? esc(fmtFechaHora(it.ts)) : esc(fmtFechaCorta(day))}</div>
        <div class="mov-det">${esc(it.detalle)}</div></div>
      <div class="mov-lado">
        <div class="mov-monto ${it.tipo}">${it.tipo === 'ingreso' ? '+' : '−'} ${fmtMoney(it.monto)}</div>
        <div class="mov-saldo">Saldo: ${fmtMoney(acumulado)}</div>
        ${it.manualId && editable && req.user.role === 'admin' ? `<button type="button" class="btn small abrir-editar-mov" data-editar-mov="${it.manualId}">✏️ Editar</button><form method="post" action="/movimiento/${it.manualId}/editar" class="editar-mov-form" data-editar-mov="${it.manualId}" hidden>${csrfField(req)}<label>Monto $<input class="campo-input" type="number" name="monto" step="0.01" min="0" inputmode="decimal" value="${(it.monto / 100).toFixed(2)}" required></label><label>Descripción<input class="campo-input" type="text" name="descripcion" value="${esc(it.manualDesc || it.desc)}" maxlength="200" required></label><button class="btn small primary" type="submit">Guardar</button></form>` : ''}
        ${it.manualId && editable ? `<form method="post" action="/movimiento/${it.manualId}/eliminar" class="inline" onsubmit="return confirm('¿Quitar este movimiento?')">${csrfField(req)}<button class="btn small danger" type="submit">Quitar</button></form>` : ''}
      </div>
    </div>`;
  };
  const filasMaestra = itemsMaestra.map(filaHtml).join('');
  const filasPagos = itemsPagos.map(filaHtml).join('');
  res.send(layout(req, 'Movimientos', `
    <div class="rc-topbar">
      <p class="rc-volver"><a href="/cartera/${portfolio.id}">← Volver a la cartera</a></p>
      ${selectorMovimientosHtml(req, portfolio)}
    </div>
    <div class="card mov-head">
      <div class="mov-head-top">
        <span class="mov-wallet">💼</span>
        <div class="mov-head-nombres"><div class="mov-consultando">CONSULTANDO</div><div class="mov-cartera">${esc(portfolio.name)}</div></div>
        <span class="mov-estado">${s.cerrado ? 'Día cerrado ✔' : (s.caja && s.caja.day_key === day) ? 'Día abierto' : 'Caja cerrada'} · ${esc(fmtFechaCorta(day))}</span>
      </div>
      <div class="mov-div"></div>
      <div class="mov-balance-label">BALANCE</div>
      <div class="mov-balance${cuadre.saldo < 0 ? ' neg' : ''}">${fmtMoney(cuadre.saldo)}</div>
      <div class="mov-count">${totalEventos} movimiento${totalEventos === 1 ? '' : 's'} · la caja abre en $0 cada día</div>
      <div class="mov-div"></div>
      <div class="mov-totales">
        <div class="mov-total ing"><span class="mov-arrow ing">↑</span><div><span>Ingresos</span><b>${fmtMoney(cuadre.ingresos)}</b><small>pagos ${fmtMoney(s.recaudado)}${cuadre.ingMan ? ` + otros ${fmtMoney(cuadre.ingMan)}` : ''}</small></div></div>
        <div class="mov-total egr"><span class="mov-arrow egr">↓</span><div><span>Egresos</span><b>${fmtMoney(cuadre.egresos)}</b><small>desembolsos ${fmtMoney(s.desembolsado)}${cuadre.egrMan ? ` + otros ${fmtMoney(cuadre.egrMan)}` : ''}</small></div></div>
      </div>
    </div>
    ${req.user.role === 'admin' ? `<div class="card">
      ${s.caja
        ? `<form method="post" action="/cartera/${portfolio.id}/cerrar-dia" onsubmit="return confirm('¿Cerrar la caja de ${esc(portfolio.name)}? Se genera el corte del día.')">${csrfField(req)}<input type="hidden" name="day" value="${s.caja.day_key}"><input type="hidden" name="volver" value="/cartera/${portfolio.id}/movimientos"><button class="btn danger big" type="submit" style="width:100%">🔴 Cerrar caja</button></form>
      <p class="muted" style="margin:6px 0 0">Caja abierta del ${esc(fmtFechaCorta(s.caja.day_key))}. Al cerrarla se genera el corte del día y ya no se registra nada hasta abrir otra caja.</p>`
        : `<form method="post" action="/cartera/${portfolio.id}/abrir-caja" onsubmit="return confirm('¿Abrir la caja de ${esc(portfolio.name)}?')">${csrfField(req)}<input type="hidden" name="volver" value="/cartera/${portfolio.id}/movimientos"><button class="btn primary big" type="submit" style="width:100%">🟢 Abrir caja</button></form>
      <p class="muted" style="margin:6px 0 0">Sin caja abierta: la cartera está en modo de consulta. La caja se abre con el día de hoy.</p>`}
    </div>` : ''}
    ${editable ? `<div class="card">
      <h3 class="rc-semana-tit">⚡ Movimientos rápidos</h3>
      <div class="rc-fila"><span>Se recolectó en esta caja</span><b>${fmtMoney(s.recaudado)}</b></div>
      <div class="rc-fila"><span>Se desembolsó en esta caja</span><b>${fmtMoney(s.desembolsado)}</b></div>
      <p style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
        <button type="button" class="btn mov-rapido" data-tipo="egreso" data-monto="${s.recaudado / 100}" data-desc="Entrega de lo recolectado" ${s.recaudado ? '' : 'disabled'}>⬇ Egreso por lo recolectado</button>
        <button type="button" class="btn mov-rapido" data-tipo="ingreso" data-monto="${s.desembolsado / 100}" data-desc="Fondeo de lo desembolsado" ${s.desembolsado ? '' : 'disabled'}>⬆ Ingreso por lo desembolsado</button>
      </p>
      <p class="muted" style="margin:6px 0 0">El botón llena el formulario con esa cantidad ya puesta; revisas y tocas «Guardar movimiento».</p>
    </div>
    <script>
    // Movimientos rápidos de caja (Víctor, 2026-12-20): para hacer los
    // movimientos de la caja sin teclear cantidades, cada botón llena
    // el formulario con el total recolectado o el total desembolsado
    // de la caja abierta (su día abarca todos los días que la caja
    // lleve abierta, porque todo se registra con el día de la caja).
    // El script vive en la página por la caché del service worker.
    document.querySelectorAll('.mov-rapido').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var form = document.getElementById('mov-form');
        var overlay = document.getElementById('mov-overlay');
        if (!form || !overlay) return;
        var radio = form.querySelector('input[name="tipo"][value="' + btn.getAttribute('data-tipo') + '"]');
        if (radio) radio.checked = true;
        var monto = document.getElementById('mov-monto');
        if (monto) monto.value = btn.getAttribute('data-monto');
        var desc = document.getElementById('mov-desc');
        if (desc) desc.value = btn.getAttribute('data-desc');
        overlay.hidden = false;
        document.body.classList.add('sheet-open');
      });
    });
    </script>` : ''}
    <div class="mov-lista">
      ${totalEventos ? `${filasMaestra ? `<div class="mov-seccion">Movimientos de la cuenta maestra</div>${filasMaestra}` : ''}${filasPagos ? `<div class="mov-seccion">Pagos de los asesores</div>${filasPagos}` : ''}` : '<div class="card"><p class="muted">Sin movimientos todavía. La caja de hoy empieza en $0.</p></div>'}
    </div>
    ${editable ? `<button type="button" class="fab" id="mov-add" aria-label="Agregar movimiento">+</button>
    <div class="mov-overlay" id="mov-overlay" hidden>
      <div class="mov-form-head">
        <button type="button" class="sheet-head-btn" id="mov-cancel">‹ Volver</button>
        <div class="mov-form-title">Nuevo movimiento</div>
        <button type="submit" form="mov-form" class="sheet-save">Guardar</button>
      </div>
      <form id="mov-form" method="post" action="/cartera/${portfolio.id}/movimientos">
        ${csrfField(req)}
        <div class="campo-card"><div class="campo-ico">⇄</div><div class="campo-main">
          <div class="campo-label">Tipo *</div>
          <div class="sheet-metodo" role="radiogroup" aria-label="Tipo de movimiento">
            <label><input type="radio" name="tipo" value="ingreso" checked> ⬆ Ingreso</label>
            <label><input type="radio" name="tipo" value="egreso"> ⬇ Egreso</label>
          </div>
          <div class="campo-ayuda">Ingreso: entra dinero a la caja. Egreso: sale dinero.</div>
        </div></div>
        <div class="campo-card"><div class="campo-ico">💵</div><div class="campo-main">
          <div class="campo-label">Valor *</div>
          <input class="campo-input" id="mov-monto" type="number" name="monto" step="0.01" min="0" inputmode="decimal" required placeholder="0">
        </div></div>
        <div class="campo-card"><div class="campo-ico">📝</div><div class="campo-main">
          <div class="campo-label">Descripción *</div>
          <input class="campo-input" id="mov-desc" name="descripcion" required placeholder="Descripción del movimiento">
        </div></div>
        <div class="campo-card"><div class="campo-ico">💼</div><div class="campo-main">
          <div class="campo-label">Cartera</div>
          <div class="campo-valor">${esc(portfolio.name)}</div>
        </div></div>
        <button class="btn primary big" type="submit">Guardar movimiento</button>
      </form>
    </div>` : '<div class="card"><p class="muted">Este día no es el de la caja abierta (o ya se cerró): los movimientos quedan solo de consulta. La caja de cada día de corte abre en $0.</p></div>'}
  `));
});

app.post('/cartera/:id/movimientos', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  // El movimiento manual entra al día de la caja abierta; sin caja, no.
  const day = stats.diaDeTrabajo(portfolio.id);
  const destino = `/cartera/${portfolio.id}/movimientos`;
  if (!day) return res.redirect(back(destino, { err: MSJ_SIN_CAJA }));
  if (diaCerradoDb(portfolio.id, day)) return res.redirect(back(destino, { err: 'El día ya está cerrado; no se pueden agregar movimientos.' }));
  const tipo = req.body.tipo === 'egreso' ? 'egreso' : 'ingreso';
  const monto = parsePesosToCents(req.body.monto);
  const descripcion = String(req.body.descripcion || '').trim();
  if (!monto) return res.redirect(back(destino, { err: 'Escribe el monto del movimiento.' }));
  if (!descripcion) return res.redirect(back(destino, { err: 'Escribe la descripción: qué ingreso o egreso es.' }));
  db.prepare('INSERT INTO movimientos (portfolio_id, day_key, tipo, monto_cents, descripcion, user_id, username) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(portfolio.id, day, tipo, monto, descripcion, req.user.id, req.user.username);
  logActividad(req.user, tipo === 'ingreso' ? 'Registró un ingreso' : 'Registró un egreso', `${descripcion}: ${fmtMoney(monto)} (${portfolio.name})`, { portfolioId: portfolio.id });
  res.redirect(back(destino, { msg: 'Movimiento agregado.' }));
});

app.post('/movimiento/:id/eliminar', auth.requireLogin, (req, res) => {
  const m = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(req.params.id);
  if (!m) return res.redirect(back('/', { err: 'Movimiento no encontrado.' }));
  const portfolio = getPortfolio(req, res, m.portfolio_id);
  if (!portfolio) return;
  const destino = `/cartera/${portfolio.id}/movimientos`;
  if (m.day_key !== stats.diaDeTrabajo(portfolio.id) || diaCerradoDb(portfolio.id, m.day_key)) {
    return res.redirect(back(destino, { err: 'Solo se pueden quitar movimientos del día de la caja abierta, mientras siga abierta.' }));
  }
  db.prepare('DELETE FROM movimientos WHERE id = ?').run(m.id);
  logActividad(req.user, 'Quitó un movimiento', `${m.descripcion}: ${fmtMoney(m.monto_cents)} (${portfolio.name})`, { portfolioId: portfolio.id });
  res.redirect(back(destino, { msg: 'Movimiento quitado.' }));
});

// Editar un movimiento manual (solo la cuenta maestra, Víctor,
// 2026-12-08): corregir el monto y la descripción de un ingreso, egreso
// o ajuste capturado a mano, sin quitarlo y volverlo a capturar. El
// saldo de la caja y el cuadre se recalculan solos con el monto nuevo
// (salen de la misma tabla). Solo movimientos de la caja abierta y
// mientras siga abierta, como al quitarlos; los pagos se corrigen con
// «Editar pago» y los desembolsos desde la venta, no aquí. Queda en
// bitácora como «Editó un movimiento», con el monto anterior y el nuevo.
app.post('/movimiento/:id/editar', auth.requireLogin, (req, res) => {
  const m = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(req.params.id);
  if (!m) return res.redirect(back('/', { err: 'Movimiento no encontrado.' }));
  const portfolio = getPortfolio(req, res, m.portfolio_id);
  if (!portfolio) return;
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  const destino = `/cartera/${portfolio.id}/movimientos`;
  if (m.day_key !== stats.diaDeTrabajo(portfolio.id) || diaCerradoDb(portfolio.id, m.day_key)) {
    return res.redirect(back(destino, { err: 'Solo se pueden editar movimientos del día de la caja abierta, mientras siga abierta.' }));
  }
  const monto = parsePesosToCents(req.body.monto);
  const descripcion = String(req.body.descripcion || '').trim();
  if (!monto) return res.redirect(back(destino, { err: 'Escribe el monto del movimiento.' }));
  if (!descripcion) return res.redirect(back(destino, { err: 'Escribe la descripción: qué ingreso o egreso es.' }));
  db.prepare('UPDATE movimientos SET monto_cents = ?, descripcion = ? WHERE id = ?').run(monto, descripcion, m.id);
  logActividad(req.user, 'Editó un movimiento', `«${m.descripcion}» ${fmtMoney(m.monto_cents)} → «${descripcion}» ${fmtMoney(monto)} (${portfolio.name})`, { portfolioId: portfolio.id });
  res.redirect(back(destino, { msg: 'Movimiento actualizado.' }));
});

// ================= Corte del día (panel) =================
function listaNombres(items, render) {
  if (!items.length) return '<p class="muted">Ninguno.</p>';
  return '<ul class="plain-list">' + items.map(render).join('') + '</ul>';
}

// ===== Secciones del Corte y el Resumen del día (Víctor, 2026-12-03) =====
// Rediseño SOLO de presentación: cada apartado es una tarjeta limpia con
// encabezado (título, conteo y total a la derecha), renglones con el
// nombre en semibold, la línea de detalle en gris debajo y el monto
// alineado a la derecha sin partirse, y banda de pie con los desgloses.
// Los datos, cifras, enlaces y notas son EXACTAMENTE los mismos que
// salían con las listas de viñetas; solo cambia cómo se ven.
function secRow(nombre, detalle, monto, montoCls) {
  return `<div class="sec-row"><div class="sec-main"><div class="sec-nombre">${nombre}</div>${detalle ? `<div class="sec-det">${detalle}</div>` : ''}</div>${monto ? `<div class="sec-monto${montoCls ? ' ' + montoCls : ''}">${monto}</div>` : ''}</div>`;
}
function secLista(items, render) {
  if (!items.length) return '<p class="sec-vacio">Ninguno.</p>';
  return items.map(render).join('');
}
function secCard(titulo, conteo, cuerpo, opts = {}) {
  return `<div class="card sec-card${opts.cls ? ' ' + opts.cls : ''}">
    <div class="sec-head"><h2${opts.tituloCls ? ` class="${opts.tituloCls}"` : ''}>${titulo}${conteo !== null && conteo !== undefined ? ` <span class="sec-count">${conteo}</span>` : ''}</h2>${opts.total ? `<div class="sec-head-total"><span>${opts.totalLabel}</span><b>${opts.total}</b></div>` : ''}</div>
    ${cuerpo}
    ${opts.pie || ''}
    ${opts.nota ? `<p class="sec-nota">${opts.nota}</p>` : ''}
  </div>`;
}
// Detalle de la forma de pago de un registro: su método, o el desglose
// con montos cuando el registro fusionado del día suma capturas en
// efectivo y por transferencia (registro único por día, 2026-12-03).
function metodoDetallePago(p) {
  const d = desglosePago(p);
  if (d.efectivo > 0 && d.transferencia > 0) return `Efectivo ${fmtMoney(d.efectivo)} · Transferencia ${fmtMoney(d.transferencia)}`;
  return metodoPagoTexto(p);
}
// Detalle de un pago en las secciones: método · hora · «Ver ubicación»
// y la nota 📝 si trae descripción. Es la misma información que antes
// salía revuelta en la misma línea del nombre y el monto. Si el pago lo
// registró alguien que no es el asesor de la cartera (la cuenta maestra
// o, desde 2026-12-07, el coordinador cubriendo la ruta), se muestra su
// nombre: «Registrado por …».
function pagoDetalleHtml(p) {
  // Víctor (2026-12-17): en el Corte y en el Resumen del día cada pago
  // muestra también la CUOTA del cliente, para comparar de un vistazo lo
  // que abonó contra lo que le tocaba y detectar si dio de menos.
  const partes = [];
  if (p.client_cuota != null) partes.push(`Cuota ${fmtMoney(p.client_cuota)}`);
  partes.push(metodoDetallePago(p));
  const hora = fmtHora(p.created_at);
  if (hora) partes.push(hora);
  if (p.autor_nombre && p.autor_rol && p.autor_rol !== 'asesor') partes.push(`Registrado por ${p.autor_nombre}`);
  let det = esc(partes.join(' · '));
  if (p.lat) det += ` · <a target="_blank" rel="noopener" href="${mapaLink(p.lat, p.lng)}">Ver ubicación</a>`;
  if (p.descripcion) det += `<div class="pago-desc">📝 ${esc(p.descripcion)}</div>`;
  return det;
}
const secPagoRow = p => secRow(esc(p.client_name), pagoDetalleHtml(p), fmtMoney(p.amount_cents), 'ok');
const secMarcaRow = m => secRow(esc(m.client_name), m.reason === 'sin_pago' ? '<span class="txt-bad">No dio pago</span>' : 'Desembolsó de nuevo');
const secCondRow = cd => secRow(esc(cd.client_name), cd.descripcion ? esc(cd.descripcion) : '', fmtMoney(cd.amount_cents), 'cond');
const secAdelRow = a => secRow(esc(a.client_name), `cubierto por adelanto (hoy no paga)${a.descripcion ? ` · ${esc(a.descripcion)}` : ''}`);
app.get('/cartera/:id/corte', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const day = diaVista(req, portfolio.id);
  const s = stats.statsCartera(portfolio, day);
  const cuadre = cuadreCaja(portfolio.id, day, s);
  req.drawerData = { portfolio, s };
  res.send(layout(req, 'Corte del día', `
    <p><a href="/cartera/${portfolio.id}">← Volver a la cartera</a></p>
    <h1>Corte del día — ${esc(portfolio.name)}</h1>
    <p class="muted">${esc(fmtFechaLarga(day))} (${day}) · ${s.cerrado ? '<b>Día cerrado ✔</b>' : '<b>Día abierto</b>'}</p>
    <p class="muted">🟢 Apertura: <b>${s.apertura ? `${esc(fmtFechaHora(s.apertura.opened_at))}${s.apertura.usuario ? ` · ${esc(s.apertura.usuario)}` : ''}` : 'sin registro'}</b> · 🔴 Cierre: <b>${s.cierre ? `${esc(fmtFechaHora(s.cierre.closed_at))}${s.cierre.usuario ? ` · ${esc(s.cierre.usuario)}` : ''}` : 'sin cierre'}</b></p>
    ${s.cerrado ? '<div class="celebra" data-celebrar>🎉 <b>¡Día cerrado!</b> Buen trabajo: los pagos de hoy ya se aplicaron a los saldos.</div>' : ''}
    ${secCard('Pagos recibidos', s.pagos.length, secLista(s.pagos, secPagoRow), {
      total: fmtMoney(s.recaudado), totalLabel: 'Total recaudado',
      pie: `<div class="sec-pie">
        <div class="sec-pie-row"><span>💵 En efectivo</span><b>${fmtMoney(s.recaudadoEfectivo)}</b></div>
        <div class="sec-pie-row"><span>🏦 Por transferencia</span><b>${fmtMoney(s.recaudadoTransferencia)}</b></div>
        <div class="sec-pie-row fuerte"><span>Efectivo en mano (efectivo − desembolsos)</span><b>${fmtMoney(s.recaudadoEfectivo - s.desembolsado)}</b></div>
      </div>`
    })}
    ${secCard('No dieron pago', s.marcas.length, secLista(s.marcas, secMarcaRow))}
    ${secCard('Desembolsos', s.desembolsos.length, secLista(s.desembolsos, d => secRow(esc(d.client_name), `Nuevo saldo ${fmtMoney(d.saldo_cents)} · ${fmtCuotas(d.cuotas)} pagos de ${fmtMoney(d.cuota_cents)} · ${fmtFechaCorta(d.fecha_desembolso)}`, fmtMoney(d.monto_cents), 'navy')), {
      total: fmtMoney(s.desembolsado), totalLabel: 'Total desembolsado'
    })}
    ${s.condonaciones.length ? secCard('Condonaciones', s.condonaciones.length, secLista(s.condonaciones, secCondRow), {
      total: fmtMoney(s.condonadoCents), totalLabel: 'Total condonado',
      nota: 'No es dinero en caja: no suma a lo recaudado ni al saldo de caja. La condonación solo baja la deuda del cliente; ese dinero nunca entró.'
    }) : ''}
    ${s.adelantos.length ? secCard('Adelantos', s.adelantos.length, secLista(s.adelantos, secAdelRow), {
      cls: 'adelantos-card', tituloCls: 'adelanto-titulo',
      nota: 'Sin dinero: el pago ya se registró antes; es solo el control de que hoy no le toca pagar.'
    }) : ''}
    <div class="card sec-card">
      <div class="sec-head"><h2>Cuadre de caja</h2></div>
      <div class="drow ok"><span>Pagos</span><b>${fmtMoney(s.recaudado)}</b></div>
      <div class="drow"><span>— de capital</span><b>${fmtMoney(s.capitalCobrado)}</b></div>
      <div class="drow"><span>— de interés</span><b>${fmtMoney(s.interesCobrado)}</b></div>
      ${cuadre.ingMan ? `<div class="drow ok"><span>Otros ingresos</span><b>${fmtMoney(cuadre.ingMan)}</b></div>` : ''}
      <div class="drow subtotal"><span>Total ingresos</span><b>${fmtMoney(cuadre.ingresos)}</b></div>
      <div class="drow out"><span>Desembolsos</span><b>${fmtMoney(s.desembolsado)}</b></div>
      ${cuadre.egrMan ? `<div class="drow out"><span>Otros egresos</span><b>${fmtMoney(cuadre.egrMan)}</b></div>` : ''}
      <div class="drow subtotal"><span>Total egresos</span><b>${fmtMoney(cuadre.egresos)}</b></div>
      <div class="sec-saldo${cuadre.saldo < 0 ? ' neg' : ''}"><span>Saldo de caja del día</span><b>${fmtMoney(cuadre.saldo)}</b></div>
      <p class="sec-nota">Al cerrar el día, la caja queda en $0 y el siguiente día de corte abre en $0. El detalle, movimiento por movimiento, está en <a href="/cartera/${portfolio.id}/movimientos?day=${day}">Movimientos</a>.</p>
    </div>
    ${secCard('Sin registrar', s.sinRegistrar.length, secLista(s.sinRegistrar, c => secRow(esc(c.name))))}
    ${secCard('Terminaron de pagar hoy', s.terminadosHoy.length, secLista(s.terminadosHoy, c => secRow(esc(c.name), c.termino_motivo === 'condonacion' ? '(deuda condonada)' : '')))}
    <div class="actions-row">
      <a class="btn primary" href="/cartera/${portfolio.id}/corte.pdf?day=${day}">Descargar PDF de corte</a>
      <button class="btn" type="button" data-share-pdf="/cartera/${portfolio.id}/corte.pdf?day=${day}" data-share-title="Corte del día — ${esc(portfolio.name)}">Enviar PDF de corte por WhatsApp</button>
      ${s.desembolsos.length ? `<a class="btn" href="/cartera/${portfolio.id}/desembolsos.pdf?day=${day}">Descargar PDF de desembolsos</a>
      <button class="btn" type="button" data-share-pdf="/cartera/${portfolio.id}/desembolsos.pdf?day=${day}" data-share-title="Desembolsos — ${esc(portfolio.name)}">Enviar PDF de desembolsos por WhatsApp</button>` : ''}
      ${!s.cerrado && req.user.role === 'admin' ? `<form method="post" action="/cartera/${portfolio.id}/cerrar-dia" class="inline" onsubmit="return confirm('¿Cerrar el día?')">${csrfField(req)}<input type="hidden" name="day" value="${day}"><button class="btn warn" type="submit">Cerrar el día</button></form>` : ''}
    </div>
  `));
});

// ================= Clientes por quincena (bono de crecimiento) =================
// Víctor (2026-12-09): el conteo de clientes de la cartera se sigue por
// QUINCENA (del 1 al 15 y del 16 al fin de mes), porque el bono del
// asesor es por crecer +4 clientes netos en la quincena. Esta pantalla
// (la misma ruta de antes, /cartera/:id/semana) muestra el avance de la
// quincena en curso y el historial de quincenas cerradas. Los cortes
// semanales siguen existiendo por dentro (alimentan la mora semanal y
// el resumen de ayer), pero la vista de clientes ya es por quincena.
function estadoQuincenaHtml(a, paraAsesor) {
  if (a.estado === 'bono') return '<span class="qb-chip bono">🎉 ¡Bono alcanzado!</span>';
  if (a.estado === 'abajo') return `<span class="qb-chip abajo">📉 ${paraAsesor ? 'Llevas' : 'Lleva'} ${a.crecimiento} clientes</span>`;
  return `<span class="qb-chip faltan">🎯 ${paraAsesor ? 'Te' : 'Le'} falta${a.faltan === 1 ? '' : 'n'} ${a.faltan} cliente${a.faltan === 1 ? '' : 's'} para ${paraAsesor ? 'tu' : 'su'} bono</span>`;
}
// Tarjeta llamativa del avance del bono en la vista de Ventas del
// asesor: solo la ve el rol asesor (su propio avance). Formato de
// Víctor (2026-12-09): el crecimiento de la quincena EN GRANDE y con
// color (+N verde / −N rojo), y una línea con los días que faltan
// para cerrar la quincena y los clientes que le faltan, con la frase
// según su situación (bono, sobrado, cierre cercano, negativo o el
// caso general). La lógica de casos vive en stats.situacionBono y es
// la misma que usan las pushes del bono.
function bonoQuincenaHtml(portfolio) {
  const a = stats.avanceQuincena(portfolio.id);
  const pct = Math.max(0, Math.min(100, (a.crecimiento / stats.META_BONO_QUINCENA) * 100));
  const numTxt = a.crecimiento > 0 ? `+${a.crecimiento}` : a.crecimiento < 0 ? `−${Math.abs(a.crecimiento)}` : '0';
  const numCls = a.crecimiento > 0 ? 'positivo' : a.crecimiento < 0 ? 'negativo' : 'cero';
  const diasTxt = a.diasRestantes === 0
    ? 'Hoy cierra la quincena'
    : a.diasRestantes === 1
      ? 'Falta 1 día para cerrar la quincena'
      : `Faltan ${a.diasRestantes} días para cerrar la quincena`;
  const faltanTxt = `te falta${a.faltan === 1 ? '' : 'n'} ${a.faltan} cliente${a.faltan === 1 ? '' : 's'} para tu bono`;
  let titular, linea;
  switch (a.situacion) {
    case 'sobrado':
      titular = '🎉 <b>¡Bono alcanzado!</b>';
      linea = `Llevas <b>${numTxt}</b> — ¡vas sobrado! · ${diasTxt}`;
      break;
    case 'bono':
      titular = '🎉 <b>¡Bono alcanzado!</b>';
      linea = diasTxt;
      break;
    case 'negativo': {
      const recupTxt = a.diasRestantes === 0
        ? 'Hoy cierra la quincena'
        : a.diasRestantes === 1
          ? 'Te queda 1 día para recuperarte'
          : `Te quedan ${a.diasRestantes} días para recuperarte`;
      titular = `📉 <b>Llevas ${numTxt} clientes</b> esta quincena`;
      linea = `${recupTxt} · ${faltanTxt}`;
      break;
    }
    case 'cierre':
      titular = '⏳ <b>Ya estás por terminar la quincena, ¡mantente!</b>';
      linea = `${diasTxt} · ${faltanTxt}`;
      break;
    default:
      titular = `🎯 <b>Te falta${a.faltan === 1 ? '' : 'n'} ${a.faltan} cliente${a.faltan === 1 ? '' : 's'}</b> para tu bono`;
      linea = diasTxt;
  }
  return `<div class="card bono-quincena ${a.estado}">
    <div class="bq-titulo">🎯 Tu bono de quincena</div>
    <div class="bq-numero ${numCls}">${numTxt}</div>
    <div class="bq-texto">${titular}</div>
    <div class="bq-linea">${linea}</div>
    <div class="bq-barra"><div class="bq-relleno" style="width:${pct.toFixed(0)}%"></div></div>
    <div class="bq-detalle">Inicio: <b>${a.inicio}</b> · Hoy: <b>${a.actuales}</b> · Meta: <b>${a.meta}</b> · Quincena del ${fmtFechaCorta(a.quincenaInicio)} al ${fmtFechaCorta(a.quincenaFin)}</div>
  </div>`;
}

app.get('/cartera/:id/semana', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  stats.ensureQuincenaSnapshots();
  req.drawerData = { portfolio, s: stats.statsCartera(portfolio, stats.diaDeTrabajo(portfolio.id) || todayKey()) };
  const a = stats.avanceQuincena(portfolio.id);
  const movs = stats.movimientosQuincena(portfolio.id, a.quincenaInicio);
  const historial = stats.historialQuincenas(portfolio.id);
  const esAsesor = req.user.role === 'asesor';
  const fila = (h) => `<tr>
      <td>Quincena<br><span class="muted">${fmtFechaCorta(h.quincenaInicio)} al ${fmtFechaCorta(h.quincenaFin)}${h.oficial ? ' · reporte oficial' : ''}</span></td>
      <td class="num">${h.inicio}</td>
      <td class="num"><b>${h.cierre}</b></td>
      <td class="num">${diffSemanaHtml(h.crecimiento)}</td>
      <td>${h.bono ? '<span class="qb-chip bono">🎉 Bono</span>' : '<span class="muted">—</span>'}</td>
    </tr>`;
  res.send(layout(req, 'Clientes por quincena', `
    <p><a href="/cartera/${portfolio.id}">← Volver a la cartera</a></p>
    <h1>Clientes por quincena — ${esc(portfolio.name)}</h1>
    <p class="muted">El bono de la quincena se gana creciendo <b>+${stats.META_BONO_QUINCENA} clientes netos</b>: la meta es el conteo del inicio de la quincena más ${stats.META_BONO_QUINCENA}. Las quincenas van del 1 al 15 y del 16 al fin de mes.</p>
    ${esAsesor ? bonoQuincenaHtml(portfolio) : `
    <div class="card week-now">
      <h2>Quincena actual (${fmtFechaCorta(a.quincenaInicio)} al ${fmtFechaCorta(a.quincenaFin)})</h2>
      <div class="grid stats-grid">
        <div class="card stat"><span>Clientes al inicio</span><b>${a.inicio}</b></div>
        <div class="card stat"><span>Clientes hoy</span><b>${a.actuales}</b></div>
        <div class="card stat"><span>Meta del bono</span><b>${a.meta}</b></div>
        <div class="card stat"><span>Avance</span><b>${estadoQuincenaHtml(a, false)}</b></div>
      </div>
      <p class="muted">Nuevos en la quincena: ${movs.nuevos} · Terminaron en la quincena: ${movs.terminados} · Crecimiento neto: <b>${a.crecimiento > 0 ? '+' : ''}${a.crecimiento}</b></p>
    </div>`}
    <div class="card">
      <h2>Historial de quincenas</h2>
      ${historial.length ? `<div class="tabla-wrap"><table class="tabla">
        <thead><tr><th>Quincena</th><th class="num">Inicio</th><th class="num">Activos al cierre</th><th class="num">Crecimiento</th><th>Bono</th></tr></thead>
        <tbody>${historial.map(fila).join('')}</tbody>
      </table></div>` : '<p class="muted">Todavía no hay quincenas cerradas registradas.</p>'}
      <p class="muted">La foto del inicio de cada quincena se guarda sola al empezar (día 1 o 16) y ya no se mueve. El periodo 15 nov → 1 dic es el del comparativo oficial impreso de la empresa, con los números de ese reporte.</p>
    </div>
  `));
});

// ================= Tu resumen de ayer (asesor) =================
// Pantalla que abre el aviso push del día siguiente al cierre: cómo quedó
// la cartera de ese asesor tras cerrar el día. Solo conteos y porcentajes
// (clientes en mora, % de mora y su diferencia en puntos contra la semana
// anterior, clientes activos y su diferencia, gráfica de barras del % de
// mora de las últimas 5 semanas). NUNCA muestra saldos: ni el total por
// recaudar ni la mora en pesos. Por eso tampoco se prepara req.drawerData:
// el menú lateral de esta pantalla no trae las cifras en dinero del día.
function difPuntosHtml(d) {
  if (Math.abs(d) < 0.05) return '<span class="diff same">— igual que la semana anterior</span>';
  const v = Math.abs(d).toFixed(1);
  // En la mora, subir es malo (rojo) y bajar es bueno (verde).
  return d > 0
    ? `<span class="diff down">▲ subió ${v} puntos vs. la semana anterior</span>`
    : `<span class="diff up">▼ bajó ${v} puntos vs. la semana anterior</span>`;
}
app.get('/cartera/:id/resumen-ayer', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  stats.ensureWeeklySnapshots();
  const ultimo = db.prepare('SELECT MAX(day_key) AS d FROM day_closes WHERE portfolio_id = ? AND day_key < ?')
    .get(portfolio.id, todayKey());
  if (!ultimo || !ultimo.d) {
    return res.send(layout(req, 'Tu resumen de ayer', `
    <p><a href="/cartera/${portfolio.id}">← Volver a la cartera</a></p>
    <h1>Tu resumen de ayer — ${esc(portfolio.name)}</h1>
    <div class="card"><p class="muted">Todavía no hay un día cerrado de esta cartera para resumir. Cuando se cierre el día, al día siguiente te llegará el aviso con tu resumen.</p></div>
  `));
  }
  const r = stats.resumenAsesor(portfolio.id, ultimo.d);
  const maxPct = Math.max(...r.semanas.map(w => w.pctMora), 1);
  const barras = r.semanas.map(w => `
      <div class="gm-col">
        <div class="gm-val">${w.pctMora.toFixed(1)}%</div>
        <div class="gm-track"><div class="gm-barra${w.esCierre ? ' cierre' : ''}" style="height:${Math.max(w.pctMora > 0 ? 6 : 0, (w.pctMora / maxPct) * 100).toFixed(0)}%"></div></div>
        <div class="gm-sem">${fmtFechaCorta(w.weekStart)}${w.esCierre ? '<br><b>esta</b>' : ''}</div>
      </div>`).join('');
  res.send(layout(req, 'Tu resumen de ayer', `
    <p><a href="/cartera/${portfolio.id}">← Volver a la cartera</a></p>
    <h1>Tu resumen de ayer</h1>
    <p class="muted">${esc(portfolio.name)} · Cierre del ${esc(fmtFechaLarga(r.cierreDay))}</p>
    <div class="grid stats-grid resumen-ayer-grid">
      <div class="card stat big-stat"><span>Clientes en mora</span><b>${r.clientesMora}</b><small>con atraso acumulado en sus pagos</small></div>
      <div class="card stat big-stat"><span>Mora de tu cartera</span><b>${r.pctMora.toFixed(1)}%</b><small>${difPuntosHtml(r.difPuntos)}</small></div>
      <div class="card stat big-stat"><span>Clientes activos</span><b>${r.activos}</b><small>${diffSemanaHtml(r.difActivos)} vs. la semana anterior</small></div>
    </div>
    <div class="card">
      <h2>Mora por semana (%)</h2>
      <div class="grafica-mora">${barras}</div>
      <p class="muted">El % de mora de tu cartera al cierre de cada semana (lunes a domingo). La última barra es la semana del cierre de ayer.</p>
    </div>
  `));
});

// ================= Lista de cobranza imprimible =================
// La hoja de la cartera como las listas originales: clientes activos al
// inicio del día de hoy, ordenados por pagos por cobrar, con su fecha de
// desembolso, saldo por pagar y pago, lista para imprimir o
// guardar en PDF. La fila de totales (saldo y cuota de toda la cartera)
// solo la ve la cuenta maestra; el asesor no ve el saldo total.
app.get('/cartera/:id/lista', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const day = stats.diaDeTrabajo(portfolio.id) || todayKey();
  const s = stats.statsCartera(portfolio, day);
  req.drawerData = { portfolio, s };
  // La lista imprimible es la ruta del día: solo los clientes a los
  // que ese día les toca pagar según su tipo y su(s) día(s).
  const clientes = stats.clientesActivosAlInicio(portfolio.id, day).filter(c => tocaPagar(c, day));
  const esAdmin = auth.esSupervision(req.user);
  const totalSaldo = clientes.reduce((t, c) => t + c.saldo_cents, 0);
  const totalCuota = clientes.reduce((t, c) => t + c.cuota_cents, 0);
  const filas = clientes.map((c, i) => `<tr>
      <td class="num">${i + 1}</td>
      <td><b>${esc(c.name)}</b></td>
      <td>${esc(etiquetaCredito(c))}</td>
      <td>${fmtFechaCorta(c.fecha_desembolso)}</td>
      <td class="num">${fmtCuotas(c.cuotas_restantes)}</td>
      <td class="num">${fmtMoney(c.saldo_cents)}</td>
      <td class="num">${fmtMoney(c.cuota_cents)}</td>
    </tr>`).join('');
  res.send(layout(req, 'Lista de cobranza', `
    <p><a href="/cartera/${portfolio.id}">← Volver a la cartera</a></p>
    <h1>Lista de cobranza — ${esc(portfolio.name)}</h1>
    <p class="muted">Día de cobranza: <b>${diaCobranzaNombre(portfolio)}</b> · ${esc(fmtFechaLarga(day))} · ${clientes.length} clientes activos al inicio del día, en el orden de la hoja (por pagos por cobrar).</p>
    <div class="actions-row">
      <a class="btn primary" href="/cartera/${portfolio.id}/lista.pdf">Descargar PDF</a>
      <button class="btn" type="button" data-share-pdf="/cartera/${portfolio.id}/lista.pdf" data-share-title="Lista de cobranza — ${esc(portfolio.name)}">Compartir por WhatsApp</button>
    </div>
    <div class="card">
      ${clientes.length ? `<div class="tabla-wrap"><table class="tabla">
        <thead><tr><th class="num">#</th><th>Cliente</th><th>Tipo · Días de pago</th><th>Fecha de desembolso</th><th class="num">Pagos por cobrar</th><th class="num">Saldo por pagar</th><th class="num">Pago</th></tr></thead>
        <tbody>${filas}
        ${esAdmin ? `<tr class="total"><td></td><td><b>TOTAL</b></td><td></td><td></td><td class="num"><b>${fmtMoney(totalSaldo)}</b></td><td class="num"><b>${fmtMoney(totalCuota)}</b></td></tr>` : ''}
        </tbody>
      </table></div>` : '<p class="muted">Sin clientes activos en esta cartera.</p>'}
      ${esAdmin ? '' : '<p class="muted">La hoja en PDF trae los mismos datos, sin fila de totales.</p>'}
    </div>
  `));
});
app.get('/cartera/:id/lista.pdf', auth.requireLogin, async (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const day = stats.diaDeTrabajo(portfolio.id) || todayKey();
  const clientes = stats.clientesActivosAlInicio(portfolio.id, day).filter(c => tocaPagar(c, day));
  const buf = await pdfs.listaPDF({
    portfolioName: portfolio.name, dayKey: day,
    diaCobranza: diaCobranzaNombre(portfolio),
    clientes, esAdmin: auth.esSupervision(req.user),
  });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="lista-cobranza-${portfolio.id}-${day}.pdf"`);
  res.send(buf);
});

// ================= Clientes (antes «Directorio de clientes») =================
// Enlace directo al chat de WhatsApp de un número (mismo criterio que waLink:
// si son 10 dígitos se antepone el 52 de México).
function waChatLink(phone) {
  const p = String(phone || '').replace(/\D/g, '');
  if (!p) return null;
  const full = p.length === 10 ? '52' + p : p;
  return `https://wa.me/${full}`;
}
// ================= Terminados (créditos ya cerrados) =================
// Apartado en las opciones de la cartera (Víctor, 2026-12-17): los
// clientes que ya terminaron sus créditos, ordenados por nombre y con
// buscador. Cada persona muestra sus créditos terminados con las fechas
// (desembolso y término, y si fue liquidado o condonado); al tocar un
// crédito se abre su estado de cuenta con todo el detalle.
app.get('/cartera/:id/terminados', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const day = stats.diaDeTrabajo(portfolio.id) || todayKey();
  req.drawerData = { portfolio, s: stats.statsCartera(portfolio, day) };
  const terminados = stats.clientesTerminados(portfolio.id);
  // Monto otorgado de cada crédito: el guardado; si un crédito viejo no
  // lo trae, se deriva del total real (pagado + condonado + saldo) entre
  // el factor de su tipo de crédito, igual que en la hoja de venta.
  const pagadoPor = {}, condPor = {};
  if (terminados.length) {
    const ph = terminados.map(() => '?').join(',');
    const ids = terminados.map(c => c.id);
    for (const r of db.prepare(`SELECT client_id, SUM(amount_cents) AS t FROM payments WHERE client_id IN (${ph}) GROUP BY client_id`).all(...ids)) pagadoPor[r.client_id] = r.t;
    for (const r of db.prepare(`SELECT client_id, SUM(amount_cents) AS t FROM condonaciones WHERE client_id IN (${ph}) GROUP BY client_id`).all(...ids)) condPor[r.client_id] = r.t;
  }
  const montoDe = c => (c.monto_otorgado_cents > 0 ? c.monto_otorgado_cents : Math.round(((pagadoPor[c.id] || 0) + (condPor[c.id] || 0) + (c.saldo_cents || 0)) / factorDe(c)));
  // Agrupar por persona: quien renovó varias veces tiene varios créditos
  // terminados y se muestran juntos bajo su nombre.
  const personas = new Map();
  for (const c of terminados) {
    const clave = c.persona_id ? `p${c.persona_id}` : `n${normalizarTexto(c.name)}`;
    if (!personas.has(clave)) personas.set(clave, { name: c.name, creditos: [] });
    personas.get(clave).creditos.push(c);
  }
  const lista = [...personas.values()].sort((a, b) => (normalizarTexto(a.name) < normalizarTexto(b.name) ? -1 : 1));
  const filas = lista.map(p => {
    const creditos = p.creditos.map(c => `<a class="term-cred" href="/cliente/${c.id}/estado">
        <span class="term-cred-main">Crédito ${esc(tipoDe(c).label)} de ${fmtMoney(montoDe(c))} · Cuota ${fmtMoney(c.cuota_cents)}</span>
        <span class="term-cred-det">Desembolsó el ${esc(fmtFechaCorta(c.fecha_desembolso))} · Terminó el ${esc(fmtFechaCorta(c.termino_day_key))} · ${c.termino_motivo === 'condonacion' ? '💙 Condonado' : '✓ Liquidado'}</span>
      </a>`).join('');
    return `<div class="cli-row" data-dir-row data-name="${esc(p.name)}" data-estado="terminado">
      <div class="cli-ava" style="background:${colorAvatar(p.creditos[0])}">${esc(inicialesNombre(p.name))}</div>
      <div class="cli-info">
        <span class="cli-nombre">${esc(p.name)}</span>
        <div class="term-creditos">${creditos}</div>
      </div>
      <div class="cli-side"><span class="cli-chip fin">${p.creditos.length} crédito${p.creditos.length === 1 ? '' : 's'} terminado${p.creditos.length === 1 ? '' : 's'}</span></div>
    </div>`;
  }).join('');
  res.send(layout(req, 'Terminados', `
    <p><a href="/cartera/${portfolio.id}">← Volver a Ventas</a></p>
    <h1>✅ Terminados — ${esc(portfolio.name)}</h1>
    <p class="muted">Clientes que ya terminaron sus créditos en esta cartera, por nombre. Toca un crédito para ver su estado de cuenta con el detalle y las fechas.</p>
    <div class="cc-search">
      <input type="search" id="buscar-directorio" placeholder="Buscar cliente..." autocomplete="off">
    </div>
    ${terminados.length ? `<div class="dir-lista" id="lista-directorio">${filas}</div>
    <p class="muted" id="dir-sin-resultados" hidden>Ningún cliente coincide con la búsqueda.</p>` : '<div class="card"><p class="muted">Todavía ningún cliente ha terminado su crédito en esta cartera.</p></div>'}
  `));
});

app.get('/cartera/:id/directorio', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const todos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? ORDER BY name COLLATE NOCASE ASC').all(portfolio.id);
  req.drawerData = { portfolio, s: stats.statsCartera(portfolio, stats.diaDeTrabajo(portfolio.id) || todayKey()) };
  const nActivos = todos.filter(c => !c.termino_day_key).length;
  const nTerminados = todos.length - nActivos;
  // Personas registradas SIN crédito desde esta cartera (botón «+» de esta
  // misma pantalla): se mezclan en la lista con chip «Sin crédito» hasta
  // que reciban un crédito en esta cartera; entonces su renglón pasa a ser
  // el normal de cliente y este desaparece.
  const personasSinCredito = db.prepare(`SELECT pr.* FROM personas pr WHERE pr.portfolio_id = ?
    AND NOT EXISTS (SELECT 1 FROM clients c WHERE c.persona_id = pr.id AND c.portfolio_id = ?)
    ORDER BY pr.nombre COLLATE NOCASE ASC`).all(portfolio.id, portfolio.id);
  // Lista limpia estilo la referencia de Víctor: renglones con cuadrito de
  // foto o iniciales en pastel, nombre, dirección con pin y chip de estado.
  // El buscador y los chips filtran en el navegador (public/app.js).
  const filasClientes = todos.map(c => {
    const estado = !c.termino_day_key ? 'activo' : c.termino_motivo === 'condonacion' ? 'condonado' : 'terminado';
    const chipHtml = estado === 'activo'
      ? '<span class="cli-chip ok">✓ Activo</span>'
      : estado === 'condonado'
        ? '<span class="cli-chip cond">💙 Condonado</span>'
        : '<span class="cli-chip fin">Terminado</span>';
    const avatar = c.foto
      ? `<a class="cli-ava foto" href="/cliente/${c.id}/estado"><img src="/cliente/${c.id}/foto" alt="Foto de ${esc(c.name)}" loading="lazy"></a>`
      : `<a class="cli-ava" style="background:${colorAvatar(c)}" href="/cliente/${c.id}/estado">${esc(inicialesNombre(c.name))}</a>`;
    const dirHtml = c.lat
      ? `<a class="cli-dir link" target="_blank" rel="noopener" href="${mapaLink(c.lat, c.lng)}" title="Ver ubicación">${PIN_SVG}<span>${c.direccion ? esc(c.direccion) : 'Ver ubicación'}</span></a>`
      : c.direccion
        ? `<span class="cli-dir">${PIN_SVG}<span>${esc(c.direccion)}</span></span>`
        : '<span class="cli-dir sin">Sin dirección registrada</span>';
    const extras = [];
    if (c.phone) extras.push(`📞 ${esc(c.phone)}`);
    const ref = [c.referencia_nombre, c.referencia_telefono].filter(Boolean).map(esc).join(' · ');
    if (ref) extras.push(`Ref: ${ref}`);
    if (c.referencia) extras.push(`Referencia: ${esc(c.referencia)}`);
    const wa = waChatLink(c.phone);
    const waMsg = waMensajePagoLink(c);
    return { k: normalizarTexto(c.name), html: `<div class="cli-row" data-dir-row data-name="${esc(c.name)}" data-estado="${estado}" data-href="/cliente/${c.id}/estado">
      ${avatar}
      <div class="cli-info">
        <a class="cli-nombre" href="/cliente/${c.id}/estado">${esc(c.name)}</a>
        ${dirHtml}
        ${extras.length ? `<div class="cli-extra">${extras.join(' &nbsp;·&nbsp; ')}</div>` : ''}
      </div>
      <div class="cli-side">
        ${chipHtml}
        <div class="cli-btns">
          ${waMsg ? `<a class="cli-btn" target="_blank" rel="noopener" href="${waMsg}" title="Enviar mensaje por WhatsApp" aria-label="Enviar mensaje por WhatsApp a ${esc(c.name)}">💬</a>` : ''}
          ${wa ? `<a class="cli-btn" target="_blank" rel="noopener" href="${wa}" title="Abrir WhatsApp" aria-label="Abrir WhatsApp de ${esc(c.name)}">📲</a>` : ''}
          <a class="cli-btn" href="/cliente/${c.id}/editar?volver=directorio" title="Editar" aria-label="Editar a ${esc(c.name)}">✏️</a>
        </div>
      </div>
    </div>` };
  });
  const filasPersonas = personasSinCredito.map(p => {
    const urlEditar = `/persona/${p.id}/editar?cartera=${portfolio.id}`;
    const extras = [];
    if (p.phone) extras.push(`📞 ${esc(p.phone)}`);
    const ref = [p.referencia_nombre, p.referencia_telefono].filter(Boolean).map(esc).join(' · ');
    if (ref) extras.push(`Ref: ${ref}`);
    if (p.referencia) extras.push(`Referencia: ${esc(p.referencia)}`);
    return { k: normalizarTexto(p.nombre), html: `<div class="cli-row" data-dir-row data-name="${esc(p.nombre)}" data-estado="sin-credito" data-href="${urlEditar}">
      <a class="cli-ava" style="background:${colorAvatar({ id: 'p' + p.id })}" href="${urlEditar}">${esc(inicialesNombre(p.nombre))}</a>
      <div class="cli-info">
        <a class="cli-nombre" href="${urlEditar}">${esc(p.nombre)}</a>
        ${p.direccion ? `<span class="cli-dir">${PIN_SVG}<span>${esc(p.direccion)}</span></span>` : '<span class="cli-dir sin">Sin dirección registrada</span>'}
        ${extras.length ? `<div class="cli-extra">${extras.join(' &nbsp;·&nbsp; ')}</div>` : ''}
      </div>
      <div class="cli-side">
        <span class="cli-chip sincred">Sin crédito</span>
        <div class="cli-btns">
          <a class="cli-btn" href="${urlEditar}" title="Editar datos" aria-label="Editar datos de ${esc(p.nombre)}">✏️</a>
        </div>
      </div>
    </div>` };
  });
  // Clientes y personas sin crédito mezclados en un solo orden alfabético.
  const filas = [...filasClientes, ...filasPersonas]
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0))
    .map(f => f.html).join('');
  const hayFilas = todos.length > 0 || personasSinCredito.length > 0;
  res.send(layout(req, 'Clientes', `
    <p><a href="/cartera/${portfolio.id}">← Volver a la cartera ${esc(portfolio.name)}</a></p>
    <h1>Clientes</h1>
    <p class="muted">Cartera ${esc(portfolio.name)} · Dirección, WhatsApp y referencia de cada cliente. Toca un cliente para ver su estado de cuenta; los que dicen «Sin crédito» solo tienen sus datos registrados y al tocarlos se editan.${req.user.role === 'admin' ? ' Con el botón + registras a una persona sin crédito.' : ''}</p>
    <div class="cc-search">
      <input type="search" id="buscar-directorio" placeholder="Buscar cliente..." value="${esc(req.query.q || '')}" autocomplete="off">
    </div>
    <div class="chips-row" id="chips-directorio">
      <button type="button" class="fchip active" data-filter="todos">Todos <b>${todos.length + personasSinCredito.length}</b></button>
      <button type="button" class="fchip" data-filter="activos">Activos <b>${nActivos}</b></button>
      <button type="button" class="fchip" data-filter="terminados">Terminados <b>${nTerminados}</b></button>
    </div>
    ${hayFilas ? `<div class="dir-lista" id="lista-directorio">${filas}</div>
    <p class="muted" id="dir-sin-resultados" hidden>Ningún cliente coincide con la búsqueda.</p>` : '<p class="muted">Esta cartera aún no tiene clientes.</p>'}
    ${req.user.role === 'admin' ? `
    <button type="button" class="fab" id="persona-add" aria-label="Agregar persona">+</button>
    <div class="mov-overlay" id="persona-overlay" hidden>
      <div class="mov-form-head">
        <button type="button" class="sheet-head-btn" id="persona-cancel">‹ Volver</button>
        <div class="mov-form-title">Nuevo cliente</div>
        <button type="submit" form="form-persona-nueva" class="sheet-save">Guardar</button>
      </div>
      <form method="post" action="/cartera/${portfolio.id}/personas" id="form-persona-nueva">
        ${csrfField(req)}
        <p class="muted">Solo los datos de la persona, <b>sin crédito</b>. Cuando le des un crédito, en Ventas búscala como renovación y quedará enlazada a este registro.</p>
        ${camposPersonaHtml({}, true)}
        <button class="btn primary big" type="submit">Guardar</button>
      </form>
    </div>` : ''}
  `));
});

// ================= Persona sin crédito (alta y edición de solo datos) =================
// Registrar a una persona NO mueve dinero: no exige caja abierta. Solo la
// cuenta maestra, como las altas. Con el aviso anti-duplicados de siempre:
// si el nombre completo ya existe como persona, se avisa y no se duplica.
app.post('/cartera/:id/personas', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  const nombre = String(req.body.nombre || '').trim();
  const apellido = String(req.body.apellido || '').trim();
  if (!nombre || !apellido) {
    return res.redirect(back(`/cartera/${portfolio.id}/directorio`, { err: 'El nombre y el apellido son obligatorios.' }));
  }
  const nombreCompleto = `${nombre} ${apellido}`;
  const norm = normalizarTexto(nombreCompleto);
  const existe = db.prepare('SELECT * FROM personas').all().find(p => normalizarTexto(p.nombre) === norm);
  if (existe) {
    return res.redirect(back(`/cartera/${portfolio.id}/directorio`, { err: `Ya existe una persona registrada como «${existe.nombre}». No se creó un registro doble: búscala en la lista para editar sus datos.` }));
  }
  db.prepare(`INSERT INTO personas (nombre, phone, direccion, referencia, referencia_nombre, referencia_telefono, foto, created_at, portfolio_id)
              VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
    .run(nombreCompleto, txtLimpio(req.body.phone),
      componerDireccion(req.body.calle, req.body.colonia, req.body.municipio),
      txtLimpio(req.body.referencia), txtLimpio(req.body.referencia_nombre), txtLimpio(req.body.referencia_telefono),
      todayKey(), portfolio.id);
  logActividad(req.user, 'Registró una persona sin crédito', `${nombreCompleto} (${portfolio.name})`, { portfolioId: portfolio.id });
  res.redirect(back(`/cartera/${portfolio.id}/directorio`, { msg: `Persona registrada sin crédito: ${nombreCompleto}` }));
});

// Edición de los datos de una persona (el mismo formulario, precargado):
// es la pantalla que abre el renglón «Sin crédito» de la lista de Clientes.
app.get('/persona/:id/editar', auth.requireLogin, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  const p = db.prepare('SELECT * FROM personas WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).send('Persona no encontrada');
  const carteraId = Number(req.query.cartera) || p.portfolio_id || null;
  const portfolio = carteraId ? db.prepare('SELECT * FROM portfolios WHERE id = ?').get(carteraId) : null;
  const urlVolver = portfolio ? `/cartera/${portfolio.id}/directorio` : '/';
  const nom = dividirNombre(p.nombre);
  const dir = dividirDireccion(p.direccion);
  const valores = {
    nombre: nom.nombre, apellido: nom.apellido, phone: p.phone || '',
    calle: dir.calle, colonia: dir.colonia, municipio: dir.municipio,
    referencia: p.referencia || '', referencia_nombre: p.referencia_nombre || '',
    referencia_telefono: p.referencia_telefono || '',
  };
  res.send(layout(req, 'Editar datos', `
    <div class="mov-overlay">
      <div class="mov-form-head">
        <a class="sheet-head-btn" href="${urlVolver}">‹ Volver</a>
        <div class="mov-form-title">Editar cliente</div>
        <button type="submit" form="form-persona-editar" class="sheet-save">Guardar</button>
      </div>
      <form method="post" action="/persona/${p.id}/editar" id="form-persona-editar">
        ${csrfField(req)}
        <input type="hidden" name="cartera" value="${portfolio ? portfolio.id : ''}">
        <p class="muted">Datos de la persona${portfolio ? ` · registrada en la cartera ${esc(portfolio.name)}` : ''}. Al guardar se actualiza su registro; si tiene créditos, esos no cambian aquí.</p>
        ${camposPersonaHtml(valores, false)}
        <button class="btn primary big" type="submit">Guardar</button>
      </form>
    </div>`));
});
app.post('/persona/:id/editar', auth.requireLogin, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).send(auth.forbiddenPage());
  const p = db.prepare('SELECT * FROM personas WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).send('Persona no encontrada');
  const carteraId = Number(req.body.cartera) || p.portfolio_id || null;
  const destino = carteraId ? `/cartera/${carteraId}/directorio` : '/';
  const nombreCompleto = componerNombre(req.body.nombre, req.body.apellido);
  if (!nombreCompleto) {
    return res.redirect(back(`/persona/${p.id}/editar?cartera=${carteraId || ''}`, { err: 'El nombre es obligatorio.' }));
  }
  const norm = normalizarTexto(nombreCompleto);
  const choque = db.prepare('SELECT * FROM personas WHERE id != ?').all(p.id)
    .find(x => normalizarTexto(x.nombre) === norm);
  if (choque) {
    return res.redirect(back(destino, { err: `Ya existe otra persona registrada como «${choque.nombre}»; no se guardó el cambio para no duplicar registros.` }));
  }
  db.prepare(`UPDATE personas SET nombre = ?, phone = ?, direccion = ?, referencia = ?,
              referencia_nombre = ?, referencia_telefono = ? WHERE id = ?`)
    .run(nombreCompleto, txtLimpio(req.body.phone),
      componerDireccion(req.body.calle, req.body.colonia, req.body.municipio),
      txtLimpio(req.body.referencia), txtLimpio(req.body.referencia_nombre), txtLimpio(req.body.referencia_telefono),
      p.id);
  logActividad(req.user, 'Editó los datos de una persona', nombreCompleto, carteraId ? { portfolioId: carteraId } : {});
  res.redirect(back(destino, { msg: `Datos actualizados: ${nombreCompleto}` }));
});

// ================= Resumen del día =================
function resumenTexto(portfolio, day, s) {
  const L = [];
  L.push(`RESUMEN DEL DÍA — ${portfolio.name}`);
  L.push(`Fecha: ${fmtFechaLarga(day)}`);
  L.push(`Se esperaba cobrar: ${fmtMoney(s.esperado)}`);
  L.push(`Recaudado: ${fmtMoney(s.recaudado)}`);
  L.push(`Falta por cobrar: ${fmtMoney(Math.max(0, s.esperado - s.recaudado))}`);
  L.push(`Avance: ${s.pctCobrado.toFixed(1)}%`);
  L.push('');
  L.push(`YA PAGARON (${s.pagos.length}):`);
  // Cada pago lleva también la CUOTA del cliente, igual que en la
  // página y el PDF del Resumen y del Corte (corrección de Víctor,
  // 2026-12-17: el texto del Resumen era la única superficie sin ella).
  for (const p of s.pagos) L.push(`- ${p.client_name}: ${fmtMoney(p.amount_cents)}${p.client_cuota != null ? ` (cuota ${fmtMoney(p.client_cuota)})` : ''}`);
  L.push('');
  L.push(`FALTAN POR PAGAR (${s.sinRegistrar.length}):`);
  for (const c of s.sinRegistrar) L.push(`- ${c.name}: cuota ${fmtMoney(c.cuota_cents)}`);
  L.push('');
  L.push(`NO DIERON PAGO (${s.marcas.length}):`);
  for (const m of s.marcas) L.push(`- ${m.client_name}: ${m.reason === 'sin_pago' ? 'No dio pago' : 'Desembolsó de nuevo'}`);
  L.push('');
  L.push(`DESEMBOLSARON HOY (${s.desembolsos.length}):`);
  for (const d of s.desembolsos) L.push(`- ${d.client_name}: ${fmtMoney(d.monto_cents)}`);
  L.push('');
  L.push(`CONDONADOS HOY (${s.condonaciones.length}):`);
  for (const cd of s.condonaciones) L.push(`- ${cd.client_name}: ${fmtMoney(cd.amount_cents)}`);
  L.push('');
  L.push(`ADELANTOS (${s.adelantos.length}):`);
  for (const a of s.adelantos) L.push(`- ${a.client_name}: cubierto por adelanto (hoy no paga)`);
  if (s.adelantos.length) L.push('(Sin dinero: el pago ya se registró antes; es solo el control de que hoy no le toca pagar)');
  const cuadre = cuadreCaja(portfolio.id, day, s);
  L.push('');
  L.push('CUADRE DE CAJA:');
  L.push(`Ingresos: ${fmtMoney(cuadre.ingresos)}`);
  L.push(`Egresos: ${fmtMoney(cuadre.egresos)}`);
  L.push(`Saldo de caja: ${fmtMoney(cuadre.saldo)}`);
  return L.join('\n');
}
// ---------- Ruta en mapa: RETIRADA (Víctor, 2026-12-03) ----------
// La opción «Ruta en mapa» se quitó de las opciones de la cartera
// «porque no se ocupa»: ya no aparece en el menú lateral ni en ninguna
// pantalla. La ruta queda como un simple regreso a la cartera, para que
// cualquier enlace guardado aterrice en Ventas en vez de romperse. (El
// mapa de ubicaciones de pagos del estado de cuenta es otra función y
// sigue como estaba.)
app.get('/cartera/:id/mapa', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  res.redirect(`/cartera/${portfolio.id}`);
});

// ---------- Bitácora de actividad (supervisión: maestra y coordinador, solo lectura) ----------
app.get('/bitacora', auth.requireSupervision, (req, res) => {
  const usuarios = db.prepare('SELECT username, display_name FROM users ORDER BY display_name').all();
  const carteras = db.prepare('SELECT * FROM portfolios ORDER BY id').all();
  const fUser = String(req.query.user || '');
  const fCartera = Number(req.query.cartera || 0);
  const fDia = /^\d{4}-\d{2}-\d{2}$/.test(req.query.dia || '') ? req.query.dia : todayKey();
  // El día es hora de Chihuahua (UTC-6 fijo): en UTC va de las 06:00 del día
  // a las 06:00 del día siguiente.
  let rows = db.prepare('SELECT * FROM actividad WHERE ts >= ? AND ts < ? ORDER BY id DESC LIMIT 1000')
    .all(`${fDia} 06:00:00`, `${addDaysKey(fDia, 1)} 06:00:00`);
  if (fUser) rows = rows.filter(r => r.username === fUser);
  if (fCartera) rows = rows.filter(r => r.portfolio_id === fCartera);
  const nombreCartera = id => { const p = carteras.find(x => x.id === id); return p ? p.name : ''; };
  res.send(layout(req, 'Bitácora de actividad', `
    ${req.user.role === 'admin' ? '<p><a href="/admin">← Volver a administración</a></p>' : '<p><a href="/resumen-carteras">← Volver al resumen de carteras</a></p>'}
    <h1>Bitácora de actividad</h1>
    <p class="muted">Todo lo que hace cada asesor queda registrado aquí: pagos con su hora y ubicación, marcas, cambios y cierres de día.</p>
    <form method="get" action="/bitacora" class="filtros-bitacora">
      <label>Asesor <select name="user"><option value="">Todos</option>${usuarios.map(u => `<option value="${esc(u.username)}" ${fUser === u.username ? 'selected' : ''}>${esc(u.display_name)} (${esc(u.username)})</option>`).join('')}</select></label>
      <label>Cartera <select name="cartera"><option value="">Todas</option>${carteras.map(p => `<option value="${p.id}" ${fCartera === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <label>Día <input type="date" name="dia" value="${fDia}"></label>
      <button class="btn small primary" type="submit">Filtrar</button>
    </form>
    ${rows.length ? `<div class="card tabla-card"><div class="tabla-wrap"><table class="tabla">
      <thead><tr><th>Hora</th><th>Asesor</th><th>Acción</th><th>Detalle</th><th>Ubicación</th></tr></thead>
      <tbody>${rows.map(r => `<tr>
        <td>${fmtHora(r.ts)}</td>
        <td>${esc(r.username || '')}${r.portfolio_id ? `<br><span class="muted">${esc(nombreCartera(r.portfolio_id))}</span>` : ''}</td>
        <td>${esc(r.accion)}</td>
        <td>${esc(r.detalle || '')}</td>
        <td>${r.lat ? `<a target="_blank" rel="noopener" href="${mapaLink(r.lat, r.lng)}">Ver</a>` : '<span class="muted">—</span>'}</td>
      </tr>`).join('')}</tbody></table></div></div>` : '<div class="card"><p class="muted">Sin actividad registrada con esos filtros.</p></div>'}
  `));
});

app.get('/cartera/:id/resumen', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const day = diaVista(req, portfolio.id);
  const s = stats.statsCartera(portfolio, day);
  req.drawerData = { portfolio, s };
  const pct = Math.min(100, Math.max(0, s.pctCobrado));
  res.send(layout(req, 'Resumen del día', `
    <p><a href="/cartera/${portfolio.id}">← Volver a la cartera</a></p>
    <h1>Resumen del día — ${esc(portfolio.name)}</h1>
    <p class="muted">${esc(fmtFechaLarga(day))}</p>
    <div class="grid stats-grid">
      <div class="card stat"><span>Se esperaba cobrar</span><b>${fmtMoney(s.esperado)}</b></div>
      <div class="card stat"><span>Recaudado</span><b>${fmtMoney(s.recaudado)}</b></div>
      <div class="card stat"><span>💵 En efectivo</span><b>${fmtMoney(s.recaudadoEfectivo)}</b></div>
      <div class="card stat"><span>🏦 Por transferencia</span><b>${fmtMoney(s.recaudadoTransferencia)}</b></div>
      <div class="card stat"><span>Falta por cobrar</span><b>${fmtMoney(Math.max(0, s.esperado - s.recaudado))}</b></div>
      <div class="card stat"><span>Avance</span><b>${s.pctCobrado.toFixed(1)}%</b></div>
    </div>
    <div data-progress data-recaudado-cents="${s.recaudado}" data-esperado-cents="${s.esperado}" data-cerrado="${s.cerrado ? 1 : 0}">
      <div class="progress big"><div class="fill" data-fill style="width:0%"></div></div>
      <p class="motivador" data-motivador></p>
    </div>
    <div class="grid stats-grid">
      ${auth.esSupervision(req.user) ? `<div class="card stat"><span>Saldo por recaudar</span><b>${fmtMoney(s.saldoPorRecaudar)}</b><small>total de la cartera · solo supervisión</small></div>` : ''}
      <div class="card stat${s.moraSaldoCents ? ' mora-on' : ''}"><span>Mora de la cartera</span><b>${s.moraSaldoCents ? s.pctMoraSaldo.toFixed(1) : '0'}%</b><small>${s.moraSaldoCents ? `${fmtMoney(s.moraSaldoCents)} en mora · ${s.moraClientes} cliente${s.moraClientes === 1 ? '' : 's'} (saldo completo de los clientes en atraso)` : 'Sin mora'} · <a href="/cartera/${portfolio.id}/mora?day=${day}">Ver clientes ›</a></small></div>
    </div>
    ${secCard('Ya pagaron', s.pagos.length, secLista(s.pagos, secPagoRow))}
    ${secCard('Faltan por pagar', s.sinRegistrar.length, secLista(s.sinRegistrar, c => secRow(esc(c.name), '', fmtMoney(c.cuota_cents), 'navy')))}
    ${secCard('No dieron pago', s.marcas.length, secLista(s.marcas, secMarcaRow))}
    ${secCard('Desembolsaron hoy', s.desembolsos.length, secLista(s.desembolsos, d => secRow(esc(d.client_name), '', fmtMoney(d.monto_cents), 'navy')))}
    ${secCard('Condonados hoy', s.condonaciones.length, secLista(s.condonaciones, secCondRow))}
    ${s.adelantos.length ? secCard('Adelantos', s.adelantos.length, secLista(s.adelantos, secAdelRow), {
      cls: 'adelantos-card', tituloCls: 'adelanto-titulo',
      nota: 'Sin dinero: el pago ya se registró antes; es solo el control de que hoy no le toca pagar.'
    }) : ''}
    <div class="actions-row">
      <a class="btn primary" href="/cartera/${portfolio.id}/resumen.pdf?day=${day}">Descargar PDF</a>
      <button class="btn" type="button" data-share-pdf="/cartera/${portfolio.id}/resumen.pdf?day=${day}" data-share-title="Resumen del día — ${esc(portfolio.name)}">Enviar PDF por WhatsApp</button>
      <a class="btn" target="_blank" rel="noopener" href="${waLink('', resumenTexto(portfolio, day, s))}">Enviar en texto por WhatsApp</a>
    </div>
  `));
});

// ================= Clientes en mora de la cartera =================
// Vista que abren el renglón «Mora de la cartera» del menú lateral y el
// «Ver clientes ›» del Resumen del día (Víctor, 2026-12-02): para que el
// asesor sepa CUÁLES son los clientes que traen en mora. Lista
// EXACTAMENTE a los que cuentan en el indicador de mora de la cartera
// (regla de CF: clientes en ATRASO acumulado, por su saldo completo —
// la lista `enMora` de statsCartera sale del mismo cálculo, así que el
// encabezado cuadra con el indicador).
// Privacidad: aquí NO va el saldo total por recaudar de la cartera ni
// ningún otro total ajeno a la mora; solo el % y el monto de la mora y
// los datos de esos clientes, igual que en el Resumen del día.
app.get('/cartera/:id/mora', auth.requireLogin, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const day = diaVista(req, portfolio.id);
  const s = stats.statsCartera(portfolio, day);
  req.drawerData = { portfolio, s };
  const filas = s.enMora.map(c => {
    const chip = c.atraso >= 2
      ? `<span class="cc-badge critico">Crítico · ${fmtAtrasoPesos(c.atraso, c.cuota_cents)} de atraso</span>`
      : `<span class="cc-badge atrasado">Atrasado · ${fmtAtrasoPesos(c.atraso, c.cuota_cents)} de atraso</span>`;
    const avatar = c.foto
      ? `<a class="cli-ava foto" href="/cliente/${c.id}/estado"><img src="/cliente/${c.id}/foto" alt="Foto de ${esc(c.name)}" loading="lazy"></a>`
      : `<a class="cli-ava" style="background:${colorAvatar(c)}" href="/cliente/${c.id}/estado">${esc(inicialesNombre(c.name))}</a>`;
    return `<div class="cli-row" data-href="/cliente/${c.id}/estado">
      ${avatar}
      <div class="cli-info">
        <a class="cli-nombre" href="/cliente/${c.id}/estado">${esc(c.name)}</a>
        <div class="cli-extra">Saldo: <b>${fmtMoney(c.saldo_cents)}</b> · Pago: ${fmtMoney(c.cuota_cents)} · ${esc(etiquetaCredito(c))}</div>
      </div>
      <div class="cli-side">${chip}</div>
    </div>`;
  }).join('');
  // Comparativo semanal de mora de ESTA cartera (Víctor, 2026-12-07):
  // los dos últimos cortes guardados de mora_semanal — % de la última
  // semana cerrada, % de la anterior, su diferencia en PUNTOS y el nº
  // de clientes en mora. Solo porcentajes y conteos, sin montos en
  // pesos, y cada quien ve únicamente el de la cartera a la que tiene
  // acceso (la ruta ya lo limita). Sin semana anterior registrada, la
  // diferencia se muestra «—» en vez de inventar un número.
  const { actual: moraSemAct, previa: moraSemPrev } = stats.ultimasMoras(portfolio.id);
  const compSemanal = moraSemAct ? `
    <div class="card">
      <h2>📊 Comparativo semanal de mora</h2>
      <div class="rc-rows">
        <div class="drow"><span>Última semana cerrada (${esc(fmtFechaCorta(moraSemAct.week_start))} – ${esc(fmtFechaCorta(addDaysKey(moraSemAct.week_start, 6)))})</span><b>${moraSemAct.pct_mora.toFixed(1)}%</b></div>
        <div class="drow"><span>Clientes en mora</span><b>${moraSemAct.clientes_mora}</b></div>
        ${moraSemPrev ? `<div class="drow"><span>Semana anterior</span><b>${moraSemPrev.pct_mora.toFixed(1)}%</b></div>
        <div class="drow"><span>Diferencia</span><b>${difPuntosHtml(Math.round((moraSemAct.pct_mora - moraSemPrev.pct_mora) * 10) / 10)}</b></div>` : '<div class="drow"><span>Diferencia</span><b>—</b></div>'}
      </div>
    </div>` : '';
  res.send(layout(req, 'Clientes en mora', `
    <p><a href="/cartera/${portfolio.id}">← Volver a la cartera</a></p>
    <h1>Clientes en mora — ${esc(portfolio.name)}</h1>
    <p class="muted">Los clientes que van en atraso: sus pagos acumulados quedaron por debajo de los que ya debían ir según su(s) día(s) de pago, medido al cierre de ayer (el pago de hoy cuenta como vencido a partir de mañana). La mora de la cartera se calcula con el saldo completo de estos clientes. Toca un cliente para ver su estado de cuenta.</p>
    <div class="grid stats-grid">
      <div class="card stat${s.moraSaldoCents ? ' mora-on' : ''}"><span>Mora de la cartera</span><b>${s.moraSaldoCents ? s.pctMoraSaldo.toFixed(1) : '0'}%</b></div>
      <div class="card stat"><span>Monto en mora</span><b>${fmtMoney(s.moraSaldoCents)}</b><small>saldo completo de los clientes en mora</small></div>
      <div class="card stat"><span>Clientes en mora</span><b>${s.moraClientes}</b></div>
    </div>
    ${compSemanal}
    ${s.enMora.length ? `<div class="dir-lista">${filas}</div>` : '<div class="card"><p class="muted">Sin clientes en mora. Ningún cliente de esta cartera trae atraso en sus pagos. 🎉</p></div>'}
  `));
});

// ================= Estado de cuenta =================
function estadoDatos(clientId) {
  const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
  const portfolio = db.prepare('SELECT * FROM portfolios WHERE id = ?').get(c.portfolio_id);
  const pagos = db.prepare(`SELECT p.*, u.display_name AS autor_nombre, u.role AS autor_rol FROM payments p
                            LEFT JOIN users u ON u.id = p.user_id
                            WHERE p.client_id = ? ORDER BY p.day_key ASC, p.id ASC`).all(clientId);
  const marcas = db.prepare('SELECT * FROM no_payments WHERE client_id = ? ORDER BY day_key ASC, id ASC').all(clientId);
  const desembolsos = db.prepare('SELECT * FROM disbursements WHERE client_id = ? ORDER BY day_key ASC, id ASC').all(clientId);
  const condonaciones = db.prepare('SELECT * FROM condonaciones WHERE client_id = ? ORDER BY day_key ASC, id ASC').all(clientId);
  const adelantos = db.prepare('SELECT * FROM adelantos WHERE client_id = ? ORDER BY day_key ASC, id ASC').all(clientId);
  const totalPagado = pagos.reduce((s, p) => s + p.amount_cents, 0);
  const totalCondonado = condonaciones.reduce((s, cd) => s + cd.amount_cents, 0);
  // Faltas de los últimos 30 días (se sigue devolviendo por
  // compatibilidad; el semáforo del estado ya no se define por faltas).
  const faltas30 = db.prepare("SELECT COUNT(*) AS n FROM no_payments WHERE client_id = ? AND reason = 'sin_pago' AND day_key >= ?")
    .get(clientId, addDaysKey(todayKey(), -30)).n;
  // Semáforo del estado de cuenta: el ATRASO ACUMULADO del cliente,
  // la misma regla que el semáforo de las tarjetas y la mora de la
  // cartera, medido al día de trabajo de su cartera (sin caja abierta,
  // al día de hoy; diaDeTrabajo devuelve null cuando no hay caja) PERO
  // con el corte de programados en el día ANTERIOR: la mora se cuenta
  // a partir del día siguiente (Víctor, 2026-12-03), así el pago de
  // hoy no cuenta como vencido hasta mañana. Ver statsCartera.
  const diaTrabajo = stats.diaDeTrabajo(c.portfolio_id) || todayKey();
  const atrasoActual = c.termino_day_key ? 0 : atrasoPagos(c, addDaysKey(diaTrabajo, -1));
  return { c, portfolio, pagos, marcas, desembolsos, condonaciones, adelantos, totalPagado, totalCondonado, faltas30, atrasoActual };
}
function estadoTexto(clientId) {
  const { c, portfolio, pagos, desembolsos, condonaciones, adelantos, totalPagado } = estadoDatos(clientId);
  const L = [];
  L.push('ESTADO DE CUENTA — CRECIMIENTO FUTURO');
  L.push(`Cliente: ${c.name}`);
  L.push(`Cartera: ${portfolio.name}`);
  L.push(`Fecha de desembolso: ${fmtFechaCorta(c.fecha_desembolso)}`);
  L.push(`Tipo de crédito: ${etiquetaCredito(c)}`);
  L.push(`Saldo restante: ${fmtMoney(c.saldo_cents)}`);
  L.push(`Pagos por cobrar: ${fmtCuotas(c.cuotas_restantes)} de ${fmtMoney(c.cuota_cents)}`);
  L.push('');
  L.push('PAGOS:');
  if (!pagos.length) L.push('- Sin pagos registrados.');
  for (const p of pagos) L.push(`- ${fmtFechaCorta(p.day_key)}: ${fmtMoney(p.amount_cents)}`);
  L.push(`Total pagado: ${fmtMoney(totalPagado)}`);
  if (desembolsos.length) {
    L.push('');
    L.push('DESEMBOLSOS:');
    for (const d of desembolsos) {
      L.push(`- ${fmtFechaCorta(d.fecha_desembolso)}: monto entregado ${fmtMoney(d.monto_cents)} · nuevo saldo ${fmtMoney(d.saldo_cents)} · ${fmtCuotas(d.cuotas)} pagos de ${fmtMoney(d.cuota_cents)}`);
    }
  }
  if (condonaciones.length) {
    L.push('');
    L.push('CONDONACIONES:');
    for (const cd of condonaciones) {
      L.push(`- ${fmtFechaCorta(cd.day_key)}: deuda condonada ${fmtMoney(cd.amount_cents)}${cd.descripcion ? ` · ${cd.descripcion}` : ''}`);
    }
  }
  if (adelantos.length) {
    L.push('');
    L.push('ADELANTOS:');
    for (const a of adelantos) {
      L.push(`- ${fmtFechaCorta(a.day_key)}: cubierto por adelanto — hoy no le toca pagar`);
    }
  }
  return L.join('\n');
}
app.get('/cliente/:id/estado', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  const { portfolio, pagos, marcas, desembolsos, condonaciones, adelantos, totalPagado, totalCondonado, atrasoActual } = estadoDatos(c.id);
  // Día de la caja abierta de la cartera: el botón «Cancelar condonación»
  // de cada evento solo aparece (para la cuenta maestra) mientras la caja
  // del día de esa condonación siga abierta.
  const diaTrabajoEstado = stats.diaDeTrabajo(c.portfolio_id);
  // Tarjeta resumen estilo «Lista de Pagos»: saldo, avance, total/pagado y el
  // desglose capital/interés (capital = total ÷ factor de SU tipo de
  // crédito — 1.375 diario, 1.52 semanal o 1.575 en 2x15 —, o el monto
  // otorgado real cuando el crédito se registró por desembolso). El
  // total del crédito incluye lo condonado: fue deuda real aunque no
  // se pagó.
  const totalCredito = totalPagado + totalCondonado + c.saldo_cents;
  const capital = c.monto_otorgado_cents != null ? c.monto_otorgado_cents : Math.round(totalCredito / tipoDe(c).factor);
  const interes = Math.max(0, totalCredito - capital);
  const pctInteres = capital > 0 ? (interes / capital) * 100 : 0;
  const pctPagado = totalCredito > 0 ? (totalPagado / totalCredito) * 100 : 0;
  const sem = nivelAtraso(atrasoActual) === 0
    ? { cls: 'bueno', label: 'Buen cliente', detalle: 'al corriente en sus pagos' }
    : nivelAtraso(atrasoActual) === 1
      ? { cls: 'obs', label: 'En observación', detalle: `${fmtAtrasoPesos(atrasoActual, c.cuota_cents)} de atraso acumulado` }
      : { cls: 'atencion', label: 'Requiere atención', detalle: `${fmtAtrasoPesos(atrasoActual, c.cuota_cents)} de atraso acumulado` };
  const conUbicacion = pagos.filter(p => p.lat && p.lng).length;
  // Otros créditos de la misma persona (renovaciones enlazadas): se
  // muestran para que se vea el historial completo de la persona.
  const otrosCreditos = creditosDePersona(c.persona_id, c.id);
  // Historial en línea de tiempo, lo más reciente primero: pagos (con su
  // forma de pago), días sin pago y redesembolsos.
  const eventos = [];
  for (const p of pagos) eventos.push({ tipo: 'pago', fecha: p.day_key, id: p.id, p });
  for (const m of marcas) if (m.reason === 'sin_pago') eventos.push({ tipo: 'nopago', fecha: m.day_key, id: m.id, m });
  for (const d of desembolsos) eventos.push({ tipo: 'desembolso', fecha: d.day_key, id: d.id, d });
  for (const cd of condonaciones) eventos.push({ tipo: 'condonacion', fecha: cd.day_key, id: cd.id, cd });
  for (const a of adelantos) {
    // Un solo evento, el mismo día del registro: ese día el cliente
    // quedó cubierto por el adelanto (la marca no cubre otro día).
    eventos.push({ tipo: 'adelanto', fecha: a.day_key, id: a.id, a });
  }
  eventos.sort((a, b) => (a.fecha > b.fecha ? -1 : a.fecha < b.fecha ? 1 : b.id - a.id));
  // Conteo de «movimientos» del Historial (Víctor, 2026-12-16): solo
  // cuentan los PAGOS, los «No dio pago» y los ADELANTOS. El desembolso
  // se sigue mostrando en la línea de tiempo como la apertura del
  // crédito, pero NO es un movimiento (antes el contador lo sumaba y
  // marcaba, p. ej., 20 movimientos cuando en realidad eran 19 pagos);
  // la condonación tampoco cuenta: es una baja de deuda, no un
  // movimiento de cobranza, y también se sigue mostrando.
  const numMovimientos = eventos.filter(ev => ev.tipo === 'pago' || ev.tipo === 'nopago' || ev.tipo === 'adelanto').length;
  const itemHtml = (ev) => {
    if (ev.tipo === 'pago') {
      const p = ev.p;
      const hora = fmtHora(p.created_at);
      const desgTl = desglosePago(p);
      const iconoTl = desgTl.efectivo > 0 && desgTl.transferencia > 0 ? '💳' : desgTl.transferencia > 0 ? '🏦' : '💵';
      return `<div class="tl-item">
        <div class="tl-node pago">${iconoTl}</div>
        <div class="tl-card">
          <div class="tl-row"><b>Pago</b><span class="tl-monto">${fmtMoney(p.amount_cents)}</span></div>
          <div class="tl-sub">${fmtFechaCorta(p.day_key)}${hora ? ` · ${hora}` : ''} · #${p.id}</div>
          <div class="tl-div"></div>
          <div class="tl-row"><span class="muted">Forma de pago</span><b>${metodoDetallePago(p)}</b></div>
          ${p.autor_nombre && p.autor_rol && p.autor_rol !== 'asesor' ? `<div class="tl-row"><span class="muted">Registrado por</span><span>${esc(p.autor_nombre)}</span></div>` : ''}
          ${p.descripcion ? `<div class="tl-row"><span class="muted">Descripción</span><span>${esc(p.descripcion)}</span></div>` : ''}
        </div>
      </div>`;
    }
    if (ev.tipo === 'nopago') {
      return `<div class="tl-item">
        <div class="tl-node nopago">✕</div>
        <div class="tl-card">
          <div class="tl-row"><b class="tl-nopago-txt">No dio pago</b></div>
          <div class="tl-sub">${fmtFechaCorta(ev.m.day_key)}</div>
        </div>
      </div>`;
    }
    if (ev.tipo === 'condonacion') {
      const cd = ev.cd;
      const hora = fmtHora(cd.created_at);
      // Cancelar la condonación desde aquí: solo la cuenta maestra y solo
      // mientras la caja del día de la condonación siga abierta.
      const btnCancelar = (req.user.role === 'admin' && diaTrabajoEstado === cd.day_key)
        ? `<div class="tl-div"></div><form method="post" action="/condonacion/${cd.id}/cancelar" onsubmit="return confirm('¿Cancelar esta condonación? El saldo del cliente sube de vuelta a como estaba.')">${csrfField(req)}<input type="hidden" name="volver" value="estado"><button class="btn small danger" type="submit">Cancelar condonación</button></form>`
        : '';
      return `<div class="tl-item">
        <div class="tl-node condonacion">💙</div>
        <div class="tl-card">
          <div class="tl-row"><b>Deuda condonada</b><span class="tl-monto cond">−${fmtMoney(cd.amount_cents)}</span></div>
          <div class="tl-sub">${fmtFechaCorta(cd.day_key)}${hora ? ` · ${hora}` : ''} · No es dinero en caja</div>
          ${cd.descripcion ? `<div class="tl-div"></div><div class="tl-row"><span class="muted">Motivo</span><span>${esc(cd.descripcion)}</span></div>` : ''}
          ${btnCancelar}
        </div>
      </div>`;
    }
    if (ev.tipo === 'adelanto') {
      const a = ev.a;
      const hora = fmtHora(a.created_at);
      return `<div class="tl-item">
        <div class="tl-node adelanto">🟠</div>
        <div class="tl-card">
          <div class="tl-row"><b>Cubierto por adelanto — hoy no le toca pagar</b></div>
          <div class="tl-sub">${fmtFechaCorta(a.day_key)}${hora ? ` · ${hora}` : ''} · Es solo el control, sin dinero: su pago ya se registró antes</div>
          ${a.descripcion ? `<div class="tl-div"></div><div class="tl-row"><span class="muted">Descripción</span><span>${esc(a.descripcion)}</span></div>` : ''}
        </div>
      </div>`;
    }
    const d = ev.d;
    return `<div class="tl-item">
      <div class="tl-node desembolso">$</div>
      <div class="tl-card">
        <div class="tl-row"><b>Desembolsó de nuevo</b><span class="tl-monto navy">${fmtMoney(d.monto_cents)}</span></div>
        <div class="tl-sub">${fmtFechaCorta(d.fecha_desembolso)} · Nuevo saldo ${fmtMoney(d.saldo_cents)} · ${fmtCuotas(d.cuotas)} pagos de ${fmtMoney(d.cuota_cents)}</div>
      </div>
    </div>`;
  };
  res.send(layout(req, 'Estado de cuenta', `
    <p><a href="/cartera/${c.portfolio_id}">← Volver a la cartera</a></p>
    <h1>Estado de cuenta</h1>
    <div class="card venta-card">
      <div class="venta-top"><span class="venta-tag">CRÉDITO · ${esc(portfolio.name).toUpperCase()}</span><span class="venta-saldo-label">SALDO</span></div>
      <div class="venta-head"><div class="venta-nombre">${esc(c.name)}</div><div class="venta-saldo">${fmtMoney(c.saldo_cents)}</div></div>
      <div class="progress venta-progress"><div class="fill verde" style="width:${pctPagado.toFixed(1)}%"></div></div>
      <div class="venta-boxes">
        <div class="venta-box"><span>TOTAL</span><b>${fmtMoney(totalCredito)}</b></div>
        <div class="venta-box"><span>PAGADO</span><b class="verde-txt">${fmtMoney(totalPagado)}</b></div>
      </div>
      <div class="venta-row"><span>Valor neto (capital)</span><b>${fmtMoney(capital)}</b></div>
      <div class="venta-row"><span>Interés</span><b>${fmtMoney(interes)} · ${pctInteres.toFixed(1)}%</b></div>
      <div class="venta-row"><span>Tipo de crédito</span><b>${esc(tipoDe(c).label)} · ${totalPagosDe(c)} pagos</b></div>
      <div class="venta-row"><span>Días de pago</span><b>${esc(diasPagoLabel(c))}</b></div>
      <div class="venta-row"><span>Pago</span><b>${fmtMoney(c.cuota_cents)}</b></div>
      <div class="venta-row"><span>Pagos que le restan</span><b>${fmtCuotas(c.cuotas_restantes)}</b></div>
      <div class="venta-row"><span>Fecha de desembolso</span><b>${fmtFechaCorta(c.fecha_desembolso)}</b></div>
      ${totalCondonado ? `<div class="venta-row"><span>Deuda condonada</span><b>${fmtMoney(totalCondonado)}</b></div>` : ''}
      ${c.termino_day_key ? `<div class="venta-row"><span>${c.termino_motivo === 'condonacion' ? 'Crédito condonado' : 'Crédito terminado'}</span><b>${fmtFechaCorta(c.termino_day_key)}</b></div>` : ''}
      ${'' /* Datos del cliente en su estado de cuenta (Víctor, 2026-12-22): al abrir al cliente se ven aquí su dirección, teléfono y referencia, para que Antonio (coordinador) y quien supervisa las rutas los tengan a la mano sin volver a Ventas o al Directorio. Solo se muestra el dato que el cliente tenga registrado. */}
      ${c.direccion ? `<div class="venta-row"><span>Dirección</span><b>${c.lat ? `<a target="_blank" rel="noopener" href="${mapaLink(c.lat, c.lng)}">${esc(c.direccion)}</a>` : esc(c.direccion)}</b></div>` : ''}
      ${c.phone ? `<div class="venta-row"><span>Teléfono</span><b>${esc(c.phone)}</b></div>` : ''}
      ${(c.referencia_nombre || c.referencia_telefono) ? `<div class="venta-row"><span>Referencia</span><b>${[c.referencia_nombre, c.referencia_telefono].filter(Boolean).map(esc).join(' · ')}</b></div>` : ''}
      ${c.referencia ? `<div class="venta-row"><span>Referencia (nota)</span><b>${esc(c.referencia)}</b></div>` : ''}
      <div class="sem-chip ${sem.cls}"><span class="sem-dot"></span>${sem.label} · ${sem.detalle}</div>
      <div class="venta-btns">
        <a class="btn primary" href="/cliente/${c.id}/estado.pdf">Descargar estado PDF</a>
        <button class="btn" type="button" data-share-pdf="/cliente/${c.id}/estado.pdf" data-share-title="Estado de cuenta — ${esc(c.name)}">Enviar PDF por WhatsApp</button>
        ${conUbicacion ? `<a class="btn" href="/cliente/${c.id}/mapa-pagos">Ver ubicaciones de pagos</a>` : ''}
        <a class="btn" target="_blank" rel="noopener" href="${waLink(c.phone, estadoTexto(c.id))}">Enviar en texto por WhatsApp</a>
      </div>
    </div>
    ${otrosCreditos.length ? `<div class="card">
      <h2>Créditos de este cliente</h2>
      <p class="muted">Esta persona tiene ${otrosCreditos.length + 1} créditos registrados en Crecimiento Futuro; este es uno de ellos.</p>
      ${otrosCreditos.map(cr => `<div class="credito-row">
        <div><b>${esc(cr.cartera)}</b> · Desembolso ${fmtFechaCorta(cr.fecha)} · Total ${fmtMoney(cr.total)}<br>
        <span class="chip ${cr.activo ? 'warn' : cr.estado === 'Condonado' ? 'neutral' : 'ok'}">${cr.estado}</span></div>
        <a class="btn small" href="/cliente/${cr.id}/estado">Ver estado</a>
      </div>`).join('')}
    </div>` : ''}
    <div class="hist-head"><h2>Historial</h2><span class="hist-count">${numMovimientos}</span></div>
    ${eventos.length ? `<div class="timeline">${eventos.map(itemHtml).join('')}</div>` : '<p class="muted">Sin movimientos registrados en la aplicación.</p>'}
  `));
});
app.get('/cliente/:id/estado.pdf', auth.requireLogin, async (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  const datos = estadoDatos(c.id);
  const buf = await pdfs.estadoPDF({ ...datos, fechaEmision: todayKey() });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="estado-cuenta-${c.id}.pdf"`);
  res.send(buf);
});
// Ubicaciones de los pagos de un cliente: cada pago registrado en la app
// guarda el GPS del celular que lo cobró; aquí se ven en el mapa.
app.get('/cliente/:id/mapa-pagos', auth.requireLogin, (req, res) => {
  const c = getClient(req, res, req.params.id);
  if (!c) return;
  const pagos = db.prepare('SELECT * FROM payments WHERE client_id = ? ORDER BY day_key DESC, id DESC').all(c.id);
  const conUbi = pagos.filter(p => p.lat && p.lng);
  const puntos = conUbi.map(p => ({ lat: p.lat, lng: p.lng, fecha: fmtFechaCorta(p.day_key), monto: fmtMoney(p.amount_cents), metodo: metodoPagoLabel(p.metodo) }));
  const mapaHtml = conUbi.length ? `
    <div id="mapa" class="mapa"></div>
    <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
    <script>
      (function () {
        var puntos = ${JSON.stringify(puntos).replace(/</g, '\\u003c')};
        var map = L.map('mapa');
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }).addTo(map);
        var grupo = [];
        puntos.forEach(function (p) {
          var m = L.marker([p.lat, p.lng]).addTo(map);
          m.bindPopup('<b>Pago ' + p.monto + '</b><br>' + p.fecha + ' · ' + p.metodo);
          grupo.push([p.lat, p.lng]);
        });
        map.fitBounds(grupo, { padding: [30, 30] });
      })();
    </script>` : '<div class="card"><p class="muted">Ningún pago de este cliente tiene ubicación guardada todavía. La ubicación se guarda sola cuando el asesor registra el pago con el GPS de su celular activado.</p></div>';
  res.send(layout(req, `Ubicaciones de pagos — ${c.name}`, `
    <p><a href="/cliente/${c.id}/estado">← Volver al estado de cuenta</a></p>
    <h1>Ubicaciones de pagos</h1>
    <p class="muted">${esc(c.name)} · ${conUbi.length} de ${pagos.length} pagos con ubicación guardada.</p>
    ${mapaHtml}
  `, '<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">'));
});

// ================= Recibo de pago =================
function reciboDatos(payment) {
  const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(payment.client_id);
  // «Hasta este pago» en orden CRONOLÓGICO (day_key, y el id solo como
  // desempate del mismo día): un pago insertado después por ajuste puede
  // tener id mayor pero fecha anterior, y debe contar como ya pagado.
  const lleva = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND (day_key < ? OR (day_key = ? AND id <= ?))').get(c.id, payment.day_key, payment.day_key, payment.id).n;
  const saldoDespues = Math.max(0, c.saldo_cents - (payment.applied ? 0 : payment.amount_cents));
  let restan = c.cuotas_restantes;
  if (!payment.applied && payment.amount_cents >= c.cuota_cents) restan = Math.max(0, restan - 1);
  if (saldoDespues === 0) restan = 0;
  // Datos extra del recibo nuevo (diseño aprobado 2026-12-28): lo pagado
  // hasta este pago y el total del crédito para la banda de avance, y
  // quién atendió el cobro (el usuario que lo registró; si no quedó
  // guardado, la asesora de la cartera).
  const totalPagado = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND (day_key < ? OR (day_key = ? AND id <= ?))').get(c.id, payment.day_key, payment.day_key, payment.id).s;
  const totalCondonado = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM condonaciones WHERE client_id = ?').get(c.id).s;
  const totalCredito = c.monto_otorgado_cents != null
    ? Math.round(c.monto_otorgado_cents * factorDe(c))
    : totalPagado + totalCondonado + saldoDespues;
  let atendio = null;
  if (payment.user_id) {
    const u = db.prepare('SELECT display_name FROM users WHERE id = ?').get(payment.user_id);
    if (u) atendio = u.display_name;
  }
  if (!atendio) {
    const pf = db.prepare('SELECT name FROM portfolios WHERE id = ?').get(payment.portfolio_id);
    if (pf) atendio = pf.name;
  }
  return { c, lleva, restan, saldoDespues, totalPagado, totalCredito, atendio };
}
function reciboTexto(payment) {
  const { c, saldoDespues } = reciboDatos(payment);
  return [
    'RECIBO DE PAGO — CRECIMIENTO FUTURO',
    `Cliente: ${c.name}`,
    `Fecha del pago: ${fmtFechaLarga(payment.day_key)}`,
    `Monto del pago: ${fmtMoney(payment.amount_cents)}`,
    `Forma de pago: ${metodoDetallePago(payment)}`,
    `Nuevo saldo: ${fmtMoney(saldoDespues)}`,
    'Gracias por su pago.',
  ].join('\n');
}
app.get('/pago/:id/recibo', auth.requireLogin, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).send('Pago no encontrado');
  if (!auth.canAccessPortfolio(req.user, p.portfolio_id)) return res.status(403).send(auth.forbiddenPage());
  const { c, lleva, restan, saldoDespues } = reciboDatos(p);
  res.send(layout(req, 'Recibo de pago', `
    <p><a href="/cartera/${p.portfolio_id}">← Volver a la cartera</a></p>
    <div class="card">
      <h1>Recibo de pago</h1>
      ${req.query.msg ? `<div class="flash ok">${esc(req.query.msg)}</div>` : ''}
      <div class="drow"><span>Cliente</span><b>${esc(c.name)}</b></div>
      <div class="drow"><span>Fecha del pago</span><b>${esc(fmtFechaLarga(p.day_key))}</b></div>
      <div class="drow"><span>Monto del pago</span><b>${fmtMoney(p.amount_cents)}</b></div>
      <div class="drow"><span>Forma de pago</span><b>${metodoDetallePago(p)}</b></div>
      <div class="drow"><span>Nuevo saldo</span><b>${fmtMoney(saldoDespues)}</b></div>
      <div class="drow"><span>Pagos que lleva</span><b>${lleva}</b></div>
      <div class="drow"><span>Pagos que le restan</span><b>${fmtCuotas(restan)}</b></div>
      <div class="actions-row">
        <a class="btn primary" href="/pago/${p.id}/recibo.pdf">Descargar recibo PDF</a>
        <button class="btn" type="button" data-share-pdf="/pago/${p.id}/recibo.pdf" data-share-title="Recibo de pago — ${esc(c.name)}">Enviar recibo PDF por WhatsApp</button>
        <a class="btn" target="_blank" rel="noopener" href="${waLink(c.phone, reciboTexto(p))}">Enviar recibo en texto por WhatsApp</a>
      </div>
      ${c.phone ? '' : '<p class="muted">Este cliente no tiene teléfono guardado: al enviar por WhatsApp podrás elegir el contacto. El teléfono se guarda en Editar cliente.</p>'}
    </div>
  `));
});
app.get('/pago/:id/recibo.pdf', auth.requireLogin, async (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).send('Pago no encontrado');
  if (!auth.canAccessPortfolio(req.user, p.portfolio_id)) return res.status(403).send(auth.forbiddenPage());
  const { c, lleva, restan, saldoDespues, totalPagado, totalCredito, atendio } = reciboDatos(p);
  const tipoR = tipoDe(c);
  const cuotaLabelR = tipoR.key === 'diario' ? 'Cuota diaria' : tipoR.key === 'semanal' ? 'Cuota semanal' : 'Cuota';
  const buf = await pdfs.reciboPDF({
    clientName: c.name, clientId: c.id,
    tipoLinea: `Crédito ${tipoR.label.toLowerCase()} · ${cuotaLabelR}: ${fmtMoney(c.cuota_cents)}`,
    fechaPago: p.day_key, folioPago: p.id, montoCents: p.amount_cents,
    saldoDespuesCents: saldoDespues, totalPagadoCents: totalPagado, totalCreditoCents: totalCredito,
    pagosLleva: lleva, pagosRestan: restan, metodo: metodoPagoTexto(p), atendio,
  });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="recibo-${p.id}.pdf"`);
  res.send(buf);
});

// ================= PDFs de cartera =================
app.get('/cartera/:id/corte.pdf', auth.requireLogin, async (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const day = diaVista(req, portfolio.id);
  const s = stats.statsCartera(portfolio, day);
  s.cuadre = cuadreCaja(portfolio.id, day, s);
  const buf = await pdfs.cortePDF({ portfolioName: portfolio.name, dayKey: day, stats: s });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="corte-${portfolio.id}-${day}.pdf"`);
  res.send(buf);
});
app.get('/cartera/:id/desembolsos.pdf', auth.requireLogin, async (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const day = diaVista(req, portfolio.id);
  const s = stats.statsCartera(portfolio, day);
  const buf = await pdfs.desembolsosPDF({ portfolioName: portfolio.name, dayKey: day, stats: s });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="desembolsos-${portfolio.id}-${day}.pdf"`);
  res.send(buf);
});
app.get('/cartera/:id/resumen.pdf', auth.requireLogin, async (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const day = diaVista(req, portfolio.id);
  const s = stats.statsCartera(portfolio, day);
  const buf = await pdfs.resumenPDF({ portfolioName: portfolio.name, dayKey: day, stats: s });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="resumen-${portfolio.id}-${day}.pdf"`);
  res.send(buf);
});

// ================= Resumen de carteras (panel de cajas, solo maestra) =================
// Panel de control de cajas de Víctor (2026-12-02, estilo la app de
// referencia): lista todas las carteras con el estado de su caja y su
// saldo de caja del momento, y el detalle de cada una con el resumen
// completo de su caja. ABRIR Y CERRAR SOLO SE HACE DESDE AQUÍ (las rutas
// /abrir-caja y /cerrar-dia siguen siendo solo-admin). La supervisión
// (maestra y coordinador) entra con requireSupervision; el coordinador
// solo consulta: no ve los botones de abrir/cerrar y sus POST dan 403.
// Los asesores ni ven el enlace ni pueden entrar (403).
function asesorDeCartera(portfolioId) {
  const rows = db.prepare(`SELECT u.display_name FROM user_portfolios up
    JOIN users u ON u.id = up.user_id
    WHERE up.portfolio_id = ? AND u.role = 'asesor' ORDER BY u.display_name`).all(portfolioId);
  return rows.length ? rows.map(r => r.display_name).join(', ') : 'Sin asesor asignado';
}
// Día que resume el panel para una cartera: el de su caja abierta; si
// está cerrada, el de su última caja (para ver cómo quedó al cerrar);
// si nunca ha tenido caja, el día calendario.
function diaPanel(portfolio) {
  const ult = stats.ultimaCaja(portfolio.id);
  return { ult, day: stats.diaDeTrabajo(portfolio.id) || (ult ? ult.day_key : todayKey()) };
}
// Selector de cartera del detalle del «Resumen de carteras» (Víctor,
// 2026-12-03): arriba a la derecha, con el nombre de la cartera actual;
// despliega la lista de carteras y salta directo al resumen de otra sin
// regresar al panel, como en la captura del otro sistema que mandó de
// referencia. Es el mismo patrón del selector de Ventas (mismas clases
// y el mismo script en línea, por la caché del service worker), solo
// que sus enlaces van al detalle del resumen en vez de a Ventas. Lo ven
// la cuenta maestra y el coordinador (requireSupervision ya limita la
// ruta; la lista sale de las carteras accesibles del usuario).
function selectorResumenHtml(req, portfolio) {
  const items = auth.accessiblePortfolios(req.user).map(p => p.id === portfolio.id
    ? `<span class="cartera-switch-item actual"><span class="cs-check">✓</span>${esc(p.name)}</span>`
    : `<a class="cartera-switch-item" href="/resumen-carteras/${p.id}"><span class="cs-check"></span>${esc(p.name)}</a>`).join('');
  return `
    <div class="cartera-switch der" id="cartera-switch">
      <button type="button" class="cartera-switch-btn" id="cartera-switch-btn" aria-haspopup="true" aria-expanded="false" aria-label="Cambiar de cartera"><span class="cartera-switch-nombre">${esc(portfolio.name)}</span><span class="cartera-switch-flecha">▾</span></button>
      <div class="cartera-switch-lista" id="cartera-switch-lista" hidden>
        ${items}
      </div>
    </div>
    <script>
    // Igual que en Ventas: el enlace vive en la propia página y no en
    // app.js (las páginas se sirven red-primero, siempre frescas, pero
    // app.js viaja en la caché del service worker y puede llegar viejo
    // junto con el HTML nuevo). Se enlaza ANTES que app.js y usa
    // stopImmediatePropagation para que el estado cambie una sola vez
    // por toque aunque otra versión también enlace el botón.
    (function () {
      var btn = document.getElementById('cartera-switch-btn');
      var lista = document.getElementById('cartera-switch-lista');
      var wrap = document.getElementById('cartera-switch');
      if (!btn || !lista) return;
      function poner(abrir) {
        lista.hidden = !abrir;
        btn.setAttribute('aria-expanded', abrir ? 'true' : 'false');
        if (wrap) wrap.classList.toggle('abierto', abrir);
      }
      btn.addEventListener('click', function (e) {
        e.stopImmediatePropagation();
        e.stopPropagation();
        poner(lista.hidden);
      });
      lista.addEventListener('click', function (e) { e.stopPropagation(); });
      document.addEventListener('click', function () { poner(false); });
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape') poner(false); });
    })();
    </script>`;
}

// Selector de cartera DENTRO de Movimientos (Víctor, 2026-12-17): la
// cuenta maestra cuadra cartera por cartera y no debe salirse del
// apartado para cambiar; el selector salta directo a los Movimientos
// de la cartera elegida (sin ?day=, así que diaVista cae en el día de
// trabajo de ESA cartera: su caja abierta). Es el mismo patrón del
// selector de Ventas y del Resumen (mismas clases y el mismo script en
// línea, por la caché del service worker), solo que sus enlaces van a
// /cartera/<id>/movimientos. Solo se pinta cuando el usuario ve más de
// una cartera (maestra y coordinadores); el asesor, que solo tiene la
// suya, no lo ve.
function selectorMovimientosHtml(req, portfolio) {
  const accesibles = auth.accessiblePortfolios(req.user);
  if (accesibles.length < 2) return '';
  const items = accesibles.map(p => p.id === portfolio.id
    ? `<span class="cartera-switch-item actual"><span class="cs-check">✓</span>${esc(p.name)}</span>`
    : `<a class="cartera-switch-item" href="/cartera/${p.id}/movimientos"><span class="cs-check"></span>${esc(p.name)}</a>`).join('');
  return `
    <div class="cartera-switch der" id="cartera-switch">
      <button type="button" class="cartera-switch-btn" id="cartera-switch-btn" aria-haspopup="true" aria-expanded="false" aria-label="Cambiar de cartera"><span class="cartera-switch-nombre">${esc(portfolio.name)}</span><span class="cartera-switch-flecha">▾</span></button>
      <div class="cartera-switch-lista" id="cartera-switch-lista" hidden>
        ${items}
      </div>
    </div>
    <script>
    // Igual que en Ventas y en el Resumen: el enlace vive en la propia
    // página y no en app.js (las páginas se sirven red-primero, siempre
    // frescas, pero app.js viaja en la caché del service worker y puede
    // llegar viejo junto con el HTML nuevo). Se enlaza ANTES que app.js
    // y usa stopImmediatePropagation para que el estado cambie una sola
    // vez por toque aunque otra versión también enlace el botón.
    (function () {
      var btn = document.getElementById('cartera-switch-btn');
      var lista = document.getElementById('cartera-switch-lista');
      var wrap = document.getElementById('cartera-switch');
      if (!btn || !lista) return;
      function poner(abrir) {
        lista.hidden = !abrir;
        btn.setAttribute('aria-expanded', abrir ? 'true' : 'false');
        if (wrap) wrap.classList.toggle('abierto', abrir);
      }
      btn.addEventListener('click', function (e) {
        e.stopImmediatePropagation();
        e.stopPropagation();
        poner(lista.hidden);
      });
      lista.addEventListener('click', function (e) { e.stopPropagation(); });
      document.addEventListener('click', function () { poner(false); });
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape') poner(false); });
    })();
    </script>`;
}

// ================= Mora de la semana (supervisión) =================
// Pantalla que abre la alerta push de mora: las 8 carteras con su % de
// mora de la última semana cerrada, su diferencia en PUNTOS contra la
// semana anterior (▲ roja si subió, ▼ verde si bajó) y su nº de
// clientes en mora, ordenadas con las que más subieron primero. Solo
// porcentajes y conteos, sin saldos ni montos: por eso tampoco se
// prepara req.drawerData. Los datos son los cortes guardados en
// mora_semanal (la misma regla de mora de siempre, al cierre del
// domingo de cada semana); no se calcula nada nuevo.
app.get('/mora-semana', auth.requireSupervision, (req, res) => {
  stats.ensureWeeklySnapshots();
  const portfolios = db.prepare('SELECT * FROM portfolios ORDER BY id').all();
  const filas = portfolios.map(p => {
    const { actual, previa } = stats.ultimasMoras(p.id);
    return {
      nombre: p.name,
      weekStart: actual ? actual.week_start : null,
      pct: actual ? actual.pct_mora : null,
      clientesMora: actual ? actual.clientes_mora : null,
      dif: (actual && previa) ? Math.round((actual.pct_mora - previa.pct_mora) * 10) / 10 : null,
    };
  });
  filas.sort((a, b) => {
    if (a.dif === null && b.dif === null) return (b.pct || 0) - (a.pct || 0);
    if (a.dif === null) return 1;
    if (b.dif === null) return -1;
    return b.dif - a.dif || (b.pct || 0) - (a.pct || 0);
  });
  const semana = filas.reduce((m, f) => (f.weekStart && (!m || f.weekStart > m) ? f.weekStart : m), null);
  const tarjetas = filas.map(f => `
      <div class="card stat">
        <span>${esc(f.nombre)}</span>
        <b>${f.pct === null ? '—' : f.pct.toFixed(1) + '%'}</b>
        <small>${f.clientesMora === null ? 'Todavía sin corte semanal' : `${f.clientesMora} cliente${f.clientesMora === 1 ? '' : 's'} en mora`}</small>
        <small>${f.dif === null ? '<span class="diff none">— sin semana anterior para comparar</span>' : difPuntosHtml(f.dif)}</small>
      </div>`).join('');
  res.send(layout(req, 'Mora de la semana', `
    <p><a href="/resumen-carteras">← Volver al resumen de carteras</a></p>
    <h1>📈 Mora de la semana</h1>
    <p class="muted">${semana
      ? `Semana del ${esc(fmtFechaCorta(semana))} al ${esc(fmtFechaCorta(addDaysKey(semana, 6)))} (última semana cerrada) · la diferencia es en puntos contra la semana anterior.`
      : 'Todavía no hay una semana cerrada para mostrar.'}</p>
    <div class="grid stats-grid">${tarjetas}</div>
    <p class="muted">Cuando la mora de una cartera sube ${push.UMBRAL_ALERTA_MORA.toFixed(1)} puntos o más en la semana, llega una notificación a la cuenta maestra y al coordinador. Aquí solo se ven porcentajes y conteos, sin montos.</p>
  `));
});

// Etiqueta corta de una semana: «lun 1 dic – dom 7 dic».
function etiquetaSemana(ws, we) {
  const f = (k) => {
    const [y, m, d] = k.split('-').map(Number);
    return new Intl.DateTimeFormat('es-MX', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
      .format(new Date(Date.UTC(y, m - 1, d, 12, 0, 0))).replace(/\./g, '');
  };
  return `${f(ws)} – ${f(we)}`;
}
// Apartado semanal del panel «Resumen de carteras» (Víctor, 2026-12-07):
// recibido vs desembolsado por semana y por cartera, con los datos de
// stats.flujoSemanal (semana lunes a domingo, como los cortes de mora).
// Una tabla simple por semana, con su renglón de total; la semana en
// curso va marcada. Son cifras operativas del periodo: el coordinador
// también lo ve (los saldos completos de cartera siguen ocultos para él).
function flujoSemanalHtml(portfolios) {
  const semanas = stats.flujoSemanal();
  const bloques = semanas.map(sem => {
    const filas = portfolios.map(p => {
      const f = sem.porCartera.get(p.id) || { recibido: 0, desembolsado: 0 };
      return `<tr><td>${esc(p.name)}</td><td class="num">${fmtMoney(f.recibido)}</td><td class="num">${fmtMoney(f.desembolsado)}</td></tr>`;
    }).join('');
    return `<h3 class="rc-semana-tit">Semana ${etiquetaSemana(sem.weekStart, sem.weekEnd)}${sem.enCurso ? ' <span class="rc-chip abierta">en curso</span>' : ''}</h3>
    <table class="tabla">
      <thead><tr><th>Cartera</th><th>Recibido</th><th>Desembolsado</th></tr></thead>
      <tbody>${filas}
        <tr class="total"><td>Total</td><td class="num">${fmtMoney(sem.totalRecibido)}</td><td class="num">${fmtMoney(sem.totalDesembolsado)}</td></tr>
      </tbody>
    </table>`;
  }).join('');
  return `<div class="card" id="rc-semanal">
    <h2>💰 Recibido y desembolsado por semana</h2>
    <p class="muted">Lo recibido en pagos y lo desembolsado en créditos, por semana (lunes a domingo) y por cartera.</p>
    ${bloques}
  </div>`;
}

// Apartado «Clientes por quincena» del panel «Resumen de carteras»
// (Víctor, 2026-12-09): el avance del bono de crecimiento de cada
// cartera en la quincena en curso — inicio (foto fija del día 1 o 16),
// activos hoy, meta (inicio + 4) y el estado llamativo. Lo ven la
// maestra y el coordinador (son conteos de clientes, no saldos). Cada
// asesor ve SU propio avance en su Ventas y le llega por push cada 3
// días (ver push.js).
function quincenaHtml(portfolios) {
  stats.ensureQuincenaSnapshots();
  const q = stats.quincenaDe(todayKey());
  const filas = portfolios.map(p => {
    const a = stats.avanceQuincena(p.id);
    return `<tr><td>${esc(p.name)}</td><td class="num">${a.inicio}</td><td class="num"><b>${a.actuales}</b></td><td class="num">${a.meta}</td><td>${estadoQuincenaHtml(a, false)}</td></tr>`;
  }).join('');
  return `<div class="card" id="rc-quincena">
    <h2>🎯 Clientes por quincena — bono de crecimiento</h2>
    <p class="muted">Quincena del ${fmtFechaCorta(q.inicio)} al ${fmtFechaCorta(q.fin)}. El bono se gana creciendo <b>+${stats.META_BONO_QUINCENA} clientes netos</b> en la quincena: la meta de cada cartera es su conteo del inicio más ${stats.META_BONO_QUINCENA}.</p>
    <div class="tabla-wrap"><table class="tabla">
      <thead><tr><th>Cartera</th><th class="num">Inicio</th><th class="num">Hoy</th><th class="num">Meta</th><th>Avance</th></tr></thead>
      <tbody>${filas}</tbody>
    </table></div>
  </div>`;
}

// Apartado «Cortes de días anteriores» del panel (Víctor, 2026-12-20):
// por cartera, los días que tuvieron caja con lo cobrado y su reparto
// en capital e interés, pagos, no pagos y desembolsado. El día enlaza a
// su página de corte, donde va el detalle completo (cada pago con su
// cuota, los no pagos, las condonaciones, etc.).
function cortesAnterioresHtml(portfolios) {
  const bloques = portfolios.map(p => {
    const cortes = stats.cortesAnteriores(p.id);
    if (!cortes.length) return '';
    const filas = cortes.map(c => `<tr>
      <td><a href="/cartera/${p.id}/corte?day=${c.day}">${esc(fmtFechaCorta(c.day))}</a>${c.abierta ? ' <span class="rc-chip abierta">abierta</span>' : ''}</td>
      <td class="num">${fmtMoney(c.cobrado)}</td>
      <td class="num">${fmtMoney(c.capital)}</td>
      <td class="num">${fmtMoney(c.interes)}</td>
      <td class="num">${c.nPagos}</td>
      <td class="num">${c.nNoPagos}</td>
      <td class="num">${fmtMoney(c.desembolsado)}</td>
    </tr>`).join('');
    // Plegado por cartera (Víctor, 2026-12-21): solo se ve el nombre y
    // hay que tocarlo para desplegar sus cortes, para que el apartado
    // no sea tan largo.
    return `<details class="rc-cortes-det">
      <summary class="rc-cortes-sum"><span>${esc(p.name)} <small class="rc-cortes-n">${cortes.length} ${cortes.length === 1 ? 'corte' : 'cortes'}</small></span><span class="rc-cortes-flecha">▾</span></summary>
      <table class="tabla">
        <tr><th>Día</th><th class="num">Se cobró</th><th class="num">Capital</th><th class="num">Interés</th><th class="num">Pagos</th><th class="num">No pagos</th><th class="num">Desembolsado</th></tr>
        ${filas}
      </table>
    </details>`;
  }).join('');
  if (!bloques) return '';
  return `<div class="card" id="rc-cortes">
    <h2>🗂️ Cortes de días anteriores</h2>
    <p class="muted">Los días que tuvieron caja en cada cartera, con lo cobrado y su reparto en capital e interés. Toca un día para ver su corte completo: los pagos, los no pagos y todo el detalle.</p>
    ${bloques}
  </div>`;
}

// Cortes anteriores de UNA cartera, desplegados, para el detalle del
// Resumen de cartera (Víctor, 2026-12-27): al ir cerrando las cajas ve
// ahí mismo los cortes de ese asesor por día, sin volver al panel.
function cortesDeCarteraHtml(p) {
  const cortes = stats.cortesAnteriores(p.id, 12);
  if (!cortes.length) return '';
  const filas = cortes.map(c => `<tr>
      <td><a href="/cartera/${p.id}/corte?day=${c.day}">${esc(fmtFechaCorta(c.day))}</a>${c.abierta ? ' <span class="rc-chip abierta">abierta</span>' : ''}</td>
      <td class="num">${fmtMoney(c.cobrado)}</td>
      <td class="num">${fmtMoney(c.capital)}</td>
      <td class="num">${fmtMoney(c.interes)}</td>
      <td class="num">${c.nPagos}</td>
      <td class="num">${c.nNoPagos}</td>
      <td class="num">${fmtMoney(c.desembolsado)}</td>
    </tr>`).join('');
  return `<div class="card">
    <h2>🗂️ Cortes anteriores</h2>
    <p class="muted">Los días que tuvieron caja en esta cartera. Toca un día para ver su corte completo.</p>
    <table class="tabla">
      <tr><th>Día</th><th class="num">Se cobró</th><th class="num">Capital</th><th class="num">Interés</th><th class="num">Pagos</th><th class="num">No pagos</th><th class="num">Desembolsado</th></tr>
      ${filas}
    </table>
  </div>`;
}

// Tarjeta de la semana de lunes a lunes (Víctor, 2026-12-20): el
// concentrado de todas las carteras — recaudado, capital, interés y
// desembolsado — arriba del Resumen de carteras, junto al recaudo del
// día y los cortes anteriores, para que se vea sin bajar tanto.
function semanaLunesHtml() {
  const s = stats.resumenSemanaLunes();
  return `<section class="card rc-global">
    <h2 class="rc-semana-tit">📅 Semana de lunes a lunes</h2>
    <p class="muted" style="margin:0 0 6px">Del ${fmtFechaLarga(s.desde)} al ${fmtFechaLarga(s.hasta)} · Todas las carteras</p>
    <div class="rc-fila"><span>Recaudado</span><b>${fmtMoney(s.recaudado)}</b></div>
    <div class="rc-fila"><span>— de capital</span><b>${fmtMoney(s.capital)}</b></div>
    <div class="rc-fila"><span>— de interés</span><b>${fmtMoney(s.interes)}</b></div>
    <div class="rc-fila"><span>Desembolsado</span><b>${fmtMoney(s.desembolsado)}</b></div>
    <div class="rc-fila"><span>Pagos registrados</span><b>${s.numPagos}</b></div>
  </section>`;
}

app.get('/resumen-carteras', auth.requireSupervision, (req, res) => {
  const portfolios = db.prepare('SELECT * FROM portfolios ORDER BY id').all();
  const tarjetas = portfolios.map(p => {
    const { day } = diaPanel(p);
    const s = stats.statsCartera(p, day);
    const cuadre = cuadreCaja(p.id, day, s);
    const abierta = !!s.caja;
    return `<div class="card rc-card" data-cartera-id="${p.id}">
      <div class="rc-head"><h2>${esc(p.name)}</h2><span class="rc-chip ${abierta ? 'abierta' : 'cerrada'}">${abierta ? '🟢 Abierta' : '⚪ Cerrada'}</span></div>
      <div class="rc-rows">
        <div class="drow"><span>Asesor</span><b>${esc(asesorDeCartera(p.id))}</b></div>
        <div class="drow"><span>Día de cobranza</span><b>${diaCobranzaNombre(p)}</b></div>
        <div class="drow"><span>Clientes activos</span><b>${s.conteos.activos}</b></div>
        <div class="drow"><span>Pagos hoy</span><b>${s.conteos.pagaronClientes} de ${s.conteos.esperados}</b></div>
        ${abierta ? `<div class="drow"><span>🟢 Apertura</span><b>${esc(fmtFechaHora(s.caja.opened_at))} · por ${esc(stats.nombreUsuario(s.caja.opened_by) || '')}</b></div>` : ''}
        <div class="drow"><span>💰 Saldo de caja</span><b class="${cuadre.saldo < 0 ? 'rc-neg' : 'rc-pos'}">${fmtMoney(cuadre.saldo)}</b></div>
      </div>
      <div class="rc-actions">
        <a class="btn" href="/resumen-carteras/${p.id}">Ver resumen</a>
        ${req.user.role !== 'admin' ? '' : abierta
          ? `<form method="post" action="/cartera/${p.id}/cerrar-dia" onsubmit="return confirm('¿Cerrar la caja de ${esc(p.name)}? Se genera el corte del día.')">${csrfField(req)}<input type="hidden" name="day" value="${s.caja.day_key}"><input type="hidden" name="volver" value="/resumen-carteras"><button class="btn danger" type="submit">🔴 Cerrar caja</button></form>`
          : `<form method="post" action="/cartera/${p.id}/abrir-caja" onsubmit="return confirm('¿Abrir la caja de ${esc(p.name)}?')">${csrfField(req)}<input type="hidden" name="volver" value="/resumen-carteras"><button class="btn primary" type="submit">🟢 Abrir caja</button></form>`}
      </div>
    </div>`;
  }).join('');
  // Totales globales: lo que antes mostraba el «Resumen general», sumado
  // de todas las carteras, cada una con el día de su caja abierta (la
  // función resumenGeneral ya resuelve el día de trabajo por cartera).
  // El coordinador NO ve saldos de cartera (Víctor, 2026-12-04): la
  // tarjeta global de saldo por recaudar con su capital/interés solo
  // se pinta para la cuenta maestra; los totales operativos del día
  // (esperado, recaudo y mora del día) los sigue viendo igual.
  const { global } = stats.resumenGeneral(todayKey());
  const totalesHtml = `
    <div class="grid stats-grid" id="rc-totales">
      ${req.user.role === 'admin' ? `<div class="card stat"><span>Saldo por recaudar (todas)</span><b>${fmtMoney(global.saldoPorRecaudar)}</b><small>Capital ${fmtMoney(global.capitalPorRecaudar)} · Interés ${fmtMoney(global.interesPorRecaudar)}</small></div>` : ''}
      <div class="card stat"><span>Esperado (todas)</span><b>${fmtMoney(global.esperado)}</b><small>del día de trabajo de cada cartera</small></div>
      <div class="card stat"><span>Recaudo del día (todas)</span><b>${fmtMoney(global.recaudado)}</b><small>${global.pctCobrado.toFixed(1)}% de lo esperado</small><small>Pagos: ${global.conteos.pagaronClientes} de ${global.conteos.esperados}</small><small>Capital ${fmtMoney(global.capitalCobrado)} · Interés ${fmtMoney(global.interesCobrado)}</small></div>
      <div class="card stat"><span>Mora del día (todas)</span><b>${fmtMoney(global.moraCents)}</b><small>${global.pctMora.toFixed(1)}% · ${global.conteos.noDieronPago} no dieron pago</small></div>
    </div>`;
  const comoSeCalcula = `
    <details class="card">
      <summary><b>Cómo se calcula</b></summary>
      <ul class="plain-list">
        <li><b>Capital e interés por recaudar:</b> cada tipo de crédito tiene su interés fijo (Diario 37.5%, Semanal 52%, 2x15 57.5%), así que el saldo de cada cliente se reparte como capital = saldo ÷ factor de su tipo (1.375, 1.52 o 1.575) e interés = saldo − capital. En los créditos registrados como desembolso se conserva además el monto otorgado real.</li>
        <li><b>Porcentaje cobrado:</b> lo recaudado hoy entre lo esperado hoy.</li>
        <li><b>Visitas de hoy:</b> clientes ya registrados hoy (pagaron, no dieron pago o desembolsaron de nuevo) entre los clientes por visitar de la cartera. El círculo de recaudo usa el mismo porcentaje cobrado.</li>
        <li><b>Mora de hoy:</b> solo cuenta la cuota de los clientes marcados «No dio pago». Quienes desembolsaron de nuevo no son mora, porque su crédito anterior se liquidó con el nuevo desembolso; quienes quedaron sin registrar tampoco cuentan como mora.</li>
        <li><b>Conciliación del día:</b> se iba a recuperar la suma de los pagos de los clientes a los que hoy les toca pagar según su tipo y su(s) día(s) de pago; a eso se le restan las cuotas de quienes desembolsaron de nuevo (ya no se esperaban), las de las ventas condonadas ese día (esa deuda ya no se debe) y las de los clientes cubiertos por adelanto (ese día no les tocaba pagar), y queda lo esperado; de lo esperado se restan los no pagos y los sin registrar, y el resultado es lo recuperado. La cuenta cierra exacta.</li>
        <li><b>Adelantos:</b> es solo una marca de control, sin dinero: anota que a un cliente no le toca pagar en el día de cobro de la caja abierta, porque su pago ya se registró antes (por ejemplo, el pago del día del desembolso o un pago doble). No entra a la caja ni al recaudo de ningún día y el saldo del cliente no se mueve. La marca cubre el mismo día en que se registra: ese día el cliente queda cubierto «Pagado con adelanto», su cuota sale de lo esperado y no cuenta como sin registrar ni como no pago. No se arrastra a días posteriores.</li>
      </ul>
    </details>`;
  res.send(layout(req, 'Resumen de carteras', `
    <h1>🧾 Resumen de carteras</h1>
    ${req.user.role === 'admin'
      ? '<p class="muted">Panel de cajas de la cuenta maestra: desde aquí se abre y se cierra la caja de cada cartera. Toca «Ver resumen» para el detalle completo de una caja.</p>'
      : '<p class="muted">Panel de supervisión del coordinador: aquí ves el estado de todas las cajas y las cifras operativas del día, sin los saldos totales de las carteras; abrir y cerrar cajas es solo de la cuenta maestra. Puedes registrar pagos entrando a la cartera que cubras. Toca «Ver resumen» para el detalle de una caja.</p>'}
    <p><a class="btn" href="/mora-semana">📈 Mora de la semana</a></p>
    ${totalesHtml}
    ${semanaLunesHtml()}
    ${cortesAnterioresHtml(portfolios)}
    ${tarjetas}
    ${flujoSemanalHtml(portfolios)}
    ${quincenaHtml(portfolios)}
    ${comoSeCalcula}
  `));
});

app.get('/resumen-carteras/:id', auth.requireSupervision, (req, res) => {
  const portfolio = getPortfolio(req, res, req.params.id);
  if (!portfolio) return;
  const { ult, day } = diaPanel(portfolio);
  const s = stats.statsCartera(portfolio, day);
  req.drawerData = { portfolio, s };
  const cuadre = cuadreCaja(portfolio.id, day, s);
  const abierta = !!s.caja;
  const cajaRef = s.caja || ult; // la caja que se está resumiendo
  const aperturaTxt = cajaRef
    ? `${fmtFechaHora(cajaRef.opened_at)} · por ${esc(stats.nombreUsuario(cajaRef.opened_by) || '—')}`
    : 'sin registro';
  const cierreTxt = cajaRef && cajaRef.closed_at
    ? `${fmtFechaHora(cajaRef.closed_at)} · por ${esc(stats.nombreUsuario(cajaRef.closed_by) || '—')}`
    : (s.cierre ? `${fmtFechaHora(s.cierre.closed_at)}${s.cierre.usuario ? ` · por ${esc(s.cierre.usuario)}` : ''}` : null);
  const bandasTotales = `
      <div class="rc-dinero">
        <div class="dband entra"><span class="dband-ico">💵</span><span class="dband-txt">+ Recaudo del día</span><b>${fmtMoney(s.recaudado)}</b></div>
        <div class="dband det"><span class="dband-ico">🏛️</span><span class="dband-txt">Del recaudo: capital</span><b>${fmtMoney(s.capitalCobrado)}</b></div>
        <div class="dband det"><span class="dband-ico">📈</span><span class="dband-txt">Del recaudo: interés</span><b>${fmtMoney(s.interesCobrado)}</b></div>
        <div class="dband det"><span class="dband-ico">🧾</span><span class="dband-txt">Pagos hoy</span><b>${s.conteos.pagaronClientes} de ${s.conteos.esperados}</b></div>
        <div class="dband det"><span class="dband-ico">💵</span><span class="dband-txt">En efectivo</span><b>${fmtMoney(s.recaudadoEfectivo)}</b></div>
        <div class="dband det"><span class="dband-ico">🏦</span><span class="dband-txt">Por transferencia</span><b>${fmtMoney(s.recaudadoTransferencia)}</b></div>
        <div class="dband sale"><span class="dband-ico">💸</span><span class="dband-txt">− Desembolsado</span><b>${fmtMoney(s.desembolsado)}</b></div>
        <span class="drawer-label drawer-sub">MOVIMIENTOS</span>
        <div class="dband entra"><span class="dband-ico">📈</span><span class="dband-txt">+ Ingresos</span><b>${fmtMoney(cuadre.ingMan)}</b></div>
        <div class="dband sale"><span class="dband-ico">📉</span><span class="dband-txt">− Egresos</span><b>${fmtMoney(cuadre.egrMan)}</b></div>
        <div class="dmov-list" data-mov-lista>${movManualesListaHtml(cuadre)}</div>
        ${s.condonaciones.length ? `<div class="dband det"><span class="dband-ico">💙</span><span class="dband-txt">Deudas condonadas</span><b>${s.condonaciones.length} · ${fmtMoney(s.condonadoCents)}</b></div>` : ''}
        <div class="dband total${cuadre.saldo < 0 ? ' neg' : ''}"><span class="dband-ico">💰</span><span class="dband-txt">Saldo de caja</span><b>${fmtMoney(cuadre.saldo)}</b></div>
      </div>`;
  // Lo que el «Resumen general» mostraba de esta cartera, calculado para
  // el mismo día del detalle (el día de la caja): saldo por recaudar con
  // su desglose, esperado, avance y la conciliación completa del día.
  // El coordinador NO ve saldos de cartera (Víctor, 2026-12-04): el
  // saldo por recaudar y su desglose capital/interés solo se pintan
  // para la cuenta maestra; esperado, avance y conciliación del día
  // (cifras operativas) los sigue viendo igual.
  const esMaestra = req.user.role === 'admin';
  const resumenGeneralCartera = `
    <div class="card">
      <h2>Resumen general de la cartera</h2>
      ${esMaestra ? `<div class="big-num">${fmtMoney(s.saldoPorRecaudar)}</div>
      <div class="muted">saldo por recaudar</div>` : ''}
      <div class="rc-rows">
        ${esMaestra ? `<div class="drow"><span>Capital por recaudar</span><b>${fmtMoney(s.capitalPorRecaudar)}</b></div>
        <div class="drow"><span>Interés por recaudar</span><b>${fmtMoney(s.interesPorRecaudar)}</b></div>` : ''}
        <div class="drow"><span>Avance del día</span><b>${s.pctCobrado.toFixed(1)}%</b></div>
      </div>
      <h3>Conciliación del día</h3>
      <ul class="plain-list">
        <li>Se iba a recuperar: <b>${fmtMoney(s.seIbaARecuperar)}</b></li>
        <li>− Desembolsos (cuotas liquidadas): <b>${fmtMoney(s.ajusteDesembolsos)}</b></li>
        ${s.ajusteCondonaciones ? `<li>− Condonaciones (cuotas de ventas condonadas hoy): <b>${fmtMoney(s.ajusteCondonaciones)}</b></li>` : ''}
        ${s.ajusteAdelantos ? `<li>− Adelantos (cuotas de clientes cubiertos hoy; no les tocaba pagar): <b>${fmtMoney(s.ajusteAdelantos)}</b></li>` : ''}
        <li>= Lo esperado: <b>${fmtMoney(s.esperado)}</b></li>
        <li>− No dieron pago: <b>${fmtMoney(s.moraCents)}</b></li>
        <li>− Sin registrar: <b>${fmtMoney(s.sinRegistrarCents)}</b></li>
        <li>= Se recuperó: <b>${fmtMoney(s.recuperado != null ? s.recuperado : s.recaudado)}</b></li>
      </ul>
    </div>`;
  res.send(layout(req, `Resumen de cartera — ${portfolio.name}`, `
    <div class="rc-topbar">
      <p class="rc-volver"><a href="/resumen-carteras">← Resumen de carteras</a></p>
      ${selectorResumenHtml(req, portfolio)}
    </div>
    <h1>Resumen de cartera — ${esc(portfolio.name)}</h1>
    <p class="rc-chips"><span class="rc-chip ${abierta ? 'abierta' : 'cerrada'}">${abierta ? '🟢 Abierta' : '⚪ Cerrada'}</span> <span class="rc-chip info">Día de cobranza: ${diaCobranzaNombre(portfolio)}</span> <span class="rc-chip info">Día de la caja: ${esc(fmtFechaCorta(day))}</span></p>
    <div class="rc-actions">
      <a class="btn" href="/cartera/${portfolio.id}/corte.pdf?day=${day}">⬇️ Exportar</a>
      <a class="btn" href="/cartera/${portfolio.id}/corte?day=${day}">✂️ Ver corte del día</a>
    </div>
    ${req.user.role !== 'admin' ? '' : abierta
      ? `<form method="post" action="/cartera/${portfolio.id}/cerrar-dia" onsubmit="return confirm('¿Cerrar la caja de ${esc(portfolio.name)}? Se genera el corte del día y ya no se podrán registrar pagos hasta abrir otra caja.')">${csrfField(req)}<input type="hidden" name="day" value="${day}"><input type="hidden" name="volver" value="/resumen-carteras/${portfolio.id}"><button class="btn danger big" type="submit">🔴 Cerrar</button></form>`
      : `<form method="post" action="/cartera/${portfolio.id}/abrir-caja" onsubmit="return confirm('¿Abrir la caja de ${esc(portfolio.name)}?')">${csrfField(req)}<input type="hidden" name="volver" value="/resumen-carteras/${portfolio.id}"><button class="btn primary big" type="submit">🟢 Abrir caja</button></form>`}
    <div class="card">
      <h2>Resumen de caja</h2>
      <h3>Información</h3>
      <div class="rc-rows">
        <div class="drow"><span>Fecha y hora de apertura</span><b>${aperturaTxt}</b></div>
        ${cierreTxt ? `<div class="drow"><span>Fecha y hora de cierre</span><b>${cierreTxt}</b></div>` : ''}
        <div class="drow"><span>Asesor</span><b>${esc(asesorDeCartera(portfolio.id))}</b></div>
      </div>
      <h3>Operativo</h3>
      <div class="rc-rows">
        <div class="drow"><span>Clientes activos</span><b>${s.conteos.activos}</b></div>
        <div class="drow"><span>Pagos hoy</span><b>${s.conteos.pagaronClientes} de ${s.conteos.esperados}</b></div>
        <div class="drow"><span>Clientes nuevos de la caja</span><b>${s.conteos.desembolsaron}</b></div>
        <div class="drow"><span>Pagaron</span><b>${s.conteos.pagaron}</b></div>
        <div class="drow"><span>No pagos</span><b>${s.conteos.noDieronPago}</b></div>
        <div class="drow"><span>Sin registrar</span><b>${s.conteos.sinRegistrar}</b></div>
      </div>
      <h3>Totales de caja</h3>
      ${bandasTotales}
    </div>
    ${resumenGeneralCartera}
    ${cortesDeCarteraHtml(portfolio)}
  `));
});

// ================= Resumen general → fusionado en Resumen de carteras =================
// El antiguo apartado «Resumen general» desapareció (Víctor, 2026-12-02):
// sus datos viven ahora en el panel «Resumen de carteras» (totales globales
// en la lista y, por cartera, saldo/capital/interés, esperado, avance y
// conciliación en el detalle). La ruta vieja redirige al panel para que
// ningún enlace guardado truene.
app.get('/resumen-general', auth.requireSupervision, (req, res) => res.redirect('/resumen-carteras'));

// ================= Administración (solo cuenta maestra) =================
app.get('/admin', auth.requireAdmin, (req, res) => {
  const users = db.prepare('SELECT * FROM users ORDER BY id').all();
  const portfolios = db.prepare('SELECT * FROM portfolios ORDER BY id').all();
  const userRows = users.map(u => {
    const asignadas = new Set(db.prepare('SELECT portfolio_id FROM user_portfolios WHERE user_id = ?').all(u.id).map(r => r.portfolio_id));
    const checks = portfolios.map(p => `<label class="check"><input type="checkbox" name="portfolio_${p.id}" ${asignadas.has(p.id) ? 'checked' : ''}> ${esc(p.name)}</label>`).join('');
    return `<div class="card">
      <h3>${esc(u.display_name)} <span class="muted">(${esc(u.username)})</span> ${u.role === 'admin' ? '<span class="chip warn">Maestra</span>' : u.role === 'coordinador' ? '<span class="chip warn">Coordinador</span>' : '<span class="chip neutral">Asesor</span>'} ${u.active ? '' : '<span class="chip bad">Desactivado</span>'}</h3>
      ${u.role === 'asesor' ? `<form method="post" action="/admin/usuarios/${u.id}/carteras">${csrfField(req)}<div class="checks">${checks}</div><button class="btn small" type="submit">Guardar carteras</button></form>` : u.role === 'coordinador' ? '<p class="muted">El coordinador ve todas las carteras, puede registrar pagos en cualquiera y ver los datos y direcciones de los clientes; no abre ni cierra cajas, no condona, no desembolsa ni administra.</p>' : '<p class="muted">La cuenta maestra ve todas las carteras.</p>'}
      <div class="actions-row">
        <form method="post" action="/admin/usuarios/${u.id}/clave" class="inline">${csrfField(req)}<input type="text" name="password" placeholder="Nueva contraseña" required minlength="6"><button class="btn small" type="submit">Restablecer contraseña</button></form>
        <form method="post" action="/admin/usuarios/${u.id}/activar" class="inline">${csrfField(req)}<button class="btn small ${u.active ? 'danger' : 'primary'}" type="submit">${u.active ? 'Desactivar' : 'Activar'}</button></form>
      </div>
    </div>`;
  }).join('');
  res.send(layout(req, 'Administración', `
    <h1>Administración</h1>
    <h2>Usuarios</h2>
    ${userRows}
    <div class="card">
      <h3>Crear usuario</h3>
      <form method="post" action="/admin/usuarios">
        ${csrfField(req)}
        <label>Usuario (para entrar)<input name="username" required pattern="[a-zA-Z0-9._-]+" placeholder="ej. jennifer"></label>
        <label>Nombre<input name="display_name" required placeholder="ej. Jennifer"></label>
        <label>Contraseña<input name="password" required minlength="6"></label>
        <label>Rol
          <select name="role">
            <option value="asesor" selected>Asesor (solo sus carteras, cobra)</option>
            <option value="coordinador">Coordinador (ve todas las carteras y registra pagos)</option>
            <option value="admin">Maestra (ve y opera todo, como esta cuenta)</option>
          </select>
        </label>
        <p class="muted">Las casillas de carteras solo aplican al rol Asesor: la maestra y el coordinador ven todas las carteras sin asignarles ninguna.</p>
        <div class="checks">${portfolios.map(p => `<label class="check"><input type="checkbox" name="portfolio_${p.id}"> ${esc(p.name)}</label>`).join('')}</div>
        <button class="btn primary" type="submit">Crear usuario</button>
      </form>
    </div>
    <div class="card">
      <h3>Carteras</h3>
      <ul class="plain-list">${portfolios.map(p => `<li>${esc(p.name)}</li>`).join('')}</ul>
      <form method="post" action="/admin/carteras">
        ${csrfField(req)}
        <label>Nombre de la cartera nueva<input name="name" required></label>
        <button class="btn" type="submit">Crear cartera</button>
      </form>
    </div>
  `));
});
app.post('/admin/usuarios', auth.requireAdmin, (req, res) => {
  const { username, display_name, password } = req.body;
  const uname = String(username || '').trim().toLowerCase();
  if (!uname || !display_name || !password || String(password).length < 6) {
    return res.redirect(back('/admin', { err: 'Revisa los datos del usuario (contraseña de al menos 6 caracteres).' }));
  }
  // Rol elegido en el formulario (Víctor, 2026-12-03): esta ruta ya es
  // solo de la cuenta maestra (requireAdmin), así que es la única que
  // puede crear coordinadores o cuentas maestras. Sin rol válido en el
  // envío, se crea Asesor como siempre.
  const rol = ['asesor', 'coordinador', 'admin'].includes(req.body.role) ? req.body.role : 'asesor';
  const exists = db.prepare('SELECT 1 AS ok FROM users WHERE username = ?').get(uname);
  if (exists) return res.redirect(back('/admin', { err: 'Ese usuario ya existe.' }));
  const info = db.prepare('INSERT INTO users (username, display_name, role, password_hash) VALUES (?, ?, ?, ?)')
    .run(uname, String(display_name).trim(), rol, auth.hashPassword(password));
  // Las carteras asignadas solo aplican al asesor: maestra y coordinador
  // ven todas sin necesidad de asignación.
  if (rol === 'asesor') {
    const portfolios = db.prepare('SELECT id FROM portfolios').all();
    for (const p of portfolios) {
      if (req.body[`portfolio_${p.id}`]) {
        db.prepare('INSERT OR IGNORE INTO user_portfolios (user_id, portfolio_id) VALUES (?, ?)').run(info.lastInsertRowid, p.id);
      }
    }
  }
  const rolTxt = rol === 'admin' ? 'cuenta maestra' : rol === 'coordinador' ? 'coordinador' : 'asesor';
  res.redirect(back('/admin', { msg: `Usuario ${uname} creado (${rolTxt}).` }));
});
app.post('/admin/usuarios/:id/carteras', auth.requireAdmin, (req, res) => {
  const uid = Number(req.params.id);
  db.prepare('DELETE FROM user_portfolios WHERE user_id = ?').run(uid);
  const portfolios = db.prepare('SELECT id FROM portfolios').all();
  for (const p of portfolios) {
    if (req.body[`portfolio_${p.id}`]) {
      db.prepare('INSERT OR IGNORE INTO user_portfolios (user_id, portfolio_id) VALUES (?, ?)').run(uid, p.id);
    }
  }
  res.redirect(back('/admin', { msg: 'Carteras actualizadas.' }));
});
app.post('/admin/usuarios/:id/clave', auth.requireAdmin, (req, res) => {
  const uid = Number(req.params.id);
  if (!req.body.password || String(req.body.password).length < 6) {
    return res.redirect(back('/admin', { err: 'La contraseña debe tener al menos 6 caracteres.' }));
  }
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(req.body.password), uid);
  res.redirect(back('/admin', { msg: 'Contraseña restablecida.' }));
});
app.post('/admin/usuarios/:id/activar', auth.requireAdmin, (req, res) => {
  const uid = Number(req.params.id);
  if (uid === req.user.id) return res.redirect(back('/admin', { err: 'No puedes desactivar tu propia cuenta.' }));
  db.prepare('UPDATE users SET active = 1 - active WHERE id = ?').run(uid);
  res.redirect(back('/admin', { msg: 'Usuario actualizado.' }));
});
app.post('/admin/carteras', auth.requireAdmin, (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.redirect(back('/admin', { err: 'Escribe el nombre de la cartera.' }));
  db.prepare('INSERT INTO portfolios (name) VALUES (?)').run(name);
  res.redirect(back('/admin', { msg: `Cartera creada: ${name}` }));
});

app.use((req, res) => res.status(404).send('Página no encontrada'));

module.exports = app;
