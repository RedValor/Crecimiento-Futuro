'use strict';
const path = require('path');
const PDFDocument = require('pdfkit');
const { fmtMoney, fmtCuotas, fmtFechaCorta, fmtFechaLarga, fmtFechaHora, tipoDe, totalPagosDe, etiquetaCredito, fmtAtrasoPesos, nivelAtraso, metodoPagoTexto } = require('./util');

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
// Lema de la empresa al pie del documento (recibo y estado de cuenta).
function pie(doc) {
  doc.font('Helvetica-Bold').fontSize(12.5).fillColor(NAVY)
    .text('Trabajando juntos', 48, doc.page.height - 64, { width: doc.page.width - 96, align: 'center' });
  doc.fillColor('#111');
}

// ---------------- Recibo de pago (sin cartera) ----------------
function reciboPDF({ clientName, fechaPago, montoCents, pagosLleva, pagosRestan, metodo }) {
  const doc = makeDoc();
  header(doc, 'Recibo de pago');
  doc.font('Helvetica').fontSize(12).fillColor(GRAY).text('Nombre');
  doc.font('Helvetica-Bold').fontSize(16).fillColor('#111').text(clientName);
  doc.moveDown(0.8);
  doc.font('Helvetica').fontSize(12).fillColor(GRAY).text('Fecha del pago');
  doc.font('Helvetica-Bold').fontSize(14).fillColor('#111').text(fmtFechaLarga(fechaPago));
  doc.moveDown(0.8);
  doc.font('Helvetica').fontSize(12).fillColor(GRAY).text('Monto del pago');
  doc.font('Helvetica-Bold').fontSize(26).fillColor(NAVY).text(fmtMoney(montoCents));
  doc.fillColor('#111');
  doc.moveDown(0.8);
  fila(doc, 'Pagos que lleva', String(pagosLleva));
  fila(doc, 'Pagos que le restan', fmtCuotas(pagosRestan));
  // «metodo» llega ya como texto desde la ruta del recibo (incluye
  // «Efectivo y transferencia» si el registro del día fusionó capturas
  // de ambos métodos); las claves crudas se traducen por compatibilidad.
  fila(doc, 'Forma de pago', metodo === 'transferencia' ? 'Transferencia' : metodo === 'efectivo' ? 'Efectivo' : (metodo || 'Efectivo'));
  doc.moveDown(1.2);
  doc.font('Helvetica-Bold').fontSize(14).fillColor(NAVY).text('¡Muchas gracias por su pago!', 48, doc.y);
  doc.moveDown(0.3);
  nota(doc, 'Este recibo confirma el pago registrado en Crecimiento Futuro.');
  pie(doc);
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
// PDF para el cliente: logo y colores de Crecimiento Futuro, gráfica de avance del
// crédito, cuánto resta, el historial de días de pago y de no pago, y un
// semáforo de comportamiento de pago. Las etiquetas del semáforo son
// «Buen cliente», «En observación» y «Requiere atención» (nunca «malo»),
// según el ATRASO ACUMULADO del cliente (regla de Crecimiento Futuro),
// igual que el semáforo de las tarjetas en la aplicación.
function semaforoEstado(atraso, cuotaCents) {
  const nivel = nivelAtraso(atraso || 0);
  if (nivel === 0) return { color: '#2e7d32', label: 'Buen cliente', detalle: 'Al corriente en sus pagos.' };
  // El atraso se presenta en pesos (atraso × cuota), no en pagos
  // fraccionarios (Víctor, 2026-12-03), igual que en la aplicación.
  if (nivel === 1) return { color: '#e6a700', label: 'En observación', detalle: `${fmtAtrasoPesos(atraso, cuotaCents)} de atraso acumulado.` };
  return { color: '#c62828', label: 'Requiere atención', detalle: `${fmtAtrasoPesos(atraso, cuotaCents)} de atraso acumulado.` };
}
function estadoPDF({ c, portfolio, pagos, marcas, desembolsos, condonaciones = [], adelantos = [], totalPagado, totalCondonado = 0, atrasoActual, fechaEmision }) {
  const doc = makeDoc();
  const ancho = doc.page.width - 96;
  header(doc, 'Estado de cuenta');
  doc.font('Helvetica').fontSize(12).fillColor(GRAY).text('Cliente');
  doc.font('Helvetica-Bold').fontSize(16).fillColor('#111').text(c.name);
  doc.font('Helvetica').fontSize(11).fillColor(GRAY)
    .text(`Cartera: ${portfolio.name} · Fecha de desembolso: ${fmtFechaCorta(c.fecha_desembolso)} · Emitido el ${fmtFechaLarga(fechaEmision)}`);
  doc.fillColor('#111');

  // Semáforo del cliente
  const sem = semaforoEstado(atrasoActual || 0, c.cuota_cents);
  const ySem = doc.y + 10;
  doc.save();
  doc.roundedRect(48, ySem, ancho, 46).fill('#f2f6fb');
  doc.circle(76, ySem + 23, 11).fill(sem.color);
  doc.fillColor('#111').font('Helvetica-Bold').fontSize(12.5).text(sem.label, 98, ySem + 9);
  doc.font('Helvetica').fontSize(10.5).fillColor(GRAY).text(sem.detalle, 98, ySem + 27);
  doc.restore();
  doc.y = ySem + 56;
  doc.fillColor('#111');

  // Resumen del crédito (el total incluye lo condonado: fue deuda real
  // aunque ese dinero no se pagó ni entró a la caja).
  const totalCredito = totalPagado + totalCondonado + c.saldo_cents;
  doc.x = 48;
  seccion(doc, 'Resumen del crédito');
  fila(doc, 'Total del crédito', fmtMoney(totalCredito));
  fila(doc, 'Total pagado', fmtMoney(totalPagado));
  if (totalCondonado) fila(doc, 'Deuda condonada', fmtMoney(totalCondonado));
  fila(doc, 'Tipo de crédito', etiquetaCredito(c));
  fila(doc, 'Pago', fmtMoney(c.cuota_cents));
  fila(doc, 'Pagos que le restan', fmtCuotas(c.cuotas_restantes));
  if (c.termino_day_key) fila(doc, c.termino_motivo === 'condonacion' ? 'Crédito condonado' : 'Crédito terminado', fmtFechaCorta(c.termino_day_key));
  doc.moveDown(0.2);
  doc.font('Helvetica-Bold').fontSize(15).fillColor(NAVY)
    .text(`Cuánto resta: ${fmtMoney(c.saldo_cents)}`, 48, doc.y);
  doc.fillColor('#111');

  // Gráfica de avance: un bloque por pago del crédito (25, 8 o 15
  // según su tipo) y barra de dinero.
  doc.x = 48;
  seccion(doc, 'Avance del crédito');
  const pct = totalCredito > 0 ? (totalPagado / totalCredito) * 100 : 0;
  const totalBloques = totalPagosDe(c);
  const progreso = Math.max(0, Math.min(totalBloques, totalBloques - (Number(c.cuotas_restantes) || 0)));
  const gap = 4;
  const bw = (ancho - gap * (totalBloques - 1)) / totalBloques;
  const bh = 24;
  let y = doc.y + 2;
  for (let i = 0; i < totalBloques; i++) {
    const x = 48 + i * (bw + gap);
    const frac = Math.max(0, Math.min(1, progreso - i));
    doc.save();
    doc.roundedRect(x, y, bw, bh, 4).fill('#e3eaf3');
    if (frac > 0) {
      doc.roundedRect(x, y, bw, bh, 4).clip();
      doc.rect(x, y, bw * frac, bh).fill(NAVY2);
    }
    doc.restore();
    doc.roundedRect(x, y, bw, bh, 4).lineWidth(1).strokeColor('#b9c9dd').stroke();
    if (totalBloques <= 15) doc.font('Helvetica').fontSize(8.5).fillColor(GRAY).text(String(i + 1), x, y + bh + 3, { width: bw, align: 'center' });
  }
  y += bh + 18;
  const bh2 = 18;
  doc.save();
  doc.roundedRect(48, y, ancho, bh2, 5).fill('#e3eaf3');
  if (pct > 0) {
    doc.roundedRect(48, y, ancho, bh2, 5).clip();
    doc.rect(48, y, ancho * (pct / 100), bh2).fill('#2e7d32');
  }
  doc.restore();
  doc.font('Helvetica-Bold').fontSize(12).fillColor(NAVY)
    .text(`${pct.toFixed(0)}% pagado`, 48, y + bh2 + 6, { width: ancho, align: 'center' });
  doc.font('Helvetica').fontSize(10.5).fillColor('#111')
    .text(`Pagado: ${fmtMoney(totalPagado)}`, 48, y + bh2 + 24, { width: ancho / 2 });
  doc.text(`Resta: ${fmtMoney(c.saldo_cents)}`, 48 + ancho / 2, y + bh2 + 24, { width: ancho / 2, align: 'right' });
  doc.y = y + bh2 + 42;

  // Historial: días de pago y días de no pago, en orden de fecha.
  doc.x = 48;
  seccion(doc, 'Historial de pagos y no pagos');
  const eventos = [];
  for (const p of pagos) eventos.push({ fecha: p.day_key, concepto: `Pago · ${metodoPagoTexto(p)}`, monto: p.amount_cents, orden: 0, descripcion: p.descripcion || null });
  for (const m of marcas) {
    eventos.push({ fecha: m.day_key, concepto: m.reason === 'sin_pago' ? 'No dio pago' : 'Desembolsó de nuevo', monto: null, orden: 1 });
  }
  for (const cd of condonaciones) {
    eventos.push({ fecha: cd.day_key, concepto: 'Deuda condonada', monto: -cd.amount_cents, orden: 2, descripcion: cd.descripcion || null, notaLabel: 'Motivo' });
  }
  for (const a of adelantos) {
    // El adelanto es una nota de control sin dinero: un solo evento, el
    // día del registro, que es el mismo día en que el cliente quedó
    // cubierto. Nunca lleva monto ni mueve el saldo.
    eventos.push({ fecha: a.day_key, concepto: 'Cubierto por adelanto — hoy no le toca pagar', monto: null, orden: 3, naranja: true, descripcion: a.descripcion || null, notaLabel: 'Nota' });
  }
  eventos.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : a.orden - b.orden));
  if (!eventos.length) nota(doc, 'Sin pagos ni marcas registrados en la aplicación.');
  for (const ev of eventos) {
    if (doc.y > doc.page.height - 90) doc.addPage();
    const yFila = doc.y;
    const esNoPago = ev.concepto === 'No dio pago';
    const colorEv = ev.naranja ? NARANJA : esNoPago ? '#c62828' : '#111';
    doc.font('Helvetica').fontSize(11).fillColor(colorEv)
      .text(`${fmtFechaCorta(ev.fecha)} · ${ev.concepto}`, 48, yFila, { width: ancho - 130 });
    doc.font('Helvetica-Bold').fillColor(colorEv)
      .text(ev.monto !== null ? (ev.monto < 0 ? '−' + fmtMoney(-ev.monto) : fmtMoney(ev.monto)) : '—', doc.page.width - 168, yFila, { width: 120, align: 'right' });
    doc.y = yFila + 17;
    if (ev.descripcion) {
      // Nota interna del asesor junto al pago («pagó la mitad…») o el
      // motivo junto a la condonación.
      if (doc.y > doc.page.height - 90) doc.addPage();
      doc.font('Helvetica-Oblique').fontSize(10).fillColor('#555')
        .text(`${ev.notaLabel || 'Nota'}: ${ev.descripcion}`, 48, doc.y, { width: ancho - 130 });
      doc.y += 14;
      doc.fillColor('#111');
    }
  }
  doc.fillColor('#111');
  if (eventos.length) fila(doc, 'Total pagado', fmtMoney(totalPagado));

  if (desembolsos.length) {
    doc.x = 48;
    seccion(doc, 'Desembolsos');
    for (const d of desembolsos) {
      if (doc.y > doc.page.height - 90) doc.addPage();
      doc.font('Helvetica').fontSize(11)
        .text(`${fmtFechaCorta(d.fecha_desembolso)} — monto entregado ${fmtMoney(d.monto_cents)} · nuevo saldo ${fmtMoney(d.saldo_cents)} · ${fmtCuotas(d.cuotas)} pagos de ${fmtMoney(d.cuota_cents)}`);
      doc.moveDown(0.3);
    }
  }
  doc.moveDown(1);
  nota(doc, 'Este estado de cuenta muestra los pagos y las marcas registrados en la aplicación de Crecimiento Futuro.');
  pie(doc);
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
