'use strict';
// Carga los datos de contacto (teléfono WhatsApp y dirección) de los
// clientes de Jennifer Fonseca desde import-contactos-jennifer.json
// (extraído del directorio general de clientes de Víctor; ver
// importacion/extraer_contactos_jennifer.py).
//
// A diferencia de los import-once de carteras, este NO crea clientes:
// solo RELLENA los campos de contacto vacíos (phone y direccion) de
// clientes que YA EXISTEN y están activos en la cartera de Jennifer,
// y de su persona enlazada. Nunca sobrescribe un dato que ya tenga
// valor, nunca toca saldos, pagos, cuotas ni fechas, y no toca
// ninguna otra cartera aunque el directorio traiga clientes de otras.
// Es idempotente: correrlo de nuevo no cambia nada. Los 5 clientes de
// Jennifer que no aparecen en el directorio quedan como están.
const fs = require('fs');
const path = require('path');
const db = require('./src/db');
const { normalizarTexto } = require('./src/util');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'import-contactos-jennifer.json'), 'utf8'));

const portfolio = db.prepare('SELECT * FROM portfolios WHERE name = ?').get(data.cartera);
if (!portfolio) {
  console.log(`Contactos Jennifer: no existe la cartera «${data.cartera}»; corre primero el seed. No se tocó nada.`);
  process.exit(0);
}

const vacio = v => v === null || v === undefined || String(v).trim() === '';
const clientes = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(portfolio.id);
const porNombre = new Map();
for (const c of clientes) {
  const k = normalizarTexto(c.name);
  if (!porNombre.has(k)) porNombre.set(k, []);
  porNombre.get(k).push(c);
}

let actualizados = 0, yaConDatos = 0, omitidos = 0;
db.tx(() => {
  const updCliente = db.prepare('UPDATE clients SET phone = ?, direccion = ? WHERE id = ?');
  const updPersona = db.prepare('UPDATE personas SET phone = ?, direccion = ? WHERE id = ?');
  const getPersona = db.prepare('SELECT * FROM personas WHERE id = ?');
  for (const ct of data.contactos) {
    const encontrados = porNombre.get(normalizarTexto(ct.nombre)) || [];
    if (encontrados.length !== 1) {
      console.log(`Contactos Jennifer: «${ct.nombre}» — ${encontrados.length === 0 ? 'no está en la cartera' : 'nombre repetido en la cartera'}; se omite.`);
      omitidos++;
      continue;
    }
    const c = encontrados[0];
    if (c.termino_day_key) {
      console.log(`Contactos Jennifer: «${ct.nombre}» ya terminó su crédito; se omite (solo se enriquecen activos).`);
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
    // La persona enlazada guarda los mismos datos de contacto (así
    // nació en la importación); se rellena con el mismo criterio.
    if (c.persona_id) {
      const p = getPersona.get(c.persona_id);
      if (p) {
        const pPhone = vacio(p.phone) ? (ct.phone || p.phone) : p.phone;
        const pDir = vacio(p.direccion) ? (ct.direccion || p.direccion) : p.direccion;
        if (pPhone !== p.phone || pDir !== p.direccion) updPersona.run(pPhone, pDir, p.id);
      }
    }
  }
});

// Conciliación: la cartera no cambia de cifras; solo gana contactos.
const q = (sql, ...a) => db.prepare(sql).get(...a);
const n = q('SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?', portfolio.id).n;
const saldo = q('SELECT COALESCE(SUM(saldo_cents),0) AS s FROM clients WHERE portfolio_id = ?', portfolio.id).s;
const conTelefono = q('SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ? AND phone IS NOT NULL', portfolio.id).n;
const e = data.esperado;
const ok = n === 41 && saldo === Math.round(e.saldoCartera * 100) &&
  actualizados + yaConDatos === e.conDatos && conTelefono >= e.conDatos;
console.log(`Contactos Jennifer: ${actualizados} clientes actualizados, ${yaConDatos} ya tenían datos, ` +
  `${omitidos} omitidos; cartera intacta: ${n} clientes, saldo $${(saldo / 100).toLocaleString('es-MX')}, ` +
  `${conTelefono} con teléfono — ` + (ok ? 'CONCILIA ✔' : 'NO CONCILIA contra lo esperado ✘'));
if (!ok) process.exitCode = 1;
