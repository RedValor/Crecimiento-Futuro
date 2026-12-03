'use strict';
// Importa UNA SOLA VEZ la cartera de Luis Nicida desde
// import-luis.json (extraído de cartera_Luis.xlsx; ver
// importacion/extraer_luis.py). Si la cartera ya tiene clientes,
// no hace nada: es seguro correrlo en cada arranque.
//
// Qué importa por cliente (68 en total):
// - 67 de la hoja: 56 Semanal (8 pagos) y 11 créditos 2x15 (15
//   pagos, desde Diego Alcala Mcgregor Hernandez, con sus dos días
//   de la hoja: «Lunes / Viernes» u «Lunes / Jueves»). De los
//   Semanal, 7 traen TASA PREFERENCIAL del 44% confirmada por
//   Víctor (factor 1.44 en vez de 1.52): el factor de CADA crédito
//   viaja en el JSON y se guarda por crédito (clients.factor y
//   disbursements.factor), como su tipo, para que su atraso y su
//   capital se calculen con SU tasa.
// - Alicia Vidaña Magaña: crédito nuevo autorizado por Víctor el
//   2026-12-03, NO viene en el Excel (Diario, $3,000, desembolso
//   2026-12-02, saldo $4,125, 25 pagos de $165, sin pagos).
// - Yuli Hanel Luria Cruz (saldo $0 en la hoja) NO se importa:
//   instrucción expresa de Víctor el 2026-12-03.
// - La persona y el cliente con el SALDO EXACTO de la hoja y los
//   PAGOS FALTANTES tal cual, incluidos los fraccionarios por
//   pagos parciales: el saldo NO se reconstruye como pagos enteros
//   × cuota. (Norma Bautista Melendez: sus pagos suman $100 más
//   que total − saldo; se importa con su saldo exacto de $950.)
// - Su desembolso original (fecha y monto de la hoja), con el
//   saldo total del crédito = monto × factor DE ESE crédito.
// - El historial semanal de pagos (columnas SEMANA 1..21 con las
//   fechas de la fila inmediata abajo de cada cliente, como
//   instruyó Víctor) como pagos ya aplicados (applied = 1, sin
//   saldo_antes: son historial, no se pueden quitar desde la app).
// - Las semanas con 0 como marcas «No dio pago».
// - Sin teléfono ni dirección: el Excel no los trae y no se inventan.
const fs = require('fs');
const path = require('path');
const db = require('./src/db');
const { TIPOS_CREDITO } = require('./src/util');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'import-luis.json'), 'utf8'));
const cents = n => Math.round(Number(n) * 100);

const portfolio = db.prepare('SELECT * FROM portfolios WHERE name = ?').get(data.cartera);
if (!portfolio) {
  console.log(`Import Luis: no existe la cartera «${data.cartera}»; corre primero el seed. No se importó nada.`);
  process.exit(0);
}
const existentes = db.prepare('SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?').get(portfolio.id).n;
if (existentes > 0) {
  console.log(`Import Luis: la cartera ya tiene ${existentes} clientes; no se vuelve a importar.`);
  process.exit(0);
}

db.tx(() => {
  const insPersona = db.prepare(`INSERT INTO personas (nombre, phone, direccion, referencia_nombre, referencia_telefono, foto, created_at)
                                 VALUES (?, NULL, NULL, NULL, NULL, NULL, ?)`);
  const insCliente = db.prepare(`INSERT INTO clients (portfolio_id, name, phone, direccion, referencia_nombre, referencia_telefono, foto, persona_id, fecha_desembolso, cuotas_restantes, saldo_cents, cuota_cents, monto_otorgado_cents, created_at, tipo_credito, dia_pago, dia_pago2, total_pagos, factor)
                                 VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insDesembolso = db.prepare(`INSERT INTO disbursements (client_id, portfolio_id, day_key, monto_cents, saldo_cents, cuota_cents, cuotas, fecha_desembolso, prev_cuota_cents, prev_saldo_cents, created_at, tipo_credito, dia_pago, dia_pago2, factor)
                                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, datetime('now'), ?, ?, ?, ?)`);
  const insPago = db.prepare(`INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo)
                              VALUES (?, ?, ?, ?, 1, 'efectivo')`);
  const insNoPago = db.prepare(`INSERT OR IGNORE INTO no_payments (client_id, portfolio_id, day_key, reason)
                                VALUES (?, ?, ?, 'sin_pago')`);
  for (const c of data.clientes) {
    const persona = insPersona.run(c.nombre, c.fechaDesembolso);
    const saldoCents = cents(c.saldo);
    const cuotaCents = cents(c.cuota);
    const montoCents = cents(c.montoOtorgado);
    const factor = c.factor || TIPOS_CREDITO[c.tipoCredito].factor;
    const cli = insCliente.run(portfolio.id, c.nombre, Number(persona.lastInsertRowid),
      c.fechaDesembolso, c.pagosFaltantes, saldoCents, cuotaCents, montoCents, c.fechaDesembolso,
      c.tipoCredito, c.diaPago, c.diaPago2, c.totalPagos, factor);
    const clientId = Number(cli.lastInsertRowid);
    insDesembolso.run(clientId, portfolio.id, c.fechaDesembolso, montoCents,
      Math.round(montoCents * factor), cuotaCents, c.totalPagos,
      c.fechaDesembolso, c.tipoCredito, c.diaPago, c.diaPago2, factor);
    for (const p of c.pagos) insPago.run(clientId, portfolio.id, p.fecha, cents(p.monto));
    for (const f of c.noPagos) insNoPago.run(clientId, portfolio.id, f);
  }
});

// Conciliación contra los totales verificados (hoja sin Yuli + el
// extra autorizado: 68 clientes, $316,000 desembolsados, $299,945
// de saldo).
const q = (sql, ...a) => db.prepare(sql).get(...a);
const n = q('SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?', portfolio.id).n;
const saldo = q('SELECT COALESCE(SUM(saldo_cents),0) AS s FROM clients WHERE portfolio_id = ?', portfolio.id).s;
const desembolsado = q('SELECT COALESCE(SUM(monto_otorgado_cents),0) AS s FROM clients WHERE portfolio_id = ?', portfolio.id).s;
const pagado = q('SELECT COALESCE(SUM(amount_cents),0) AS s FROM payments WHERE portfolio_id = ?', portfolio.id).s;
const e = data.esperado;
const ok = n === e.clientes && saldo === cents(e.saldo) && desembolsado === cents(e.desembolsado) && pagado === cents(e.pagadoHistorico);
console.log(`Import Luis: ${n} clientes, saldo $${(saldo / 100).toLocaleString('es-MX')}, ` +
  `desembolsado $${(desembolsado / 100).toLocaleString('es-MX')}, historial pagado $${(pagado / 100).toLocaleString('es-MX')} — ` +
  (ok ? 'CONCILIA con la hoja ✔' : 'NO CONCILIA contra los totales esperados ✘'));
if (!ok) process.exitCode = 1;
