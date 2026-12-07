'use strict';
const crypto = require('node:crypto');
const db = require('./db');

// ---------- Contraseñas (scrypt de node:crypto) ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`;
}
function verifyPassword(password, stored) {
  try {
    const [scheme, saltHex, hashHex] = String(stored).split(':');
    if (scheme !== 'scrypt') return false;
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(password), salt, expected.length);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// ---------- Sesiones (cookie firmada + registro en base de datos) ----------
const SESSION_SECRET = process.env.SESSION_SECRET || 'crecimiento-futuro-secreto-local-cambiar-en-produccion';
const SESSION_MS = 1000 * 60 * 60 * 24 * 30; // 30 días

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
}
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .run(hashToken(token), userId, Date.now() + SESSION_MS);
  return `${token}.${sign(token)}`;
}
function readSession(cookieValue) {
  if (!cookieValue) return null;
  const [token, sig] = String(cookieValue).split('.');
  if (!token || !sig) return null;
  const expected = sign(token);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hashToken(token));
  if (!row || row.expires_at < Date.now()) return null;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (!user || !user.active) return null;
  return user;
}
function destroySession(cookieValue) {
  if (!cookieValue) return;
  const [token] = String(cookieValue).split('.');
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// Middleware: carga req.user desde la cookie
function attachUser(req, res, next) {
  const cookies = parseCookies(req);
  req.sessionCookie = cookies.rv_session || null;
  req.user = readSession(req.sessionCookie);
  next();
}
function requireLogin(req, res, next) {
  if (!req.user) return res.redirect('/login');
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect('/login');
  if (req.user.role !== 'admin') return res.status(403).send(forbiddenPage());
  next();
}
// Supervisión: la cuenta maestra y el coordinador. El coordinador es el
// rol de supervisión de Víctor (2026-12-03): ve todo lo que ve la
// maestra (todas las carteras, panel de carteras, bitácora) y desde el
// 2026-12-07 también puede REGISTRAR PAGOS en cualquier cartera; todo
// lo demás le sigue respondiendo 403 (ver la guarda de POST en app.js
// y los requireAdmin de administración).
function esSupervision(user) {
  return !!user && (user.role === 'admin' || user.role === 'coordinador');
}
function requireSupervision(req, res, next) {
  if (!req.user) return res.redirect('/login');
  if (!esSupervision(req.user)) return res.status(403).send(forbiddenPage());
  next();
}
function forbiddenPage() {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sin acceso — Crecimiento Futuro</title><link rel="stylesheet" href="/style.css"></head><body><main class="container"><div class="card center"><h1>Sin acceso</h1><p>No tienes permiso para ver esta sección.</p><p><a class="btn" href="/">Volver al inicio</a></p></div></main></body></html>`;
}

// Carteras a las que un usuario tiene acceso. La maestra y el
// coordinador (supervisión) ven todas; el asesor solo las asignadas.
function accessiblePortfolios(user) {
  if (esSupervision(user)) {
    return db.prepare('SELECT * FROM portfolios ORDER BY id').all();
  }
  return db.prepare(
    'SELECT p.* FROM portfolios p JOIN user_portfolios up ON up.portfolio_id = p.id WHERE up.user_id = ? ORDER BY p.id'
  ).all(user.id);
}
function canAccessPortfolio(user, portfolioId) {
  if (esSupervision(user)) return true;
  const row = db.prepare('SELECT 1 AS ok FROM user_portfolios WHERE user_id = ? AND portfolio_id = ?').get(user.id, portfolioId);
  return !!row;
}

module.exports = {
  hashPassword, verifyPassword, createSession, destroySession,
  attachUser, requireLogin, requireAdmin, requireSupervision, esSupervision, forbiddenPage,
  accessiblePortfolios, canAccessPortfolio,
};
