'use strict';
// Carga los directorios de clientes que pasó Víctor para las 7
// carteras restantes (Rafaela, Mayra, Nathanael, Jorge, Luis,
// Virginia y Daniel) desde import-directorios.json (extraído de los
// 7 archivos «Clientes_Cartera_*.xlsx»; ver
// importacion/extraer_directorios.py, donde están documentadas todas
// las reglas de cruce, los alias por error de dedo, las coincidencias
// dudosas que NO se cargan y el caso especial de Dora Simota).
//
// Qué hace, por cartera, en el orden fijo de los directorios:
// 1. CONTACTOS: rellena los campos de contacto VACÍOS (phone y
//    direccion) de los clientes que YA EXISTEN y están ACTIVOS en esa
//    cartera, y de su persona enlazada — igual que la carga de
//    Jennifer. Nunca sobrescribe un dato con valor, nunca crea
//    clientes y nunca toca saldos, pagos, cuotas ni fechas.
// 2. PERSONAS «SIN CRÉDITO»: quien viene en el directorio y no es
//    cliente de ninguna cartera se registra como persona asociada a
//    ESA cartera (personas.portfolio_id), para que su información
//    quede en la cartera por si se reactiva. Antes de insertar se
//    verifica contra la base: si ya existe una persona con el mismo
//    nombre normalizado (de esta u otra carga, o la de un cliente) o
//    un cliente con ese nombre en cualquier cartera, NO se duplica.
// Es idempotente: correrlo de nuevo no cambia nada. Al final verifica
// que el saldo total de la app sea exactamente el mismo que al
// empezar (esta carga no mueve dinero).
const fs = require('fs');
const path = require('path');
const db = require('./src/db');
const { normalizarTexto, todayKey } = require('./src/util');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'import-directorios.json'), 'utf8'));

const vacio = v => v === null || v === undefined || String(v).trim() === '';
const saldoTotal = () => db.prepare('SELECT COALESCE(SUM(saldo_cents),0) AS s FROM clients').get().s;
const saldoAntes = saldoTotal();
let huboProblema = false;

const updCliente = db.prepare('UPDATE clients SET phone = ?, direccion = ? WHERE id = ?');
const updPersona = db.prepare('UPDATE personas SET phone = ?, direccion = ? WHERE id = ?');
const getPersona = db.prepare('SELECT * FROM personas WHERE id = ?');
const insPersona = db.prepare(`INSERT INTO personas (nombre, phone, direccion, created_at, portfolio_id)
                               VALUES (?, ?, ?, ?, ?)`);

for (const bloque of data.carteras) {
  const portfolio = db.prepare('SELECT * FROM portfolios WHERE name = ?').get(bloque.cartera);
  if (!portfolio) {
    console.log(`Directorios: no existe la cartera «${bloque.cartera}»; corre primero el seed. Se omite.`);
    huboProblema = true;
    continue;
  }
  let actualizados = 0, yaConDatos = 0, omitidos = 0;
  let pCreadas = 0, pYaExistian = 0, pEsCliente = 0;
  db.tx(() => {
    const clientes = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(portfolio.id);
    const porNombre = new Map();
    for (const c of clientes) {
      const k = normalizarTexto(c.name);
      if (!porNombre.has(k)) porNombre.set(k, []);
      porNombre.get(k).push(c);
    }
    for (const ct of bloque.contactos) {
      const encontrados = porNombre.get(normalizarTexto(ct.nombre)) || [];
      if (encontrados.length !== 1) {
        console.log(`Directorios ${bloque.cartera}: «${ct.nombre}» — ${encontrados.length === 0 ? 'no está en la cartera' : 'nombre repetido en la cartera'}; se omite.`);
        omitidos++;
        continue;
      }
      const c = encontrados[0];
      if (c.termino_day_key) {
        console.log(`Directorios ${bloque.cartera}: «${ct.nombre}» ya terminó su crédito; se omite (solo se enriquecen activos).`);
        omitidos++;
        continue;
      }
      const phone = vacio(c.phone) ? (ct.phone || c.phone) : c.phone;
      const direccion = vacio(c.direccion) ? (ct.direccion || c.direccion) : c.direccion;
      if (phone !== c.phone || direccion !== c.direccion) {
        updCliente.run(phone, direccion, c.id);
        actualizados++;
      } else {
        yaConDatos++;
      }
      if (c.persona_id) {
        const p = getPersona.get(c.persona_id);
        if (p) {
          const pPhone = vacio(p.phone) ? (ct.phone || p.phone) : p.phone;
          const pDir = vacio(p.direccion) ? (ct.direccion || p.direccion) : p.direccion;
          if (pPhone !== p.phone || pDir !== p.direccion) updPersona.run(pPhone, pDir, p.id);
        }
      }
    }
    // Personas «Sin crédito»: se consulta la base en cada inserción
    // para que el orden fijo de directorios baste como deduplicación
    // (una persona se registra una sola vez, en la primera cartera
    // donde aparezca).
    const personasPorNombre = new Map();
    for (const p of db.prepare('SELECT * FROM personas').all()) {
      const k = normalizarTexto(p.nombre);
      if (!personasPorNombre.has(k)) personasPorNombre.set(k, p);
    }
    const clientesPorNombre = new Map();
    for (const c of db.prepare('SELECT * FROM clients').all()) {
      const k = normalizarTexto(c.name);
      if (!clientesPorNombre.has(k)) clientesPorNombre.set(k, c);
    }
    for (const pn of bloque.personas) {
      const k = normalizarTexto(pn.nombre);
      if (personasPorNombre.has(k)) { pYaExistian++; continue; }
      if (clientesPorNombre.has(k)) { pEsCliente++; continue; }
      const r = insPersona.run(pn.nombre, pn.phone || null, pn.direccion || null, todayKey(), portfolio.id);
      personasPorNombre.set(k, { id: Number(r.lastInsertRowid), nombre: pn.nombre });
      pCreadas++;
    }
  });
  const conTelefono = db.prepare('SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ? AND phone IS NOT NULL').get(portfolio.id).n;
  const nSinCredito = db.prepare(`SELECT COUNT(*) AS n FROM personas pr WHERE pr.portfolio_id = ?
    AND NOT EXISTS (SELECT 1 FROM clients c WHERE c.persona_id = pr.id AND c.portfolio_id = ?)`).get(portfolio.id, portfolio.id).n;
  console.log(`Directorios ${bloque.cartera}: ${actualizados} clientes enriquecidos, ${yaConDatos} ya tenían datos, ` +
    `${omitidos} omitidos; ${pCreadas} personas «Sin crédito» registradas, ${pYaExistian} ya existían, ` +
    `${pEsCliente} eran clientes de otra cartera; cartera: ${conTelefono} clientes con teléfono, ${nSinCredito} personas sin crédito en la lista.`);
}

const saldoDespues = saldoTotal();
const totalPersonas = db.prepare('SELECT COUNT(*) AS n FROM personas').get().n;
console.log(`Directorios: saldo total de la app antes $${(saldoAntes / 100).toLocaleString('es-MX')} y después ` +
  `$${(saldoDespues / 100).toLocaleString('es-MX')} — ` +
  (saldoAntes === saldoDespues ? 'SIN CAMBIO ✔ (la carga no mueve dinero)' : '¡CAMBIÓ! ✘') +
  `; personas totales en la base: ${totalPersonas}.`);
if (saldoAntes !== saldoDespues) huboProblema = true;
if (huboProblema) process.exitCode = 1;
