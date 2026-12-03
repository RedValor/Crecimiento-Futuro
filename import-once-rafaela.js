'use strict';
// Importa UNA SOLA VEZ la cartera de Rafaela Ficachi desde
// import-rafaela.json (extraído de cartera_Rafaela_Ficachi.xlsx; ver
// importacion/extraer_rafaela.py). Si la cartera ya tiene clientes,
// no hace nada: es seguro correrlo en cada arranque.
//
// Qué importa por cliente:
// - 60 Semanal (8 pagos, 52%) con su día de pago de la hoja, y 2
//   créditos 2x15 (15 pagos, 57.5%; Erick e Irving, lunes y viernes).
// - La persona y el cliente con el SALDO EXACTO de la hoja («MONTO +
//   INTERES») y los PAGOS FALTANTES tal cual, incluidos los
//   fraccionarios por pagos parciales: el saldo NO se reconstruye
//   como pagos enteros × cuota. (Irving traía '#VALUE!' en la hoja:
//   sus faltantes son saldo ÷ cuota = 8, calculado en el extractor.)
// - Su desembolso original (fecha y monto de la hoja), con el saldo
//   total del crédito = monto × factor de su tipo.
// - El historial semanal de pagos (columnas SEMANA 1..20 con las
//   fechas de la fila inmediata abajo de cada cliente, como instruyó
//   Víctor) como pagos ya aplicados (applied = 1, sin saldo_antes:
//   son historial, no se pueden quitar desde la app).
// - Las semanas con 0 como marcas «No dio pago».
// - Alvaro Alor: crédito nuevo autorizado por Víctor el 2026-12-03,
//   NO viene en el Excel (Semanal viernes, $10,000, desembolso
//   2026-12-02, saldo $15,200, 8 pagos de $1,900, sin pagos).
// - Sin teléfono ni dirección: el Excel no los trae y no se inventan.
const fs = require('fs');
const path = require('path');
const db = require('./src/db');
const { TIPOS_CREDITO } = require('./src/util');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'import-rafaela.json'), 'utf8'));
const cents = n => Math.round(Number(n) * 100);

const portfolio = db.prepare('SELECT * FROM portfolios WHERE name = ?').get(data.cartera);
if (!portfolio) {
  console.log(`Import Rafaela: no existe la cartera «${data.cartera}»; corre primero el seed. No se importó nada.`);
  process.exit(0);
}
const existentes = db.prepare('SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?').get(portfolio.id).n;
if (existentes > 0) {
  console.log(`Import Rafaela: la cartera ya tiene ${existentes} clientes; no se vuelve a importar.`);
  process.exit(0);
}

db.tx(() => {
  const insPersona = db.prepare(`INSERT INTO personas (nombre, phone, direccion, referencia_nombre, referencia_telefono, foto, created_at)
                                 VALUES (?, NULL, NULL, NULL, NULL, NULL, ?)`);
  const insCliente = db.prepare(`INSERT INTO clients (portfolio_id, name, phone, direccion, referencia_nombre, referencia_telefono, foto, persona_id, fecha_desembolso, cuotas_restantes, saldo_cents, cuota_cents, monto_otorgado_cents, created_at, tipo_credito, dia_pago, dia_pago2, total_pagos)
                                 VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insDesembolso = db.prepare(`INSERT INTO disbursements (client_id, portfolio_id, day_key, monto_cents, saldo_cents, cuota_cents, cuotas, fecha_desembolso, prev_cuota_cents, prev_saldo_cents, created_at, tipo_credito, dia_pago, dia_pago2)
                                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, datetime('now'), ?, ?, ?)`);
  const insPago = db.prepare(`INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo)
                              VALUES (?, ?, ?, ?, 1, 'efectivo')`);
  const insNoPago = db.prepare(`INSERT OR IGNORE INTO no_payments (client_id, portfolio_id, day_key, reason)
                                VALUES (?, ?, ?, 'sin_pago')`);
  for (const c of data.clientes) {
    const persona = insPersona.run(c.nombre, c.fechaDesembolso);
    const saldoCents = cents(c.saldo);
    const cuotaCents = cents(c.cuota);
    const montoCents = cents(c.montoOtorgado);
    const cli = insCliente.run(portfolio.id, c.nombre, Number(persona.lastInsertRowid),
      c.fechaDesembolso, c.pagosFaltantes, saldoCents, cuotaCents, montoCents, c.fechaDesembolso,
      c.tipoCredito, c.diaPago, c.diaPago2, c.totalPagos);
    const clientId = Number(cli.lastInsertRowid);
    insDesembolso.run(clientId, portfolio.id, c.fechaDesembolso, montoCents,
      Math.round(montoCents * TIPOS_CREDITO[c.tipoCredito].factor), cuotaCents, c.totalPagos,
      c.fechaDesembolso, c.tipoCredito, c.diaPago, c.diaPago2);
    for (const p of c.pagos) insPago.run(clientId, portfolio.id, p.fecha, cents(p.monto));
    for (const f of c.noPagos) insNoPago.run(clientId, portfolio.id, f);
  }
});

// Conciliación contra los totales verificados de la hoja + el extra
// autorizado (63 clientes, $316,000 desembolsados, $260,185 de saldo).
const q = (sql, ...a) => db.prepare(sql).get(...a);
const n = q('SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?', portfolio.id).n;
const saldo = q('SELECT COALESCE(SUM(saldo_cents),0) AS s FROM clients WHERE portfolio_id = ?', portfolio.id).s;
const desembolsado = q('SELECT COALESCE(SUM(monto_otorgado_cents),0) AS s FROM clients WHERE portfolio_id = ?', portfolio.id).s;
const pagado = q('SELECT COALESCE(SUM(amount_cents),0) AS s FROM payments WHERE portfolio_id = ?', portfolio.id).s;
const e = data.esperado;
const ok = n === e.clientes && saldo === cents(e.saldo) && desembolsado === cents(e.desembolsado) && pagado === cents(e.pagadoHistorico);
console.log(`Import Rafaela: ${n} clientes, saldo $${(saldo / 100).toLocaleString('es-MX')}, ` +
  `desembolsado $${(desembolsado / 100).toLocaleString('es-MX')}, historial pagado $${(pagado / 100).toLocaleString('es-MX')} — ` +
  (ok ? 'CONCILIA con la hoja ✔' : 'NO CONCILIA contra los totales esperados ✘'));
if (!ok) process.exitCode = 1;
