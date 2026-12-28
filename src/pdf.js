'use strict';
const path = require('path');
const PDFDocument = require('pdfkit');
const { fmtMoney, fmtCuotas, fmtFechaCorta, fmtFechaLarga, fmtFechaHora, tipoDe, totalPagosDe, etiquetaCredito, fmtAtrasoPesos, nivelAtraso, metodoPagoTexto, addDaysKey, diasPagoLabel, factorDe, tocaPagar, pagosProgramados } = require('./util');

// Logo oficial de Crecimiento Futuro (sin fondo, azul marino y vino):
// en el encabezado va sobre una pastilla blanca, porque su azul marino
// no contrasta sobre la banda vino.
const LOGO = path.join(__dirname, '..', 'public', 'logo.png');
const NAVY = '#0d2b52';
const NAVY2 = '#17457e';
const VINO = '#571222';
const VINO2 = '#7a1e2c';
const GRAY = '#5a6572';

function makeDoc() {
  return new PDFDocument({ size: 'LETTER', margin: 48 });
}
function toBuffer(doc) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}
function header(doc, titulo) {
  const w = doc.page.width;
  doc.save();
  doc.rect(0, 0, w, 86).fill(VINO);
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(17)
    .text('CRECIMIENTO FUTURO', 48, 22, { width: w - 220 });
  doc.font('Helvetica').fontSize(11).fillColor('#f3d9de')
    .text(titulo, 48, 48, { width: w - 220 });
  // Logo a la derecha sobre pastilla blanca (el logo es 1227×929).
  try {
    const altoLogo = 62;
    const anchoLogo = Math.round(altoLogo * (1227 / 929));
    const xLogo = w - 48 - anchoLogo;
    doc.roundedRect(xLogo - 7, 5, anchoLogo + 14, altoLogo + 14, 6).fill('#ffffff');
    doc.image(LOGO, xLogo, 12, { height: altoLogo });
  } catch { /* sin logo */ }
  doc.restore();
  doc.y = 108;
  doc.fillColor('#111');
}
function seccion(doc, titulo, color = NAVY) {
  doc.moveDown(0.6);
  doc.font('Helvetica-Bold').fontSize(12.5).fillColor(color).text(titulo);
  doc.moveTo(48, doc.y + 2).lineTo(doc.page.width - 48, doc.y + 2).strokeColor(color).lineWidth(1).stroke();
  doc.moveDown(0.35);
  doc.fillColor('#111').font('Helvetica').fontSize(11);
}
// Naranja de los adelantos (el mismo tono de la app).
const NARANJA = '#d97a00';
function fila(doc, izquierda, derecha) {
  const y = doc.y;
  doc.font('Helvetica').fontSize(11).fillColor('#111')
    .text(izquierda, 48, y, { width: doc.page.width - 220 });
  const h = doc.heightOfString(izquierda, { width: doc.page.width - 220 });
  doc.font('Helvetica-Bold').text(derecha, doc.page.width - 168, y, { width: 120, align: 'right' });
  doc.y = y + Math.max(h, 14) + 3;
}
function nota(doc, texto) {
  doc.font('Helvetica').fontSize(10.5).fillColor(GRAY).text(texto, 48, doc.y, { width: doc.page.width - 96 });
  doc.fillColor('#111');
}
// ---------------- Recibo de pago (sin cartera) ----------------
// Diseño aprobado por Víctor (2026-12-28): el mismo lenguaje del estado
// de cuenta «minimalista con toques vino». Fondo blanco y mucho aire; el
// monto del pago es la cifra protagonista en la banda AZUL MARINO, junto
// al saldo restante y la barra de avance; el nombre de la clienta y los
// títulos («Detalle del pago», «¡Muchas gracias por su pago!») van en
// VINO. Logo oficial a color, sin fondo ni tarjeta. SIN el lema de la
// empresa al pie (Víctor lo quitó expresamente el 2026-12-28), sin
// «Sucursal Minatitlán» y sin mencionar la cartera; la asesora SÍ aparece
// («Te atendió: …») porque es quien entrega el comprobante.
function reciboPDF({ clientName, clientId, tipoLinea, fechaPago, folioPago, montoCents, saldoDespuesCents, totalPagadoCents, totalCreditoCents, pagosLleva, pagosRestan, metodo, atendio }) {
  const doc = new PDFDocument({ size: [595, 584], margin: 0, bufferPages: true });
  const W = doc.page.width;
  const H = doc.page.height;
  const X0 = 54, X1 = W - 54, ANCHO = W - 108;
  const hairline = (yy, color = EC_LINEA, w = 0.8) => {
    doc.save().moveTo(X0, yy).lineTo(X1, yy).strokeColor(color).lineWidth(w).stroke().restore();
  };
  const pctPagado = totalCreditoCents > 0 ? Math.round((totalPagadoCents / totalCreditoCents) * 100) : 0;
  // «metodo» llega ya como texto desde la ruta del recibo (incluye
  // «Efectivo y transferencia» si el registro del día fusionó capturas
  // de ambos métodos); las claves crudas se traducen por compatibilidad.
  const metodoTxt = metodo === 'transferencia' ? 'Transferencia' : metodo === 'efectivo' ? 'Efectivo' : (metodo || 'Efectivo');

  // ============ 1. ENCABEZADO: logo a color sin fondo =====================
  let y = 40;
  try { doc.image(LOGO, X0, y, { fit: [96, 70], align: 'center', valign: 'center' }); } catch { /* sin logo */ }
  const tx = X0 + 114;
  doc.fillColor(EC_MARINO).font('Helvetica-Bold').fontSize(19)
    .text('Recibo de pago', tx, y + 8, { lineBreak: false });
  doc.font('Helvetica').fontSize(9.5).fillColor(EC_GRIS)
    .text('Crecimiento Futuro · Créditos financieros', tx, y + 34, { lineBreak: false });
  doc.fontSize(9).fillColor(EC_GRIS)
    .text('Comprobante de tu pago', tx, y + 48, { lineBreak: false });
  doc.fillColor(EC_GRIS).font('Helvetica-Bold').fontSize(7.5)
    .text('FOLIO DEL PAGO', 0, y + 10, { width: X1, align: 'right', lineBreak: false });
  doc.fillColor(EC_MARINO).font('Helvetica-Bold').fontSize(13)
    .text(`#${folioPago}`, 0, y + 20, { width: X1, align: 'right', lineBreak: false });
  doc.fillColor(EC_GRIS).font('Helvetica-Bold').fontSize(7.5)
    .text('FECHA DEL PAGO', 0, y + 42, { width: X1, align: 'right', lineBreak: false });
  doc.fillColor(EC_TEXTO).font('Helvetica').fontSize(9.5)
    .text(fmtFechaCorta(fechaPago), 0, y + 52, { width: X1, align: 'right', lineBreak: false });
  y += 84;
  hairline(y, EC_MARINO, 1.4);

  // ============ 2. CLIENTA =================================================
  y += 16;
  doc.fillColor(EC_GRIS).font('Helvetica-Bold').fontSize(8)
    .text('CLIENTA', X0, y, { lineBreak: false });
  y += 13;
  // Nombre en vino; si es muy largo se reduce la letra hasta que quepa
  // en un solo renglón, como en el estado de cuenta.
  let fsNombre = 15.5;
  doc.font('Helvetica-Bold').fontSize(fsNombre);
  while (fsNombre > 10 && doc.widthOfString(clientName) > ANCHO) { fsNombre -= 0.5; doc.fontSize(fsNombre); }
  doc.fillColor(EC_VINO)
    .text(clientName, X0, y, { width: ANCHO, lineBreak: false });
  y += 20;
  doc.font('Helvetica').fontSize(10).fillColor(EC_GRIS)
    .text(`No. de cliente ${clientId} · ${tipoLinea}`, X0, y, { width: ANCHO, lineBreak: false, ellipsis: true });
  y += 24;

  // ============ 3. MONTO DEL PAGO — AZUL MARINO (cifra protagonista) =======
  const hBanda = 84;
  doc.roundedRect(X0, y, ANCHO, hBanda, 8).fill(EC_MARINO);
  doc.fillColor(EC_MARINO_CLARO).font('Helvetica-Bold').fontSize(8.5)
    .text('MONTO DEL PAGO', X0 + 22, y + 15, { lineBreak: false });
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(34)
    .text(fmtMoney(montoCents), X0 + 22, y + 28, { lineBreak: false });
  const avX = 322, avW = X1 - avX - 22;
  doc.fillColor(EC_MARINO_TEXTO).font('Helvetica').fontSize(9.5)
    .text('Saldo restante después de este pago', avX, y + 13, { width: avW, lineBreak: false });
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(15)
    .text(fmtMoney(saldoDespuesCents), avX, y + 25, { width: avW, lineBreak: false });
  doc.save();
  doc.roundedRect(avX, y + 50, avW, 5, 2.5).fill('#3d5578');
  doc.roundedRect(avX, y + 50, avW, 5, 2.5).clip();
  doc.rect(avX, y + 50, avW * pctPagado / 100, 5).fill('#ffffff');
  doc.restore();
  doc.fillColor(EC_MARINO_TEXTO).font('Helvetica').fontSize(8.8)
    .text(`Has pagado ${fmtMoney(totalPagadoCents)} de ${fmtMoney(totalCreditoCents)} · ${pctPagado}% de tu crédito`, avX, y + 61, { width: avW, lineBreak: false });
  y += hBanda + 20;

  // ============ 4. DETALLE DEL PAGO (líneas finas) ==========================
  doc.fillColor(EC_VINO).font('Helvetica-Bold').fontSize(12.5)
    .text('Detalle del pago', X0, y, { lineBreak: false });
  y += 20;
  const filas = [
    ['Fecha del pago', fmtFechaLarga(fechaPago)],
    ['Forma de pago', metodoTxt],
    ['Pagos que lleva', String(pagosLleva)],
    ['Pagos que le restan', fmtCuotas(pagosRestan)],
  ];
  if (atendio) filas.push(['Te atendió', atendio]);
  hairline(y, '#c3cad3', 0.9);
  filas.forEach((f) => {
    y += 7;
    doc.font('Helvetica').fontSize(10.5).fillColor(EC_GRIS)
      .text(f[0], X0, y, { lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(EC_TEXTO)
      .text(f[1], 0, y, { width: X1, align: 'right', lineBreak: false });
    y += 14;
    hairline(y, EC_LINEA_SUAVE, 0.6);
  });
  y += 18;

  // ============ 5. CIERRE (sin lema) ========================================
  hairline(y);
  y += 14;
  doc.fillColor(EC_VINO).font('Helvetica-Bold').fontSize(13)
    .text('¡Muchas gracias por su pago!', X0, y, { lineBreak: false });
  y += 18;
  doc.font('Helvetica').fontSize(9.8).fillColor(EC_TEXTO)
    .text('Este recibo confirma el pago registrado en Crecimiento Futuro. Guárdalo como tu comprobante.',
      X0, y, { width: ANCHO, lineGap: 2.5 });

  // ============ 6. PIE SIMPLE ===============================================
  doc.save();
  doc.moveTo(X0, H - 44).lineTo(X1, H - 44).strokeColor(EC_LINEA).lineWidth(0.8).stroke();
  doc.fillColor(EC_MARINO).font('Helvetica-Bold').fontSize(8.5)
    .text('CRECIMIENTO FUTURO', X0, H - 34, { width: 300, lineBreak: false });
  doc.fillColor(EC_GRIS).font('Helvetica').fontSize(8.5)
    .text(`Recibo de pago · Folio #${folioPago}`, 0, H - 34, { width: X1, align: 'right', lineBreak: false });
  doc.restore();
  return toBuffer(doc);
}

// ---------------- Corte del día ----------------
function cortePDF({ portfolioName, dayKey, stats }) {
  const doc = makeDoc();
  header(doc, 'Corte del día');
  doc.font('Helvetica-Bold').fontSize(14).text(`Cartera: ${portfolioName}`);
  doc.font('Helvetica').fontSize(12).fillColor(GRAY)
    .text(`Fecha del corte: ${fmtFechaLarga(dayKey)} (${dayKey})`);
  // Control de apertura y cierre de la caja (Víctor, 2026-12-02): a qué
  // hora se abrió el día y a qué hora se cerró, y quién hizo cada cosa.
  // Sin apertura registrada (días anteriores a esta función) se dice
  // «sin registro»; sin cierre, «sin cierre».
  const aperturaTxt = stats.apertura
    ? `${fmtFechaHora(stats.apertura.opened_at)}${stats.apertura.usuario ? ` · ${stats.apertura.usuario}` : ''}`
    : 'sin registro';
  const cierreTxt = stats.cierre
    ? `${fmtFechaHora(stats.cierre.closed_at)}${stats.cierre.usuario ? ` · ${stats.cierre.usuario}` : ''}`
    : 'sin cierre';
  doc.font('Helvetica').fontSize(12).fillColor(GRAY)
    .text(`Apertura: ${aperturaTxt}   ·   Cierre: ${cierreTxt}`);
  doc.fillColor('#111');

  seccion(doc, `Pagos recibidos (${stats.pagos.length})`);
  if (!stats.pagos.length) nota(doc, 'Sin pagos registrados.');
  for (const p of stats.pagos) fila(doc, p.client_cuota != null ? `${p.client_name} · Cuota ${fmtMoney(p.client_cuota)}` : p.client_name, fmtMoney(p.amount_cents));
  fila(doc, 'Total recaudado', fmtMoney(stats.recaudado));

  seccion(doc, `No dieron pago (${stats.marcas.length})`);
  if (!stats.marcas.length) nota(doc, 'Ninguno.');
  for (const m of stats.marcas) {
    fila(doc, m.client_name, m.reason === 'sin_pago' ? 'No dio pago' : 'Desembolsó de nuevo');
  }

  seccion(doc, `Desembolsos (${stats.desembolsos.length})`);
  if (!stats.desembolsos.length) nota(doc, 'Sin desembolsos.');
  for (const d of stats.desembolsos) {
    doc.font('Helvetica-Bold').fontSize(11).text(d.client_name);
    doc.font('Helvetica').fontSize(11)
      .text(`Monto desembolsado: ${fmtMoney(d.monto_cents)}   ·   Saldo total del nuevo crédito: ${fmtMoney(d.saldo_cents)}   ·   Pagos: ${fmtCuotas(d.cuotas)}   ·   Cuota: ${fmtMoney(d.cuota_cents)}   ·   Fecha de desembolso: ${fmtFechaCorta(d.fecha_desembolso)}`);
    doc.moveDown(0.3);
  }
  if (stats.desembolsos.length) fila(doc, 'Total desembolsado', fmtMoney(stats.desembolsado));

  if (stats.condonaciones && stats.condonaciones.length) {
    // Apartado propio de las condonaciones del día: bajan la deuda del
    // cliente pero ese dinero nunca entró a la caja.
    seccion(doc, `Condonaciones (${stats.condonaciones.length})`);
    for (const cd of stats.condonaciones) {
      fila(doc, cd.descripcion ? `${cd.client_name} · ${cd.descripcion}` : cd.client_name, fmtMoney(cd.amount_cents));
    }
    fila(doc, 'Total condonado', fmtMoney(stats.condonadoCents || 0));
    nota(doc, 'No es dinero en caja: no suma a lo recaudado ni al saldo de caja.');
  }

  if (stats.adelantos && stats.adelantos.length) {
    // Apartado propio de los adelantos del día: son marcas de control
    // sin dinero; la marca cubre al cliente el mismo día en que se
    // registra (hoy no paga).
    seccion(doc, `Adelantos (${stats.adelantos.length})`, NARANJA);
    for (const a of stats.adelantos) {
      fila(doc, a.descripcion ? `${a.client_name} · ${a.descripcion}` : a.client_name, 'Hoy no paga');
    }
    nota(doc, 'Sin dinero: el pago ya se registró antes; es solo el control de que hoy no le toca pagar.');
  }

  if (stats.cuadre && stats.cuadre.manuales.length) {
    seccion(doc, `Movimientos adicionales (${stats.cuadre.manuales.length})`);
    for (const m of stats.cuadre.manuales) {
      fila(doc, `${m.tipo === 'ingreso' ? 'Ingreso' : 'Egreso'}: ${m.descripcion}`, fmtMoney(m.monto_cents));
    }
  }

  seccion(doc, 'Totales del día');
  fila(doc, 'Total recaudado', fmtMoney(stats.recaudado));
  fila(doc, 'En efectivo', fmtMoney(stats.recaudadoEfectivo || 0));
  fila(doc, 'Por transferencia', fmtMoney(stats.recaudadoTransferencia || 0));
  fila(doc, 'Efectivo en mano (efectivo − desembolsos)', fmtMoney((stats.recaudadoEfectivo || 0) - stats.desembolsado));
  fila(doc, 'Total desembolsado', fmtMoney(stats.desembolsado));
  if (stats.cuadre) {
    fila(doc, 'Ingresos totales (pagos + otros ingresos)', fmtMoney(stats.cuadre.ingresos));
    fila(doc, 'Egresos totales (desembolsos + otros egresos)', fmtMoney(stats.cuadre.egresos));
    fila(doc, 'Saldo de caja del día', fmtMoney(stats.cuadre.saldo));
  }
  doc.moveDown(0.3);
  doc.font('Helvetica-Bold').fontSize(11.5).fillColor(NAVY)
    .text(`Sin registrar (${stats.sinRegistrar.length})`);
  doc.fillColor('#111').font('Helvetica').fontSize(11);
  if (!stats.sinRegistrar.length) nota(doc, 'Ninguno.');
  for (const c of stats.sinRegistrar) doc.text(`• ${c.name}`);
  if (stats.terminadosHoy.length) {
    doc.moveDown(0.3);
    doc.font('Helvetica-Bold').fontSize(11.5).fillColor(NAVY).text('Terminaron de pagar hoy');
    doc.fillColor('#111').font('Helvetica').fontSize(11);
    for (const c of stats.terminadosHoy) doc.text(`• ${c.name}`);
  }
  return toBuffer(doc);
}

// ---------------- PDF de desembolsos ----------------
function desembolsosPDF({ portfolioName, dayKey, stats }) {
  const doc = makeDoc();
  header(doc, 'Desembolsos del día');
  doc.font('Helvetica-Bold').fontSize(14).text(`Cartera: ${portfolioName}`);
  doc.font('Helvetica').fontSize(12).fillColor(GRAY)
    .text(`Fecha: ${fmtFechaLarga(dayKey)} (${dayKey})`);
  doc.fillColor('#111');
  seccion(doc, `Personas que desembolsaron (${stats.desembolsos.length})`);
  for (const d of stats.desembolsos) {
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#111').text(d.client_name);
    doc.font('Helvetica').fontSize(11)
      .text(`Monto desembolsado: ${fmtMoney(d.monto_cents)}`)
      .text(`Nuevo crédito — Saldo total: ${fmtMoney(d.saldo_cents)} · Número de pagos: ${fmtCuotas(d.cuotas)} · Cuota: ${fmtMoney(d.cuota_cents)} · Fecha de desembolso: ${fmtFechaCorta(d.fecha_desembolso)}`);
    doc.moveDown(0.5);
  }
  doc.moveDown(0.4);
  fila(doc, 'Total desembolsado del día', fmtMoney(stats.desembolsado));
  return toBuffer(doc);
}

// ---------------- Resumen del día ----------------
function resumenPDF({ portfolioName, dayKey, stats }) {
  const doc = makeDoc();
  header(doc, 'Resumen del día');
  doc.font('Helvetica-Bold').fontSize(14).text(`Cartera: ${portfolioName}`);
  doc.font('Helvetica').fontSize(12).fillColor(GRAY)
    .text(`Fecha: ${fmtFechaLarga(dayKey)} (${dayKey})`);
  doc.fillColor('#111');
  doc.moveDown(0.4);
  fila(doc, 'Se esperaba cobrar hoy', fmtMoney(stats.esperado));
  fila(doc, 'Recaudado hasta el momento', fmtMoney(stats.recaudado));
  fila(doc, 'En efectivo', fmtMoney(stats.recaudadoEfectivo || 0));
  fila(doc, 'Por transferencia', fmtMoney(stats.recaudadoTransferencia || 0));
  fila(doc, 'Falta por cobrar', fmtMoney(Math.max(0, stats.esperado - stats.recaudado)));
  fila(doc, 'Avance', `${stats.pctCobrado.toFixed(1)}%`);

  seccion(doc, `Ya pagaron (${stats.pagos.length})`);
  if (!stats.pagos.length) nota(doc, 'Ninguno todavía.');
  for (const p of stats.pagos) fila(doc, p.client_cuota != null ? `${p.client_name} · Cuota ${fmtMoney(p.client_cuota)}` : p.client_name, fmtMoney(p.amount_cents));

  seccion(doc, `Faltan por pagar (${stats.sinRegistrar.length})`);
  if (!stats.sinRegistrar.length) nota(doc, 'Ninguno.');
  for (const c of stats.sinRegistrar) fila(doc, c.name, fmtMoney(c.cuota_cents));

  seccion(doc, `No dieron pago (${stats.marcas.length})`);
  if (!stats.marcas.length) nota(doc, 'Ninguno.');
  for (const m of stats.marcas) {
    fila(doc, m.client_name, m.reason === 'sin_pago' ? 'No dio pago' : 'Desembolsó de nuevo');
  }

  seccion(doc, `Desembolsaron hoy (${stats.desembolsos.length})`);
  if (!stats.desembolsos.length) nota(doc, 'Ninguno.');
  for (const d of stats.desembolsos) fila(doc, d.client_name, fmtMoney(d.monto_cents));

  seccion(doc, `Condonados hoy (${stats.condonaciones ? stats.condonaciones.length : 0})`);
  if (!stats.condonaciones || !stats.condonaciones.length) nota(doc, 'Ninguno.');
  for (const cd of (stats.condonaciones || [])) {
    fila(doc, cd.descripcion ? `${cd.client_name} · ${cd.descripcion}` : cd.client_name, fmtMoney(cd.amount_cents));
  }

  seccion(doc, `Adelantos (${stats.adelantos ? stats.adelantos.length : 0})`, NARANJA);
  if (!stats.adelantos || !stats.adelantos.length) nota(doc, 'Ninguno.');
  for (const a of (stats.adelantos || [])) {
    fila(doc, a.descripcion ? `${a.client_name} · ${a.descripcion}` : a.client_name, 'Hoy no paga');
  }
  if (stats.adelantos && stats.adelantos.length) {
    nota(doc, 'Sin dinero: el pago ya se registró antes; es solo el control de que hoy no le toca pagar.');
  }
  return toBuffer(doc);
}

// ---------------- Estado de cuenta ----------------
// Diseño aprobado por Víctor (2026-12-28): plantilla «minimalista con
// toques vino», similar en idea al estado de Red Valor pero con detalles
// propios de Crecimiento Futuro. Fondo blanco y mucho aire; el elemento
// principal es la banda AZUL MARINO del saldo pendiente; el VINO va con
// medida en el nombre de la clienta, los títulos de sección, el aviso de
// atraso y el total pagado. Logo oficial a color, sin fondo ni tarjeta.
// SIN «Sucursal Minatitlán» y sin mencionar la cartera en ninguna parte.
// El estado actual no traía QR: el cierre deja el espacio del QR de la
// maqueta VACÍO (sin imagen y sin la línea «Escanea el código QR») hasta
// que Víctor decida el destino; no se inventó ninguno.
const EC_VINO = '#6E1423';
const EC_MARINO = '#16294d';
const EC_MARINO_CLARO = '#aebdd6';
const EC_MARINO_TEXTO = '#d7dfee';
const EC_TEXTO = '#1c2430';
const EC_GRIS = '#68727e';
const EC_LINEA = '#d9dee5';
const EC_LINEA_SUAVE = '#e8ebef';
const EC_VERDE = '#177245';
const EC_ROJO = '#c62828';
const EC_MESES_C = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const EC_MESES_L = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
function ecPartes(ymd) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  return { y, m, d };
}
function ecFechaMesCorto(ymd) { // «19 oct 2026»
  const p = ecPartes(ymd);
  return `${p.d} ${EC_MESES_C[p.m - 1]} ${p.y}`;
}
function ecPeriodo(desde, hasta) { // «13 oct – 28 dic 2026»
  const a = ecPartes(desde);
  const b = ecPartes(hasta);
  if (a.y === b.y) return `${a.d} ${EC_MESES_C[a.m - 1]} – ${b.d} ${EC_MESES_C[b.m - 1]} ${b.y}`;
  return `${a.d} ${EC_MESES_C[a.m - 1]} ${a.y} – ${b.d} ${EC_MESES_C[b.m - 1]} ${b.y}`;
}
function ecEmision(ymd) { // «28 de diciembre de 2026»
  const p = ecPartes(ymd);
  return `${p.d} de ${EC_MESES_L[p.m - 1]} de ${p.y}`;
}
function estadoPDF({ c, portfolio, pagos, marcas, desembolsos, condonaciones = [], adelantos = [], totalPagado, totalCondonado = 0, atrasoActual, fechaEmision }) {
  const doc = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true });
  const W = doc.page.width;
  const H = doc.page.height;
  const X0 = 54, X1 = W - 54, ANCHO = W - 108;
  const LIMITE = H - 70; // el pie vive desde H-44: no bajar hasta ahí
  const hairline = (yy, color = EC_LINEA, w = 0.8) => {
    doc.save().moveTo(X0, yy).lineTo(X1, yy).strokeColor(color).lineWidth(w).stroke().restore();
  };

  // ---------- Datos derivados ----------
  const tipo = tipoDe(c);
  const tipoMin = tipo.label.toLowerCase();
  const totalCredito = totalPagado + totalCondonado + c.saldo_cents;
  const montoOtorgado = c.monto_otorgado_cents != null
    ? c.monto_otorgado_cents
    : Math.round(totalCredito / factorDe(c));
  const interesCents = totalCredito - montoOtorgado;
  const tasaPct = Math.round((factorDe(c) - 1) * 10000) / 100;
  const tasaTxt = Number.isInteger(tasaPct) ? String(tasaPct) : String(tasaPct);
  const cuotaLabel = tipo.key === 'diario' ? 'Cuota diaria' : tipo.key === 'semanal' ? 'Cuota semanal' : 'Cuota';
  const diaPagoTxt = tipo.key === 'diario'
    ? 'Días de pago: lunes a viernes'
    : `${tipo.key === '2x15' ? 'Días' : 'Día'} de pago: ${diasPagoLabel(c).toLowerCase()}`;
  const folio = `EC-${c.id}/${ecPartes(fechaEmision).y}`;
  const pctPagado = totalCredito > 0 ? Math.round((totalPagado / totalCredito) * 100) : 0;
  const atraso = Number(atrasoActual) || 0;
  const terminado = !!c.termino_day_key;
  const conAtraso = !terminado && nivelAtraso(atraso) > 0;
  const atrasoPesosCents = Math.round(atraso * (Number(c.cuota_cents) || 0));
  // Próximo pago (solo al corriente y con saldo): el primer día que le
  // toca pagar desde la emisión en el que aún le queden pagos por hacer.
  let proximoPago = null;
  if (!conAtraso && !terminado && c.saldo_cents > 0) {
    for (let i = 0; i <= 45 && !proximoPago; i++) {
      const d = addDaysKey(fechaEmision, i);
      if (tocaPagar(c, d) && pagosProgramados(c, addDaysKey(d, -1)) < totalPagosDe(c)) proximoPago = d;
    }
  }

  // ---------- Historial: pagos, no pagos, condonaciones, adelantos ----------
  const eventos = [];
  for (const p of pagos) {
    eventos.push({ fecha: p.day_key, concepto: `Pago ${tipoMin}`, monto: p.amount_cents, situacion: 'Pagado', color: EC_VERDE, orden: 0, descripcion: p.descripcion || null });
  }
  const diasDesembolso = new Set();
  for (const d of (desembolsos || [])) {
    // El desembolso con el que nació ESTE crédito ya va en los datos
    // (fecha de desembolso); los demás son redesembolsos del historial.
    if (d.fecha_desembolso === c.fecha_desembolso && d.monto_cents === c.monto_otorgado_cents) continue;
    diasDesembolso.add(d.day_key);
    eventos.push({ fecha: d.day_key, concepto: 'Desembolsó de nuevo', monto: d.monto_cents, situacion: 'Nuevo crédito', color: EC_MARINO, orden: 2 });
  }
  for (const m of marcas) {
    if (m.reason === 'sin_pago') {
      eventos.push({ fecha: m.day_key, concepto: 'No dio pago', monto: null, situacion: 'Sin pago', color: EC_ROJO, orden: 1 });
    } else if (!diasDesembolso.has(m.day_key)) {
      // Marca de redesembolso sin su desembolso en la tabla: se muestra
      // sin monto (si el desembolso existe, ya entró como renglón).
      eventos.push({ fecha: m.day_key, concepto: 'Desembolsó de nuevo', monto: null, situacion: 'Nuevo crédito', color: EC_MARINO, orden: 2 });
    }
  }
  for (const cd of condonaciones) {
    eventos.push({ fecha: cd.day_key, concepto: 'Deuda condonada', monto: -cd.amount_cents, situacion: 'Condonado', color: EC_MARINO, orden: 3, descripcion: cd.descripcion || null, notaLabel: 'Motivo' });
  }
  for (const a of adelantos) {
    // El adelanto es una nota de control sin dinero: nunca lleva monto
    // ni mueve el saldo.
    eventos.push({ fecha: a.day_key, concepto: 'Cubierto por adelanto', monto: null, situacion: 'Adelanto', color: NARANJA, orden: 4, descripcion: a.descripcion || null, notaLabel: 'Nota' });
  }
  eventos.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : a.orden - b.orden));
  const nPagos = eventos.filter(e => e.situacion === 'Pagado').length;
  const nSinPago = eventos.filter(e => e.situacion === 'Sin pago').length;
  const conteoTxt = eventos.length
    ? (nPagos + nSinPago === eventos.length
      ? `${eventos.length} movimientos · ${nPagos} pagos y ${nSinPago} sin pago`
      : `${eventos.length} movimientos`)
    : '';

  // ============ 1. ENCABEZADO LIMPIO: logo a color sin fondo ===============
  let y = 42;
  try { doc.image(LOGO, X0, y, { fit: [96, 70], align: 'center', valign: 'center' }); } catch { /* sin logo */ }
  const tx = X0 + 114;
  doc.fillColor(EC_MARINO).font('Helvetica-Bold').fontSize(19)
    .text('Estado de cuenta', tx, y + 8, { lineBreak: false });
  doc.font('Helvetica').fontSize(9.5).fillColor(EC_GRIS)
    .text('Crecimiento Futuro · Créditos financieros', tx, y + 34, { lineBreak: false });
  doc.fontSize(9).fillColor(EC_GRIS)
    .text('Resumen de tu crédito y tus pagos', tx, y + 48, { lineBreak: false });
  doc.fillColor(EC_GRIS).font('Helvetica-Bold').fontSize(7.5)
    .text('FOLIO', 0, y + 10, { width: X1, align: 'right', lineBreak: false });
  doc.fillColor(EC_MARINO).font('Helvetica-Bold').fontSize(11.5)
    .text(folio, 0, y + 20, { width: X1, align: 'right', lineBreak: false });
  doc.fillColor(EC_GRIS).font('Helvetica-Bold').fontSize(7.5)
    .text('PERIODO', 0, y + 42, { width: X1, align: 'right', lineBreak: false });
  doc.fillColor(EC_TEXTO).font('Helvetica').fontSize(9.5)
    .text(ecPeriodo(c.fecha_desembolso, fechaEmision), 0, y + 52, { width: X1, align: 'right', lineBreak: false });
  y += 84;
  hairline(y, EC_MARINO, 1.4);

  // ============ 2. DATOS DE LA CLIENTA =====================================
  y += 16;
  doc.fillColor(EC_GRIS).font('Helvetica-Bold').fontSize(8)
    .text('CLIENTE', X0, y, { lineBreak: false });
  doc.font('Helvetica').fontSize(9).fillColor(EC_GRIS)
    .text(`Emitido el ${ecEmision(fechaEmision)}`, 0, y, { width: X1, align: 'right', lineBreak: false });
  y += 13;
  // Nombre en vino; si es muy largo se reduce la letra hasta que quepa
  // en un solo renglón (nunca se parte sobre la línea de datos).
  let fsNombre = 15.5;
  doc.font('Helvetica-Bold').fontSize(fsNombre);
  while (fsNombre > 10 && doc.widthOfString(c.name) > ANCHO) { fsNombre -= 0.5; doc.fontSize(fsNombre); }
  doc.fillColor(EC_VINO)
    .text(c.name, X0, y, { width: ANCHO, lineBreak: false });
  y += 20;
  doc.font('Helvetica').fontSize(10).fillColor(EC_GRIS)
    .text(`No. de cliente ${c.id} · Crédito ${tipoMin} · ${diaPagoTxt} · Desembolso: ${fmtFechaCorta(c.fecha_desembolso)}`, X0, y, { width: ANCHO, lineBreak: false, ellipsis: true });
  y += 24;

  // ============ 3. SALDO PENDIENTE — AZUL MARINO (elemento principal) =======
  const hSaldo = 80;
  doc.roundedRect(X0, y, ANCHO, hSaldo, 8).fill(EC_MARINO);
  doc.fillColor(EC_MARINO_CLARO).font('Helvetica-Bold').fontSize(8.5)
    .text('SALDO PENDIENTE POR PAGAR', X0 + 22, y + 15, { lineBreak: false });
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(32)
    .text(fmtMoney(c.saldo_cents), X0 + 22, y + 28, { lineBreak: false });
  const avX = 322, avW = X1 - avX - 22;
  doc.fillColor(EC_MARINO_TEXTO).font('Helvetica').fontSize(9.5)
    .text(`Has pagado ${fmtMoney(totalPagado)} de ${fmtMoney(totalCredito)}`, avX, y + 17, { width: avW, lineBreak: false });
  doc.save();
  doc.roundedRect(avX, y + 36, avW, 5, 2.5).fill('#3d5578');
  doc.roundedRect(avX, y + 36, avW, 5, 2.5).clip();
  doc.rect(avX, y + 36, avW * pctPagado / 100, 5).fill('#ffffff');
  doc.restore();
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(10)
    .text(`${pctPagado}% de tu crédito ya está pagado`, avX, y + 50, { width: avW, lineBreak: false });
  y += hSaldo + 16;

  // ============ 4. RESUMEN DEL CRÉDITO (solo cifras, entre líneas) ==========
  const resumen = [
    ['Monto otorgado', fmtMoney(montoOtorgado)],
    [`Interés (${tasaTxt}%)`, fmtMoney(interesCents)],
    ['Total del crédito', fmtMoney(totalCredito)],
    [cuotaLabel, fmtMoney(c.cuota_cents)],
  ];
  const colW = ANCHO / 4;
  hairline(y);
  y += 10;
  resumen.forEach((r, i) => {
    const cx = X0 + i * colW;
    doc.fillColor(EC_GRIS).font('Helvetica').fontSize(8.8)
      .text(r[0], cx, y, { width: colW - 8, lineBreak: false });
    doc.fillColor(EC_MARINO).font('Helvetica-Bold').fontSize(12.5)
      .text(r[1], cx, y + 12, { width: colW - 8, lineBreak: false });
  });
  y += 29;
  hairline(y);
  y += 18;

  // ============ 5. AVISO: atraso (vino) o próximo pago / término ============
  if (conAtraso) {
    doc.save().rect(X0, y, 3, 34).fill(EC_VINO).restore();
    doc.fillColor(EC_VINO).font('Helvetica-Bold').fontSize(10.5)
      .text('Tu crédito tiene un atraso', X0 + 14, y, { lineBreak: false });
    doc.font('Helvetica').fontSize(10).fillColor(EC_TEXTO)
      .text(`Debes ${fmtMoney(atrasoPesosCents)} de cuotas vencidas. Ponte al día cuanto antes para que el atraso no siga creciendo.`,
        X0 + 14, y + 15, { width: ANCHO - 14, lineBreak: false });
    y += 46;
  } else if (terminado) {
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(EC_MARINO)
      .text(c.termino_motivo === 'condonacion' ? 'Crédito condonado' : 'Crédito terminado', X0, y, { lineBreak: false });
    doc.font('Helvetica').fontSize(10).fillColor(EC_TEXTO)
      .text(`Tu crédito quedó cerrado el ${fmtFechaLarga(c.termino_day_key)}.`, X0, y + 15, { width: ANCHO, lineBreak: false });
    y += 46;
  } else {
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(EC_MARINO)
      .text('Estás al corriente', X0, y, { lineBreak: false });
    doc.font('Helvetica').fontSize(10).fillColor(EC_TEXTO)
      .text(proximoPago
        ? `Tu próximo pago es el ${fmtFechaLarga(proximoPago)} por ${fmtMoney(c.cuota_cents)}.`
        : 'Vas al corriente con los pagos de tu crédito.',
      X0, y + 15, { width: ANCHO, lineBreak: false });
    y += 46;
  }

  // ============ 6. HISTORIAL (líneas finas, sin encabezado pesado) ==========
  const cN = X0 + 2, cF = X0 + 44, cC = X0 + 142, cM = X0 + 318, cS = X0 + 424;
  const tituloHistorial = (continuacion) => {
    doc.fillColor(EC_VINO).font('Helvetica-Bold').fontSize(12.5)
      .text('Historial de movimientos', X0, y, { lineBreak: false });
    if (!continuacion && conteoTxt) {
      doc.fillColor(EC_GRIS).font('Helvetica').fontSize(9)
        .text(conteoTxt, 0, y + 3, { width: X1, align: 'right', lineBreak: false });
    }
    y += 20;
    doc.fillColor(EC_GRIS).font('Helvetica-Bold').fontSize(7.8);
    doc.text('N°', cN, y, { lineBreak: false });
    doc.text('FECHA', cF, y, { lineBreak: false });
    doc.text('CONCEPTO', cC, y, { lineBreak: false });
    doc.text('CANTIDAD', cM, y, { width: 90, align: 'right', lineBreak: false });
    doc.text('SITUACIÓN', cS, y, { lineBreak: false });
    y += 10;
    hairline(y, '#c3cad3', 0.9);
  };
  const nuevaPagina = (continuarHistorial) => {
    doc.addPage();
    y = 54;
    if (continuarHistorial) tituloHistorial(true);
  };
  tituloHistorial(false);
  if (!eventos.length) {
    y += 6;
    doc.font('Helvetica').fontSize(10).fillColor(EC_GRIS)
      .text('Sin pagos ni marcas registrados en la aplicación.', X0, y, { lineBreak: false });
    y += 14;
  }
  eventos.forEach((ev, idx) => {
    const altoFila = ev.descripcion ? 30 : 17;
    if (y + altoFila > LIMITE) nuevaPagina(true);
    const esPago = ev.monto !== null && ev.monto > 0;
    y += 5;
    doc.font('Helvetica').fontSize(9.8).fillColor(EC_GRIS)
      .text(String(idx + 1).padStart(2, '0'), cN, y, { lineBreak: false });
    doc.fillColor(EC_TEXTO).text(ecFechaMesCorto(ev.fecha), cF, y, { lineBreak: false });
    doc.text(ev.concepto, cC, y, { width: cM - cC - 10, lineBreak: false, ellipsis: true });
    doc.font(esPago || ev.monto !== null ? 'Helvetica-Bold' : 'Helvetica').fillColor(ev.monto !== null ? EC_TEXTO : EC_GRIS)
      .text(ev.monto !== null ? (ev.monto < 0 ? '−' + fmtMoney(-ev.monto) : fmtMoney(ev.monto)) : '—', cM, y, { width: 90, align: 'right', lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(9.8).fillColor(ev.color)
      .text(ev.situacion, cS, y, { lineBreak: false });
    y += 12;
    hairline(y, EC_LINEA_SUAVE, 0.6);
    if (ev.descripcion) {
      doc.font('Helvetica-Oblique').fontSize(8.8).fillColor(EC_GRIS)
        .text(`${ev.notaLabel || 'Nota'}: ${ev.descripcion}`, cC, y + 3, { width: cS - cC - 8, lineBreak: false, ellipsis: true });
      y += 13;
    }
  });
  y += 8;
  doc.fillColor(EC_GRIS).font('Helvetica').fontSize(10)
    .text('Total pagado en el periodo:', 0, y, { width: X1 - 100, align: 'right', lineBreak: false });
  doc.fillColor(EC_VINO).font('Helvetica-Bold').fontSize(11.5)
    .text(fmtMoney(totalPagado), 0, y - 1, { width: X1, align: 'right', lineBreak: false });
  y += 26;

  // ============ 7. CIERRE SENCILLO: «Tu siguiente paso» + espacio del QR ====
  if (y + 96 > LIMITE) nuevaPagina(false);
  hairline(y);
  y += 14;
  // Espacio del QR (52×52) como en la maqueta, VACÍO: ver la nota al
  // inicio de esta función. El texto arranca donde arrancaría con el QR.
  const txtX = X0 + 52 + 16;
  doc.fillColor(EC_VINO).font('Helvetica-Bold').fontSize(12)
    .text('Tu siguiente paso', txtX, y + 2, { lineBreak: false });
  const textoCierre = conAtraso
    ? `Acude con tu asesor y acuerda cómo cubrir tu atraso de ${fmtMoney(atrasoPesosCents)}. Ponerte al corriente mantiene tu buen historial y tu opción de renovar tu crédito al terminarlo.`
    : terminado
      ? 'Gracias por haber formado parte de Crecimiento Futuro. Si quieres un nuevo crédito, acude con tu asesor.'
      : `Sigue pagando puntualmente tu cuota de ${fmtMoney(c.cuota_cents)}${proximoPago ? `; tu próximo pago es el ${fmtFechaLarga(proximoPago)}` : ''}. Mantener tu buen historial te da la opción de renovar tu crédito al terminarlo.`;
  doc.fillColor(EC_TEXTO).font('Helvetica').fontSize(10)
    .text(textoCierre, txtX, y + 18, { width: X1 - txtX, lineGap: 2.5 });
  y += 66;

  // ============ 8. NOTA LEGAL ===============================================
  if (y + 26 > H - 48) nuevaPagina(false);
  doc.font('Helvetica').fontSize(8.2).fillColor(EC_GRIS)
    .text('Este estado de cuenta es solo informativo y no sustituye tus recibos de pago. Si encuentras alguna diferencia, acude con tu asesor y presenta tus recibos: prevalece el registro oficial de CRECIMIENTO FUTURO.',
      X0, y, { width: ANCHO });

  // ============ 9. PIE SIMPLE (sin banda) ===================================
  const rango = doc.bufferedPageRange();
  for (let i = rango.start; i < rango.start + rango.count; i++) {
    doc.switchToPage(i);
    doc.save();
    doc.page.margins.bottom = 0;
    doc.moveTo(X0, H - 44).lineTo(X1, H - 44).strokeColor(EC_LINEA).lineWidth(0.8).stroke();
    doc.fillColor(EC_MARINO).font('Helvetica-Bold').fontSize(8.5)
      .text('CRECIMIENTO FUTURO', X0, H - 34, { width: 300, lineBreak: false });
    doc.fillColor(EC_GRIS).font('Helvetica').fontSize(8.5)
      .text(`Folio ${folio} · Página ${i - rango.start + 1} de ${rango.count}`, 0, H - 34, { width: X1, align: 'right', lineBreak: false });
    doc.restore();
  }
  return toBuffer(doc);
}


// ---------------- Lista de cobranza imprimible ----------------
// La hoja de la cartera como las listas originales: una fila por cliente
// activo al inicio del día, en carta horizontal, ordenada por pagos por
// cobrar. La fila de TOTALES (saldo y cuota de toda la cartera) solo se
// incluye cuando la pide la cuenta maestra (esAdmin): los asesores no ven
// el saldo total de la cartera. El saldo y la cuota de cada cliente sí van.
function listaPDF({ portfolioName, dayKey, diaCobranza, clientes, esAdmin }) {
  const doc = new PDFDocument({ size: 'LETTER', layout: 'landscape', margin: 40 });
  header(doc, 'Lista de cobranza');
  const X = { n: 40, cliente: 68, fecha: 398, pagos: 498, saldo: 572, cuota: 666 };
  const W = { cliente: 322, fecha: 92, pagos: 70, saldo: 90, cuota: 86 };
  const derecha = doc.page.width - 40;
  function encabezados(y) {
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(NAVY);
    doc.text('#', X.n, y, { width: 24 });
    doc.text('Cliente', X.cliente, y, { width: W.cliente });
    doc.text('Fecha de desembolso', X.fecha, y, { width: W.fecha });
    doc.text('Pagos por cobrar', X.pagos, y, { width: W.pagos, align: 'right' });
    doc.text('Saldo por pagar', X.saldo, y, { width: W.saldo, align: 'right' });
    doc.text('Pago', X.cuota, y, { width: W.cuota, align: 'right' });
    doc.moveTo(40, y + 15).lineTo(derecha, y + 15).strokeColor(NAVY2).lineWidth(1).stroke();
    doc.fillColor('#111');
    return y + 21;
  }
  doc.font('Helvetica-Bold').fontSize(14).text(`Cartera: ${portfolioName}`);
  doc.font('Helvetica').fontSize(12).fillColor(GRAY)
    .text(`Cobranza: ${diaCobranza} · ${fmtFechaLarga(dayKey)} · ${clientes.length} clientes a visitar hoy`);
  doc.fillColor('#111');
  let y = encabezados(doc.y + 8);
  let totalSaldo = 0;
  let totalCuota = 0;
  clientes.forEach((c, i) => {
    if (y > doc.page.height - 64) {
      doc.addPage();
      doc.font('Helvetica-Bold').fontSize(11).fillColor(NAVY)
        .text(`Lista de cobranza — ${portfolioName} (continuación)`, 40, 40);
      doc.fillColor('#111');
      y = encabezados(62);
    }
    totalSaldo += c.saldo_cents;
    totalCuota += c.cuota_cents;
    doc.font('Helvetica').fontSize(10.5);
    doc.text(String(i + 1), X.n, y, { width: 24 });
    doc.text(`${c.name} (${etiquetaCredito(c)})`, X.cliente, y, { width: W.cliente, lineBreak: false, ellipsis: true });
    doc.text(fmtFechaCorta(c.fecha_desembolso), X.fecha, y, { width: W.fecha });
    doc.text(fmtCuotas(c.cuotas_restantes), X.pagos, y, { width: W.pagos, align: 'right' });
    doc.text(fmtMoney(c.saldo_cents), X.saldo, y, { width: W.saldo, align: 'right' });
    doc.text(fmtMoney(c.cuota_cents), X.cuota, y, { width: W.cuota, align: 'right' });
    y += 16;
  });
  if (!clientes.length) nota(doc, 'Sin clientes activos en esta cartera.');
  if (esAdmin && clientes.length) {
    doc.moveTo(40, y + 2).lineTo(derecha, y + 2).strokeColor(NAVY2).lineWidth(1).stroke();
    doc.font('Helvetica-Bold').fontSize(11);
    doc.text('TOTAL', X.cliente, y + 8, { width: W.cliente });
    doc.text(fmtMoney(totalSaldo), X.saldo, y + 8, { width: W.saldo, align: 'right' });
    doc.text(fmtMoney(totalCuota), X.cuota, y + 8, { width: W.cuota, align: 'right' });
  }
  return toBuffer(doc);
}

module.exports = { reciboPDF, cortePDF, desembolsosPDF, resumenPDF, estadoPDF, listaPDF };
