'use strict';
// Importa UNA SOLA VEZ la cartera de Nathanael Candelario desde
// import-nathanael.json (extraído de cartera_nata.xlsx; ver
// importacion/extraer_cartera.py). Si la cartera ya tiene clientes,
// no hace nada: es seguro correrlo en cada arranque.
//
// Qué importa por cliente (todos Diario, 25 pagos, 37.5%):
// - La persona y el cliente con el SALDO EXACTO de la hoja («MONTO CON
//   INTERES») y los PAGOS FALTANTES tal cual, incluidos los
//   fraccionarios por pagos parciales: el saldo NO se reconstruye
//   como pagos enteros × cuota.
// - Su desembolso original (fecha y monto de la hoja), con el saldo
//   total del crédito = monto × 1.375.
// - El historial diario de pagos (columnas de fechas de la hoja) como
//   pagos ya aplicados (applied = 1, sin saldo_antes: son historial,
//   no se pueden quitar desde la app).
// - Los días con 0 tras el desembolso como marcas «No dio pago», para
//   que el semáforo y la mora nazcan con el comportamiento real.
// - Sin teléfono ni dirección: el Excel no los trae y no se inventan.
const fs = require('fs');
const path = require('path');
const db = require('./src/db');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'import-nathanael.json'), 'utf8'));
const cents = n => Math.round(Number(n) * 100);

const portfolio = db.prepare('SELECT * FROM portfolios WHERE name = ?').get(data.cartera);
if (!portfolio) {
  console.log(`Import Nathanael: no existe la cartera «${data.cartera}»; corre primero el seed. No se importó nada.`);
  process.exit(0);
}
const existentes = db.prepare('SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?').get(portfolio.id).n;
if (existentes > 0) {
  console.log(`Import Nathanael: la cartera ya tiene ${existentes} clientes; no se vuelve a importar.`);
  process.exit(0);
}

db.tx(() => {
  const insPersona = db.prepare(`INSERT INTO personas (nombre, phone, direccion, referencia_nombre, referencia_telefono, foto, created_at)
                                 VALUES (?, NULL, NULL, NULL, NULL, NULL, ?)`);
  const insCliente = db.prepare(`INSERT INTO clients (portfolio_id, name, phone, direccion, referencia_nombre, referencia_telefono, foto, persona_id, fecha_desembolso, cuotas_restantes, saldo_cents, cuota_cents, monto_otorgado_cents, created_at, tipo_credito, dia_pago, dia_pago2, total_pagos)
                                 VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 'diario', NULL, NULL, 25)`);
  const insDesembolso = db.prepare(`INSERT INTO disbursements (client_id, portfolio_id, day_key, monto_cents, saldo_cents, cuota_cents, cuotas, fecha_desembolso, prev_cuota_cents, prev_saldo_cents, created_at, tipo_credito, dia_pago, dia_pago2)
                                    VALUES (?, ?, ?, ?, ?, ?, 25, ?, NULL, NULL, datetime('now'), 'diario', NULL, NULL)`);
  const insPago = db.prepare(`INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo)
                              VALUES (?, ?, ?, ?, 1, 'efectivo')`);
  const insNoPago = db.prepare(`INSERT OR IGNORE INTO no_payments (client_id, portfolio_id, day_key, reason)
                                VALUES (?, ?, ?, 'sin_pago')`);
  for (const c of data.clientes) {
    const persona = insPersona.run(c.nombre, c.fechaDesembolso);
    const saldoCents = cents(c.saldo);
    const cuotaCents = cents(c.pagoDiario);
    const montoCents = cents(c.montoOtorgado);
    const cli = insCliente.run(portfolio.id, c.nombre, Number(persona.lastInsertRowid),
      c.fechaDesembolso, c.pagosFaltantes, saldoCents, cuotaCents, montoCents, c.fechaDesembolso);
    const clientId = Number(cli.lastInsertRowid);
    insDesembolso.run(clientId, portfolio.id, c.fechaDesembolso, montoCents,
      Math.round(montoCents * 1.375), cuotaCents, c.fechaDesembolso);
    for (const p of c.pagos) insPago.run(clientId, portfolio.id, p.fecha, cents(p.monto));
    for (const f of c.noPagos) insNoPago.run(clientId, portfolio.id, f);
  }
});

// Conciliación contra los totales verificados de la hoja.
const q = (sql, ...a) => db.prepare(sql).get(...a);
const n = q('SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?', portfolio.id).n;
const saldo = q('SELECT COALESCE(SUM(saldo_cents),0) AS s FROM clients WHERE portfolio_id = ?', portfolio.id).s;
const desembolsado = q('SELECT COALESCE(SUM(monto_otorgado_cents),0) AS s FROM clients WHERE portfolio_id = ?', portfolio.id).s;
const pagado = q('SELECT COALESCE(SUM(amount_cents),0) AS s FROM payments WHERE portfolio_id = ?', portfolio.id).s;
const e = data.esperado;
const ok = n === e.clientes && saldo === cents(e.saldo) && desembolsado === cents(e.desembolsado) && pagado === cents(e.pagadoHistorico);
console.log(`Import Nathanael: ${n} clientes, saldo $${(saldo / 100).toLocaleString('es-MX')}, ` +
  `desembolsado $${(desembolsado / 100).toLocaleString('es-MX')}, historial pagado $${(pagado / 100).toLocaleString('es-MX')} — ` +
  (ok ? 'CONCILIA con la hoja ✔' : 'NO CONCILIA contra los totales esperados ✘'));
if (!ok) process.exitCode = 1;
