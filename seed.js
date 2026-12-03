'use strict';
// Siembra la base de datos de Crecimiento Futuro con la cuenta maestra
// y las carteras de sus asesores, SIN clientes: los datos reales los
// carga Víctor cuando los pase. Es idempotente en el arranque con
// --if-empty (no toca una base que ya tiene usuarios). Uso: npm run seed
//
// Carteras (una por asesor, como en las comparativas de Víctor):
// Jennifer Fonseca, Daniel Ficachi, Virginia Sanchez, Nathanael
// Candelario, Mayra Isabel, Jorge Borvonio, Luis Nicida y Rafaela
// Ficachi. Las contraseñas temporales están en el README del proyecto;
// cada asesor debe cambiar la suya al entrar por primera vez.
const db = require('./src/db');
const { hashPassword } = require('./src/auth');

if (process.argv.includes('--if-empty')) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (n > 0) { console.log('La base ya tiene datos; no se vuelve a sembrar.'); process.exit(0); }
}

const ASESORES = [
  { username: 'jennifer', displayName: 'Jennifer Fonseca', password: 'jennifer2026' },
  { username: 'daniel', displayName: 'Daniel Ficachi', password: 'daniel2026' },
  { username: 'virginia', displayName: 'Virginia Sanchez', password: 'virginia2026' },
  { username: 'nathanael', displayName: 'Nathanael Candelario', password: 'nathanael2026' },
  { username: 'mayra', displayName: 'Mayra Isabel', password: 'mayra2026' },
  { username: 'jorgeborvonio', displayName: 'Jorge Borvonio', password: 'jorgeborvonio2026' },
  { username: 'luis', displayName: 'Luis Nicida', password: 'luis2026' },
  { username: 'rafaela', displayName: 'Rafaela Ficachi', password: 'rafaela2026' },
];

db.tx(() => {
  for (const t of ['sessions', 'payments', 'no_payments', 'disbursements', 'day_closes', 'weekly_snapshots', 'clients', 'user_portfolios', 'portfolios', 'users']) {
    db.exec(`DELETE FROM ${t}`);
  }
  const insP = db.prepare('INSERT INTO portfolios (name) VALUES (?)');
  const insU = db.prepare('INSERT INTO users (username, display_name, role, password_hash, active) VALUES (?, ?, ?, ?, 1)');
  const insUP = db.prepare('INSERT INTO user_portfolios (user_id, portfolio_id) VALUES (?, ?)');

  insU.run('victor', 'Víctor', 'admin', hashPassword('victor2026'));
  for (const a of ASESORES) {
    const p = insP.run(a.displayName);
    const u = insU.run(a.username, a.displayName, 'asesor', hashPassword(a.password));
    insUP.run(u.lastInsertRowid, p.lastInsertRowid);
  }
});

const carteras = db.prepare('SELECT COUNT(*) AS n FROM portfolios').get().n;
const usuarios = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
console.log(`Siembra completa: ${carteras} carteras, ${usuarios} usuarios (1 maestra + ${ASESORES.length} asesores), 0 clientes.`);
console.log('Contraseñas temporales: ver el README del proyecto.');
