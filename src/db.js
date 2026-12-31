'use strict';
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'crecimientofuturo.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','asesor','coordinador')),
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS portfolios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_portfolios (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, portfolio_id)
);
CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  name TEXT NOT NULL,
  phone TEXT,
  fecha_desembolso TEXT NOT NULL,
  cuotas_restantes REAL NOT NULL,
  saldo_cents INTEGER NOT NULL,
  cuota_cents INTEGER NOT NULL,
  monto_otorgado_cents INTEGER,
  termino_day_key TEXT,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  day_key TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS no_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  day_key TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('sin_pago','nuevo_desembolso')),
  UNIQUE (client_id, day_key)
);
CREATE TABLE IF NOT EXISTS disbursements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  day_key TEXT NOT NULL,
  monto_cents INTEGER NOT NULL,
  saldo_cents INTEGER NOT NULL,
  cuota_cents INTEGER NOT NULL,
  cuotas REAL NOT NULL,
  fecha_desembolso TEXT NOT NULL,
  prev_cuota_cents INTEGER,
  prev_saldo_cents INTEGER
);
CREATE TABLE IF NOT EXISTS day_closes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  day_key TEXT NOT NULL,
  closed_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (portfolio_id, day_key)
);
-- Cajas explícitas por cartera (Víctor, 2026-12-02): la caja de una
-- cartera SOLO la abre y la cierra la cuenta maestra, con botón propio.
-- La caja NO rueda a medianoche: el día de trabajo de la cartera es el
-- day_key de su caja abierta aunque el calendario ya haya cambiado, y
-- sin caja abierta no se registra nada (la cartera queda de consulta).
-- Máximo UNA caja abierta por cartera (closed_at NULL), verificado en
-- el código al abrir. El day_key es la fecha (America/Chihuahua) en que
-- se abrió. NO se crea ninguna caja al desplegar ni al migrar: las abre
-- Víctor. (Esta tabla reemplaza al sello automático de apertura
-- «day_opens» del mismo día: la apertura ya no es automática.)
CREATE TABLE IF NOT EXISTS cajas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  day_key TEXT NOT NULL,
  opened_at TEXT NOT NULL DEFAULT (datetime('now')),
  opened_by INTEGER,
  closed_at TEXT,
  closed_by INTEGER
);
CREATE INDEX IF NOT EXISTS idx_cajas_abierta ON cajas (portfolio_id, closed_at);
-- Movimientos de caja capturados a mano (ingresos y egresos con su
-- descripción) para cuadrar cada cartera. Los pagos y desembolsos del día
-- ya son movimientos automáticos; esta tabla guarda solo los demás
-- (entregas de oficina, gastos, etc.). Cada día abre en $0.
CREATE TABLE IF NOT EXISTS movimientos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  day_key TEXT NOT NULL,
  tipo TEXT NOT NULL,
  monto_cents INTEGER NOT NULL,
  descripcion TEXT NOT NULL,
  user_id INTEGER,
  username TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS weekly_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  week_start TEXT NOT NULL,
  activos INTEGER NOT NULL,
  nuevos INTEGER NOT NULL,
  terminados INTEGER NOT NULL,
  es_inicial INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (portfolio_id, week_start)
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_day ON payments (portfolio_id, day_key);
CREATE INDEX IF NOT EXISTS idx_payments_client ON payments (client_id);
CREATE INDEX IF NOT EXISTS idx_nopay_day ON no_payments (portfolio_id, day_key);
CREATE INDEX IF NOT EXISTS idx_disb_day ON disbursements (portfolio_id, day_key);
CREATE INDEX IF NOT EXISTS idx_clients_portfolio ON clients (portfolio_id);
CREATE INDEX IF NOT EXISTS idx_snapshots_portfolio ON weekly_snapshots (portfolio_id, week_start);
`);

// Migración: quién cerró el día. day_closes solo guardaba la hora; ahora
// también guarda el usuario que cerró (id y nombre tal como se veía en ese
// momento). Los cierres anteriores quedan en NULL: para mostrarlos se
// busca al autor en la bitácora (ver cierreDelDia en stats.js).
{
  const cols = db.prepare('PRAGMA table_info(day_closes)').all().map(r => r.name);
  if (!cols.includes('closed_by')) db.exec('ALTER TABLE day_closes ADD COLUMN closed_by INTEGER');
  if (!cols.includes('closed_by_name')) db.exec('ALTER TABLE day_closes ADD COLUMN closed_by_name TEXT');
}

// Migración: bases creadas antes de la sección «Clientes por semana» no tienen
// clients.created_at. Se agrega y se rellena con la fecha de desembolso, que es
// la mejor referencia de cuándo entró el cliente a la cartera.
{
  const cols = db.prepare('PRAGMA table_info(clients)').all().map(r => r.name);
  if (!cols.includes('created_at')) {
    db.exec('ALTER TABLE clients ADD COLUMN created_at TEXT');
  }
  db.exec("UPDATE clients SET created_at = fecha_desembolso WHERE created_at IS NULL OR created_at = ''");
}

// Migración: datos de contacto del «Directorio de clientes». Se agregan la
// dirección y la referencia (nombre y teléfono); el WhatsApp del cliente usa
// la columna phone que ya existía. Quedan vacías (NULL) en los clientes que
// ya estaban cargados: no se inventa ningún dato.
{
  const cols = db.prepare('PRAGMA table_info(clients)').all().map(r => r.name);
  if (!cols.includes('direccion')) db.exec('ALTER TABLE clients ADD COLUMN direccion TEXT');
  if (!cols.includes('referencia_nombre')) db.exec('ALTER TABLE clients ADD COLUMN referencia_nombre TEXT');
  if (!cols.includes('referencia_telefono')) db.exec('ALTER TABLE clients ADD COLUMN referencia_telefono TEXT');
}

// Migración: foto del cliente, para identificarlo en su tarjeta y en el
// Directorio. Se guarda como data URI (JPEG reducido desde el navegador
// antes de subir); queda NULL en los clientes que aún no tienen foto.
{
  const cols = db.prepare('PRAGMA table_info(clients)').all().map(r => r.name);
  if (!cols.includes('foto')) db.exec('ALTER TABLE clients ADD COLUMN foto TEXT');
}

// Migración: control de asesores. Los pagos guardan el punto GPS del celular
// que los registró (lat/lng, NULL si el celular no dio ubicación) y cada
// cliente puede guardar la ubicación de su domicilio tomada en la visita.
// La tabla «actividad» es la bitácora que solo ve la cuenta maestra.
{
  const pcols = db.prepare('PRAGMA table_info(payments)').all().map(r => r.name);
  if (!pcols.includes('lat')) db.exec('ALTER TABLE payments ADD COLUMN lat REAL');
  if (!pcols.includes('lng')) db.exec('ALTER TABLE payments ADD COLUMN lng REAL');
  const dcols = db.prepare('PRAGMA table_info(disbursements)').all().map(r => r.name);
  if (!dcols.includes('created_at')) db.exec('ALTER TABLE disbursements ADD COLUMN created_at TEXT');
  const ccols = db.prepare('PRAGMA table_info(clients)').all().map(r => r.name);
  if (!ccols.includes('lat')) db.exec('ALTER TABLE clients ADD COLUMN lat REAL');
  if (!ccols.includes('lng')) db.exec('ALTER TABLE clients ADD COLUMN lng REAL');
  if (!ccols.includes('ubicacion_en')) db.exec('ALTER TABLE clients ADD COLUMN ubicacion_en TEXT');
}
db.exec(`
CREATE TABLE IF NOT EXISTS actividad (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  user_id INTEGER,
  username TEXT,
  portfolio_id INTEGER,
  client_id INTEGER,
  accion TEXT NOT NULL,
  detalle TEXT,
  lat REAL,
  lng REAL
);
CREATE INDEX IF NOT EXISTS idx_actividad_ts ON actividad (ts);
`);

// Modo sin conexión: ids de las operaciones que el celular guardó sin
// internet y ya se aplicaron al sincronizar. Si el lote se reenvía (la
// respuesta se perdió), el servidor reconoce el id y NO aplica dos veces.
db.exec(`
CREATE TABLE IF NOT EXISTS sync_ops (
  op_id TEXT PRIMARY KEY,
  user_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Migración: forma de pago de cada cobro («efectivo» o «transferencia»),
// la marca el asesor al registrar. Los pagos anteriores quedan NULL y se
// tratan como efectivo.
{
  const pcols = db.prepare('PRAGMA table_info(payments)').all().map(r => r.name);
  if (!pcols.includes('metodo')) db.exec('ALTER TABLE payments ADD COLUMN metodo TEXT');
  // Descripción opcional de cada pago (2026-12-01): el detalle que el
  // asesor anota al registrarlo («pagó la mitad, completa el jueves»).
  // Los pagos anteriores quedan NULL y se ven como siempre.
  if (!pcols.includes('descripcion')) db.exec('ALTER TABLE payments ADD COLUMN descripcion TEXT');
  // Aplicación inmediata del pago (2026-12-01): el saldo y las cuotas del
  // cliente se actualizan al registrar el pago, y cada pago guarda el saldo
  // y las cuotas de ANTES para poder revertirlo exacto si se quita el mismo
  // día. Los pagos anteriores quedan en NULL: ya se aplicaron al cerrar su
  // día (o están pendientes de su cierre, como antes).
  if (!pcols.includes('saldo_antes_cents')) db.exec('ALTER TABLE payments ADD COLUMN saldo_antes_cents INTEGER');
  if (!pcols.includes('cuotas_antes')) db.exec('ALTER TABLE payments ADD COLUMN cuotas_antes REAL');
  // Un solo registro de pago por cliente y día (Víctor, 2026-12-03): las
  // capturas posteriores del mismo día se SUMAN al registro del día, y
  // el registro guarda el desglose exacto de cuánto entró en efectivo y
  // cuánto por transferencia (las capturas fusionadas pueden traer
  // métodos distintos y el desglose del Corte debe seguir exacto). Los
  // pagos anteriores quedan en NULL y su desglose se deduce de su
  // columna metodo, como siempre.
  if (!pcols.includes('efectivo_cents')) db.exec('ALTER TABLE payments ADD COLUMN efectivo_cents INTEGER');
  if (!pcols.includes('transferencia_cents')) db.exec('ALTER TABLE payments ADD COLUMN transferencia_cents INTEGER');
  // Quién registró el pago (Víctor, 2026-12-07): el coordinador ya puede
  // capturar pagos cubriendo una cartera ajena, así que cada pago guarda
  // a su autor y el Corte y el estado de cuenta lo muestran cuando no
  // fue el asesor de la cartera. Los pagos anteriores quedan en NULL
  // (fueron del asesor de su cartera) y se ven como siempre.
  if (!pcols.includes('user_id')) db.exec('ALTER TABLE payments ADD COLUMN user_id INTEGER');
}

// Notificaciones push: las claves VAPID del servidor (se generan una sola
// vez y quedan en config), los celulares suscritos de cada usuario y la
// marca de los avisos programados ya enviados, para no repetirlos si el
// servidor se reinicia.
db.exec(`
CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS avisos_enviados (
  clave TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS digest_eventos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio_id INTEGER NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('pago','adelanto')),
  cantidad INTEGER NOT NULL DEFAULT 1,
  monto_cents INTEGER NOT NULL DEFAULT 0,
  actor_user_id INTEGER,
  enviado INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Condonaciones de deuda (Víctor, 2026-12-01): cuando a un cliente se le
// descuenta un pago o dos de su nuevo desembolso, la deuda baja o queda en
// 0 sin que ese dinero haya entrado: NO es un pago, así que vive en su
// propia tabla y nunca suma a lo recaudado, al desglose por forma de pago,
// a la caja (Movimientos) ni a la conciliación. Cada renglón guarda el
// saldo y las cuotas de ANTES, igual que los pagos, y quién la registró.
// La columna clients.termino_motivo distingue cómo terminó un crédito:
// NULL = terminó pagando; 'condonacion' = terminó porque se le condonó
// el saldo que le quedaba (el estado se muestra «Crédito condonado»).
db.exec(`
CREATE TABLE IF NOT EXISTS condonaciones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  day_key TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  descripcion TEXT,
  user_id INTEGER,
  saldo_antes_cents INTEGER,
  cuotas_antes REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_condonaciones_day ON condonaciones (portfolio_id, day_key);
CREATE INDEX IF NOT EXISTS idx_condonaciones_client ON condonaciones (client_id);
`);
{
  const ccols = db.prepare('PRAGMA table_info(clients)').all().map(r => r.name);
  if (!ccols.includes('termino_motivo')) db.exec('ALTER TABLE clients ADD COLUMN termino_motivo TEXT');
}

// Adelantos (Víctor, 2026-12-02; modelo corregido el mismo día dos
// veces): el adelanto es SOLO UNA MARCA DE CONTROL, sin dinero. Sirve
// para anotar que a un cliente NO le toca pagar en el día de cobro de
// la caja abierta, porque su pago ya se registró antes por otro lado
// (el pago normal del día del desembolso, o un pago doble). Al
// registrarlo no se captura monto ni forma de pago, no se mueve el
// saldo ni las cuotas, no entra a la caja ni a ningún total, y el
// cliente queda CUBIERTO DE INMEDIATO ese mismo día («Pagado con
// adelanto»): su cuota sale de lo esperado de ese día y no cuenta como
// sin registrar ni como no pago. La marca cubre SOLO su day_key de
// registro (corrección final de Víctor: «el que no paga es el del día
// que está abierto la caja, no el siguiente»): no se aplica en
// aperturas futuras y pasado ese día queda como nota histórica. Las
// columnas amount_cents, metodo, lat/lng, estado, applied_day_key y
// saldo/cuotas antes de aplicar son de los modelos anteriores y ya NO
// se usan: los renglones viejos se interpretan igual que las marcas
// nuevas, por su puro day_key y como $0 (ver stats.js).
db.exec(`
CREATE TABLE IF NOT EXISTS adelantos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  day_key TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  metodo TEXT,
  descripcion TEXT,
  user_id INTEGER,
  lat REAL,
  lng REAL,
  estado TEXT NOT NULL DEFAULT 'pendiente',
  applied_day_key TEXT,
  saldo_antes_aplicar_cents INTEGER,
  cuotas_antes_aplicar REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_adelantos_day ON adelantos (portfolio_id, day_key);
CREATE INDEX IF NOT EXISTS idx_adelantos_client ON adelantos (client_id);
CREATE INDEX IF NOT EXISTS idx_adelantos_estado ON adelantos (portfolio_id, estado);
CREATE INDEX IF NOT EXISTS idx_adelantos_aplicados ON adelantos (portfolio_id, applied_day_key);
`);

// Mora semanal por cartera (para el «Resumen de ayer» del asesor): al
// guardarse el corte de una semana se guarda también su % de mora (regla
// del semáforo, por saldo) y sus conteos, para poder comparar semanas y
// dibujar la gráfica de las últimas 5 semanas sin recalcular el pasado.
db.exec(`
CREATE TABLE IF NOT EXISTS mora_semanal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  week_start TEXT NOT NULL,
  pct_mora REAL NOT NULL,
  clientes_mora INTEGER NOT NULL,
  activos INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (portfolio_id, week_start)
);
`);

// Bono por crecimiento de clientes, por QUINCENA (Víctor, 2026-12-09):
// foto fija de los clientes activos al INICIO de cada quincena (la del
// día 1 y la del día 16 de cada mes) por cartera. La meta del bono es
// inicio + 4 clientes netos al cierre de la quincena. La foto se guarda
// la primera vez que se consulta esa quincena (aunque sea a media
// quincena: el conteo se reconstruye al cierre del día anterior a su
// inicio desde created_at/termino_day_key) y ya no se mueve, igual que
// los cortes de mora_semanal.
db.exec(`
CREATE TABLE IF NOT EXISTS quincena_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  quincena_start TEXT NOT NULL,
  activos_inicio INTEGER NOT NULL,
  es_inicial INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (portfolio_id, quincena_start)
);
CREATE INDEX IF NOT EXISTS idx_quincena_portfolio ON quincena_snapshots (portfolio_id, quincena_start);
`);

// Alertas de atraso a supervisión (Víctor, 2026-12-09): por cliente, el
// nivel de atraso (2 o 3 pagos) ya avisado a coordinadores y maestra en
// su episodio actual de atraso. El episodio se cierra cuando el atraso
// baja de 2 (el cliente se movió y se puso al corriente de ese nivel):
// el nivel guardado se re-arma al nivel real y un nuevo cruce vuelve a
// avisar. La primera vez que se ve a un cliente se guarda su nivel SIN
// avisar (línea base), para no inundar de avisos con el atraso que ya
// existía cuando la función nació.
db.exec(`
CREATE TABLE IF NOT EXISTS atraso_estado (
  client_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  nivel_alertado INTEGER NOT NULL DEFAULT 0,
  actualizado TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Personas (Víctor, 2026-12-01): la mayoría de los clientes nuevos son
// RENOVACIONES — la misma persona ya registrada en alguna cartera. Para no
// crear registros dobles por un error de dedo y para que los créditos de
// una misma persona queden enlazados, cada cliente pertenece a una
// «persona» con sus datos de contacto. La migración le crea a cada cliente
// actual SU propia persona con sus datos tal cual están, sin fusionar a
// nadie automáticamente (dos personas distintas pueden llamarse igual);
// el enlace entre créditos de una misma persona se hace cuando Víctor
// elige el registro existente en el alta de una renovación.
db.exec(`
CREATE TABLE IF NOT EXISTS personas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre TEXT NOT NULL,
  phone TEXT,
  direccion TEXT,
  referencia_nombre TEXT,
  referencia_telefono TEXT,
  foto TEXT,
  created_at TEXT
);
`);
{
  const ccols = db.prepare('PRAGMA table_info(clients)').all().map(r => r.name);
  if (!ccols.includes('persona_id')) {
    db.exec('ALTER TABLE clients ADD COLUMN persona_id INTEGER REFERENCES personas(id)');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_clients_persona ON clients (persona_id)');
  // Relleno inicial (idempotente): solo los clientes que aún no tienen
  // persona. Si el proceso se interrumpiera a la mitad, al siguiente
  // arranque se completa lo que falte.
  // Columnas nuevas (Víctor, 2026-12-02): una persona puede registrarse
  // SIN crédito desde la lista «Clientes» de una cartera; portfolio_id la
  // asocia a esa cartera (las personas que ya existían quedan en NULL) y
  // tanto personas como clientes guardan una «referencia» libre, aparte
  // del nombre y el teléfono de la persona de referencia.
  const pcols = db.prepare('PRAGMA table_info(personas)').all().map(r => r.name);
  if (!pcols.includes('portfolio_id')) db.exec('ALTER TABLE personas ADD COLUMN portfolio_id INTEGER REFERENCES portfolios(id)');
  if (!pcols.includes('referencia')) db.exec('ALTER TABLE personas ADD COLUMN referencia TEXT');
  if (!ccols.includes('referencia')) db.exec('ALTER TABLE clients ADD COLUMN referencia TEXT');
  const sinPersona = db.prepare('SELECT * FROM clients WHERE persona_id IS NULL').all();
  if (sinPersona.length) {
    const insPersona = db.prepare(`INSERT INTO personas (nombre, phone, direccion, referencia_nombre, referencia_telefono, foto, created_at)
                                   VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const updCliente = db.prepare('UPDATE clients SET persona_id = ? WHERE id = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const c of sinPersona) {
        const r = insPersona.run(c.name, c.phone, c.direccion, c.referencia_nombre, c.referencia_telefono, c.foto, c.created_at || c.fecha_desembolso);
        updCliente.run(Number(r.lastInsertRowid), c.id);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

// Migración: última cartera que cada usuario abrió (2026-12-02). Al
// entrar a la app se le abre directo esa cartera; NULL = todavía no
// abre ninguna y entra a la primera de su lista.
{
  const ucols = db.prepare('PRAGMA table_info(users)').all().map(r => r.name);
  if (!ucols.includes('last_portfolio_id')) db.exec('ALTER TABLE users ADD COLUMN last_portfolio_id INTEGER');
}

// Migración: rol «coordinador» (Víctor, 2026-12-03). El coordinador es
// supervisión de SOLO CONSULTA: ve todas las carteras, el panel de
// carteras con sus totales y la bitácora, pero no opera nada (la app le
// responde 403 a cualquier operación). SQLite no deja cambiar un CHECK
// en sitio, así que en las bases viejas (cuyo CHECK solo admite
// 'admin','asesor') se reconstruye la tabla users conservando TODAS las
// columnas y filas tal cual: se copia la definición guardada en
// sqlite_master (que ya trae las columnas agregadas por migraciones,
// como last_portfolio_id), se cambia solo el CHECK y se verifica que el
// conteo de usuarios no cambie. Con claves foráneas apagadas durante la
// reconstrucción, las tablas hijas (sessions, user_portfolios) no se
// tocan: siguen apuntando a «users» por nombre. Idempotente: si la
// definición ya admite 'coordinador', no hace nada.
{
  const fila = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  if (fila && fila.sql && !fila.sql.includes("'coordinador'")) {
    const cols = db.prepare('PRAGMA table_info(users)').all().map(r => r.name);
    const listaCols = cols.join(', ');
    const sqlNueva = fila.sql
      .replace(/CREATE TABLE\s+users/i, 'CREATE TABLE users_nueva')
      .replace(/CHECK\s*\(role IN \('admin','asesor'\)\)/i, "CHECK (role IN ('admin','asesor','coordinador'))");
    if (!sqlNueva.includes('users_nueva') || !sqlNueva.includes("'coordinador'")) {
      throw new Error('Migración coordinador: no se pudo preparar la nueva tabla users.');
    }
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec('BEGIN IMMEDIATE');
      const antes = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
      db.exec(sqlNueva);
      db.exec(`INSERT INTO users_nueva (${listaCols}) SELECT ${listaCols} FROM users`);
      const despues = db.prepare('SELECT COUNT(*) AS n FROM users_nueva').get().n;
      if (despues !== antes) throw new Error('Migración coordinador: cambió el número de usuarios.');
      db.exec('DROP TABLE users');
      db.exec('ALTER TABLE users_nueva RENAME TO users');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ya se revirtió */ }
      throw e;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
}

// Migración Crecimiento Futuro: tipo de crédito por cliente y por
// desembolso. Cada crédito guarda su tipo ('diario' | 'semanal' |
// '2x15'), su(s) día(s) de pago (1 = lunes … 5 = viernes; dia_pago2
// solo lo usa el 2x15) y su nº total de pagos (25, 8 o 15). Los
// registros anteriores quedan en NULL y se interpretan como semanales
// de 8 pagos (ver tipoDe/totalPagosDe en util.js).
{
  const ccols = db.prepare('PRAGMA table_info(clients)').all().map(r => r.name);
  if (!ccols.includes('tipo_credito')) db.exec('ALTER TABLE clients ADD COLUMN tipo_credito TEXT');
  if (!ccols.includes('dia_pago')) db.exec('ALTER TABLE clients ADD COLUMN dia_pago INTEGER');
  if (!ccols.includes('dia_pago2')) db.exec('ALTER TABLE clients ADD COLUMN dia_pago2 INTEGER');
  if (!ccols.includes('total_pagos')) db.exec('ALTER TABLE clients ADD COLUMN total_pagos INTEGER');
  const dcols = db.prepare('PRAGMA table_info(disbursements)').all().map(r => r.name);
  if (!dcols.includes('tipo_credito')) db.exec('ALTER TABLE disbursements ADD COLUMN tipo_credito TEXT');
  if (!dcols.includes('dia_pago')) db.exec('ALTER TABLE disbursements ADD COLUMN dia_pago INTEGER');
  if (!dcols.includes('dia_pago2')) db.exec('ALTER TABLE disbursements ADD COLUMN dia_pago2 INTEGER');
  // Tasa del crédito guardada POR crédito (factor = 1 + tasa), igual
  // que su tipo: los créditos sin factor (NULL) usan el de su tipo.
  // La estrenan los 7 créditos Semanal de Luis Nicida con tasa
  // preferencial del 44% (factor 1.44), confirmada por Víctor el
  // 2026-12-03; su atraso y su capital se calculan con SU factor.
  if (!ccols.includes('factor')) db.exec('ALTER TABLE clients ADD COLUMN factor REAL');
  if (!dcols.includes('factor')) db.exec('ALTER TABLE disbursements ADD COLUMN factor REAL');
}

module.exports = db;

// Helper de transacción (node:sqlite no trae .transaction())
db.tx = function (fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
};

// =====================================================================
// Corrección única de datos (Víctor, 2026-12-09): el crédito de Karina
// Ines Mijangos Aguirre (cartera Jennifer Fonseca) se capturó por
// $7,000 con cuota de $385, pero el crédito real es de $6,000 con
// cuota de $330 (Diario, 25 pagos: $6,000 × 1.375 = $8,250 =
// 25 × $330). Se corrige TODO de una vez y en una sola transacción:
// el monto y la cuota del crédito y de su desembolso, los 5 pagos ya
// registrados (de $385 a $330 cada uno, incluido el de hoy, con su
// cadena de saldo/cuotas de antes recalculada) y el saldo final
// exacto: $8,250 − 5 × $330 = $6,600. El recaudado de hoy de la
// cartera baja $55 solo, porque las vistas lo calculan de los pagos.
// Corre UNA sola vez (marca en config) y SOLO si el estado actual
// coincide EXACTO con el verificado en producción antes de desplegar
// (monto $7,000, cuota $385, saldo $7,700, pagos #3595/#3952/#4248/
// #4456/#4708 de $385 en efectivo — los registrados antes del
// desglose efectivo/transferencia traen efectivo_cents en NULL y su
// medio va en metodo='efectivo' —, sin condonaciones); si algo
// difiere, no toca nada.
{
  const MARCA_FIX_KARINA = 'fix_karina_mijangos_20261209';
  const yaFix = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_KARINA);
  if (!yaFix) {
    try {
      const filasFix = db.prepare("SELECT * FROM clients WHERE portfolio_id = 1 AND name = 'Karina Ines Mijangos Aguirre'").all();
      const cFix = filasFix.length === 1 ? filasFix[0] : null;
      const pagosFix = cFix ? db.prepare('SELECT * FROM payments WHERE client_id = ? ORDER BY id ASC').all(cFix.id) : [];
      const IDS_FIX = [3595, 3952, 4248, 4456, 4708];
      const condsFix = cFix ? db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cFix.id).n : -1;
      const disbFix = cFix ? db.prepare('SELECT * FROM disbursements WHERE client_id = ? ORDER BY id DESC LIMIT 1').get(cFix.id) : null;
      const estadoFix = !!cFix
        && cFix.monto_otorgado_cents === 700000
        && cFix.cuota_cents === 38500
        && cFix.saldo_cents === 770000
        && Number(cFix.cuotas_restantes) === 20
        && pagosFix.length === 5
        && pagosFix.every((p, i) => p.id === IDS_FIX[i] && p.amount_cents === 38500
            && (p.efectivo_cents === 38500 || (p.efectivo_cents == null && p.metodo === 'efectivo'))
            && (p.transferencia_cents || 0) === 0)
        && condsFix === 0
        && !!disbFix && disbFix.monto_cents === 700000 && disbFix.saldo_cents === 962500 && disbFix.cuota_cents === 38500;
      if (estadoFix) {
        const victorFix = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
        db.tx(() => {
          pagosFix.forEach((p, k) => {
            db.prepare('UPDATE payments SET amount_cents = 33000, efectivo_cents = 33000, transferencia_cents = 0, saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?')
              .run(825000 - 33000 * k, 25 - k, p.id);
          });
          db.prepare('UPDATE clients SET monto_otorgado_cents = 600000, cuota_cents = 33000, saldo_cents = 660000, cuotas_restantes = 20 WHERE id = ?')
            .run(cFix.id);
          db.prepare('UPDATE disbursements SET monto_cents = 600000, saldo_cents = 825000, cuota_cents = 33000 WHERE id = ?')
            .run(disbFix.id);
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(victorFix ? victorFix.id : null, 'victor', 1, cFix.id, 'Corrigió un crédito',
              'Karina Ines Mijangos Aguirre: el crédito real es de $6,000 (estaba capturado en $7,000). Monto $7,000 → $6,000 · total $9,625 → $8,250 · cuota $385 → $330. Se corrigieron sus 5 pagos de $385 a $330 (incluido el de hoy); saldo $7,700 → $6,600. El recaudado de hoy de la cartera baja $55. Orden de Víctor.');
          db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
            .run(MARCA_FIX_KARINA, 'aplicado 2026-12-09: monto 7000→6000, cuota 385→330, 5 pagos corregidos, saldo 7700→6600');
        });
        console.log('[fix-karina] Corrección aplicada: crédito de Karina Ines Mijangos Aguirre $7,000 → $6,000 (cuota $385 → $330, 5 pagos, saldo $7,700 → $6,600).');
      } else {
        console.warn('[fix-karina] El estado actual NO coincide con el esperado; no se tocó nada.');
      }
    } catch (e) {
      console.error('[fix-karina] Error al verificar la corrección; no se aplicó:', e && e.message);
    }
  }
}

// =====================================================================
// Corrección única de datos (Víctor, 2026-12-10): el pago del 08/12 de
// Carlos Ricardo Sanchez Ledesma (cartera Jorge Borvonio) quedó en
// $220 porque su crédito se capturó por $4,000 y ya se corrigió por
// pantalla a $3,000 (Diario, 25 pagos: $3,000 × 1.375 = $4,125 =
// 25 × $165); el pago del 09/12 ya quedó en $165, pero el del 08/12
// (#4514) no se puede editar por pantalla porque su caja ya cerró.
// Se corrige en una sola transacción: el pago #4514 de $220 a $165
// (con su saldo/cuotas de antes: $4,125 y 25 pagos) y el saldo de
// antes del pago #4757 (de $3,905 a $3,960, para que un futuro
// «Quitar pago» revierta exacto), con saldo final exacto $3,795
// (restan 23 pagos). El monto, el total, la cuota y el desembolso YA
// están bien ($3,000 / $4,125 / $165) y NO se reescriben. El
// recaudado del 08/12 de la cartera baja $55 solo, porque las vistas
// lo calculan de los pagos. Corre UNA sola vez (marca en config) y
// SOLO si el estado actual coincide EXACTO con el verificado en
// producción antes de desplegar (nombre exacto, cartera 6, monto
// $3,000, cuota $165, saldo $3,740 —guardado como 22.67 pagos
// restantes, porque la app guarda saldo ÷ cuota con dos decimales y
// 374000 ÷ 16500 = 22.67—, pagos #4514 del 08/12 de $220 en efectivo y #4757 del 09/12 de $165 en
// efectivo — verificados POR ID, no por «todos los pagos del
// cliente», porque el cliente tiene otro crédito anterior ya
// terminado cuyos pagos comparten client_id y NO se tocan —,
// desembolso más reciente $3,000 / $4,125 / $165, sin
// condonaciones); si algo difiere, no toca nada.
{
  const MARCA_FIX_CARLOS = 'fix_carlos_ricardo_20261210';
  const yaFix = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_CARLOS);
  if (!yaFix) {
    try {
      const cFix = db.prepare("SELECT * FROM clients WHERE id = 423 AND portfolio_id = 6 AND name = 'Carlos Ricardo Sanchez Ledesma'").get();
      const p4514 = cFix ? db.prepare('SELECT * FROM payments WHERE id = 4514').get() : null;
      const p4757 = cFix ? db.prepare('SELECT * FROM payments WHERE id = 4757').get() : null;
      const condsFix = cFix ? db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cFix.id).n : -1;
      const disbFix = cFix ? db.prepare('SELECT * FROM disbursements WHERE client_id = ? ORDER BY id DESC LIMIT 1').get(cFix.id) : null;
      const estadoFix = !!cFix
        && cFix.monto_otorgado_cents === 300000
        && cFix.cuota_cents === 16500
        && cFix.saldo_cents === 374000
        && Math.abs(Number(cFix.cuotas_restantes) - 374000 / 16500) < 0.01
        && !!p4514 && p4514.client_id === 423 && p4514.portfolio_id === 6
        && p4514.day_key === '2026-12-08' && p4514.amount_cents === 22000
        && (p4514.efectivo_cents === 22000 || (p4514.efectivo_cents == null && p4514.metodo === 'efectivo'))
        && (p4514.transferencia_cents || 0) === 0
        && !!p4757 && p4757.client_id === 423 && p4757.portfolio_id === 6
        && p4757.day_key === '2026-12-09' && p4757.amount_cents === 16500
        && (p4757.efectivo_cents === 16500 || (p4757.efectivo_cents == null && p4757.metodo === 'efectivo'))
        && (p4757.transferencia_cents || 0) === 0
        && condsFix === 0
        && !!disbFix && disbFix.monto_cents === 300000 && disbFix.saldo_cents === 412500 && disbFix.cuota_cents === 16500;
      if (estadoFix) {
        const victorFix = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
        db.tx(() => {
          db.prepare('UPDATE payments SET amount_cents = 16500, efectivo_cents = 16500, transferencia_cents = 0, saldo_antes_cents = 412500, cuotas_antes = 25 WHERE id = 4514').run();
          db.prepare('UPDATE payments SET saldo_antes_cents = 396000, cuotas_antes = 24 WHERE id = 4757').run();
          db.prepare('UPDATE clients SET saldo_cents = 379500, cuotas_restantes = 23 WHERE id = 423').run();
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(victorFix ? victorFix.id : null, 'victor', 6, 423, 'Corrigió un crédito',
              'Carlos Ricardo Sanchez Ledesma: el pago del 08/12/2026 (#4514) se corrigió de $220 a $165 (el crédito es de $3,000, total $4,125, cuota $165; el pago quedó en $220 porque la caja de ese día ya cerró y la pantalla no lo dejaba editar). Saldo $3,740 → $3,795 (restan 23 pagos). También se ajustó el saldo de antes del pago del 09/12 (#4757, $165) a $3,960 para que un futuro «Quitar pago» revierta exacto. Orden de Víctor.');
          db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
            .run(MARCA_FIX_CARLOS, 'aplicado 2026-12-10: pago 4514 220→165, saldo 3740→3795');
        });
        console.log('[fix-carlos-ricardo] Corrección aplicada: pago #4514 de Carlos Ricardo Sanchez Ledesma $220 → $165 (saldo $3,740 → $3,795).');
      } else {
        console.warn('[fix-carlos-ricardo] El estado actual NO coincide con el esperado; no se tocó nada.');
      }
    } catch (e) {
      console.error('[fix-carlos-ricardo] Error al verificar la corrección; no se aplicó:', e && e.message);
    }
  }
}

// =====================================================================
// Corrección única de datos (Víctor, 2026-12-10): el pago del 08/12 de
// Edessa Gomez Martinez (cartera Mayra Isabel) quedó en $495 en
// efectivo, pero en realidad entraron $330 a la cuenta. El crédito es
// Diario de $3,000 (total $4,125, cuota $165, desembolso 27/11/2026)
// y el pago del 09/12 (#4631, $150) ya está bien. Se corrige en una
// sola transacción: el pago #4323 de $495 a $330 (su saldo/cuotas de
// antes no cambian: $3,300 y 20 pagos, porque antes de ese pago solo
// llevaba 5 pagos de $165), el saldo de antes del pago #4631 sube
// $165 (de $2,805 a $2,970, y sus cuotas de antes de 17 a 18, para
// que un futuro «Quitar pago» revierta exacto) y el saldo final pasa
// de $2,655 a $2,820 (restan 17.09 pagos, guardado así porque la app
// guarda saldo ÷ cuota con dos decimales). El recaudado del 08/12 de
// Mayra baja $165 solo, porque las vistas lo calculan de los pagos.
// Corre UNA sola vez (marca en config) y SOLO si el estado actual
// coincide EXACTO con el verificado en producción (nombre exacto,
// cartera 5, monto $3,000, cuota $165, saldo $2,655 —16.09 pagos
// restantes guardados—, pagos #4323 del 08/12 de $495 en efectivo y
// #4631 del 09/12 de $150 en efectivo, que es el ÚNICO pago posterior
// a #4323 de ese crédito —los otros 5 pagos son anteriores y no se
// tocan—, desembolso más reciente $3,000 / $4,125 / $165, sin
// condonaciones); si algo difiere, no toca nada.
{
  const MARCA_FIX_EDESSA = 'fix_edessa_20261210';
  const yaFix = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_EDESSA);
  if (!yaFix) {
    try {
      const cFix = db.prepare("SELECT * FROM clients WHERE id = 68 AND portfolio_id = 5 AND name = 'Edessa Gomez Martinez'").get();
      const p4323 = cFix ? db.prepare('SELECT * FROM payments WHERE id = 4323').get() : null;
      const p4631 = cFix ? db.prepare('SELECT * FROM payments WHERE id = 4631').get() : null;
      const posteriores = cFix ? db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND id > 4323').get(cFix.id).n : -1;
      const totalPagos = cFix ? db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ?').get(cFix.id).n : -1;
      const condsFix = cFix ? db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cFix.id).n : -1;
      const disbFix = cFix ? db.prepare('SELECT * FROM disbursements WHERE client_id = ? ORDER BY id DESC LIMIT 1').get(cFix.id) : null;
      const estadoFix = !!cFix
        && cFix.monto_otorgado_cents === 300000
        && cFix.cuota_cents === 16500
        && cFix.saldo_cents === 265500
        && Math.abs(Number(cFix.cuotas_restantes) - 265500 / 16500) < 0.01
        && !!p4323 && p4323.client_id === 68 && p4323.portfolio_id === 5
        && p4323.day_key === '2026-12-08' && p4323.amount_cents === 49500
        && (p4323.efectivo_cents === 49500 || (p4323.efectivo_cents == null && p4323.metodo === 'efectivo'))
        && (p4323.transferencia_cents || 0) === 0
        && !!p4631 && p4631.client_id === 68 && p4631.portfolio_id === 5
        && p4631.day_key === '2026-12-09' && p4631.amount_cents === 15000
        && (p4631.efectivo_cents === 15000 || (p4631.efectivo_cents == null && p4631.metodo === 'efectivo'))
        && (p4631.transferencia_cents || 0) === 0
        && posteriores === 1 && totalPagos === 7
        && condsFix === 0
        && !!disbFix && disbFix.monto_cents === 300000 && disbFix.saldo_cents === 412500 && disbFix.cuota_cents === 16500;
      if (estadoFix) {
        const victorFix = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
        db.tx(() => {
          db.prepare('UPDATE payments SET amount_cents = 33000, efectivo_cents = 33000, transferencia_cents = 0 WHERE id = 4323').run();
          db.prepare("UPDATE payments SET saldo_antes_cents = saldo_antes_cents + 16500, cuotas_antes = ROUND((saldo_antes_cents + 16500) / 16500.0, 2) WHERE id = 4631").run();
          db.prepare('UPDATE clients SET saldo_cents = 282000, cuotas_restantes = 17.09 WHERE id = 68').run();
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(victorFix ? victorFix.id : null, 'victor', 5, 68, 'Corrigió un crédito',
              'Edessa Gomez Martinez: el pago del 08/12/2026 (#4323) se corrigió de $495 a $330 (el crédito es de $3,000, total $4,125, cuota $165; a la cuenta entraron $330 y el pago quedó capturado en $495 porque la caja de ese día ya cerró y la pantalla no lo dejaba editar). Saldo $2,655 → $2,820 (restan 17.09 pagos). También se ajustó el saldo de antes del pago del 09/12 (#4631, $150) en $165 para que un futuro «Quitar pago» revierta exacto. Orden de Víctor.');
          db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
            .run(MARCA_FIX_EDESSA, 'aplicado 2026-12-10: pago 4323 495→330, saldo 2655→2820');
        });
        console.log('[fix-edessa] Corrección aplicada: pago #4323 de Edessa Gomez Martinez $495 → $330 (saldo $2,655 → $2,820).');
      } else {
        console.warn('[fix-edessa] El estado actual NO coincide con el esperado; no se tocó nada.');
      }
    } catch (e) {
      console.error('[fix-edessa] Error al verificar la corrección; no se aplicó:', e && e.message);
    }
  }
}

// =====================================================================
// Corrección única de datos (Víctor, 2026-12-10): a Elizabeth Galmich
// Llano (cartera Daniel Ficachi) se le dio el crédito el 07/12/2026
// (Diario de $3,000: total $4,125, 25 pagos de $165) y sus pagos le
// tocaban a partir del 08/12, pero quedó registrado un pago el mismo
// día del desembolso (#4173, 07/12, $165 en efectivo, registrado por
// Arturo) que no debió existir. Se elimina SOLO ese pago, en una
// sola transacción: se borra el registro #4173 y se recorre la
// cadena de saldo/cuotas de antes de los pagos posteriores (#4334
// del 08/12, #4594 del 09/12 y #4852 del 10/12, que NO se tocan en
// monto), de modo que el primer pago válido queda el del 08/12 y el
// saldo final pasa de $3,465 a $3,630 (restan 22 pagos). El
// recaudado del 07/12 de la cartera baja $165 solo, porque las
// vistas lo calculan de los pagos y el Corte de ese día sigue
// cuadrando con los registros corregidos. No se puede quitar por
// pantalla porque la caja del 07/12 ya cerró. Corre UNA sola vez
// (marca en config) y SOLO si el estado actual coincide EXACTO con
// el verificado en producción antes de desplegar (cliente 431,
// cartera 2, monto $3,000, cuota $165, saldo $3,465, 21 pagos
// restantes, fecha de desembolso 07/12/2026, exactamente 4 pagos
// #4173/#4334/#4594/#4852 de $165 en efectivo con su cadena de
// saldo de antes $4,125/$3,960/$3,795/$3,630 y cuotas de antes
// 25/24/23/22, el #4173 registrado por Arturo, desembolso
// $3,000/$4,125/$165 del 07/12, sin condonaciones); si algo
// difiere, no toca nada.
{
  const MARCA_FIX_ELIZABETH = 'fix_elizabeth_galmich_20261210';
  const yaFix = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_ELIZABETH);
  if (!yaFix) {
    try {
      const cFix = db.prepare("SELECT * FROM clients WHERE id = 431 AND portfolio_id = 2 AND name = 'Elizabeth Galmich Llano'").get();
      const pagosFix = cFix ? db.prepare('SELECT * FROM payments WHERE client_id = ? ORDER BY id ASC').all(cFix.id) : [];
      const IDS_FIX = [4173, 4334, 4594, 4852];
      const DIAS_FIX = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'];
      const SALDOS_ANTES_FIX = [412500, 396000, 379500, 363000];
      const arturoFix = db.prepare("SELECT id FROM users WHERE username = 'arturo'").get();
      const condsFix = cFix ? db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cFix.id).n : -1;
      const disbFix = cFix ? db.prepare('SELECT * FROM disbursements WHERE client_id = ? ORDER BY id DESC LIMIT 1').get(cFix.id) : null;
      const estadoFix = !!cFix
        && cFix.monto_otorgado_cents === 300000
        && cFix.cuota_cents === 16500
        && cFix.saldo_cents === 346500
        && Math.abs(Number(cFix.cuotas_restantes) - 21) < 0.01
        && cFix.fecha_desembolso === '2026-12-07'
        && !cFix.termino_day_key
        && pagosFix.length === 4
        && pagosFix.every((p, i) => p.id === IDS_FIX[i] && p.portfolio_id === 2
            && p.day_key === DIAS_FIX[i] && p.amount_cents === 16500
            && (p.efectivo_cents === 16500 || (p.efectivo_cents == null && p.metodo === 'efectivo'))
            && (p.transferencia_cents || 0) === 0
            && p.saldo_antes_cents === SALDOS_ANTES_FIX[i]
            && Math.abs(Number(p.cuotas_antes) - (25 - i)) < 0.01)
        && !!arturoFix && pagosFix.length === 4 && pagosFix[0].user_id === arturoFix.id
        && condsFix === 0
        && !!disbFix && disbFix.monto_cents === 300000 && disbFix.saldo_cents === 412500 && disbFix.cuota_cents === 16500
        && disbFix.fecha_desembolso === '2026-12-07' && disbFix.day_key === '2026-12-07';
      if (estadoFix) {
        const victorFix = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
        db.tx(() => {
          db.prepare('DELETE FROM payments WHERE id = 4173').run();
          db.prepare('UPDATE payments SET saldo_antes_cents = 412500, cuotas_antes = 25 WHERE id = 4334').run();
          db.prepare('UPDATE payments SET saldo_antes_cents = 396000, cuotas_antes = 24 WHERE id = 4594').run();
          db.prepare('UPDATE payments SET saldo_antes_cents = 379500, cuotas_antes = 23 WHERE id = 4852').run();
          db.prepare('UPDATE clients SET saldo_cents = 363000, cuotas_restantes = 22 WHERE id = 431').run();
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(victorFix ? victorFix.id : null, 'victor', 2, 431, 'Quitó un pago',
              'Elizabeth Galmich Llano: se eliminó el pago del 07/12/2026 (#4173, $165 en efectivo, registrado por Arturo) porque ese día se le dio el crédito y sus pagos le tocaban a partir del 08/12. Saldo $3,465 → $3,630 (restan 22 pagos); su primer pago válido queda el del 08/12 (#4334). El recaudado del 07/12 de la cartera de Daniel baja $165. Orden de Víctor.');
          db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
            .run(MARCA_FIX_ELIZABETH, 'aplicado 2026-12-10: pago 4173 eliminado, saldo 3465→3630');
        });
        console.log('[fix-elizabeth] Corrección aplicada: pago #4173 (07/12) de Elizabeth Galmich Llano eliminado (saldo $3,465 → $3,630).');
      } else {
        console.warn('[fix-elizabeth] El estado actual NO coincide con el esperado; no se tocó nada.');
      }
    } catch (e) {
      console.error('[fix-elizabeth] Error al verificar la corrección; no se aplicó:', e && e.message);
    }
  }
}

// =====================================================================
// Corrección única de datos (Víctor, 2026-12-16): la cobranza de la
// cartera de Jorge Borvonio (cartera 6) que se capturó en la caja del
// miércoles 2026-12-16 era en realidad la cobranza del martes
// 2026-12-15 (la lista de cobro de Jorge era de ayer y la caja abierta
// era la de hoy). Se pasa TODO lo de esa cobranza del 16/12 al 15/12,
// en una sola transacción y cambiando SOLO el day_key de los
// registros (montos, horas, autores, GPS y los saldos de los clientes
// NO cambian):
//   · los 33 pagos del día (total $8,250.00: 10 registrados por
//     jorgeborvonio por $2,530 y 23 por victor por $5,720),
//   · los 5 «No dio pago» del día (reason 'sin_pago'),
//   · el adelanto de Karla Mariana Gonzalez Bautista,
//   · el egreso manual «corte» de $8,250.00 (la salida de ese dinero;
//     Víctor ordenó moverlo también para que ambas cajas cuadren).
// NO se mueven los desembolsos de las renovaciones de Carlos Andres
// Perez Hernandez ($5,000) y Feliciana Martinez Vidal ($4,000), el
// ingreso manual «ds del dia» (+$9,000) ni las condonaciones de ese
// día ($550 y $880): son operaciones del 16/12. Resultado: la caja
// del 16/12 queda sin pagos (recaudado $0; ingresos $9,000 = egresos
// $9,000; saldo $0) y la del 15/12 suma el recaudado de $8,250 con su
// saldo sin cambio neto (+$8,250 de pagos, −$8,250 del «corte»).
// Corre UNA sola vez (marca en config) y SOLO si el estado actual
// coincide EXACTO con el verificado en producción antes de desplegar
// (los 33 pagos por nombre y monto, los 5 «No dio pago», el adelanto,
// el egreso «corte» y, como contexto, los 2 desembolsos por $9,000,
// el ingreso «ds del dia» y las 2 condonaciones por $1,430; la caja
// del 15/12 existe y está cerrada; y NINGÚN cliente de esos pagos
// tiene ya un pago el 15/12, porque en CF dos pagos del mismo día se
// fusionan en las vistas y se duplicaría el cobro); si algo difiere,
// no toca nada.
{
  const MARCA_FIX_COBRANZA_JORGE = 'fix_cobranza_jorge_20261216';
  const yaFix = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_COBRANZA_JORGE);
  if (!yaFix) {
    try {
      const PID_FIX = 6, DIA_MAL_FIX = '2026-12-16', DIA_BIEN_FIX = '2026-12-15';
      const normFix = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/duartez/g, 'duare');
      const PAGOS_FIX = [
        ['Guadalupe Trejo Rivera', 33000], ['Ma. Magdalena Contreras Hernandez', 33000],
        ['Jose Antonio Cordova Fernandez', 11000], ['Maria Mireya Bautista Govea', 16500],
        ['Fernando David Albino Ortiz', 22000], ['Luis Daniel Pachec Mistega', 22000],
        ['Karla Janette Guillen Hernnadez', 22000], ['Ivan Martinez Dominguez', 44000],
        ['Dulce Alejandra Mundo de la Cruz', 22000], ['Jose Adrian Zeferino Martinez', 27500],
        ['Luis Angel Castellanos Alfonso', 16500], ['Xochitl Patraca Valencia', 27500],
        ['Alejandra Hernandez Hernandez', 16500], ['Elias Baeza Lopez', 16500],
        ['Victor Alfonso Cruz Molina', 16500], ['Maria Aurelia Rodriguez Aguilar', 33000],
        ['Benita Imelda Garcia Lopez', 55000], ['Claudia Vazquez Leon', 11000],
        ['Lucio Alberto Perez Trujillo', 22000], ['Jose Francisco Javier Mc Gregor', 49500],
        ['Carlos Ricardo Sanchez Ledesma', 16500], ['Dulce Maria de la Cruz Regueira', 38500],
        ['Ana Otilia Anastacio Morales', 22000], ['Rosaura Tapia Martinez', 16500],
        ['Pedro Perez Vasquez', 38500], ['Guadalupe Hernandez Antonio', 22000],
        ['Guadalupe Candido de Jesus', 16500], ['Victor Mateo Pucheta', 16500],
        ['Martin Zamudio Chagala', 16500], ['Jorge Luria Villaseca', 33000],
        ['Tomasa Hernandez Hernnadez', 22000], ['Maria Candelaria Duare Nolasco', 33000],
        ['Isidro Rodriguez Aguilar', 16500]
      ];
      const NOPAGO_FIX = ['Rosa Erika Perez Pareds', 'Luis Angel San Juan Saldivar',
        'Jose Luis Barragan Hernandez', 'Karla Yulissa Martinez Torres', 'Manuela Guillen Cruz'];
      const ADELANTO_FIX = 'Karla Mariana Gonzalez Bautista';

      const pagosFix = db.prepare(`SELECT p.*, c.name AS cliente FROM payments p JOIN clients c ON c.id = p.client_id
                                   WHERE p.portfolio_id = ? AND p.day_key = ? ORDER BY p.id ASC`).all(PID_FIX, DIA_MAL_FIX);
      const sumaFix = pagosFix.reduce((t, p) => t + p.amount_cents, 0);
      // Emparejamiento exacto nombre+monto contra la lista verificada.
      const bolsaFix = PAGOS_FIX.map(([n, m]) => ({ clave: normFix(n) + '|' + m, usado: false }));
      let pagosOkFix = pagosFix.length === PAGOS_FIX.length && sumaFix === 825000;
      if (pagosOkFix) {
        for (const p of pagosFix) {
          const clave = normFix(p.cliente) + '|' + p.amount_cents;
          const entrada = bolsaFix.find(e => !e.usado && e.clave === clave);
          if (!entrada) { pagosOkFix = false; break; }
          entrada.usado = true;
        }
      }
      // Sin pagos de esos mismos clientes el día destino (no duplicar).
      let sinChoqueFix = pagosOkFix;
      if (sinChoqueFix) {
        const idsClientesFix = [...new Set(pagosFix.map(p => p.client_id))];
        for (const cid of idsClientesFix) {
          const n = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND day_key = ?').get(cid, DIA_BIEN_FIX).n;
          if (n > 0) { sinChoqueFix = false; break; }
        }
      }
      const nopagosFix = db.prepare(`SELECT np.*, c.name AS cliente FROM no_payments np JOIN clients c ON c.id = np.client_id
                                     WHERE np.portfolio_id = ? AND np.day_key = ? AND np.reason = 'sin_pago' ORDER BY np.id ASC`).all(PID_FIX, DIA_MAL_FIX);
      const nopagoNombresFix = new Set(nopagosFix.map(r => normFix(r.cliente)));
      let nopagoOkFix = nopagosFix.length === NOPAGO_FIX.length
        && NOPAGO_FIX.every(n => nopagoNombresFix.has(normFix(n)));
      if (nopagoOkFix) {
        for (const r of nopagosFix) {
          const n = db.prepare('SELECT COUNT(*) AS n FROM no_payments WHERE client_id = ? AND day_key = ?').get(r.client_id, DIA_BIEN_FIX).n;
          if (n > 0) { nopagoOkFix = false; break; }
        }
      }
      const adelantosFix = db.prepare(`SELECT a.*, c.name AS cliente FROM adelantos a JOIN clients c ON c.id = a.client_id
                                       WHERE a.portfolio_id = ? AND a.day_key = ? ORDER BY a.id ASC`).all(PID_FIX, DIA_MAL_FIX);
      let adelantoOkFix = adelantosFix.length === 1 && normFix(adelantosFix[0].cliente) === normFix(ADELANTO_FIX);
      if (adelantoOkFix) {
        const n = db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(adelantosFix[0].client_id, DIA_BIEN_FIX).n;
        if (n > 0) adelantoOkFix = false;
      }
      const movsFix = db.prepare('SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_FIX, DIA_MAL_FIX);
      const corteFix = movsFix.find(m => m.tipo === 'egreso' && m.monto_cents === 825000 && normFix(m.descripcion) === 'corte') || null;
      const dsFix = movsFix.find(m => m.tipo === 'ingreso' && m.monto_cents === 900000 && normFix(m.descripcion) === 'ds del dia') || null;
      const movsOkFix = movsFix.length === 2 && !!corteFix && !!dsFix;
      const disbFix = db.prepare('SELECT * FROM disbursements WHERE portfolio_id = ? AND day_key = ?').all(PID_FIX, DIA_MAL_FIX);
      const disbOkFix = disbFix.length === 2 && disbFix.reduce((t, d) => t + d.monto_cents, 0) === 900000;
      const condsFix = db.prepare('SELECT * FROM condonaciones WHERE portfolio_id = ? AND day_key = ?').all(PID_FIX, DIA_MAL_FIX);
      const condsOkFix = condsFix.length === 2 && condsFix.reduce((t, c) => t + c.amount_cents, 0) === 143000;
      const cajas15Fix = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND day_key = ?').all(PID_FIX, DIA_BIEN_FIX);
      const caja15OkFix = cajas15Fix.length >= 1 && cajas15Fix.every(c => c.closed_at !== null);
      const estadoFix = pagosOkFix && sinChoqueFix && nopagoOkFix && adelantoOkFix && movsOkFix && disbOkFix && condsOkFix && caja15OkFix;
      if (estadoFix) {
        const victorFix = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
        db.tx(() => {
          const updPagoFix = db.prepare('UPDATE payments SET day_key = ? WHERE id = ?');
          for (const p of pagosFix) updPagoFix.run(DIA_BIEN_FIX, p.id);
          const updNopagoFix = db.prepare('UPDATE no_payments SET day_key = ? WHERE id = ?');
          for (const r of nopagosFix) updNopagoFix.run(DIA_BIEN_FIX, r.id);
          db.prepare('UPDATE adelantos SET day_key = ? WHERE id = ?').run(DIA_BIEN_FIX, adelantosFix[0].id);
          db.prepare('UPDATE movimientos SET day_key = ? WHERE id = ?').run(DIA_BIEN_FIX, corteFix.id);
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(victorFix ? victorFix.id : null, 'victor', PID_FIX, null, 'Corrigió la fecha de la cobranza',
              'Por instrucción de Víctor, la cobranza de la cartera de Jorge Borvonio capturada en la caja del 16/12/2026 se pasó al 15/12/2026, que es el día al que corresponde: 33 pagos por $8,250.00, los 5 «No dio pago» del día, el adelanto de Karla Mariana Gonzalez Bautista y el egreso manual «corte» de $8,250.00. La caja del 16/12 queda sin pagos (recaudado $0; saldo $0: ingreso «ds del dia» $9,000 = desembolsos $9,000) y la del 15/12 suma el recaudado de $8,250 sin cambio neto en su saldo. Los saldos de los clientes no cambian; solo el día de los registros (se conservan horas, autores y GPS).');
          db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
            .run(MARCA_FIX_COBRANZA_JORGE, 'aplicado 2026-12-16: cobranza de Jorge (cartera 6) del 16/12 pasada al 15/12: 33 pagos $8,250 + 5 no pago + 1 adelanto + egreso corte $8,250');
        });
        console.log('[fix-cobranza-jorge] Corrección aplicada: cobranza de Jorge Borvonio del 16/12/2026 pasada al 15/12/2026 (33 pagos $8,250, 5 «No dio pago», 1 adelanto y el egreso «corte» de $8,250).');
      } else {
        console.warn('[fix-cobranza-jorge] El estado actual NO coincide con el esperado; no se tocó nada.',
          JSON.stringify({ pagos: pagosFix.length, suma: sumaFix, pagosOk: pagosOkFix, sinChoque: sinChoqueFix, nopagoOk: nopagoOkFix, adelantoOk: adelantoOkFix, movsOk: movsOkFix, disbOk: disbOkFix, condsOk: condsOkFix, caja15Ok: caja15OkFix }));
      }
    } catch (e) {
      console.error('[fix-cobranza-jorge] Error al verificar la corrección; no se aplicó:', e && e.message);
    }
  }
}

// =====================================================================
// Corrección única v2 (2026-12-16): la cobranza de Jorge Borvonio del
// 16/12 al 15/12, segundo intento. La v1 (bloque anterior) NO se
// aplicó en producción y esta v2 corrige la causa, sin aflojar ni una
// sola guarda de dinero.
//
// DIAGNÓSTICO (evidencia): la v1 abortó por su guarda de la caja del
// día destino — pedía que existiera una fila en `cajas` de la cartera
// 6 con day_key 2026-12-15 y que estuviera cerrada — pero esa caja
// NUNCA existió: las filas de `cajas` solo nacen cuando la cuenta
// maestra abre la caja con su botón (único INSERT INTO cajas, en
// src/app.js) y la del 15/12 de Jorge jamás se abrió (justo por eso
// la cobranza del 15 se capturó el 16 en la caja del 16). En vivo el
// Corte del 15/12 muestra «Apertura: sin registro · Cierre: sin
// cierre», que según aperturaDelDia()/cierreDelDia() (src/stats.js)
// solo ocurre cuando NO hay fila en cajas NI en day_closes para ese
// día. Las demás guardas de la v1 sí coincidían con el estado en vivo
// reverificado (Corte del 16 con los 33 pagos y $8,250; Corte del 15
// en $0). El veredicto de la v1 quedó solo en la consola del servidor.
//
// POR QUÉ LA V2 NO NECESITA LA CAJA DEL 15: la fila de `cajas` no
// interviene en ninguna cifra — recaudado, desembolsado, movimientos
// y saldos del Corte se calculan en src/stats.js filtrando pagos,
// no_payments, desembolsos, condonaciones y movimientos por day_key
// —; la tabla `cajas` solo (a) define el día de trabajo con su ÚNICA
// caja abierta (a ella y solo a ella se captura) y (b) aporta la
// hora/usuario de apertura y cierre al encabezado. Adscribir los
// registros al 15/12 por su day_key basta para que el Corte del 15
// los muestre cuadrados (+$8,250 de pagos, −$8,250 del «corte», saldo
// sin cambio neto) sin inventar ninguna apertura (el propio stats.js
// advierte: a los días sin caja su apertura se muestra «sin
// registro», nunca se inventa una hora). En lugar de la guarda
// imposible, la v2 protege lo que sí importa del día destino: que el
// 15/12 NO sea un día vivo (ninguna caja abierta con ese day_key) y
// que la caja abierta de la cartera sea la del 16/12, de donde sale
// la cobranza.
//
// LAS GUARDAS DE DINERO SON LAS DE LA V1, idénticas: la lista exacta
// de 33 pagos por cliente y monto (total $825,000 centavos), que
// ningún cliente tenga ya pago el 15/12, los 5 «No dio pago» por
// nombre (y sin su marca ya en el 15), el adelanto de Karla Mariana
// Gonzalez Bautista (y sin el suyo en el 15), exactamente 2
// movimientos manuales el 16 (el egreso «corte» de $825,000 y el
// ingreso «ds del dia» de $900,000) y, como contexto, 2 desembolsos
// por $900,000 y 2 condonaciones por $143,000 el 16/12.
//
// VEREDICTO VISIBLE (nuevo): aplique o aborte, la v2 deja UNA entrada
// en la bitácora de la cartera 6 («Aplicó la corrección de fecha de
// la cobranza» o «No aplicó la corrección de fecha de la cobranza»
// con el motivo) y su marca en config, en la misma transacción, una
// sola vez. Si la cobranza ya estaba en el 15/12 (la aplicó la v1 en
// un arranque previo), lo asienta como aplicado sin mover nada.
{
  const MARCA_FIX_JORGE_V2 = 'fix_cobranza_jorge_20261216_v2';
  const MARCA_FIX_JORGE_V1 = 'fix_cobranza_jorge_20261216';
  const yaV2 = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_JORGE_V2);
  if (!yaV2) {
    const PIDV2 = 6, DIA_MAL_V2 = '2026-12-16', DIA_BIEN_V2 = '2026-12-15';
    const normV2 = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/duartez/g, 'duare');
    const PAGOS_V2 = [
      ['Guadalupe Trejo Rivera', 33000], ['Ma. Magdalena Contreras Hernandez', 33000],
      ['Jose Antonio Cordova Fernandez', 11000], ['Maria Mireya Bautista Govea', 16500],
      ['Fernando David Albino Ortiz', 22000], ['Luis Daniel Pachec Mistega', 22000],
      ['Karla Janette Guillen Hernnadez', 22000], ['Ivan Martinez Dominguez', 44000],
      ['Dulce Alejandra Mundo de la Cruz', 22000], ['Jose Adrian Zeferino Martinez', 27500],
      ['Luis Angel Castellanos Alfonso', 16500], ['Xochitl Patraca Valencia', 27500],
      ['Alejandra Hernandez Hernandez', 16500], ['Elias Baeza Lopez', 16500],
      ['Victor Alfonso Cruz Molina', 16500], ['Maria Aurelia Rodriguez Aguilar', 33000],
      ['Benita Imelda Garcia Lopez', 55000], ['Claudia Vazquez Leon', 11000],
      ['Lucio Alberto Perez Trujillo', 22000], ['Jose Francisco Javier Mc Gregor', 49500],
      ['Carlos Ricardo Sanchez Ledesma', 16500], ['Dulce Maria de la Cruz Regueira', 38500],
      ['Ana Otilia Anastacio Morales', 22000], ['Rosaura Tapia Martinez', 16500],
      ['Pedro Perez Vasquez', 38500], ['Guadalupe Hernandez Antonio', 22000],
      ['Guadalupe Candido de Jesus', 16500], ['Victor Mateo Pucheta', 16500],
      ['Martin Zamudio Chagala', 16500], ['Jorge Luria Villaseca', 33000],
      ['Tomasa Hernandez Hernnadez', 22000], ['Maria Candelaria Duare Nolasco', 33000],
      ['Isidro Rodriguez Aguilar', 16500]
    ];
    const NOPAGO_V2 = ['Rosa Erika Perez Pareds', 'Luis Angel San Juan Saldivar',
      'Jose Luis Barragan Hernandez', 'Karla Yulissa Martinez Torres', 'Manuela Guillen Cruz'];
    const ADELANTO_V2 = 'Karla Mariana Gonzalez Bautista';
    const victorV2 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const pagosEnV2 = (dia) => db.prepare(`SELECT p.*, c.name AS cliente FROM payments p JOIN clients c ON c.id = p.client_id
                                           WHERE p.portfolio_id = ? AND p.day_key = ? ORDER BY p.id ASC`).all(PIDV2, dia);
    const nopagosEnV2 = (dia) => db.prepare(`SELECT np.*, c.name AS cliente FROM no_payments np JOIN clients c ON c.id = np.client_id
                                             WHERE np.portfolio_id = ? AND np.day_key = ? AND np.reason = 'sin_pago' ORDER BY np.id ASC`).all(PIDV2, dia);
    const adelantosEnV2 = (dia) => db.prepare(`SELECT a.*, c.name AS cliente FROM adelantos a JOIN clients c ON c.id = a.client_id
                                               WHERE a.portfolio_id = ? AND a.day_key = ? ORDER BY a.id ASC`).all(PIDV2, dia);
    const corteEnV2 = (dia) => db.prepare('SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? AND tipo = ? AND monto_cents = ? ORDER BY id ASC')
      .all(PIDV2, dia, 'egreso', 825000).find(m => normV2(m.descripcion) === 'corte') || null;
    const listaPagosOkV2 = (pagos) => {
      if (pagos.length !== PAGOS_V2.length) return false;
      if (pagos.reduce((t, p) => t + p.amount_cents, 0) !== 825000) return false;
      const bolsa = PAGOS_V2.map(([n, m]) => ({ clave: normV2(n) + '|' + m, usado: false }));
      for (const p of pagos) {
        const e = bolsa.find(x => !x.usado && x.clave === normV2(p.cliente) + '|' + p.amount_cents);
        if (!e) return false;
        e.usado = true;
      }
      return true;
    };
    const listaNopagoOkV2 = (rows) => rows.length === NOPAGO_V2.length
      && NOPAGO_V2.every(n => rows.some(r => normV2(r.cliente) === normV2(n)));
    const veredictoV2 = (accion, detalle, marcaValor) => {
      db.tx(() => {
        db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
          .run(victorV2 ? victorV2.id : null, 'victor', PIDV2, null, accion, detalle);
        db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
          .run(MARCA_FIX_JORGE_V2, marcaValor);
      });
    };
    try {
      // ¿Ya estaba aplicada? (la v1 sí la aplicó en un arranque previo,
      // o el estado destino ya está completo y el origen vacío).
      const adelBienV2 = adelantosEnV2(DIA_BIEN_V2);
      const yaAplicadaV2 = !!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_JORGE_V1)
        || (listaPagosOkV2(pagosEnV2(DIA_BIEN_V2)) && pagosEnV2(DIA_MAL_V2).length === 0
            && listaNopagoOkV2(nopagosEnV2(DIA_BIEN_V2)) && nopagosEnV2(DIA_MAL_V2).length === 0
            && adelBienV2.length === 1 && normV2(adelBienV2[0].cliente) === normV2(ADELANTO_V2) && adelantosEnV2(DIA_MAL_V2).length === 0
            && !!corteEnV2(DIA_BIEN_V2) && !corteEnV2(DIA_MAL_V2));
      if (yaAplicadaV2) {
        veredictoV2('Aplicó la corrección de fecha de la cobranza',
          'La cobranza de la cartera de Jorge Borvonio ya estaba en el 15/12/2026 (la primera versión de esta corrección sí la había aplicado en un arranque anterior); la segunda versión solo lo verificó y no movió nada: los 33 pagos por $8,250.00, los 5 «No dio pago», el adelanto de Karla Mariana Gonzalez Bautista y el egreso «corte» de $8,250.00 están en el 15/12 y el 16/12 quedó sin esa cobranza.',
          'verificado 2026-12-16: la cobranza ya estaba en el 15/12; no se movió nada');
        console.log('[fix-cobranza-jorge-v2] La cobranza ya estaba en el 15/12/2026; no se movió nada.');
      } else {
        const motivosV2 = [];
        const pagosV2 = pagosEnV2(DIA_MAL_V2);
        const pagosOkV2 = listaPagosOkV2(pagosV2);
        if (!pagosOkV2) {
          motivosV2.push(`los pagos del 16/12 no coinciden con los 33 verificados (hay ${pagosV2.length} y suman $${(pagosV2.reduce((t, p) => t + p.amount_cents, 0) / 100).toFixed(2)})`);
        } else {
          let choqueV2 = false;
          for (const cid of [...new Set(pagosV2.map(p => p.client_id))]) {
            if (db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND day_key = ?').get(cid, DIA_BIEN_V2).n > 0) { choqueV2 = true; break; }
          }
          if (choqueV2) motivosV2.push('alguno de esos clientes ya tiene un pago registrado el 15/12 (se duplicaría el cobro)');
        }
        const nopagosV2 = nopagosEnV2(DIA_MAL_V2);
        let nopagoOkV2 = listaNopagoOkV2(nopagosV2);
        if (nopagoOkV2) {
          for (const r of nopagosV2) {
            if (db.prepare('SELECT COUNT(*) AS n FROM no_payments WHERE client_id = ? AND day_key = ?').get(r.client_id, DIA_BIEN_V2).n > 0) { nopagoOkV2 = false; break; }
          }
        }
        if (!nopagoOkV2) motivosV2.push('los «No dio pago» del 16/12 no son los 5 verificados (o alguno ya trae su marca el 15/12)');
        const adelantosV2 = adelantosEnV2(DIA_MAL_V2);
        let adelantoOkV2 = adelantosV2.length === 1 && normV2(adelantosV2[0].cliente) === normV2(ADELANTO_V2);
        if (adelantoOkV2 && db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(adelantosV2[0].client_id, DIA_BIEN_V2).n > 0) adelantoOkV2 = false;
        if (!adelantoOkV2) motivosV2.push('el adelanto del 16/12 no es el de Karla Mariana Gonzalez Bautista (o ya trae su marca el 15/12)');
        const movsV2 = db.prepare('SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PIDV2, DIA_MAL_V2);
        const corteV2 = movsV2.find(m => m.tipo === 'egreso' && m.monto_cents === 825000 && normV2(m.descripcion) === 'corte') || null;
        const dsV2 = movsV2.find(m => m.tipo === 'ingreso' && m.monto_cents === 900000 && normV2(m.descripcion) === 'ds del dia') || null;
        if (!(movsV2.length === 2 && !!corteV2 && !!dsV2)) motivosV2.push('los movimientos manuales del 16/12 no son exactamente el egreso «corte» de $8,250 y el ingreso «ds del dia» de $9,000');
        const disbV2 = db.prepare('SELECT * FROM disbursements WHERE portfolio_id = ? AND day_key = ?').all(PIDV2, DIA_MAL_V2);
        if (!(disbV2.length === 2 && disbV2.reduce((t, d) => t + d.monto_cents, 0) === 900000)) motivosV2.push('los desembolsos del 16/12 no son los 2 verificados por $9,000');
        const condsV2 = db.prepare('SELECT * FROM condonaciones WHERE portfolio_id = ? AND day_key = ?').all(PIDV2, DIA_MAL_V2);
        if (!(condsV2.length === 2 && condsV2.reduce((t, c) => t + c.amount_cents, 0) === 143000)) motivosV2.push('las condonaciones del 16/12 no son las 2 verificadas por $1,430');
        // Guarda del día destino (la que sustituye a la caja del 15 de
        // la v1): el 15/12 no puede ser un día vivo y la caja abierta
        // de la cartera tiene que ser la del 16/12.
        const cajaAbierta15V2 = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND day_key = ? AND closed_at IS NULL').all(PIDV2, DIA_BIEN_V2);
        const abiertaV2 = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PIDV2) || null;
        if (cajaAbierta15V2.length > 0) motivosV2.push('hay una caja ABIERTA con día 15/12 en la cartera: ese día está vivo y no se le mueve nada');
        else if (abiertaV2 && abiertaV2.day_key !== DIA_MAL_V2) motivosV2.push(`la caja abierta de la cartera es del día ${abiertaV2.day_key} y no del 16/12`);

        if (motivosV2.length === 0) {
          db.tx(() => {
            const updPagoV2 = db.prepare('UPDATE payments SET day_key = ? WHERE id = ?');
            for (const p of pagosV2) updPagoV2.run(DIA_BIEN_V2, p.id);
            const updNopagoV2 = db.prepare('UPDATE no_payments SET day_key = ? WHERE id = ?');
            for (const r of nopagosV2) updNopagoV2.run(DIA_BIEN_V2, r.id);
            db.prepare('UPDATE adelantos SET day_key = ? WHERE id = ?').run(DIA_BIEN_V2, adelantosV2[0].id);
            db.prepare('UPDATE movimientos SET day_key = ? WHERE id = ?').run(DIA_BIEN_V2, corteV2.id);
            db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
              .run(victorV2 ? victorV2.id : null, 'victor', PIDV2, null, 'Aplicó la corrección de fecha de la cobranza',
                'Por instrucción de Víctor, la cobranza de la cartera de Jorge Borvonio capturada en la caja del 16/12/2026 se pasó al 15/12/2026, que es el día al que corresponde: 33 pagos por $8,250.00, los 5 «No dio pago» del día, el adelanto de Karla Mariana Gonzalez Bautista y el egreso manual «corte» de $8,250.00. La primera versión de esta corrección no se aplicó porque pedía una caja del 15/12 que nunca existió (esa caja nunca se abrió); como todas las cifras del día se calculan por fecha, los registros quedan adscritos al 15/12 y su Corte los muestra cuadrados (recaudado $8,250, egreso «corte» $8,250, saldo sin cambio neto), y el 16/12 queda sin pagos (recaudado $0; saldo $0: ingreso «ds del dia» $9,000 = desembolsos $9,000). Los saldos de los clientes no cambian; solo el día de los registros (se conservan horas, autores y GPS).');
            db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
              .run(MARCA_FIX_JORGE_V1, 'aplicado por la v2 (fix_cobranza_jorge_20261216_v2) 2026-12-16: la v1 pedía una caja del 15/12 inexistente y nunca aplicó; la v2 movió la cobranza por day_key');
            db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
              .run(MARCA_FIX_JORGE_V2, 'aplicado 2026-12-16: cobranza de Jorge (cartera 6) del 16/12 pasada al 15/12: 33 pagos $8,250 + 5 no pago + 1 adelanto + egreso corte $8,250');
          });
          console.log('[fix-cobranza-jorge-v2] Corrección aplicada: cobranza de Jorge Borvonio del 16/12/2026 pasada al 15/12/2026 (33 pagos $8,250, 5 «No dio pago», 1 adelanto y el egreso «corte» de $8,250).');
        } else {
          veredictoV2('No aplicó la corrección de fecha de la cobranza',
            `Motivo: ${motivosV2.join('; ')}. No se tocó nada: la cobranza de Jorge Borvonio sigue completa en el 16/12/2026.`,
            `no aplicado 2026-12-16: ${motivosV2.join('; ')}`);
          console.warn('[fix-cobranza-jorge-v2] No se aplicó la corrección:', motivosV2.join('; '));
        }
      }
    } catch (e) {
      console.error('[fix-cobranza-jorge-v2] Error al verificar la corrección:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_JORGE_V2)) {
          veredictoV2('No aplicó la corrección de fecha de la cobranza',
            `Motivo: error interno al verificar la corrección (${e && e.message}). No se tocó nada: la cobranza de Jorge Borvonio sigue completa en el 16/12/2026.`,
            `no aplicado 2026-12-16: error interno al verificar (${e && e.message})`);
        }
      } catch (e2) {
        console.error('[fix-cobranza-jorge-v2] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Corrección única de datos (Víctor, 2026-12-16): dos pagos de AYER
// (2026-12-15) de la cartera de Daniel Ficachi (cartera 2) quedaron
// capturados por menos de lo que cada clienta pagó en realidad, y la
// app ya no deja editarlos porque «Editar pago» solo trabaja sobre
// el día de la caja abierta:
//   · Reyna Ventura Martinez (cliente 100): su pago del 15/12 (#5669,
//     $440 en efectivo, registrado por daniel a las 17:19) debe ser
//     de $880. Saldo verificado en vivo: $4,440 → debe quedar $4,000.
//   · Olga Lidia Escandon Miguel (cliente 88): su pago del 15/12
//     (#5642, $220 en efectivo, registrado por daniel a las 16:22)
//     debe ser de $260. Saldo verificado: $920 → debe quedar $880.
// La corrección reproduce EXACTO lo que hace POST /pago/:id/editar:
// cambia el monto del registro único del día (en CF los pagos de un
// cliente en un día viven en UN solo registro) y recalcula el saldo
// desde el saldo de ANTES del pago (saldo_antes_cents), conservando
// hora, autor, método, descripción y GPS; el recaudado del Corte del
// 15/12 de Daniel sube $480 entre los dos. Ninguna de las dos pagó
// hoy 16/12. Corre UNA sola vez (marca en config) y SOLO si el
// estado actual coincide EXACTO con el verificado en vivo (cliente,
// cartera, folio, monto, efectivo, autor, saldo de antes y saldo
// actual de cada una, y que ninguna tenga un pago posterior ni una
// condonación encima); si algo difiere, no toca el dinero. Aplique
// o aborte, el veredicto queda asentado en la bitácora de la
// cartera 2, como en el fix de Jorge de hoy.
{
  const MARCA_FIX_PAGOS_DANIEL = 'fix_pagos_daniel_20261216';
  const yaFixD = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_PAGOS_DANIEL);
  if (!yaFixD) {
    const PID_D = 2, DIA_D = '2026-12-15', HOY_D = '2026-12-16';
    const normD = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const fmtD = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const CASOS_D = [
      { clienteId: 100, nombre: 'Reyna Ventura Martinez', pagoId: 5669, antes: 44000, nuevo: 88000, saldoAntes: 488000, saldoActual: 444000, saldoNuevo: 400000 },
      { clienteId: 88, nombre: 'Olga Lidia Escandon Miguel', pagoId: 5642, antes: 22000, nuevo: 26000, saldoAntes: 114000, saldoActual: 92000, saldoNuevo: 88000 }
    ];
    const victorD = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const danielD = db.prepare("SELECT id FROM users WHERE username = 'daniel'").get();
    const veredictoD = (accion, detalle, marcaValor) => {
      db.tx(() => {
        db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
          .run(victorD ? victorD.id : null, 'victor', PID_D, null, accion, detalle);
        db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
          .run(MARCA_FIX_PAGOS_DANIEL, marcaValor);
      });
    };
    const leerCasoD = (caso) => {
      const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(caso.clienteId);
      const pagosDia = cli ? db.prepare('SELECT * FROM payments WHERE client_id = ? AND day_key = ? ORDER BY id ASC').all(caso.clienteId, DIA_D) : [];
      const pago = pagosDia.length === 1 ? pagosDia[0] : null;
      return { cli, pagosDia, pago };
    };
    try {
      // ¿Ya estaba aplicada? (ambos pagos ya en su monto nuevo y los
      // saldos ya en su valor final: no se mueve nada, solo se asienta).
      const yaAplicadaD = CASOS_D.every((caso) => {
        const { cli, pago } = leerCasoD(caso);
        return !!cli && !!pago && pago.amount_cents === caso.nuevo && cli.saldo_cents === caso.saldoNuevo;
      });
      if (yaAplicadaD) {
        veredictoD('Aplicó la corrección de pagos de Daniel',
          'Los pagos del 15/12/2026 de Reyna Ventura Martinez ($880) y Olga Lidia Escandon Miguel ($260), de la cartera de Daniel Ficachi, ya estaban corregidos; esta corrección solo lo verificó y no movió nada. Saldos: Reyna $4,000.00 y Olga $880.00.',
          'verificado 2026-12-16: los pagos ya estaban corregidos; no se movió nada');
        console.log('[fix-pagos-daniel] Los pagos ya estaban corregidos; no se movió nada.');
      } else {
        const motivosD = [];
        const listosD = [];
        for (const caso of CASOS_D) {
          const { cli, pagosDia, pago } = leerCasoD(caso);
          const etiqueta = `${caso.nombre} (cliente ${caso.clienteId})`;
          if (!cli || cli.portfolio_id !== PID_D || normD(cli.name) !== normD(caso.nombre)) {
            motivosD.push(`no se encontró a ${etiqueta} en la cartera 2`);
            continue;
          }
          if (cli.saldo_cents !== caso.saldoActual) motivosD.push(`el saldo de ${etiqueta} es ${fmtD(cli.saldo_cents)} y no los ${fmtD(caso.saldoActual)} verificados`);
          if (pagosDia.length !== 1 || !pago) {
            motivosD.push(`${etiqueta} tiene ${pagosDia.length} pagos el 15/12 y debía tener exactamente 1`);
            continue;
          }
          if (pago.id !== caso.pagoId || pago.portfolio_id !== PID_D
              || pago.amount_cents !== caso.antes
              || pago.metodo !== 'efectivo'
              || !(pago.efectivo_cents === caso.antes || (pago.efectivo_cents == null && pago.metodo === 'efectivo'))
              || (pago.transferencia_cents || 0) !== 0
              || pago.saldo_antes_cents !== caso.saldoAntes
              || !danielD || pago.user_id !== danielD.id) {
            motivosD.push(`el pago del 15/12 de ${etiqueta} no coincide con el verificado (folio #${caso.pagoId}, ${fmtD(caso.antes)} en efectivo, registrado por daniel, saldo de antes ${fmtD(caso.saldoAntes)})`);
            continue;
          }
          // El recálculo desde el saldo de antes (la fórmula de
          // «Editar pago») debe caer EXACTO en el saldo final verificado.
          if (Math.max(0, pago.saldo_antes_cents - caso.nuevo) !== caso.saldoNuevo) {
            motivosD.push(`el recálculo de ${etiqueta} no cae en el saldo final verificado de ${fmtD(caso.saldoNuevo)}`);
            continue;
          }
          const pagosHoy = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND day_key = ?').get(caso.clienteId, HOY_D).n;
          if (pagosHoy > 0) motivosD.push(`${etiqueta} ya tiene un pago hoy 16/12 y esta corrección partía de que no lo tenía`);
          const posteriores = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND id > ?').get(caso.clienteId, pago.id).n;
          if (posteriores > 0) motivosD.push(`${etiqueta} tiene un pago posterior al del 15/12; primero se corrige ese`);
          const condPosterior = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ? AND day_key = ? AND created_at >= ?').get(caso.clienteId, DIA_D, pago.created_at).n;
          if (condPosterior > 0) motivosD.push(`${etiqueta} tiene una condonación del 15/12 registrada después de su pago; primero se cancela esa`);
          listosD.push({ caso, cli, pago });
        }
        if (motivosD.length === 0 && listosD.length === CASOS_D.length) {
          db.tx(() => {
            for (const { caso, cli, pago } of listosD) {
              const nuevoSaldo = Math.max(0, pago.saldo_antes_cents - caso.nuevo);
              const nuevasCuotas = nuevoSaldo === 0 ? 0 : Math.round((nuevoSaldo / cli.cuota_cents) * 100) / 100;
              let terminoDay = cli.termino_day_key;
              let terminoMotivo = cli.termino_motivo;
              if (nuevoSaldo === 0) terminoDay = pago.day_key;
              else if (terminoDay === pago.day_key && terminoMotivo !== 'condonacion') { terminoDay = null; terminoMotivo = null; }
              db.prepare('UPDATE payments SET amount_cents = ?, efectivo_cents = ?, transferencia_cents = 0, metodo = ? WHERE id = ?')
                .run(caso.nuevo, caso.nuevo, 'efectivo', pago.id);
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ?, termino_motivo = ? WHERE id = ?')
                .run(nuevoSaldo, nuevasCuotas, terminoDay, terminoMotivo, cli.id);
              db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                .run(victorD ? victorD.id : null, 'victor', PID_D, cli.id, 'Editó un pago',
                  `${cli.name}: ${fmtD(caso.antes)} → ${fmtD(caso.nuevo)} (pago #${pago.id} del 15/12/2026, en efectivo; corrección por instrucción de Víctor porque la app solo permite editar pagos del día de la caja abierta; el saldo quedó en ${fmtD(nuevoSaldo)})`,
                  pago.lat, pago.lng);
            }
            db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
              .run(victorD ? victorD.id : null, 'victor', PID_D, null, 'Aplicó la corrección de pagos de Daniel',
                'Por instrucción de Víctor se corrigieron dos pagos del 15/12/2026 de la cartera de Daniel Ficachi que quedaron capturados por menos: Reyna Ventura Martinez, pago #5669 de $440.00 a $880.00 (saldo $4,440.00 → $4,000.00), y Olga Lidia Escandon Miguel, pago #5642 de $220.00 a $260.00 (saldo $920.00 → $880.00), ambos en efectivo y registrados por daniel. Se conservan hora, autor y GPS de cada pago; el recaudado del Corte del 15/12 de Daniel sube $480.00.');
            db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
              .run(MARCA_FIX_PAGOS_DANIEL, 'aplicado 2026-12-16: pagos de Daniel (cartera 2) del 15/12 corregidos: Reyna #5669 $440→$880 (saldo $4,440→$4,000), Olga #5642 $220→$260 (saldo $920→$880)');
          });
          console.log('[fix-pagos-daniel] Corrección aplicada: Reyna #5669 $440 → $880 (saldo $4,000) y Olga #5642 $220 → $260 (saldo $880).');
        } else {
          if (motivosD.length === 0) motivosD.push('no se pudieron verificar los dos casos completos');
          veredictoD('No aplicó la corrección de pagos de Daniel',
            `Motivo: ${motivosD.join('; ')}. No se tocó nada: los pagos del 15/12/2026 de Reyna Ventura Martinez y Olga Lidia Escandon Miguel (cartera de Daniel Ficachi) siguen como estaban.`,
            `no aplicado 2026-12-16: ${motivosD.join('; ')}`);
          console.warn('[fix-pagos-daniel] No se aplicó la corrección:', motivosD.join('; '));
        }
      }
    } catch (e) {
      console.error('[fix-pagos-daniel] Error al verificar la corrección:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_PAGOS_DANIEL)) {
          veredictoD('No aplicó la corrección de pagos de Daniel',
            `Motivo: error interno al verificar la corrección (${e && e.message}). No se tocó nada: los pagos del 15/12/2026 de Reyna Ventura Martinez y Olga Lidia Escandon Miguel siguen como estaban.`,
            `no aplicado 2026-12-16: error interno al verificar (${e && e.message})`);
        }
      } catch (e2) {
        console.error('[fix-pagos-daniel] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Renombre único de cartera (Víctor, 2026-12-21): la cartera 7 pasa de
// asesor y su nombre guardado en `portfolios` cambia de «Luis Nicida»
// a «Antonio Eslava». SOLO cambia ese nombre: no se toca la cuenta de
// usuario de Luis ni la de Antonio, ni clientes, créditos, pagos,
// cajas ni ninguna otra cartera. Corre UNA sola vez (marca en config)
// y SOLO si la cartera 7 se llama exactamente «Luis Nicida»; si ya se
// llama «Antonio Eslava» solo lo verifica y lo asienta, y si trae
// cualquier otro nombre no toca nada. En todos los casos el veredicto
// (aplicado o abortado, con el motivo) queda en la bitácora de la
// cartera 7, porque los logs de Render no son accesibles.
{
  const MARCA_FIX_RENOMBRE = 'fix_renombre_cartera7_20261221';
  const yaFixR = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_RENOMBRE);
  if (!yaFixR) {
    const PID_R = 7, ANTES_R = 'Luis Nicida', NUEVO_R = 'Antonio Eslava';
    const victorR = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const veredictoR = (accion, detalle, marcaValor) => {
      db.tx(() => {
        db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
          .run(victorR ? victorR.id : null, 'victor', PID_R, null, accion, detalle);
        db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
          .run(MARCA_FIX_RENOMBRE, marcaValor);
      });
    };
    try {
      const carteraR = db.prepare('SELECT * FROM portfolios WHERE id = ?').get(PID_R);
      if (!carteraR) {
        veredictoR('No aplicó el renombre de la cartera 7',
          'Motivo: no existe una cartera con id 7. No se tocó nada: ninguna cartera cambió de nombre.',
          'no aplicado 2026-12-21: no existe la cartera 7');
        console.warn('[fix-renombre-cartera7] No se aplicó: no existe la cartera 7.');
      } else if (carteraR.name === NUEVO_R) {
        veredictoR('Verificó el renombre de la cartera 7',
          'La cartera 7 ya se llamaba «Antonio Eslava»; este ajuste solo lo verificó y no movió nada.',
          'verificado 2026-12-21: la cartera 7 ya se llamaba Antonio Eslava; no se movió nada');
        console.log('[fix-renombre-cartera7] La cartera 7 ya se llamaba «Antonio Eslava»; no se movió nada.');
      } else if (carteraR.name === ANTES_R) {
        db.tx(() => {
          db.prepare('UPDATE portfolios SET name = ? WHERE id = ? AND name = ?')
            .run(NUEVO_R, PID_R, ANTES_R);
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(victorR ? victorR.id : null, 'victor', PID_R, null, 'Renombró la cartera',
              'Por instrucción de Víctor, la cartera 7 cambió de nombre: «Luis Nicida» → «Antonio Eslava» (la cartera pasa a otro asesor). Solo cambió el nombre de la cartera: no se tocaron cuentas de usuario, clientes, créditos, pagos ni cajas.');
          db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
            .run(MARCA_FIX_RENOMBRE, 'aplicado 2026-12-21: cartera 7 renombrada de «Luis Nicida» a «Antonio Eslava»');
        });
        console.log('[fix-renombre-cartera7] Cartera 7 renombrada: «Luis Nicida» → «Antonio Eslava».');
      } else {
        veredictoR('No aplicó el renombre de la cartera 7',
          `Motivo: la cartera 7 se llama «${carteraR.name}» y este ajuste solo aplica si se llama exactamente «Luis Nicida». No se tocó nada: la cartera sigue con su nombre actual.`,
          `no aplicado 2026-12-21: la cartera 7 se llama «${carteraR.name}» y no «Luis Nicida»`);
        console.warn('[fix-renombre-cartera7] No se aplicó: la cartera 7 se llama «' + carteraR.name + '».');
      }
    } catch (e) {
      console.error('[fix-renombre-cartera7] Error al verificar el renombre:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_RENOMBRE)) {
          veredictoR('No aplicó el renombre de la cartera 7',
            `Motivo: error interno al verificar el renombre (${e && e.message}). No se tocó nada: la cartera 7 sigue con su nombre actual.`,
            `no aplicado 2026-12-21: error interno al verificar (${e && e.message})`);
        }
      } catch (e2) {
        console.error('[fix-renombre-cartera7] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Retiro único de 12 créditos de la cartera 7 (Víctor, 2026-12-21): la
// cartera que era de Luis Nicida (hoy «Antonio Eslava») pasa de asesor
// y Víctor ordenó QUITAR de ella a 12 clientas/clientes que NO vienen
// en la hoja del empleador. Se usa el mecanismo propio de la app para
// dar de baja un crédito conservando su historial: la CONDONACIÓN
// total, con los mismos registros y efectos del flujo normal de
// condonar (POST /cliente/:id/condonar): renglón en `condonaciones`
// con el saldo de antes y las cuotas de antes, saldo en $0 con
// termino_day_key = día de la caja y termino_motivo = 'condonacion',
// se quita la marca «No dio pago» de ese día si la hubiera, y asiento
// «Condonó deuda» en la bitácora por cada clienta. Motivo asentado:
// «Retiro de la cartera por cambio de asesor». Fecha: 2026-12-21.
//
// Guardas estrictas (todo en UNA sola transacción):
// - La condonación normal exige caja abierta y usa SU day_key: si la
//   cartera 7 no trae caja abierta, o su día no es 2026-12-21, no se
//   toca NADA y el veredicto lo dice.
// - Cada nombre debe coincidir EXACTO con UN crédito ACTIVO de la
//   cartera 7 y su saldo actual debe ser EXACTAMENTE el verificado en
//   vivo por Víctor hoy (lista abajo, en centavos). Si alguno no
//   coincide (no está, ya terminó, hay dos activos con ese nombre o
//   el saldo difiere —p. ej. porque le registraron un pago después de
//   la verificación—), ESE no se toca y queda asentado el motivo.
// - NO se toca a Ana Moreno Muñoz (ninguno de sus dos créditos) ni a
//   ningún otro cliente: la lista es cerrada.
// El veredicto completo (cuáles aplicaron y cuáles no, con montos, y
// los totales de la cartera antes y después) queda en la bitácora de
// la cartera 7, porque los logs de Render no son accesibles. Corre
// UNA sola vez (marca en config).
{
  const MARCA_FIX_RETIRO = 'fix_retiro_cartera7_20261221';
  const yaFixT = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_RETIRO);
  if (!yaFixT) {
    const PID_T = 7, DIA_T = '2026-12-21', MOTIVO_T = 'Retiro de la cartera por cambio de asesor';
    // [nombre exacto, saldo verificado en centavos] — total $24,910.00.
    const LISTA_T = [
      ['Mayela Torres Nazario', 82000],
      ['Rosa Martinez Gomez', 98000],
      ['Jose Rodolfo Morgan Hernandez', 130500],
      ['Beatriz Francisco Martinez', 108000],
      ['Dalizay Cruz Huervo', 114000],
      ['Alicia Vidaña Magaña', 264000],
      ['Samia Guadalupe Garcia Hernandez', 412500],
      ['Irene Rueda Villaseca', 37000],
      ['Norma Bautista Melendez', 95000],
      ['Sofia Luria Francisco', 245000],
      ['Martha Beatriz Santos Cruz', 307000],
      ['Virginia Alfonso Cristobal', 598000],
    ];
    const victorT = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidT = victorT ? victorT.id : null;
    const dineroT = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const asentarT = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidT, 'victor', PID_T, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
        .run(MARCA_FIX_RETIRO, marcaValor);
    };
    try {
      db.tx(() => {
        // Día de trabajo de la cartera 7 = day_key de su caja abierta
        // (la misma consulta de stats.diaDeTrabajo / cajaAbierta).
        const cajaT = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_T);
        if (!cajaT || cajaT.day_key !== DIA_T) {
          const motivoCaja = !cajaT
            ? 'la cartera 7 no tiene caja abierta (la condonación normal exige caja abierta y no se puede registrar sin ella)'
            : `la caja abierta de la cartera 7 es del día ${cajaT.day_key} y no del ${DIA_T}`;
          asentarT('No aplicó el retiro de créditos de la cartera 7',
            `Motivo: ${motivoCaja}. No se tocó nada: los 12 créditos de la orden de Víctor siguen activos en la cartera 7.`,
            `no aplicado 2026-12-21: ${motivoCaja}`);
          console.warn('[fix-retiro-cartera7] No se aplicó: ' + motivoCaja + '.');
          return;
        }
        const antesT = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_T);
        const aplicadosT = [], noAplicadosT = [];
        let totalT = 0;
        for (const [nombreT, saldoEspT] of LISTA_T) {
          const filasT = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND name = ?').all(PID_T, nombreT);
          const activosT = filasT.filter(f => !f.termino_day_key);
          if (!filasT.length) {
            noAplicadosT.push(`${nombreT} — no se encontró ningún cliente con ese nombre exacto en la cartera 7`);
            continue;
          }
          if (!activosT.length) {
            noAplicadosT.push(`${nombreT} — ya no está activo (terminó el ${filasT[0].termino_day_key})`);
            continue;
          }
          if (activosT.length > 1) {
            noAplicadosT.push(`${nombreT} — hay ${activosT.length} créditos activos con ese nombre y no se toca ninguno por ambiguo`);
            continue;
          }
          const cliT = activosT[0];
          if (cliT.saldo_cents !== saldoEspT) {
            noAplicadosT.push(`${nombreT} — su saldo actual es ${dineroT(cliT.saldo_cents)} y no ${dineroT(saldoEspT)} (pudo registrarse un pago después de la verificación)`);
            continue;
          }
          // Condonación total, idéntica al flujo normal de la app
          // (aplicarCondonacionAlCliente + renglón en condonaciones +
          // quitar la marca «No dio pago» del día + bitácora).
          db.prepare('UPDATE clients SET saldo_cents = 0, cuotas_restantes = 0, termino_day_key = ?, termino_motivo = ? WHERE id = ?')
            .run(DIA_T, 'condonacion', cliT.id);
          db.prepare('INSERT INTO condonaciones (client_id, portfolio_id, day_key, amount_cents, descripcion, user_id, saldo_antes_cents, cuotas_antes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(cliT.id, PID_T, DIA_T, saldoEspT, MOTIVO_T, uidT, cliT.saldo_cents, cliT.cuotas_restantes);
          db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(cliT.id, DIA_T);
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidT, 'victor', PID_T, cliT.id, 'Condonó deuda', `${nombreT}: ${dineroT(saldoEspT)} · ${MOTIVO_T}`);
          aplicadosT.push(`${nombreT} (${dineroT(saldoEspT)})`);
          totalT += saldoEspT;
        }
        const despuesT = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_T);
        const detalleT = [
          `Orden de Víctor (2026-12-21): quitar de la cartera 7 (la que pasa a Antonio Eslava) a 12 créditos que no vienen en la hoja del empleador, por condonación total con motivo «${MOTIVO_T}».`,
          `Aplicados (${aplicadosT.length}, ${dineroT(totalT)}): ${aplicadosT.length ? aplicadosT.join('; ') : 'ninguno'}.`,
          noAplicadosT.length ? `No aplicados (${noAplicadosT.length}): ${noAplicadosT.join('; ')}.` : 'Sin casos no aplicados.',
          `Cartera 7 antes: ${antesT.n} créditos activos, ${dineroT(antesT.s)} de saldo. Después: ${despuesT.n} créditos activos, ${dineroT(despuesT.s)} de saldo.`,
          'No se tocó a Ana Moreno Muñoz ni a ningún otro cliente, ni pagos, ni cajas, ni cuentas.',
        ].join(' ');
        asentarT(aplicadosT.length ? 'Retiró créditos de la cartera 7 (condonación)' : 'No aplicó el retiro de créditos de la cartera 7',
          detalleT,
          `aplicado 2026-12-21: ${aplicadosT.length} de 12 condonados (${dineroT(totalT)}); no aplicados: ${noAplicadosT.length}; cartera 7 queda con ${despuesT.n} activos y ${dineroT(despuesT.s)} de saldo`);
        console.log(`[fix-retiro-cartera7] Aplicados ${aplicadosT.length} de 12 (${dineroT(totalT)}); no aplicados ${noAplicadosT.length}. Cartera 7: ${despuesT.n} activos, ${dineroT(despuesT.s)}.`);
      });
    } catch (e) {
      console.error('[fix-retiro-cartera7] Error al verificar/aplicar el retiro:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_RETIRO)) {
          db.tx(() => {
            asentarT('No aplicó el retiro de créditos de la cartera 7',
              `Motivo: error interno al verificar/aplicar el retiro (${e && e.message}). La transacción se revirtió completa: no se condonó a nadie de la lista y la cartera 7 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-retiro-cartera7] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Retiro único de 7 créditos de la cartera 8 — Rafaela Ficachi
// (Víctor, 2026-12-21): son los créditos activos de esa cartera que
// NO aparecen en el reporte de gestión del empleador (cruce app vs
// reporte «Gestión de cobranza 18-12», pestañas Diario/Semanal/2x15,
// verificado en vivo hoy). Víctor ordenó quitarlos, con el mismo
// mecanismo del retiro de la cartera 7 de hoy: la CONDONACIÓN total
// replicando el flujo normal de la app (POST /cliente/:id/condonar):
// renglón en `condonaciones` con el saldo y las cuotas de antes,
// saldo en $0 con termino_day_key = día de la caja abierta y
// termino_motivo = 'condonacion', se quita la marca «No dio pago» de
// ese día si la hubiera, y asiento «Condonó deuda» en la bitácora por
// cada persona. Motivo asentado: «Retiro de la cartera: no aparece
// en el reporte de gestión». Fecha: 2026-12-21.
//
// Guardas estrictas (todo en UNA sola transacción):
// - La cartera 8 debe traer caja abierta y su día debe ser
//   2026-12-21; si no, no se toca NADA y el veredicto lo dice.
// - Cada nombre debe coincidir EXACTO con UN crédito ACTIVO de la
//   cartera 8 y su saldo actual debe ser EXACTAMENTE el verificado
//   en vivo hoy (lista abajo, en centavos). Si alguno difiere (p.
//   ej. le registraron un pago después de la verificación), ESE no
//   se toca y queda asentado el motivo.
// - La lista es CERRADA: Manuel Segovia Aleman también falta en el
//   reporte, pero Víctor NO lo incluyó en esta orden y no se toca,
//   igual que a ningún otro cliente.
// El veredicto completo (cuáles aplicaron y cuáles no, con montos, y
// los totales de la cartera antes y después) queda en la bitácora de
// la cartera 8, porque los logs de Render no son accesibles. Corre
// UNA sola vez (marca en config).
{
  const MARCA_FIX_RETIRO8 = 'fix_retiro_cartera8_20261221';
  const yaFixR = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_RETIRO8);
  if (!yaFixR) {
    const PID_R = 8, DIA_R = '2026-12-21', MOTIVO_R = 'Retiro de la cartera: no aparece en el reporte de gestión';
    // [nombre exacto, saldo verificado en centavos] — total $13,690.00.
    const LISTA_R = [
      ['Damaris Jael Gomez Dominguez', 252000],
      ['Yesenia Patricia Gomez Garcia', 317000],
      ['Maria del Rosario Montillo Gan', 188000],
      ['Juneisi Sarai Pacheco Gonzalez', 7000],
      ['Rosa Sanchez Castillo', 57000],
      ['Rosa Alicia Herrera Cobos', 258000],
      ['Gilberto Torres Hernandez', 290000],
    ];
    const victorR = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidR = victorR ? victorR.id : null;
    const dineroR = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const asentarR = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidR, 'victor', PID_R, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
        .run(MARCA_FIX_RETIRO8, marcaValor);
    };
    try {
      db.tx(() => {
        // Día de trabajo de la cartera 8 = day_key de su caja abierta
        // (la misma consulta de stats.diaDeTrabajo / cajaAbierta).
        const cajaR = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_R);
        if (!cajaR || cajaR.day_key !== DIA_R) {
          const motivoCajaR = !cajaR
            ? 'la cartera 8 no tiene caja abierta (la condonación normal exige caja abierta y no se puede registrar sin ella)'
            : `la caja abierta de la cartera 8 es del día ${cajaR.day_key} y no del ${DIA_R}`;
          asentarR('No aplicó el retiro de créditos de la cartera 8',
            `Motivo: ${motivoCajaR}. No se tocó nada: los 7 créditos de la orden de Víctor siguen activos en la cartera 8 (Rafaela Ficachi).`,
            `no aplicado 2026-12-21: ${motivoCajaR}`);
          console.warn('[fix-retiro-cartera8] No se aplicó: ' + motivoCajaR + '.');
          return;
        }
        const antesR = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_R);
        const aplicadosR = [], noAplicadosR = [];
        let totalR = 0;
        for (const [nombreR, saldoEspR] of LISTA_R) {
          const filasR = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND name = ?').all(PID_R, nombreR);
          const activosR = filasR.filter(f => !f.termino_day_key);
          if (!filasR.length) {
            noAplicadosR.push(`${nombreR} — no se encontró ningún cliente con ese nombre exacto en la cartera 8`);
            continue;
          }
          if (!activosR.length) {
            noAplicadosR.push(`${nombreR} — ya no está activo (terminó el ${filasR[0].termino_day_key})`);
            continue;
          }
          if (activosR.length > 1) {
            noAplicadosR.push(`${nombreR} — hay ${activosR.length} créditos activos con ese nombre y no se toca ninguno por ambiguo`);
            continue;
          }
          const cliR = activosR[0];
          if (cliR.saldo_cents !== saldoEspR) {
            noAplicadosR.push(`${nombreR} — su saldo actual es ${dineroR(cliR.saldo_cents)} y no ${dineroR(saldoEspR)} (pudo registrarse un pago después de la verificación)`);
            continue;
          }
          // Condonación total, idéntica al flujo normal de la app
          // (aplicarCondonacionAlCliente + renglón en condonaciones +
          // quitar la marca «No dio pago» del día + bitácora).
          db.prepare('UPDATE clients SET saldo_cents = 0, cuotas_restantes = 0, termino_day_key = ?, termino_motivo = ? WHERE id = ?')
            .run(DIA_R, 'condonacion', cliR.id);
          db.prepare('INSERT INTO condonaciones (client_id, portfolio_id, day_key, amount_cents, descripcion, user_id, saldo_antes_cents, cuotas_antes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(cliR.id, PID_R, DIA_R, saldoEspR, MOTIVO_R, uidR, cliR.saldo_cents, cliR.cuotas_restantes);
          db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(cliR.id, DIA_R);
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidR, 'victor', PID_R, cliR.id, 'Condonó deuda', `${nombreR}: ${dineroR(saldoEspR)} · ${MOTIVO_R}`);
          aplicadosR.push(`${nombreR} (${dineroR(saldoEspR)})`);
          totalR += saldoEspR;
        }
        const despuesR = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_R);
        const detalleR = [
          `Orden de Víctor (2026-12-21): quitar de la cartera 8 (Rafaela Ficachi) a 7 créditos activos que no aparecen en el reporte de gestión del empleador, por condonación total con motivo «${MOTIVO_R}».`,
          `Aplicados (${aplicadosR.length}, ${dineroR(totalR)}): ${aplicadosR.length ? aplicadosR.join('; ') : 'ninguno'}.`,
          noAplicadosR.length ? `No aplicados (${noAplicadosR.length}): ${noAplicadosR.join('; ')}.` : 'Sin casos no aplicados.',
          `Cartera 8 antes: ${antesR.n} créditos activos, ${dineroR(antesR.s)} de saldo. Después: ${despuesR.n} créditos activos, ${dineroR(despuesR.s)} de saldo.`,
          'No se tocó a Manuel Segovia Aleman (Víctor no lo incluyó en la orden) ni a ningún otro cliente, ni pagos, ni cajas, ni cuentas.',
        ].join(' ');
        asentarR(aplicadosR.length ? 'Retiró créditos de la cartera 8 (condonación)' : 'No aplicó el retiro de créditos de la cartera 8',
          detalleR,
          `aplicado 2026-12-21: ${aplicadosR.length} de 7 condonados (${dineroR(totalR)}); no aplicados: ${noAplicadosR.length}; cartera 8 queda con ${despuesR.n} activos y ${dineroR(despuesR.s)} de saldo`);
        console.log(`[fix-retiro-cartera8] Aplicados ${aplicadosR.length} de 7 (${dineroR(totalR)}); no aplicados ${noAplicadosR.length}. Cartera 8: ${despuesR.n} activos, ${dineroR(despuesR.s)}.`);
      });
    } catch (e) {
      console.error('[fix-retiro-cartera8] Error al verificar/aplicar el retiro:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_RETIRO8)) {
          db.tx(() => {
            asentarR('No aplicó el retiro de créditos de la cartera 8',
              `Motivo: error interno al verificar/aplicar el retiro (${e && e.message}). La transacción se revirtió completa: no se condonó a nadie de la lista y la cartera 8 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-retiro-cartera8] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Corrección única de datos (Víctor, 2026-12-21): la cobranza que
// Jorge Borvonio (cartera 6) registró HOY lunes 2026-12-21 por la
// mañana es en realidad la cobranza del VIERNES 2026-12-18 (ese día
// la cartera no capturó en la app: solo quedó asentado el egreso
// manual «Corte» de $7,810.00, que YA está en el 18/12 y NO se toca).
// Víctor ordenó pasarle la fecha a los registros de hoy para que el
// viernes quede con su cobranza y el lunes 21/12 quede limpio para
// ingresar los pagos de hoy. Víctor ya cerró la caja de hoy y la
// captura está detenida: el conjunto del 21/12 no va a crecer.
//
// Qué mueve (cartera 6, `day_key` 2026-12-21 → 2026-12-18; solo
// cambia el día: montos, horas, autores, GPS y saldos de clientes
// intactos): TODOS los pagos del día, los «No dio pago»
// (reason 'sin_pago') y los adelantos. Referencia verificada en vivo
// hoy ~10:28: 37 pagaron, 4 «No dio pago», 1 sin registrar; el total
// de pagos ronda los $7,810.00 (el monto del egreso «Corte» del
// viernes, contra el que el Corte del 18/12 debe cuadrar).
//
// Qué NO mueve: ningún movimiento manual (ingresos/egresos), ningún
// desembolso, ninguna condonación ni las marcas «nuevo_desembolso»
// del 21/12: lo que haya de eso queda en su día y se lista en el
// veredicto. No se abre ni se cierra ninguna caja y el ajuste NO
// depende de que haya caja abierta (la de hoy está cerrada).
//
// Guardas (si algo no cuadra, aborta sin tocar nada): que exista al
// menos un registro que mover en el 21/12; que ningún cliente de los
// que se mueven traiga ya un pago, una marca o un adelanto el 18/12
// (en CF los registros del mismo cliente y día se fusionan en las
// vistas y el «No dio pago» además es UNIQUE por cliente y día: se
// duplicaría el cobro); que no haya una caja ABIERTA con día 18/12
// (día destino vivo) ni con día 21/12 (la captura podría seguir).
// Aplique o aborte, el veredicto (conteos y total movido, y los
// registros NO movidos) queda asentado en la bitácora de la
// cartera 6, en la misma transacción que la marca de idempotencia,
// porque los logs de Render no son accesibles. Sin cambio de SW:
// es corrección de servidor/datos, como la v2 del 2026-12-16.
{
  const MARCA_FIX_J3 = 'fix_cobranza_jorge_20261221';
  const yaJ3 = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_J3);
  if (!yaJ3) {
    const PID_J3 = 6, DIA_MAL_J3 = '2026-12-21', DIA_BIEN_J3 = '2026-12-18';
    const victorJ3 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidJ3 = victorJ3 ? victorJ3.id : null;
    const dineroJ3 = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const pagosEnJ3 = (dia) => db.prepare('SELECT * FROM payments WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_J3, dia);
    const nopagosEnJ3 = (dia) => db.prepare("SELECT * FROM no_payments WHERE portfolio_id = ? AND day_key = ? AND reason = 'sin_pago' ORDER BY id ASC").all(PID_J3, dia);
    const adelantosEnJ3 = (dia) => db.prepare('SELECT * FROM adelantos WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_J3, dia);
    const veredictoJ3 = (accion, detalle, marcaValor) => {
      db.tx(() => {
        db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
          .run(uidJ3, 'victor', PID_J3, null, accion, detalle);
        db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
          .run(MARCA_FIX_J3, marcaValor);
      });
    };
    try {
      const pagosJ3 = pagosEnJ3(DIA_MAL_J3);
      const nopagosJ3 = nopagosEnJ3(DIA_MAL_J3);
      const adelantosJ3 = adelantosEnJ3(DIA_MAL_J3);
      const totalJ3 = pagosJ3.reduce((t, p) => t + p.amount_cents, 0);
      // Registros del día origen que NO se mueven (para el veredicto).
      const movsJ3 = db.prepare('SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_J3, DIA_MAL_J3);
      const desmJ3 = db.prepare('SELECT * FROM disbursements WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_J3, DIA_MAL_J3);
      const condsJ3 = db.prepare('SELECT * FROM condonaciones WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_J3, DIA_MAL_J3);
      const marcasDesmJ3 = db.prepare("SELECT * FROM no_payments WHERE portfolio_id = ? AND day_key = ? AND reason = 'nuevo_desembolso' ORDER BY id ASC").all(PID_J3, DIA_MAL_J3);
      const noMovidosJ3 = [];
      for (const m of movsJ3) noMovidosJ3.push(`${m.tipo} «${m.descripcion}» de ${dineroJ3(m.monto_cents)}`);
      if (desmJ3.length) noMovidosJ3.push(`${desmJ3.length} desembolso(s) por ${dineroJ3(desmJ3.reduce((t, d) => t + d.monto_cents, 0))}`);
      if (condsJ3.length) noMovidosJ3.push(`${condsJ3.length} condonación(es) por ${dineroJ3(condsJ3.reduce((t, c) => t + c.amount_cents, 0))}`);
      if (marcasDesmJ3.length) noMovidosJ3.push(`${marcasDesmJ3.length} marca(s) de «nuevo_desembolso»`);
      const txtNoMovidosJ3 = noMovidosJ3.length
        ? ` Registros del 21/12 que NO se movieron y quedan en el 21/12: ${noMovidosJ3.join('; ')}.`
        : ' En el 21/12 no había movimientos manuales, desembolsos, condonaciones ni marcas de desembolso que dejar.';
      const resumenOrigenJ3 = `${pagosJ3.length} pagos por ${dineroJ3(totalJ3)}, ${nopagosJ3.length} «No dio pago» y ${adelantosJ3.length} adelanto(s)`;

      const motivosJ3 = [];
      if (pagosJ3.length === 0 && nopagosJ3.length === 0 && adelantosJ3.length === 0) {
        motivosJ3.push('no hay ningún pago, «No dio pago» ni adelanto con fecha 2026-12-21 en la cartera 6 (nada que mover)');
      } else {
        let choqueJ3 = false;
        for (const p of pagosJ3) {
          if (db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND day_key = ?').get(p.client_id, DIA_BIEN_J3).n > 0) { choqueJ3 = true; break; }
        }
        if (choqueJ3) motivosJ3.push('alguno de los clientes ya tiene un pago registrado el 18/12 (se duplicaría el cobro)');
        choqueJ3 = false;
        for (const r of nopagosJ3) {
          if (db.prepare('SELECT COUNT(*) AS n FROM no_payments WHERE client_id = ? AND day_key = ?').get(r.client_id, DIA_BIEN_J3).n > 0) { choqueJ3 = true; break; }
        }
        if (choqueJ3) motivosJ3.push('alguno de los clientes ya trae una marca en «No dio pago» el 18/12');
        choqueJ3 = false;
        for (const a of adelantosJ3) {
          if (db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(a.client_id, DIA_BIEN_J3).n > 0) { choqueJ3 = true; break; }
        }
        if (choqueJ3) motivosJ3.push('alguno de los clientes ya trae un adelanto el 18/12');
        const cajaAbiertaBienJ3 = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND day_key = ? AND closed_at IS NULL').all(PID_J3, DIA_BIEN_J3);
        if (cajaAbiertaBienJ3.length > 0) motivosJ3.push('hay una caja ABIERTA con día 18/12 en la cartera: ese día está vivo y no se le mueve nada');
        const cajaAbiertaMalJ3 = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND day_key = ? AND closed_at IS NULL').all(PID_J3, DIA_MAL_J3);
        if (cajaAbiertaMalJ3.length > 0) motivosJ3.push('la caja del 21/12 está ABIERTA en la cartera: es un día vivo y la captura podría seguir');
      }

      if (motivosJ3.length === 0) {
        db.tx(() => {
          const updPagoJ3 = db.prepare('UPDATE payments SET day_key = ? WHERE id = ?');
          for (const p of pagosJ3) updPagoJ3.run(DIA_BIEN_J3, p.id);
          const updNopagoJ3 = db.prepare('UPDATE no_payments SET day_key = ? WHERE id = ?');
          for (const r of nopagosJ3) updNopagoJ3.run(DIA_BIEN_J3, r.id);
          const updAdelJ3 = db.prepare('UPDATE adelantos SET day_key = ? WHERE id = ?');
          for (const a of adelantosJ3) updAdelJ3.run(DIA_BIEN_J3, a.id);
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidJ3, 'victor', PID_J3, null, 'Aplicó la corrección de fecha de la cobranza',
              `Por instrucción de Víctor, la cobranza de la cartera de Jorge Borvonio capturada hoy lunes 2026-12-21 se pasó al viernes 2026-12-18, que es el día al que corresponde: ${resumenOrigenJ3}. El egreso manual «Corte» de $7,810.00 del 18/12 NO se tocó (ya estaba en su día): con la cobranza movida, el Corte del viernes queda con su recaudado contra ese egreso.${txtNoMovidosJ3} El 21/12 queda sin pagos, sin «No dio pago» y sin adelantos, listo para la cobranza de hoy. Los saldos de los clientes no cambian; solo el día de los registros (se conservan montos, horas, autores y GPS). No se abrió ni se cerró ninguna caja.`);
          db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
            .run(MARCA_FIX_J3, `aplicado 2026-12-21: cobranza de Jorge (cartera 6) del 21/12 pasada al 18/12: ${pagosJ3.length} pagos ${dineroJ3(totalJ3)} + ${nopagosJ3.length} no pago + ${adelantosJ3.length} adelantos`);
        });
        console.log(`[fix-cobranza-jorge-20261221] Corrección aplicada: cobranza de Jorge Borvonio del 21/12/2026 pasada al 18/12/2026 (${resumenOrigenJ3}).`);
      } else {
        veredictoJ3('No aplicó la corrección de fecha de la cobranza',
          `Motivo: ${motivosJ3.join('; ')}. No se tocó nada: la cobranza de Jorge Borvonio sigue completa en el 21/12/2026 (${resumenOrigenJ3}).${txtNoMovidosJ3}`,
          `no aplicado 2026-12-21: ${motivosJ3.join('; ')}`);
        console.warn('[fix-cobranza-jorge-20261221] No se aplicó la corrección:', motivosJ3.join('; '));
      }
    } catch (e) {
      console.error('[fix-cobranza-jorge-20261221] Error al verificar la corrección:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_J3)) {
          veredictoJ3('No aplicó la corrección de fecha de la cobranza',
            `Motivo: error interno al verificar la corrección (${e && e.message}). No se tocó nada: la cobranza de Jorge Borvonio sigue completa en el 21/12/2026.`,
            `no aplicado 2026-12-21: error interno al verificar (${e && e.message})`);
        }
      } catch (e2) {
        console.error('[fix-cobranza-jorge-20261221] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Corrección única de datos v2 (Víctor, 2026-12-21): la cobranza que
// Jorge Borvonio (cartera 6) registró HOY lunes 2026-12-21 por la
// mañana es en realidad la cobranza del VIERNES 2026-12-18. La v1
// (fix_cobranza_jorge_20261221) NO aplicó: su veredicto quedó en la
// bitácora — la caja del 21/12 está ABIERTA (Víctor la cerró y la
// reabrió a las 10:26 y otra vez a las 10:44), y la v1 exigía que no
// hubiera caja abierta en el día origen. La orden de Víctor sigue
// firme y hay prisa: si Jorge empieza a registrar los pagos de HOY
// en esa caja abierta, ambos días se mezclan y ya no habrá conjunto
// limpio que mover.
//
// Esta v2 NO pide caja cerrada: aplica con la caja abierta, pero
// SOLO si el conjunto de registros de pago del 21/12 en la cartera 6
// es EXACTAMENTE el de la cobranza del viernes, verificado en vivo:
// 37 pagos por un total de $8,820.00, TODOS en efectivo, 4 «No dio
// pago» (reason 'sin_pago') y 0 adelantos. Si hay CUALQUIER registro
// más o cualquier monto distinto (p. ej. Jorge ya capturó un pago de
// hoy), aborta sin mover nada y el motivo exacto (lo encontrado
// contra lo esperado) queda asentado en la bitácora.
//
// Qué mueve: esos 37 pagos y 4 «No dio pago», solo el `day_key`
// (2026-12-21 → 2026-12-18); montos, horas, autores, GPS y saldos de
// clientes intactos. AMPLIACIÓN de la orden (Víctor, 10:54): el
// egreso manual «Entrega de lo recolectado» de $8,820.00 del 21/12
// TAMBIÉN se pasa al viernes en la misma transacción, para que el
// viernes cuadre en $0 (recaudado $8,820 − entrega $8,820) y hoy
// quede totalmente limpio. El egreso lleva su PROPIA guarda exacta
// (un solo egreso con ese concepto y ese monto en el 21/12 de la
// cartera 6): si no coincide exactamente, el egreso NO se mueve y
// el motivo queda en el veredicto — los pagos sí pueden aplicar si
// su conjunto está exacto. Si el conjunto de pagos aborta, no se
// mueve nada, tampoco el egreso. Qué NO mueve: cualquier otro
// movimiento manual, desembolso, condonación ni marca
// «nuevo_desembolso». No se abre ni se cierra ninguna caja.
//
// Guardas adicionales de integridad (de la v1, se conservan): que
// ningún cliente del conjunto traiga ya un pago, una marca o un
// adelanto el 18/12 (se duplicaría el cobro: los registros del mismo
// cliente y día se fusionan y el «No dio pago» es UNIQUE por cliente
// y día). Aplique o aborte, el veredicto completo queda en la
// bitácora de la cartera 6, en la misma transacción que la marca de
// idempotencia. Sin cambio de SW: corrección de servidor/datos.
{
  const MARCA_FIX_J4 = 'fix_cobranza_jorge_20261221_v2';
  const yaJ4 = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_J4);
  if (!yaJ4) {
    const PID_J4 = 6, DIA_MAL_J4 = '2026-12-21', DIA_BIEN_J4 = '2026-12-18';
    const ESP_PAGOS_J4 = 37, ESP_TOTAL_J4 = 882000, ESP_NOPAGO_J4 = 4, ESP_ADEL_J4 = 0;
    const victorJ4 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidJ4 = victorJ4 ? victorJ4.id : null;
    const dineroJ4 = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const pagosEnJ4 = (dia) => db.prepare('SELECT * FROM payments WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_J4, dia);
    const nopagosEnJ4 = (dia) => db.prepare("SELECT * FROM no_payments WHERE portfolio_id = ? AND day_key = ? AND reason = 'sin_pago' ORDER BY id ASC").all(PID_J4, dia);
    const adelantosEnJ4 = (dia) => db.prepare('SELECT * FROM adelantos WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_J4, dia);
    const esEfectivoJ4 = (p) => ((p.efectivo_cents === p.amount_cents) || (p.efectivo_cents == null && p.metodo === 'efectivo')) && (p.transferencia_cents || 0) === 0;
    const veredictoJ4 = (accion, detalle, marcaValor) => {
      db.tx(() => {
        db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
          .run(uidJ4, 'victor', PID_J4, null, accion, detalle);
        db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
          .run(MARCA_FIX_J4, marcaValor);
      });
    };
    try {
      const pagosJ4 = pagosEnJ4(DIA_MAL_J4);
      const nopagosJ4 = nopagosEnJ4(DIA_MAL_J4);
      const adelantosJ4 = adelantosEnJ4(DIA_MAL_J4);
      const totalJ4 = pagosJ4.reduce((t, p) => t + p.amount_cents, 0);
      const noEfectivoJ4 = pagosJ4.filter((p) => !esEfectivoJ4(p)).length;
      const resumenEncontradoJ4 = `${pagosJ4.length} pagos por ${dineroJ4(totalJ4)} (${noEfectivoJ4} NO en efectivo), ${nopagosJ4.length} «No dio pago» y ${adelantosJ4.length} adelanto(s)`;
      const resumenEsperadoJ4 = `${ESP_PAGOS_J4} pagos por ${dineroJ4(ESP_TOTAL_J4)}, todos en efectivo, ${ESP_NOPAGO_J4} «No dio pago» y ${ESP_ADEL_J4} adelantos`;
      // Registros del día origen que NO se mueven (para el veredicto).
      const movsJ4 = db.prepare('SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_J4, DIA_MAL_J4);
      const desmJ4 = db.prepare('SELECT * FROM disbursements WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_J4, DIA_MAL_J4);
      const condsJ4 = db.prepare('SELECT * FROM condonaciones WHERE portfolio_id = ? AND day_key = ? ORDER BY id ASC').all(PID_J4, DIA_MAL_J4);
      const marcasDesmJ4 = db.prepare("SELECT * FROM no_payments WHERE portfolio_id = ? AND day_key = ? AND reason = 'nuevo_desembolso' ORDER BY id ASC").all(PID_J4, DIA_MAL_J4);
      // Guarda exacta propia del egreso «Entrega de lo recolectado»
      // (ampliación de Víctor, 10:54): un solo egreso, ese concepto,
      // ese monto, en el 21/12 de la cartera 6.
      const candidatosEntregaJ4 = movsJ4.filter((m) => m.descripcion === 'Entrega de lo recolectado');
      const egresoEntregaJ4 = candidatosEntregaJ4.filter((m) => m.tipo === 'egreso' && m.monto_cents === ESP_TOTAL_J4);
      const egresoOkJ4 = egresoEntregaJ4.length === 1;
      let motivoEgresoJ4 = '';
      if (!egresoOkJ4) {
        if (candidatosEntregaJ4.length === 0) motivoEgresoJ4 = 'no hay ningún movimiento con ese concepto en el 21/12';
        else if (egresoEntregaJ4.length > 1) motivoEgresoJ4 = `hay ${egresoEntregaJ4.length} egresos idénticos con ese concepto y monto (se esperaba uno solo)`;
        else motivoEgresoJ4 = `el movimiento con ese concepto no es un solo egreso de ${dineroJ4(ESP_TOTAL_J4)}: ${candidatosEntregaJ4.map((m) => `${m.tipo} de ${dineroJ4(m.monto_cents)}`).join('; ')}`;
      }
      const fmtMovJ4 = (m) => `${m.tipo} «${m.descripcion}» de ${dineroJ4(m.monto_cents)}`;
      const extrasJ4 = [];
      if (desmJ4.length) extrasJ4.push(`${desmJ4.length} desembolso(s) por ${dineroJ4(desmJ4.reduce((t, d) => t + d.monto_cents, 0))}`);
      if (condsJ4.length) extrasJ4.push(`${condsJ4.length} condonación(es) por ${dineroJ4(condsJ4.reduce((t, c) => t + c.amount_cents, 0))}`);
      if (marcasDesmJ4.length) extrasJ4.push(`${marcasDesmJ4.length} marca(s) de «nuevo_desembolso»`);
      const listaAbortJ4 = [...movsJ4.map(fmtMovJ4), ...extrasJ4];
      const listaAplicadoJ4 = [...movsJ4.filter((m) => !(egresoOkJ4 && m.id === egresoEntregaJ4[0].id)).map(fmtMovJ4), ...extrasJ4];
      const txtAbortJ4 = listaAbortJ4.length
        ? ` Registros del 21/12 que quedan en su día: ${listaAbortJ4.join('; ')}.`
        : ' En el 21/12 no había movimientos manuales, desembolsos, condonaciones ni marcas de desembolso.';
      const txtAplicadoJ4 = listaAplicadoJ4.length
        ? ` Registros del 21/12 que NO se movieron y quedan en el 21/12: ${listaAplicadoJ4.join('; ')}.`
        : '';
      const txtEgresoAplicadoJ4 = egresoOkJ4
        ? ` El egreso «Entrega de lo recolectado» de ${dineroJ4(ESP_TOTAL_J4)} también se pasó al viernes 18/12: el viernes queda cuadrado (recaudado ${dineroJ4(ESP_TOTAL_J4)} − entrega ${dineroJ4(ESP_TOTAL_J4)} = saldo $0.00) y el 21/12 queda totalmente limpio.`
        : ` El egreso «Entrega de lo recolectado» NO se movió (${motivoEgresoJ4}) y queda pendiente de Víctor; el viernes queda con recaudado ${dineroJ4(ESP_TOTAL_J4)} y saldo +${dineroJ4(ESP_TOTAL_J4)}, sin egreso contra el cual cuadrar.`;

      const motivosJ4 = [];
      if (pagosJ4.length !== ESP_PAGOS_J4) motivosJ4.push(`se esperaban ${ESP_PAGOS_J4} pagos y se encontraron ${pagosJ4.length}`);
      if (totalJ4 !== ESP_TOTAL_J4) motivosJ4.push(`se esperaba un total de ${dineroJ4(ESP_TOTAL_J4)} y el total encontrado es ${dineroJ4(totalJ4)}`);
      if (noEfectivoJ4 > 0) motivosJ4.push(`se esperaba que TODOS los pagos fueran en efectivo y ${noEfectivoJ4} no lo son`);
      if (nopagosJ4.length !== ESP_NOPAGO_J4) motivosJ4.push(`se esperaban ${ESP_NOPAGO_J4} «No dio pago» y se encontraron ${nopagosJ4.length}`);
      if (adelantosJ4.length !== ESP_ADEL_J4) motivosJ4.push(`se esperaban ${ESP_ADEL_J4} adelantos y se encontraron ${adelantosJ4.length}`);
      if (motivosJ4.length === 0) {
        // Guardas de integridad en el día destino (solo si el conjunto es exacto).
        let choqueJ4 = false;
        for (const p of pagosJ4) {
          if (db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND day_key = ?').get(p.client_id, DIA_BIEN_J4).n > 0) { choqueJ4 = true; break; }
        }
        if (choqueJ4) motivosJ4.push('alguno de los clientes ya tiene un pago registrado el 18/12 (se duplicaría el cobro)');
        choqueJ4 = false;
        for (const r of nopagosJ4) {
          if (db.prepare('SELECT COUNT(*) AS n FROM no_payments WHERE client_id = ? AND day_key = ?').get(r.client_id, DIA_BIEN_J4).n > 0) { choqueJ4 = true; break; }
        }
        if (choqueJ4) motivosJ4.push('alguno de los clientes ya trae una marca en «No dio pago» el 18/12');
      }

      if (motivosJ4.length === 0) {
        db.tx(() => {
          const updPagoJ4 = db.prepare('UPDATE payments SET day_key = ? WHERE id = ?');
          for (const p of pagosJ4) updPagoJ4.run(DIA_BIEN_J4, p.id);
          const updNopagoJ4 = db.prepare('UPDATE no_payments SET day_key = ? WHERE id = ?');
          for (const r of nopagosJ4) updNopagoJ4.run(DIA_BIEN_J4, r.id);
          if (egresoOkJ4) {
            db.prepare('UPDATE movimientos SET day_key = ? WHERE id = ?').run(DIA_BIEN_J4, egresoEntregaJ4[0].id);
          }
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidJ4, 'victor', PID_J4, null, 'Aplicó la corrección de fecha de la cobranza (v2)',
              `Por instrucción de Víctor, la cobranza de la cartera de Jorge Borvonio capturada hoy lunes 2026-12-21 se pasó al viernes 2026-12-18, que es el día al que corresponde: ${resumenEncontradoJ4} (conjunto exacto verificado; la v1 no aplicó porque la caja del 21/12 está abierta, y esta v2 no lo exige).${txtEgresoAplicadoJ4}${txtAplicadoJ4} El 21/12 queda sin pagos y sin «No dio pago», listo para la cobranza de hoy. Los saldos de los clientes no cambian; solo el día de los registros (se conservan montos, horas, autores y GPS). No se abrió ni se cerró ninguna caja.`);
          db.prepare('INSERT INTO config (key, value) VALUES (?, ?)')
            .run(MARCA_FIX_J4, `aplicado 2026-12-21: cobranza de Jorge (cartera 6) del 21/12 pasada al 18/12: ${pagosJ4.length} pagos ${dineroJ4(totalJ4)} + ${nopagosJ4.length} no pago + ${adelantosJ4.length} adelantos; egreso «Entrega de lo recolectado» ${dineroJ4(ESP_TOTAL_J4)} ${egresoOkJ4 ? 'también movido al 18/12 (viernes cuadrado en $0)' : `NO movido (${motivoEgresoJ4})`} (v2, guardas de conjunto exacto)`);
        });
        console.log(`[fix-cobranza-jorge-20261221-v2] Corrección aplicada: cobranza de Jorge Borvonio del 21/12/2026 pasada al 18/12/2026 (${resumenEncontradoJ4}).`);
      } else {
        veredictoJ4('No aplicó la corrección de fecha de la cobranza (v2)',
          `Motivo: el conjunto del 21/12 ya no es exactamente el de la cobranza del viernes — ${motivosJ4.join('; ')}. Se esperaba: ${resumenEsperadoJ4}. Se encontró: ${resumenEncontradoJ4}. No se tocó nada: la cobranza de Jorge Borvonio sigue completa en el 21/12/2026 y el egreso «Entrega de lo recolectado» tampoco se movió.${txtAbortJ4}`,
          `no aplicado 2026-12-21: ${motivosJ4.join('; ')}`);
        console.warn('[fix-cobranza-jorge-20261221-v2] No se aplicó la corrección:', motivosJ4.join('; '));
      }
    } catch (e) {
      console.error('[fix-cobranza-jorge-20261221-v2] Error al verificar la corrección:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_J4)) {
          veredictoJ4('No aplicó la corrección de fecha de la cobranza (v2)',
            `Motivo: error interno al verificar la corrección (${e && e.message}). No se tocó nada: la cobranza de Jorge Borvonio sigue completa en el 21/12/2026.`,
            `no aplicado 2026-12-21: error interno al verificar (${e && e.message})`);
        }
      } catch (e2) {
        console.error('[fix-cobranza-jorge-20261221-v2] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Corrección única de datos (Víctor, 2026-12-21): conciliación de la
// cartera de Jorge Borvonio (cartera 6) contra la hoja del empleador
// «Gestión de cobranza 18-12». En la app faltan pagos que la hoja SÍ
// trae (Jorge capturó menos de lo que cobró en papel), y por esos
// faltantes la app le marca a Jorge una mora inflada (~50%) cuando la
// real, según la hoja, es de un dígito. Víctor aprobó expresamente:
// «Concilia la cartera de Jorge en la app contra su hoja».
//
// Alcance EXACTO: 15 créditos Diario de la cartera 6 (lista abajo, con
// el saldo verificado en la app el 2026-12-21 ~10:22 y el saldo según
// la hoja al 18/12). Total a registrar: $4,470.00 en pagos con sus
// fechas reales de la hoja (todos ≤ 18/12/2026). NO se borra ni se
// modifica ningún pago existente; solo se INSERTAN los pagos que la
// hoja prueba y la app no tiene, con la convención del historial
// importado (applied = 1, metodo 'efectivo', sin saldo_antes: son
// historial, no se pueden quitar desde la app), y se baja el saldo de
// cada crédito a lo que dice la hoja.
//
// Método por cliente (todo se calcula con los datos VIVOS de la BD):
// - Se localiza el crédito activo por nombre normalizado + monto +
//   cuota (Carlos Ricardo, que en la app se apellida «Sanchez
//   Ledesma» y en la hoja «Fernandez Ledesma», por apellido Ledesma +
//   monto $3,000 + cuota $165 + desembolso 2026-12-07).
// - pagos_hoy = pagos del crédito con day_key 2026-12-21: la cobranza
//   real de hoy NO se toca y se descuenta de ambos lados.
// - GUARDIA: el saldo vivo debe ser EXACTO saldo_app − pagos_hoy; si
//   no, se salta al cliente y la razón queda en el veredicto.
// - Se compara el historial de pagos del crédito en la app (fecha y
//   monto, hasta el 18/12) contra el de la hoja como multiconjuntos:
//   se insertan solo los que faltan. Si la app trae pagos que la hoja
//   no trae (extras) o los faltantes no suman EXACTO la diferencia de
//   saldos, se salta al cliente sin tocarlo: nada de forzar cifras.
// - Tras insertar, el saldo queda en saldo_hoja − pagos_hoy y las
//   cuotas restantes se recalculan como lo hace un pago normal. Si un
//   día insertado traía marca «No dio pago», la marca se quita, igual
//   que cuando se registra un pago en la app.
// - Los pagos retrofechados suben el recaudado de los Cortes de los
//   días insertados (las vistas lo calculan de los pagos): el
//   veredicto lista cuánto sube cada día.
//
// PROHIBIDO tocar (orden de Víctor): Claudia Vazquez Leon, Tomasa
// Hernandez Hernnadez y Fernando David Albino Ortiz (en la app traen
// MENOS saldo que en la hoja; no se borra nada), Manuela Guillen Cruz
// (crédito especial), Maria Mireya Bautista Govea, Jose Antonio
// Cordova Fernandez, Rocio Martinez Landa, Maria Candelaria Duartez
// Nolasco (coincide), cualquier otro cliente u otra cartera, y
// cualquier registro con day_key 2026-12-21. No se abre ni se cierra
// ninguna caja: la app está EN USO y Jorge sigue cobrando hoy.
//
// Aplique, salte o aborte, el veredicto completo (por cliente, con
// razones) queda asentado en la bitácora de la cartera 6 en la misma
// transacción que la marca de idempotencia, porque los logs de Render
// no son accesibles. SW a v57.
{
  const MARCA_FIX_CONC = 'fix_conciliacion_jorge_20261221';
  const yaConc = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_CONC);
  if (!yaConc) {
    const PID_C = 6, HOY_C = '2026-12-21', CORTE_C = '2026-12-18';
    const victorC = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidC = victorC ? victorC.id : null;
    const dineroC = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normC = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    // [nombre en la hoja, monto, cuota, saldo app 21/12 ~10:22, saldo hoja 18/12, historial de pagos de la hoja (fecha, monto)] — todo en centavos.
    const LISTA_C = [
  {
    "nombre": "Maria Aurelia Rodriguez Aguilar",
    "monto": 600000,
    "cuota": 33000,
    "saldoApp": 528000,
    "saldoHoja": 462000,
    "pagos": [
      [
        "2026-12-03",
        33000
      ],
      [
        "2026-12-04",
        33000
      ],
      [
        "2026-12-07",
        33000
      ],
      [
        "2026-12-08",
        33000
      ],
      [
        "2026-12-09",
        33000
      ],
      [
        "2026-12-10",
        33000
      ],
      [
        "2026-12-11",
        33000
      ],
      [
        "2026-12-14",
        33000
      ],
      [
        "2026-12-15",
        33000
      ],
      [
        "2026-12-17",
        33000
      ],
      [
        "2026-12-18",
        33000
      ]
    ]
  },
  {
    "nombre": "Karla Janette Guillen Hernnadez",
    "monto": 400000,
    "cuota": 22000,
    "saldoApp": 66000,
    "saldoHoja": 22000,
    "pagos": [
      [
        "2026-11-17",
        22000
      ],
      [
        "2026-11-18",
        22000
      ],
      [
        "2026-11-19",
        22000
      ],
      [
        "2026-11-20",
        22000
      ],
      [
        "2026-11-23",
        22000
      ],
      [
        "2026-11-24",
        22000
      ],
      [
        "2026-11-25",
        22000
      ],
      [
        "2026-11-26",
        22000
      ],
      [
        "2026-11-27",
        22000
      ],
      [
        "2026-11-30",
        22000
      ],
      [
        "2026-12-01",
        22000
      ],
      [
        "2026-12-02",
        22000
      ],
      [
        "2026-12-03",
        22000
      ],
      [
        "2026-12-04",
        22000
      ],
      [
        "2026-12-07",
        22000
      ],
      [
        "2026-12-08",
        22000
      ],
      [
        "2026-12-09",
        22000
      ],
      [
        "2026-12-10",
        22000
      ],
      [
        "2026-12-11",
        22000
      ],
      [
        "2026-12-14",
        22000
      ],
      [
        "2026-12-15",
        22000
      ],
      [
        "2026-12-16",
        22000
      ],
      [
        "2026-12-17",
        22000
      ],
      [
        "2026-12-18",
        22000
      ]
    ]
  },
  {
    "nombre": "Ivan Martinez Dominguez",
    "monto": 800000,
    "cuota": 44000,
    "saldoApp": 176000,
    "saldoHoja": 132000,
    "pagos": [
      [
        "2026-11-19",
        44000
      ],
      [
        "2026-11-20",
        44000
      ],
      [
        "2026-11-23",
        44000
      ],
      [
        "2026-11-24",
        44000
      ],
      [
        "2026-11-25",
        44000
      ],
      [
        "2026-11-26",
        44000
      ],
      [
        "2026-11-27",
        44000
      ],
      [
        "2026-11-30",
        44000
      ],
      [
        "2026-12-01",
        44000
      ],
      [
        "2026-12-02",
        44000
      ],
      [
        "2026-12-03",
        44000
      ],
      [
        "2026-12-04",
        44000
      ],
      [
        "2026-12-07",
        44000
      ],
      [
        "2026-12-08",
        44000
      ],
      [
        "2026-12-09",
        44000
      ],
      [
        "2026-12-10",
        44000
      ],
      [
        "2026-12-11",
        44000
      ],
      [
        "2026-12-14",
        44000
      ],
      [
        "2026-12-15",
        44000
      ],
      [
        "2026-12-16",
        44000
      ],
      [
        "2026-12-17",
        44000
      ],
      [
        "2026-12-18",
        44000
      ]
    ]
  },
  {
    "nombre": "Karla Yulissa Martinez Torres",
    "monto": 300000,
    "cuota": 16500,
    "saldoApp": 181500,
    "saldoHoja": 141500,
    "pagos": [
      [
        "2026-11-11",
        16500
      ],
      [
        "2026-11-12",
        16500
      ],
      [
        "2026-11-13",
        16500
      ],
      [
        "2026-11-17",
        16500
      ],
      [
        "2026-11-18",
        16500
      ],
      [
        "2026-11-19",
        16500
      ],
      [
        "2026-11-23",
        16500
      ],
      [
        "2026-11-24",
        16500
      ],
      [
        "2026-11-26",
        16500
      ],
      [
        "2026-11-30",
        16500
      ],
      [
        "2026-12-01",
        16500
      ],
      [
        "2026-12-03",
        16500
      ],
      [
        "2026-12-04",
        16500
      ],
      [
        "2026-12-09",
        16500
      ],
      [
        "2026-12-14",
        20000
      ],
      [
        "2026-12-16",
        20000
      ]
    ]
  },
  {
    "nombre": "Dulce Maria de la Cruz Regueira",
    "monto": 700000,
    "cuota": 38500,
    "saldoApp": 654500,
    "saldoHoja": 616000,
    "pagos": [
      [
        "2026-12-08",
        38500
      ],
      [
        "2026-12-09",
        38500
      ],
      [
        "2026-12-10",
        38500
      ],
      [
        "2026-12-11",
        38500
      ],
      [
        "2026-12-14",
        38500
      ],
      [
        "2026-12-15",
        38500
      ],
      [
        "2026-12-16",
        38500
      ],
      [
        "2026-12-17",
        38500
      ],
      [
        "2026-12-18",
        38500
      ]
    ]
  },
  {
    "nombre": "Jose Adrian Zeferino Martinez",
    "monto": 500000,
    "cuota": 27500,
    "saldoApp": 165000,
    "saldoHoja": 137500,
    "pagos": [
      [
        "2026-11-23",
        27500
      ],
      [
        "2026-11-24",
        27500
      ],
      [
        "2026-11-25",
        27500
      ],
      [
        "2026-11-26",
        27500
      ],
      [
        "2026-11-27",
        27500
      ],
      [
        "2026-11-30",
        27500
      ],
      [
        "2026-12-01",
        27500
      ],
      [
        "2026-12-02",
        27500
      ],
      [
        "2026-12-03",
        27500
      ],
      [
        "2026-12-04",
        27500
      ],
      [
        "2026-12-07",
        55000
      ],
      [
        "2026-12-09",
        27500
      ],
      [
        "2026-12-10",
        27500
      ],
      [
        "2026-12-11",
        27500
      ],
      [
        "2026-12-14",
        27500
      ],
      [
        "2026-12-15",
        27500
      ],
      [
        "2026-12-16",
        27500
      ],
      [
        "2026-12-17",
        27500
      ],
      [
        "2026-12-18",
        27500
      ]
    ]
  },
  {
    "nombre": "Karla Mariana Gonzalez Bautista",
    "monto": 500000,
    "cuota": 27500,
    "saldoApp": 165000,
    "saldoHoja": 137500,
    "pagos": [
      [
        "2026-11-24",
        27500
      ],
      [
        "2026-11-25",
        27500
      ],
      [
        "2026-11-26",
        27500
      ],
      [
        "2026-11-27",
        27500
      ],
      [
        "2026-11-30",
        27500
      ],
      [
        "2026-12-01",
        27500
      ],
      [
        "2026-12-02",
        27500
      ],
      [
        "2026-12-03",
        27500
      ],
      [
        "2026-12-04",
        27500
      ],
      [
        "2026-12-07",
        27500
      ],
      [
        "2026-12-08",
        27500
      ],
      [
        "2026-12-09",
        27500
      ],
      [
        "2026-12-10",
        27500
      ],
      [
        "2026-12-11",
        27500
      ],
      [
        "2026-12-14",
        55000
      ],
      [
        "2026-12-16",
        55000
      ],
      [
        "2026-12-17",
        27500
      ],
      [
        "2026-12-18",
        27500
      ]
    ]
  },
  {
    "nombre": "Xochitl Patraca Valencia",
    "monto": 500000,
    "cuota": 27500,
    "saldoApp": 247500,
    "saldoHoja": 220000,
    "pagos": [
      [
        "2026-11-26",
        27500
      ],
      [
        "2026-11-27",
        27500
      ],
      [
        "2026-11-30",
        27500
      ],
      [
        "2026-12-01",
        27500
      ],
      [
        "2026-12-02",
        27500
      ],
      [
        "2026-12-03",
        27500
      ],
      [
        "2026-12-04",
        27500
      ],
      [
        "2026-12-07",
        27500
      ],
      [
        "2026-12-08",
        27500
      ],
      [
        "2026-12-09",
        27500
      ],
      [
        "2026-12-10",
        27500
      ],
      [
        "2026-12-11",
        27500
      ],
      [
        "2026-12-14",
        27500
      ],
      [
        "2026-12-15",
        27500
      ],
      [
        "2026-12-16",
        27500
      ],
      [
        "2026-12-17",
        27500
      ],
      [
        "2026-12-18",
        27500
      ]
    ]
  },
  {
    "nombre": "Dulce Alejandra Mundo de la Cruz",
    "monto": 400000,
    "cuota": 22000,
    "saldoApp": 132000,
    "saldoHoja": 110000,
    "pagos": [
      [
        "2026-11-23",
        22000
      ],
      [
        "2026-11-24",
        22000
      ],
      [
        "2026-11-25",
        22000
      ],
      [
        "2026-11-26",
        22000
      ],
      [
        "2026-11-27",
        22000
      ],
      [
        "2026-11-30",
        22000
      ],
      [
        "2026-12-01",
        22000
      ],
      [
        "2026-12-02",
        22000
      ],
      [
        "2026-12-03",
        22000
      ],
      [
        "2026-12-04",
        22000
      ],
      [
        "2026-12-07",
        22000
      ],
      [
        "2026-12-08",
        22000
      ],
      [
        "2026-12-09",
        22000
      ],
      [
        "2026-12-10",
        22000
      ],
      [
        "2026-12-11",
        22000
      ],
      [
        "2026-12-14",
        22000
      ],
      [
        "2026-12-15",
        22000
      ],
      [
        "2026-12-16",
        22000
      ],
      [
        "2026-12-17",
        22000
      ],
      [
        "2026-12-18",
        22000
      ]
    ]
  },
  {
    "nombre": "Lucio Alberto Perez Trujillo",
    "monto": 400000,
    "cuota": 22000,
    "saldoApp": 330000,
    "saldoHoja": 308000,
    "pagos": [
      [
        "2026-12-04",
        22000
      ],
      [
        "2026-12-07",
        22000
      ],
      [
        "2026-12-08",
        22000
      ],
      [
        "2026-12-09",
        22000
      ],
      [
        "2026-12-10",
        22000
      ],
      [
        "2026-12-11",
        22000
      ],
      [
        "2026-12-14",
        22000
      ],
      [
        "2026-12-15",
        22000
      ],
      [
        "2026-12-16",
        22000
      ],
      [
        "2026-12-17",
        22000
      ],
      [
        "2026-12-18",
        22000
      ]
    ]
  },
  {
    "nombre": "Ana Otilia Anastacio Morales",
    "monto": 400000,
    "cuota": 22000,
    "saldoApp": 396000,
    "saldoHoja": 374000,
    "pagos": [
      [
        "2026-12-09",
        22000
      ],
      [
        "2026-12-10",
        22000
      ],
      [
        "2026-12-11",
        22000
      ],
      [
        "2026-12-14",
        22000
      ],
      [
        "2026-12-15",
        22000
      ],
      [
        "2026-12-16",
        22000
      ],
      [
        "2026-12-17",
        22000
      ],
      [
        "2026-12-18",
        22000
      ]
    ]
  },
  {
    "nombre": "Alejandra Hernandez Hernandez",
    "monto": 300000,
    "cuota": 16500,
    "saldoApp": 165000,
    "saldoHoja": 148500,
    "pagos": [
      [
        "2026-11-27",
        16500
      ],
      [
        "2026-11-30",
        16500
      ],
      [
        "2026-12-01",
        16500
      ],
      [
        "2026-12-02",
        16500
      ],
      [
        "2026-12-03",
        16500
      ],
      [
        "2026-12-04",
        16500
      ],
      [
        "2026-12-07",
        16500
      ],
      [
        "2026-12-08",
        16500
      ],
      [
        "2026-12-09",
        16500
      ],
      [
        "2026-12-10",
        16500
      ],
      [
        "2026-12-11",
        16500
      ],
      [
        "2026-12-14",
        16500
      ],
      [
        "2026-12-15",
        16500
      ],
      [
        "2026-12-16",
        16500
      ],
      [
        "2026-12-17",
        16500
      ],
      [
        "2026-12-18",
        16500
      ]
    ]
  },
  {
    "nombre": "Elias Baeza Lopez",
    "monto": 300000,
    "cuota": 16500,
    "saldoApp": 181500,
    "saldoHoja": 165000,
    "pagos": [
      [
        "2026-11-30",
        16500
      ],
      [
        "2026-12-01",
        16500
      ],
      [
        "2026-12-02",
        16500
      ],
      [
        "2026-12-03",
        16500
      ],
      [
        "2026-12-04",
        16500
      ],
      [
        "2026-12-07",
        16500
      ],
      [
        "2026-12-08",
        16500
      ],
      [
        "2026-12-09",
        16500
      ],
      [
        "2026-12-10",
        16500
      ],
      [
        "2026-12-11",
        16500
      ],
      [
        "2026-12-14",
        16500
      ],
      [
        "2026-12-15",
        16500
      ],
      [
        "2026-12-16",
        16500
      ],
      [
        "2026-12-17",
        16500
      ],
      [
        "2026-12-18",
        16500
      ]
    ]
  },
  {
    "nombre": "Rosaura Tapia Martinez",
    "monto": 300000,
    "cuota": 16500,
    "saldoApp": 313500,
    "saldoHoja": 297000,
    "pagos": [
      [
        "2026-12-10",
        16500
      ],
      [
        "2026-12-11",
        16500
      ],
      [
        "2026-12-14",
        16500
      ],
      [
        "2026-12-15",
        16500
      ],
      [
        "2026-12-16",
        16500
      ],
      [
        "2026-12-17",
        16500
      ],
      [
        "2026-12-18",
        16500
      ]
    ]
  },
  {
    "nombre": "Carlos Ricardo Fernandez Ledesma",
    "monto": 300000,
    "cuota": 16500,
    "saldoApp": 280500,
    "saldoHoja": 264000,
    "pagos": [
      [
        "2026-12-08",
        16500
      ],
      [
        "2026-12-09",
        16500
      ],
      [
        "2026-12-10",
        16500
      ],
      [
        "2026-12-11",
        16500
      ],
      [
        "2026-12-14",
        16500
      ],
      [
        "2026-12-15",
        16500
      ],
      [
        "2026-12-16",
        16500
      ],
      [
        "2026-12-17",
        16500
      ],
      [
        "2026-12-18",
        16500
      ]
    ],
    "porApellido": "ledesma",
    "fechaDesembolso": "2026-12-07"
  }
];
    const asentarC = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidC, 'victor', PID_C, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_CONC, marcaValor);
    };
    try {
      const antesC = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_C);
      const planesC = [];
      for (const e of LISTA_C) {
        const plan = { entrada: e, estado: 'pendiente', razon: '', insertar: [], cli: null, pagosHoy: 0, objetivo: 0, marcasQuitadas: 0 };
        planesC.push(plan);
        const filasC = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_C)
          .filter((f) => {
            const coincideCuotaMonto = f.cuota_cents === e.cuota && (f.monto_otorgado_cents == null || f.monto_otorgado_cents === e.monto);
            if (!coincideCuotaMonto) return false;
            if (e.porApellido) return normC(f.name).includes(e.porApellido) && f.fecha_desembolso === e.fechaDesembolso;
            return normC(f.name) === normC(e.nombre);
          });
        const activosC = filasC.filter((f) => !f.termino_day_key);
        if (!filasC.length) { plan.estado = 'saltado'; plan.razon = 'no se encontró en la cartera 6 ningún crédito con ese nombre, monto y cuota'; continue; }
        if (!activosC.length) { plan.estado = 'saltado'; plan.razon = `el crédito ya terminó (el ${filasC[0].termino_day_key}) y no se toca`; continue; }
        if (activosC.length > 1) { plan.estado = 'saltado'; plan.razon = `hay ${activosC.length} créditos activos que coinciden (nombre, monto y cuota) y no se toca ninguno por ambiguo`; continue; }
        const cli = activosC[0];
        plan.cli = cli;
        plan.pagosHoy = db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1").get(cli.id, HOY_C).s;
        const esperadoC = e.saldoApp - plan.pagosHoy;
        if (cli.saldo_cents !== esperadoC) {
          plan.estado = 'saltado';
          plan.razon = `su saldo vivo es ${dineroC(cli.saldo_cents)} y no ${dineroC(esperadoC)} (saldo verificado ${dineroC(e.saldoApp)} menos pagos de hoy ${dineroC(plan.pagosHoy)}): algo cambió después de la verificación`;
          continue;
        }
        plan.objetivo = e.saldoHoja - plan.pagosHoy;
        if (plan.objetivo < 0) { plan.estado = 'saltado'; plan.razon = `con los pagos de hoy (${dineroC(plan.pagosHoy)}) el saldo según la hoja quedaría negativo (${dineroC(plan.objetivo)}): no cuadra y no se toca`; continue; }
        // Multiconjuntos (fecha|monto) del historial: app (≤ corte) vs hoja.
        const claveC = (f, m) => `${f}|${m}`;
        const enAppC = new Map();
        for (const p of db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key <= ? ORDER BY day_key, id').all(cli.id, CORTE_C)) {
          const k = claveC(p.day_key, p.amount_cents);
          enAppC.set(k, (enAppC.get(k) || 0) + 1);
        }
        const faltanC = [];
        for (const [f, m] of e.pagos) {
          const k = claveC(f, m);
          if ((enAppC.get(k) || 0) > 0) enAppC.set(k, enAppC.get(k) - 1);
          else faltanC.push([f, m]);
        }
        const extrasC = [];
        for (const [k, n] of enAppC) if (n > 0) { const [f, m] = k.split('|'); for (let i = 0; i < n; i++) extrasC.push([f, Number(m)]); }
        if (extrasC.length) {
          plan.estado = 'saltado';
          plan.razon = `la app trae ${extrasC.length} pago(s) que la hoja no trae (${extrasC.map(([f, m]) => `${f}: ${dineroC(m)}`).join('; ')}): insertar los faltantes no dejaría el historial exacto de la hoja y no se fuerza`;
          continue;
        }
        const sumaFaltanC = faltanC.reduce((t, [, m]) => t + m, 0);
        const diferenciaC = e.saldoApp - e.saldoHoja;
        if (sumaFaltanC !== diferenciaC) {
          plan.estado = 'saltado';
          plan.razon = `los pagos de la hoja que faltan en la app suman ${dineroC(sumaFaltanC)} y la diferencia de saldos es ${dineroC(diferenciaC)}: no cuadra exacto y no se toca`;
          continue;
        }
        plan.insertar = faltanC;
        plan.estado = 'listo';
      }
      const aplicadosC = [], saltadosC = [];
      let totalInsertadoC = 0, totalPagosC = 0;
      const porDiaC = new Map();
      db.tx(() => {
        const insPagoC = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')");
        const delMarcaC = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'");
        for (const plan of planesC) {
          const e = plan.entrada;
          if (plan.estado !== 'listo') { saltadosC.push(`${e.nombre} — ${plan.razon}`); continue; }
          const cli = plan.cli;
          let sumaC = 0;
          for (const [f, m] of plan.insertar) {
            insPagoC.run(cli.id, PID_C, f, m);
            sumaC += m;
            porDiaC.set(f, (porDiaC.get(f) || 0) + m);
            plan.marcasQuitadas += delMarcaC.run(cli.id, f).changes;
          }
          const cuotasC = plan.objetivo === 0 ? 0 : Math.round((plan.objetivo / cli.cuota_cents) * 100) / 100;
          if (plan.objetivo === 0 && !cli.termino_day_key) {
            const diaTerminoC = plan.pagosHoy > 0 ? HOY_C : plan.insertar[plan.insertar.length - 1][0];
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ? WHERE id = ?').run(plan.objetivo, cuotasC, diaTerminoC, cli.id);
          } else {
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(plan.objetivo, cuotasC, cli.id);
          }
          totalInsertadoC += sumaC; totalPagosC += plan.insertar.length;
          const detalleCliC = `Conciliación contra la hoja «Gestión de cobranza 18-12» (orden de Víctor, 2026-12-21): se registraron ${plan.insertar.length} pago(s) que la hoja trae y la app no tenía, por ${dineroC(sumaC)} (${plan.insertar.map(([f, m]) => `${f}: ${dineroC(m)}`).join('; ')}). Saldo: de ${dineroC(cli.saldo_cents)} a ${dineroC(plan.objetivo)} (el de la hoja al 18/12${plan.pagosHoy ? `, menos ${dineroC(plan.pagosHoy)} pagados hoy` : ''}).${plan.marcasQuitadas ? ` Se quitaron ${plan.marcasQuitadas} marca(s) «No dio pago» de los días insertados.` : ''} No se borró ni se modificó ningún pago existente.`;
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidC, 'victor', PID_C, cli.id, 'Conciliación de pagos contra la hoja', detalleCliC);
          aplicadosC.push(`${e.nombre}: ${plan.insertar.length} pago(s) por ${dineroC(sumaC)}, saldo a ${dineroC(plan.objetivo)}`);
        }
        const despuesC = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_C);
        const diasC = [...porDiaC.entries()].sort().map(([f, m]) => `${f}: +${dineroC(m)}`).join('; ');
        const detalleC = [
          'Orden de Víctor (2026-12-21): conciliar la cartera 6 (Jorge Borvonio) contra la hoja del empleador «Gestión de cobranza 18-12», registrando SOLO los pagos que la hoja trae y la app no tenía (con sus fechas reales, todos ≤ 18/12), sin borrar ni modificar ningún pago existente y sin tocar la cobranza de hoy.',
          `Aplicados (${aplicadosC.length} clientes, ${totalPagosC} pagos, ${dineroC(totalInsertadoC)}): ${aplicadosC.length ? aplicadosC.join(' · ') : 'ninguno'}.`,
          saltadosC.length ? `Saltados (${saltadosC.length}): ${saltadosC.join(' · ')}.` : 'Sin clientes saltados.',
          diasC ? `Recaudado que sube en Cortes de días anteriores: ${diasC}.` : 'Ningún Corte anterior cambió.',
          `Cartera 6 antes: ${antesC.n} créditos activos, ${dineroC(antesC.s)} de saldo. Después: ${despuesC.n} créditos activos, ${dineroC(despuesC.s)} de saldo.`,
          'No se tocó a Claudia Vazquez Leon, Tomasa Hernandez Hernnadez, Fernando David Albino Ortiz, Manuela Guillen Cruz, Maria Mireya Bautista Govea, Jose Antonio Cordova Fernandez, Rocio Martinez Landa ni Maria Candelaria Duartez Nolasco, ni a ningún otro cliente, ni otra cartera, ni cajas.',
        ].join(' ');
        asentarC(aplicadosC.length ? 'Concilió la cartera de Jorge contra la hoja' : 'No aplicó la conciliación de la cartera de Jorge',
          detalleC,
          `aplicado 2026-12-21: ${aplicadosC.length} de 15 clientes conciliados, ${totalPagosC} pagos por ${dineroC(totalInsertadoC)}; saltados: ${saltadosC.length}; cartera 6 queda con ${despuesC.n} activos y ${dineroC(despuesC.s)} de saldo`);
        console.log(`[fix-conciliacion-jorge] Aplicados ${aplicadosC.length} de 15 (${totalPagosC} pagos, ${dineroC(totalInsertadoC)}); saltados ${saltadosC.length}. Cartera 6: ${despuesC.n} activos, ${dineroC(despuesC.s)}.`);
      });
    } catch (e) {
      console.error('[fix-conciliacion-jorge] Error al verificar/aplicar la conciliación:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_CONC)) {
          db.tx(() => {
            asentarC('No aplicó la conciliación de la cartera de Jorge',
              `Motivo: error interno al verificar/aplicar la conciliación (${e && e.message}). La transacción se revirtió completa: no se registró ningún pago de la conciliación y la cartera 6 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-conciliacion-jorge] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Ajustes únicos de la cartera 6 — Jorge Borvonio (Víctor,
// 2026-12-21, DESPUÉS de la conciliación contra la hoja de hoy):
// cuatro casos cerrados, ordenados expresamente por Víctor:
//
// 1. Manuela Guillen Cruz SALE de la app en esta cartera: su crédito
//    es especial y Víctor ordenó quitarlo. Se aplica la CONDONACIÓN
//    total replicando el flujo normal de la app (el mismo de los
//    retiros de las carteras 7 y 8 de hoy): renglón en
//    `condonaciones` con el saldo y las cuotas de antes, saldo en $0
//    con termino_day_key = 2026-12-21 y termino_motivo =
//    'condonacion', se quita la marca «No dio pago» de hoy si la
//    hubiera, y asiento «Condonó deuda» en la bitácora. Motivo
//    asentado: «Retiro de la cartera por indicación de Víctor».
//    OJO: Manuela tiene OTRO crédito en la cartera 7 (Antonio
//    Eslava) que NO se toca: este fix solo mira la cartera 6.
//    Guardia: UN crédito activo en la cartera 6 con ese nombre y
//    cuota $275, y su saldo vivo debe ser EXACTAMENTE $6,875 menos
//    lo que haya pagado hoy (day_key 2026-12-21, intocable).
//
// 2–4. Jorge Luria Villaseca, Ivan Salinas Cruz y Martin Zamudio
//    Chagala NO tienen atraso: tienen todos sus pagos. La app les
//    cuenta 1 pago de atraso porque su fecha de desembolso quedó un
//    día hábil antes que la de la hoja del empleador. Se ajusta SOLO
//    la fecha de desembolso del crédito (clients.fecha_desembolso)
//    a la de la hoja — y, como hace el propio flujo «Editar venta»
//    de la app, también la del renglón de desembolso que trae esa
//    misma fecha (su day_key NO cambia). No se toca ningún pago ni
//    el saldo. Fechas de la hoja: Luria 2026-12-11, Salinas
//    2026-12-15, Zamudio 2026-12-11.
//    Guardias por caso (con el atraso calculado con las MISMAS
//    funciones de la app, src/util.js, al corte de ayer 2026-12-20
//    —19 y 20 son fin de semana, así que los pagos programados
//    equivalen a los del 18/12 de la hoja— y con el saldo base, es
//    decir, sumando de vuelta lo pagado hoy): saldo vivo == saldo
//    verificado − pagos de hoy; pagos equivalentes hechos == los de
//    la hoja (Luria 5, Salinas 3, Zamudio 5); atraso ANTES del
//    ajuste == exactamente 1 pago; atraso DESPUÉS == 0. Si alguna
//    guardia falla, ESE caso se salta y la razón queda asentada.
//
// Lista cerrada: ningún otro cliente ni cartera se toca, y nada con
// day_key 2026-12-21 se modifica. No se abre ni se cierra ninguna
// caja: la app está EN USO. Aplique, salte o aborte, el veredicto
// completo (por caso, con razones, y los totales de la cartera
// antes y después) queda asentado en la bitácora de la cartera 6 en
// la misma transacción que la marca de idempotencia, porque los
// logs de Render no son accesibles. Corre UNA sola vez. SW a v58.
{
  const MARCA_FIX_AJUSTES = 'fix_ajustes_jorge_20261221';
  const yaAjustes = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_AJUSTES);
  if (!yaAjustes) {
    const { atrasoPagos: atrasoU, totalCreditoAtrasoDe: totalU, tipoDe: tipoU } = require('./util');
    const PID_A = 6, HOY_A = '2026-12-21', CORTE_A = '2026-12-20';
    const MOTIVO_MANUELA_A = 'Retiro de la cartera por indicación de Víctor';
    const victorA = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidA = victorA ? victorA.id : null;
    const dineroA = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normA = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const CASOS_FECHA_A = [
      { nombre: 'Jorge Luria Villaseca', monto: 600000, cuota: 33000, saldoBase: 660000, hechos: 5, fechaNueva: '2026-12-11' },
      { nombre: 'Ivan Salinas Cruz', monto: 500000, cuota: 27500, saldoBase: 605000, hechos: 3, fechaNueva: '2026-12-15' },
      { nombre: 'Martin Zamudio Chagala', monto: 300000, cuota: 16500, saldoBase: 330000, hechos: 5, fechaNueva: '2026-12-11' },
    ];
    const MANUELA_A = { nombre: 'Manuela Guillen Cruz', cuota: 27500, saldoBase: 687500 };
    const asentarA = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidA, 'victor', PID_A, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_AJUSTES, marcaValor);
    };
    const buscarActivoA = (nombre, cuota, monto) => {
      const filas = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_A)
        .filter((f) => normA(f.name) === normA(nombre) && f.cuota_cents === cuota
          && (monto == null || f.monto_otorgado_cents == null || f.monto_otorgado_cents === monto));
      return { filas, activos: filas.filter((f) => !f.termino_day_key) };
    };
    const pagosHoyA = (clientId) => db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1').get(clientId, HOY_A).s;
    try {
      const antesA = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_A);
      const cajaA = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_A);
      // ---------- Plan: Manuela (condonación total) ----------
      const planM = { estado: 'pendiente', razon: '', cli: null, pagosHoy: 0 };
      {
        const { filas, activos } = buscarActivoA(MANUELA_A.nombre, MANUELA_A.cuota, null);
        if (!filas.length) { planM.estado = 'saltado'; planM.razon = 'no se encontró en la cartera 6 ningún crédito con ese nombre y cuota $275'; }
        else if (!activos.length) { planM.estado = 'saltado'; planM.razon = `su crédito ya terminó (el ${filas[0].termino_day_key}) y no se toca`; }
        else if (activos.length > 1) { planM.estado = 'saltado'; planM.razon = `hay ${activos.length} créditos activos que coinciden (nombre y cuota) y no se toca ninguno por ambiguo`; }
        else {
          planM.cli = activos[0];
          planM.pagosHoy = pagosHoyA(planM.cli.id);
          const esperado = MANUELA_A.saldoBase - planM.pagosHoy;
          if (planM.cli.saldo_cents !== esperado) {
            planM.estado = 'saltado';
            planM.razon = `su saldo vivo es ${dineroA(planM.cli.saldo_cents)} y no ${dineroA(esperado)} (saldo verificado ${dineroA(MANUELA_A.saldoBase)} menos pagos de hoy ${dineroA(planM.pagosHoy)}): algo cambió después de la verificación`;
          } else planM.estado = 'listo';
        }
      }
      // ---------- Planes: fechas de desembolso ----------
      const planesF = [];
      for (const e of CASOS_FECHA_A) {
        const plan = { entrada: e, estado: 'pendiente', razon: '', cli: null, pagosHoy: 0, fechaVieja: '', desembolsoId: null, notaDesembolso: '' };
        planesF.push(plan);
        const { filas, activos } = buscarActivoA(e.nombre, e.cuota, e.monto);
        if (!filas.length) { plan.estado = 'saltado'; plan.razon = 'no se encontró en la cartera 6 ningún crédito con ese nombre, monto y cuota'; continue; }
        if (!activos.length) { plan.estado = 'saltado'; plan.razon = `el crédito ya terminó (el ${filas[0].termino_day_key}) y no se toca`; continue; }
        if (activos.length > 1) { plan.estado = 'saltado'; plan.razon = `hay ${activos.length} créditos activos que coinciden (nombre, monto y cuota) y no se toca ninguno por ambiguo`; continue; }
        const cli = activos[0];
        plan.cli = cli;
        plan.fechaVieja = cli.fecha_desembolso;
        if (tipoU(cli).key !== 'diario') { plan.estado = 'saltado'; plan.razon = `su tipo de crédito es «${tipoU(cli).key}» y no Diario: el diagnóstico verificado es de un crédito Diario y no se toca`; continue; }
        plan.pagosHoy = pagosHoyA(cli.id);
        const esperado = e.saldoBase - plan.pagosHoy;
        if (cli.saldo_cents !== esperado) {
          plan.estado = 'saltado';
          plan.razon = `su saldo vivo es ${dineroA(cli.saldo_cents)} y no ${dineroA(esperado)} (saldo verificado ${dineroA(e.saldoBase)} menos pagos de hoy ${dineroA(plan.pagosHoy)}): algo cambió después de la verificación`;
          continue;
        }
        const saldoBaseCalc = cli.saldo_cents + plan.pagosHoy;
        const hechosCalc = (totalU(cli) - saldoBaseCalc) / cli.cuota_cents;
        if (Math.abs(hechosCalc - e.hechos) > 0.01) {
          plan.estado = 'saltado';
          plan.razon = `trae ${Math.round(hechosCalc * 100) / 100} pagos equivalentes hechos y la hoja dice ${e.hechos}: no cuadra y no se toca`;
          continue;
        }
        const atrasoAntes = atrasoU({ ...cli, saldo_cents: saldoBaseCalc }, CORTE_A);
        if (Math.abs(atrasoAntes - 1) > 0.01) {
          plan.estado = 'saltado';
          plan.razon = `su atraso calculado antes del ajuste es ${Math.round(atrasoAntes * 100) / 100} pago(s) (fecha de desembolso en la app: ${plan.fechaVieja}) y no exactamente 1: no es el caso verificado y no se toca`;
          continue;
        }
        const atrasoDespues = atrasoU({ ...cli, saldo_cents: saldoBaseCalc, fecha_desembolso: e.fechaNueva }, CORTE_A);
        if (Math.abs(atrasoDespues) > 0.01) {
          plan.estado = 'saltado';
          plan.razon = `con la fecha de la hoja (${e.fechaNueva}) su atraso quedaría en ${Math.round(atrasoDespues * 100) / 100} pago(s) y no en 0: no cuadra y no se toca`;
          continue;
        }
        // Renglón de desembolso que trae la fecha vieja (para sincronizar
        // su fecha_desembolso como hace «Editar venta»; su day_key no cambia).
        const disb = db.prepare('SELECT * FROM disbursements WHERE client_id = ? ORDER BY id').all(cli.id);
        const coinciden = disb.filter((d) => d.fecha_desembolso === plan.fechaVieja);
        if (coinciden.length === 1) plan.desembolsoId = coinciden[0].id;
        else if (coinciden.length === 0) plan.notaDesembolso = 'sin renglón de desembolso con la fecha anterior (no se tocó la tabla de desembolsos)';
        else plan.notaDesembolso = `hay ${coinciden.length} renglones de desembolso con la fecha anterior y no se tocó ninguno por ambiguo`;
        plan.estado = 'listo';
      }
      // ---------- Aplicación (una sola transacción) ----------
      const aplicados = [], saltados = [];
      db.tx(() => {
        if (planM.estado === 'listo') {
          const cli = planM.cli;
          const saldoVivo = cli.saldo_cents;
          db.prepare('UPDATE clients SET saldo_cents = 0, cuotas_restantes = 0, termino_day_key = ?, termino_motivo = ? WHERE id = ?')
            .run(HOY_A, 'condonacion', cli.id);
          db.prepare('INSERT INTO condonaciones (client_id, portfolio_id, day_key, amount_cents, descripcion, user_id, saldo_antes_cents, cuotas_antes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(cli.id, PID_A, HOY_A, saldoVivo, MOTIVO_MANUELA_A, uidA, saldoVivo, cli.cuotas_restantes);
          db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(cli.id, HOY_A);
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidA, 'victor', PID_A, cli.id, 'Condonó deuda', `${MANUELA_A.nombre}: ${dineroA(saldoVivo)} · ${MOTIVO_MANUELA_A}`);
          aplicados.push(`Manuela Guillen Cruz: crédito retirado de la app por condonación total de ${dineroA(saldoVivo)} (motivo «${MOTIVO_MANUELA_A}»${planM.pagosHoy ? `; hoy había pagado ${dineroA(planM.pagosHoy)}, que no se tocó` : ''})`);
        } else {
          saltados.push(`Manuela Guillen Cruz — ${planM.razon}`);
        }
        for (const plan of planesF) {
          const e = plan.entrada;
          if (plan.estado !== 'listo') { saltados.push(`${e.nombre} — ${plan.razon}`); continue; }
          db.prepare('UPDATE clients SET fecha_desembolso = ? WHERE id = ?').run(e.fechaNueva, plan.cli.id);
          if (plan.desembolsoId) db.prepare('UPDATE disbursements SET fecha_desembolso = ? WHERE id = ?').run(e.fechaNueva, plan.desembolsoId);
          const detalleF = `Corrección de fecha de desembolso (orden de Víctor, 2026-12-21): en la app traía ${plan.fechaVieja} y la hoja del empleador «Gestión de cobranza 18-12» dice ${e.fechaNueva}; con la fecha anterior la app le contaba 1 pago de atraso (${dineroA(e.cuota)}) y con la de la hoja queda al corriente (${e.hechos} pagos programados al 18/12 = ${e.hechos} pagos hechos). Se ajustó SOLO la fecha de desembolso del crédito${plan.desembolsoId ? ' y la de su renglón de desembolso (su day_key no cambió)' : ''}${plan.notaDesembolso ? `; ${plan.notaDesembolso}` : ''}. No se tocó ningún pago ni su saldo (${dineroA(e.saldoBase)}${plan.pagosHoy ? `, menos ${dineroA(plan.pagosHoy)} pagados hoy` : ''}).`;
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidA, 'victor', PID_A, plan.cli.id, 'Corrigió fecha de desembolso', detalleF);
          aplicados.push(`${e.nombre}: fecha de desembolso ${plan.fechaVieja} → ${e.fechaNueva} (queda al corriente; saldo sin cambio en ${dineroA(e.saldoBase)})`);
        }
        const despuesA = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_A);
        const detalleA = [
          'Orden de Víctor (2026-12-21): ajustes en la cartera 6 (Jorge Borvonio) tras la conciliación contra la hoja: retirar de la app el crédito especial de Manuela Guillen Cruz (condonación total) y corregir la fecha de desembolso de Jorge Luria Villaseca (a 2026-12-11), Ivan Salinas Cruz (a 2026-12-15) y Martin Zamudio Chagala (a 2026-12-11), que no tienen atraso — la app les contaba 1 pago porque su fecha quedó un día hábil antes que la de la hoja.',
          `Aplicados (${aplicados.length}): ${aplicados.length ? aplicados.join(' · ') : 'ninguno'}.`,
          saltados.length ? `Saltados (${saltados.length}): ${saltados.join(' · ')}.` : 'Sin casos saltados.',
          `Cartera 6 antes: ${antesA.n} créditos activos, ${dineroA(antesA.s)} de saldo. Después: ${despuesA.n} créditos activos, ${dineroA(despuesA.s)} de saldo.`,
          `Caja de la cartera 6 al aplicar: ${cajaA ? `abierta con día ${cajaA.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó el otro crédito de Manuela Guillen Cruz en la cartera 7, ni a ningún otro cliente, ni otra cartera, ni ningún pago, ni la cobranza de hoy.',
        ].join(' ');
        asentarA(aplicados.length ? 'Aplicó ajustes de la cartera de Jorge (Manuela y fechas)' : 'No aplicó los ajustes de la cartera de Jorge',
          detalleA,
          `aplicado 2026-12-21: ${aplicados.length} de 4 casos; saltados: ${saltados.length}; cartera 6 queda con ${despuesA.n} activos y ${dineroA(despuesA.s)} de saldo`);
        console.log(`[fix-ajustes-jorge] Aplicados ${aplicados.length} de 4; saltados ${saltados.length}. Cartera 6: ${despuesA.n} activos, ${dineroA(despuesA.s)}.`);
      });
    } catch (e) {
      console.error('[fix-ajustes-jorge] Error al verificar/aplicar los ajustes:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_AJUSTES)) {
          db.tx(() => {
            asentarA('No aplicó los ajustes de la cartera de Jorge',
              `Motivo: error interno al verificar/aplicar los ajustes (${e && e.message}). La transacción se revirtió completa: no se condonó a Manuela Guillen Cruz ni se corrigió ninguna fecha, y la cartera 6 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-ajustes-jorge] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}


// =====================================================================
// Ajuste único de la cartera 6 — Jorge Borvonio (Víctor, 2026-12-21,
// DESPUÉS de la conciliación y los ajustes de hoy): tres clientes en
// los que la app trae MÁS pagos que la hoja del empleador «Gestión de
// cobranza 18-12». En la conciliación de la mañana estos tres quedaron
// fuera porque ahí solo se registraron pagos faltantes y no se borraba
// nada; ahora Víctor ordenó expresamente lo contrario para ellos:
// «ponlos a como esta mi hoja». Los tres quedan EXACTAMENTE como dice
// la hoja al 18/12:
//
//   · Claudia Vazquez Leon: saldo app $1,320 → hoja $1,430 (cuota
//     $110; sobra 1 pago de $110 en la app).
//   · Tomasa Hernandez Hernnadez: saldo app $4,180 → hoja $4,400
//     (cuota $220; sobra 1 pago de $220).
//   · Fernando David Albino Ortiz: saldo app $110 → hoja $660
//     (cuota $110; sobran 5 pagos de $110).
//
// Método por cliente (con los datos vivos de la BD):
// - Se localiza el crédito activo de la cartera 6 por nombre
//   normalizado, monto y cuota; si no hay exactamente uno, se salta.
// - pagos_hoy = pagos del crédito con day_key 2026-12-21 (la cobranza
//   de hoy NO se toca).
// - GUARDIA: el saldo vivo debe ser EXACTO saldo_app − pagos_hoy; si
//   no, se salta (algo cambió después de la verificación).
// - Se compara el historial de pagos del crédito en la app (applied,
//   fecha ≤ 2026-12-18) contra el de la hoja como multiconjuntos
//   (fecha|monto). Los que están en la app y NO en la hoja son los
//   SOBRANTES y se eliminan SOLO ellos, con la mecánica de la propia
//   app al quitar un pago: se borra el renglón y el saldo y las
//   cuotas se recalculan (saldo final = saldo de la hoja − pagos de
//   hoy; cuotas = saldo ÷ cuota, como en aplicarPagoAlCliente), y la
//   cadena de «saldo de antes» de los pagos POSTERIORES que la traen
//   se repara sumándoles lo eliminado que iba antes de ellos (el
//   mismo cuidado del fix de Elizabeth Galmich del 2026-12-10), para
//   que un «Quitar pago» futuro siga cuadrando.
// - GUARDIAS de salto: si la hoja trae pagos que la app no trae (no
//   es el caso verificado: aquí la app trae de más), si los sobrantes
//   no suman EXACTO la diferencia de saldos, si el cliente trae
//   condonaciones (su cadena de saldos ya no es solo de pagos y el
//   borrado seguro no aplica directo), o si trae pagos aplicados con
//   fecha posterior al corte de la hoja que no sean de hoy (19/20),
//   ESE cliente se salta y la razón queda asentada. No se modifica
//   ningún otro pago, cliente ni cartera, ni nada con day_key
//   2026-12-21, y no se abre ni se cierra ninguna caja: la app está
//   EN USO.
// - Al borrar pagos, el recaudado de los Cortes de los días borrados
//   BAJA (las vistas lo calculan de los pagos): el veredicto lista
//   cuánto baja cada día, y la mora de la cartera que resulte según
//   las funciones de la propia app (atraso acumulado al cierre de
//   ayer 2026-12-20).
//
// Aplique, salte o aborte, el veredicto completo (por cliente, con
// los pagos eliminados y las razones) queda asentado en la bitácora
// de la cartera 6 en la misma transacción que la marca de
// idempotencia, porque los logs de Render no son accesibles. Corre
// UNA sola vez (marca en config). SW a v59.
{
  const MARCA_FIX_SOB = 'fix_sobrantes_jorge_20261221';
  const yaSob = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_SOB);
  if (!yaSob) {
    const { atrasoPagos: atrasoSob, enAtraso: enAtrasoSob } = require('./util');
    const PID_S = 6, HOY_S = '2026-12-21', CORTE_S = '2026-12-18', CORTE_MORA_S = '2026-12-20';
    const victorS = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidS = victorS ? victorS.id : null;
    const dineroS = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normS = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const fmtPagosS = (a) => String(Math.round((Number(a) || 0) * 100) / 100);
    // [nombre, monto, cuota, saldo app 21/12, saldo hoja 18/12, historial de pagos de la hoja (fecha, monto)] — todo en centavos.
    const LISTA_S = [
      {
        nombre: 'Claudia Vazquez Leon', monto: 200000, cuota: 11000, saldoApp: 132000, saldoHoja: 143000,
        pagos: [['2026-12-02', 22000], ['2026-12-07', 11000], ['2026-12-08', 11000], ['2026-12-09', 11000], ['2026-12-10', 11000], ['2026-12-11', 11000], ['2026-12-14', 11000], ['2026-12-15', 11000], ['2026-12-16', 11000], ['2026-12-17', 11000], ['2026-12-18', 11000]],
      },
      {
        nombre: 'Tomasa Hernandez Hernnadez', monto: 400000, cuota: 22000, saldoApp: 418000, saldoHoja: 440000,
        pagos: [['2026-12-14', 22000], ['2026-12-15', 22000], ['2026-12-16', 22000], ['2026-12-17', 22000], ['2026-12-18', 22000]],
      },
      {
        nombre: 'Fernando David Albino Ortiz', monto: 200000, cuota: 11000, saldoApp: 11000, saldoHoja: 66000,
        pagos: [['2026-11-25', 11000], ['2026-11-26', 11000], ['2026-11-27', 11000], ['2026-11-30', 22000], ['2026-12-01', 11000], ['2026-12-02', 22000], ['2026-12-07', 11000], ['2026-12-08', 44000], ['2026-12-14', 11000], ['2026-12-15', 22000], ['2026-12-17', 22000], ['2026-12-18', 11000]],
      },
    ];
    const asentarS = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidS, 'victor', PID_S, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_SOB, marcaValor);
    };
    // Mora de la cartera 6 con las MISMAS funciones de la app
    // (src/util.js, como la calcula src/stats.js): saldo completo de
    // los clientes en atraso acumulado al cierre de ayer.
    const moraCarteraS = () => {
      const activos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').all(PID_S);
      const saldoTotal = activos.reduce((s, c) => s + c.saldo_cents, 0);
      const enMora = activos.filter((c) => enAtrasoSob(c, CORTE_MORA_S));
      const moraSaldo = enMora.reduce((s, c) => s + c.saldo_cents, 0);
      return { n: activos.length, saldoTotal, moraSaldo, moraN: enMora.length, pct: saldoTotal > 0 ? (moraSaldo / saldoTotal) * 100 : 0 };
    };
    try {
      const antesS = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_S);
      const moraAntesS = moraCarteraS();
      const planesS = [];
      for (const e of LISTA_S) {
        const plan = { entrada: e, estado: 'pendiente', razon: '', cli: null, pagosHoy: 0, objetivo: 0, eliminar: [] };
        planesS.push(plan);
        const filasS = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_S)
          .filter((f) => normS(f.name) === normS(e.nombre) && f.cuota_cents === e.cuota
            && (f.monto_otorgado_cents == null || f.monto_otorgado_cents === e.monto));
        const activosS = filasS.filter((f) => !f.termino_day_key);
        if (!filasS.length) { plan.estado = 'saltado'; plan.razon = 'no se encontró en la cartera 6 ningún crédito con ese nombre, monto y cuota'; continue; }
        if (!activosS.length) { plan.estado = 'saltado'; plan.razon = `el crédito ya terminó (el ${filasS[0].termino_day_key}) y no se toca`; continue; }
        if (activosS.length > 1) { plan.estado = 'saltado'; plan.razon = `hay ${activosS.length} créditos activos que coinciden (nombre, monto y cuota) y no se toca ninguno por ambiguo`; continue; }
        const cli = activosS[0];
        plan.cli = cli;
        plan.pagosHoy = db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1").get(cli.id, HOY_S).s;
        const esperadoS = e.saldoApp - plan.pagosHoy;
        if (cli.saldo_cents !== esperadoS) {
          plan.estado = 'saltado';
          plan.razon = `su saldo vivo es ${dineroS(cli.saldo_cents)} y no ${dineroS(esperadoS)} (saldo verificado ${dineroS(e.saldoApp)} menos pagos de hoy ${dineroS(plan.pagosHoy)}): algo cambió después de la verificación`;
          continue;
        }
        plan.objetivo = e.saldoHoja - plan.pagosHoy;
        if (plan.objetivo <= 0) { plan.estado = 'saltado'; plan.razon = `con los pagos de hoy (${dineroS(plan.pagosHoy)}) el saldo según la hoja quedaría en ${dineroS(plan.objetivo)}: no es el caso verificado y no se toca`; continue; }
        const condsS = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
        if (condsS > 0) { plan.estado = 'saltado'; plan.razon = `trae ${condsS} condonación(es) registrada(s): su cadena de saldos ya no es solo de pagos y el borrado seguro no aplica directo; no se toca`; continue; }
        const posterioresS = db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key > ? AND day_key <> ? ORDER BY day_key').all(cli.id, CORTE_S, HOY_S);
        if (posterioresS.length) {
          plan.estado = 'saltado';
          plan.razon = `trae ${posterioresS.length} pago(s) aplicado(s) con fecha posterior al corte de la hoja que no son de hoy (${posterioresS.map((p) => `${p.day_key}: ${dineroS(p.amount_cents)}`).join('; ')}): habría que tocarlos y no se toca`;
          continue;
        }
        // Multiconjuntos (fecha|monto) del historial: app (applied,
        // ≤ corte) vs hoja. Se conservan los renglones más antiguos
        // que la hoja sí trae; los que sobran son los sobrantes.
        const claveS = (f, m) => `${f}|${m}`;
        const enAppS = new Map();
        for (const p of db.prepare('SELECT id, day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key <= ? ORDER BY id').all(cli.id, CORTE_S)) {
          const k = claveS(p.day_key, p.amount_cents);
          if (!enAppS.has(k)) enAppS.set(k, []);
          enAppS.get(k).push(p);
        }
        const faltanS = [];
        for (const [f, m] of e.pagos) {
          const k = claveS(f, m);
          const lista = enAppS.get(k);
          if (lista && lista.length) lista.shift();
          else faltanS.push([f, m]);
        }
        if (faltanS.length) {
          plan.estado = 'saltado';
          plan.razon = `la hoja trae ${faltanS.length} pago(s) que la app no trae (${faltanS.map(([f, m]) => `${f}: ${dineroS(m)}`).join('; ')}): no es el caso verificado (aquí la app trae de más) y borrar no dejaría el historial exacto de la hoja`;
          continue;
        }
        const sobrantesS = [];
        for (const lista of enAppS.values()) for (const p of lista) sobrantesS.push(p);
        sobrantesS.sort((a, b) => a.id - b.id);
        const sumaSobrantesS = sobrantesS.reduce((t, p) => t + p.amount_cents, 0);
        // La app trae MÁS pagos, así que su saldo es MENOR: los
        // sobrantes deben sumar lo que el saldo de la hoja excede
        // al de la app.
        const diferenciaS = e.saldoHoja - e.saldoApp;
        if (sumaSobrantesS !== diferenciaS) {
          plan.estado = 'saltado';
          plan.razon = `los pagos que la app trae y la hoja no suman ${dineroS(sumaSobrantesS)} y la diferencia de saldos es ${dineroS(diferenciaS)}: no cuadra exacto y no se toca`;
          continue;
        }
        if (!sobrantesS.length) { plan.estado = 'saltado'; plan.razon = 'su historial ya coincide con la hoja: no hay pagos sobrantes que eliminar'; continue; }
        plan.eliminar = sobrantesS;
        plan.estado = 'listo';
      }
      const aplicadosS = [], saltadosS = [];
      let totalEliminadoS = 0, totalPagosS = 0;
      const porDiaS = new Map();
      db.tx(() => {
        const delPagoS = db.prepare('DELETE FROM payments WHERE id = ?');
        const posterioresDeS = db.prepare('SELECT id, saldo_antes_cents FROM payments WHERE client_id = ? AND id > ? AND saldo_antes_cents IS NOT NULL ORDER BY id');
        const updCadenaS = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
        for (const plan of planesS) {
          const e = plan.entrada;
          if (plan.estado !== 'listo') { saltadosS.push(`${e.nombre} — ${plan.razon}`); continue; }
          const cli = plan.cli;
          let sumaS = 0;
          const detallePagosS = [];
          const reparadosS = new Set();
          for (const row of plan.eliminar) {
            // Repara la cadena de «saldo de antes» de los pagos
            // posteriores que la traen (como el fix de Elizabeth):
            // su saldo de antes sube por lo eliminado que iba antes
            // de ellos, y sus cuotas de antes se recalculan del
            // saldo, con la fórmula de la propia app.
            for (const post of posterioresDeS.all(cli.id, row.id)) {
              const nuevoAntesS = post.saldo_antes_cents + row.amount_cents;
              updCadenaS.run(nuevoAntesS, Math.round((nuevoAntesS / cli.cuota_cents) * 100) / 100, post.id);
              reparadosS.add(post.id);
            }
            delPagoS.run(row.id);
            sumaS += row.amount_cents;
            porDiaS.set(row.day_key, (porDiaS.get(row.day_key) || 0) + row.amount_cents);
            detallePagosS.push(`${row.day_key}: ${dineroS(row.amount_cents)} (#${row.id})`);
          }
          const cuotasS = Math.round((plan.objetivo / cli.cuota_cents) * 100) / 100;
          db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(plan.objetivo, cuotasS, cli.id);
          totalEliminadoS += sumaS; totalPagosS += plan.eliminar.length;
          const cliDespuesS = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
          const atrasoDespuesS = atrasoSob(cliDespuesS, CORTE_MORA_S);
          const atrasoTxtS = atrasoDespuesS > 0.01
            ? `${fmtPagosS(atrasoDespuesS)} pago(s) (${dineroS(Math.round(atrasoDespuesS * cli.cuota_cents))} de atraso)`
            : (atrasoDespuesS < -0.01
              ? `0 pago(s) (al corriente; trae ${fmtPagosS(-atrasoDespuesS)} pago(s) adelantados)`
              : '0 pago(s) (al corriente)');
          const detalleCliS = `Ajuste contra la hoja «Gestión de cobranza 18-12» (orden de Víctor, 2026-12-21: «ponlos a como esta mi hoja»): se eliminaron ${plan.eliminar.length} pago(s) que la app traía y la hoja no, por ${dineroS(sumaS)} (${detallePagosS.join('; ')}). Saldo: de ${dineroS(cli.saldo_cents)} a ${dineroS(plan.objetivo)} (el de la hoja al 18/12${plan.pagosHoy ? `, menos ${dineroS(plan.pagosHoy)} pagados hoy, que no se tocaron` : ''}).${reparadosS.size ? ` Se reparó el «saldo de antes» de ${reparadosS.size} pago(s) posteriores.` : ''} Su atraso al cierre de ayer queda en ${atrasoTxtS}. No se tocó ningún otro pago suyo.`;
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidS, 'victor', PID_S, cli.id, 'Quitó pago sobrante contra la hoja', detalleCliS);
          aplicadosS.push(`${e.nombre}: ${plan.eliminar.length} pago(s) por ${dineroS(sumaS)} eliminados, saldo a ${dineroS(plan.objetivo)}, atraso al cierre de ayer en ${atrasoTxtS}`);
        }
        const despuesS = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_S);
        const moraDespuesS = moraCarteraS();
        const diasS = [...porDiaS.entries()].sort().map(([f, m]) => `${f}: −${dineroS(m)}`).join('; ');
        const fmtMoraS = (m) => `${dineroS(m.moraSaldo)} (${(Math.round(m.pct * 10) / 10).toLocaleString('es-MX')}% · ${m.moraN} cliente(s))`;
        const detalleS = [
          'Orden de Víctor (2026-12-21): los tres clientes de la cartera 6 (Jorge Borvonio) en los que la app traía MÁS pagos que la hoja del empleador «Gestión de cobranza 18-12» quedan EXACTAMENTE como dice la hoja («ponlos a como esta mi hoja»): se eliminan SOLO los pagos que la app trae y la hoja no (con el saldo y las cuotas recalculados como hace la propia app al quitar un pago), sin tocar la cobranza de hoy ni ningún otro pago.',
          `Aplicados (${aplicadosS.length} clientes, ${totalPagosS} pagos, ${dineroS(totalEliminadoS)}): ${aplicadosS.length ? aplicadosS.join(' · ') : 'ninguno'}.`,
          saltadosS.length ? `Saltados (${saltadosS.length}): ${saltadosS.join(' · ')}.` : 'Sin clientes saltados.',
          diasS ? `Recaudado que baja en Cortes de días anteriores: ${diasS}.` : 'Ningún Corte anterior cambió.',
          `Cartera 6 antes: ${antesS.n} créditos activos, ${dineroS(antesS.s)} de saldo. Después: ${despuesS.n} créditos activos, ${dineroS(despuesS.s)} de saldo.`,
          `Mora de la cartera 6 (regla de la app, al cierre de ayer ${CORTE_MORA_S}): antes ${fmtMoraS(moraAntesS)}; después ${fmtMoraS(moraDespuesS)}.`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni ningún registro con day_key 2026-12-21.',
        ].join(' ');
        asentarS(aplicadosS.length ? 'Quitó pagos sobrantes de la cartera de Jorge contra la hoja' : 'No aplicó el ajuste de pagos sobrantes de la cartera de Jorge',
          detalleS,
          `aplicado 2026-12-21: ${aplicadosS.length} de 3 clientes ajustados a la hoja, ${totalPagosS} pagos sobrantes por ${dineroS(totalEliminadoS)} eliminados; saltados: ${saltadosS.length}; cartera 6 queda con ${despuesS.n} activos, ${dineroS(despuesS.s)} de saldo y mora de ${dineroS(moraDespuesS.moraSaldo)} (${moraDespuesS.moraN} clientes)`);
        console.log(`[fix-sobrantes-jorge] Aplicados ${aplicadosS.length} de 3 (${totalPagosS} pagos, ${dineroS(totalEliminadoS)}); saltados ${saltadosS.length}. Cartera 6: ${despuesS.n} activos, ${dineroS(despuesS.s)}; mora ${dineroS(moraDespuesS.moraSaldo)} (${moraDespuesS.moraN} clientes).`);
      });
    } catch (e) {
      console.error('[fix-sobrantes-jorge] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_SOB)) {
          db.tx(() => {
            asentarS('No aplicó el ajuste de pagos sobrantes de la cartera de Jorge',
              `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se eliminó ningún pago y la cartera 6 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-sobrantes-jorge] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Ajuste único de la cartera 1 — Jennifer Fonseca (Víctor,
// 2026-12-21): la ÚLTIMA cartera del cruce contra la hoja del
// empleador «Gestión de cobranza 18-12» (corte 2026-12-18). Víctor
// ordenó expresamente («modifica todos a como esta en la hoja»)
// dejar NUEVE créditos EXACTAMENTE con el saldo de la hoja. El
// cruce de esta mañana (lista de la app ~10:22 contra la hoja)
// encontró 32 créditos coincidentes, 8 con diferencia de saldo,
// renglones que solo difieren en la escritura del nombre (Fidencia,
// Omar de Jesus, Jose Arturo Jaico: coinciden en saldo y NO se
// tocan) e Isidoro Torres Hernandez, que viene en la hoja ($165) y
// NO existe en la app: Víctor dijo que no se toma en cuenta y NO se
// crea. En esta cartera la dirección dominante es la contraria a la
// de Jorge: en OCHO créditos la app trae MÁS pagos que la hoja
// (saldo MENOR) y solo en uno trae MENOS:
//
// A) SOBRAN pagos en la app (se eliminan SOLO los sobrantes, con la
//    mecánica del fix_sobrantes_jorge_20261221: multiconjuntos
//    (fecha|monto) del historial aplicado (≤ 2026-12-18) contra el
//    de la hoja; se borra el renglón sobrante y el saldo y las
//    cuotas se recalculan como hace la propia app al quitar un
//    pago, reparando la cadena de «saldo de antes» de los pagos
//    posteriores que la traen):
//    1. Martina Bernabe Torres: $11,880 → $12,375 (sobra 1 pago de
//       $495; en la hoja su crédito va con 0 pagos).
//    2. Emmanuel Rodriguez Dominguez: $1,320 → $1,760 (sobran 2
//       pagos de $220).
//    3. Victor Manuel Ortiz Valencia: $2,475 → $2,750 (sobra 1 de
//       $275).
//    4. Maria Elena Hipolito Hernandez: $7,645 → $7,920 (sobran
//       $275 en parciales; la hoja le trae un solo pago, el del
//       18/12 por $330).
//    5. Ana Luisa Oseguera Perez: $2,135 → $2,300 (sobra 1 de $165).
//    6. Guadalupe Montejo Romero: $3,960 → $4,125 (sobra 1 de $165;
//       su renglón de la hoja es un crédito del 18/12 SIN pagos, y
//       se exige además que el monto del crédito en la app sea
//       $3,000 como en la hoja).
//    7. Ana Karina Antonio Dominguez: $825 → $890 (sobran $65 en
//       parciales).
//    8. David Pacheco Pomian (en la hoja «David Pachedo Pomian»):
//       $2,640 → $2,805 (sobra 1 de $165).
// B) FALTA un pago en la app (se inserta SOLO el faltante, con su
//    fecha real de la hoja y la convención del historial importado
//    de la conciliación de Jorge: applied=1, metodo='efectivo', sin
//    saldo_antes; si el día traía marca «No dio pago», se quita):
//    9. Margarita Lopez Dominguez: $3,300 → $3,280 (faltan $20: se
//       comparan los totales por fecha app vs hoja y la fecha donde
//       la hoja trae $20 más recibe un pago de $20 en esa fecha —
//       en la hoja su pago del 2026-12-03 es de $350 contra los $330
//       de la app —; si el faltante no se ubica en UNA sola fecha
//       exacta, el caso se salta).
//
// - GUARDIAS por cliente (cualquiera que falle lo salta, con la
//   razón exacta asentada): crédito activo único en la cartera 1
//   con ese nombre, monto y cuota; saldo vivo == saldo verificado
//   de esta mañana − pagos de HOY (day_key 2026-12-21, intocables);
//   tras el ajuste el saldo debe quedar == saldo de la hoja −
//   pagos de hoy; sin condonaciones (la cadena de saldos ya no
//   sería solo de pagos); sin pagos aplicados con fecha posterior
//   al corte de la hoja que no sean de hoy; y los sobrantes o el
//   faltante deben sumar EXACTO la diferencia de saldos.
// - Al borrar pagos baja el recaudado de los Cortes de los días
//   borrados y al insertar el de Margarita sube el de su día: el
//   veredicto lista ambos movimientos por día, y la mora de la
//   cartera que resulte según las funciones de la propia app
//   (atraso acumulado al cierre de ayer 2026-12-20).
//
// Aplique, salte o aborte, el veredicto completo (por cliente, con
// los movimientos y las razones) queda asentado en la bitácora de
// la cartera 1 en la misma transacción que la marca de
// idempotencia, porque los logs de Render no son accesibles. No se
// abre ni se cierra ninguna caja: la app está EN USO. Corre UNA
// sola vez (marca en config). SW a v60.
{
  const MARCA_FIX_JEN = 'fix_ajustes_jennifer_20261221';
  const yaJen = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_JEN);
  if (!yaJen) {
    const { atrasoPagos: atrasoJ, enAtraso: enAtrasoJ } = require('./util');
    const PID_J = 1, HOY_J = '2026-12-21', CORTE_J = '2026-12-18', CORTE_MORA_J = '2026-12-20';
    const victorJ = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidJ = victorJ ? victorJ.id : null;
    const dineroJ = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normJ = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const fmtPagosJ = (a) => String(Math.round((Number(a) || 0) * 100) / 100);
    // [nombre en la app, monto, cuota, saldo app 21/12 ~10:22, saldo hoja 18/12, tipo, historial de pagos de la hoja (fecha, monto)] — todo en centavos.
    const LISTA_J = [
      { nombre: 'Martina Bernabe Torres', monto: 900000, cuota: 49500, saldoApp: 1188000, saldoHoja: 1237500, tipo: 'sobran',
        pagos: [] },
      { nombre: 'Emmanuel Rodriguez Dominguez', monto: 400000, cuota: 22000, saldoApp: 132000, saldoHoja: 176000, tipo: 'sobran',
        pagos: [['2026-11-26', 22000], ['2026-11-27', 22000], ['2026-11-30', 22000], ['2026-12-01', 22000], ['2026-12-02', 22000], ['2026-12-03', 22000], ['2026-12-09', 88000], ['2026-12-10', 22000], ['2026-12-11', 22000], ['2026-12-14', 22000], ['2026-12-15', 22000], ['2026-12-16', 22000], ['2026-12-17', 22000], ['2026-12-18', 22000]] },
      { nombre: 'Victor Manuel Ortiz Valencia', monto: 500000, cuota: 27500, saldoApp: 247500, saldoHoja: 275000, tipo: 'sobran',
        pagos: [['2026-11-30', 27500], ['2026-12-01', 27500], ['2026-12-02', 27500], ['2026-12-03', 27500], ['2026-12-04', 27500], ['2026-12-07', 27500], ['2026-12-08', 27500], ['2026-12-09', 27500], ['2026-12-10', 27500], ['2026-12-11', 27500], ['2026-12-14', 27500], ['2026-12-15', 27500], ['2026-12-16', 27500], ['2026-12-17', 27500], ['2026-12-18', 27500]] },
      { nombre: 'Maria Elena Hipolito Hernandez', monto: 600000, cuota: 33000, saldoApp: 764500, saldoHoja: 792000, tipo: 'sobran',
        pagos: [['2026-12-18', 33000]] },
      { nombre: 'Ana Luisa Oseguera Perez', monto: 300000, cuota: 16500, saldoApp: 213500, saldoHoja: 230000, tipo: 'sobran',
        pagos: [['2026-12-07', 16500], ['2026-12-08', 16500], ['2026-12-09', 16500], ['2026-12-10', 16500], ['2026-12-11', 83500], ['2026-12-16', 33000]] },
      { nombre: 'Guadalupe Montejo Romero', monto: 300000, cuota: 16500, saldoApp: 396000, saldoHoja: 412500, tipo: 'sobran', exigeMonto: true,
        pagos: [] },
      { nombre: 'Ana Karina Antonio Dominguez', monto: 300000, cuota: 16500, saldoApp: 82500, saldoHoja: 89000, tipo: 'sobran',
        pagos: [['2026-11-20', 16500], ['2026-11-23', 16500], ['2026-11-24', 16500], ['2026-11-25', 16500], ['2026-11-26', 16500], ['2026-11-27', 16500], ['2026-11-30', 16500], ['2026-12-01', 16500], ['2026-12-02', 16500], ['2026-12-03', 16500], ['2026-12-04', 16500], ['2026-12-07', 16500], ['2026-12-08', 16500], ['2026-12-09', 16500], ['2026-12-10', 16500], ['2026-12-14', 16500], ['2026-12-15', 33000], ['2026-12-16', 16500], ['2026-12-18', 10000]] },
      { nombre: 'David Pacheco Pomian', monto: 300000, cuota: 16500, saldoApp: 264000, saldoHoja: 280500, tipo: 'sobran',
        pagos: [['2026-12-09', 49500], ['2026-12-14', 16500], ['2026-12-15', 16500], ['2026-12-16', 16500], ['2026-12-17', 16500], ['2026-12-18', 16500]] },
      { nombre: 'Margarita Lopez Dominguez', monto: 600000, cuota: 33000, saldoApp: 330000, saldoHoja: 328000, tipo: 'falta',
        pagos: [['2026-11-30', 33000], ['2026-12-01', 33000], ['2026-12-02', 33000], ['2026-12-03', 35000], ['2026-12-04', 33000], ['2026-12-07', 33000], ['2026-12-08', 33000], ['2026-12-09', 33000], ['2026-12-11', 66000], ['2026-12-14', 33000], ['2026-12-15', 33000], ['2026-12-16', 33000], ['2026-12-17', 33000], ['2026-12-18', 33000]] }
    ];
    const asentarJ = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidJ, 'victor', PID_J, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_JEN, marcaValor);
    };
    // Mora de la cartera 1 con las MISMAS funciones de la app
    // (src/util.js, como la calcula src/stats.js): saldo completo de
    // los clientes en atraso acumulado al cierre de ayer.
    const moraCarteraJ = () => {
      const activos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').all(PID_J);
      const saldoTotal = activos.reduce((s, c) => s + c.saldo_cents, 0);
      const enMora = activos.filter((c) => enAtrasoJ(c, CORTE_MORA_J));
      const moraSaldo = enMora.reduce((s, c) => s + c.saldo_cents, 0);
      return { n: activos.length, saldoTotal, moraSaldo, moraN: enMora.length, pct: saldoTotal > 0 ? (moraSaldo / saldoTotal) * 100 : 0 };
    };
    const atrasoTxtJ = (cliDespues) => {
      const a = atrasoJ(cliDespues, CORTE_MORA_J);
      return a > 0.01
        ? `${fmtPagosJ(a)} pago(s) (${dineroJ(Math.round(a * cliDespues.cuota_cents))} de atraso)`
        : (a < -0.01
          ? `0 pago(s) (al corriente; trae ${fmtPagosJ(-a)} pago(s) adelantados)`
          : '0 pago(s) (al corriente)');
    };
    try {
      const antesJ = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_J);
      const moraAntesJ = moraCarteraJ();
      const planesJ = [];
      for (const e of LISTA_J) {
        const plan = { entrada: e, estado: 'pendiente', razon: '', cli: null, pagosHoy: 0, objetivo: 0, eliminar: [], insertar: [], marcasQuitadas: 0 };
        planesJ.push(plan);
        const filasJ = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_J)
          .filter((f) => normJ(f.name) === normJ(e.nombre) && f.cuota_cents === e.cuota
            && (e.exigeMonto ? f.monto_otorgado_cents === e.monto : (f.monto_otorgado_cents == null || f.monto_otorgado_cents === e.monto)));
        const activosJ = filasJ.filter((f) => !f.termino_day_key);
        if (!filasJ.length) { plan.estado = 'saltado'; plan.razon = 'no se encontró en la cartera 1 ningún crédito con ese nombre, monto y cuota'; continue; }
        if (!activosJ.length) { plan.estado = 'saltado'; plan.razon = `el crédito ya terminó (el ${filasJ[0].termino_day_key}) y no se toca`; continue; }
        if (activosJ.length > 1) { plan.estado = 'saltado'; plan.razon = `hay ${activosJ.length} créditos activos que coinciden (nombre, monto y cuota) y no se toca ninguno por ambiguo`; continue; }
        const cli = activosJ[0];
        plan.cli = cli;
        plan.pagosHoy = db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1").get(cli.id, HOY_J).s;
        const esperadoJ = e.saldoApp - plan.pagosHoy;
        if (cli.saldo_cents !== esperadoJ) {
          plan.estado = 'saltado';
          plan.razon = `su saldo vivo es ${dineroJ(cli.saldo_cents)} y no ${dineroJ(esperadoJ)} (saldo verificado ${dineroJ(e.saldoApp)} menos pagos de hoy ${dineroJ(plan.pagosHoy)}): algo cambió después de la verificación`;
          continue;
        }
        plan.objetivo = e.saldoHoja - plan.pagosHoy;
        if (e.tipo === 'sobran' && plan.objetivo <= 0) { plan.estado = 'saltado'; plan.razon = `con los pagos de hoy (${dineroJ(plan.pagosHoy)}) el saldo según la hoja quedaría en ${dineroJ(plan.objetivo)}: no es el caso verificado y no se toca`; continue; }
        if (e.tipo === 'falta' && plan.objetivo < 0) { plan.estado = 'saltado'; plan.razon = `con los pagos de hoy (${dineroJ(plan.pagosHoy)}) el saldo según la hoja quedaría negativo (${dineroJ(plan.objetivo)}): no cuadra y no se toca`; continue; }
        const condsJ = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
        if (condsJ > 0) { plan.estado = 'saltado'; plan.razon = `trae ${condsJ} condonación(es) registrada(s): su cadena de saldos ya no es solo de pagos y el ajuste seguro no aplica directo; no se toca`; continue; }
        const posterioresJ = db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key > ? AND day_key <> ? ORDER BY day_key').all(cli.id, CORTE_J, HOY_J);
        if (posterioresJ.length) {
          plan.estado = 'saltado';
          plan.razon = `trae ${posterioresJ.length} pago(s) aplicado(s) con fecha posterior al corte de la hoja que no son de hoy (${posterioresJ.map((p) => `${p.day_key}: ${dineroJ(p.amount_cents)}`).join('; ')}): habría que tocarlos y no se toca`;
          continue;
        }
        const claveJ = (f, m) => `${f}|${m}`;
        if (e.tipo === 'sobran') {
          // Multiconjuntos (fecha|monto): app (applied, ≤ corte) vs
          // hoja. Se conservan los renglones que la hoja sí trae;
          // los que quedan son los sobrantes.
          const enAppJ = new Map();
          for (const p of db.prepare('SELECT id, day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key <= ? ORDER BY id').all(cli.id, CORTE_J)) {
            const k = claveJ(p.day_key, p.amount_cents);
            if (!enAppJ.has(k)) enAppJ.set(k, []);
            enAppJ.get(k).push(p);
          }
          const faltanJ = [];
          for (const [f, m] of e.pagos) {
            const k = claveJ(f, m);
            const lista = enAppJ.get(k);
            if (lista && lista.length) lista.shift();
            else faltanJ.push([f, m]);
          }
          if (faltanJ.length) {
            plan.estado = 'saltado';
            plan.razon = `la hoja trae ${faltanJ.length} pago(s) que la app no trae (${faltanJ.map(([f, m]) => `${f}: ${dineroJ(m)}`).join('; ')}): no es el caso verificado (aquí la app trae de más) y borrar no dejaría el historial exacto de la hoja`;
            continue;
          }
          const sobrantesJ = [];
          for (const lista of enAppJ.values()) for (const p of lista) sobrantesJ.push(p);
          sobrantesJ.sort((a, b) => a.id - b.id);
          const sumaSobrantesJ = sobrantesJ.reduce((t, p) => t + p.amount_cents, 0);
          const diferenciaJ = e.saldoHoja - e.saldoApp;
          if (sumaSobrantesJ !== diferenciaJ) {
            plan.estado = 'saltado';
            plan.razon = `los pagos que la app trae y la hoja no suman ${dineroJ(sumaSobrantesJ)} y la diferencia de saldos es ${dineroJ(diferenciaJ)}: no cuadra exacto y no se toca`;
            continue;
          }
          if (!sobrantesJ.length) { plan.estado = 'saltado'; plan.razon = 'su historial ya coincide con la hoja: no hay pagos sobrantes que eliminar'; continue; }
          plan.eliminar = sobrantesJ;
          plan.estado = 'listo';
        } else {
          // Tipo 'falta': totales por fecha app vs hoja. El faltante
          // debe ubicarse en UNA sola fecha exacta por la diferencia
          // completa de saldos ($20 en el caso verificado).
          const diferenciaJ = e.saldoApp - e.saldoHoja;
          if (diferenciaJ <= 0) { plan.estado = 'saltado'; plan.razon = `la diferencia de saldos es ${dineroJ(diferenciaJ)}: no es el caso verificado (a la app le faltan ${dineroJ(2000)} contra la hoja) y no se toca`; continue; }
          const appPorFechaJ = new Map();
          for (const p of db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key <= ? ORDER BY day_key').all(cli.id, CORTE_J)) {
            appPorFechaJ.set(p.day_key, (appPorFechaJ.get(p.day_key) || 0) + p.amount_cents);
          }
          const hojaPorFechaJ = new Map();
          for (const [f, m] of e.pagos) hojaPorFechaJ.set(f, (hojaPorFechaJ.get(f) || 0) + m);
          const fechasJ = [...new Set([...appPorFechaJ.keys(), ...hojaPorFechaJ.keys()])].sort();
          const diffsJ = [];
          let deMasJ = null;
          for (const f of fechasJ) {
            const d = (hojaPorFechaJ.get(f) || 0) - (appPorFechaJ.get(f) || 0);
            if (d < 0 && !deMasJ) deMasJ = [f, -d];
            else if (d > 0) diffsJ.push([f, d]);
          }
          if (deMasJ) {
            plan.estado = 'saltado';
            plan.razon = `el ${deMasJ[0]} la app trae ${dineroJ(deMasJ[1])} MÁS que la hoja: no es el caso verificado de un solo pago faltante y no se toca`;
            continue;
          }
          if (diffsJ.length !== 1 || diffsJ[0][1] !== diferenciaJ) {
            plan.estado = 'saltado';
            plan.razon = `el faltante contra la hoja no se ubica en una sola fecha exacta (diferencias por fecha: ${diffsJ.length ? diffsJ.map(([f, m]) => `${f}: +${dineroJ(m)}`).join('; ') : 'ninguna'}; diferencia de saldos: ${dineroJ(diferenciaJ)}): no se fuerza y no se toca`;
            continue;
          }
          plan.insertar = diffsJ;
          plan.estado = 'listo';
        }
      }
      const aplicadosJ = [], saltadosJ = [];
      let totalQuitadoJ = 0, totalPuestoJ = 0, totalPagosJ = 0;
      const porDiaBajaJ = new Map(), porDiaSubeJ = new Map();
      db.tx(() => {
        const delPagoJ = db.prepare('DELETE FROM payments WHERE id = ?');
        const posterioresDeJ = db.prepare('SELECT id, saldo_antes_cents FROM payments WHERE client_id = ? AND id > ? AND saldo_antes_cents IS NOT NULL ORDER BY id');
        const updCadenaJ = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
        const insPagoJ = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')");
        const delMarcaJ = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'");
        for (const plan of planesJ) {
          const e = plan.entrada;
          if (plan.estado !== 'listo') { saltadosJ.push(`${e.nombre} — ${plan.razon}`); continue; }
          const cli = plan.cli;
          const cliDespuesDe = () => db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
          if (e.tipo === 'sobran') {
            let sumaJ = 0;
            const detallePagosJ = [];
            const reparadosJ = new Set();
            for (const row of plan.eliminar) {
              // Repara la cadena de «saldo de antes» de los pagos
              // posteriores que la traen (como el fix de Elizabeth
              // y el de sobrantes de Jorge): su saldo de antes sube
              // por lo eliminado que iba antes de ellos, y sus
              // cuotas de antes se recalculan del saldo, con la
              // fórmula de la propia app.
              for (const post of posterioresDeJ.all(cli.id, row.id)) {
                const nuevoAntesJ = post.saldo_antes_cents + row.amount_cents;
                updCadenaJ.run(nuevoAntesJ, Math.round((nuevoAntesJ / cli.cuota_cents) * 100) / 100, post.id);
                reparadosJ.add(post.id);
              }
              delPagoJ.run(row.id);
              sumaJ += row.amount_cents;
              porDiaBajaJ.set(row.day_key, (porDiaBajaJ.get(row.day_key) || 0) + row.amount_cents);
              detallePagosJ.push(`${row.day_key}: ${dineroJ(row.amount_cents)} (#${row.id})`);
            }
            const cuotasJ = Math.round((plan.objetivo / cli.cuota_cents) * 100) / 100;
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(plan.objetivo, cuotasJ, cli.id);
            totalQuitadoJ += sumaJ; totalPagosJ += plan.eliminar.length;
            const atrasoTxt = atrasoTxtJ(cliDespuesDe());
            const detalleCliJ = `Ajuste contra la hoja «Gestión de cobranza 18-12» (orden de Víctor, 2026-12-21: «modifica todos a como esta en la hoja»): se eliminaron ${plan.eliminar.length} pago(s) que la app traía y la hoja no, por ${dineroJ(sumaJ)} (${detallePagosJ.join('; ')}). Saldo: de ${dineroJ(cli.saldo_cents)} a ${dineroJ(plan.objetivo)} (el de la hoja al 18/12${plan.pagosHoy ? `, menos ${dineroJ(plan.pagosHoy)} pagados hoy, que no se tocaron` : ''}).${reparadosJ.size ? ` Se reparó el «saldo de antes» de ${reparadosJ.size} pago(s) posteriores.` : ''} Su atraso al cierre de ayer queda en ${atrasoTxt}. No se tocó ningún otro pago suyo.`;
            db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
              .run(uidJ, 'victor', PID_J, cli.id, 'Quitó pago sobrante contra la hoja', detalleCliJ);
            aplicadosJ.push(`${e.nombre}: ${plan.eliminar.length} pago(s) por ${dineroJ(sumaJ)} eliminados, saldo a ${dineroJ(plan.objetivo)}, atraso al cierre de ayer en ${atrasoTxt}`);
          } else {
            let sumaJ = 0;
            const detallePagosJ = [];
            for (const [f, m] of plan.insertar) {
              insPagoJ.run(cli.id, PID_J, f, m);
              sumaJ += m;
              porDiaSubeJ.set(f, (porDiaSubeJ.get(f) || 0) + m);
              detallePagosJ.push(`${f}: ${dineroJ(m)}`);
              plan.marcasQuitadas += delMarcaJ.run(cli.id, f).changes;
            }
            const cuotasJ = Math.round((plan.objetivo / cli.cuota_cents) * 100) / 100;
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(plan.objetivo, cuotasJ, cli.id);
            totalPuestoJ += sumaJ; totalPagosJ += plan.insertar.length;
            const atrasoTxt = atrasoTxtJ(cliDespuesDe());
            const detalleCliJ = `Ajuste contra la hoja «Gestión de cobranza 18-12» (orden de Víctor, 2026-12-21: «modifica todos a como esta en la hoja»): se registró ${plan.insertar.length} pago(s) que la hoja trae y la app no tenía, por ${dineroJ(sumaJ)} (${detallePagosJ.join('; ')}). Saldo: de ${dineroJ(cli.saldo_cents)} a ${dineroJ(plan.objetivo)} (el de la hoja al 18/12${plan.pagosHoy ? `, menos ${dineroJ(plan.pagosHoy)} pagados hoy, que no se tocaron` : ''}).${plan.marcasQuitadas ? ` Se quitaron ${plan.marcasQuitadas} marca(s) «No dio pago» de los días insertados.` : ''} Su atraso al cierre de ayer queda en ${atrasoTxt}. No se borró ni se modificó ningún pago existente.`;
            db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
              .run(uidJ, 'victor', PID_J, cli.id, 'Registró pago faltante contra la hoja', detalleCliJ);
            aplicadosJ.push(`${e.nombre}: ${plan.insertar.length} pago(s) por ${dineroJ(sumaJ)} registrados, saldo a ${dineroJ(plan.objetivo)}, atraso al cierre de ayer en ${atrasoTxt}`);
          }
        }
        const despuesJ = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_J);
        const moraDespuesJ = moraCarteraJ();
        const diasBajaJ = [...porDiaBajaJ.entries()].sort().map(([f, m]) => `${f}: −${dineroJ(m)}`).join('; ');
        const diasSubeJ = [...porDiaSubeJ.entries()].sort().map(([f, m]) => `${f}: +${dineroJ(m)}`).join('; ');
        const fmtMoraJ = (m) => `${dineroJ(m.moraSaldo)} (${(Math.round(m.pct * 10) / 10).toLocaleString('es-MX')}% · ${m.moraN} cliente(s))`;
        const detalleJ = [
          'Orden de Víctor (2026-12-21): los NUEVE créditos de la cartera 1 (Jennifer Fonseca) que diferían de la hoja del empleador «Gestión de cobranza 18-12» quedan EXACTAMENTE como dice la hoja («modifica todos a como esta en la hoja»): en ocho se eliminan SOLO los pagos que la app traía y la hoja no (con el saldo y las cuotas recalculados como hace la propia app al quitar un pago) y en uno (Margarita Lopez Dominguez) se registra el pago de $20.00 que la hoja trae y la app no tenía, con su fecha real. Sin tocar la cobranza de hoy ni ningún otro pago. Isidoro Torres Hernandez, que viene en la hoja y no existe en la app, NO se creó (Víctor: no se toma en cuenta).',
          `Aplicados (${aplicadosJ.length} clientes, ${totalPagosJ} pagos: ${dineroJ(totalQuitadoJ)} eliminados y ${dineroJ(totalPuestoJ)} registrados): ${aplicadosJ.length ? aplicadosJ.join(' · ') : 'ninguno'}.`,
          saltadosJ.length ? `Saltados (${saltadosJ.length}): ${saltadosJ.join(' · ')}.` : 'Sin clientes saltados.',
          diasBajaJ ? `Recaudado que baja en Cortes de días anteriores: ${diasBajaJ}.` : '',
          diasSubeJ ? `Recaudado que sube en Cortes de días anteriores: ${diasSubeJ}.` : '',
          `Cartera 1 antes: ${antesJ.n} créditos activos, ${dineroJ(antesJ.s)} de saldo. Después: ${despuesJ.n} créditos activos, ${dineroJ(despuesJ.s)} de saldo.`,
          `Mora de la cartera 1 (regla de la app, al cierre de ayer ${CORTE_MORA_J}): antes ${fmtMoraJ(moraAntesJ)}; después ${fmtMoraJ(moraDespuesJ)}.`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni ningún registro con day_key 2026-12-21.',
        ].filter(Boolean).join(' ');
        asentarJ(aplicadosJ.length ? 'Ajustó la cartera de Jennifer contra la hoja' : 'No aplicó el ajuste de la cartera de Jennifer contra la hoja',
          detalleJ,
          `aplicado 2026-12-21: ${aplicadosJ.length} de 9 clientes ajustados a la hoja, ${totalPagosJ} pagos (${dineroJ(totalQuitadoJ)} eliminados, ${dineroJ(totalPuestoJ)} registrados); saltados: ${saltadosJ.length}; cartera 1 queda con ${despuesJ.n} activos, ${dineroJ(despuesJ.s)} de saldo y mora de ${dineroJ(moraDespuesJ.moraSaldo)} (${moraDespuesJ.moraN} clientes)`);
        console.log(`[fix-ajustes-jennifer] Aplicados ${aplicadosJ.length} de 9 (${totalPagosJ} pagos: ${dineroJ(totalQuitadoJ)} eliminados, ${dineroJ(totalPuestoJ)} registrados); saltados ${saltadosJ.length}. Cartera 1: ${despuesJ.n} activos, ${dineroJ(despuesJ.s)}; mora ${dineroJ(moraDespuesJ.moraSaldo)} (${moraDespuesJ.moraN} clientes).`);
      });
    } catch (e) {
      console.error('[fix-ajustes-jennifer] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_JEN)) {
          db.tx(() => {
            asentarJ('No aplicó el ajuste de la cartera de Jennifer contra la hoja',
              `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se eliminó ni se registró ningún pago y la cartera 1 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-ajustes-jennifer] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Corrección del ajuste de sobrantes de la cartera 6 — Jorge
// Borvonio (Víctor, 2026-12-21): el fix_sobrantes_jorge_20261221
// (v59) NO aplicó en producción — su guardia traía la dirección
// invertida («la app ya está por debajo de la hoja; quitar pagos la
// alejaría más del saldo de la hoja») y saltó a los tres clientes
// sin tocar nada (veredicto en la bitácora de la cartera 6, 14:55).
// La lógica correcta es la CONTRARIA: el saldo en la app está POR
// DEBAJO del de la hoja PORQUE la app trae pagos DE MÁS; quitar
// exactamente los pagos sobrantes SUBE el saldo hasta el de la
// hoja. Esta v2 NO reutiliza la guardia de la v1: la guardia nueva
// exige, por cliente, que los sobrantes del multiconjunto
// (fecha|monto) del historial aplicado (≤ 2026-12-18) contra el de
// la hoja sumen EXACTO (saldo de la hoja − saldo de la app) y que
// esa diferencia sea POSITIVA; tras quitarlos, el saldo queda ==
// saldo de la hoja − pagos de hoy. El estado real de partida está
// verificado en vivo (14:56): Claudia Vazquez Leon trae saldo
// $1,320 (pagado $1,430, 13/25, crédito $2,000, cuota $110) y debe
// terminar en $1,430, el de la hoja.
//
// Los tres casos (saldo app 21/12 → saldo hoja 18/12):
// 1. Claudia Vazquez Leon: $1,320 → $1,430 (sobra 1 pago de $110).
// 2. Tomasa Hernandez Hernnadez: $4,180 → $4,400 (sobra 1 de $220).
// 3. Fernando David Albino Ortiz: $110 → $660 (sobran 5 de $110).
//
// El borrado replica el de la propia app al quitar un pago (el de
// la v1): se borra SOLO el renglón sobrante y se repara la cadena
// de «saldo de antes» de los pagos posteriores que la traen; el
// saldo y las cuotas del crédito se recalculan con la fórmula de
// la app. Guardias comunes (cualquiera que falle salta al cliente,
// con la razón exacta asentada): crédito activo único en la
// cartera 6 con ese nombre, monto y cuota; saldo vivo == saldo
// verificado − pagos de HOY (day_key 2026-12-21, intocables); sin
// condonaciones; sin pagos aplicados con fecha posterior al corte
// de la hoja que no sean de hoy. Aplique, salte o aborte, el
// veredicto completo queda en la bitácora de la cartera 6 en la
// misma transacción que la marca de idempotencia, porque los logs
// de Render no son accesibles. No se abre ni se cierra ninguna
// caja: la app está EN USO. Corre UNA sola vez (marca en config).
// SW a v61 (junto con el bloque de Daniel de este mismo commit).
{
  const MARCA_FIX_SV = 'fix_sobrantes_jorge_20261221_v2';
  const yaSV = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_SV);
  if (!yaSV) {
    const { atrasoPagos: atrasoSV, enAtraso: enAtrasoSV } = require('./util');
    const PID_SV = 6, HOY_SV = '2026-12-21', CORTE_SV = '2026-12-18', CORTE_MORA_SV = '2026-12-20';
    const victorSV = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidSV = victorSV ? victorSV.id : null;
    const dineroSV = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normSV = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const fmtPagosSV = (a) => String(Math.round((Number(a) || 0) * 100) / 100);
    // [nombre, monto, cuota, saldo app 21/12, saldo hoja 18/12, historial de pagos de la hoja (fecha, monto)] — todo en centavos.
    const LISTA_SV = [
      { nombre: 'Claudia Vazquez Leon', monto: 200000, cuota: 11000, saldoApp: 132000, saldoHoja: 143000,
        pagos: [['2026-12-02', 22000], ['2026-12-07', 11000], ['2026-12-08', 11000], ['2026-12-09', 11000], ['2026-12-10', 11000], ['2026-12-11', 11000], ['2026-12-14', 11000], ['2026-12-15', 11000], ['2026-12-16', 11000], ['2026-12-17', 11000], ['2026-12-18', 11000]] },
      { nombre: 'Tomasa Hernandez Hernnadez', monto: 400000, cuota: 22000, saldoApp: 418000, saldoHoja: 440000,
        pagos: [['2026-12-14', 22000], ['2026-12-15', 22000], ['2026-12-16', 22000], ['2026-12-17', 22000], ['2026-12-18', 22000]] },
      { nombre: 'Fernando David Albino Ortiz', monto: 200000, cuota: 11000, saldoApp: 11000, saldoHoja: 66000,
        pagos: [['2026-11-25', 11000], ['2026-11-26', 11000], ['2026-11-27', 11000], ['2026-11-30', 22000], ['2026-12-01', 11000], ['2026-12-02', 22000], ['2026-12-07', 11000], ['2026-12-08', 44000], ['2026-12-14', 11000], ['2026-12-15', 22000], ['2026-12-17', 22000], ['2026-12-18', 11000]] },
    ];
    const asentarSV = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidSV, 'victor', PID_SV, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_SV, marcaValor);
    };
    // Mora de la cartera 6 con las MISMAS funciones de la app
    // (src/util.js, como la calcula src/stats.js): saldo completo de
    // los clientes en atraso acumulado al cierre de ayer.
    const moraCarteraSV = () => {
      const activos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').all(PID_SV);
      const saldoTotal = activos.reduce((s, c) => s + c.saldo_cents, 0);
      const enMora = activos.filter((c) => enAtrasoSV(c, CORTE_MORA_SV));
      const moraSaldo = enMora.reduce((s, c) => s + c.saldo_cents, 0);
      return { n: activos.length, saldoTotal, moraSaldo, moraN: enMora.length, pct: saldoTotal > 0 ? (moraSaldo / saldoTotal) * 100 : 0 };
    };
    try {
      const antesSV = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_SV);
      const moraAntesSV = moraCarteraSV();
      const planesSV = [];
      for (const e of LISTA_SV) {
        const plan = { entrada: e, estado: 'pendiente', razon: '', cli: null, pagosHoy: 0, objetivo: 0, eliminar: [] };
        planesSV.push(plan);
        const filasSV = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_SV)
          .filter((f) => normSV(f.name) === normSV(e.nombre) && f.cuota_cents === e.cuota
            && (f.monto_otorgado_cents == null || f.monto_otorgado_cents === e.monto));
        const activosSV = filasSV.filter((f) => !f.termino_day_key);
        if (!filasSV.length) { plan.estado = 'saltado'; plan.razon = 'no se encontró en la cartera 6 ningún crédito con ese nombre, monto y cuota'; continue; }
        if (!activosSV.length) { plan.estado = 'saltado'; plan.razon = `el crédito ya terminó (el ${filasSV[0].termino_day_key}) y no se toca`; continue; }
        if (activosSV.length > 1) { plan.estado = 'saltado'; plan.razon = `hay ${activosSV.length} créditos activos que coinciden (nombre, monto y cuota) y no se toca ninguno por ambiguo`; continue; }
        const cli = activosSV[0];
        plan.cli = cli;
        plan.pagosHoy = db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1").get(cli.id, HOY_SV).s;
        const esperadoSV = e.saldoApp - plan.pagosHoy;
        if (cli.saldo_cents !== esperadoSV) {
          plan.estado = 'saltado';
          plan.razon = `su saldo vivo es ${dineroSV(cli.saldo_cents)} y no ${dineroSV(esperadoSV)} (saldo verificado ${dineroSV(e.saldoApp)} menos pagos de hoy ${dineroSV(plan.pagosHoy)}): algo cambió después de la verificación`;
          continue;
        }
        plan.objetivo = e.saldoHoja - plan.pagosHoy;
        if (plan.objetivo <= 0) { plan.estado = 'saltado'; plan.razon = `con los pagos de hoy (${dineroSV(plan.pagosHoy)}) el saldo según la hoja quedaría en ${dineroSV(plan.objetivo)}: no es el caso verificado y no se toca`; continue; }
        const condsSV = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
        if (condsSV > 0) { plan.estado = 'saltado'; plan.razon = `trae ${condsSV} condonación(es) registrada(s): su cadena de saldos ya no es solo de pagos y el borrado seguro no aplica directo; no se toca`; continue; }
        const posterioresSV = db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key > ? AND day_key <> ? ORDER BY day_key').all(cli.id, CORTE_SV, HOY_SV);
        if (posterioresSV.length) {
          plan.estado = 'saltado';
          plan.razon = `trae ${posterioresSV.length} pago(s) aplicado(s) con fecha posterior al corte de la hoja que no son de hoy (${posterioresSV.map((p) => `${p.day_key}: ${dineroSV(p.amount_cents)}`).join('; ')}): habría que tocarlos y no se toca`;
          continue;
        }
        // Multiconjuntos (fecha|monto) del historial: app (applied,
        // ≤ corte) vs hoja. Se conservan los renglones más antiguos
        // que la hoja sí trae; los que quedan en la app son los
        // sobrantes y los de la hoja que no se emparejaron son los
        // faltantes (estos últimos solo alimentan el mensaje de la
        // guardia, porque su suma queda forzada por la identidad de
        // abajo).
        const claveSV = (f, m) => `${f}|${m}`;
        const enAppSV = new Map();
        for (const p of db.prepare('SELECT id, day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key <= ? ORDER BY id').all(cli.id, CORTE_SV)) {
          const k = claveSV(p.day_key, p.amount_cents);
          if (!enAppSV.has(k)) enAppSV.set(k, []);
          enAppSV.get(k).push(p);
        }
        const faltanSV = [];
        for (const [f, m] of e.pagos) {
          const k = claveSV(f, m);
          const lista = enAppSV.get(k);
          if (lista && lista.length) lista.shift();
          else faltanSV.push([f, m]);
        }
        const sobrantesSV = [];
        for (const lista of enAppSV.values()) for (const p of lista) sobrantesSV.push(p);
        sobrantesSV.sort((a, b) => a.id - b.id);
        const sumaSobrantesSV = sobrantesSV.reduce((t, p) => t + p.amount_cents, 0);
        const sumaFaltanSV = faltanSV.reduce((t, [, m]) => t + m, 0);
        // GUARDIA NUEVA (la de la v1 estaba INVERTIDA y por eso no
        // aplicó): la app trae pagos DE MÁS, así que su saldo está
        // POR DEBAJO del de la hoja. Quitar los sobrantes SUBE el
        // saldo: deben sumar EXACTO lo que el saldo de la hoja
        // excede al de la app, y esa diferencia debe ser positiva.
        // (Identidad: suma de sobrantes − suma de faltantes ==
        // diferencia de saldos, así que exigir la igualdad fuerza
        // también que no falte ningún pago de la hoja.)
        const diferenciaSV = e.saldoHoja - e.saldoApp;
        if (diferenciaSV <= 0) {
          plan.estado = 'saltado';
          plan.razon = `la diferencia de saldos (hoja − app) es ${dineroSV(diferenciaSV)}: no es el caso verificado (la app trae pagos de más y su saldo debe estar POR DEBAJO del de la hoja, para que al quitar los sobrantes SUBA hasta el de la hoja) y no se toca`;
          continue;
        }
        if (sumaSobrantesSV !== diferenciaSV) {
          plan.estado = 'saltado';
          plan.razon = `los pagos sobrantes (los que la app trae y la hoja no) suman ${dineroSV(sumaSobrantesSV)}${sumaFaltanSV ? ` y la hoja trae ${dineroSV(sumaFaltanSV)} en pago(s) que la app no trae (${faltanSV.map(([f, m]) => `${f}: ${dineroSV(m)}`).join('; ')})` : ''}: deben sumar EXACTO la diferencia de saldos ${dineroSV(diferenciaSV)} para que al quitarlos el saldo suba justo al de la hoja (${dineroSV(e.saldoHoja)}); no cuadra exacto y no se toca`;
          continue;
        }
        if (!sobrantesSV.length) { plan.estado = 'saltado'; plan.razon = 'su historial ya coincide con la hoja: no hay pagos sobrantes que eliminar'; continue; }
        plan.eliminar = sobrantesSV;
        plan.estado = 'listo';
      }
      const aplicadosSV = [], saltadosSV = [];
      let totalEliminadoSV = 0, totalPagosSV = 0;
      const porDiaSV = new Map();
      db.tx(() => {
        const delPagoSV = db.prepare('DELETE FROM payments WHERE id = ?');
        const posterioresDeSV = db.prepare('SELECT id, saldo_antes_cents FROM payments WHERE client_id = ? AND id > ? AND saldo_antes_cents IS NOT NULL ORDER BY id');
        const updCadenaSV = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
        for (const plan of planesSV) {
          const e = plan.entrada;
          if (plan.estado !== 'listo') { saltadosSV.push(`${e.nombre} — ${plan.razon}`); continue; }
          const cli = plan.cli;
          let sumaSV = 0;
          const detallePagosSV = [];
          const reparadosSV = new Set();
          for (const row of plan.eliminar) {
            // Repara la cadena de «saldo de antes» de los pagos
            // posteriores que la traen (como el fix de Elizabeth):
            // su saldo de antes sube por lo eliminado que iba antes
            // de ellos, y sus cuotas de antes se recalculan del
            // saldo, con la fórmula de la propia app.
            for (const post of posterioresDeSV.all(cli.id, row.id)) {
              const nuevoAntesSV = post.saldo_antes_cents + row.amount_cents;
              updCadenaSV.run(nuevoAntesSV, Math.round((nuevoAntesSV / cli.cuota_cents) * 100) / 100, post.id);
              reparadosSV.add(post.id);
            }
            delPagoSV.run(row.id);
            sumaSV += row.amount_cents;
            porDiaSV.set(row.day_key, (porDiaSV.get(row.day_key) || 0) + row.amount_cents);
            detallePagosSV.push(`${row.day_key}: ${dineroSV(row.amount_cents)} (#${row.id})`);
          }
          const cuotasSV = Math.round((plan.objetivo / cli.cuota_cents) * 100) / 100;
          db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(plan.objetivo, cuotasSV, cli.id);
          totalEliminadoSV += sumaSV; totalPagosSV += plan.eliminar.length;
          const cliDespuesSV = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
          const atrasoDespuesSV = atrasoSV(cliDespuesSV, CORTE_MORA_SV);
          const atrasoTxtSV = atrasoDespuesSV > 0.01
            ? `${fmtPagosSV(atrasoDespuesSV)} pago(s) (${dineroSV(Math.round(atrasoDespuesSV * cli.cuota_cents))} de atraso)`
            : (atrasoDespuesSV < -0.01
              ? `0 pago(s) (al corriente; trae ${fmtPagosSV(-atrasoDespuesSV)} pago(s) adelantados)`
              : '0 pago(s) (al corriente)');
          const detalleCliSV = `Corrección del ajuste de sobrantes contra la hoja «Gestión de cobranza 18-12» (orden de Víctor, 2026-12-21: «ponlos a como esta mi hoja»; la v1 no aplicó por traer la guardia invertida): se eliminaron ${plan.eliminar.length} pago(s) que la app traía y la hoja no, por ${dineroSV(sumaSV)} (${detallePagosSV.join('; ')}). Al quitarlos el saldo SUBE de ${dineroSV(cli.saldo_cents)} a ${dineroSV(plan.objetivo)} (el de la hoja al 18/12${plan.pagosHoy ? `, menos ${dineroSV(plan.pagosHoy)} pagados hoy, que no se tocaron` : ''}).${reparadosSV.size ? ` Se reparó el «saldo de antes» de ${reparadosSV.size} pago(s) posteriores.` : ''} Su atraso al cierre de ayer queda en ${atrasoTxtSV}. No se tocó ningún otro pago suyo.`;
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidSV, 'victor', PID_SV, cli.id, 'Quitó pago sobrante contra la hoja', detalleCliSV);
          aplicadosSV.push(`${e.nombre}: ${plan.eliminar.length} pago(s) por ${dineroSV(sumaSV)} eliminados, saldo a ${dineroSV(plan.objetivo)}, atraso al cierre de ayer en ${atrasoTxtSV}`);
        }
        const despuesSV = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_SV);
        const moraDespuesSV = moraCarteraSV();
        const diasSV = [...porDiaSV.entries()].sort().map(([f, m]) => `${f}: −${dineroSV(m)}`).join('; ');
        const fmtMoraSV = (m) => `${dineroSV(m.moraSaldo)} (${(Math.round(m.pct * 10) / 10).toLocaleString('es-MX')}% · ${m.moraN} cliente(s))`;
        const detalleSV = [
          'Orden de Víctor (2026-12-21): los tres clientes de la cartera 6 (Jorge Borvonio) en los que la app traía MÁS pagos que la hoja del empleador «Gestión de cobranza 18-12» quedan EXACTAMENTE como dice la hoja («ponlos a como esta mi hoja»): se eliminan SOLO los pagos que la app trae y la hoja no (con el saldo y las cuotas recalculados como hace la propia app al quitar un pago), sin tocar la cobranza de hoy ni ningún otro pago. Es la CORRECCIÓN del fix de la v59, que no aplicó por traer la guardia con la dirección invertida: aquí el saldo de la app está POR DEBAJO del de la hoja y quitar los sobrantes lo SUBE hasta el de la hoja.',
          `Aplicados (${aplicadosSV.length} clientes, ${totalPagosSV} pagos, ${dineroSV(totalEliminadoSV)}): ${aplicadosSV.length ? aplicadosSV.join(' · ') : 'ninguno'}.`,
          saltadosSV.length ? `Saltados (${saltadosSV.length}): ${saltadosSV.join(' · ')}.` : 'Sin clientes saltados.',
          diasSV ? `Recaudado que baja en Cortes de días anteriores: ${diasSV}.` : 'Ningún Corte anterior cambió.',
          `Cartera 6 antes: ${antesSV.n} créditos activos, ${dineroSV(antesSV.s)} de saldo. Después: ${despuesSV.n} créditos activos, ${dineroSV(despuesSV.s)} de saldo.`,
          `Mora de la cartera 6 (regla de la app, al cierre de ayer ${CORTE_MORA_SV}): antes ${fmtMoraSV(moraAntesSV)}; después ${fmtMoraSV(moraDespuesSV)}.`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni ningún registro con day_key 2026-12-21.',
        ].join(' ');
        asentarSV(aplicadosSV.length ? 'Quitó pagos sobrantes de la cartera de Jorge contra la hoja (corrección)' : 'No aplicó la corrección de pagos sobrantes de la cartera de Jorge',
          detalleSV,
          `aplicado 2026-12-21: corrección de fix_sobrantes_jorge_20261221 (v59, no aplicado por guardia invertida); ${aplicadosSV.length} de 3 clientes ajustados a la hoja, ${totalPagosSV} pagos sobrantes por ${dineroSV(totalEliminadoSV)} eliminados; saltados: ${saltadosSV.length}; cartera 6 queda con ${despuesSV.n} activos, ${dineroSV(despuesSV.s)} de saldo y mora de ${dineroSV(moraDespuesSV.moraSaldo)} (${moraDespuesSV.moraN} clientes)`);
        console.log(`[fix-sobrantes-jorge-v2] Aplicados ${aplicadosSV.length} de 3 (${totalPagosSV} pagos, ${dineroSV(totalEliminadoSV)}); saltados ${saltadosSV.length}. Cartera 6: ${despuesSV.n} activos, ${dineroSV(despuesSV.s)}; mora ${dineroSV(moraDespuesSV.moraSaldo)} (${moraDespuesSV.moraN} clientes).`);
      });
    } catch (e) {
      console.error('[fix-sobrantes-jorge-v2] Error al verificar/aplicar la corrección:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_SV)) {
          db.tx(() => {
            asentarSV('No aplicó la corrección de pagos sobrantes de la cartera de Jorge',
              `Motivo: error interno al verificar/aplicar la corrección (${e && e.message}). La transacción se revirtió completa: no se eliminó ningún pago y la cartera 6 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-sobrantes-jorge-v2] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Conciliación única de la cartera 2 — Daniel Ficachi (Víctor,
// 2026-12-21): del cruce de la cartera contra la hoja del empleador
// «Gestión de cobranza 18-12» (corte 2026-12-18) salieron cinco
// clientes en los que a la app le FALTAN pagos que la hoja sí trae
// (su saldo en la app está MÁS ALTO que el de la hoja). Víctor
// ordenó registrarlos («agrega el de yazmin, reyna, marcos, maria
// francisca guadalupe trejo», tras el «ponlos a como esta mi hoja»
// del resto del cruce). Se registran SOLO los pagos que la hoja
// trae y la app no tenía, con sus fechas reales (todos ≤ 18/12) y
// la convención del historial importado de la conciliación de
// Jorge (fix_conciliacion_jorge_20261221): applied=1,
// metodo='efectivo', sin saldo_antes; si un día insertado traía
// marca «No dio pago», se quita. NO se borra ni se modifica
// ningún pago existente. Los cinco casos (saldo app 21/12 → saldo
// hoja 18/12):
// 1. Yazmin Cherrington Dominguez: $3,920 → $2,860 (faltan $1,060
//    en pagos, incluye parciales).
// 2. Reyna Ventura Martinez: $2,700 → $2,220 (faltan $480).
// 3. Marcos Cazares Vazquez: $880 → $660 (falta 1 pago de $220).
// 4. Maria Francisca Fuentes Lopez: $1,204 → $1,099 (faltan $105
//    en parciales).
// 5. Guadalupe Trejo Garcia: $880 → $825 (faltan $55).
// En esta cartera NO se toca a los clientes en los que la app trae
// pagos DE MÁS (Gladys Santiago Rodriguez, Beatriz Rodriguez
// Rivera, Elizabeth Gallardo Garcia, Blanca Lidia Lorenzana Marin
// y Sixto Cruz Carrera): no van en esta orden.
//
// Guardias por cliente (cualquiera que falle lo salta, con la
// razón exacta asentada): crédito activo único en la cartera 2
// con ese nombre, monto y cuota; saldo vivo == saldo verificado
// de esta mañana − pagos de HOY (day_key 2026-12-21, intocables);
// sin condonaciones; sin pagos aplicados con fecha posterior al
// corte de la hoja que no sean de hoy; la app no debe traer pagos
// que la hoja no trae (si los trajera, registrar los faltantes no
// dejaría el historial exacto de la hoja); y los faltantes del
// multiconjunto (fecha|monto) deben sumar EXACTO la diferencia de
// saldos (app − hoja), que debe ser positiva, para que el saldo
// final quede == saldo de la hoja − pagos de hoy. Aplique, salte
// o aborte, el veredicto completo queda en la bitácora de la
// cartera 2 en la misma transacción que la marca de idempotencia,
// porque los logs de Render no son accesibles. No se abre ni se
// cierra ninguna caja: la app está EN USO. Corre UNA sola vez
// (marca en config). SW a v61 (junto con el bloque de Jorge de
// este mismo commit).
{
  const MARCA_FIX_DN = 'fix_conciliacion_daniel_20261221';
  const yaDN = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_DN);
  if (!yaDN) {
    const { atrasoPagos: atrasoDN, enAtraso: enAtrasoDN } = require('./util');
    const PID_DN = 2, HOY_DN = '2026-12-21', CORTE_DN = '2026-12-18', CORTE_MORA_DN = '2026-12-20';
    const victorDN = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidDN = victorDN ? victorDN.id : null;
    const dineroDN = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normDN = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const fmtPagosDN = (a) => String(Math.round((Number(a) || 0) * 100) / 100);
    // [nombre, monto, cuota, saldo app 21/12, saldo hoja 18/12, historial de pagos de la hoja (fecha, monto)] — todo en centavos.
    const LISTA_DN = [
      { nombre: 'Yazmin Cherrington Dominguez', monto: 600000, cuota: 33000, saldoApp: 392000, saldoHoja: 286000,
        pagos: [['2026-10-14', 33000], ['2026-10-15', 30000], ['2026-10-16', 33000], ['2026-10-19', 33000], ['2026-10-20', 33000], ['2026-10-21', 33000], ['2026-10-22', 23000], ['2026-10-23', 43000], ['2026-10-26', 33000], ['2026-10-27', 33000], ['2026-10-30', 33000], ['2026-11-03', 33000], ['2026-11-04', 20000], ['2026-11-23', 10000], ['2026-12-09', 10000], ['2026-12-11', 106000]] },
      { nombre: 'Reyna Ventura Martinez', monto: 800000, cuota: 44000, saldoApp: 270000, saldoHoja: 222000,
        pagos: [['2026-11-23', 44000], ['2026-11-24', 44000], ['2026-11-25', 44000], ['2026-11-27', 44000], ['2026-11-30', 44000], ['2026-12-01', 44000], ['2026-12-02', 44000], ['2026-12-03', 44000], ['2026-12-04', 44000], ['2026-12-07', 44000], ['2026-12-08', 44000], ['2026-12-09', 44000], ['2026-12-10', 40000], ['2026-12-11', 48000], ['2026-12-14', 44000], ['2026-12-15', 88000], ['2026-12-16', 30000], ['2026-12-17', 56000], ['2026-12-18', 44000]] },
      { nombre: 'Marcos Cazares Vazquez', monto: 400000, cuota: 22000, saldoApp: 88000, saldoHoja: 66000,
        pagos: [['2026-11-23', 22000], ['2026-11-24', 22000], ['2026-11-25', 22000], ['2026-11-26', 22000], ['2026-11-27', 22000], ['2026-11-30', 22000], ['2026-12-01', 22000], ['2026-12-02', 22000], ['2026-12-03', 22000], ['2026-12-04', 22000], ['2026-12-07', 22000], ['2026-12-08', 22000], ['2026-12-09', 22000], ['2026-12-10', 22000], ['2026-12-11', 22000], ['2026-12-14', 22000], ['2026-12-15', 22000], ['2026-12-16', 22000], ['2026-12-17', 22000], ['2026-12-18', 66000]] },
      { nombre: 'Maria Francisca Fuentes Lopez', monto: 400000, cuota: 22000, saldoApp: 120400, saldoHoja: 109900,
        pagos: [['2026-11-23', 22000], ['2026-11-24', 22000], ['2026-11-25', 22000], ['2026-11-26', 22000], ['2026-11-27', 22000], ['2026-11-30', 22000], ['2026-12-01', 16000], ['2026-12-02', 22000], ['2026-12-03', 22000], ['2026-12-04', 22900], ['2026-12-07', 22000], ['2026-12-08', 22000], ['2026-12-09', 22000], ['2026-12-10', 16700], ['2026-12-11', 27400], ['2026-12-14', 22000], ['2026-12-15', 27100], ['2026-12-16', 22000], ['2026-12-17', 22000], ['2026-12-18', 22000]] },
      { nombre: 'Guadalupe Trejo Garcia', monto: 200000, cuota: 11000, saldoApp: 88000, saldoHoja: 82500,
        pagos: [['2026-11-25', 11000], ['2026-11-27', 11000], ['2026-11-30', 11000], ['2026-12-01', 11000], ['2026-12-02', 11000], ['2026-12-03', 11000], ['2026-12-04', 11000], ['2026-12-07', 11000], ['2026-12-08', 11000], ['2026-12-09', 16500], ['2026-12-10', 11000], ['2026-12-11', 11000], ['2026-12-14', 11000], ['2026-12-15', 11000], ['2026-12-16', 11000], ['2026-12-17', 11000], ['2026-12-18', 11000]] },
    ];
    const asentarDN = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidDN, 'victor', PID_DN, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_DN, marcaValor);
    };
    // Mora de la cartera 2 con las MISMAS funciones de la app
    // (src/util.js, como la calcula src/stats.js): saldo completo de
    // los clientes en atraso acumulado al cierre de ayer.
    const moraCarteraDN = () => {
      const activos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').all(PID_DN);
      const saldoTotal = activos.reduce((s, c) => s + c.saldo_cents, 0);
      const enMora = activos.filter((c) => enAtrasoDN(c, CORTE_MORA_DN));
      const moraSaldo = enMora.reduce((s, c) => s + c.saldo_cents, 0);
      return { n: activos.length, saldoTotal, moraSaldo, moraN: enMora.length, pct: saldoTotal > 0 ? (moraSaldo / saldoTotal) * 100 : 0 };
    };
    const atrasoTxtDN = (cliDespues) => {
      const a = atrasoDN(cliDespues, CORTE_MORA_DN);
      return a > 0.01
        ? `${fmtPagosDN(a)} pago(s) (${dineroDN(Math.round(a * cliDespues.cuota_cents))} de atraso)`
        : (a < -0.01
          ? `0 pago(s) (al corriente; trae ${fmtPagosDN(-a)} pago(s) adelantados)`
          : '0 pago(s) (al corriente)');
    };
    try {
      const antesDN = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_DN);
      const moraAntesDN = moraCarteraDN();
      const planesDN = [];
      for (const e of LISTA_DN) {
        const plan = { entrada: e, estado: 'pendiente', razon: '', insertar: [], cli: null, pagosHoy: 0, objetivo: 0, marcasQuitadas: 0 };
        planesDN.push(plan);
        const filasDN = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_DN)
          .filter((f) => normDN(f.name) === normDN(e.nombre) && f.cuota_cents === e.cuota
            && (f.monto_otorgado_cents == null || f.monto_otorgado_cents === e.monto));
        const activosDN = filasDN.filter((f) => !f.termino_day_key);
        if (!filasDN.length) { plan.estado = 'saltado'; plan.razon = 'no se encontró en la cartera 2 ningún crédito con ese nombre, monto y cuota'; continue; }
        if (!activosDN.length) { plan.estado = 'saltado'; plan.razon = `el crédito ya terminó (el ${filasDN[0].termino_day_key}) y no se toca`; continue; }
        if (activosDN.length > 1) { plan.estado = 'saltado'; plan.razon = `hay ${activosDN.length} créditos activos que coinciden (nombre, monto y cuota) y no se toca ninguno por ambiguo`; continue; }
        const cli = activosDN[0];
        plan.cli = cli;
        plan.pagosHoy = db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1").get(cli.id, HOY_DN).s;
        const esperadoDN = e.saldoApp - plan.pagosHoy;
        if (cli.saldo_cents !== esperadoDN) {
          plan.estado = 'saltado';
          plan.razon = `su saldo vivo es ${dineroDN(cli.saldo_cents)} y no ${dineroDN(esperadoDN)} (saldo verificado ${dineroDN(e.saldoApp)} menos pagos de hoy ${dineroDN(plan.pagosHoy)}): algo cambió después de la verificación`;
          continue;
        }
        plan.objetivo = e.saldoHoja - plan.pagosHoy;
        if (plan.objetivo < 0) { plan.estado = 'saltado'; plan.razon = `con los pagos de hoy (${dineroDN(plan.pagosHoy)}) el saldo según la hoja quedaría negativo (${dineroDN(plan.objetivo)}): no cuadra y no se toca`; continue; }
        const condsDN = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
        if (condsDN > 0) { plan.estado = 'saltado'; plan.razon = `trae ${condsDN} condonación(es) registrada(s): su cadena de saldos ya no es solo de pagos y el registro seguro no aplica directo; no se toca`; continue; }
        const posterioresDN = db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key > ? AND day_key <> ? ORDER BY day_key').all(cli.id, CORTE_DN, HOY_DN);
        if (posterioresDN.length) {
          plan.estado = 'saltado';
          plan.razon = `trae ${posterioresDN.length} pago(s) aplicado(s) con fecha posterior al corte de la hoja que no son de hoy (${posterioresDN.map((p) => `${p.day_key}: ${dineroDN(p.amount_cents)}`).join('; ')}): habría que tocarlos y no se toca`;
          continue;
        }
        // Multiconjuntos (fecha|monto) del historial: app (applied,
        // ≤ corte) vs hoja. Los de la hoja que no se emparejan son
        // los faltantes a registrar; los de la app que no se
        // emparejan serían sobrantes y este bloque no los toca.
        const claveDN = (f, m) => `${f}|${m}`;
        const enAppDN = new Map();
        for (const p of db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key <= ? ORDER BY day_key, id').all(cli.id, CORTE_DN)) {
          const k = claveDN(p.day_key, p.amount_cents);
          enAppDN.set(k, (enAppDN.get(k) || 0) + 1);
        }
        const faltanDN = [];
        for (const [f, m] of e.pagos) {
          const k = claveDN(f, m);
          if ((enAppDN.get(k) || 0) > 0) enAppDN.set(k, enAppDN.get(k) - 1);
          else faltanDN.push([f, m]);
        }
        const extrasDN = [];
        for (const [k, n] of enAppDN) if (n > 0) { const [f, m] = k.split('|'); for (let i = 0; i < n; i++) extrasDN.push([f, Number(m)]); }
        if (extrasDN.length) {
          plan.estado = 'saltado';
          plan.razon = `la app trae ${extrasDN.length} pago(s) que la hoja no trae (${extrasDN.map(([f, m]) => `${f}: ${dineroDN(m)}`).join('; ')}): registrar los faltantes no dejaría el historial exacto de la hoja y no se fuerza`;
          continue;
        }
        const sumaFaltanDN = faltanDN.reduce((t, [, m]) => t + m, 0);
        const diferenciaDN = e.saldoApp - e.saldoHoja;
        if (diferenciaDN <= 0) {
          plan.estado = 'saltado';
          plan.razon = `la diferencia de saldos (app − hoja) es ${dineroDN(diferenciaDN)}: no es el caso verificado (a la app le faltan pagos y su saldo debe estar POR ENCIMA del de la hoja) y no se toca`;
          continue;
        }
        if (sumaFaltanDN !== diferenciaDN) {
          plan.estado = 'saltado';
          plan.razon = `los pagos de la hoja que faltan en la app suman ${dineroDN(sumaFaltanDN)} y la diferencia de saldos es ${dineroDN(diferenciaDN)}: no cuadra exacto y no se toca`;
          continue;
        }
        if (!faltanDN.length) { plan.estado = 'saltado'; plan.razon = 'su historial ya coincide con la hoja: no hay pagos faltantes que registrar'; continue; }
        plan.insertar = faltanDN;
        plan.estado = 'listo';
      }
      const aplicadosDN = [], saltadosDN = [];
      let totalInsertadoDN = 0, totalPagosDN = 0;
      const porDiaDN = new Map();
      db.tx(() => {
        const insPagoDN = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')");
        const delMarcaDN = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'");
        for (const plan of planesDN) {
          const e = plan.entrada;
          if (plan.estado !== 'listo') { saltadosDN.push(`${e.nombre} — ${plan.razon}`); continue; }
          const cli = plan.cli;
          let sumaDN = 0;
          for (const [f, m] of plan.insertar) {
            insPagoDN.run(cli.id, PID_DN, f, m);
            sumaDN += m;
            porDiaDN.set(f, (porDiaDN.get(f) || 0) + m);
            plan.marcasQuitadas += delMarcaDN.run(cli.id, f).changes;
          }
          const cuotasDN = plan.objetivo === 0 ? 0 : Math.round((plan.objetivo / cli.cuota_cents) * 100) / 100;
          if (plan.objetivo === 0 && !cli.termino_day_key) {
            const diaTerminoDN = plan.pagosHoy > 0 ? HOY_DN : plan.insertar[plan.insertar.length - 1][0];
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ? WHERE id = ?').run(plan.objetivo, cuotasDN, diaTerminoDN, cli.id);
          } else {
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(plan.objetivo, cuotasDN, cli.id);
          }
          totalInsertadoDN += sumaDN; totalPagosDN += plan.insertar.length;
          const cliDespuesDN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
          const atrasoTxt = atrasoTxtDN(cliDespuesDN);
          const detalleCliDN = `Conciliación contra la hoja «Gestión de cobranza 18-12» (orden de Víctor, 2026-12-21): se registraron ${plan.insertar.length} pago(s) que la hoja trae y la app no tenía, por ${dineroDN(sumaDN)} (${plan.insertar.map(([f, m]) => `${f}: ${dineroDN(m)}`).join('; ')}). Saldo: de ${dineroDN(cli.saldo_cents)} a ${dineroDN(plan.objetivo)} (el de la hoja al 18/12${plan.pagosHoy ? `, menos ${dineroDN(plan.pagosHoy)} pagados hoy, que no se tocaron` : ''}).${plan.marcasQuitadas ? ` Se quitaron ${plan.marcasQuitadas} marca(s) «No dio pago» de los días insertados.` : ''} Su atraso al cierre de ayer queda en ${atrasoTxt}. No se borró ni se modificó ningún pago existente.`;
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidDN, 'victor', PID_DN, cli.id, 'Conciliación de pagos contra la hoja', detalleCliDN);
          aplicadosDN.push(`${e.nombre}: ${plan.insertar.length} pago(s) por ${dineroDN(sumaDN)} registrados, saldo a ${dineroDN(plan.objetivo)}, atraso al cierre de ayer en ${atrasoTxt}`);
        }
        const despuesDN = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_DN);
        const moraDespuesDN = moraCarteraDN();
        const diasDN = [...porDiaDN.entries()].sort().map(([f, m]) => `${f}: +${dineroDN(m)}`).join('; ');
        const fmtMoraDN = (m) => `${dineroDN(m.moraSaldo)} (${(Math.round(m.pct * 10) / 10).toLocaleString('es-MX')}% · ${m.moraN} cliente(s))`;
        const detalleDN = [
          'Orden de Víctor (2026-12-21): registrar en la cartera 2 (Daniel Ficachi) los pagos que la hoja del empleador «Gestión de cobranza 18-12» trae y la app no tenía, de los cinco clientes en los que a la app le FALTAN pagos (Yazmin Cherrington Dominguez, Reyna Ventura Martinez, Marcos Cazares Vazquez, Maria Francisca Fuentes Lopez y Guadalupe Trejo Garcia), con sus fechas reales (todos ≤ 18/12), sin borrar ni modificar ningún pago existente y sin tocar la cobranza de hoy. Los clientes de esta cartera en los que la app trae pagos de más (Gladys Santiago Rodriguez, Beatriz Rodriguez Rivera, Elizabeth Gallardo Garcia, Blanca Lidia Lorenzana Marin y Sixto Cruz Carrera) NO se tocan: no van en esta orden.',
          `Aplicados (${aplicadosDN.length} clientes, ${totalPagosDN} pagos, ${dineroDN(totalInsertadoDN)}): ${aplicadosDN.length ? aplicadosDN.join(' · ') : 'ninguno'}.`,
          saltadosDN.length ? `Saltados (${saltadosDN.length}): ${saltadosDN.join(' · ')}.` : 'Sin clientes saltados.',
          diasDN ? `Recaudado que sube en Cortes de días anteriores: ${diasDN}.` : 'Ningún Corte anterior cambió.',
          `Cartera 2 antes: ${antesDN.n} créditos activos, ${dineroDN(antesDN.s)} de saldo. Después: ${despuesDN.n} créditos activos, ${dineroDN(despuesDN.s)} de saldo.`,
          `Mora de la cartera 2 (regla de la app, al cierre de ayer ${CORTE_MORA_DN}): antes ${fmtMoraDN(moraAntesDN)}; después ${fmtMoraDN(moraDespuesDN)}.`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni ningún registro con day_key 2026-12-21.',
        ].join(' ');
        asentarDN(aplicadosDN.length ? 'Concilió la cartera de Daniel contra la hoja' : 'No aplicó la conciliación de la cartera de Daniel',
          detalleDN,
          `aplicado 2026-12-21: ${aplicadosDN.length} de 5 clientes conciliados, ${totalPagosDN} pagos por ${dineroDN(totalInsertadoDN)}; saltados: ${saltadosDN.length}; cartera 2 queda con ${despuesDN.n} activos, ${dineroDN(despuesDN.s)} de saldo y mora de ${dineroDN(moraDespuesDN.moraSaldo)} (${moraDespuesDN.moraN} clientes)`);
        console.log(`[fix-conciliacion-daniel] Aplicados ${aplicadosDN.length} de 5 (${totalPagosDN} pagos, ${dineroDN(totalInsertadoDN)}); saltados ${saltadosDN.length}. Cartera 2: ${despuesDN.n} activos, ${dineroDN(despuesDN.s)}; mora ${dineroDN(moraDespuesDN.moraSaldo)} (${moraDespuesDN.moraN} clientes).`);
      });
    } catch (e) {
      console.error('[fix-conciliacion-daniel] Error al verificar/aplicar la conciliación:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_DN)) {
          db.tx(() => {
            asentarDN('No aplicó la conciliación de la cartera de Daniel',
              `Motivo: error interno al verificar/aplicar la conciliación (${e && e.message}). La transacción se revirtió completa: no se registró ningún pago de la conciliación y la cartera 2 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-conciliacion-daniel] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Corrección del ajuste de la cartera 1 — Jennifer Fonseca
// (Víctor, 2026-12-21): el fix_ajustes_jennifer_20261221 (v60)
// aplicó SEIS de los nueve clientes y saltó estos TRES en
// producción (veredicto en la bitácora de la cartera 1, 15:02);
// Víctor ordenó dejarlos como dice la hoja del empleador «Gestión
// de cobranza 18-12». Diagnóstico puntual de cada salto, hecho
// desde la hoja y los datos de la app:
//
// 1. Victor Manuel Ortiz Valencia ($2,475 → $2,750; monto $5,000,
//    cuota $275): la hoja trae 15 pagos de $275 (30/11–18/12) y la
//    app trae pagado $4,400 = 16 pagos: sobra EXACTAMENTE UN pago
//    de $275 en su historial. El diff de multiconjuntos
//    (fecha|monto) se hace sobre el historial COMPLETO aplicado
//    (≤ 2026-12-18, sin ventana de fechas) y se quita SOLO el
//    sobrante (si es duplicado en una fecha, el duplicado), con la
//    mecánica de borrado de la app y reparando la cadena de
//    «saldo de antes» de los pagos posteriores que la traen.
// 2. Ana Karina Antonio Dominguez ($825 → $890; monto $3,000,
//    cuota $165): su pago del 2026-12-18 está registrado en la app
//    por $165 y la hoja trae $100 ese día (la última celda de su
//    renglón). Se ajusta ESE pago de $165 a $100 con la mecánica
//    de «Editar pago» de la app (el monto se REEMPLAZA, nunca se
//    suma; el saldo del cliente sube $65) y se repara la cadena de
//    «saldo de antes» de los pagos posteriores (+$65). Guardias:
//    el pago aplicado de ese crédito con fecha 2026-12-18 es
//    exactamente uno de $165, y con ese reemplazo el resto de su
//    historial coincide con el de la hoja (multiconjunto).
// 3. Margarita Lopez Dominguez ($3,300 → $3,280; monto $6,000,
//    cuota $330): su pago del 2026-12-03 es de $350 en la hoja y
//    de $330 en la app: faltan $20 ese día. El fix anterior lo
//    intentó por la ruta de pago de caja y la app lo rechazó por
//    ser parcial, y además calculó mal la fecha. Aquí se inserta
//    el pago de $20 con fecha 2026-12-03 DIRECTAMENTE con la
//    convención del historial importado (applied=1,
//    metodo='efectivo', sin saldo_antes), igual que las
//    inserciones de la conciliación de Jorge, SIN pasar por la
//    validación de pago de caja. Guardia: el total aplicado de
//    ese crédito el 2026-12-03 en la app es exactamente $330.
//
// - GUARDIAS comunes por cliente (cualquiera que falle lo salta,
//   con la razón exacta asentada): crédito activo único en la
//   cartera 1 con ese nombre, monto y cuota; saldo vivo == saldo
//   verificado − pagos de HOY (day_key 2026-12-21, intocables);
//   tras el ajuste el saldo debe quedar == saldo de la hoja −
//   pagos de hoy; sin condonaciones; sin pagos aplicados con
//   fecha posterior al corte de la hoja que no sean de hoy.
// - Al quitar el pago sobrante baja el recaudado del Corte de su
//   día; al editar el de Ana Karina baja $65 el del 2026-12-18; y
//   al insertar el de Margarita sube $20 el del 2026-12-03: el
//   veredicto lista esos movimientos por día, y la mora de la
//   cartera que resulte según las funciones de la propia app
//   (atraso acumulado al cierre de ayer 2026-12-20).
//
// Aplique, salte o aborte, el veredicto completo (por cliente, con
// los movimientos y las razones) queda asentado en la bitácora de
// la cartera 1 en la misma transacción que la marca de
// idempotencia, porque los logs de Render no son accesibles. No se
// abre ni se cierra ninguna caja: la app está EN USO. Corre UNA
// sola vez (marca en config). SW a v62.
{
  const MARCA_FIX_JV = 'fix_ajustes_jennifer_20261221_v2';
  const yaJV = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_JV);
  if (!yaJV) {
    const { atrasoPagos: atrasoJV, enAtraso: enAtrasoJV } = require('./util');
    const PID_JV = 1, HOY_JV = '2026-12-21', CORTE_JV = '2026-12-18', CORTE_MORA_JV = '2026-12-20';
    const victorJV = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidJV = victorJV ? victorJV.id : null;
    const dineroJV = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normJV = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const fmtPagosJV = (a) => String(Math.round((Number(a) || 0) * 100) / 100);
    // [nombre, monto, cuota, saldo app 21/12, saldo hoja 18/12, tipo, datos del caso, historial de pagos de la hoja (fecha, monto)] — todo en centavos.
    const LISTA_JV = [
      { nombre: 'Victor Manuel Ortiz Valencia', monto: 500000, cuota: 27500, saldoApp: 247500, saldoHoja: 275000, tipo: 'sobrante',
        pagos: [['2026-11-30', 27500], ['2026-12-01', 27500], ['2026-12-02', 27500], ['2026-12-03', 27500], ['2026-12-04', 27500], ['2026-12-07', 27500], ['2026-12-08', 27500], ['2026-12-09', 27500], ['2026-12-10', 27500], ['2026-12-11', 27500], ['2026-12-14', 27500], ['2026-12-15', 27500], ['2026-12-16', 27500], ['2026-12-17', 27500], ['2026-12-18', 27500]] },
      { nombre: 'Ana Karina Antonio Dominguez', monto: 300000, cuota: 16500, saldoApp: 82500, saldoHoja: 89000, tipo: 'editar',
        fechaEditar: '2026-12-18', montoAppEditar: 16500, montoHojaEditar: 10000,
        pagos: [['2026-11-20', 16500], ['2026-11-23', 16500], ['2026-11-24', 16500], ['2026-11-25', 16500], ['2026-11-26', 16500], ['2026-11-27', 16500], ['2026-11-30', 16500], ['2026-12-01', 16500], ['2026-12-02', 16500], ['2026-12-03', 16500], ['2026-12-04', 16500], ['2026-12-07', 16500], ['2026-12-08', 16500], ['2026-12-09', 16500], ['2026-12-10', 16500], ['2026-12-14', 16500], ['2026-12-15', 33000], ['2026-12-16', 16500], ['2026-12-18', 10000]] },
      { nombre: 'Margarita Lopez Dominguez', monto: 600000, cuota: 33000, saldoApp: 330000, saldoHoja: 328000, tipo: 'falta20',
        fechaFalta: '2026-12-03', totalDiaApp: 33000, montoFalta: 2000 }
    ];
    const asentarJV = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidJV, 'victor', PID_JV, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_JV, marcaValor);
    };
    // Mora de la cartera 1 con las MISMAS funciones de la app
    // (src/util.js, como la calcula src/stats.js): saldo completo de
    // los clientes en atraso acumulado al cierre de ayer.
    const moraCarteraJV = () => {
      const activos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').all(PID_JV);
      const saldoTotal = activos.reduce((s, c) => s + c.saldo_cents, 0);
      const enMora = activos.filter((c) => enAtrasoJV(c, CORTE_MORA_JV));
      const moraSaldo = enMora.reduce((s, c) => s + c.saldo_cents, 0);
      return { n: activos.length, saldoTotal, moraSaldo, moraN: enMora.length, pct: saldoTotal > 0 ? (moraSaldo / saldoTotal) * 100 : 0 };
    };
    const atrasoTxtJV = (cliDespues) => {
      const a = atrasoJV(cliDespues, CORTE_MORA_JV);
      return a > 0.01
        ? `${fmtPagosJV(a)} pago(s) (${dineroJV(Math.round(a * cliDespues.cuota_cents))} de atraso)`
        : (a < -0.01
          ? `0 pago(s) (al corriente; trae ${fmtPagosJV(-a)} pago(s) adelantados)`
          : '0 pago(s) (al corriente)');
    };
    try {
      const antesJV = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_JV);
      const moraAntesJV = moraCarteraJV();
      const planesJV = [];
      for (const e of LISTA_JV) {
        const plan = { entrada: e, estado: 'pendiente', razon: '', cli: null, pagosHoy: 0, objetivo: 0, eliminar: [], insertar: [], pagoEditar: null, modoDesglose: null, marcasQuitadas: 0 };
        planesJV.push(plan);
        const filasJV = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_JV)
          .filter((f) => normJV(f.name) === normJV(e.nombre) && f.cuota_cents === e.cuota
            && (f.monto_otorgado_cents == null || f.monto_otorgado_cents === e.monto));
        const activosJV = filasJV.filter((f) => !f.termino_day_key);
        if (!filasJV.length) { plan.estado = 'saltado'; plan.razon = 'no se encontró en la cartera 1 ningún crédito con ese nombre, monto y cuota'; continue; }
        if (!activosJV.length) { plan.estado = 'saltado'; plan.razon = `el crédito ya terminó (el ${filasJV[0].termino_day_key}) y no se toca`; continue; }
        if (activosJV.length > 1) { plan.estado = 'saltado'; plan.razon = `hay ${activosJV.length} créditos activos que coinciden (nombre, monto y cuota) y no se toca ninguno por ambiguo`; continue; }
        const cliJV = activosJV[0];
        plan.cli = cliJV;
        plan.pagosHoy = db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1").get(cliJV.id, HOY_JV).s;
        const esperadoJV = e.saldoApp - plan.pagosHoy;
        if (cliJV.saldo_cents !== esperadoJV) {
          plan.estado = 'saltado';
          plan.razon = `su saldo vivo es ${dineroJV(cliJV.saldo_cents)} y no ${dineroJV(esperadoJV)} (saldo verificado ${dineroJV(e.saldoApp)} menos pagos de hoy ${dineroJV(plan.pagosHoy)}): algo cambió después de la verificación`;
          continue;
        }
        plan.objetivo = e.saldoHoja - plan.pagosHoy;
        if ((e.tipo === 'sobrante' || e.tipo === 'editar') && plan.objetivo <= 0) { plan.estado = 'saltado'; plan.razon = `con los pagos de hoy (${dineroJV(plan.pagosHoy)}) el saldo según la hoja quedaría en ${dineroJV(plan.objetivo)}: no es el caso verificado y no se toca`; continue; }
        if (e.tipo === 'falta20' && plan.objetivo < 0) { plan.estado = 'saltado'; plan.razon = `con los pagos de hoy (${dineroJV(plan.pagosHoy)}) el saldo según la hoja quedaría negativo (${dineroJV(plan.objetivo)}): no cuadra y no se toca`; continue; }
        const condsJV = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cliJV.id).n;
        if (condsJV > 0) { plan.estado = 'saltado'; plan.razon = `trae ${condsJV} condonación(es) registrada(s): su cadena de saldos ya no es solo de pagos y el ajuste seguro no aplica directo; no se toca`; continue; }
        const posterioresJV = db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key > ? AND day_key <> ? ORDER BY day_key').all(cliJV.id, CORTE_JV, HOY_JV);
        if (posterioresJV.length) {
          plan.estado = 'saltado';
          plan.razon = `trae ${posterioresJV.length} pago(s) aplicado(s) con fecha posterior al corte de la hoja que no son de hoy (${posterioresJV.map((p) => `${p.day_key}: ${dineroJV(p.amount_cents)}`).join('; ')}): habría que tocarlos y no se toca`;
          continue;
        }
        const claveJV = (f, m) => `${f}|${m}`;
        if (e.tipo === 'sobrante') {
          // Multiconjuntos (fecha|monto): app (applied, historial
          // COMPLETO ≤ corte, sin ventana) vs hoja. Se conservan
          // los renglones que la hoja sí trae; el que queda es el
          // sobrante.
          const enAppJV = new Map();
          for (const p of db.prepare('SELECT id, day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key <= ? ORDER BY id').all(cliJV.id, CORTE_JV)) {
            const k = claveJV(p.day_key, p.amount_cents);
            if (!enAppJV.has(k)) enAppJV.set(k, []);
            enAppJV.get(k).push(p);
          }
          const faltanJV = [];
          for (const [f, m] of e.pagos) {
            const k = claveJV(f, m);
            const lista = enAppJV.get(k);
            if (lista && lista.length) lista.shift();
            else faltanJV.push([f, m]);
          }
          if (faltanJV.length) {
            plan.estado = 'saltado';
            plan.razon = `la hoja trae ${faltanJV.length} pago(s) que la app no trae (${faltanJV.map(([f, m]) => `${f}: ${dineroJV(m)}`).join('; ')}): no es el caso verificado (aquí la app trae de más) y borrar no dejaría el historial exacto de la hoja`;
            continue;
          }
          const sobrantesJV = [];
          for (const lista of enAppJV.values()) for (const p of lista) sobrantesJV.push(p);
          sobrantesJV.sort((a, b) => a.id - b.id);
          const diferenciaJV = e.saldoHoja - e.saldoApp;
          if (sobrantesJV.length !== 1) {
            plan.estado = 'saltado';
            plan.razon = `el diff de su historial completo contra la hoja deja ${sobrantesJV.length} pago(s) sobrante(s) en la app (${sobrantesJV.length ? sobrantesJV.map((p) => `${p.day_key}: ${dineroJV(p.amount_cents)}`).join('; ') : 'ninguno'}): no es el caso verificado de UN solo sobrante de ${dineroJV(diferenciaJV)} y no se toca`;
            continue;
          }
          if (sobrantesJV[0].amount_cents !== diferenciaJV) {
            plan.estado = 'saltado';
            plan.razon = `el único pago sobrante de su historial es de ${dineroJV(sobrantesJV[0].amount_cents)} (${sobrantesJV[0].day_key}) y la diferencia de saldos es ${dineroJV(diferenciaJV)}: no cuadra exacto y no se toca`;
            continue;
          }
          plan.eliminar = sobrantesJV;
          plan.estado = 'listo';
        } else if (e.tipo === 'editar') {
          // El pago aplicado del día a editar debe ser exactamente
          // uno, por el monto de la app.
          const filasDiaJV = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? ORDER BY id').all(cliJV.id, e.fechaEditar);
          if (filasDiaJV.length !== 1 || filasDiaJV[0].amount_cents !== e.montoAppEditar) {
            plan.estado = 'saltado';
            plan.razon = `su(s) pago(s) aplicado(s) del ${e.fechaEditar} en la app son ${filasDiaJV.length ? filasDiaJV.map((p) => dineroJV(p.amount_cents)).join(' + ') : 'ninguno'}: no es el caso verificado de un solo pago de ${dineroJV(e.montoAppEditar)} y no se toca`;
            continue;
          }
          const pagoEJV = filasDiaJV[0];
          // Desglose efectivo/transferencia del pago: se ajusta la
          // parte que trae el monto completo; si no cuadra, no se
          // toca.
          const efEJV = pagoEJV.efectivo_cents, trEJV = pagoEJV.transferencia_cents;
          if (efEJV == null && trEJV == null) plan.modoDesglose = 'simple';
          else if (((efEJV || 0) + (trEJV || 0)) === pagoEJV.amount_cents && (efEJV || 0) > 0 && !(trEJV || 0)) plan.modoDesglose = 'efectivo';
          else if (((efEJV || 0) + (trEJV || 0)) === pagoEJV.amount_cents && (trEJV || 0) > 0 && !(efEJV || 0)) plan.modoDesglose = 'transferencia';
          else {
            plan.estado = 'saltado';
            plan.razon = `el pago del ${e.fechaEditar} trae un desglose efectivo/transferencia (${dineroJV(efEJV || 0)} / ${dineroJV(trEJV || 0)}) que no cuadra con su monto de ${dineroJV(pagoEJV.amount_cents)}: no se toca`;
            continue;
          }
          // Multiconjunto del historial completo con el reemplazo
          // virtual de ese pago: debe quedar idéntico al de la
          // hoja.
          const conteoAppJV = new Map();
          for (const p of db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key <= ? ORDER BY id').all(cliJV.id, CORTE_JV)) {
            const k = claveJV(p.day_key, p.amount_cents);
            conteoAppJV.set(k, (conteoAppJV.get(k) || 0) + 1);
          }
          const kViejaJV = claveJV(e.fechaEditar, e.montoAppEditar), kNuevaJV = claveJV(e.fechaEditar, e.montoHojaEditar);
          conteoAppJV.set(kViejaJV, (conteoAppJV.get(kViejaJV) || 0) - 1);
          if (conteoAppJV.get(kViejaJV) <= 0) conteoAppJV.delete(kViejaJV);
          conteoAppJV.set(kNuevaJV, (conteoAppJV.get(kNuevaJV) || 0) + 1);
          const conteoHojaJV = new Map();
          for (const [f, m] of e.pagos) {
            const k = claveJV(f, m);
            conteoHojaJV.set(k, (conteoHojaJV.get(k) || 0) + 1);
          }
          const difsJV = [];
          for (const k of new Set([...conteoAppJV.keys(), ...conteoHojaJV.keys()])) {
            const a = conteoAppJV.get(k) || 0, h = conteoHojaJV.get(k) || 0;
            if (a !== h) { const [f, m] = k.split('|'); difsJV.push(`${f}: ${dineroJV(Number(m))} (app ×${a}, hoja ×${h})`); }
          }
          if (difsJV.length) {
            plan.estado = 'saltado';
            plan.razon = `con el pago del ${e.fechaEditar} ya en ${dineroJV(e.montoHojaEditar)}, su historial seguiría difiriendo del de la hoja en: ${difsJV.join('; ')}: no es el caso verificado y no se toca`;
            continue;
          }
          plan.pagoEditar = pagoEJV;
          plan.estado = 'listo';
        } else {
          // Tipo 'falta20': el total aplicado del día exacto debe
          // ser el de la app verificado ($330); el faltante ($20)
          // se inserta directo con la convención del historial
          // importado, sin validación de pago de caja.
          const totalDiaJV = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cliJV.id, e.fechaFalta).s;
          if (totalDiaJV !== e.totalDiaApp) {
            plan.estado = 'saltado';
            plan.razon = `el total aplicado de su crédito el ${e.fechaFalta} en la app es ${dineroJV(totalDiaJV)} y no ${dineroJV(e.totalDiaApp)}: no es el caso verificado y no se toca`;
            continue;
          }
          if (e.saldoApp - e.saldoHoja !== e.montoFalta) {
            plan.estado = 'saltado';
            plan.razon = `la diferencia de saldos es ${dineroJV(e.saldoApp - e.saldoHoja)} y no los ${dineroJV(e.montoFalta)} del caso verificado: no se toca`;
            continue;
          }
          plan.insertar = [[e.fechaFalta, e.montoFalta]];
          plan.estado = 'listo';
        }
      }
      const aplicadosJV = [], saltadosJV = [];
      let totalQuitadoJV = 0, totalEditadoJV = 0, totalPuestoJV = 0, totalMovsJV = 0;
      const porDiaBajaJV = new Map(), porDiaSubeJV = new Map();
      db.tx(() => {
        const delPagoJV = db.prepare('DELETE FROM payments WHERE id = ?');
        const posterioresDeJV = db.prepare('SELECT id, saldo_antes_cents FROM payments WHERE client_id = ? AND id > ? AND saldo_antes_cents IS NOT NULL ORDER BY id');
        const updCadenaJV = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
        const insPagoJV = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')");
        const delMarcaJV = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'");
        const updSaldoJV = db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?');
        for (const plan of planesJV) {
          const e = plan.entrada;
          if (plan.estado !== 'listo') { saltadosJV.push(`${e.nombre} — ${plan.razon}`); continue; }
          const cliJV = plan.cli;
          const cliDespuesDeJV = () => db.prepare('SELECT * FROM clients WHERE id = ?').get(cliJV.id);
          if (e.tipo === 'sobrante') {
            const row = plan.eliminar[0];
            const reparadosJV = new Set();
            for (const post of posterioresDeJV.all(cliJV.id, row.id)) {
              const nuevoAntesJV = post.saldo_antes_cents + row.amount_cents;
              updCadenaJV.run(nuevoAntesJV, Math.round((nuevoAntesJV / cliJV.cuota_cents) * 100) / 100, post.id);
              reparadosJV.add(post.id);
            }
            delPagoJV.run(row.id);
            porDiaBajaJV.set(row.day_key, (porDiaBajaJV.get(row.day_key) || 0) + row.amount_cents);
            const cuotasJV = Math.round((plan.objetivo / cliJV.cuota_cents) * 100) / 100;
            updSaldoJV.run(plan.objetivo, cuotasJV, cliJV.id);
            totalQuitadoJV += row.amount_cents; totalMovsJV += 1;
            const atrasoTxt = atrasoTxtJV(cliDespuesDeJV());
            const detalleCliJV = `Corrección del ajuste contra la hoja «Gestión de cobranza 18-12» (orden de Víctor, 2026-12-21): el fix anterior saltó este crédito y el diff de su historial COMPLETO contra la hoja dejó UN pago sobrante de ${dineroJV(row.amount_cents)} del ${row.day_key} (#${row.id}), que se eliminó: la app traía 16 pagos y la hoja 15. Saldo: de ${dineroJV(cliJV.saldo_cents)} a ${dineroJV(plan.objetivo)} (el de la hoja al 18/12${plan.pagosHoy ? `, menos ${dineroJV(plan.pagosHoy)} pagados hoy, que no se tocaron` : ''}).${reparadosJV.size ? ` Se reparó el «saldo de antes» de ${reparadosJV.size} pago(s) posteriores.` : ''} Su atraso al cierre de ayer queda en ${atrasoTxt}. No se tocó ningún otro pago suyo.`;
            db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
              .run(uidJV, 'victor', PID_JV, cliJV.id, 'Quitó pago sobrante contra la hoja', detalleCliJV);
            aplicadosJV.push(`${e.nombre}: 1 pago sobrante de ${dineroJV(row.amount_cents)} (${row.day_key}) eliminado, saldo a ${dineroJV(plan.objetivo)}, atraso al cierre de ayer en ${atrasoTxt}`);
          } else if (e.tipo === 'editar') {
            const pagoEJV = plan.pagoEditar;
            const deltaJV = pagoEJV.amount_cents - e.montoHojaEditar;
            const reparadosJV = new Set();
            for (const post of posterioresDeJV.all(cliJV.id, pagoEJV.id)) {
              const nuevoAntesJV = post.saldo_antes_cents + deltaJV;
              updCadenaJV.run(nuevoAntesJV, Math.round((nuevoAntesJV / cliJV.cuota_cents) * 100) / 100, post.id);
              reparadosJV.add(post.id);
            }
            db.prepare('UPDATE payments SET amount_cents = ? WHERE id = ?').run(e.montoHojaEditar, pagoEJV.id);
            if (plan.modoDesglose === 'efectivo') db.prepare('UPDATE payments SET efectivo_cents = ? WHERE id = ?').run(e.montoHojaEditar, pagoEJV.id);
            if (plan.modoDesglose === 'transferencia') db.prepare('UPDATE payments SET transferencia_cents = ? WHERE id = ?').run(e.montoHojaEditar, pagoEJV.id);
            porDiaBajaJV.set(e.fechaEditar, (porDiaBajaJV.get(e.fechaEditar) || 0) + deltaJV);
            const cuotasJV = Math.round((plan.objetivo / cliJV.cuota_cents) * 100) / 100;
            updSaldoJV.run(plan.objetivo, cuotasJV, cliJV.id);
            totalEditadoJV += deltaJV; totalMovsJV += 1;
            const atrasoTxt = atrasoTxtJV(cliDespuesDeJV());
            const detalleCliJV = `Corrección del ajuste contra la hoja «Gestión de cobranza 18-12» (orden de Víctor, 2026-12-21): su pago del ${e.fechaEditar} estaba en la app por ${dineroJV(pagoEJV.amount_cents)} y la hoja trae ${dineroJV(e.montoHojaEditar)} ese día; se editó a ${dineroJV(e.montoHojaEditar)} con la mecánica de «Editar pago» de la app (el monto se reemplaza, nunca se suma). Saldo: de ${dineroJV(cliJV.saldo_cents)} a ${dineroJV(plan.objetivo)} (el de la hoja al 18/12${plan.pagosHoy ? `, menos ${dineroJV(plan.pagosHoy)} pagados hoy, que no se tocaron` : ''}).${reparadosJV.size ? ` Se reparó el «saldo de antes» de ${reparadosJV.size} pago(s) posteriores (+${dineroJV(deltaJV)}).` : ''} Su atraso al cierre de ayer queda en ${atrasoTxt}. No se tocó ningún otro pago suyo.`;
            db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
              .run(uidJV, 'victor', PID_JV, cliJV.id, 'Editó pago contra la hoja', detalleCliJV);
            aplicadosJV.push(`${e.nombre}: pago del ${e.fechaEditar} editado de ${dineroJV(pagoEJV.amount_cents)} a ${dineroJV(e.montoHojaEditar)}, saldo a ${dineroJV(plan.objetivo)}, atraso al cierre de ayer en ${atrasoTxt}`);
          } else {
            let sumaJV = 0;
            const detallePagosJV = [];
            for (const [f, m] of plan.insertar) {
              insPagoJV.run(cliJV.id, PID_JV, f, m);
              sumaJV += m;
              porDiaSubeJV.set(f, (porDiaSubeJV.get(f) || 0) + m);
              detallePagosJV.push(`${f}: ${dineroJV(m)}`);
              plan.marcasQuitadas += delMarcaJV.run(cliJV.id, f).changes;
            }
            const cuotasJV = Math.round((plan.objetivo / cliJV.cuota_cents) * 100) / 100;
            updSaldoJV.run(plan.objetivo, cuotasJV, cliJV.id);
            totalPuestoJV += sumaJV; totalMovsJV += plan.insertar.length;
            const atrasoTxt = atrasoTxtJV(cliDespuesDeJV());
            const detalleCliJV = `Corrección del ajuste contra la hoja «Gestión de cobranza 18-12» (orden de Víctor, 2026-12-21): su pago del ${e.fechaFalta} es de $350.00 en la hoja y de $330.00 en la app; se registró el pago faltante de ${dineroJV(sumaJV)} con fecha ${e.fechaFalta} (${detallePagosJV.join('; ')}) DIRECTAMENTE con la convención del historial importado (applied=1, metodo='efectivo', sin saldo de antes), sin pasar por la validación de pago de caja que rechaza parciales. Saldo: de ${dineroJV(cliJV.saldo_cents)} a ${dineroJV(plan.objetivo)} (el de la hoja al 18/12${plan.pagosHoy ? `, menos ${dineroJV(plan.pagosHoy)} pagados hoy, que no se tocaron` : ''}).${plan.marcasQuitadas ? ` Se quitaron ${plan.marcasQuitadas} marca(s) «No dio pago» de los días insertados.` : ''} Su atraso al cierre de ayer queda en ${atrasoTxt}. No se borró ni se modificó ningún pago existente.`;
            db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
              .run(uidJV, 'victor', PID_JV, cliJV.id, 'Registró pago faltante contra la hoja', detalleCliJV);
            aplicadosJV.push(`${e.nombre}: pago faltante de ${dineroJV(sumaJV)} (${e.fechaFalta}) registrado, saldo a ${dineroJV(plan.objetivo)}, atraso al cierre de ayer en ${atrasoTxt}`);
          }
        }
        const despuesJV = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_JV);
        const moraDespuesJV = moraCarteraJV();
        const diasBajaJV = [...porDiaBajaJV.entries()].sort().map(([f, m]) => `${f}: −${dineroJV(m)}`).join('; ');
        const diasSubeJV = [...porDiaSubeJV.entries()].sort().map(([f, m]) => `${f}: +${dineroJV(m)}`).join('; ');
        const fmtMoraJV = (m) => `${dineroJV(m.moraSaldo)} (${(Math.round(m.pct * 10) / 10).toLocaleString('es-MX')}% · ${m.moraN} cliente(s))`;
        const detalleJV = [
          'Orden de Víctor (2026-12-21): corrección del ajuste de la cartera 1 (Jennifer Fonseca) contra la hoja del empleador «Gestión de cobranza 18-12»: el fix anterior (fix_ajustes_jennifer_20261221) aplicó seis clientes y saltó estos TRES, que quedan EXACTAMENTE como dice la hoja. A Victor Manuel Ortiz Valencia se le quita el ÚNICO pago sobrante de $275.00 de su historial completo (la app traía 16 pagos y la hoja 15). A Ana Karina Antonio Dominguez se le edita su pago del 2026-12-18 de $165.00 a $100.00 (el de la hoja), con la mecánica de «Editar pago» (el monto se reemplaza, nunca se suma). A Margarita Lopez Dominguez se le registra el pago faltante de $20.00 con fecha 2026-12-03 (su pago de ese día es de $350.00 en la hoja y de $330.00 en la app), directo con la convención del historial importado, sin pasar por la validación de pago de caja. Sin tocar la cobranza de hoy ni ningún otro pago.',
          `Aplicados (${aplicadosJV.length} clientes, ${totalMovsJV} movimientos: ${dineroJV(totalQuitadoJV)} eliminados, ${dineroJV(totalEditadoJV)} de ajuste por edición y ${dineroJV(totalPuestoJV)} registrados): ${aplicadosJV.length ? aplicadosJV.join(' · ') : 'ninguno'}.`,
          saltadosJV.length ? `Saltados (${saltadosJV.length}): ${saltadosJV.join(' · ')}.` : 'Sin clientes saltados.',
          diasBajaJV ? `Recaudado que baja en Cortes de días anteriores: ${diasBajaJV}.` : '',
          diasSubeJV ? `Recaudado que sube en Cortes de días anteriores: ${diasSubeJV}.` : '',
          `Cartera 1 antes: ${antesJV.n} créditos activos, ${dineroJV(antesJV.s)} de saldo. Después: ${despuesJV.n} créditos activos, ${dineroJV(despuesJV.s)} de saldo.`,
          `Mora de la cartera 1 (regla de la app, al cierre de ayer ${CORTE_MORA_JV}): antes ${fmtMoraJV(moraAntesJV)}; después ${fmtMoraJV(moraDespuesJV)}.`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni ningún registro con day_key 2026-12-21.',
        ].filter(Boolean).join(' ');
        asentarJV(aplicadosJV.length ? 'Corrigió el ajuste de la cartera de Jennifer contra la hoja' : 'No aplicó la corrección del ajuste de la cartera de Jennifer contra la hoja',
          detalleJV,
          `aplicado 2026-12-21: corrección del fix_ajustes_jennifer_20261221 (v60); ${aplicadosJV.length} de 3 clientes ajustados a la hoja (${dineroJV(totalQuitadoJV)} eliminados, ${dineroJV(totalEditadoJV)} de ajuste por edición, ${dineroJV(totalPuestoJV)} registrados); saltados: ${saltadosJV.length}; cartera 1 queda con ${despuesJV.n} activos, ${dineroJV(despuesJV.s)} de saldo y mora de ${dineroJV(moraDespuesJV.moraSaldo)} (${moraDespuesJV.moraN} clientes)`);
        console.log(`[fix-ajustes-jennifer-v2] Aplicados ${aplicadosJV.length} de 3 (${dineroJV(totalQuitadoJV)} eliminados, ${dineroJV(totalEditadoJV)} de edición, ${dineroJV(totalPuestoJV)} registrados); saltados ${saltadosJV.length}. Cartera 1: ${despuesJV.n} activos, ${dineroJV(despuesJV.s)}; mora ${dineroJV(moraDespuesJV.moraSaldo)} (${moraDespuesJV.moraN} clientes).`);
      });
    } catch (e) {
      console.error('[fix-ajustes-jennifer-v2] Error al verificar/aplicar la corrección:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_JV)) {
          db.tx(() => {
            asentarJV('No aplicó la corrección del ajuste de la cartera de Jennifer contra la hoja',
              `Motivo: error interno al verificar/aplicar la corrección (${e && e.message}). La transacción se revirtió completa: no se eliminó, editó ni registró ningún pago y la cartera 1 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-ajustes-jennifer-v2] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Fix dirigido v3 de los sobrantes de la cartera 6 — Jorge Borvonio
// (Víctor, 2026-12-21): la v2 (fix_sobrantes_jorge_20261221_v2,
// v61) identificó en producción, en su propio veredicto de
// bitácora (15:09), los pagos sobrantes de estos tres clientes,
// pero NO los borró: su guardia de multiconjuntos comparaba contra
// historiales de la hoja que no cuadraban exacto. Los sobrantes
// son registros puntuales con fecha almacenada en 2025 (residuos
// de la importación original; la hoja «Gestión de cobranza 18-12»
// es 2026 y no los trae):
// 1. Claudia Vazquez Leon: 1 pago de $110 con fecha almacenada
//    2025-11-13 (la hoja marca 13 pagos, la app 14). Saldo
//    verificado $1,320 → hoja $1,430.
// 2. Tomasa Hernandez Hernnadez: 1 pago de $220 con fecha
//    almacenada 2025-12-15 (hoja 6 pagos, app 7). Saldo $4,180 →
//    hoja $4,400.
// 3. Fernando David Albino Ortiz: 5 pagos de $110 con fechas
//    almacenadas 2025-11-28, 2025-12-01, 2025-12-03, 2025-12-05 y
//    2025-12-08 (hoja 18 pagos, app 23). Saldo $110 → hoja $660.
// Esta v3 NO usa diff de multiconjuntos ni ventanas de fechas:
// localiza cada registro fantasma por (crédito, fecha almacenada
// exacta, monto) — debe existir EXACTAMENTE UNO por referencia —
// y lo borra con la mecánica de la propia app (borrado del renglón
// y reparación de la cadena de «saldo de antes» de los pagos
// posteriores), recalculando saldo y cuotas del crédito.
// Guardias por cliente (cualquiera que falle lo salta SIN tocar
// nada, con la razón exacta y los datos reales encontrados —
// fechas y montos de sus pagos más antiguos — en el veredicto):
// crédito activo único en la cartera 6 (nombre normalizado, monto
// y cuota); saldo vivo == saldo verificado − pagos de HOY
// (day_key 2026-12-21, intocables); sin condonaciones; cada
// registro fantasma existe tal cual (uno solo y aplicado); la
// suma de los fantasmas == saldo de la hoja − saldo verificado; y
// el conteo de pagos aplicados del crédito == conteo de la hoja +
// fantasmas + pagos de hoy. Tras borrar: saldo == saldo de la
// hoja − pagos de hoy y conteo == conteo de la hoja + pagos de
// hoy (verificado dentro de la misma transacción). Aplique, salte
// o aborte, el veredicto completo queda en la bitácora de la
// cartera 6 en la misma transacción que la marca de idempotencia,
// porque los logs de Render no son accesibles. No se abre ni se
// cierra ninguna caja: la app está EN USO. Corre UNA sola vez
// (marca en config). SW a v63.
{
  const MARCA_FIX_V3 = 'fix_sobrantes_jorge_20261221_v3';
  const yaV3 = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_V3);
  if (!yaV3) {
    const { atrasoPagos: atrasoV3, enAtraso: enAtrasoV3 } = require('./util');
    const PID_V3 = 6, HOY_V3 = '2026-12-21', CORTE_MORA_V3 = '2026-12-20';
    const victorV3 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidV3 = victorV3 ? victorV3.id : null;
    const dineroV3 = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normV3 = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const fmtPagosV3 = (a) => String(Math.round((Number(a) || 0) * 100) / 100);
    // [nombre, monto, cuota, saldo verificado 21/12, saldo hoja 18/12, conteo de pagos de la hoja, registros fantasma (fecha almacenada, monto)] — todo en centavos.
    const LISTA_V3 = [
      { nombre: 'Claudia Vazquez Leon', monto: 200000, cuota: 11000, saldoVerificado: 132000, saldoHoja: 143000, conteoHoja: 13,
        fantasmas: [['2025-11-13', 11000]] },
      { nombre: 'Tomasa Hernandez Hernnadez', monto: 400000, cuota: 22000, saldoVerificado: 418000, saldoHoja: 440000, conteoHoja: 6,
        fantasmas: [['2025-12-15', 22000]] },
      { nombre: 'Fernando David Albino Ortiz', monto: 200000, cuota: 11000, saldoVerificado: 11000, saldoHoja: 66000, conteoHoja: 18,
        fantasmas: [['2025-11-28', 11000], ['2025-12-01', 11000], ['2025-12-03', 11000], ['2025-12-05', 11000], ['2025-12-08', 11000]] },
    ];
    const asentarV3 = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidV3, 'victor', PID_V3, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_V3, marcaValor);
    };
    // Mora de la cartera 6 con las MISMAS funciones de la app
    // (src/util.js, como la calcula src/stats.js): saldo completo de
    // los clientes en atraso acumulado al cierre de ayer.
    const moraCarteraV3 = () => {
      const activos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').all(PID_V3);
      const saldoTotal = activos.reduce((s, c) => s + c.saldo_cents, 0);
      const enMora = activos.filter((c) => enAtrasoV3(c, CORTE_MORA_V3));
      const moraSaldo = enMora.reduce((s, c) => s + c.saldo_cents, 0);
      return { n: activos.length, saldoTotal, moraSaldo, moraN: enMora.length, pct: saldoTotal > 0 ? (moraSaldo / saldoTotal) * 100 : 0 };
    };
    // Fechas y montos de los pagos aplicados más antiguos del
    // crédito: se asientan en la razón cuando una guardia salta al
    // cliente, para que el veredicto traiga los datos reales.
    const antiguosV3 = (clientId) => db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id LIMIT 8').all(clientId)
      .map((p) => `${p.day_key}: ${dineroV3(p.amount_cents)}`).join('; ');
    try {
      const antesV3 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_V3);
      const moraAntesV3 = moraCarteraV3();
      const planesV3 = [];
      for (const e of LISTA_V3) {
        const plan = { entrada: e, estado: 'pendiente', razon: '', cli: null, pagosHoy: 0, nPagosHoy: 0, objetivo: 0, filas: [] };
        planesV3.push(plan);
        const filasV3 = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_V3)
          .filter((f) => normV3(f.name) === normV3(e.nombre) && f.cuota_cents === e.cuota
            && (f.monto_otorgado_cents == null || f.monto_otorgado_cents === e.monto));
        const activosV3 = filasV3.filter((f) => !f.termino_day_key);
        if (!filasV3.length) { plan.estado = 'saltado'; plan.razon = 'no se encontró en la cartera 6 ningún crédito con ese nombre, monto y cuota'; continue; }
        if (!activosV3.length) { plan.estado = 'saltado'; plan.razon = `el crédito ya terminó (el ${filasV3[0].termino_day_key}) y no se toca`; continue; }
        if (activosV3.length > 1) { plan.estado = 'saltado'; plan.razon = `hay ${activosV3.length} créditos activos que coinciden (nombre, monto y cuota) y no se toca ninguno por ambiguo`; continue; }
        const cli = activosV3[0];
        plan.cli = cli;
        const hoyV3 = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1").get(cli.id, HOY_V3);
        plan.pagosHoy = hoyV3.s; plan.nPagosHoy = hoyV3.n;
        const esperadoV3 = e.saldoVerificado - plan.pagosHoy;
        if (cli.saldo_cents !== esperadoV3) {
          plan.estado = 'saltado';
          plan.razon = `su saldo vivo es ${dineroV3(cli.saldo_cents)} y no ${dineroV3(esperadoV3)} (saldo verificado ${dineroV3(e.saldoVerificado)} menos pagos de hoy ${dineroV3(plan.pagosHoy)}): algo cambió después de la verificación de la v2. Sus pagos más antiguos (fecha almacenada y monto): ${antiguosV3(cli.id)}`;
          continue;
        }
        plan.objetivo = e.saldoHoja - plan.pagosHoy;
        if (plan.objetivo <= 0) { plan.estado = 'saltado'; plan.razon = `con los pagos de hoy (${dineroV3(plan.pagosHoy)}) el saldo según la hoja quedaría en ${dineroV3(plan.objetivo)}: no es el caso verificado y no se toca`; continue; }
        const condsV3 = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
        if (condsV3 > 0) { plan.estado = 'saltado'; plan.razon = `trae ${condsV3} condonación(es) registrada(s): no es el caso verificado y no se toca. Sus pagos más antiguos (fecha almacenada y monto): ${antiguosV3(cli.id)}`; continue; }
        const sumaFantasmasV3 = e.fantasmas.reduce((t, [, m]) => t + m, 0);
        if (sumaFantasmasV3 !== e.saldoHoja - e.saldoVerificado) {
          plan.estado = 'saltado';
          plan.razon = `los registros fantasma del diagnóstico suman ${dineroV3(sumaFantasmasV3)} y la diferencia de saldos (hoja − verificado) es ${dineroV3(e.saldoHoja - e.saldoVerificado)}: no es el caso verificado y no se toca`;
          continue;
        }
        // Localización puntual de cada registro fantasma: debe
        // existir EXACTAMENTE UNO con esa fecha almacenada y ese
        // monto, y debe estar aplicado.
        let problemaV3 = '';
        for (const [f, m] of e.fantasmas) {
          const filasF = db.prepare('SELECT id, applied FROM payments WHERE client_id = ? AND day_key = ? AND amount_cents = ? ORDER BY id').all(cli.id, f, m);
          if (filasF.length !== 1) {
            problemaV3 = `se esperaba EXACTAMENTE UN pago de ${dineroV3(m)} con fecha almacenada ${f} y se encontraron ${filasF.length}`;
            break;
          }
          if (!filasF[0].applied) {
            problemaV3 = `el pago de ${dineroV3(m)} con fecha almacenada ${f} (#${filasF[0].id}) NO está aplicado: no es el registro fantasma del diagnóstico`;
            break;
          }
          plan.filas.push({ id: filasF[0].id, day_key: f, amount_cents: m });
        }
        if (problemaV3) {
          plan.estado = 'saltado';
          plan.razon = `${problemaV3}. No se tocó nada. Sus pagos más antiguos (fecha almacenada y monto): ${antiguosV3(cli.id)}`;
          continue;
        }
        const conteoV3 = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1').get(cli.id).n;
        const conteoEsperadoV3 = e.conteoHoja + e.fantasmas.length + plan.nPagosHoy;
        if (conteoV3 !== conteoEsperadoV3) {
          plan.estado = 'saltado';
          plan.razon = `su crédito trae ${conteoV3} pagos aplicados y el diagnóstico verificado esperaba ${conteoEsperadoV3} (hoja ${e.conteoHoja} + ${e.fantasmas.length} fantasma(s) + ${plan.nPagosHoy} de hoy): no cuadra y no se toca. Sus pagos más antiguos (fecha almacenada y monto): ${antiguosV3(cli.id)}`;
          continue;
        }
        plan.estado = 'listo';
      }
      const aplicadosV3 = [], saltadosV3 = [];
      let totalEliminadoV3 = 0, totalPagosV3 = 0;
      const porDiaV3 = new Map();
      db.tx(() => {
        const delPagoV3 = db.prepare('DELETE FROM payments WHERE id = ?');
        const posterioresDeV3 = db.prepare('SELECT id, saldo_antes_cents FROM payments WHERE client_id = ? AND id > ? AND saldo_antes_cents IS NOT NULL ORDER BY id');
        const updCadenaV3 = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
        for (const plan of planesV3) {
          const e = plan.entrada;
          if (plan.estado !== 'listo') { saltadosV3.push(`${e.nombre} — ${plan.razon}`); continue; }
          const cli = plan.cli;
          let sumaV3 = 0;
          const detallePagosV3 = [];
          const reparadosV3 = new Set();
          const filasOrdV3 = [...plan.filas].sort((a, b) => a.id - b.id);
          for (const row of filasOrdV3) {
            // Repara la cadena de «saldo de antes» de los pagos
            // posteriores que la traen (como en los fix anteriores):
            // su saldo de antes sube por lo eliminado que iba antes
            // de ellos, y sus cuotas de antes se recalculan del
            // saldo, con la fórmula de la propia app.
            for (const post of posterioresDeV3.all(cli.id, row.id)) {
              const nuevoAntesV3 = post.saldo_antes_cents + row.amount_cents;
              updCadenaV3.run(nuevoAntesV3, Math.round((nuevoAntesV3 / cli.cuota_cents) * 100) / 100, post.id);
              reparadosV3.add(post.id);
            }
            delPagoV3.run(row.id);
            sumaV3 += row.amount_cents;
            porDiaV3.set(row.day_key, (porDiaV3.get(row.day_key) || 0) + row.amount_cents);
            detallePagosV3.push(`${row.day_key}: ${dineroV3(row.amount_cents)} (#${row.id})`);
          }
          const cuotasV3 = Math.round((plan.objetivo / cli.cuota_cents) * 100) / 100;
          db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(plan.objetivo, cuotasV3, cli.id);
          // Verificación dentro de la misma transacción: el saldo y
          // el conteo de pagos deben quedar EXACTO como manda la
          // hoja; si no, se revierte todo.
          const cliDespuesV3 = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
          const conteoDespuesV3 = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1').get(cli.id).n;
          if (cliDespuesV3.saldo_cents !== plan.objetivo || conteoDespuesV3 !== e.conteoHoja + plan.nPagosHoy) {
            throw new Error(`verificación interna falló en ${e.nombre}: saldo ${dineroV3(cliDespuesV3.saldo_cents)} (objetivo ${dineroV3(plan.objetivo)}), conteo ${conteoDespuesV3} (esperado ${e.conteoHoja + plan.nPagosHoy})`);
          }
          totalEliminadoV3 += sumaV3; totalPagosV3 += filasOrdV3.length;
          const atrasoDespuesV3 = atrasoV3(cliDespuesV3, CORTE_MORA_V3);
          const atrasoTxtV3 = atrasoDespuesV3 > 0.01
            ? `${fmtPagosV3(atrasoDespuesV3)} pago(s) (${dineroV3(Math.round(atrasoDespuesV3 * cli.cuota_cents))} de atraso)`
            : (atrasoDespuesV3 < -0.01
              ? `0 pago(s) (al corriente; trae ${fmtPagosV3(-atrasoDespuesV3)} pago(s) adelantados)`
              : '0 pago(s) (al corriente)');
          const detalleCliV3 = `Fix dirigido v3 contra la hoja «Gestión de cobranza 18-12» (orden de Víctor, 2026-12-21: dejar el crédito como dice la hoja): se eliminaron ${filasOrdV3.length} pago(s) fantasma con fecha almacenada en 2025 (residuos de la importación original que la hoja no trae), por ${dineroV3(sumaV3)} (${detallePagosV3.join('; ')}), ya identificados en el veredicto de la v2. Al quitarlos el saldo SUBE de ${dineroV3(cli.saldo_cents)} a ${dineroV3(plan.objetivo)} (el de la hoja al 18/12${plan.pagosHoy ? `, menos ${dineroV3(plan.pagosHoy)} pagados hoy, que no se tocaron` : ''}) y su conteo de pagos queda en ${conteoDespuesV3} (el de la hoja${plan.nPagosHoy ? ` más ${plan.nPagosHoy} de hoy` : ''}).${reparadosV3.size ? ` Se reparó el «saldo de antes» de ${reparadosV3.size} pago(s) posteriores.` : ''} Su atraso al cierre de ayer queda en ${atrasoTxtV3}. No se tocó ningún otro pago suyo.`;
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidV3, 'victor', PID_V3, cli.id, 'Quitó pago fantasma contra la hoja', detalleCliV3);
          aplicadosV3.push(`${e.nombre}: ${filasOrdV3.length} pago(s) fantasma por ${dineroV3(sumaV3)} eliminados, saldo a ${dineroV3(plan.objetivo)}, conteo de pagos en ${conteoDespuesV3}, atraso al cierre de ayer en ${atrasoTxtV3}`);
        }
        const despuesV3 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_V3);
        const moraDespuesV3 = moraCarteraV3();
        const diasV3 = [...porDiaV3.entries()].sort().map(([f, m]) => `${f}: −${dineroV3(m)}`).join('; ');
        const fmtMoraV3 = (m) => `${dineroV3(m.moraSaldo)} (${(Math.round(m.pct * 10) / 10).toLocaleString('es-MX')}% · ${m.moraN} cliente(s))`;
        const detalleV3 = [
          'Orden de Víctor (2026-12-21): los tres clientes de la cartera 6 (Jorge Borvonio) quedan EXACTAMENTE como dice la hoja del empleador «Gestión de cobranza 18-12» («ponlos a como esta mi hoja»). Fix dirigido v3: se eliminan SOLO los pagos fantasma que la v2 ya identificó en producción en su veredicto (7 registros con fecha almacenada en 2025: 1 de Claudia, 1 de Tomasa y 5 de Fernando; residuos de la importación original que la hoja no trae), localizados puntualmente por (crédito, fecha almacenada, monto) — sin diff de multiconjuntos ni ventanas de fechas — con el saldo y las cuotas recalculados como hace la propia app al quitar un pago, sin tocar la cobranza de hoy ni ningún otro pago.',
          `Aplicados (${aplicadosV3.length} clientes, ${totalPagosV3} pagos, ${dineroV3(totalEliminadoV3)}): ${aplicadosV3.length ? aplicadosV3.join(' · ') : 'ninguno'}.`,
          saltadosV3.length ? `Saltados (${saltadosV3.length}): ${saltadosV3.join(' · ')}.` : 'Sin clientes saltados.',
          diasV3 ? `Recaudado que baja en Cortes de días anteriores: ${diasV3}.` : 'Ningún Corte anterior cambió.',
          `Cartera 6 antes: ${antesV3.n} créditos activos, ${dineroV3(antesV3.s)} de saldo. Después: ${despuesV3.n} créditos activos, ${dineroV3(despuesV3.s)} de saldo.`,
          `Mora de la cartera 6 (regla de la app, al cierre de ayer ${CORTE_MORA_V3}): antes ${fmtMoraV3(moraAntesV3)}; después ${fmtMoraV3(moraDespuesV3)}.`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni ningún registro con day_key 2026-12-21.',
        ].join(' ');
        asentarV3(aplicadosV3.length ? 'Quitó pagos fantasma de la cartera de Jorge contra la hoja (fix dirigido v3)' : 'No aplicó el fix dirigido v3 de pagos fantasma de la cartera de Jorge',
          detalleV3,
          `aplicado 2026-12-21: fix dirigido v3 de los sobrantes de la cartera 6 identificados por la v2; ${aplicadosV3.length} de 3 clientes ajustados a la hoja, ${totalPagosV3} pagos fantasma (fechas 2025) por ${dineroV3(totalEliminadoV3)} eliminados; saltados: ${saltadosV3.length}; cartera 6 queda con ${despuesV3.n} activos, ${dineroV3(despuesV3.s)} de saldo y mora de ${dineroV3(moraDespuesV3.moraSaldo)} (${moraDespuesV3.moraN} clientes)`);
        console.log(`[fix-sobrantes-jorge-v3] Aplicados ${aplicadosV3.length} de 3 (${totalPagosV3} pagos fantasma, ${dineroV3(totalEliminadoV3)}); saltados ${saltadosV3.length}. Cartera 6: ${despuesV3.n} activos, ${dineroV3(despuesV3.s)}; mora ${dineroV3(moraDespuesV3.moraSaldo)} (${moraDespuesV3.moraN} clientes).`);
      });
    } catch (e) {
      console.error('[fix-sobrantes-jorge-v3] Error al verificar/aplicar el fix dirigido:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_V3)) {
          db.tx(() => {
            asentarV3('No aplicó el fix dirigido v3 de pagos fantasma de la cartera de Jorge',
              `Motivo: error interno al verificar/aplicar el fix dirigido (${e && e.message}). La transacción se revirtió completa: no se eliminó ningún pago y la cartera 6 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-sobrantes-jorge-v3] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// Corrección única de fecha de desembolso — Maria Elena Hipolito
// Hernandez, cartera 1 (Jennifer Fonseca), cliente 512 (Víctor,
// 2026-12-21): su crédito de $6,000 (Diario, 25 pagos, cuota $330)
// se desembolsó el 17/12/2026, pero en la app quedó con fecha de
// desembolso 2026-12-16. Por ese día hábil de más, la app le cuenta
// 2 pagos programados al cierre de ayer (17 y 18/12) cuando solo
// iba 1 (el del 18/12, que SÍ pagó: $330 en efectivo), y le marca
// 1 pago de atraso con todo su saldo ($7,920) dentro de la mora de
// la cartera 1, cuando va AL CORRIENTE. Es el mismo caso ya
// corregido en la cartera 6 (Jorge Luria, Ivan Salinas y Martin
// Zamudio en fix_ajustes_jorge_20261221).
//
// CAMBIO ÚNICO: clients.fecha_desembolso de ESE crédito:
// 2026-12-16 → 2026-12-17, y la fecha de su renglón de desembolso
// si hay exactamente uno con la fecha anterior (como hace «Editar
// venta»; su day_key NO cambia). Nada más: ni pagos, ni saldo, ni
// otro cliente o cartera, y nada con day_key 2026-12-21 se toca.
// Su crédito anterior (12/11/2026, condonado) NO se toca.
//
// Estado verificado en vivo el 2026-12-21 (~15:30, lectura de su
// estado de cuenta): saldo $7,920, UN solo pago aplicado
// (2026-12-18, $330, efectivo).
//
// Guardias (con el atraso calculado con las MISMAS funciones de la
// app, src/util.js, al corte de ayer 2026-12-20, y con el saldo
// base, es decir, sumando de vuelta lo pagado hoy): crédito activo
// único de la cartera 1 con su nombre, monto $6,000 y cuota $330;
// tipo Diario; fecha de desembolso actual EXACTAMENTE 2026-12-16;
// saldo vivo == $7,920 − pagos de hoy; su historial aplicado antes
// de hoy es exactamente el pago verificado (2026-12-18, $330);
// atraso ANTES del ajuste == exactamente 1 pago; atraso DESPUÉS
// (con la fecha corregida) == 0. Si alguna guardia falla, NO se
// aplica y la razón exacta queda asentada. Dentro de la misma
// transacción se reverifica el resultado (fecha nueva puesta,
// atraso en 0, fuera de la lista de mora, saldo intacto) y si no
// cuadra se revierte todo.
//
// Aplique, salte o aborte, el veredicto completo (con la mora de la
// cartera 1 antes y después, según las funciones de la app) queda
// asentado en la bitácora de la cartera 1 en la misma transacción
// que la marca de idempotencia, porque los logs de Render no son
// accesibles. No se abre ni se cierra ninguna caja: la app está
// EN USO. Corre UNA sola vez (marca en config). SW a v64.
{
  const MARCA_FIX_ME = 'fix_fecha_maria_elena_20261221';
  const yaME = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_ME);
  if (!yaME) {
    const { atrasoPagos: atrasoME, enAtraso: enAtrasoME, tipoDe: tipoME } = require('./util');
    const PID_ME = 1, HOY_ME = '2026-12-21', CORTE_ME = '2026-12-20';
    const NOMBRE_ME = 'Maria Elena Hipolito Hernandez';
    const MONTO_ME = 600000, CUOTA_ME = 33000, SALDO_ME = 792000;
    const FECHA_VIEJA_ME = '2026-12-16', FECHA_NUEVA_ME = '2026-12-17';
    const PAGO_VERIFICADO_ME = { day_key: '2026-12-18', amount_cents: 33000 };
    const victorME = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidME = victorME ? victorME.id : null;
    const dineroME = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normME = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const fmtPagosME = (a) => String(Math.round((Number(a) || 0) * 100) / 100);
    const asentarME = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidME, 'victor', PID_ME, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_ME, marcaValor);
    };
    // Mora de la cartera 1 con las MISMAS funciones de la app
    // (src/util.js, como la calcula src/stats.js): saldo completo de
    // los clientes en atraso acumulado al cierre de ayer.
    const moraCarteraME = () => {
      const activos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').all(PID_ME);
      const saldoTotal = activos.reduce((s, c) => s + c.saldo_cents, 0);
      const enMora = activos.filter((c) => enAtrasoME(c, CORTE_ME));
      const moraSaldo = enMora.reduce((s, c) => s + c.saldo_cents, 0);
      return { n: activos.length, saldoTotal, moraSaldo, moraN: enMora.length, pct: saldoTotal > 0 ? (moraSaldo / saldoTotal) * 100 : 0 };
    };
    const fmtMoraME = (m) => `${dineroME(m.moraSaldo)} (${(Math.round(m.pct * 10) / 10).toLocaleString('es-MX')}% · ${m.moraN} cliente(s))`;
    try {
      const antesME = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_ME);
      const moraAntesME = moraCarteraME();
      const cajaME = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_ME);
      // ---------- Plan (guardias) ----------
      const planME = { estado: 'pendiente', razon: '', cli: null, pagosHoy: 0, desembolsoId: null, notaDesembolso: '' };
      {
        const filasME = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_ME)
          .filter((f) => normME(f.name) === normME(NOMBRE_ME) && f.cuota_cents === CUOTA_ME
            && (f.monto_otorgado_cents == null || f.monto_otorgado_cents === MONTO_ME));
        const activosME = filasME.filter((f) => !f.termino_day_key);
        if (!filasME.length) { planME.estado = 'saltado'; planME.razon = 'no se encontró en la cartera 1 ningún crédito con ese nombre, monto y cuota'; }
        else if (!activosME.length) { planME.estado = 'saltado'; planME.razon = `su crédito ya terminó (el ${filasME[0].termino_day_key}) y no se toca`; }
        else if (activosME.length > 1) { planME.estado = 'saltado'; planME.razon = `hay ${activosME.length} créditos activos que coinciden (nombre, monto y cuota) y no se toca ninguno por ambiguo`; }
        else {
          const cli = activosME[0];
          planME.cli = cli;
          if (tipoME(cli).key !== 'diario') { planME.estado = 'saltado'; planME.razon = `su tipo de crédito es «${tipoME(cli).key}» y no Diario: el diagnóstico verificado es de un crédito Diario y no se toca`; }
          else if (cli.fecha_desembolso !== FECHA_VIEJA_ME) {
            planME.estado = 'saltado';
            planME.razon = cli.fecha_desembolso === FECHA_NUEVA_ME
              ? `su fecha de desembolso ya es ${FECHA_NUEVA_ME} (la corregida): no hay nada que corregir`
              : `su fecha de desembolso en la app es ${cli.fecha_desembolso} y no ${FECHA_VIEJA_ME} (la verificada): no es el caso verificado y no se toca`;
          } else {
            planME.pagosHoy = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND day_key = ? AND applied = 1').get(cli.id, HOY_ME).s;
            const esperadoME = SALDO_ME - planME.pagosHoy;
            if (cli.saldo_cents !== esperadoME) {
              planME.estado = 'saltado';
              planME.razon = `su saldo vivo es ${dineroME(cli.saldo_cents)} y no ${dineroME(esperadoME)} (saldo verificado ${dineroME(SALDO_ME)} menos pagos de hoy ${dineroME(planME.pagosHoy)}): algo cambió después de la verificación`;
            } else {
              const previosME = db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key < ? ORDER BY day_key, id').all(cli.id, HOY_ME);
              if (previosME.length !== 1 || previosME[0].day_key !== PAGO_VERIFICADO_ME.day_key || previosME[0].amount_cents !== PAGO_VERIFICADO_ME.amount_cents) {
                planME.estado = 'saltado';
                planME.razon = `su historial aplicado antes de hoy es ${previosME.length ? previosME.map((p) => `${p.day_key}: ${dineroME(p.amount_cents)}`).join('; ') : 'ningún pago'} y el verificado es un solo pago (${PAGO_VERIFICADO_ME.day_key}: ${dineroME(PAGO_VERIFICADO_ME.amount_cents)}): no cuadra y no se toca`;
              } else {
                const saldoBaseME = cli.saldo_cents + planME.pagosHoy;
                const atrasoAntesME = atrasoME({ ...cli, saldo_cents: saldoBaseME }, CORTE_ME);
                if (Math.abs(atrasoAntesME - 1) > 0.01) {
                  planME.estado = 'saltado';
                  planME.razon = `su atraso calculado antes del ajuste es ${fmtPagosME(atrasoAntesME)} pago(s) (fecha de desembolso en la app: ${cli.fecha_desembolso}) y no exactamente 1: no es el caso verificado y no se toca`;
                } else {
                  const atrasoDespuesME = atrasoME({ ...cli, saldo_cents: saldoBaseME, fecha_desembolso: FECHA_NUEVA_ME }, CORTE_ME);
                  if (Math.abs(atrasoDespuesME) > 0.01) {
                    planME.estado = 'saltado';
                    planME.razon = `con la fecha corregida (${FECHA_NUEVA_ME}) su atraso quedaría en ${fmtPagosME(atrasoDespuesME)} pago(s) y no en 0: no cuadra y no se toca`;
                  } else {
                    // Renglón de desembolso que trae la fecha vieja (para
                    // sincronizar su fecha_desembolso como hace «Editar
                    // venta»; su day_key no cambia).
                    const disbME = db.prepare('SELECT * FROM disbursements WHERE client_id = ? ORDER BY id').all(cli.id);
                    const coincidenME = disbME.filter((d) => d.fecha_desembolso === FECHA_VIEJA_ME);
                    if (coincidenME.length === 1) planME.desembolsoId = coincidenME[0].id;
                    else if (coincidenME.length === 0) planME.notaDesembolso = 'sin renglón de desembolso con la fecha anterior (no se tocó la tabla de desembolsos)';
                    else planME.notaDesembolso = `hay ${coincidenME.length} renglones de desembolso con la fecha anterior y no se tocó ninguno por ambiguo`;
                    planME.estado = 'listo';
                  }
                }
              }
            }
          }
        }
      }
      // ---------- Aplicación (una sola transacción) ----------
      let aplicadoME = false;
      let moraDespuesME = moraAntesME;
      let despuesME = antesME;
      db.tx(() => {
        if (planME.estado === 'listo') {
          const cli = planME.cli;
          const saldoBaseME = cli.saldo_cents + planME.pagosHoy;
          db.prepare('UPDATE clients SET fecha_desembolso = ? WHERE id = ?').run(FECHA_NUEVA_ME, cli.id);
          if (planME.desembolsoId) db.prepare('UPDATE disbursements SET fecha_desembolso = ? WHERE id = ?').run(FECHA_NUEVA_ME, planME.desembolsoId);
          // Reverificación dentro de la misma transacción: fecha
          // nueva puesta, saldo intacto y atraso en 0 al cierre de
          // ayer (fuera de la lista de mora); si no, se revierte.
          const cliNuevoME = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
          const atrasoFinalME = atrasoME({ ...cliNuevoME, saldo_cents: saldoBaseME }, CORTE_ME);
          if (cliNuevoME.fecha_desembolso !== FECHA_NUEVA_ME || cliNuevoME.saldo_cents !== cli.saldo_cents
            || Math.abs(atrasoFinalME) > 0.01 || enAtrasoME({ ...cliNuevoME, saldo_cents: saldoBaseME }, CORTE_ME)) {
            throw new Error(`verificación interna falló en ${NOMBRE_ME}: fecha ${cliNuevoME.fecha_desembolso}, saldo ${dineroME(cliNuevoME.saldo_cents)}, atraso ${fmtPagosME(atrasoFinalME)}`);
          }
          const detalleCliME = `Corrección de fecha de desembolso (orden de Víctor, 2026-12-21): en la app traía ${FECHA_VIEJA_ME} y el desembolso real fue el ${FECHA_NUEVA_ME}; con la fecha anterior la app le contaba 1 pago de atraso (${dineroME(CUOTA_ME)}) y su saldo completo (${dineroME(SALDO_ME)}) entraba en la mora, y con la corregida queda AL CORRIENTE (con desembolso ${FECHA_NUEVA_ME} el único pago programado al cierre de ayer ${CORTE_ME} es el del 2026-12-18, que ya pagó: ${dineroME(PAGO_VERIFICADO_ME.amount_cents)}). Se ajustó SOLO la fecha de desembolso del crédito${planME.desembolsoId ? ' y la de su renglón de desembolso (su day_key no cambió)' : ''}${planME.notaDesembolso ? `; ${planME.notaDesembolso}` : ''}. No se tocó ningún pago ni su saldo (${dineroME(SALDO_ME)}${planME.pagosHoy ? `, menos ${dineroME(planME.pagosHoy)} pagados hoy` : ''}). Su crédito anterior (12/11/2026, condonado) no se tocó.`;
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidME, 'victor', PID_ME, cli.id, 'Corrigió fecha de desembolso', detalleCliME);
          aplicadoME = true;
        }
        despuesME = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_ME);
        moraDespuesME = moraCarteraME();
        const detalleME = [
          `Orden de Víctor (2026-12-21): corrección única en la cartera 1 (Jennifer Fonseca) — el crédito de Maria Elena Hipolito Hernandez ($6,000, Diario, cuota ${dineroME(CUOTA_ME)}) se desembolsó el ${FECHA_NUEVA_ME} y en la app traía fecha ${FECHA_VIEJA_ME}; por ese día de más la app le marcaba 1 pago de atraso y su saldo completo (${dineroME(SALDO_ME)}) entraba en la mora, cuando pagó su primer pago el 2026-12-18 y va al corriente. Se corrige SOLO su fecha de desembolso: ${FECHA_VIEJA_ME} → ${FECHA_NUEVA_ME}.`,
          aplicadoME
            ? `Aplicado: ${NOMBRE_ME}: fecha de desembolso ${FECHA_VIEJA_ME} → ${FECHA_NUEVA_ME} (queda al corriente y fuera de la lista de mora; saldo sin cambio en ${dineroME(SALDO_ME)}${planME.pagosHoy ? `, menos ${dineroME(planME.pagosHoy)} pagados hoy, que no se tocaron` : ''}).`
            : `No aplicado: ${NOMBRE_ME} — ${planME.razon}.`,
          `Cartera 1 antes: ${antesME.n} créditos activos, ${dineroME(antesME.s)} de saldo. Después: ${despuesME.n} créditos activos, ${dineroME(despuesME.s)} de saldo.`,
          `Mora de la cartera 1 (regla de la app, al cierre de ayer ${CORTE_ME}): antes ${fmtMoraME(moraAntesME)}; después ${fmtMoraME(moraDespuesME)}.`,
          `Caja de la cartera 1 al aplicar: ${cajaME ? `abierta con día ${cajaME.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó su crédito anterior (condonado), ni ningún pago, ni a ningún otro cliente, ni otra cartera, ni ningún registro con day_key 2026-12-21.',
        ].join(' ');
        asentarME(aplicadoME ? 'Corrigió la fecha de desembolso de Maria Elena Hipolito Hernandez' : 'No aplicó la corrección de fecha de Maria Elena Hipolito Hernandez',
          detalleME,
          aplicadoME
            ? `aplicado 2026-12-21: fecha de desembolso de Maria Elena Hipolito Hernandez (cartera 1) ${FECHA_VIEJA_ME} → ${FECHA_NUEVA_ME}; queda al corriente; cartera 1 queda con ${despuesME.n} activos, ${dineroME(despuesME.s)} de saldo y mora de ${dineroME(moraDespuesME.moraSaldo)} (${moraDespuesME.moraN} clientes)`
            : `no aplicado 2026-12-21: ${planME.razon}; cartera 1 queda con ${despuesME.n} activos, ${dineroME(despuesME.s)} de saldo y mora de ${dineroME(moraDespuesME.moraSaldo)} (${moraDespuesME.moraN} clientes)`);
        console.log(`[fix-fecha-maria-elena] ${aplicadoME ? 'Aplicado' : 'No aplicado'}: fecha ${FECHA_VIEJA_ME} → ${FECHA_NUEVA_ME}. Cartera 1: ${despuesME.n} activos, ${dineroME(despuesME.s)}; mora ${dineroME(moraDespuesME.moraSaldo)} (${moraDespuesME.moraN} clientes).`);
      });
    } catch (e) {
      console.error('[fix-fecha-maria-elena] Error al verificar/aplicar la corrección:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_ME)) {
          db.tx(() => {
            asentarME('No aplicó la corrección de fecha de Maria Elena Hipolito Hernandez',
              `Motivo: error interno al verificar/aplicar la corrección (${e && e.message}). La transacción se revirtió completa: no se cambió ninguna fecha y la cartera 1 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-fecha-maria-elena] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-21 — Sheila Iracema Martinez Reyes (cartera 5,
// Mayra Isabel; cliente 62): la app trae DOS pagos de $165.00 el
// 2026-12-03 (#3507 y #3508, ambos en efectivo a las 5:20 p.m.) y
// fue UN solo pago. Orden de Víctor (2026-12-21): «tiene doble pago
// en la app el día 3, pero solo es uno, quítalo por favor, sólo
// deja uno para que resten 4 pagos al día de hoy; hoy abonó 495,
// así que resta un pago» y «con los 3 pagos que dio el día de hoy
// quedaría uno nada más».
//
// Estado verificado en vivo el 2026-12-21 (~17:53, lectura de su
// estado de cuenta): Diario 25 pagos, monto $3,000.00, cuota
// $165.00, total $4,125.00, desembolso 2026-11-19; 23 registros
// aplicados que suman $4,125.00 (22 de $165.00 y el de hoy,
// 2026-12-21, #6543, de $495.00 = 3 cuotas); saldo $0.00 y crédito
// terminado hoy SOLO por el duplicado: sin él lleva 24 de 25
// cuotas y le resta UNA ($165.00), como dice Víctor.
//
// CAMBIO ÚNICO: se elimina SOLO el segundo registro del 2026-12-03
// (#3508; se conserva el #3507), se repara la cadena de
// saldo_antes_cents/cuotas_antes de sus pagos posteriores (la misma
// mecánica de «quitar pago» de la app y de los fixes anteriores) y
// la clienta queda con saldo $165.00, 1 pago restante y SIN
// terminar (se le quita el término de hoy). El pago de hoy (#6543,
// $495.00) NO se toca. El Corte del 2026-12-03 de la cartera 5 baja
// $165.00: ese día quedó inflado por el duplicado.
//
// Guardias (estado EXACTO verificado): cliente 62 de la cartera 5
// con su nombre, cuota $165.00, saldo $0.00 y término el
// 2026-12-21; #3507 y #3508 existen, son suyos, del 2026-12-03, de
// $165.00 y aplicados, y ese día tiene exactamente 2 pagos
// aplicados; su historial aplicado completo son 23 registros que
// suman $4,125.00; el pago de hoy #6543 es de $495.00 y está
// aplicado. Si alguna guardia falla, NO se aplica y la razón
// exacta queda asentada. Dentro de la misma transacción se
// reverifica el resultado (saldo $165.00, 1 restante, sin término,
// 22 registros que suman $3,960.00, un solo pago el 2026-12-03,
// #3507 intacto, #3508 eliminado, #6543 intacto) y si no cuadra se
// revierte todo. El veredicto queda en la bitácora de la cartera 5
// en la misma transacción que la marca, porque los logs de Render
// no son accesibles. No se abre ni se cierra ninguna caja. Corre
// UNA sola vez (marca en config). SW a v65.
{
  const MARCA_FIX_SH = 'fix_duplicado_sheila_20261221';
  const yaSH = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_SH);
  if (!yaSH) {
    const PID_SH = 5, CLI_SH = 62, HOY_SH = '2026-12-21', DIA_SH = '2026-12-03';
    const NOMBRE_SH = 'Sheila Iracema Martinez Reyes';
    const CUOTA_SH = 16500, TOTAL_SH = 412500;
    const P1_SH = 3507, P2_SH = 3508, PAGO_HOY_SH = 6543, MONTO_HOY_SH = 49500;
    const victorSH = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidSH = victorSH ? victorSH.id : null;
    const dineroSH = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normSH = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const asentarSH = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidSH, 'victor', PID_SH, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_SH, marcaValor);
    };
    try {
      const antesSH = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_SH);
      const cajaSH = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_SH);
      // ---------- Plan (guardias) ----------
      const planSH = { estado: 'pendiente', razon: '' };
      {
        const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(CLI_SH);
        if (!cli) { planSH.estado = 'saltado'; planSH.razon = `no existe el cliente ${CLI_SH}`; }
        else if (cli.portfolio_id !== PID_SH) { planSH.estado = 'saltado'; planSH.razon = `el cliente ${CLI_SH} está en la cartera ${cli.portfolio_id} y no en la 5: no es el caso verificado`; }
        else if (normSH(cli.name) !== normSH(NOMBRE_SH)) { planSH.estado = 'saltado'; planSH.razon = `el cliente ${CLI_SH} se llama «${cli.name}» y no «${NOMBRE_SH}»: no es el caso verificado`; }
        else if (cli.cuota_cents !== CUOTA_SH) { planSH.estado = 'saltado'; planSH.razon = `su cuota es ${dineroSH(cli.cuota_cents)} y no ${dineroSH(CUOTA_SH)}: no es el caso verificado`; }
        else if (cli.saldo_cents !== 0 || cli.termino_day_key !== HOY_SH) { planSH.estado = 'saltado'; planSH.razon = `su saldo vivo es ${dineroSH(cli.saldo_cents)} y su término «${cli.termino_day_key || 'sin término'}», y el verificado es saldo $0.00 con término el ${HOY_SH}: algo cambió después de la verificación`; }
        else {
          const p1 = db.prepare('SELECT * FROM payments WHERE id = ?').get(P1_SH);
          const p2 = db.prepare('SELECT * FROM payments WHERE id = ?').get(P2_SH);
          const ph = db.prepare('SELECT * FROM payments WHERE id = ?').get(PAGO_HOY_SH);
          const tot = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(CLI_SH);
          const delDia = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(CLI_SH, DIA_SH);
          const okPago = (p) => p && p.client_id === CLI_SH && p.day_key === DIA_SH && p.amount_cents === CUOTA_SH && p.applied === 1;
          if (!okPago(p1) || !okPago(p2)) { planSH.estado = 'saltado'; planSH.razon = `los pagos #${P1_SH} y #${P2_SH} no coinciden con lo verificado (dos pagos suyos de ${dineroSH(CUOTA_SH)} del ${DIA_SH}, aplicados): no se toca nada`; }
          else if (delDia.n !== 2) { planSH.estado = 'saltado'; planSH.razon = `el ${DIA_SH} tiene ${delDia.n} pago(s) aplicados y no exactamente 2: no es el caso verificado`; }
          else if (tot.n !== 23 || tot.s !== TOTAL_SH) { planSH.estado = 'saltado'; planSH.razon = `su historial aplicado son ${tot.n} registros que suman ${dineroSH(tot.s)} y el verificado son 23 que suman ${dineroSH(TOTAL_SH)}: algo cambió después de la verificación`; }
          else if (!ph || ph.client_id !== CLI_SH || ph.day_key !== HOY_SH || ph.amount_cents !== MONTO_HOY_SH || ph.applied !== 1) { planSH.estado = 'saltado'; planSH.razon = `el pago de hoy #${PAGO_HOY_SH} no coincide con lo verificado (${dineroSH(MONTO_HOY_SH)} del ${HOY_SH}, aplicado): no se toca nada`; }
          else planSH.estado = 'listo';
        }
      }
      // ---------- Aplicación (una sola transacción) ----------
      let aplicadoSH = false;
      let despuesSH = antesSH;
      let reparadosSH = 0;
      db.tx(() => {
        if (planSH.estado === 'listo') {
          const posteriores = db.prepare('SELECT id, saldo_antes_cents FROM payments WHERE client_id = ? AND id > ? AND saldo_antes_cents IS NOT NULL ORDER BY id').all(CLI_SH, P2_SH);
          const updCadena = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
          for (const post of posteriores) {
            const nuevoAntes = post.saldo_antes_cents + CUOTA_SH;
            updCadena.run(nuevoAntes, Math.round((nuevoAntes / CUOTA_SH) * 100) / 100, post.id);
            reparadosSH += 1;
          }
          db.prepare('DELETE FROM payments WHERE id = ?').run(P2_SH);
          db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = NULL, termino_motivo = NULL WHERE id = ?')
            .run(CUOTA_SH, 1, CLI_SH);
          // Reverificación dentro de la misma transacción.
          const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(CLI_SH);
          const totN = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(CLI_SH);
          const diaN = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(CLI_SH, DIA_SH);
          const p1N = db.prepare('SELECT * FROM payments WHERE id = ?').get(P1_SH);
          const p2N = db.prepare('SELECT * FROM payments WHERE id = ?').get(P2_SH);
          const phN = db.prepare('SELECT * FROM payments WHERE id = ?').get(PAGO_HOY_SH);
          if (!(cliN.saldo_cents === CUOTA_SH && Number(cliN.cuotas_restantes) === 1 && !cliN.termino_day_key
            && totN.n === 22 && totN.s === TOTAL_SH - CUOTA_SH && diaN.n === 1
            && p1N && p1N.amount_cents === CUOTA_SH && !p2N
            && phN && phN.amount_cents === MONTO_HOY_SH && phN.applied === 1)) {
            throw new Error(`verificación interna falló en ${NOMBRE_SH}: saldo ${dineroSH(cliN.saldo_cents)}, restantes ${cliN.cuotas_restantes}, término «${cliN.termino_day_key || 'sin término'}», historial ${totN.n} registros/${dineroSH(totN.s)}, pagos del ${DIA_SH}: ${diaN.n}`);
          }
          const detalleCliSH = `Corrección por pago duplicado (orden de Víctor, 2026-12-21): el ${DIA_SH} traía DOS pagos de ${dineroSH(CUOTA_SH)} (#${P1_SH} y #${P2_SH}, misma hora) y fue UNO solo; se eliminó el segundo (#${P2_SH}) y se conservó el #${P1_SH}. Con el duplicado la app la daba por terminada hoy (saldo $0.00, 25/25); sin él lleva 24 de 25 cuotas: su saldo queda en ${dineroSH(CUOTA_SH)} y le resta 1 pago. Su pago de hoy (#${PAGO_HOY_SH}, ${dineroSH(MONTO_HOY_SH)} = 3 cuotas) no se tocó.${reparadosSH ? ` Se reparó el «saldo de antes» de ${reparadosSH} pago(s) posteriores.` : ''} El Corte del ${DIA_SH} de esta cartera baja ${dineroSH(CUOTA_SH)} (ese día quedó inflado por el duplicado). No se tocó ningún otro pago suyo.`;
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidSH, 'victor', PID_SH, CLI_SH, 'Quitó pago duplicado', detalleCliSH);
          aplicadoSH = true;
        }
        despuesSH = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_SH);
        const detalleSH = [
          `Orden de Víctor (2026-12-21): Sheila Iracema Martinez Reyes (cartera 5, Mayra Isabel; cliente ${CLI_SH}, Diario 25 pagos, cuota ${dineroSH(CUOTA_SH)}, total ${dineroSH(TOTAL_SH)}) traía doble pago el ${DIA_SH} (#${P1_SH} y #${P2_SH}, ${dineroSH(CUOTA_SH)} cada uno) y fue uno solo; se elimina el segundo y se le deja uno, para que con su abono de hoy (${dineroSH(MONTO_HOY_SH)}, 3 cuotas) le reste 1 pago.`,
          aplicadoSH
            ? `Aplicado: se eliminó el pago #${P2_SH} del ${DIA_SH}; queda solo el #${P1_SH}. Su saldo queda en ${dineroSH(CUOTA_SH)}, le resta 1 pago (24/25) y su crédito vuelve a estar activo (se le quitó el término de hoy, que alcanzó solo por el duplicado). El pago de hoy #${PAGO_HOY_SH} (${dineroSH(MONTO_HOY_SH)}) no se tocó.`
            : `No aplicado: ${NOMBRE_SH} — ${planSH.razon}.`,
          `Cartera 5 antes: ${antesSH.n} créditos activos, ${dineroSH(antesSH.s)} de saldo. Después: ${despuesSH.n} créditos activos, ${dineroSH(despuesSH.s)} de saldo.`,
          `Caja de la cartera 5 al aplicar: ${cajaSH ? `abierta con día ${cajaSH.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          `El Corte del ${DIA_SH} de la cartera 5 baja ${dineroSH(CUOTA_SH)} por el duplicado eliminado. No se tocó a ningún otro cliente ni otra cartera.`,
        ].join(' ');
        asentarSH(aplicadoSH ? 'Quitó el pago duplicado de Sheila Iracema Martinez Reyes' : 'No aplicó quitar el pago duplicado de Sheila Iracema Martinez Reyes',
          detalleSH,
          aplicadoSH
            ? `aplicado 2026-12-21: eliminado el pago duplicado #${P2_SH} del ${DIA_SH} (${dineroSH(CUOTA_SH)}) de Sheila Iracema Martinez Reyes (cliente ${CLI_SH}, cartera 5); queda un solo pago ese día, saldo ${dineroSH(CUOTA_SH)}, resta 1 pago (24/25), crédito activo; cartera 5 queda con ${despuesSH.n} activos y ${dineroSH(despuesSH.s)} de saldo`
            : `no aplicado 2026-12-21: ${planSH.razon}; cartera 5 queda con ${despuesSH.n} activos y ${dineroSH(despuesSH.s)} de saldo`);
        console.log(`[fix-duplicado-sheila] ${aplicadoSH ? 'Aplicado' : 'No aplicado'}: pago #${P2_SH} del ${DIA_SH}. Cartera 5: ${despuesSH.n} activos, ${dineroSH(despuesSH.s)}.`);
      });
    } catch (e) {
      console.error('[fix-duplicado-sheila] Error al verificar/aplicar la corrección:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_SH)) {
          db.tx(() => {
            asentarSH('No aplicó quitar el pago duplicado de Sheila Iracema Martinez Reyes',
              `Motivo: error interno al verificar/aplicar la corrección (${e && e.message}). La transacción se revirtió completa: no se eliminó ningún pago y la cartera 5 sigue como estaba.`,
              `no aplicado 2026-12-21: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-duplicado-sheila] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-24 — Cartera 3 (Virginia Sanchez): los pagos de
// NUEVE clientas quedan EXACTAMENTE como trae el grid del empleador
// (hoja de Excel, corte 2026-12-24), cada uno con la fecha del
// propio grid (orden de Víctor, 2026-12-24: «ponlos con las fechas
// del dato de excel donde falten»). Al capturar hoy por la pantalla
// entraron dos pagos con la fecha de hoy que NO iban ahí (Yahaira
// $550 y Nayeli $165, day_key 2026-12-24): se retiran y cada pago
// queda en su fecha real del grid. Operaciones por clienta (estado
// verificado en vivo el 2026-12-24 contra su estado de cuenta y el
// grid):
//
//  1. Yahaira Acosta Rasgado (151, saldo $275.00): se BORRA su pago
//     de $550 del 2026-12-24 (captura errónea de hoy), se INSERTA
//     su pago faltante de $275 del 2026-11-23 y se EDITA su pago
//     del 2026-12-23 de $275 a $550 (el grid trae $550 ese día).
//     Saldo final: $275.00 (no cambia).
//  2. Nayeli Hernandez Martinez (153, saldo $165.00): se BORRA su
//     pago de $165 del 2026-12-24 (captura errónea de hoy) y se
//     INSERTA su pago faltante de $165 del 2026-12-23. Saldo
//     final: $165.00 (no cambia).
//  3. Victoria Fernandez Gonzalez (157, saldo $1,925.00): se
//     INSERTA su pago faltante de $770 del 2026-12-08. Su marca
//     «Cubierto por adelanto» de ese día NO se toca (vive en la
//     tabla de adelantos y no es dinero) y tampoco su pago del
//     2026-12-18. Saldo final: $1,155.00.
//  4. Dulce Maria Loya Alvarado (168, saldo $2,670.00): se INSERTA
//     su pago faltante de $330 del 2026-12-22. Saldo final:
//     $2,340.00.
//  5. Guadalupe Lopez Martinez (170, saldo $2,475.00): se EDITA su
//     pago del 2026-12-23 de $275 a $550. Saldo final: $2,200.00.
//  6. Maricela Coronado Hernandez (437, saldo $3,850.00): se EDITA
//     su pago del 2026-12-23 de $275 a $550. Saldo final: $3,575.00.
//  7. Felicitas Chiguil Bustamante (522, saldo $3,630.00): se EDITA
//     su pago del 2026-12-23 de $165 a $330. Saldo final: $3,465.00.
//  8. Felipa Gonzalez Linares (531, saldo $3,630.00): se EDITA su
//     pago del 2026-12-23 de $165 a $330. Saldo final: $3,465.00.
//  9. Beatriz Francisco Hernandez (529, saldo $3,630.00): se EDITA
//     su pago del 2026-12-23 de $165 a $330. Saldo final: $3,465.00.
//
// Mecánica (la de los fixes anteriores): UNA sola transacción y,
// dentro de ella, un punto de guardado (SAVEPOINT) por clienta: si
// la verificación final de una clienta no cuadra, se revierte SOLO
// esa clienta y el motivo exacto queda asentado; las demás siguen.
// Los pagos insertados van directos con la convención del fix de
// Jorge (applied=1, metodo='efectivo', sin saldo de antes) y se
// quita la marca «No dio pago» del día insertado si la hubiera (la
// marca de adelanto de Victoria NO es de esa tabla y no se toca).
// Las ediciones reemplazan el monto como «Editar pago» (nunca
// suman) y ajustan el desglose efectivo/transferencia con la regla
// del fix de Jennifer v2 (se ajusta la parte que trae el monto
// completo; si el desglose no cuadra, no se toca). Al final de
// cada clienta tocada se RECALCULA su cadena de
// saldo_antes_cents/cuotas_antes en orden cronológico (day_key,
// id) —como hizo el fix de Karina con la suya— solo en los
// renglones que ya traen cadena (los del historial importado
// quedan en NULL, como siempre) y se verifica que la cadena
// cierre exacto en el saldo final esperado.
//
// Guardias por clienta (si una falla, esa clienta NO se toca y el
// motivo exacto queda en el veredicto): el renglón es el cliente
// indicado, de la cartera 3, con su nombre (se tolera una errata
// de captura de hasta 2 letras en el nombre asentado: en la app
// Felicitas quedó como «Chiguel»), crédito activo (sin término) y
// saldo vivo EXACTAMENTE el verificado; los pagos ancla existen
// tal cual (para borrar: un solo pago aplicado con esa fecha y
// monto; para editar: un solo pago aplicado ese día, por el monto
// original y con desglose que cuadre; para insertar: ningún pago
// con dinero aplicado en esa fecha); y su cadena de «saldo de
// antes» actual es continua (cada saldo de antes cuadra con el
// saldo inicial menos los pagos anteriores, y el cierre cuadra
// con su saldo vivo): si trae una discontinuidad (p. ej. una
// condonación intermedia), la cadena no se puede recalcular
// segura y no se toca.
//
// NO se toca a ningún otro cliente (en especial NO a Jose Luis
// Marquez Martinez ni a Jorge Castañeda Lopez, cuyos saldos quedan
// como están por orden de Víctor), ni cajas, ni movimientos, ni
// desembolsos, ni condonaciones, ni marcas de adelanto. No se abre
// ni se cierra ninguna caja: la app está EN USO. El veredicto
// completo (por clienta, con razones, y los totales de la cartera
// antes y después) queda asentado en la bitácora de la cartera 3
// en la misma transacción que la marca de idempotencia, porque
// los logs de Render no son accesibles. Corre UNA sola vez
// (marca en config). SW a v68.
{
  const MARCA_FIX_VG = 'fix_pagos_virginia_20261224';
  const yaVG = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_VG);
  if (!yaVG) {
    const PID_VG = 3;
    const CASOS_VG = [
      { id: 151, nombre: 'Yahaira Acosta Rasgado', saldoActual: 27500, saldoFinal: 27500,
        ops: [
          { tipo: 'borrar', day_key: '2026-12-24', monto: 55000 },
          { tipo: 'insertar', day_key: '2026-11-23', monto: 27500 },
          { tipo: 'editar', day_key: '2026-12-23', montoAntes: 27500, montoDespues: 55000 },
        ] },
      { id: 153, nombre: 'Nayeli Hernandez Martinez', saldoActual: 16500, saldoFinal: 16500,
        ops: [
          { tipo: 'borrar', day_key: '2026-12-24', monto: 16500 },
          { tipo: 'insertar', day_key: '2026-12-23', monto: 16500 },
        ] },
      { id: 157, nombre: 'Victoria Fernandez Gonzalez', saldoActual: 192500, saldoFinal: 115500,
        ops: [
          { tipo: 'insertar', day_key: '2026-12-08', monto: 77000 },
        ] },
      { id: 168, nombre: 'Dulce Maria Loya Alvarado', saldoActual: 267000, saldoFinal: 234000,
        ops: [
          { tipo: 'insertar', day_key: '2026-12-22', monto: 33000 },
        ] },
      { id: 170, nombre: 'Guadalupe Lopez Martinez', saldoActual: 247500, saldoFinal: 220000,
        ops: [
          { tipo: 'editar', day_key: '2026-12-23', montoAntes: 27500, montoDespues: 55000 },
        ] },
      { id: 437, nombre: 'Maricela Coronado Hernandez', saldoActual: 385000, saldoFinal: 357500,
        ops: [
          { tipo: 'editar', day_key: '2026-12-23', montoAntes: 27500, montoDespues: 55000 },
        ] },
      { id: 522, nombre: 'Felicitas Chiguil Bustamante', saldoActual: 363000, saldoFinal: 346500,
        ops: [
          { tipo: 'editar', day_key: '2026-12-23', montoAntes: 16500, montoDespues: 33000 },
        ] },
      { id: 531, nombre: 'Felipa Gonzalez Linares', saldoActual: 363000, saldoFinal: 346500,
        ops: [
          { tipo: 'editar', day_key: '2026-12-23', montoAntes: 16500, montoDespues: 33000 },
        ] },
      { id: 529, nombre: 'Beatriz Francisco Hernandez', saldoActual: 363000, saldoFinal: 346500,
        ops: [
          { tipo: 'editar', day_key: '2026-12-23', montoAntes: 16500, montoDespues: 33000 },
        ] },
    ];
    const victorVG = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidVG = victorVG ? victorVG.id : null;
    const dineroVG = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normVG = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    // Distancia de Levenshtein, solo para tolerar una errata de
    // captura en el nombre asentado en la app (caso «Chiguel»).
    const distVG = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const asentarVG = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidVG, 'victor', PID_VG, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_VG, marcaValor);
    };
    // Camina los pagos aplicados del cliente en orden cronológico
    // (day_key, id) y devuelve, por pago, el «saldo de antes» que
    // le corresponde si la cadena es solo de pagos, anclada en
    // (saldoFinal + suma de pagos). Sirve para verificar la cadena
    // actual y para recalcularla después del ajuste.
    const cadenaVG = (cliId, saldoFinal) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      const suma = rows.reduce((s, p) => s + p.amount_cents, 0);
      let corre = saldoFinal + suma;
      const esperado = new Map();
      for (const p of rows) { esperado.set(p.id, corre); corre -= p.amount_cents; }
      return { rows, esperado, cierra: corre };
    };
    const descOpVG = (op) => op.tipo === 'borrar'
      ? `se eliminó su pago de ${dineroVG(op.monto)} del ${op.day_key} (captura errónea de hoy)`
      : op.tipo === 'insertar'
        ? `se registró su pago faltante de ${dineroVG(op.monto)} con fecha ${op.day_key} (la del grid)`
        : `su pago del ${op.day_key} se editó de ${dineroVG(op.montoAntes)} a ${dineroVG(op.montoDespues)} (el monto se reemplaza, como «Editar pago»)`;
    try {
      const antesVG = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_VG);
      const cajaVG = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_VG);
      const aplicadosVG = [], saltadosVG = [];
      const porDiaVG = new Map();
      db.tx(() => {
        const insPagoVG = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')");
        const delMarcaVG = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'");
        const updCadenaVG = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
        for (const caso of CASOS_VG) {
          // ---------- Guardias (estado vivo, ya en la transacción) ----------
          let razonVG = '';
          let planVG = null;
          const cliVG = db.prepare('SELECT * FROM clients WHERE id = ?').get(caso.id);
          if (!cliVG) razonVG = `no existe el cliente ${caso.id}`;
          else if (cliVG.portfolio_id !== PID_VG) razonVG = `el cliente ${caso.id} está en la cartera ${cliVG.portfolio_id} y no en la 3: no es el caso verificado`;
          else if (!(normVG(cliVG.name) === normVG(caso.nombre) || distVG(normVG(cliVG.name), normVG(caso.nombre)) <= 2)) razonVG = `el cliente ${caso.id} se llama «${cliVG.name}» y no «${caso.nombre}»: no es el caso verificado`;
          else if (cliVG.termino_day_key) razonVG = `su crédito ya terminó (el ${cliVG.termino_day_key}) y no se toca`;
          else if (cliVG.saldo_cents !== caso.saldoActual) razonVG = `su saldo vivo es ${dineroVG(cliVG.saldo_cents)} y no ${dineroVG(caso.saldoActual)} (el verificado): algo cambió después de la verificación`;
          else {
            planVG = { anclas: [] };
            for (const op of caso.ops) {
              if (op.tipo === 'borrar') {
                const filas = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? ORDER BY id').all(cliVG.id, op.day_key, op.monto);
                if (filas.length !== 1) { razonVG = `sus pagos aplicados de ${dineroVG(op.monto)} del ${op.day_key} son ${filas.length} y el caso verificado es exactamente uno: no se toca`; break; }
                planVG.anclas.push({ op, pago: filas[0] });
              } else if (op.tipo === 'editar') {
                const filas = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? ORDER BY id').all(cliVG.id, op.day_key);
                if (filas.length !== 1 || filas[0].amount_cents !== op.montoAntes) {
                  razonVG = `su(s) pago(s) aplicado(s) del ${op.day_key} en la app son ${filas.length ? filas.map((p) => dineroVG(p.amount_cents)).join(' + ') : 'ninguno'}: no es el caso verificado de un solo pago de ${dineroVG(op.montoAntes)} y no se toca`;
                  break;
                }
                const pagoE = filas[0];
                const efE = pagoE.efectivo_cents, trE = pagoE.transferencia_cents;
                let modo = null;
                if (efE == null && trE == null) modo = 'simple';
                else if (((efE || 0) + (trE || 0)) === pagoE.amount_cents && (efE || 0) > 0 && !(trE || 0)) modo = 'efectivo';
                else if (((efE || 0) + (trE || 0)) === pagoE.amount_cents && (trE || 0) > 0 && !(efE || 0)) modo = 'transferencia';
                if (!modo) { razonVG = `el pago del ${op.day_key} trae un desglose efectivo/transferencia (${dineroVG(efE || 0)} / ${dineroVG(trE || 0)}) que no cuadra con su monto de ${dineroVG(pagoE.amount_cents)}: no se toca`; break; }
                planVG.anclas.push({ op, pago: pagoE, modo });
              } else {
                const n = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cliVG.id, op.day_key).n;
                if (n > 0) { razonVG = `ya trae ${n} pago(s) con dinero aplicado(s) el ${op.day_key} y el caso verificado es que ese día no trae ninguno: no se duplica`; break; }
                planVG.anclas.push({ op, pago: null });
              }
            }
            if (!razonVG) {
              // Su cadena actual debe ser continua: si trae una
              // discontinuidad, recalcularla no es seguro.
              const { rows, esperado } = cadenaVG(cliVG.id, cliVG.saldo_cents);
              const roto = rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== esperado.get(p.id));
              if (roto) razonVG = `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroVG(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroVG(esperado.get(roto.id))}): su historial no es solo de pagos y el ajuste seguro no aplica directo; no se toca`;
            }
          }
          if (razonVG) { saltadosVG.push(`${caso.nombre} — ${razonVG}`); continue; }
          // ---------- Aplicación (punto de guardado propio) ----------
          const spVG = `sp_vg_${caso.id}`;
          db.exec(`SAVEPOINT ${spVG}`);
          try {
            const porDiaCliVG = new Map();
            let marcasQuitadasVG = 0;
            for (const anc of planVG.anclas) {
              const op = anc.op;
              if (op.tipo === 'borrar') {
                db.prepare('DELETE FROM payments WHERE id = ?').run(anc.pago.id);
                porDiaCliVG.set(op.day_key, (porDiaCliVG.get(op.day_key) || 0) - op.monto);
              } else if (op.tipo === 'insertar') {
                insPagoVG.run(cliVG.id, PID_VG, op.day_key, op.monto);
                marcasQuitadasVG += delMarcaVG.run(cliVG.id, op.day_key).changes;
                porDiaCliVG.set(op.day_key, (porDiaCliVG.get(op.day_key) || 0) + op.monto);
              } else {
                db.prepare('UPDATE payments SET amount_cents = ? WHERE id = ?').run(op.montoDespues, anc.pago.id);
                if (anc.modo === 'efectivo') db.prepare('UPDATE payments SET efectivo_cents = ? WHERE id = ?').run(op.montoDespues, anc.pago.id);
                if (anc.modo === 'transferencia') db.prepare('UPDATE payments SET transferencia_cents = ? WHERE id = ?').run(op.montoDespues, anc.pago.id);
                porDiaCliVG.set(op.day_key, (porDiaCliVG.get(op.day_key) || 0) + (op.montoDespues - op.montoAntes));
              }
            }
            // Recálculo de la cadena en orden cronológico (day_key,
            // id), solo en los renglones que ya traen cadena.
            const cuotaVG = cliVG.cuota_cents;
            const recVG = cadenaVG(cliVG.id, caso.saldoFinal);
            let reparadosVG = 0;
            for (const p of recVG.rows) {
              if (p.saldo_antes_cents != null) {
                const nuevoAntesVG = recVG.esperado.get(p.id);
                updCadenaVG.run(nuevoAntesVG, Math.round((nuevoAntesVG / cuotaVG) * 100) / 100, p.id);
                reparadosVG += 1;
              }
            }
            const cuotasFinalVG = caso.saldoFinal === 0 ? 0 : Math.round((caso.saldoFinal / cuotaVG) * 100) / 100;
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(caso.saldoFinal, cuotasFinalVG, cliVG.id);
            // ---------- Reverificación (si algo no cuadra, se
            // revierte SOLO esta clienta) ----------
            const cliNVG = db.prepare('SELECT * FROM clients WHERE id = ?').get(cliVG.id);
            if (cliNVG.saldo_cents !== caso.saldoFinal) throw new Error(`su saldo quedó en ${dineroVG(cliNVG.saldo_cents)} y no en ${dineroVG(caso.saldoFinal)}`);
            for (const anc of planVG.anclas) {
              const op = anc.op;
              if (op.tipo === 'borrar') {
                if (db.prepare('SELECT id FROM payments WHERE id = ?').get(anc.pago.id)) throw new Error(`el pago #${anc.pago.id} del ${op.day_key} no se eliminó`);
              } else if (op.tipo === 'insertar') {
                const ins = db.prepare("SELECT id FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(cliVG.id, op.day_key, op.monto);
                if (!ins) throw new Error(`el pago insertado de ${dineroVG(op.monto)} del ${op.day_key} no quedó registrado`);
              } else {
                const ed = db.prepare('SELECT amount_cents FROM payments WHERE id = ?').get(anc.pago.id);
                if (!ed || ed.amount_cents !== op.montoDespues) throw new Error(`su pago del ${op.day_key} no quedó en ${dineroVG(op.montoDespues)}`);
              }
            }
            const verVG = cadenaVG(cliVG.id, caso.saldoFinal);
            const rotoNVG = verVG.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== verVG.esperado.get(p.id));
            if (rotoNVG) throw new Error(`su cadena recalculada no cierra (el pago #${rotoNVG.id} del ${rotoNVG.day_key} trae ${dineroVG(rotoNVG.saldo_antes_cents)} y correspondería ${dineroVG(verVG.esperado.get(rotoNVG.id))})`);
            if (verVG.cierra !== caso.saldoFinal) throw new Error(`su cadena cierra en ${dineroVG(verVG.cierra)} y no en su saldo final ${dineroVG(caso.saldoFinal)}`);
            const detalleCliVG = `Ajuste contra el grid del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-24: los pagos quedan con las fechas del dato de Excel): ${caso.ops.map(descOpVG).join('; ')}. Saldo: de ${dineroVG(caso.saldoActual)} a ${dineroVG(caso.saldoFinal)} (el del grid al 2026-12-24).${marcasQuitadasVG ? ` Se quitaron ${marcasQuitadasVG} marca(s) «No dio pago» de los días registrados.` : ''}${reparadosVG ? ` Se recalculó el «saldo de antes» de ${reparadosVG} pago(s) para que su cadena quede continua.` : ''} No se tocó ningún otro pago suyo.`;
            db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
              .run(uidVG, 'victor', PID_VG, cliVG.id, 'Ajustó pagos contra el grid del empleador', detalleCliVG);
            db.exec(`RELEASE ${spVG}`);
            for (const [f, m] of porDiaCliVG) porDiaVG.set(f, (porDiaVG.get(f) || 0) + m);
            aplicadosVG.push(`${caso.nombre}: ${caso.ops.map(descOpVG).join('; ')} → saldo ${dineroVG(caso.saldoFinal)}`);
          } catch (eCliVG) {
            db.exec(`ROLLBACK TO ${spVG}`);
            db.exec(`RELEASE ${spVG}`);
            saltadosVG.push(`${caso.nombre} — la verificación final no cuadró y se revirtió solo este cliente: ${eCliVG && eCliVG.message}`);
          }
        }
        const despuesVG = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_VG);
        const diasVG = [...porDiaVG.entries()].sort().map(([f, m]) => `${f}: ${m >= 0 ? '+' : '−'}${dineroVG(Math.abs(m))}`).join('; ');
        const detalleVG = [
          'Orden de Víctor (2026-12-24): los pagos de nueve clientas de la cartera 3 (Virginia Sanchez) quedan EXACTAMENTE como trae el grid del empleador (corte 2026-12-24), cada uno con la fecha del propio grid; se retiran las dos capturas de hoy que entraron con la fecha equivocada (Yahaira Acosta Rasgado $550.00 y Nayeli Hernandez Martinez $165.00, day_key 2026-12-24) y se registran o editan los pagos que el grid trae y la app no (Yahaira: su primer pago de $275.00 del 2026-11-23 y su pago del 2026-12-23 en $550.00; Nayeli: $165.00 del 2026-12-23; Victoria Fernandez Gonzalez: $770.00 del 2026-12-08, sin tocar su marca de adelanto de ese día; Dulce Maria Loya Alvarado: $330.00 del 2026-12-22; y el pago del 2026-12-23 editado al monto del grid en Guadalupe Lopez Martinez $550.00, Maricela Coronado Hernandez $550.00, Felicitas Chiguil Bustamante $330.00, Felipa Gonzalez Linares $330.00 y Beatriz Francisco Hernandez $330.00).',
          `Aplicadas (${aplicadosVG.length} de 9): ${aplicadosVG.length ? aplicadosVG.join(' · ') : 'ninguna'}.`,
          saltadosVG.length ? `Saltadas (${saltadosVG.length}): ${saltadosVG.join(' · ')}.` : 'Sin clientas saltadas.',
          diasVG ? `Recaudado que cambia en los Cortes por día: ${diasVG}.` : 'Ningún Corte cambió.',
          `Cartera 3 antes: ${antesVG.n} créditos activos, ${dineroVG(antesVG.s)} de saldo. Después: ${despuesVG.n} créditos activos, ${dineroVG(despuesVG.s)} de saldo.`,
          `Caja de la cartera 3 al aplicar: ${cajaVG ? `abierta con día ${cajaVG.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó a Jose Luis Marquez Martinez ni a Jorge Castañeda Lopez ni a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni desembolsos, ni condonaciones, ni marcas de adelanto.',
        ].join(' ');
        asentarVG(aplicadosVG.length ? 'Ajustó los pagos de la cartera de Virginia contra el grid del empleador' : 'No aplicó el ajuste de pagos de la cartera de Virginia contra el grid',
          detalleVG,
          aplicadosVG.length
            ? `aplicado 2026-12-24: ${aplicadosVG.length} de 9 clientas ajustadas al grid del empleador (pagos con sus fechas del grid; 2 capturas erróneas de hoy retiradas); saltadas: ${saltadosVG.length}; cartera 3 queda con ${despuesVG.n} activos y ${dineroVG(despuesVG.s)} de saldo`
            : `no aplicado 2026-12-24: ninguna clienta cumplió las guardias (${saltadosVG.map((s) => s.split(' — ')[0]).join(', ')}); cartera 3 queda con ${despuesVG.n} activos y ${dineroVG(despuesVG.s)} de saldo`);
        console.log(`[fix-pagos-virginia] Aplicadas ${aplicadosVG.length} de 9; saltadas ${saltadosVG.length}. Cartera 3: ${despuesVG.n} activos, ${dineroVG(despuesVG.s)}.`);
      });
    } catch (e) {
      console.error('[fix-pagos-virginia] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_VG)) {
          db.tx(() => {
            asentarVG('No aplicó el ajuste de pagos de la cartera de Virginia contra el grid',
              `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se borró, editó ni registró ningún pago y la cartera 3 sigue como estaba.`,
              `no aplicado 2026-12-24: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-pagos-virginia] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-24 v2 — Cartera 3 (Virginia Sanchez): corrección
// COMPLEMENTARIA del ajuste contra el grid del empleador
// (fix_pagos_virginia_20261224). En la primera pasada Yahaira
// Acosta Rasgado (151) quedó SALTADA con esta razón asentada: «ya
// trae 1 pago(s) con dinero aplicado(s) el 2026-11-23 y el caso
// verificado es que ese día no trae ninguno: no se duplica». Es
// correcto: Yahaira SÍ tenía su pago del 2026-11-23 en la app (la
// lectura de su historial con la que se diseñó el primer fix venía
// corrida por un día), así que el inserto del 2026-11-23 y la
// edición del 2026-12-23 de ese diseño no aplicaban. Su único
// pendiente real es la FECHA de su pago de $550.00: el grid del
// empleador lo trae el 2026-12-23 (doble ese día) y en la app
// quedó capturado hoy con day_key 2026-12-24.
//
// Estado vivo verificado dos veces en su estado de cuenta
// (2026-12-24): cliente 151, cartera 3, saldo $275.00, pagado
// $6,600.00, 24/25; 22 pagos de $275.00 del 2026-11-23 al
// 2026-12-22 (correctos, NO se tocan); NINGÚN pago el 2026-12-23;
// UN pago aplicado de $550.00 con day_key 2026-12-24 (pago #7366,
// captura errónea de hoy). Operaciones de este fix:
//  1. BORRAR su pago aplicado de $550.00 del 2026-12-24.
//  2. INSERTAR un pago de $550.00 con day_key 2026-12-23,
//     metodo 'efectivo', applied=1, con la convención de inserto
//     de los fixes anteriores (sin saldo de antes), quitando la
//     marca «No dio pago» de ese día si la hubiera.
// Su saldo NO cambia: queda en $275.00, con 1 cuota restante.
//
// Mecánica (la de los fixes anteriores): UNA sola transacción con
// punto de guardado propio; si la reverificación no cuadra, se
// revierte todo y el motivo exacto queda asentado. Al aplicar se
// RECALCULA su cadena de saldo_antes_cents/cuotas_antes en orden
// cronológico (day_key, id) solo en los renglones que ya traen
// cadena (el pago insertado queda en NULL, como siempre) y se
// verifica que la cadena cierre exacto en su saldo.
//
// Guardias (si una falla, NO se toca y el motivo exacto queda en
// el veredicto): el renglón es el cliente 151, de la cartera 3,
// con su nombre (se tolera una errata de captura de hasta 2
// letras, como en el fix anterior), crédito activo (sin término)
// y saldo vivo EXACTAMENTE $275.00; existe exactamente UN pago
// aplicado con day_key 2026-12-24 y monto $550.00; NO existe pago
// aplicado con day_key 2026-12-23; existe su pago aplicado de
// $275.00 del 2026-11-23 (ese NO se toca); y su cadena de «saldo
// de antes» actual es continua (si trae una discontinuidad, la
// cadena no se puede recalcular segura y no se toca).
//
// NO se toca a ningún otro cliente ni cartera, ni cajas, ni
// movimientos, ni desembolsos, ni condonaciones. No se abre ni se
// cierra ninguna caja: la app está EN USO. El veredicto completo
// queda asentado en la bitácora de la cartera 3 en la misma
// transacción que la marca de idempotencia, porque los logs de
// Render no son accesibles. Corre UNA sola vez (marca en
// config). SW a v69.
{
  const MARCA_FIX_Y2 = 'fix_yahaira_20261224_v2';
  const yaY2 = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_Y2);
  if (!yaY2) {
    const PID_Y2 = 3;
    const CLI_Y2 = 151;
    const NOMBRE_Y2 = 'Yahaira Acosta Rasgado';
    const SALDO_Y2 = 27500;
    const DIA_BORRAR_Y2 = '2026-12-24';
    const DIA_INSERTAR_Y2 = '2026-12-23';
    const DIA_ANCLA_Y2 = '2026-11-23';
    const MONTO_Y2 = 55000;
    const MONTO_ANCLA_Y2 = 27500;
    const victorY2 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidY2 = victorY2 ? victorY2.id : null;
    const dineroY2 = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normY2 = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    // Distancia de Levenshtein, solo para tolerar una errata de
    // captura en el nombre asentado en la app (como en el fix
    // anterior).
    const distY2 = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const asentarY2 = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidY2, 'victor', PID_Y2, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_Y2, marcaValor);
    };
    // Camina los pagos aplicados del cliente en orden cronológico
    // (day_key, id) y devuelve, por pago, el «saldo de antes» que
    // le corresponde si la cadena es solo de pagos, anclada en
    // (saldoFinal + suma de pagos). Sirve para verificar la cadena
    // actual y para recalcularla después del ajuste.
    const cadenaY2 = (cliId, saldoFinal) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      const suma = rows.reduce((s, p) => s + p.amount_cents, 0);
      let corre = saldoFinal + suma;
      const esperado = new Map();
      for (const p of rows) { esperado.set(p.id, corre); corre -= p.amount_cents; }
      return { rows, esperado, cierra: corre };
    };
    try {
      const cajaY2 = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_Y2);
      let aplicadoY2 = false;
      let razonY2 = '';
      let pagoBorradoIdY2 = null;
      let marcasQuitadasY2 = 0;
      let reparadosY2 = 0;
      db.tx(() => {
        // ---------- Guardias (estado vivo, ya en la transacción) ----------
        const cliY2 = db.prepare('SELECT * FROM clients WHERE id = ?').get(CLI_Y2);
        let pagoBorrarY2 = null;
        if (!cliY2) razonY2 = `no existe el cliente ${CLI_Y2}`;
        else if (cliY2.portfolio_id !== PID_Y2) razonY2 = `el cliente ${CLI_Y2} está en la cartera ${cliY2.portfolio_id} y no en la 3: no es el caso verificado`;
        else if (!(normY2(cliY2.name) === normY2(NOMBRE_Y2) || distY2(normY2(cliY2.name), normY2(NOMBRE_Y2)) <= 2)) razonY2 = `el cliente ${CLI_Y2} se llama «${cliY2.name}» y no «${NOMBRE_Y2}»: no es el caso verificado`;
        else if (cliY2.termino_day_key) razonY2 = `su crédito ya terminó (el ${cliY2.termino_day_key}) y no se toca`;
        else if (cliY2.saldo_cents !== SALDO_Y2) razonY2 = `su saldo vivo es ${dineroY2(cliY2.saldo_cents)} y no ${dineroY2(SALDO_Y2)} (el verificado): algo cambió después de la verificación`;
        else {
          const filasBorrar = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? ORDER BY id').all(CLI_Y2, DIA_BORRAR_Y2, MONTO_Y2);
          if (filasBorrar.length !== 1) razonY2 = `sus pagos aplicados de ${dineroY2(MONTO_Y2)} del ${DIA_BORRAR_Y2} son ${filasBorrar.length} y el caso verificado es exactamente uno: no se toca`;
          else {
            pagoBorrarY2 = filasBorrar[0];
            const nIns = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(CLI_Y2, DIA_INSERTAR_Y2).n;
            if (nIns > 0) razonY2 = `ya trae ${nIns} pago(s) con dinero aplicado(s) el ${DIA_INSERTAR_Y2} y el caso verificado es que ese día no trae ninguno: no se duplica`;
            else {
              const ancla = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? ORDER BY id').all(CLI_Y2, DIA_ANCLA_Y2, MONTO_ANCLA_Y2);
              if (ancla.length !== 1) razonY2 = `sus pagos aplicados de ${dineroY2(MONTO_ANCLA_Y2)} del ${DIA_ANCLA_Y2} son ${ancla.length} y el caso verificado es exactamente uno (ese pago NO se toca): no se toca`;
              else {
                // Su cadena actual debe ser continua: si trae una
                // discontinuidad, recalcularla no es seguro.
                const { rows, esperado } = cadenaY2(CLI_Y2, cliY2.saldo_cents);
                const roto = rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== esperado.get(p.id));
                if (roto) razonY2 = `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroY2(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroY2(esperado.get(roto.id))}): su historial no es solo de pagos y el ajuste seguro no aplica directo; no se toca`;
              }
            }
          }
        }
        if (!razonY2) {
          // ---------- Aplicación (punto de guardado propio) ----------
          const spY2 = 'sp_yahaira_v2';
          db.exec(`SAVEPOINT ${spY2}`);
          try {
            pagoBorradoIdY2 = pagoBorrarY2.id;
            db.prepare('DELETE FROM payments WHERE id = ?').run(pagoBorrarY2.id);
            db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')")
              .run(CLI_Y2, PID_Y2, DIA_INSERTAR_Y2, MONTO_Y2);
            marcasQuitadasY2 = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'").run(CLI_Y2, DIA_INSERTAR_Y2).changes;
            // Recálculo de la cadena en orden cronológico (day_key,
            // id), solo en los renglones que ya traen cadena.
            const cuotaY2 = cliY2.cuota_cents;
            const recY2 = cadenaY2(CLI_Y2, SALDO_Y2);
            const updCadenaY2 = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
            for (const p of recY2.rows) {
              if (p.saldo_antes_cents != null) {
                const nuevoAntesY2 = recY2.esperado.get(p.id);
                updCadenaY2.run(nuevoAntesY2, Math.round((nuevoAntesY2 / cuotaY2) * 100) / 100, p.id);
                reparadosY2 += 1;
              }
            }
            const cuotasFinalY2 = SALDO_Y2 === 0 ? 0 : Math.round((SALDO_Y2 / cuotaY2) * 100) / 100;
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(SALDO_Y2, cuotasFinalY2, CLI_Y2);
            // ---------- Reverificación (si algo no cuadra, se
            // revierte TODO este fix) ----------
            const cliNY2 = db.prepare('SELECT * FROM clients WHERE id = ?').get(CLI_Y2);
            if (cliNY2.saldo_cents !== SALDO_Y2) throw new Error(`su saldo quedó en ${dineroY2(cliNY2.saldo_cents)} y no en ${dineroY2(SALDO_Y2)}`);
            if (db.prepare('SELECT id FROM payments WHERE id = ?').get(pagoBorrarY2.id)) throw new Error(`el pago #${pagoBorrarY2.id} del ${DIA_BORRAR_Y2} no se eliminó`);
            const n24Y2 = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(CLI_Y2, DIA_BORRAR_Y2).n;
            if (n24Y2 !== 0) throw new Error(`siguen existiendo ${n24Y2} pago(s) aplicado(s) suyos el ${DIA_BORRAR_Y2}`);
            const insY2 = db.prepare("SELECT id FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(CLI_Y2, DIA_INSERTAR_Y2, MONTO_Y2);
            if (!insY2) throw new Error(`el pago insertado de ${dineroY2(MONTO_Y2)} del ${DIA_INSERTAR_Y2} no quedó registrado`);
            const anclaNY2 = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ?').get(CLI_Y2, DIA_ANCLA_Y2, MONTO_ANCLA_Y2).n;
            if (anclaNY2 !== 1) throw new Error(`su pago de ${dineroY2(MONTO_ANCLA_Y2)} del ${DIA_ANCLA_Y2} ya no está intacto (hay ${anclaNY2})`);
            const verY2 = cadenaY2(CLI_Y2, SALDO_Y2);
            const rotoNY2 = verY2.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== verY2.esperado.get(p.id));
            if (rotoNY2) throw new Error(`su cadena recalculada no cierra (el pago #${rotoNY2.id} del ${rotoNY2.day_key} trae ${dineroY2(rotoNY2.saldo_antes_cents)} y correspondería ${dineroY2(verY2.esperado.get(rotoNY2.id))})`);
            if (verY2.cierra !== SALDO_Y2) throw new Error(`su cadena cierra en ${dineroY2(verY2.cierra)} y no en su saldo final ${dineroY2(SALDO_Y2)}`);
            db.exec(`RELEASE ${spY2}`);
            aplicadoY2 = true;
          } catch (eAplY2) {
            db.exec(`ROLLBACK TO ${spY2}`);
            db.exec(`RELEASE ${spY2}`);
            razonY2 = `la verificación final no cuadró y se revirtió todo: ${eAplY2 && eAplY2.message}`;
          }
        }
        // ---------- Veredicto (siempre, en la misma transacción
        // que la marca) ----------
        if (aplicadoY2) {
          const detalleCliY2 = `Corrección complementaria del ajuste contra el grid del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-24): se eliminó su pago aplicado de ${dineroY2(MONTO_Y2)} con fecha ${DIA_BORRAR_Y2} (pago #${pagoBorradoIdY2}, la captura errónea de hoy) y se registró ese mismo pago de ${dineroY2(MONTO_Y2)} con fecha ${DIA_INSERTAR_Y2}, como lo trae el grid (doble ese día), en efectivo y con la convención de inserto de los fixes anteriores (sin saldo de antes). Su saldo NO cambia: queda en ${dineroY2(SALDO_Y2)}, con 1 cuota restante (24/25), igual que el grid.${marcasQuitadasY2 ? ` Se quitó ${marcasQuitadasY2} marca «No dio pago» del ${DIA_INSERTAR_Y2}.` : ''}${reparadosY2 ? ` Se recalculó el «saldo de antes» de ${reparadosY2} pago(s) para que su cadena quede continua.` : ''} No se tocó ningún otro pago suyo.`;
          db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
            .run(uidY2, 'victor', PID_Y2, CLI_Y2, 'Corrigió la fecha del pago de Yahaira contra el grid del empleador', detalleCliY2);
          asentarY2('Aplicó la corrección complementaria de Yahaira contra el grid del empleador',
            [
              'Corrección complementaria del ajuste de pagos de la cartera 3 (Virginia Sanchez) contra el grid del empleador «Gestión de cobranza» (fix_pagos_virginia_20261224, orden de Víctor, 2026-12-24): en la primera pasada Yahaira Acosta Rasgado quedó saltada porque su pago del 2026-11-23 SÍ existía en la app (la lectura de su historial con la que se diseñó el primer fix venía corrida por un día) y el inserto de ese día no aplicaba; su único pendiente era la fecha de su pago de $550.00.',
              `Aplicado: se eliminó su pago aplicado de ${dineroY2(MONTO_Y2)} con day_key ${DIA_BORRAR_Y2} (pago #${pagoBorradoIdY2}, captura errónea de hoy) y ese pago de ${dineroY2(MONTO_Y2)} quedó registrado con fecha ${DIA_INSERTAR_Y2}, como lo trae el grid (doble ese día), en efectivo. Su pago de ${dineroY2(MONTO_ANCLA_Y2)} del ${DIA_ANCLA_Y2} y sus demás pagos quedaron intactos.`,
              `Su saldo NO cambia: queda en ${dineroY2(SALDO_Y2)}, con 1 cuota restante (24/25). El recaudado del Corte del ${DIA_INSERTAR_Y2} de la cartera 3 sube ${dineroY2(MONTO_Y2)} y el del ${DIA_BORRAR_Y2} baja ${dineroY2(MONTO_Y2)}.`,
              `Caja de la cartera 3 al aplicar: ${cajaY2 ? `abierta con día ${cajaY2.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
              'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni desembolsos, ni condonaciones.',
            ].join(' '),
            `aplicado 2026-12-24: corrección complementaria del ajuste contra el grid; el pago de ${dineroY2(MONTO_Y2)} de Yahaira Acosta Rasgado (cartera 3) quedó con fecha ${DIA_INSERTAR_Y2} como trae el grid y se retiró la captura errónea del ${DIA_BORRAR_Y2}; su saldo no cambia (${dineroY2(SALDO_Y2)}, 1 cuota restante)`);
        } else {
          asentarY2('No aplicó la corrección complementaria de Yahaira contra el grid del empleador',
            [
              'Corrección complementaria del ajuste de pagos de la cartera 3 (Virginia Sanchez) contra el grid del empleador «Gestión de cobranza» (fix_pagos_virginia_20261224, orden de Víctor, 2026-12-24): en la primera pasada Yahaira Acosta Rasgado quedó saltada porque su pago del 2026-11-23 SÍ existía en la app; su único pendiente era la fecha de su pago de $550.00 (el grid lo trae el 2026-12-23 y la captura errónea de hoy lo dejó el 2026-12-24).',
              `No aplicado: ${razonY2}. Su pago de ${dineroY2(MONTO_Y2)} sigue con fecha ${DIA_BORRAR_Y2} y su saldo sigue en ${dineroY2(SALDO_Y2)}: no se borró ni se registró ningún pago suyo.`,
              'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni desembolsos, ni condonaciones.',
            ].join(' '),
            `no aplicado 2026-12-24: ${razonY2}`);
        }
        console.log(`[fix-yahaira-v2] ${aplicadoY2 ? 'Aplicado' : 'No aplicado'}: ${aplicadoY2 ? `el pago de ${dineroY2(MONTO_Y2)} de Yahaira quedó con fecha ${DIA_INSERTAR_Y2}; saldo sin cambio en ${dineroY2(SALDO_Y2)}` : razonY2}.`);
      });
    } catch (e) {
      console.error('[fix-yahaira-v2] Error al verificar/aplicar la corrección:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_Y2)) {
          db.tx(() => {
            asentarY2('No aplicó la corrección complementaria de Yahaira contra el grid del empleador',
              `Motivo: error interno al verificar/aplicar la corrección complementaria de Yahaira Acosta Rasgado (${e && e.message}). La transacción se revirtió completa: no se borró ni se registró ningún pago y la cartera 3 sigue como estaba.`,
              `no aplicado 2026-12-24: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-yahaira-v2] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-28 — Cartera 8 (Rafaela Ficachi): pago faltante
// de Gabriela Estefania Vargas Ramirez (278) con fecha 2026-12-14.
//
// Contexto: el grid del empleador «Gestión de cobranza» trae en el
// renglón de Gabriela un pago de $200.00 con fecha 2026-12-14 que
// la app NO tiene. Su historial en la app se leyó en vivo hoy
// (2026-12-28): cliente 278, cartera 8, crédito Semanal de
// $4,000.00 (total $6,080.00, cuota $760.00, desembolso
// 2026-10-13, día de pago martes); saldo $1,010.00 y pagado
// $5,070.00, con 9 pagos aplicados: $760.00 el 19/10, 26/10,
// 03/11, 09/11 y 16/11/2026; $570.00 el 30/11; $300.00 el 09/12;
// $200.00 el 22/12 (pago #6886) y $200.00 el 28/12 (pago #7482,
// por transferencia). Trae además marcas «No dio pago» el 23/11 y
// el 01/12 (NO se tocan). Víctor confirmó que el pago de hoy
// 28/12 es un abono NUEVO y ordenó agregar APARTE el pago que
// falta: $200.00 con day_key 2026-12-14. Operación de este fix:
//  1. INSERTAR un pago de $200.00 con day_key 2026-12-14,
//     metodo 'efectivo', applied=1, con la convención de inserto
//     de los fixes anteriores (saldo de antes en NULL), quitando
//     la marca «No dio pago» de ese día si la hubiera.
// Su saldo baja de $1,010.00 a $810.00 y su pagado sube de
// $5,070.00 a $5,270.00.
//
// Mecánica (la de los fixes anteriores): UNA sola transacción con
// punto de guardado propio; si la reverificación no cuadra, se
// revierte todo y el motivo exacto queda asentado. Al aplicar se
// RECALCULA su cadena de saldo_antes_cents/cuotas_antes en orden
// cronológico (day_key, id) solo en los renglones que ya traen
// cadena (el pago insertado queda en NULL, como siempre); los
// pagos posteriores al inserto son los del 22/12 y 28/12, que NO
// se tocan en monto ni fecha, solo se les repara la cadena si la
// traen.
//
// Guardias (si una falla, NO se toca y el motivo exacto queda en
// el veredicto): el renglón es el cliente 278, de la cartera 8,
// con su nombre (se tolera una errata de captura de hasta 2
// letras, como en los fixes anteriores), crédito activo (sin
// término) y cuota $760.00; su saldo vivo es EXACTAMENTE
// $1,010.00 y la suma de sus pagos aplicados es EXACTAMENTE
// $5,070.00 en 9 pagos; NO existe ya ningún pago aplicado suyo
// con day_key 2026-12-14; existen exactamente un pago aplicado
// de $200.00 el 2026-12-22 y uno de $200.00 el 2026-12-28 (esos
// NO se tocan); y su cadena de «saldo de antes» actual es
// continua (si trae una discontinuidad, la cadena no se puede
// recalcular segura y no se toca).
//
// NO se toca a ningún otro cliente ni cartera, ni cajas, ni
// movimientos, ni desembolsos, ni condonaciones, ni el pago de
// hoy 28/12. No se abre ni se cierra ninguna caja: la app está EN
// USO. El veredicto completo queda asentado en la bitácora de la
// cartera 8 en la misma transacción que la marca de
// idempotencia, porque los logs de Render no son accesibles.
// Corre UNA sola vez (marca en config). SW a v75.
{
  const MARCA_FIX_GV = 'fix_pago_gabriela_20261228';
  const yaGV = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_GV);
  if (!yaGV) {
    const PID_GV = 8;
    const CLI_GV = 278;
    const NOMBRE_GV = 'Gabriela Estefania Vargas Ramirez';
    const CUOTA_GV = 76000;
    const SALDO_ACTUAL_GV = 101000;
    const SALDO_FINAL_GV = 81000;
    const PAGADO_ACTUAL_GV = 507000;
    const NUM_PAGOS_GV = 9;
    const DIA_INSERTAR_GV = '2026-12-14';
    const MONTO_GV = 20000;
    const ANCLAS_GV = [
      { day_key: '2026-12-22', monto: 20000 },
      { day_key: '2026-12-28', monto: 20000 },
    ];
    const victorGV = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidGV = victorGV ? victorGV.id : null;
    const dineroGV = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normGV = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    // Distancia de Levenshtein, solo para tolerar una errata de
    // captura en el nombre asentado en la app (como en los fixes
    // anteriores).
    const distGV = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const asentarGV = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidGV, 'victor', PID_GV, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_GV, marcaValor);
    };
    // Camina los pagos aplicados del cliente en orden cronológico
    // (day_key, id) y devuelve, por pago, el «saldo de antes» que
    // le corresponde si la cadena es solo de pagos, anclada en
    // (saldoFinal + suma de pagos). Sirve para verificar la cadena
    // actual y para recalcularla después del ajuste.
    const cadenaGV = (cliId, saldoFinal) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      const suma = rows.reduce((s, p) => s + p.amount_cents, 0);
      let corre = saldoFinal + suma;
      const esperado = new Map();
      for (const p of rows) { esperado.set(p.id, corre); corre -= p.amount_cents; }
      return { rows, esperado, cierra: corre };
    };
    try {
      const antesGV = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_GV);
      const cajaGV = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_GV);
      let aplicadoGV = false;
      let razonGV = '';
      let marcasQuitadasGV = 0;
      let reparadosGV = 0;
      db.tx(() => {
        // ---------- Guardias (estado vivo, ya en la transacción) ----------
        const cliGV = db.prepare('SELECT * FROM clients WHERE id = ?').get(CLI_GV);
        if (!cliGV) razonGV = `no existe el cliente ${CLI_GV}`;
        else if (cliGV.portfolio_id !== PID_GV) razonGV = `el cliente ${CLI_GV} está en la cartera ${cliGV.portfolio_id} y no en la 8: no es el caso verificado`;
        else if (!(normGV(cliGV.name) === normGV(NOMBRE_GV) || distGV(normGV(cliGV.name), normGV(NOMBRE_GV)) <= 2)) razonGV = `el cliente ${CLI_GV} se llama «${cliGV.name}» y no «${NOMBRE_GV}»: no es el caso verificado`;
        else if (cliGV.termino_day_key) razonGV = `su crédito ya terminó (el ${cliGV.termino_day_key}) y no se toca`;
        else if (cliGV.cuota_cents !== CUOTA_GV) razonGV = `su cuota es ${dineroGV(cliGV.cuota_cents)} y no ${dineroGV(CUOTA_GV)} (la verificada): no es el caso verificado`;
        else if (cliGV.saldo_cents !== SALDO_ACTUAL_GV) razonGV = `su saldo vivo es ${dineroGV(cliGV.saldo_cents)} y no ${dineroGV(SALDO_ACTUAL_GV)} (el verificado): algo cambió después de la verificación`;
        else {
          const sumaGV = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(CLI_GV);
          if (sumaGV.s !== PAGADO_ACTUAL_GV || sumaGV.n !== NUM_PAGOS_GV) razonGV = `sus pagos aplicados suman ${dineroGV(sumaGV.s)} en ${sumaGV.n} pago(s) y el caso verificado es ${dineroGV(PAGADO_ACTUAL_GV)} en ${NUM_PAGOS_GV}: algo cambió después de la verificación`;
          else {
            const nInsGV = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(CLI_GV, DIA_INSERTAR_GV).n;
            if (nInsGV > 0) razonGV = `ya trae ${nInsGV} pago(s) con dinero aplicado(s) el ${DIA_INSERTAR_GV} y el caso verificado es que ese día no trae ninguno: no se duplica`;
            else {
              for (const ancGV of ANCLAS_GV) {
                const nAncGV = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ?').get(CLI_GV, ancGV.day_key, ancGV.monto).n;
                if (nAncGV !== 1) { razonGV = `sus pagos aplicados de ${dineroGV(ancGV.monto)} del ${ancGV.day_key} son ${nAncGV} y el caso verificado es exactamente uno (ese pago NO se toca): no se toca`; break; }
              }
              if (!razonGV) {
                // Su cadena actual debe ser continua: si trae una
                // discontinuidad, recalcularla no es seguro.
                const { rows, esperado } = cadenaGV(CLI_GV, cliGV.saldo_cents);
                const roto = rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== esperado.get(p.id));
                if (roto) razonGV = `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroGV(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroGV(esperado.get(roto.id))}): su historial no es solo de pagos y el ajuste seguro no aplica directo; no se toca`;
              }
            }
          }
        }
        if (!razonGV) {
          // ---------- Aplicación (punto de guardado propio) ----------
          const spGV = 'sp_gabriela_20261228';
          db.exec(`SAVEPOINT ${spGV}`);
          try {
            db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')")
              .run(CLI_GV, PID_GV, DIA_INSERTAR_GV, MONTO_GV);
            marcasQuitadasGV = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'").run(CLI_GV, DIA_INSERTAR_GV).changes;
            // Recálculo de la cadena en orden cronológico (day_key,
            // id), solo en los renglones que ya traen cadena.
            const cuotaGV = cliGV.cuota_cents;
            const recGV = cadenaGV(CLI_GV, SALDO_FINAL_GV);
            const updCadenaGV = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
            for (const p of recGV.rows) {
              if (p.saldo_antes_cents != null) {
                const nuevoAntesGV = recGV.esperado.get(p.id);
                updCadenaGV.run(nuevoAntesGV, Math.round((nuevoAntesGV / cuotaGV) * 100) / 100, p.id);
                reparadosGV += 1;
              }
            }
            const cuotasFinalGV = SALDO_FINAL_GV === 0 ? 0 : Math.round((SALDO_FINAL_GV / cuotaGV) * 100) / 100;
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(SALDO_FINAL_GV, cuotasFinalGV, CLI_GV);
            // ---------- Reverificación (si algo no cuadra, se
            // revierte TODO este fix) ----------
            const cliNGV = db.prepare('SELECT * FROM clients WHERE id = ?').get(CLI_GV);
            if (cliNGV.saldo_cents !== SALDO_FINAL_GV) throw new Error(`su saldo quedó en ${dineroGV(cliNGV.saldo_cents)} y no en ${dineroGV(SALDO_FINAL_GV)}`);
            const insGV = db.prepare("SELECT id FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(CLI_GV, DIA_INSERTAR_GV, MONTO_GV);
            if (!insGV) throw new Error(`el pago insertado de ${dineroGV(MONTO_GV)} del ${DIA_INSERTAR_GV} no quedó registrado`);
            const sumaNGV = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(CLI_GV);
            if (sumaNGV.s !== PAGADO_ACTUAL_GV + MONTO_GV || sumaNGV.n !== NUM_PAGOS_GV + 1) throw new Error(`sus pagos aplicados quedaron sumando ${dineroGV(sumaNGV.s)} en ${sumaNGV.n} pago(s) y debían quedar en ${dineroGV(PAGADO_ACTUAL_GV + MONTO_GV)} en ${NUM_PAGOS_GV + 1}`);
            for (const ancGV of ANCLAS_GV) {
              const nAncNGV = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ?').get(CLI_GV, ancGV.day_key, ancGV.monto).n;
              if (nAncNGV !== 1) throw new Error(`su pago de ${dineroGV(ancGV.monto)} del ${ancGV.day_key} ya no está intacto (hay ${nAncNGV})`);
            }
            const verGV = cadenaGV(CLI_GV, SALDO_FINAL_GV);
            const rotoNGV = verGV.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== verGV.esperado.get(p.id));
            if (rotoNGV) throw new Error(`su cadena recalculada no cierra (el pago #${rotoNGV.id} del ${rotoNGV.day_key} trae ${dineroGV(rotoNGV.saldo_antes_cents)} y correspondería ${dineroGV(verGV.esperado.get(rotoNGV.id))})`);
            if (verGV.cierra !== SALDO_FINAL_GV) throw new Error(`su cadena cierra en ${dineroGV(verGV.cierra)} y no en su saldo final ${dineroGV(SALDO_FINAL_GV)}`);
            const detalleCliGV = `Registro del pago faltante contra el grid del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-28): se registró su pago de ${dineroGV(MONTO_GV)} con fecha ${DIA_INSERTAR_GV}, como lo trae el grid, en efectivo y con la convención de inserto de los fixes anteriores (sin saldo de antes). Su pago de hoy 2026-12-28 (${dineroGV(MONTO_GV)}, transferencia) es un abono nuevo confirmado por Víctor y NO se tocó, igual que su pago del 2026-12-22. Saldo: de ${dineroGV(SALDO_ACTUAL_GV)} a ${dineroGV(SALDO_FINAL_GV)}; pagado: de ${dineroGV(PAGADO_ACTUAL_GV)} a ${dineroGV(PAGADO_ACTUAL_GV + MONTO_GV)}.${marcasQuitadasGV ? ` Se quitó ${marcasQuitadasGV} marca «No dio pago» del ${DIA_INSERTAR_GV}.` : ''}${reparadosGV ? ` Se recalculó el «saldo de antes» de ${reparadosGV} pago(s) para que su cadena quede continua.` : ''} No se tocó ningún otro pago suyo.`;
            db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
              .run(uidGV, 'victor', PID_GV, CLI_GV, 'Registró el pago faltante de Gabriela Vargas contra el grid del empleador', detalleCliGV);
            db.exec(`RELEASE ${spGV}`);
            aplicadoGV = true;
          } catch (eAplGV) {
            db.exec(`ROLLBACK TO ${spGV}`);
            db.exec(`RELEASE ${spGV}`);
            razonGV = `la verificación final no cuadró y se revirtió todo: ${eAplGV && eAplGV.message}`;
          }
        }
        // ---------- Veredicto (siempre, en la misma transacción
        // que la marca) ----------
        const despuesGV = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_GV);
        if (aplicadoGV) {
          asentarGV('Aplicó el registro del pago faltante de Gabriela Vargas contra el grid del empleador',
            [
              'Orden de Víctor (2026-12-28): a Gabriela Estefania Vargas Ramirez (cartera 8, Rafaela Ficachi) le falta en la app el pago de $200.00 que el grid del empleador «Gestión de cobranza» trae con fecha 2026-12-14; su pago de hoy 2026-12-28 ($200.00, transferencia) es un abono nuevo confirmado por Víctor y se deja intacto.',
              `Aplicado: se registró su pago faltante de ${dineroGV(MONTO_GV)} con fecha ${DIA_INSERTAR_GV}, en efectivo, con la convención de inserto de los fixes anteriores (sin saldo de antes). Sus pagos del 2026-12-22 y del 2026-12-28 quedaron intactos (solo se les reparó la cadena de «saldo de antes» si la traían).`,
              `Su saldo bajó de ${dineroGV(SALDO_ACTUAL_GV)} a ${dineroGV(SALDO_FINAL_GV)} y su pagado subió de ${dineroGV(PAGADO_ACTUAL_GV)} a ${dineroGV(PAGADO_ACTUAL_GV + MONTO_GV)}. El recaudado del Corte del ${DIA_INSERTAR_GV} de la cartera 8 sube ${dineroGV(MONTO_GV)}.`,
              `Cartera 8 antes: ${antesGV.n} créditos activos, ${dineroGV(antesGV.s)} de saldo. Después: ${despuesGV.n} créditos activos, ${dineroGV(despuesGV.s)} de saldo.`,
              `Caja de la cartera 8 al aplicar: ${cajaGV ? `abierta con día ${cajaGV.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
              'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni desembolsos, ni condonaciones.',
            ].join(' '),
            `aplicado 2026-12-28: se registró el pago faltante de ${dineroGV(MONTO_GV)} de Gabriela Estefania Vargas Ramirez (cartera 8) con fecha ${DIA_INSERTAR_GV} como trae el grid del empleador; su saldo bajó de ${dineroGV(SALDO_ACTUAL_GV)} a ${dineroGV(SALDO_FINAL_GV)} y su pagado subió a ${dineroGV(PAGADO_ACTUAL_GV + MONTO_GV)}; el abono de hoy 2026-12-28 quedó intacto`);
        } else {
          asentarGV('No aplicó el registro del pago faltante de Gabriela Vargas contra el grid del empleador',
            [
              'Orden de Víctor (2026-12-28): a Gabriela Estefania Vargas Ramirez (cartera 8, Rafaela Ficachi) le falta en la app el pago de $200.00 que el grid del empleador «Gestión de cobranza» trae con fecha 2026-12-14; su pago de hoy 2026-12-28 ($200.00, transferencia) es un abono nuevo confirmado por Víctor.',
              `No aplicado: ${razonGV}. No se registró ningún pago suyo y su saldo sigue en ${dineroGV(SALDO_ACTUAL_GV)}.`,
              `Cartera 8 antes: ${antesGV.n} créditos activos, ${dineroGV(antesGV.s)} de saldo. Después: ${despuesGV.n} créditos activos, ${dineroGV(despuesGV.s)} de saldo.`,
              'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni desembolsos, ni condonaciones.',
            ].join(' '),
            `no aplicado 2026-12-28: ${razonGV}`);
        }
        console.log(`[fix-pago-gabriela] ${aplicadoGV ? 'Aplicado' : 'No aplicado'}: ${aplicadoGV ? `pago de ${dineroGV(MONTO_GV)} registrado con fecha ${DIA_INSERTAR_GV}; saldo de ${dineroGV(SALDO_ACTUAL_GV)} a ${dineroGV(SALDO_FINAL_GV)}` : razonGV}.`);
      });
    } catch (e) {
      console.error('[fix-pago-gabriela] Error al verificar/aplicar el registro:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_GV)) {
          db.tx(() => {
            asentarGV('No aplicó el registro del pago faltante de Gabriela Vargas contra el grid del empleador',
              `Motivo: error interno al verificar/aplicar el registro del pago faltante de Gabriela Estefania Vargas Ramirez (${e && e.message}). La transacción se revirtió completa: no se registró ningún pago y la cartera 8 sigue como estaba.`,
              `no aplicado 2026-12-28: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-pago-gabriela] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-28 — Cartera 4 (Nathanael Candelario): CINCO
// partidas ordenadas por Víctor tras el cruce pago por pago contra
// la hoja del empleador «Gestión de cobranza» (corte 2026-12-24).
// (1) Miguel Angel Gonzalez Rodriguez (212): la hoja trae su pago
// del 2026-12-11 de $220.00 y la app NO lo trae: se registra con
// esa fecha. (2) Petrona Lazaro Mateo (216): igual, su pago del
// 2026-12-11 de $165.00. (3) Apolonia Santiago Torres (220): igual,
// su pago del 2026-12-11 de $275.00. (4) Bella Rosenda Martinez
// Hernandez (553): su crédito quedó capturado por $4,000 con cuota
// de $220 (total $5,500) y el real, como trae la hoja, es de
// $4,500 con cuota de $248 (total $6,200 = 25 × $248, interés
// $1,700, factor 6200/4500): se corrige el crédito y su desembolso
// (como en el fix de Karina de 2026-12-09), su pago del 2026-12-23
// de $440.00 a $496.00 (2 × $248) y su pago de HOY 2026-12-28 de
// $220.00 a $248.00 (orden expresa de Víctor: también se ajusta el
// de hoy; el recaudado de hoy de la cartera sube $28.00). (5)
// Gregoria Hipolito de la Cruz (593), crédito nuevo creado hoy con
// desembolso 2026-12-21 por $3,000 (cuota $165, total $4,125), sin
// ningún pago en la app: se registran los dos pagos que la hoja ya
// le trae, $165.00 del 2026-12-22 y $330.00 del 2026-12-23.
//
// Los insertos van directo con la convención del historial
// importado y de los fixes anteriores (applied=1, metodo
// 'efectivo', sin «saldo de antes»), sin pasar por la validación
// de pago de caja, quitando la marca «No dio pago» de ese día si
// la hubiera, y la cadena de «saldo de antes» de cada cliente se
// recalcula para que quede continua. Las ediciones de Bella
// reemplazan el monto (mecánica de «Editar pago», nunca se suma)
// y ajustan su desglose efectivo/transferencia en el mismo monto.
//
// GUARDIAS por partida (el estado vivo debe coincidir EXACTO con
// el verificado hoy, 2026-12-28, en los estados de cuenta): el
// cliente existe, es de la cartera 4, su nombre coincide (se
// tolera una errata de captura de hasta 2 letras), su crédito
// sigue activo, su fecha de desembolso, monto otorgado, cuota y
// saldo vivo son los verificados, la suma de sus pagos aplicados
// es la verificada, los días a insertar NO traen ya ningún pago
// aplicado, los pagos a editar son exactamente uno por día con
// el monto verificado (y el de hoy de Bella en transferencia), el
// desembolso de Bella es el verificado, Bella no trae
// condonaciones, y la cadena de «saldo de antes» actual de cada
// cliente es continua (si trae una discontinuidad, la cadena no
// se puede recalcular segura y no se toca).
//
// Cada partida corre con su propio SAVEPOINT: la que no cumpla
// sus guardias se OMITE sola, con su causa exacta asentada en la
// bitácora de la cartera 4, y las demás aplican. El veredicto
// completo (las cinco partidas) queda en la bitácora de la
// cartera 4 en la misma transacción que la marca de
// idempotencia, porque los logs de Render no son accesibles. NO
// se toca a ningún otro cliente ni cartera, ni cajas (no se abre
// ni se cierra ninguna: la app está EN USO), ni movimientos, ni
// otros desembolsos, ni condonaciones, ni marcas de adelanto.
// Corre UNA sola vez (marca en config). SW a v79.
{
  const MARCA_FIX_N4 = 'fix_ajustes_nathanael_20261228';
  const yaN4 = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_N4);
  if (!yaN4) {
    const PID_N4 = 4;
    // Partidas de REGISTRO de pagos faltantes (insertos).
    const CASOS_N4 = [
      { id: 212, nombre: 'Miguel Angel Gonzalez Rodriguez', fecha: '2026-11-25', monto: 400000, cuota: 22000, pagadoActual: 440000, saldoActual: 110000, saldoFinal: 88000,
        inserts: [{ day_key: '2026-12-11', monto: 22000 }] },
      { id: 216, nombre: 'Petrona Lazaro Mateo', fecha: '2026-11-27', monto: 300000, cuota: 16500, pagadoActual: 297000, saldoActual: 115500, saldoFinal: 99000,
        inserts: [{ day_key: '2026-12-11', monto: 16500 }] },
      { id: 220, nombre: 'Apolonia Santiago Torres', fecha: '2026-12-02', monto: 500000, cuota: 27500, pagadoActual: 412500, saldoActual: 275000, saldoFinal: 247500,
        inserts: [{ day_key: '2026-12-11', monto: 27500 }] },
      { id: 593, nombre: 'Gregoria Hipolito de la Cruz', fecha: '2026-12-21', monto: 300000, cuota: 16500, pagadoActual: 0, saldoActual: 412500, saldoFinal: 363000,
        inserts: [{ day_key: '2026-12-22', monto: 16500 }, { day_key: '2026-12-23', monto: 33000 }] },
    ];
    // Partida de Bella: cambio de crédito + dos ediciones de pago.
    const BELLA_N4 = { id: 553, nombre: 'Bella Rosenda Martinez Hernandez',
      montoAntes: 400000, cuotaAntes: 22000, saldoActual: 484000, pagadoActual: 66000,
      montoDespues: 450000, cuotaDespues: 24800, saldoFinal: 545600, pagadoFinal: 74400,
      disbAntes: { monto: 400000, saldo: 550000, cuota: 22000 },
      disbDespues: { monto: 450000, saldo: 620000, cuota: 24800 },
      ediciones: [
        { day_key: '2026-12-23', montoAntes: 44000, montoDespues: 49600 },
        { day_key: '2026-12-28', montoAntes: 22000, montoDespues: 24800, debeSer: 'transferencia' },
      ] };
    const FACTOR_BELLA_N4 = 620000 / 450000;
    const victorN4 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidN4 = victorN4 ? victorN4.id : null;
    const dineroN4 = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normN4 = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    // Distancia de Levenshtein, solo para tolerar una errata de
    // captura en el nombre asentado en la app (como en los fixes
    // anteriores).
    const distN4 = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const nombreOkN4 = (cli, nombre) => normN4(cli.name) === normN4(nombre) || distN4(normN4(cli.name), normN4(nombre)) <= 2;
    const asentarN4 = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidN4, 'victor', PID_N4, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_N4, marcaValor);
    };
    const asentarCliN4 = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidN4, 'victor', PID_N4, cliId, accion, detalle);
    };
    // Camina los pagos aplicados del cliente en orden cronológico
    // (day_key, id) y devuelve, por pago, el «saldo de antes» que
    // le corresponde si la cadena es solo de pagos, anclada en
    // (saldoFinal + suma de pagos). Sirve para verificar la cadena
    // actual y para recalcularla después del ajuste.
    const cadenaN4 = (cliId, saldoFinal) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      const suma = rows.reduce((s, p) => s + p.amount_cents, 0);
      let corre = saldoFinal + suma;
      const esperado = new Map();
      for (const p of rows) { esperado.set(p.id, corre); corre -= p.amount_cents; }
      return { rows, esperado, cierra: corre };
    };
    const cadenaRotaN4 = (cli) => {
      const { rows, esperado } = cadenaN4(cli.id, cli.saldo_cents);
      return rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== esperado.get(p.id)) || null;
    };
    // Modo de un pago según su desglose efectivo/transferencia
    // (misma lectura que el fix de Virginia): 'simple' si no trae
    // desglose, 'efectivo' o 'transferencia' si el desglose suma
    // el monto por un solo medio; null si no cuadra.
    const modoPagoN4 = (p) => {
      const ef = p.efectivo_cents, tr = p.transferencia_cents;
      if (ef == null && tr == null) return 'simple';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (ef || 0) > 0 && !(tr || 0)) return 'efectivo';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (tr || 0) > 0 && !(ef || 0)) return 'transferencia';
      return null;
    };
    const recalcularCadenaN4 = (cliId, saldoFinal, cuota) => {
      const rec = cadenaN4(cliId, saldoFinal);
      const upd = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
      let reparados = 0;
      for (const p of rec.rows) {
        if (p.saldo_antes_cents != null) {
          const nuevoAntes = rec.esperado.get(p.id);
          upd.run(nuevoAntes, Math.round((nuevoAntes / cuota) * 100) / 100, p.id);
          reparados += 1;
        }
      }
      return { reparados, rec };
    };
    try {
      const antesN4 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_N4);
      const cajaN4 = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_N4);
      const aplicadasN4 = [], saltadasN4 = [];
      const porDiaN4 = new Map();
      let bellaAplicadaN4 = false;
      const sumarDiaN4 = (dia, monto) => porDiaN4.set(dia, (porDiaN4.get(dia) || 0) + monto);
      db.tx(() => {
        const insPagoN4 = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')");
        const delMarcaN4 = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'");
        // ============ Partidas de registro (insertos) ============
        for (const caso of CASOS_N4) {
          let razon = '';
          const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(caso.id);
          if (!cli) razon = `no existe el cliente ${caso.id}`;
          else if (cli.portfolio_id !== PID_N4) razon = `el cliente ${caso.id} está en la cartera ${cli.portfolio_id} y no en la 4: no es el caso verificado`;
          else if (!nombreOkN4(cli, caso.nombre)) razon = `el cliente ${caso.id} se llama «${cli.name}» y no «${caso.nombre}»: no es el caso verificado`;
          else if (cli.termino_day_key) razon = `su crédito ya terminó (el ${cli.termino_day_key}) y no se toca`;
          else if (cli.fecha_desembolso !== caso.fecha) razon = `su fecha de desembolso es ${cli.fecha_desembolso} y no ${caso.fecha} (la verificada): no es el caso verificado`;
          else if (cli.monto_otorgado_cents !== caso.monto) razon = `su monto otorgado es ${dineroN4(cli.monto_otorgado_cents)} y no ${dineroN4(caso.monto)} (el verificado): no es el caso verificado`;
          else if (cli.cuota_cents !== caso.cuota) razon = `su cuota es ${dineroN4(cli.cuota_cents)} y no ${dineroN4(caso.cuota)} (la verificada): no es el caso verificado`;
          else if (cli.saldo_cents !== caso.saldoActual) razon = `su saldo vivo es ${dineroN4(cli.saldo_cents)} y no ${dineroN4(caso.saldoActual)} (el verificado): algo cambió después de la verificación`;
          else {
            const suma = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
            if (suma.s !== caso.pagadoActual) razon = `sus pagos aplicados suman ${dineroN4(suma.s)} en ${suma.n} pago(s) y el caso verificado es ${dineroN4(caso.pagadoActual)}: algo cambió después de la verificación`;
            else {
              for (const ins of caso.inserts) {
                const n = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, ins.day_key).n;
                if (n > 0) { razon = `ya trae ${n} pago(s) con dinero aplicado(s) el ${ins.day_key} y el caso verificado es que ese día no trae ninguno: no se duplica`; break; }
              }
              if (!razon) {
                const roto = cadenaRotaN4(cli);
                if (roto) razon = `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroN4(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroN4(cadenaN4(cli.id, cli.saldo_cents).esperado.get(roto.id))}): su historial no es solo de pagos y el ajuste seguro no aplica directo; no se toca`;
              }
            }
          }
          if (razon) {
            saltadasN4.push(`${caso.nombre} — ${razon}`);
            asentarCliN4(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Nathanael contra la hoja del empleador',
              `Orden de Víctor (2026-12-28): registrar el/los pago(s) faltante(s) de ${caso.nombre} que trae la hoja del empleador (${caso.inserts.map((i) => `${dineroN4(i.monto)} del ${i.day_key}`).join(' y ')}). No aplicado: ${razon}. No se registró ningún pago suyo y su saldo sigue en ${dineroN4(caso.saldoActual)}.`);
            continue;
          }
          const spN4 = `sp_n4_${caso.id}`;
          db.exec(`SAVEPOINT ${spN4}`);
          try {
            let marcasQuitadas = 0;
            for (const ins of caso.inserts) {
              insPagoN4.run(cli.id, PID_N4, ins.day_key, ins.monto);
              marcasQuitadas += delMarcaN4.run(cli.id, ins.day_key).changes;
              sumarDiaN4(ins.day_key, ins.monto);
            }
            const { reparados } = recalcularCadenaN4(cli.id, caso.saldoFinal, caso.cuota);
            const cuotasFinal = caso.saldoFinal === 0 ? 0 : Math.round((caso.saldoFinal / caso.cuota) * 100) / 100;
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(caso.saldoFinal, cuotasFinal, cli.id);
            // ---------- Reverificación ----------
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
            if (cliN.saldo_cents !== caso.saldoFinal) throw new Error(`su saldo quedó en ${dineroN4(cliN.saldo_cents)} y no en ${dineroN4(caso.saldoFinal)}`);
            for (const ins of caso.inserts) {
              const reg = db.prepare("SELECT id FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(cli.id, ins.day_key, ins.monto);
              if (!reg) throw new Error(`el pago insertado de ${dineroN4(ins.monto)} del ${ins.day_key} no quedó registrado`);
            }
            const sumaEsp = caso.pagadoActual + caso.inserts.reduce((s, i) => s + i.monto, 0);
            const sumaN = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
            if (sumaN.s !== sumaEsp) throw new Error(`sus pagos aplicados quedaron sumando ${dineroN4(sumaN.s)} y debían quedar en ${dineroN4(sumaEsp)}`);
            const ver = cadenaN4(cli.id, caso.saldoFinal);
            const rotoN = ver.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== ver.esperado.get(p.id));
            if (rotoN) throw new Error(`su cadena recalculada no cierra (el pago #${rotoN.id} del ${rotoN.day_key} trae ${dineroN4(rotoN.saldo_antes_cents)} y correspondería ${dineroN4(ver.esperado.get(rotoN.id))})`);
            if (ver.cierra !== caso.saldoFinal) throw new Error(`su cadena cierra en ${dineroN4(ver.cierra)} y no en su saldo final ${dineroN4(caso.saldoFinal)}`);
            const descIns = caso.inserts.map((i) => `se registró su pago faltante de ${dineroN4(i.monto)} con fecha ${i.day_key} (la de la hoja), en efectivo, con la convención de inserto de los fixes anteriores (sin saldo de antes)`).join('; ');
            asentarCliN4(cli.id, 'Registró el/los pago(s) faltante(s) contra la hoja del empleador',
              `Ajuste contra la hoja del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-28, cruce pago por pago al corte 2026-12-24): ${descIns}. Saldo: de ${dineroN4(caso.saldoActual)} a ${dineroN4(caso.saldoFinal)} (el de la hoja).${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) «No dio pago» de los días registrados.` : ''}${reparados ? ` Se recalculó el «saldo de antes» de ${reparados} pago(s) para que su cadena quede continua.` : ''} No se tocó ningún otro pago suyo.`);
            db.exec(`RELEASE ${spN4}`);
            aplicadasN4.push(`${caso.nombre}: ${caso.inserts.map((i) => `pago de ${dineroN4(i.monto)} del ${i.day_key} registrado`).join('; ')} → saldo ${dineroN4(caso.saldoFinal)}`);
          } catch (eCli) {
            db.exec(`ROLLBACK TO ${spN4}`);
            db.exec(`RELEASE ${spN4}`);
            const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eCli && eCli.message}`;
            saltadasN4.push(`${caso.nombre} — ${causa}`);
            asentarCliN4(cli.id, 'No aplicó una partida del ajuste de la cartera de Nathanael contra la hoja del empleador',
              `Orden de Víctor (2026-12-28): registrar el/los pago(s) faltante(s) de ${caso.nombre} que trae la hoja del empleador. No aplicado: ${causa}. No se registró ningún pago suyo y su saldo sigue en ${dineroN4(caso.saldoActual)}.`);
          }
        }
        // ============ Partida de Bella (cambio de crédito) ============
        {
          const B = BELLA_N4;
          let razon = '';
          let planB = null;
          const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(B.id);
          if (!cli) razon = `no existe el cliente ${B.id}`;
          else if (cli.portfolio_id !== PID_N4) razon = `el cliente ${B.id} está en la cartera ${cli.portfolio_id} y no en la 4: no es el caso verificado`;
          else if (!nombreOkN4(cli, B.nombre)) razon = `el cliente ${B.id} se llama «${cli.name}» y no «${B.nombre}»: no es el caso verificado`;
          else if (cli.termino_day_key) razon = `su crédito ya terminó (el ${cli.termino_day_key}) y no se toca`;
          else if (cli.monto_otorgado_cents !== B.montoAntes) razon = `su monto otorgado es ${dineroN4(cli.monto_otorgado_cents)} y no ${dineroN4(B.montoAntes)} (el verificado): no es el caso verificado`;
          else if (cli.cuota_cents !== B.cuotaAntes) razon = `su cuota es ${dineroN4(cli.cuota_cents)} y no ${dineroN4(B.cuotaAntes)} (la verificada): no es el caso verificado`;
          else if (cli.saldo_cents !== B.saldoActual) razon = `su saldo vivo es ${dineroN4(cli.saldo_cents)} y no ${dineroN4(B.saldoActual)} (el verificado): algo cambió después de la verificación`;
          else {
            const suma = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
            if (suma.s !== B.pagadoActual || suma.n !== B.ediciones.length) razon = `sus pagos aplicados suman ${dineroN4(suma.s)} en ${suma.n} pago(s) y el caso verificado es ${dineroN4(B.pagadoActual)} en ${B.ediciones.length}: algo cambió después de la verificación`;
            else {
              const nCond = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
              if (nCond > 0) razon = `trae ${nCond} condonación(es) y el caso verificado es que no trae ninguna: su historial no es solo de pagos y no se toca`;
              else {
                planB = { anclas: [] };
                for (const ed of B.ediciones) {
                  const filas = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? ORDER BY id').all(cli.id, ed.day_key);
                  if (filas.length !== 1 || filas[0].amount_cents !== ed.montoAntes) {
                    razon = `su(s) pago(s) aplicado(s) del ${ed.day_key} en la app son ${filas.length ? filas.map((p) => dineroN4(p.amount_cents)).join(' + ') : 'ninguno'}: no es el caso verificado de un solo pago de ${dineroN4(ed.montoAntes)} y no se toca`;
                    break;
                  }
                  const modo = modoPagoN4(filas[0]);
                  if (!modo) { razon = `el pago del ${ed.day_key} trae un desglose efectivo/transferencia (${dineroN4(filas[0].efectivo_cents || 0)} / ${dineroN4(filas[0].transferencia_cents || 0)}) que no cuadra con su monto de ${dineroN4(filas[0].amount_cents)}: no se toca`; break; }
                  if (ed.debeSer && modo !== 'simple' && modo !== ed.debeSer) { razon = `su pago del ${ed.day_key} es por ${modo} y el caso verificado es que es por ${ed.debeSer}: no se toca`; break; }
                  if (ed.debeSer === 'transferencia' && modo === 'simple' && filas[0].metodo !== 'transferencia') { razon = `su pago del ${ed.day_key} no trae medio asentado como transferencia (metodo: ${filas[0].metodo || 'sin medio'}) y el caso verificado es que es por transferencia: no se toca`; break; }
                  planB.anclas.push({ ed, pago: filas[0], modo });
                }
                if (!razon) {
                  const disbs = db.prepare('SELECT * FROM disbursements WHERE client_id = ? AND fecha_desembolso = ? ORDER BY id').all(cli.id, cli.fecha_desembolso);
                  if (disbs.length !== 1) razon = `sus desembolsos con fecha ${cli.fecha_desembolso} son ${disbs.length} y el caso verificado es exactamente uno: no se toca`;
                  else if (disbs[0].monto_cents !== B.disbAntes.monto || disbs[0].saldo_cents !== B.disbAntes.saldo || disbs[0].cuota_cents !== B.disbAntes.cuota) razon = `su desembolso trae monto ${dineroN4(disbs[0].monto_cents)}, saldo ${dineroN4(disbs[0].saldo_cents)} y cuota ${dineroN4(disbs[0].cuota_cents)} y el caso verificado es ${dineroN4(B.disbAntes.monto)} / ${dineroN4(B.disbAntes.saldo)} / ${dineroN4(B.disbAntes.cuota)}: no se toca`;
                  else planB.disb = disbs[0];
                }
                if (!razon) {
                  const roto = cadenaRotaN4(cli);
                  if (roto) razon = `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroN4(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroN4(cadenaN4(cli.id, cli.saldo_cents).esperado.get(roto.id))}): su historial no es solo de pagos y el ajuste seguro no aplica directo; no se toca`;
                }
              }
            }
          }
          if (razon) {
            saltadasN4.push(`${B.nombre} — ${razon}`);
            asentarCliN4(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Nathanael contra la hoja del empleador',
              `Orden de Víctor (2026-12-28): el crédito de ${B.nombre} queda como trae la hoja del empleador (monto ${dineroN4(B.montoDespues)}, cuota ${dineroN4(B.cuotaDespues)}, total ${dineroN4(B.disbDespues.saldo)}), con su pago del 2026-12-23 en ${dineroN4(B.ediciones[0].montoDespues)} y su pago de hoy 2026-12-28 en ${dineroN4(B.ediciones[1].montoDespues)}. No aplicado: ${razon}. Su crédito y sus pagos siguen como estaban (monto ${dineroN4(B.montoAntes)}, cuota ${dineroN4(B.cuotaAntes)}, saldo ${dineroN4(B.saldoActual)}).`);
          } else {
            const spB = 'sp_n4_bella';
            db.exec(`SAVEPOINT ${spB}`);
            try {
              for (const anc of planB.anclas) {
                db.prepare('UPDATE payments SET amount_cents = ? WHERE id = ?').run(anc.ed.montoDespues, anc.pago.id);
                if (anc.modo === 'efectivo') db.prepare('UPDATE payments SET efectivo_cents = ?, transferencia_cents = 0 WHERE id = ?').run(anc.ed.montoDespues, anc.pago.id);
                if (anc.modo === 'transferencia') db.prepare('UPDATE payments SET transferencia_cents = ?, efectivo_cents = 0 WHERE id = ?').run(anc.ed.montoDespues, anc.pago.id);
                sumarDiaN4(anc.ed.day_key, anc.ed.montoDespues - anc.ed.montoAntes);
              }
              const cuotasFinalB = Math.round((B.saldoFinal / B.cuotaDespues) * 100) / 100;
              db.prepare('UPDATE clients SET monto_otorgado_cents = ?, cuota_cents = ?, saldo_cents = ?, cuotas_restantes = ?, factor = ? WHERE id = ?')
                .run(B.montoDespues, B.cuotaDespues, B.saldoFinal, cuotasFinalB, FACTOR_BELLA_N4, cli.id);
              db.prepare('UPDATE disbursements SET monto_cents = ?, saldo_cents = ?, cuota_cents = ?, factor = ? WHERE id = ?')
                .run(B.disbDespues.monto, B.disbDespues.saldo, B.disbDespues.cuota, FACTOR_BELLA_N4, planB.disb.id);
              const { reparados } = recalcularCadenaN4(cli.id, B.saldoFinal, B.cuotaDespues);
              // ---------- Reverificación ----------
              const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
              if (cliN.monto_otorgado_cents !== B.montoDespues || cliN.cuota_cents !== B.cuotaDespues || cliN.saldo_cents !== B.saldoFinal) throw new Error(`su crédito quedó en monto ${dineroN4(cliN.monto_otorgado_cents)}, cuota ${dineroN4(cliN.cuota_cents)} y saldo ${dineroN4(cliN.saldo_cents)} y debía quedar en ${dineroN4(B.montoDespues)} / ${dineroN4(B.cuotaDespues)} / ${dineroN4(B.saldoFinal)}`);
              if (Math.abs(Number(cliN.factor) - FACTOR_BELLA_N4) > 1e-9) throw new Error(`su factor quedó en ${cliN.factor} y no en el del crédito corregido`);
              for (const anc of planB.anclas) {
                const ed = db.prepare('SELECT * FROM payments WHERE id = ?').get(anc.pago.id);
                if (!ed || ed.amount_cents !== anc.ed.montoDespues) throw new Error(`su pago del ${anc.ed.day_key} no quedó en ${dineroN4(anc.ed.montoDespues)}`);
                if (anc.modo === 'efectivo' && ed.efectivo_cents !== anc.ed.montoDespues) throw new Error(`el desglose en efectivo de su pago del ${anc.ed.day_key} no quedó en ${dineroN4(anc.ed.montoDespues)}`);
                if (anc.modo === 'transferencia' && ed.transferencia_cents !== anc.ed.montoDespues) throw new Error(`el desglose en transferencia de su pago del ${anc.ed.day_key} no quedó en ${dineroN4(anc.ed.montoDespues)}`);
              }
              const sumaN = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
              if (sumaN.s !== B.pagadoFinal) throw new Error(`sus pagos aplicados quedaron sumando ${dineroN4(sumaN.s)} y debían quedar en ${dineroN4(B.pagadoFinal)}`);
              const disbN = db.prepare('SELECT * FROM disbursements WHERE id = ?').get(planB.disb.id);
              if (disbN.monto_cents !== B.disbDespues.monto || disbN.saldo_cents !== B.disbDespues.saldo || disbN.cuota_cents !== B.disbDespues.cuota) throw new Error('su desembolso no quedó con los valores del crédito corregido');
              const ver = cadenaN4(cli.id, B.saldoFinal);
              const rotoN = ver.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== ver.esperado.get(p.id));
              if (rotoN) throw new Error(`su cadena recalculada no cierra (el pago #${rotoN.id} del ${rotoN.day_key} trae ${dineroN4(rotoN.saldo_antes_cents)} y correspondería ${dineroN4(ver.esperado.get(rotoN.id))})`);
              if (ver.cierra !== B.saldoFinal) throw new Error(`su cadena cierra en ${dineroN4(ver.cierra)} y no en su saldo final ${dineroN4(B.saldoFinal)}`);
              asentarCliN4(cli.id, 'Corrigió el crédito contra la hoja del empleador',
                `Ajuste contra la hoja del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-28): su crédito quedó como trae la hoja: monto ${dineroN4(B.montoAntes)} → ${dineroN4(B.montoDespues)}, cuota ${dineroN4(B.cuotaAntes)} → ${dineroN4(B.cuotaDespues)}, total ${dineroN4(B.disbAntes.saldo)} → ${dineroN4(B.disbDespues.saldo)} (interés ${dineroN4(B.disbDespues.saldo - B.montoDespues)}); su desembolso quedó con los mismos valores. Su pago del 2026-12-23 se editó de ${dineroN4(B.ediciones[0].montoAntes)} a ${dineroN4(B.ediciones[0].montoDespues)} y su pago de hoy 2026-12-28 de ${dineroN4(B.ediciones[1].montoAntes)} a ${dineroN4(B.ediciones[1].montoDespues)} (el monto se reemplaza, como «Editar pago»). Saldo: de ${dineroN4(B.saldoActual)} a ${dineroN4(B.saldoFinal)}.${reparados ? ` Se recalculó el «saldo de antes» de ${reparados} pago(s) con la cuota nueva para que su cadena quede continua.` : ''} No se tocó ningún otro pago suyo.`);
              db.exec(`RELEASE ${spB}`);
              bellaAplicadaN4 = true;
              aplicadasN4.push(`${B.nombre}: crédito corregido a monto ${dineroN4(B.montoDespues)}, cuota ${dineroN4(B.cuotaDespues)} y total ${dineroN4(B.disbDespues.saldo)}; pago del 2026-12-23 a ${dineroN4(B.ediciones[0].montoDespues)} y pago de hoy 2026-12-28 a ${dineroN4(B.ediciones[1].montoDespues)} → saldo ${dineroN4(B.saldoFinal)}`);
            } catch (eB) {
              db.exec(`ROLLBACK TO ${spB}`);
              db.exec(`RELEASE ${spB}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eB && eB.message}`;
              saltadasN4.push(`${B.nombre} — ${causa}`);
              asentarCliN4(cli.id, 'No aplicó una partida del ajuste de la cartera de Nathanael contra la hoja del empleador',
                `Orden de Víctor (2026-12-28): el crédito de ${B.nombre} queda como trae la hoja del empleador (monto ${dineroN4(B.montoDespues)}, cuota ${dineroN4(B.cuotaDespues)}, total ${dineroN4(B.disbDespues.saldo)}). No aplicado: ${causa}. Su crédito y sus pagos siguen como estaban (monto ${dineroN4(B.montoAntes)}, cuota ${dineroN4(B.cuotaAntes)}, saldo ${dineroN4(B.saldoActual)}).`);
            }
          }
        }
        // ---------- Veredicto general (siempre, en la misma
        // transacción que la marca) ----------
        const despuesN4 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_N4);
        const diasN4 = [...porDiaN4.entries()].sort().map(([f, m]) => `${f}: ${m >= 0 ? '+' : '−'}${dineroN4(Math.abs(m))}`).join('; ');
        const detalleN4 = [
          'Orden de Víctor (2026-12-28), tras el cruce pago por pago contra la hoja del empleador «Gestión de cobranza» (corte 2026-12-24): CINCO partidas de la cartera 4 (Nathanael Candelario). Se registran los pagos del 2026-12-11 que la hoja trae y la app no (Miguel Angel Gonzalez Rodriguez $220.00, Petrona Lazaro Mateo $165.00 y Apolonia Santiago Torres $275.00); el crédito de Bella Rosenda Martinez Hernandez queda como trae la hoja (monto $4,500.00, cuota $248.00, total $6,200.00), con su pago del 2026-12-23 en $496.00 y su pago de hoy 2026-12-28 en $248.00; y a Gregoria Hipolito de la Cruz (crédito nuevo, desembolso 2026-12-21) se le registran los dos pagos que la hoja ya le trae ($165.00 del 2026-12-22 y $330.00 del 2026-12-23).',
          `Aplicadas (${aplicadasN4.length} de 5): ${aplicadasN4.length ? aplicadasN4.join(' · ') : 'ninguna'}.`,
          saltadasN4.length ? `Omitidas (${saltadasN4.length}): ${saltadasN4.join(' · ')}.` : 'Sin partidas omitidas.',
          diasN4 ? `Recaudado que cambia en los Cortes por día: ${diasN4}.` : 'Ningún Corte cambió.',
          bellaAplicadaN4 ? `Desembolsado que cambia en el Corte del día del desembolso de Bella: +${dineroN4(50000)} (su desembolso queda en ${dineroN4(BELLA_N4.montoDespues)}, como trae la hoja).` : 'El desembolso de Bella no cambió (su partida no aplicó).',
          `Cartera 4 antes: ${antesN4.n} créditos activos, ${dineroN4(antesN4.s)} de saldo. Después: ${despuesN4.n} créditos activos, ${dineroN4(despuesN4.s)} de saldo.`,
          `Caja de la cartera 4 al aplicar: ${cajaN4 ? `abierta con día ${cajaN4.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni otros desembolsos, ni condonaciones, ni marcas de adelanto.',
        ].join(' ');
        asentarN4(aplicadasN4.length ? 'Aplicó el ajuste de cinco partidas de la cartera de Nathanael contra la hoja del empleador' : 'No aplicó el ajuste de cinco partidas de la cartera de Nathanael contra la hoja del empleador',
          detalleN4,
          aplicadasN4.length
            ? `aplicado 2026-12-28: ${aplicadasN4.length} de 5 partidas ajustadas a la hoja del empleador (3 pagos del 2026-12-11 registrados, crédito de Bella corregido a $4,500/$248/$6,200 con sus pagos del 23 y 28/12, y 2 pagos de Gregoria registrados); omitidas: ${saltadasN4.length}; cartera 4 queda con ${despuesN4.n} activos y ${dineroN4(despuesN4.s)} de saldo`
            : `no aplicado 2026-12-28: ninguna partida cumplió sus guardias (${saltadasN4.map((s) => s.split(' — ')[0]).join(', ')}); cartera 4 queda con ${despuesN4.n} activos y ${dineroN4(despuesN4.s)} de saldo`);
        console.log(`[fix-ajustes-nathanael] Aplicadas ${aplicadasN4.length} de 5; omitidas ${saltadasN4.length}. Cartera 4: ${despuesN4.n} activos, ${dineroN4(despuesN4.s)}.`);
      });
    } catch (e) {
      console.error('[fix-ajustes-nathanael] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_N4)) {
          db.tx(() => {
            asentarN4('No aplicó el ajuste de cinco partidas de la cartera de Nathanael contra la hoja del empleador',
              `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se registró, editó ni corrigió ningún pago ni crédito y la cartera 4 sigue como estaba.`,
              `no aplicado 2026-12-28: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-ajustes-nathanael] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-28 — Cartera 6 (Jorge Borvonio): CUATRO partidas
// ordenadas por Víctor tras el cruce pago por pago contra la hoja
// del empleador «Gestión de cobranza» (corte 2026-12-24): la app
// debe quedar como trae la hoja.
// (1) Jose Luis Barragan Hernandez (230): la hoja trae su pago del
// 2026-12-21 de $100.00 y la app trae ese día marca «No dio pago»:
// se registra el pago con esa fecha y se quita la marca.
// (2) Luis Angel San Juan Saldivar (225): la app trae un pago de
// $220.00 el 2026-12-10 que la hoja NO trae; la hoja lo trae el
// 2026-12-11 y además trae $200.00 el 2026-12-21 que la app no
// trae: se MUEVE el pago del 10/12 al 11/12 (mismo folio y medio)
// y se registra el de $200.00 del 21/12.
// (3) Isidro Rodriguez Aguilar (484): el 2026-12-22 la app trae un
// pago de $165.00 y la hoja trae $330.00: se EDITA el pago a
// $330.00 (se reemplaza el monto, como «Editar pago», no se suma
// un segundo pago).
// (4) Fernando David Albino Ortiz (253): Víctor falló que «es
// crédito normal». La app lo trae como crédito especial (monto
// $2,000, cuota $110, total $2,970 = interés $970) y TERMINADO el
// 2026-12-21 con $2,970 pagados; la hoja lo trae como Diario
// normal (total $2,750 = interés $750, 37.5%) con 14 pagos que
// suman $2,530 y saldo $220. Se convierte el crédito a normal
// (total $2,750, factor 1.375, 25 pagos), se eliminan sus pagos
// del 03/12, 04/12 y 10/12 ($110 c/u, que la hoja no trae), se
// editan el del 08/12 ($550 → $440) y el del 14/12 ($220 → $110),
// se registra el del 22/12 ($110, que la hoja trae y la app no), y
// el crédito queda ACTIVO con saldo $220 (se revierte su término).
//
// Los insertos van directo con la convención del historial
// importado y de los fixes anteriores (applied=1, metodo
// 'efectivo', sin «saldo de antes»), sin pasar por la validación
// de pago de caja, quitando la marca «No dio pago» del día si la
// hubiera, y la cadena de «saldo de antes» de cada cliente se
// recalcula para que quede continua. Las ediciones reemplazan el
// monto (mecánica de «Editar pago», nunca se suma) y ajustan el
// desglose efectivo/transferencia en el mismo monto.
//
// GUARDIAS por partida (el estado vivo debe coincidir EXACTO con
// el verificado hoy, 2026-12-28, en los estados de cuenta): el
// cliente existe, es de la cartera 6, su nombre coincide (se
// tolera una errata de captura de hasta 2 letras), su fecha de
// desembolso, monto otorgado, cuota y saldo vivo son los
// verificados, la suma de sus pagos aplicados es la verificada,
// los días a insertar NO traen ya ningún pago aplicado, los pagos
// a editar/mover/eliminar son exactamente uno por día con el
// monto verificado, Fernando sigue terminado el 2026-12-21 sin
// condonación y su desembolso es el verificado, y la cadena de
// «saldo de antes» actual de cada cliente es continua (si trae
// una discontinuidad, la cadena no se puede recalcular segura y
// no se toca).
//
// Cada partida corre con su propio SAVEPOINT: la que no cumpla
// sus guardias se OMITE sola, con su causa exacta asentada en la
// bitácora de la cartera 6, y las demás aplican. El veredicto
// completo (las cuatro partidas) queda en la bitácora de la
// cartera 6 en la misma transacción que la marca de
// idempotencia, porque los logs de Render no son accesibles. NO
// se toca a ningún otro cliente ni cartera, ni cajas (no se abre
// ni se cierra ninguna: la app está EN USO), ni movimientos, ni
// otros desembolsos, ni condonaciones, ni marcas de adelanto.
// Corre UNA sola vez (marca en config). SW a v80.
{
  const MARCA_FIX_J6 = 'fix_ajustes_jorge_20261228';
  const yaJ6 = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_J6);
  if (!yaJ6) {
    const PID_J6 = 6;
    const JL_J6 = { id: 230, nombre: 'Jose Luis Barragan Hernandez', fecha: '2026-11-04', monto: 500000, cuota: 27500, pagadoActual: 279500, saldoActual: 408000, saldoFinal: 398000,
      insert: { day_key: '2026-12-21', monto: 10000 } };
    const LA_J6 = { id: 225, nombre: 'Luis Angel San Juan Saldivar', fecha: '2026-11-02', monto: 400000, cuota: 22000, pagadoActual: 381000, saldoActual: 169000, saldoFinal: 149000,
      mover: { de: '2026-12-10', a: '2026-12-11', monto: 22000 },
      insert: { day_key: '2026-12-21', monto: 20000 } };
    const IS_J6 = { id: 484, nombre: 'Isidro Rodriguez Aguilar', fecha: '2026-12-14', monto: 300000, cuota: 16500, pagadoActual: 132000, saldoActual: 280500, saldoFinal: 264000, pagadoFinal: 148500,
      edicion: { day_key: '2026-12-22', montoAntes: 16500, montoDespues: 33000 } };
    const FE_J6 = { id: 253, nombre: 'Fernando David Albino Ortiz', fecha: '2026-11-24', monto: 200000, cuota: 11000, pagadoActual: 297000, saldoActual: 0, nPagosActual: 16, terminoDia: '2026-12-21',
      totalAntes: 297000, totalDespues: 275000, pagadoFinal: 253000, saldoFinal: 22000,
      disbAntes: { monto: 200000, saldo: 297000, cuota: 11000 },
      disbDespues: { monto: 200000, saldo: 275000, cuota: 11000 },
      eliminar: [
        { day_key: '2026-12-03', monto: 11000 },
        { day_key: '2026-12-04', monto: 11000 },
        { day_key: '2026-12-10', monto: 11000 },
      ],
      ediciones: [
        { day_key: '2026-12-08', montoAntes: 55000, montoDespues: 44000 },
        { day_key: '2026-12-14', montoAntes: 22000, montoDespues: 11000 },
      ],
      insert: { day_key: '2026-12-22', monto: 11000 } };
    const FACTOR_FE_J6 = 275000 / 200000;
    const victorJ6 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidJ6 = victorJ6 ? victorJ6.id : null;
    const dineroJ6 = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normJ6 = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    // Distancia de Levenshtein, solo para tolerar una errata de
    // captura en el nombre asentado en la app (como en los fixes
    // anteriores).
    const distJ6 = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const nombreOkJ6 = (cli, nombre) => normJ6(cli.name) === normJ6(nombre) || distJ6(normJ6(cli.name), normJ6(nombre)) <= 2;
    const asentarJ6 = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidJ6, 'victor', PID_J6, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_J6, marcaValor);
    };
    const asentarCliJ6 = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidJ6, 'victor', PID_J6, cliId, accion, detalle);
    };
    // Camina los pagos aplicados del cliente en orden cronológico
    // (day_key, id) y devuelve, por pago, el «saldo de antes» que
    // le corresponde si la cadena es solo de pagos, anclada en
    // (saldoFinal + suma de pagos). Sirve para verificar la cadena
    // actual y para recalcularla después del ajuste.
    const cadenaJ6 = (cliId, saldoFinal) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      const suma = rows.reduce((s, p) => s + p.amount_cents, 0);
      let corre = saldoFinal + suma;
      const esperado = new Map();
      for (const p of rows) { esperado.set(p.id, corre); corre -= p.amount_cents; }
      return { rows, esperado, cierra: corre };
    };
    const cadenaRotaJ6 = (cli) => {
      const { rows, esperado } = cadenaJ6(cli.id, cli.saldo_cents);
      return rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== esperado.get(p.id)) || null;
    };
    // Modo de un pago según su desglose efectivo/transferencia:
    // 'simple' si no trae desglose, 'efectivo' o 'transferencia'
    // si el desglose suma el monto por un solo medio; null si no
    // cuadra.
    const modoPagoJ6 = (p) => {
      const ef = p.efectivo_cents, tr = p.transferencia_cents;
      if (ef == null && tr == null) return 'simple';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (ef || 0) > 0 && !(tr || 0)) return 'efectivo';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (tr || 0) > 0 && !(ef || 0)) return 'transferencia';
      return null;
    };
    const recalcularCadenaJ6 = (cliId, saldoFinal, cuota) => {
      const rec = cadenaJ6(cliId, saldoFinal);
      const upd = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
      let reparados = 0;
      for (const p of rec.rows) {
        if (p.saldo_antes_cents != null) {
          const nuevoAntes = rec.esperado.get(p.id);
          upd.run(nuevoAntes, Math.round((nuevoAntes / cuota) * 100) / 100, p.id);
          reparados += 1;
        }
      }
      return { reparados, rec };
    };
    const cuotasDeJ6 = (saldo, cuota) => (saldo === 0 ? 0 : Math.round((saldo / cuota) * 100) / 100);
    // Guardias comunes de las partidas de clientes ACTIVOS.
    const guardiaActivoJ6 = (caso) => {
      const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(caso.id);
      if (!cli) return { cli, razon: `no existe el cliente ${caso.id}` };
      if (cli.portfolio_id !== PID_J6) return { cli, razon: `el cliente ${caso.id} está en la cartera ${cli.portfolio_id} y no en la 6: no es el caso verificado` };
      if (!nombreOkJ6(cli, caso.nombre)) return { cli, razon: `el cliente ${caso.id} se llama «${cli.name}» y no «${caso.nombre}»: no es el caso verificado` };
      if (cli.termino_day_key) return { cli, razon: `su crédito ya terminó (el ${cli.termino_day_key}) y no se toca` };
      if (cli.fecha_desembolso !== caso.fecha) return { cli, razon: `su fecha de desembolso es ${cli.fecha_desembolso} y no ${caso.fecha} (la verificada): no es el caso verificado` };
      if (cli.monto_otorgado_cents !== caso.monto) return { cli, razon: `su monto otorgado es ${dineroJ6(cli.monto_otorgado_cents)} y no ${dineroJ6(caso.monto)} (el verificado): no es el caso verificado` };
      if (cli.cuota_cents !== caso.cuota) return { cli, razon: `su cuota es ${dineroJ6(cli.cuota_cents)} y no ${dineroJ6(caso.cuota)} (la verificada): no es el caso verificado` };
      if (cli.saldo_cents !== caso.saldoActual) return { cli, razon: `su saldo vivo es ${dineroJ6(cli.saldo_cents)} y no ${dineroJ6(caso.saldoActual)} (el verificado): algo cambió después de la verificación` };
      const suma = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
      if (suma.s !== caso.pagadoActual) return { cli, razon: `sus pagos aplicados suman ${dineroJ6(suma.s)} en ${suma.n} pago(s) y el caso verificado es ${dineroJ6(caso.pagadoActual)}: algo cambió después de la verificación` };
      const roto = cadenaRotaJ6(cli);
      if (roto) return { cli, razon: `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroJ6(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroJ6(cadenaJ6(cli.id, cli.saldo_cents).esperado.get(roto.id))}): su historial no es solo de pagos y el ajuste seguro no aplica directo; no se toca` };
      return { cli, razon: '' };
    };
    const verificarCadenaJ6 = (cliId, saldoFinal) => {
      const ver = cadenaJ6(cliId, saldoFinal);
      const rotoN = ver.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== ver.esperado.get(p.id));
      if (rotoN) throw new Error(`su cadena recalculada no cierra (el pago #${rotoN.id} del ${rotoN.day_key} trae ${dineroJ6(rotoN.saldo_antes_cents)} y correspondería ${dineroJ6(ver.esperado.get(rotoN.id))})`);
      if (ver.cierra !== saldoFinal) throw new Error(`su cadena cierra en ${dineroJ6(ver.cierra)} y no en su saldo final ${dineroJ6(saldoFinal)}`);
    };
    try {
      const antesJ6 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_J6);
      const cajaJ6 = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_J6);
      const aplicadasJ6 = [], saltadasJ6 = [];
      const porDiaJ6 = new Map();
      let fernandoAplicadaJ6 = false;
      const sumarDiaJ6 = (dia, monto) => porDiaJ6.set(dia, (porDiaJ6.get(dia) || 0) + monto);
      db.tx(() => {
        const insPagoJ6 = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')");
        const delMarcaJ6 = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'");
        // ======== Partida 1: Jose Luis Barragan (insertar pago del 21/12 y quitar su marca) ========
        {
          const C = JL_J6;
          let { cli, razon } = guardiaActivoJ6(C);
          if (!razon) {
            const n = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, C.insert.day_key).n;
            if (n > 0) razon = `ya trae ${n} pago(s) con dinero aplicado(s) el ${C.insert.day_key} y el caso verificado es que ese día trae marca «No dio pago» y ningún pago: no se duplica`;
            else {
              const marca = db.prepare("SELECT id FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'").get(cli.id, C.insert.day_key);
              if (!marca) razon = `no trae la marca «No dio pago» del ${C.insert.day_key} que el caso verificado trae: algo cambió después de la verificación`;
            }
          }
          if (razon) {
            saltadasJ6.push(`${C.nombre} — ${razon}`);
            asentarCliJ6(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Jorge contra la hoja del empleador',
              `Orden de Víctor (2026-12-28): registrar el pago de ${C.nombre} de ${dineroJ6(C.insert.monto)} del ${C.insert.day_key} que trae la hoja del empleador y quitar su marca «No dio pago» de ese día. No aplicado: ${razon}. No se registró ningún pago suyo y su saldo sigue en ${dineroJ6(C.saldoActual)}.`);
          } else {
            const sp = 'sp_j6_jl';
            db.exec(`SAVEPOINT ${sp}`);
            try {
              insPagoJ6.run(cli.id, PID_J6, C.insert.day_key, C.insert.monto);
              const marcasQuitadas = delMarcaJ6.run(cli.id, C.insert.day_key).changes;
              sumarDiaJ6(C.insert.day_key, C.insert.monto);
              const { reparados } = recalcularCadenaJ6(cli.id, C.saldoFinal, C.cuota);
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(C.saldoFinal, cuotasDeJ6(C.saldoFinal, C.cuota), cli.id);
              // ---------- Reverificación ----------
              const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
              if (cliN.saldo_cents !== C.saldoFinal) throw new Error(`su saldo quedó en ${dineroJ6(cliN.saldo_cents)} y no en ${dineroJ6(C.saldoFinal)}`);
              const reg = db.prepare("SELECT id FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(cli.id, C.insert.day_key, C.insert.monto);
              if (!reg) throw new Error(`el pago insertado de ${dineroJ6(C.insert.monto)} del ${C.insert.day_key} no quedó registrado`);
              const marcaN = db.prepare("SELECT id FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'").get(cli.id, C.insert.day_key);
              if (marcaN) throw new Error(`su marca «No dio pago» del ${C.insert.day_key} no se quitó`);
              const sumaN = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
              if (sumaN.s !== C.pagadoActual + C.insert.monto) throw new Error(`sus pagos aplicados quedaron sumando ${dineroJ6(sumaN.s)} y debían quedar en ${dineroJ6(C.pagadoActual + C.insert.monto)}`);
              verificarCadenaJ6(cli.id, C.saldoFinal);
              asentarCliJ6(cli.id, 'Registró el pago faltante contra la hoja del empleador',
                `Ajuste contra la hoja del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-28, cruce pago por pago al corte 2026-12-24): se registró su pago de ${dineroJ6(C.insert.monto)} con fecha ${C.insert.day_key} (la de la hoja), en efectivo, con la convención de inserto de los fixes anteriores (sin saldo de antes), y se quitó su marca «No dio pago» de ese día (${marcasQuitadas} marca(s)). Saldo: de ${dineroJ6(C.saldoActual)} a ${dineroJ6(C.saldoFinal)} (el de la hoja).${reparados ? ` Se recalculó el «saldo de antes» de ${reparados} pago(s) para que su cadena quede continua.` : ''} No se tocó ningún otro pago suyo.`);
              db.exec(`RELEASE ${sp}`);
              aplicadasJ6.push(`${C.nombre}: pago de ${dineroJ6(C.insert.monto)} del ${C.insert.day_key} registrado y marca «No dio pago» quitada → saldo ${dineroJ6(C.saldoFinal)}`);
            } catch (eCli) {
              db.exec(`ROLLBACK TO ${sp}`);
              db.exec(`RELEASE ${sp}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eCli && eCli.message}`;
              saltadasJ6.push(`${C.nombre} — ${causa}`);
              asentarCliJ6(cli.id, 'No aplicó una partida del ajuste de la cartera de Jorge contra la hoja del empleador',
                `Orden de Víctor (2026-12-28): registrar el pago de ${C.nombre} de ${dineroJ6(C.insert.monto)} del ${C.insert.day_key} que trae la hoja del empleador. No aplicado: ${causa}. No se registró ningún pago suyo y su saldo sigue en ${dineroJ6(C.saldoActual)}.`);
            }
          }
        }
        // ======== Partida 2: Luis Angel San Juan (mover pago 10/12 → 11/12 e insertar el del 21/12) ========
        {
          const C = LA_J6;
          let { cli, razon } = guardiaActivoJ6(C);
          let pagoMover = null;
          if (!razon) {
            const filas = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? ORDER BY id').all(cli.id, C.mover.de);
            if (filas.length !== 1 || filas[0].amount_cents !== C.mover.monto) razon = `su(s) pago(s) aplicado(s) del ${C.mover.de} en la app son ${filas.length ? filas.map((p) => dineroJ6(p.amount_cents)).join(' + ') : 'ninguno'}: no es el caso verificado de un solo pago de ${dineroJ6(C.mover.monto)} y no se toca`;
            else {
              pagoMover = filas[0];
              const nA = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, C.mover.a).n;
              if (nA > 0) razon = `ya trae ${nA} pago(s) con dinero aplicado(s) el ${C.mover.a} y el caso verificado es que ese día no trae ninguno: no se duplica`;
              else {
                const nI = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, C.insert.day_key).n;
                if (nI > 0) razon = `ya trae ${nI} pago(s) con dinero aplicado(s) el ${C.insert.day_key} y el caso verificado es que ese día no trae ninguno: no se duplica`;
                else {
                  const marcas = db.prepare('SELECT COUNT(*) AS n FROM no_payments WHERE client_id = ? AND day_key IN (?, ?)').get(cli.id, C.mover.a, C.insert.day_key).n;
                  if (marcas > 0) razon = `trae marca(s) «No dio pago» el ${C.mover.a} y/o el ${C.insert.day_key} y el caso verificado es que no trae ninguna esos días: no se toca`;
                }
              }
            }
          }
          if (razon) {
            saltadasJ6.push(`${C.nombre} — ${razon}`);
            asentarCliJ6(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Jorge contra la hoja del empleador',
              `Orden de Víctor (2026-12-28): mover el pago de ${C.nombre} de ${dineroJ6(C.mover.monto)} del ${C.mover.de} al ${C.mover.a} (como trae la hoja) y registrar su pago de ${dineroJ6(C.insert.monto)} del ${C.insert.day_key} que trae la hoja. No aplicado: ${razon}. Sus pagos siguen como estaban y su saldo sigue en ${dineroJ6(C.saldoActual)}.`);
          } else {
            const sp = 'sp_j6_la';
            db.exec(`SAVEPOINT ${sp}`);
            try {
              db.prepare('UPDATE payments SET day_key = ? WHERE id = ?').run(C.mover.a, pagoMover.id);
              sumarDiaJ6(C.mover.de, -C.mover.monto);
              sumarDiaJ6(C.mover.a, C.mover.monto);
              insPagoJ6.run(cli.id, PID_J6, C.insert.day_key, C.insert.monto);
              const marcasQuitadas = delMarcaJ6.run(cli.id, C.insert.day_key).changes + delMarcaJ6.run(cli.id, C.mover.a).changes;
              sumarDiaJ6(C.insert.day_key, C.insert.monto);
              const { reparados } = recalcularCadenaJ6(cli.id, C.saldoFinal, C.cuota);
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(C.saldoFinal, cuotasDeJ6(C.saldoFinal, C.cuota), cli.id);
              // ---------- Reverificación ----------
              const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
              if (cliN.saldo_cents !== C.saldoFinal) throw new Error(`su saldo quedó en ${dineroJ6(cliN.saldo_cents)} y no en ${dineroJ6(C.saldoFinal)}`);
              const movN = db.prepare('SELECT * FROM payments WHERE id = ?').get(pagoMover.id);
              if (!movN || movN.day_key !== C.mover.a || movN.amount_cents !== C.mover.monto) throw new Error(`su pago #${pagoMover.id} no quedó movido al ${C.mover.a} con ${dineroJ6(C.mover.monto)}`);
              const nDe = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, C.mover.de).n;
              if (nDe > 0) throw new Error(`sigue trayendo ${nDe} pago(s) aplicado(s) el ${C.mover.de} y la hoja no trae ninguno ese día`);
              const regI = db.prepare("SELECT id FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(cli.id, C.insert.day_key, C.insert.monto);
              if (!regI) throw new Error(`el pago insertado de ${dineroJ6(C.insert.monto)} del ${C.insert.day_key} no quedó registrado`);
              const sumaN = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
              if (sumaN.s !== C.pagadoActual + C.insert.monto) throw new Error(`sus pagos aplicados quedaron sumando ${dineroJ6(sumaN.s)} y debían quedar en ${dineroJ6(C.pagadoActual + C.insert.monto)}`);
              verificarCadenaJ6(cli.id, C.saldoFinal);
              asentarCliJ6(cli.id, 'Movió un pago y registró el faltante contra la hoja del empleador',
                `Ajuste contra la hoja del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-28, cruce pago por pago al corte 2026-12-24): su pago de ${dineroJ6(C.mover.monto)} se movió del ${C.mover.de} al ${C.mover.a} (conservando folio y medio, como trae la hoja; la app lo traía el ${C.mover.de} y la hoja no trae pago suyo ese día) y se registró su pago faltante de ${dineroJ6(C.insert.monto)} con fecha ${C.insert.day_key} (la de la hoja), en efectivo, con la convención de inserto de los fixes anteriores (sin saldo de antes). Saldo: de ${dineroJ6(C.saldoActual)} a ${dineroJ6(C.saldoFinal)} (el de la hoja).${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) «No dio pago» de los días ajustados.` : ''}${reparados ? ` Se recalculó el «saldo de antes» de ${reparados} pago(s) para que su cadena quede continua.` : ''} No se tocó ningún otro pago suyo.`);
              db.exec(`RELEASE ${sp}`);
              aplicadasJ6.push(`${C.nombre}: pago de ${dineroJ6(C.mover.monto)} movido del ${C.mover.de} al ${C.mover.a} y pago de ${dineroJ6(C.insert.monto)} del ${C.insert.day_key} registrado → saldo ${dineroJ6(C.saldoFinal)}`);
            } catch (eCli) {
              db.exec(`ROLLBACK TO ${sp}`);
              db.exec(`RELEASE ${sp}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eCli && eCli.message}`;
              saltadasJ6.push(`${C.nombre} — ${causa}`);
              asentarCliJ6(cli.id, 'No aplicó una partida del ajuste de la cartera de Jorge contra la hoja del empleador',
                `Orden de Víctor (2026-12-28): mover el pago de ${C.nombre} de ${dineroJ6(C.mover.monto)} del ${C.mover.de} al ${C.mover.a} y registrar su pago de ${dineroJ6(C.insert.monto)} del ${C.insert.day_key}. No aplicado: ${causa}. Sus pagos siguen como estaban y su saldo sigue en ${dineroJ6(C.saldoActual)}.`);
            }
          }
        }
        // ======== Partida 3: Isidro Rodriguez (editar pago del 22/12) ========
        {
          const C = IS_J6;
          let { cli, razon } = guardiaActivoJ6(C);
          let ancla = null;
          if (!razon) {
            const filas = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? ORDER BY id').all(cli.id, C.edicion.day_key);
            if (filas.length !== 1 || filas[0].amount_cents !== C.edicion.montoAntes) razon = `su(s) pago(s) aplicado(s) del ${C.edicion.day_key} en la app son ${filas.length ? filas.map((p) => dineroJ6(p.amount_cents)).join(' + ') : 'ninguno'}: no es el caso verificado de un solo pago de ${dineroJ6(C.edicion.montoAntes)} y no se toca`;
            else {
              const modo = modoPagoJ6(filas[0]);
              if (!modo) razon = `el pago del ${C.edicion.day_key} trae un desglose efectivo/transferencia (${dineroJ6(filas[0].efectivo_cents || 0)} / ${dineroJ6(filas[0].transferencia_cents || 0)}) que no cuadra con su monto de ${dineroJ6(filas[0].amount_cents)}: no se toca`;
              else ancla = { pago: filas[0], modo };
            }
          }
          if (razon) {
            saltadasJ6.push(`${C.nombre} — ${razon}`);
            asentarCliJ6(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Jorge contra la hoja del empleador',
              `Orden de Víctor (2026-12-28): el pago de ${C.nombre} del ${C.edicion.day_key} queda en ${dineroJ6(C.edicion.montoDespues)}, como trae la hoja del empleador (la app trae ${dineroJ6(C.edicion.montoAntes)}). No aplicado: ${razon}. Su pago sigue como estaba y su saldo sigue en ${dineroJ6(C.saldoActual)}.`);
          } else {
            const sp = 'sp_j6_is';
            db.exec(`SAVEPOINT ${sp}`);
            try {
              db.prepare('UPDATE payments SET amount_cents = ? WHERE id = ?').run(C.edicion.montoDespues, ancla.pago.id);
              if (ancla.modo === 'efectivo') db.prepare('UPDATE payments SET efectivo_cents = ?, transferencia_cents = 0 WHERE id = ?').run(C.edicion.montoDespues, ancla.pago.id);
              if (ancla.modo === 'transferencia') db.prepare('UPDATE payments SET transferencia_cents = ?, efectivo_cents = 0 WHERE id = ?').run(C.edicion.montoDespues, ancla.pago.id);
              sumarDiaJ6(C.edicion.day_key, C.edicion.montoDespues - C.edicion.montoAntes);
              const { reparados } = recalcularCadenaJ6(cli.id, C.saldoFinal, C.cuota);
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(C.saldoFinal, cuotasDeJ6(C.saldoFinal, C.cuota), cli.id);
              // ---------- Reverificación ----------
              const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
              if (cliN.saldo_cents !== C.saldoFinal) throw new Error(`su saldo quedó en ${dineroJ6(cliN.saldo_cents)} y no en ${dineroJ6(C.saldoFinal)}`);
              const edN = db.prepare('SELECT * FROM payments WHERE id = ?').get(ancla.pago.id);
              if (!edN || edN.amount_cents !== C.edicion.montoDespues) throw new Error(`su pago del ${C.edicion.day_key} no quedó en ${dineroJ6(C.edicion.montoDespues)}`);
              if (ancla.modo === 'efectivo' && edN.efectivo_cents !== C.edicion.montoDespues) throw new Error(`el desglose en efectivo de su pago del ${C.edicion.day_key} no quedó en ${dineroJ6(C.edicion.montoDespues)}`);
              if (ancla.modo === 'transferencia' && edN.transferencia_cents !== C.edicion.montoDespues) throw new Error(`el desglose en transferencia de su pago del ${C.edicion.day_key} no quedó en ${dineroJ6(C.edicion.montoDespues)}`);
              const sumaN = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
              if (sumaN.s !== C.pagadoFinal) throw new Error(`sus pagos aplicados quedaron sumando ${dineroJ6(sumaN.s)} y debían quedar en ${dineroJ6(C.pagadoFinal)}`);
              verificarCadenaJ6(cli.id, C.saldoFinal);
              asentarCliJ6(cli.id, 'Editó el pago contra la hoja del empleador',
                `Ajuste contra la hoja del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-28, cruce pago por pago al corte 2026-12-24): su pago del ${C.edicion.day_key} se editó de ${dineroJ6(C.edicion.montoAntes)} a ${dineroJ6(C.edicion.montoDespues)} (el monto se reemplaza, como «Editar pago»; no se sumó un segundo pago), como trae la hoja. Saldo: de ${dineroJ6(C.saldoActual)} a ${dineroJ6(C.saldoFinal)} (al corte 2026-12-24 queda en ${dineroJ6(297000)}, el de la hoja).${reparados ? ` Se recalculó el «saldo de antes» de ${reparados} pago(s) para que su cadena quede continua.` : ''} No se tocó ningún otro pago suyo.`);
              db.exec(`RELEASE ${sp}`);
              aplicadasJ6.push(`${C.nombre}: pago del ${C.edicion.day_key} editado de ${dineroJ6(C.edicion.montoAntes)} a ${dineroJ6(C.edicion.montoDespues)} → saldo ${dineroJ6(C.saldoFinal)}`);
            } catch (eCli) {
              db.exec(`ROLLBACK TO ${sp}`);
              db.exec(`RELEASE ${sp}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eCli && eCli.message}`;
              saltadasJ6.push(`${C.nombre} — ${causa}`);
              asentarCliJ6(cli.id, 'No aplicó una partida del ajuste de la cartera de Jorge contra la hoja del empleador',
                `Orden de Víctor (2026-12-28): el pago de ${C.nombre} del ${C.edicion.day_key} queda en ${dineroJ6(C.edicion.montoDespues)}, como trae la hoja del empleador. No aplicado: ${causa}. Su pago sigue como estaba y su saldo sigue en ${dineroJ6(C.saldoActual)}.`);
            }
          }
        }
        // ======== Partida 4: Fernando David Albino (convertir a crédito normal y reactivar) ========
        {
          const F = FE_J6;
          let razon = '';
          let planF = null;
          const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(F.id);
          if (!cli) razon = `no existe el cliente ${F.id}`;
          else if (cli.portfolio_id !== PID_J6) razon = `el cliente ${F.id} está en la cartera ${cli.portfolio_id} y no en la 6: no es el caso verificado`;
          else if (!nombreOkJ6(cli, F.nombre)) razon = `el cliente ${F.id} se llama «${cli.name}» y no «${F.nombre}»: no es el caso verificado`;
          else if (cli.termino_day_key !== F.terminoDia) razon = `su crédito no está terminado el ${F.terminoDia} como el caso verificado (termino_day_key: ${cli.termino_day_key || 'sin término, sigue activo'}): no es el caso verificado`;
          else if (cli.termino_motivo === 'condonacion') razon = 'su crédito terminó por condonación y el caso verificado es que liquidó su crédito especial: no se toca';
          else if (cli.fecha_desembolso !== F.fecha) razon = `su fecha de desembolso es ${cli.fecha_desembolso} y no ${F.fecha} (la verificada): no es el caso verificado`;
          else if (cli.monto_otorgado_cents !== F.monto) razon = `su monto otorgado es ${dineroJ6(cli.monto_otorgado_cents)} y no ${dineroJ6(F.monto)} (el verificado): no es el caso verificado`;
          else if (cli.cuota_cents !== F.cuota) razon = `su cuota es ${dineroJ6(cli.cuota_cents)} y no ${dineroJ6(F.cuota)} (la verificada): no es el caso verificado`;
          else if (cli.saldo_cents !== F.saldoActual) razon = `su saldo vivo es ${dineroJ6(cli.saldo_cents)} y no ${dineroJ6(F.saldoActual)} (el verificado): algo cambió después de la verificación`;
          else {
            const suma = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
            if (suma.s !== F.pagadoActual || suma.n !== F.nPagosActual) razon = `sus pagos aplicados suman ${dineroJ6(suma.s)} en ${suma.n} pago(s) y el caso verificado es ${dineroJ6(F.pagadoActual)} en ${F.nPagosActual}: algo cambió después de la verificación`;
            else {
              const nCond = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
              if (nCond > 0) razon = `trae ${nCond} condonación(es) y el caso verificado es que no trae ninguna: su historial no es solo de pagos y no se toca`;
              else {
                planF = { eliminar: [], ediciones: [], disb: null, cuotasAntes: null, totalPagosAntes: null };
                for (const el of F.eliminar) {
                  const filas = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? ORDER BY id').all(cli.id, el.day_key);
                  if (filas.length !== 1 || filas[0].amount_cents !== el.monto) { razon = `su(s) pago(s) aplicado(s) del ${el.day_key} en la app son ${filas.length ? filas.map((p) => dineroJ6(p.amount_cents)).join(' + ') : 'ninguno'}: no es el caso verificado de un solo pago de ${dineroJ6(el.monto)} a eliminar y no se toca`; break; }
                  planF.eliminar.push({ spec: el, pago: filas[0] });
                }
                if (!razon) for (const ed of F.ediciones) {
                  const filas = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? ORDER BY id').all(cli.id, ed.day_key);
                  if (filas.length !== 1 || filas[0].amount_cents !== ed.montoAntes) { razon = `su(s) pago(s) aplicado(s) del ${ed.day_key} en la app son ${filas.length ? filas.map((p) => dineroJ6(p.amount_cents)).join(' + ') : 'ninguno'}: no es el caso verificado de un solo pago de ${dineroJ6(ed.montoAntes)} a editar y no se toca`; break; }
                  const modo = modoPagoJ6(filas[0]);
                  if (!modo) { razon = `el pago del ${ed.day_key} trae un desglose efectivo/transferencia (${dineroJ6(filas[0].efectivo_cents || 0)} / ${dineroJ6(filas[0].transferencia_cents || 0)}) que no cuadra con su monto de ${dineroJ6(filas[0].amount_cents)}: no se toca`; break; }
                  planF.ediciones.push({ spec: ed, pago: filas[0], modo });
                }
                if (!razon) {
                  const nIns = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, F.insert.day_key).n;
                  if (nIns > 0) razon = `ya trae ${nIns} pago(s) con dinero aplicado(s) el ${F.insert.day_key} y el caso verificado es que ese día no trae ninguno: no se duplica`;
                  else {
                    const disbs = db.prepare('SELECT * FROM disbursements WHERE client_id = ? AND fecha_desembolso = ? ORDER BY id').all(cli.id, cli.fecha_desembolso);
                    if (disbs.length !== 1) razon = `sus desembolsos con fecha ${cli.fecha_desembolso} son ${disbs.length} y el caso verificado es exactamente uno: no se toca`;
                    else if (disbs[0].monto_cents !== F.disbAntes.monto || disbs[0].saldo_cents !== F.disbAntes.saldo || disbs[0].cuota_cents !== F.disbAntes.cuota) razon = `su desembolso trae monto ${dineroJ6(disbs[0].monto_cents)}, saldo ${dineroJ6(disbs[0].saldo_cents)} y cuota ${dineroJ6(disbs[0].cuota_cents)} y el caso verificado es ${dineroJ6(F.disbAntes.monto)} / ${dineroJ6(F.disbAntes.saldo)} / ${dineroJ6(F.disbAntes.cuota)}: no se toca`;
                    else { planF.disb = disbs[0]; planF.cuotasAntes = disbs[0].cuotas; planF.totalPagosAntes = cli.total_pagos; }
                  }
                }
                if (!razon) {
                  const roto = cadenaRotaJ6(cli);
                  if (roto) razon = `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroJ6(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroJ6(cadenaJ6(cli.id, cli.saldo_cents).esperado.get(roto.id))}): su historial no es solo de pagos y el ajuste seguro no aplica directo; no se toca`;
                }
              }
            }
          }
          if (razon) {
            saltadasJ6.push(`${F.nombre} — ${razon}`);
            asentarCliJ6(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Jorge contra la hoja del empleador',
              `Orden de Víctor (2026-12-28): ${F.nombre} es crédito normal, como trae la hoja del empleador (monto ${dineroJ6(F.monto)}, cuota ${dineroJ6(F.cuota)}, total ${dineroJ6(F.totalDespues)}), con sus 14 pagos de la hoja que suman ${dineroJ6(F.pagadoFinal)} y saldo ${dineroJ6(F.saldoFinal)}, activo. No aplicado: ${razon}. Su crédito y sus pagos siguen como estaban (crédito especial de total ${dineroJ6(F.totalAntes)}, terminado el ${F.terminoDia}, saldo ${dineroJ6(F.saldoActual)}).`);
          } else {
            const sp = 'sp_j6_fe';
            db.exec(`SAVEPOINT ${sp}`);
            try {
              for (const item of planF.eliminar) {
                db.prepare('DELETE FROM payments WHERE id = ?').run(item.pago.id);
                sumarDiaJ6(item.spec.day_key, -item.spec.monto);
              }
              for (const anc of planF.ediciones) {
                db.prepare('UPDATE payments SET amount_cents = ? WHERE id = ?').run(anc.spec.montoDespues, anc.pago.id);
                if (anc.modo === 'efectivo') db.prepare('UPDATE payments SET efectivo_cents = ?, transferencia_cents = 0 WHERE id = ?').run(anc.spec.montoDespues, anc.pago.id);
                if (anc.modo === 'transferencia') db.prepare('UPDATE payments SET transferencia_cents = ?, efectivo_cents = 0 WHERE id = ?').run(anc.spec.montoDespues, anc.pago.id);
                sumarDiaJ6(anc.spec.day_key, anc.spec.montoDespues - anc.spec.montoAntes);
              }
              insPagoJ6.run(cli.id, PID_J6, F.insert.day_key, F.insert.monto);
              const marcasQuitadas = delMarcaJ6.run(cli.id, F.insert.day_key).changes;
              sumarDiaJ6(F.insert.day_key, F.insert.monto);
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, factor = ?, total_pagos = 25, termino_day_key = NULL, termino_motivo = NULL WHERE id = ?')
                .run(F.saldoFinal, cuotasDeJ6(F.saldoFinal, F.cuota), FACTOR_FE_J6, cli.id);
              db.prepare('UPDATE disbursements SET saldo_cents = ?, cuotas = 25, factor = ? WHERE id = ?')
                .run(F.disbDespues.saldo, FACTOR_FE_J6, planF.disb.id);
              const { reparados } = recalcularCadenaJ6(cli.id, F.saldoFinal, F.cuota);
              // ---------- Reverificación ----------
              const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
              if (cliN.saldo_cents !== F.saldoFinal) throw new Error(`su saldo quedó en ${dineroJ6(cliN.saldo_cents)} y no en ${dineroJ6(F.saldoFinal)}`);
              if (cliN.termino_day_key) throw new Error(`su crédito sigue marcado como terminado el ${cliN.termino_day_key} y debía quedar activo`);
              if (cliN.termino_motivo) throw new Error(`su crédito conserva motivo de término (${cliN.termino_motivo}) y debía quedar activo sin motivo`);
              if (Math.abs(Number(cliN.factor) - FACTOR_FE_J6) > 1e-9) throw new Error(`su factor quedó en ${cliN.factor} y no en el del crédito normal (1.375)`);
              if (Number(cliN.total_pagos) !== 25) throw new Error(`su total de pagos quedó en ${cliN.total_pagos} y no en 25`);
              const sumaN = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
              if (sumaN.s !== F.pagadoFinal || sumaN.n !== 14) throw new Error(`sus pagos aplicados quedaron sumando ${dineroJ6(sumaN.s)} en ${sumaN.n} pago(s) y debían quedar en ${dineroJ6(F.pagadoFinal)} en 14 pagos, como trae la hoja`);
              for (const item of planF.eliminar) {
                const queda = db.prepare('SELECT id FROM payments WHERE id = ?').get(item.pago.id);
                if (queda) throw new Error(`su pago del ${item.spec.day_key} no se eliminó`);
              }
              for (const anc of planF.ediciones) {
                const ed = db.prepare('SELECT * FROM payments WHERE id = ?').get(anc.pago.id);
                if (!ed || ed.amount_cents !== anc.spec.montoDespues) throw new Error(`su pago del ${anc.spec.day_key} no quedó en ${dineroJ6(anc.spec.montoDespues)}`);
                if (anc.modo === 'efectivo' && ed.efectivo_cents !== anc.spec.montoDespues) throw new Error(`el desglose en efectivo de su pago del ${anc.spec.day_key} no quedó en ${dineroJ6(anc.spec.montoDespues)}`);
                if (anc.modo === 'transferencia' && ed.transferencia_cents !== anc.spec.montoDespues) throw new Error(`el desglose en transferencia de su pago del ${anc.spec.day_key} no quedó en ${dineroJ6(anc.spec.montoDespues)}`);
              }
              const regI = db.prepare("SELECT id FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(cli.id, F.insert.day_key, F.insert.monto);
              if (!regI) throw new Error(`el pago insertado de ${dineroJ6(F.insert.monto)} del ${F.insert.day_key} no quedó registrado`);
              const disbN = db.prepare('SELECT * FROM disbursements WHERE id = ?').get(planF.disb.id);
              if (disbN.saldo_cents !== F.disbDespues.saldo || Number(disbN.cuotas) !== 25 || Math.abs(Number(disbN.factor) - FACTOR_FE_J6) > 1e-9) throw new Error('su desembolso no quedó con los valores del crédito normal');
              verificarCadenaJ6(cli.id, F.saldoFinal);
              asentarCliJ6(cli.id, 'Convirtió el crédito especial en crédito normal contra la hoja del empleador',
                `Ajuste contra la hoja del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-28: «es crédito normal»): su crédito quedó como Diario normal, como trae la hoja: monto ${dineroJ6(F.monto)}, cuota ${dineroJ6(F.cuota)}, total ${dineroJ6(F.totalAntes)} → ${dineroJ6(F.totalDespues)} (interés ${dineroJ6(F.totalDespues - F.monto)}, 37.5%, 25 pagos); su desembolso quedó con los mismos valores (traía ${planF.cuotasAntes} pagos y queda en 25). Se eliminaron sus pagos del ${planF.eliminar.map((i) => `${i.spec.day_key} (${dineroJ6(i.spec.monto)})`).join(', ')} que la hoja no trae; se editó su pago del 2026-12-08 de ${dineroJ6(F.ediciones[0].montoAntes)} a ${dineroJ6(F.ediciones[0].montoDespues)} y el del 2026-12-14 de ${dineroJ6(F.ediciones[1].montoAntes)} a ${dineroJ6(F.ediciones[1].montoDespues)} (el monto se reemplaza, como «Editar pago»); y se registró su pago de ${dineroJ6(F.insert.monto)} del ${F.insert.day_key} que trae la hoja, en efectivo, con la convención de inserto de los fixes anteriores (sin saldo de antes). Sus pagos quedan en los 14 de la hoja, que suman ${dineroJ6(F.pagadoFinal)}. Se revirtió su término del ${F.terminoDia}: el crédito queda ACTIVO con saldo ${dineroJ6(F.saldoFinal)} (el de la hoja).${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) «No dio pago» del día registrado.` : ''}${reparados ? ` Se recalculó el «saldo de antes» de ${reparados} pago(s) para que su cadena quede continua.` : ''} No se tocó ningún otro pago suyo.`);
              db.exec(`RELEASE ${sp}`);
              fernandoAplicadaJ6 = true;
              aplicadasJ6.push(`${F.nombre}: crédito convertido a normal (total ${dineroJ6(F.totalDespues)}), 3 pagos eliminados, 2 editados y el del ${F.insert.day_key} registrado; queda ACTIVO → saldo ${dineroJ6(F.saldoFinal)}`);
            } catch (eF) {
              db.exec(`ROLLBACK TO ${sp}`);
              db.exec(`RELEASE ${sp}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eF && eF.message}`;
              saltadasJ6.push(`${F.nombre} — ${causa}`);
              asentarCliJ6(cli.id, 'No aplicó una partida del ajuste de la cartera de Jorge contra la hoja del empleador',
                `Orden de Víctor (2026-12-28): ${F.nombre} es crédito normal, como trae la hoja del empleador (total ${dineroJ6(F.totalDespues)}, pagado ${dineroJ6(F.pagadoFinal)}, saldo ${dineroJ6(F.saldoFinal)}, activo). No aplicado: ${causa}. Su crédito y sus pagos siguen como estaban (crédito especial de total ${dineroJ6(F.totalAntes)}, terminado el ${F.terminoDia}, saldo ${dineroJ6(F.saldoActual)}).`);
            }
          }
        }
        // ---------- Veredicto general (siempre, en la misma
        // transacción que la marca) ----------
        const despuesJ6 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_J6);
        const diasJ6 = [...porDiaJ6.entries()].sort().map(([f, m]) => `${f}: ${m >= 0 ? '+' : '−'}${dineroJ6(Math.abs(m))}`).join('; ');
        const detalleJ6 = [
          'Orden de Víctor (2026-12-28), tras el cruce pago por pago contra la hoja del empleador «Gestión de cobranza» (corte 2026-12-24): CUATRO partidas de la cartera 6 (Jorge Borvonio) para que la app quede como trae la hoja. Se registra el pago de Jose Luis Barragan Hernandez de $100.00 del 2026-12-21 (ese día traía marca «No dio pago», que se quita); a Luis Angel San Juan Saldivar se le mueve su pago de $220.00 del 2026-12-10 al 2026-12-11 y se le registra el de $200.00 del 2026-12-21; el pago de Isidro Rodriguez Aguilar del 2026-12-22 se edita de $165.00 a $330.00; y Fernando David Albino Ortiz queda como crédito normal (total $2,750.00), con los 14 pagos de la hoja que suman $2,530.00 y saldo $220.00, activo (se revierte su término del 2026-12-21).',
          `Aplicadas (${aplicadasJ6.length} de 4): ${aplicadasJ6.length ? aplicadasJ6.join(' · ') : 'ninguna'}.`,
          saltadasJ6.length ? `Omitidas (${saltadasJ6.length}): ${saltadasJ6.join(' · ')}.` : 'Sin partidas omitidas.',
          diasJ6 ? `Recaudado que cambia en los Cortes por día: ${diasJ6}.` : 'Ningún Corte cambió.',
          fernandoAplicadaJ6 ? `La cartera 6 gana un crédito activo: el de Fernando David Albino Ortiz, que estaba terminado y queda activo con saldo ${dineroJ6(FE_J6.saldoFinal)}.` : 'El crédito de Fernando David Albino Ortiz no cambió (su partida no aplicó).',
          `Cartera 6 antes: ${antesJ6.n} créditos activos, ${dineroJ6(antesJ6.s)} de saldo. Después: ${despuesJ6.n} créditos activos, ${dineroJ6(despuesJ6.s)} de saldo.`,
          `Caja de la cartera 6 al aplicar: ${cajaJ6 ? `abierta con día ${cajaJ6.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni otros desembolsos, ni condonaciones, ni marcas de adelanto. Claudia Vazquez Leon y Tomasa Hernandez Hernnadez NO se tocaron (Víctor no las incluyó en esta orden).',
        ].join(' ');
        asentarJ6(aplicadasJ6.length ? 'Aplicó el ajuste de cuatro partidas de la cartera de Jorge contra la hoja del empleador' : 'No aplicó el ajuste de cuatro partidas de la cartera de Jorge contra la hoja del empleador',
          detalleJ6,
          aplicadasJ6.length
            ? `aplicado 2026-12-28: ${aplicadasJ6.length} de 4 partidas ajustadas a la hoja del empleador (pago de Jose Luis del 2026-12-21 registrado, pago de Luis Angel movido al 2026-12-11 y su pago del 2026-12-21 registrado, pago de Isidro del 2026-12-22 editado a $330.00, y Fernando David Albino convertido a crédito normal activo con saldo $220.00); omitidas: ${saltadasJ6.length}; cartera 6 queda con ${despuesJ6.n} activos y ${dineroJ6(despuesJ6.s)} de saldo`
            : `no aplicado 2026-12-28: ninguna partida cumplió sus guardias (${saltadasJ6.map((s) => s.split(' — ')[0]).join(', ')}); cartera 6 queda con ${despuesJ6.n} activos y ${dineroJ6(despuesJ6.s)} de saldo`);
        console.log(`[fix-ajustes-jorge] Aplicadas ${aplicadasJ6.length} de 4; omitidas ${saltadasJ6.length}. Cartera 6: ${despuesJ6.n} activos, ${dineroJ6(despuesJ6.s)}.`);
      });
    } catch (e) {
      console.error('[fix-ajustes-jorge] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_J6)) {
          db.tx(() => {
            asentarJ6('No aplicó el ajuste de cuatro partidas de la cartera de Jorge contra la hoja del empleador',
              `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se registró, movió, editó ni eliminó ningún pago ni se convirtió ningún crédito y la cartera 6 sigue como estaba.`,
              `no aplicado 2026-12-28: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-ajustes-jorge] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// ============================================================
// FIX ÚNICO 2026-12-28 (tarde) — Fernando David Albino Ortiz
// (253, cartera 6, Jorge Borvonio): completar la partida 4 del
// fix_ajustes_jorge_20261228, que en producción se OMITIÓ sola.
// Causa exacta de la omisión (asentada en la bitácora de la
// cartera 6 por ese fix): su guardia exigía que el registro de
// DESEMBOLSO trajera saldo $2,970.00 (el total del crédito
// especial) y el desembolso en vivo trae saldo $2,750.00 (el
// total del crédito normal); el crédito en sí SÍ trae el total
// $2,970 (saldo $0 + $2,970 pagados). Nada de su crédito se tocó
// en ese fix. Su estado se RE-VERIFICÓ por lectura directa de su
// estado de cuenta minutos después (28/12/2026): cliente 253,
// TERMINADO el 2026-12-21, monto $2,000, cuota $110, total
// $2,970, pagado $2,970, saldo $0, con 16 pagos: 25/11 $110,
// 26/11 $110, 27/11 $110, 30/11 $220, 01/12 $110, 02/12 $220,
// 03/12 $110, 04/12 $110, 07/12 $110, 08/12 $550, 10/12 $110,
// 14/12 $220, 15/12 $220, 17/12 $220, 18/12 $110, 21/12 $330.
//
// Víctor ordenó que Fernando «es crédito normal» y debe quedar
// como la hoja del empleador: Diario normal, monto $2,000,
// desembolso 2026-11-24, cuota $110, TOTAL $2,750 (interés $750,
// 37.5%, 25 pagos), con los 14 pagos de la hoja que suman
// $2,530 y saldo $220, crédito ACTIVO. Operaciones: el crédito
// queda en total $2,750 / factor 1.375 en todos los campos donde
// hoy conste el especial (cliente y desembolso); se ELIMINAN sus
// pagos del 03/12, 04/12 y 10/12 ($110 c/u, que la hoja no trae);
// se EDITA el del 08/12 de $550 a $440 y el del 14/12 de $220 a
// $110 (el monto se reemplaza, como «Editar pago», con su
// desglose efectivo/transferencia); se REGISTRA el del 22/12 de
// $110 que trae la hoja (inserto directo con la convención de los
// fixes anteriores: applied=1, metodo 'efectivo', sin «saldo de
// antes», quitando la marca «No dio pago» de ese día si la
// hubiera); se revierte su término (termino_day_key y
// termino_motivo en NULL) y la cadena de «saldo de antes» se
// recalcula para que quede continua.
//
// GUARDIA CORREGIDA: acepta como estado válido la combinación
// real verificada — crédito con total $2,970 (saldo $0 y $2,970
// pagados en los 16 pagos exactos de la lista verificada),
// terminado el 2026-12-21 sin condonación, y el registro de
// desembolso con monto $2,000 y cuota $110 y saldo en $2,750 (el
// que trae en vivo) o en $2,970 —; si algo más difiere, la
// partida se OMITE y la causa exacta queda asentada en la
// bitácora de la cartera 6. El veredicto queda en la bitácora en
// la misma transacción que la marca de idempotencia, porque los
// logs de Render no son accesibles. NO se toca a ningún otro
// cliente ni cartera, ni cajas (no se abre ni se cierra ninguna:
// la app está EN USO), ni movimientos, ni otros desembolsos, ni
// condonaciones, ni marcas de adelanto. Corre UNA sola vez
// (marca en config). SW a v81.
{
  const MARCA_FIX_FN = 'fix_fernando_normal_20261228';
  const yaFN = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_FN);
  if (!yaFN) {
    const PID_FN = 6;
    const F_FN = { id: 253, nombre: 'Fernando David Albino Ortiz', fecha: '2026-11-24', monto: 200000, cuota: 11000, pagadoActual: 297000, saldoActual: 0, nPagosActual: 16, terminoDia: '2026-12-21',
      totalAntes: 297000, totalDespues: 275000, pagadoFinal: 253000, saldoFinal: 22000,
      disbSaldosAceptados: [275000, 297000],
      disbDespues: { saldo: 275000, cuotas: 25 },
      pagosActuales: [
        ['2026-11-25', 11000], ['2026-11-26', 11000], ['2026-11-27', 11000], ['2026-11-30', 22000],
        ['2026-12-01', 11000], ['2026-12-02', 22000], ['2026-12-03', 11000], ['2026-12-04', 11000],
        ['2026-12-07', 11000], ['2026-12-08', 55000], ['2026-12-10', 11000], ['2026-12-14', 22000],
        ['2026-12-15', 22000], ['2026-12-17', 22000], ['2026-12-18', 11000], ['2026-12-21', 33000],
      ],
      eliminar: [
        { day_key: '2026-12-03', monto: 11000 },
        { day_key: '2026-12-04', monto: 11000 },
        { day_key: '2026-12-10', monto: 11000 },
      ],
      ediciones: [
        { day_key: '2026-12-08', montoAntes: 55000, montoDespues: 44000 },
        { day_key: '2026-12-14', montoAntes: 22000, montoDespues: 11000 },
      ],
      insert: { day_key: '2026-12-22', monto: 11000 },
      pagosFinales: [
        ['2026-11-25', 11000], ['2026-11-26', 11000], ['2026-11-27', 11000], ['2026-11-30', 22000],
        ['2026-12-01', 11000], ['2026-12-02', 22000], ['2026-12-07', 11000], ['2026-12-08', 44000],
        ['2026-12-14', 11000], ['2026-12-15', 22000], ['2026-12-17', 22000], ['2026-12-18', 11000],
        ['2026-12-21', 33000], ['2026-12-22', 11000],
      ] };
    const FACTOR_FN = 275000 / 200000;
    const victorFN = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidFN = victorFN ? victorFN.id : null;
    const dineroFN = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normFN = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    // Distancia de Levenshtein, solo para tolerar una errata de
    // captura en el nombre asentado en la app (como en los fixes
    // anteriores).
    const distFN = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const nombreOkFN = (cli, nombre) => normFN(cli.name) === normFN(nombre) || distFN(normFN(cli.name), normFN(nombre)) <= 2;
    const asentarFN = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidFN, 'victor', PID_FN, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_FN, marcaValor);
    };
    const asentarCliFN = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidFN, 'victor', PID_FN, cliId, accion, detalle);
    };
    // Camina los pagos aplicados del cliente en orden cronológico
    // (day_key, id) y devuelve, por pago, el «saldo de antes» que
    // le corresponde si la cadena es solo de pagos, anclada en
    // (saldoFinal + suma de pagos). Sirve para verificar la cadena
    // actual y para recalcularla después del ajuste.
    const cadenaFN = (cliId, saldoFinal) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      const suma = rows.reduce((s, p) => s + p.amount_cents, 0);
      let corre = saldoFinal + suma;
      const esperado = new Map();
      for (const p of rows) { esperado.set(p.id, corre); corre -= p.amount_cents; }
      return { rows, esperado, cierra: corre };
    };
    const cadenaRotaFN = (cli) => {
      const { rows, esperado } = cadenaFN(cli.id, cli.saldo_cents);
      return rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== esperado.get(p.id)) || null;
    };
    // Modo de un pago según su desglose efectivo/transferencia:
    // 'simple' si no trae desglose, 'efectivo' o 'transferencia'
    // si el desglose suma el monto por un solo medio; null si no
    // cuadra.
    const modoPagoFN = (p) => {
      const ef = p.efectivo_cents, tr = p.transferencia_cents;
      if (ef == null && tr == null) return 'simple';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (ef || 0) > 0 && !(tr || 0)) return 'efectivo';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (tr || 0) > 0 && !(ef || 0)) return 'transferencia';
      return null;
    };
    const recalcularCadenaFN = (cliId, saldoFinal, cuota) => {
      const rec = cadenaFN(cliId, saldoFinal);
      const upd = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
      let reparados = 0;
      for (const p of rec.rows) {
        if (p.saldo_antes_cents != null) {
          const nuevoAntes = rec.esperado.get(p.id);
          upd.run(nuevoAntes, Math.round((nuevoAntes / cuota) * 100) / 100, p.id);
          reparados += 1;
        }
      }
      return { reparados, rec };
    };
    const cuotasDeFN = (saldo, cuota) => (saldo === 0 ? 0 : Math.round((saldo / cuota) * 100) / 100);
    const verificarCadenaFN = (cliId, saldoFinal) => {
      const ver = cadenaFN(cliId, saldoFinal);
      const rotoN = ver.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== ver.esperado.get(p.id));
      if (rotoN) throw new Error(`su cadena recalculada no cierra (el pago #${rotoN.id} del ${rotoN.day_key} trae ${dineroFN(rotoN.saldo_antes_cents)} y correspondería ${dineroFN(ver.esperado.get(rotoN.id))})`);
      if (ver.cierra !== saldoFinal) throw new Error(`su cadena cierra en ${dineroFN(ver.cierra)} y no en su saldo final ${dineroFN(saldoFinal)}`);
    };
    const listaPagosFN = (cliId) => db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId)
      .map((p) => `${p.day_key}:${p.amount_cents}`).join('|');
    const listaEsperadaFN = (lista) => lista.map(([d, m]) => `${d}:${m}`).join('|');
    try {
      const antesFN = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_FN);
      const cajaFN = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_FN);
      const porDiaFN = new Map();
      const sumarDiaFN = (dia, monto) => porDiaFN.set(dia, (porDiaFN.get(dia) || 0) + monto);
      let aplicadaFN = false;
      let razonFN = '';
      let disbAntesFN = null;
      db.tx(() => {
        const insPagoFN = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')");
        const delMarcaFN = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'");
        const F = F_FN;
        let planF = null;
        const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(F.id);
        if (!cli) razonFN = `no existe el cliente ${F.id}`;
        else if (cli.portfolio_id !== PID_FN) razonFN = `el cliente ${F.id} está en la cartera ${cli.portfolio_id} y no en la 6: no es el caso verificado`;
        else if (!nombreOkFN(cli, F.nombre)) razonFN = `el cliente ${F.id} se llama «${cli.name}» y no «${F.nombre}»: no es el caso verificado`;
        else if (cli.termino_day_key !== F.terminoDia) razonFN = `su crédito no está terminado el ${F.terminoDia} como el caso verificado (termino_day_key: ${cli.termino_day_key || 'sin término, sigue activo'}): no es el caso verificado`;
        else if (cli.termino_motivo === 'condonacion') razonFN = 'su crédito terminó por condonación y el caso verificado es que liquidó su crédito especial: no se toca';
        else if (cli.fecha_desembolso !== F.fecha) razonFN = `su fecha de desembolso es ${cli.fecha_desembolso} y no ${F.fecha} (la verificada): no es el caso verificado`;
        else if (cli.monto_otorgado_cents !== F.monto) razonFN = `su monto otorgado es ${dineroFN(cli.monto_otorgado_cents)} y no ${dineroFN(F.monto)} (el verificado): no es el caso verificado`;
        else if (cli.cuota_cents !== F.cuota) razonFN = `su cuota es ${dineroFN(cli.cuota_cents)} y no ${dineroFN(F.cuota)} (la verificada): no es el caso verificado`;
        else if (cli.saldo_cents !== F.saldoActual) razonFN = `su saldo vivo es ${dineroFN(cli.saldo_cents)} y no ${dineroFN(F.saldoActual)} (el verificado): algo cambió después de la verificación`;
        else {
          const suma = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
          if (suma.s !== F.pagadoActual || suma.n !== F.nPagosActual) razonFN = `sus pagos aplicados suman ${dineroFN(suma.s)} en ${suma.n} pago(s) y el caso verificado es ${dineroFN(F.pagadoActual)} en ${F.nPagosActual}: algo cambió después de la verificación`;
          else if (listaPagosFN(cli.id) !== listaEsperadaFN(F.pagosActuales)) razonFN = 'su lista de pagos aplicados (fecha y monto, en orden) no es la verificada pago por pago en su estado de cuenta: algo cambió después de la verificación y no se toca';
          else {
            const nCond = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
            if (nCond > 0) razonFN = `trae ${nCond} condonación(es) y el caso verificado es que no trae ninguna: su historial no es solo de pagos y no se toca`;
            else {
              planF = { eliminar: [], ediciones: [], disb: null };
              for (const el of F.eliminar) {
                const filas = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? ORDER BY id').all(cli.id, el.day_key);
                if (filas.length !== 1 || filas[0].amount_cents !== el.monto) { razonFN = `su(s) pago(s) aplicado(s) del ${el.day_key} en la app son ${filas.length ? filas.map((p) => dineroFN(p.amount_cents)).join(' + ') : 'ninguno'}: no es el caso verificado de un solo pago de ${dineroFN(el.monto)} a eliminar y no se toca`; break; }
                planF.eliminar.push({ spec: el, pago: filas[0] });
              }
              if (!razonFN) for (const ed of F.ediciones) {
                const filas = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? ORDER BY id').all(cli.id, ed.day_key);
                if (filas.length !== 1 || filas[0].amount_cents !== ed.montoAntes) { razonFN = `su(s) pago(s) aplicado(s) del ${ed.day_key} en la app son ${filas.length ? filas.map((p) => dineroFN(p.amount_cents)).join(' + ') : 'ninguno'}: no es el caso verificado de un solo pago de ${dineroFN(ed.montoAntes)} a editar y no se toca`; break; }
                const modo = modoPagoFN(filas[0]);
                if (!modo) { razonFN = `el pago del ${ed.day_key} trae un desglose efectivo/transferencia (${dineroFN(filas[0].efectivo_cents || 0)} / ${dineroFN(filas[0].transferencia_cents || 0)}) que no cuadra con su monto de ${dineroFN(filas[0].amount_cents)}: no se toca`; break; }
                planF.ediciones.push({ spec: ed, pago: filas[0], modo });
              }
              if (!razonFN) {
                const nIns = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, F.insert.day_key).n;
                if (nIns > 0) razonFN = `ya trae ${nIns} pago(s) con dinero aplicado(s) el ${F.insert.day_key} y el caso verificado es que ese día no trae ninguno: no se duplica`;
                else {
                  // GUARDIA CORREGIDA frente al fix anterior: el
                  // desembolso en vivo trae saldo $2,750.00 (el
                  // total normal), NO los $2,970.00 del crédito;
                  // se acepta cualquiera de los dos saldos.
                  const disbs = db.prepare('SELECT * FROM disbursements WHERE client_id = ? AND fecha_desembolso = ? ORDER BY id').all(cli.id, cli.fecha_desembolso);
                  if (disbs.length !== 1) razonFN = `sus desembolsos con fecha ${cli.fecha_desembolso} son ${disbs.length} y el caso verificado es exactamente uno: no se toca`;
                  else if (disbs[0].monto_cents !== F.monto || disbs[0].cuota_cents !== F.cuota) razonFN = `su desembolso trae monto ${dineroFN(disbs[0].monto_cents)} y cuota ${dineroFN(disbs[0].cuota_cents)} y el caso verificado es ${dineroFN(F.monto)} / ${dineroFN(F.cuota)}: no se toca`;
                  else if (!F.disbSaldosAceptados.includes(disbs[0].saldo_cents)) razonFN = `su desembolso trae saldo ${dineroFN(disbs[0].saldo_cents)} y el caso verificado es ${dineroFN(275000)} (el que trae en vivo) o ${dineroFN(297000)}: no se toca`;
                  else { planF.disb = disbs[0]; disbAntesFN = { saldo: disbs[0].saldo_cents, cuotas: disbs[0].cuotas, factor: disbs[0].factor }; }
                }
              }
              if (!razonFN) {
                const roto = cadenaRotaFN(cli);
                if (roto) razonFN = `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroFN(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroFN(cadenaFN(cli.id, cli.saldo_cents).esperado.get(roto.id))}): su historial no es solo de pagos y el ajuste seguro no aplica directo; no se toca`;
              }
            }
          }
        }
        if (razonFN) {
          asentarCliFN(cli ? cli.id : null, 'No aplicó la conversión de Fernando David Albino a crédito normal',
            `Orden de Víctor (2026-12-28): Fernando David Albino Ortiz es crédito normal, como trae la hoja del empleador (monto ${dineroFN(F.monto)}, cuota ${dineroFN(F.cuota)}, total ${dineroFN(F.totalDespues)}), con sus 14 pagos de la hoja que suman ${dineroFN(F.pagadoFinal)} y saldo ${dineroFN(F.saldoFinal)}, activo. Esta partida ya se había omitido en el ajuste de cuatro partidas de la cartera de Jorge porque la guardia anterior exigía que su desembolso trajera saldo ${dineroFN(F.totalAntes)} y en vivo trae ${dineroFN(275000)}; este fix trae la guardia corregida. No aplicado: ${razonFN}. Su crédito y sus pagos siguen como estaban (crédito especial de total ${dineroFN(F.totalAntes)}, terminado el ${F.terminoDia}, saldo ${dineroFN(F.saldoActual)}).`);
        } else {
          const sp = 'sp_fn_fe';
          db.exec(`SAVEPOINT ${sp}`);
          try {
            for (const item of planF.eliminar) {
              db.prepare('DELETE FROM payments WHERE id = ?').run(item.pago.id);
              sumarDiaFN(item.spec.day_key, -item.spec.monto);
            }
            for (const anc of planF.ediciones) {
              db.prepare('UPDATE payments SET amount_cents = ? WHERE id = ?').run(anc.spec.montoDespues, anc.pago.id);
              if (anc.modo === 'efectivo') db.prepare('UPDATE payments SET efectivo_cents = ?, transferencia_cents = 0 WHERE id = ?').run(anc.spec.montoDespues, anc.pago.id);
              if (anc.modo === 'transferencia') db.prepare('UPDATE payments SET transferencia_cents = ?, efectivo_cents = 0 WHERE id = ?').run(anc.spec.montoDespues, anc.pago.id);
              sumarDiaFN(anc.spec.day_key, anc.spec.montoDespues - anc.spec.montoAntes);
            }
            insPagoFN.run(cli.id, PID_FN, F.insert.day_key, F.insert.monto);
            const marcasQuitadas = delMarcaFN.run(cli.id, F.insert.day_key).changes;
            sumarDiaFN(F.insert.day_key, F.insert.monto);
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, factor = ?, total_pagos = 25, termino_day_key = NULL, termino_motivo = NULL WHERE id = ?')
              .run(F.saldoFinal, cuotasDeFN(F.saldoFinal, F.cuota), FACTOR_FN, cli.id);
            db.prepare('UPDATE disbursements SET saldo_cents = ?, cuotas = 25, factor = ? WHERE id = ?')
              .run(F.disbDespues.saldo, FACTOR_FN, planF.disb.id);
            const { reparados } = recalcularCadenaFN(cli.id, F.saldoFinal, F.cuota);
            // ---------- Reverificación ----------
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
            if (cliN.saldo_cents !== F.saldoFinal) throw new Error(`su saldo quedó en ${dineroFN(cliN.saldo_cents)} y no en ${dineroFN(F.saldoFinal)}`);
            if (cliN.termino_day_key) throw new Error(`su crédito sigue marcado como terminado el ${cliN.termino_day_key} y debía quedar activo`);
            if (cliN.termino_motivo) throw new Error(`su crédito conserva motivo de término (${cliN.termino_motivo}) y debía quedar activo sin motivo`);
            if (Math.abs(Number(cliN.factor) - FACTOR_FN) > 1e-9) throw new Error(`su factor quedó en ${cliN.factor} y no en el del crédito normal (1.375)`);
            if (Number(cliN.total_pagos) !== 25) throw new Error(`su total de pagos quedó en ${cliN.total_pagos} y no en 25`);
            const sumaN = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
            if (sumaN.s !== F.pagadoFinal || sumaN.n !== 14) throw new Error(`sus pagos aplicados quedaron sumando ${dineroFN(sumaN.s)} en ${sumaN.n} pago(s) y debían quedar en ${dineroFN(F.pagadoFinal)} en 14 pagos, como trae la hoja`);
            if (listaPagosFN(cli.id) !== listaEsperadaFN(F.pagosFinales)) throw new Error('su lista final de pagos (fecha y monto, en orden) no es la de la hoja del empleador');
            for (const item of planF.eliminar) {
              const queda = db.prepare('SELECT id FROM payments WHERE id = ?').get(item.pago.id);
              if (queda) throw new Error(`su pago del ${item.spec.day_key} no se eliminó`);
            }
            for (const anc of planF.ediciones) {
              const ed = db.prepare('SELECT * FROM payments WHERE id = ?').get(anc.pago.id);
              if (!ed || ed.amount_cents !== anc.spec.montoDespues) throw new Error(`su pago del ${anc.spec.day_key} no quedó en ${dineroFN(anc.spec.montoDespues)}`);
              if (anc.modo === 'efectivo' && ed.efectivo_cents !== anc.spec.montoDespues) throw new Error(`el desglose en efectivo de su pago del ${anc.spec.day_key} no quedó en ${dineroFN(anc.spec.montoDespues)}`);
              if (anc.modo === 'transferencia' && ed.transferencia_cents !== anc.spec.montoDespues) throw new Error(`el desglose en transferencia de su pago del ${anc.spec.day_key} no quedó en ${dineroFN(anc.spec.montoDespues)}`);
            }
            const regI = db.prepare("SELECT id FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(cli.id, F.insert.day_key, F.insert.monto);
            if (!regI) throw new Error(`el pago insertado de ${dineroFN(F.insert.monto)} del ${F.insert.day_key} no quedó registrado`);
            const disbN = db.prepare('SELECT * FROM disbursements WHERE id = ?').get(planF.disb.id);
            if (disbN.saldo_cents !== F.disbDespues.saldo || Number(disbN.cuotas) !== 25 || Math.abs(Number(disbN.factor) - FACTOR_FN) > 1e-9) throw new Error('su desembolso no quedó con los valores del crédito normal');
            verificarCadenaFN(cli.id, F.saldoFinal);
            asentarCliFN(cli.id, 'Convirtió el crédito especial en crédito normal contra la hoja del empleador',
              `Ajuste contra la hoja del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-28: «es crédito normal»; completa la partida que el ajuste de cuatro partidas de la cartera de Jorge omitió porque su guardia exigía el saldo del desembolso en ${dineroFN(F.totalAntes)} y en vivo trae ${dineroFN(disbAntesFN.saldo)}): su crédito quedó como Diario normal, como trae la hoja: monto ${dineroFN(F.monto)}, cuota ${dineroFN(F.cuota)}, total ${dineroFN(F.totalAntes)} → ${dineroFN(F.totalDespues)} (interés ${dineroFN(F.totalDespues - F.monto)}, 37.5%, 25 pagos); su desembolso quedó con los mismos valores (traía saldo ${dineroFN(disbAntesFN.saldo)} y ${disbAntesFN.cuotas} pagos y queda en saldo ${dineroFN(F.disbDespues.saldo)} y 25 pagos). Se eliminaron sus pagos del ${planF.eliminar.map((i) => `${i.spec.day_key} (${dineroFN(i.spec.monto)})`).join(', ')} que la hoja no trae; se editó su pago del 2026-12-08 de ${dineroFN(F.ediciones[0].montoAntes)} a ${dineroFN(F.ediciones[0].montoDespues)} y el del 2026-12-14 de ${dineroFN(F.ediciones[1].montoAntes)} a ${dineroFN(F.ediciones[1].montoDespues)} (el monto se reemplaza, como «Editar pago»); y se registró su pago de ${dineroFN(F.insert.monto)} del ${F.insert.day_key} que trae la hoja, en efectivo, con la convención de inserto de los fixes anteriores (sin saldo de antes). Sus pagos quedan en los 14 de la hoja, que suman ${dineroFN(F.pagadoFinal)}. Se revirtió su término del ${F.terminoDia}: el crédito queda ACTIVO con saldo ${dineroFN(F.saldoFinal)} (el de la hoja).${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) «No dio pago» del día registrado.` : ''}${reparados ? ` Se recalculó el «saldo de antes» de ${reparados} pago(s) para que su cadena quede continua.` : ''} No se tocó ningún otro pago suyo.`);
            db.exec(`RELEASE ${sp}`);
            aplicadaFN = true;
          } catch (eF) {
            db.exec(`ROLLBACK TO ${sp}`);
            db.exec(`RELEASE ${sp}`);
            razonFN = `la verificación final no cuadró y se revirtió la partida: ${eF && eF.message}`;
            asentarCliFN(cli.id, 'No aplicó la conversión de Fernando David Albino a crédito normal',
              `Orden de Víctor (2026-12-28): Fernando David Albino Ortiz es crédito normal, como trae la hoja del empleador (total ${dineroFN(F.totalDespues)}, pagado ${dineroFN(F.pagadoFinal)}, saldo ${dineroFN(F.saldoFinal)}, activo). No aplicado: ${razonFN}. Su crédito y sus pagos siguen como estaban (crédito especial de total ${dineroFN(F.totalAntes)}, terminado el ${F.terminoDia}, saldo ${dineroFN(F.saldoActual)}).`);
          }
        }
        // ---------- Veredicto general (siempre, en la misma
        // transacción que la marca) ----------
        const despuesFN = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_FN);
        const diasFN = [...porDiaFN.entries()].sort().map(([f, m]) => `${f}: ${m >= 0 ? '+' : '−'}${dineroFN(Math.abs(m))}`).join('; ');
        const detalleFN = [
          'Orden de Víctor (2026-12-28), tras el cruce pago por pago contra la hoja del empleador «Gestión de cobranza» (corte 2026-12-24): Fernando David Albino Ortiz (cartera 6, Jorge Borvonio) «es crédito normal». Su partida se había omitido en el ajuste de cuatro partidas de la cartera de Jorge porque la guardia de ese fix exigía que su registro de desembolso trajera saldo $2,970.00 y en vivo trae $2,750.00; este fix trae la guardia corregida (acepta el desembolso en $2,750.00 o en $2,970.00 y verifica su lista completa de pagos). El crédito queda como Diario normal (monto $2,000.00, cuota $110.00, total $2,750.00, interés $750.00, 37.5%, 25 pagos): se eliminan sus pagos del 2026-12-03, 2026-12-04 y 2026-12-10 ($110.00 c/u), se edita el del 2026-12-08 de $550.00 a $440.00 y el del 2026-12-14 de $220.00 a $110.00, se registra el del 2026-12-22 de $110.00, y el crédito queda ACTIVO con los 14 pagos de la hoja que suman $2,530.00 y saldo $220.00 (se revierte su término del 2026-12-21).',
          aplicadaFN ? `Aplicada: Fernando David Albino Ortiz convertido a crédito normal → saldo ${dineroFN(F.saldoFinal)}, activo.` : `Omitida: ${razonFN}.`,
          aplicadaFN ? (diasFN ? `Recaudado que cambia en los Cortes por día: ${diasFN}.` : 'Ningún Corte cambió.') : 'Ningún Corte cambió.',
          aplicadaFN ? `La cartera 6 gana un crédito activo: el de Fernando David Albino Ortiz, que estaba terminado y queda activo con saldo ${dineroFN(F.saldoFinal)}.` : 'El crédito de Fernando David Albino Ortiz no cambió.',
          `Cartera 6 antes: ${antesFN.n} créditos activos, ${dineroFN(antesFN.s)} de saldo. Después: ${despuesFN.n} créditos activos, ${dineroFN(despuesFN.s)} de saldo.`,
          `Caja de la cartera 6 al aplicar: ${cajaFN ? `abierta con día ${cajaFN.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni otros desembolsos, ni condonaciones, ni marcas de adelanto.',
        ].join(' ');
        asentarFN(aplicadaFN ? 'Aplicó la conversión de Fernando David Albino a crédito normal contra la hoja del empleador' : 'No aplicó la conversión de Fernando David Albino a crédito normal contra la hoja del empleador',
          detalleFN,
          aplicadaFN
            ? `aplicado 2026-12-28: Fernando David Albino Ortiz convertido a crédito normal (total $2,750.00), 3 pagos eliminados, 2 editados y el del 2026-12-22 registrado; queda ACTIVO con saldo $220.00; cartera 6 queda con ${despuesFN.n} activos y ${dineroFN(despuesFN.s)} de saldo`
            : `no aplicado 2026-12-28: la partida no cumplió su guardia corregida (${razonFN}); cartera 6 queda con ${despuesFN.n} activos y ${dineroFN(despuesFN.s)} de saldo`);
        console.log(`[fix-fernando-normal] ${aplicadaFN ? 'Aplicada' : 'Omitida'}. Cartera 6: ${despuesFN.n} activos, ${dineroFN(despuesFN.s)}.`);
      });
    } catch (e) {
      console.error('[fix-fernando-normal] Error al verificar/aplicar la conversión:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_FN)) {
          db.tx(() => {
            asentarFN('No aplicó la conversión de Fernando David Albino a crédito normal contra la hoja del empleador',
              `Motivo: error interno al verificar/aplicar la conversión (${e && e.message}). La transacción se revirtió completa: no se registró, editó ni eliminó ningún pago ni se convirtió el crédito y la cartera 6 sigue como estaba.`,
              `no aplicado 2026-12-28: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-fernando-normal] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-28 (tarde) — Fernando David Albino Ortiz
// (253, cartera 6, Jorge Borvonio): TERCER intento de su conversión
// a crédito normal, con la guardia corregida según el diagnóstico
// verificado por lectura directa de su estado de cuenta a las
// 16:50 del 28/12/2026.
//
// Los dos intentos anteriores se omitieron por sus guardias y NO
// tocaron nada: (1) la partida 4 del fix_ajustes_jorge_20261228
// exigía que su registro de desembolso trajera saldo $2,970.00 y
// en vivo trae $2,750.00; (2) el fix_fernando_normal_20261228 ya
// aceptaba ese desembolso, pero exigía que la cadena de «saldo de
// antes» de sus pagos fuera continua anclada en los $2,970.00 del
// encabezado, y NO lo es. El diagnóstico verificado explica por
// qué: la cadena está construida contra el total NORMAL de
// $2,750.00, no contra los $2,970.00 del encabezado — el pago
// #3687 (03/12/2026, $110) trae saldo de antes $1,870.00 =
// $2,750.00 − $880.00 (los 6 pagos anteriores), cuando contra
// $2,970.00 serían $2,090.00 —. Es decir: el crédito nació normal
// ($2,750; su desembolso trae saldo $2,750) y después se alteró
// solo el encabezado a $2,970 (48.5%); con pagos extra la suma
// llegó a $2,970 y el crédito se «terminó» el 2026-12-21.
//
// Estado vivo verificado: cliente 253, TERMINADO el 2026-12-21,
// monto $2,000, cuota $110, total $2,970, interés $970, pagado
// $2,970, saldo $0, sin condonación, con 16 pagos con folio:
// #2882 25/11 $110, #2883 26/11 $110, #2884 27/11 $110, #2885
// 30/11 $220, #2886 01/12 $110, #2887 02/12 $220, #3687 03/12
// $110, #3991 04/12 $110, #4076 07/12 $110, #4504 08/12 $550,
// #4967 10/12 $110, #5682 14/12 $220, #5753 15/12 $220, #6218
// 17/12 $220, #6535 18/12 $110, #6733 21/12 $330.
//
// Víctor ordenó que Fernando «es crédito normal» y debe quedar
// como la hoja del empleador: total $2,750 (interés $750, factor
// 1.375, 25 pagos), ACTIVO, pagado $2,530, saldo $220, con los 14
// pagos exactos de la hoja: 25/11 $110, 26/11 $110, 27/11 $110,
// 30/11 $220, 01/12 $110, 02/12 $220, 07/12 $110, 08/12 $440,
// 14/12 $110, 15/12 $220, 17/12 $220, 18/12 $110, 21/12 $330,
// 22/12 $110. Operaciones: se ELIMINAN #3687 (03/12), #3991
// (04/12) y #4967 (10/12); se EDITA #4504 (08/12) de $550 a $440
// y #5682 (14/12) de $220 a $110 (el monto se reemplaza, como
// «Editar pago», con su desglose); se INSERTA el pago del
// 2026-12-22 de $110 (efectivo, applied=1, saldo de antes NULL,
// convención de los fixes anteriores, quitando la marca «No dio
// pago» de ese día si la hubiera); encabezado y desembolso
// quedan en total $2,750 / interés $750 / factor 1.375 / 25
// pagos; se revierte el término (termino_day_key y
// termino_motivo en NULL, crédito ACTIVO); y se RECALCULA toda
// la cadena de «saldo de antes» desde el total $2,750 sobre la
// lista final de 14 pagos en orden cronológico (la cadena final
// cierra en el saldo $220).
//
// GUARDIA v3 (corregida): verifica el estado vivo por la LISTA
// EXACTA de los 16 pagos con sus folios, días y montos, el
// encabezado (total $2,970 = saldo $0 + $2,970 pagados, terminado
// el 2026-12-21, sin condonación) y el desembolso en $2,750. NO
// exige continuidad de la cadena vieja contra $2,970 (esa fue la
// causa de la omisión anterior); SÍ verifica, como corroboración,
// que la cadena vieja sea continua contra $2,750 en los pagos
// que se CONSERVAN (los que traen «saldo de antes» asentado):
// si tampoco lo es, la partida se OMITE y la causa exacta queda
// asentada en la bitácora de la cartera 6.
//
// EJECUCIÓN ÚNICA: los dos intentos anteriores asentaron su
// veredicto dos veces en la bitácora (16:47 y 16:49), como si el
// bloque corriera en dos arranques antes de marcarse. Este fix
// RECLAMA su marca en config con un INSERT OR IGNORE atómico y
// confirmado ANTES de hacer cualquier otra cosa: si la marca ya
// existe, el bloque no hace nada (ni la operación ni el
// veredicto se repiten); si la reclama, el veredicto y el texto
// final de la marca se escriben dentro de la misma transacción
// del ajuste. NO se toca a ningún otro cliente ni cartera, ni
// cajas (no se abre ni se cierra ninguna: la app está EN USO),
// ni movimientos, ni otros desembolsos, ni condonaciones, ni
// marcas de adelanto. SW a v82.
{
  const MARCA_FIX_F3 = 'fix_fernando_normal_v3_20261228';
  const reclamoF3 = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_F3,
    'reclamado 2026-12-28: un arranque tomó este fix; el veredicto queda asentado en la bitácora de la cartera 6 y este fix no se reintenta solo');
  if (reclamoF3.changes === 1) {
    const PID_F3 = 6;
    const F3 = { id: 253, nombre: 'Fernando David Albino Ortiz', fecha: '2026-11-24', monto: 200000, cuota: 11000,
      totalAntes: 297000, factorAntes: 297000 / 200000, totalDespues: 275000,
      pagadoActual: 297000, saldoActual: 0, terminoDia: '2026-12-21',
      pagadoFinal: 253000, saldoFinal: 22000, disbSaldo: 275000,
      pagosActuales: [
        [2882, '2026-11-25', 11000], [2883, '2026-11-26', 11000], [2884, '2026-11-27', 11000], [2885, '2026-11-30', 22000],
        [2886, '2026-12-01', 11000], [2887, '2026-12-02', 22000], [3687, '2026-12-03', 11000], [3991, '2026-12-04', 11000],
        [4076, '2026-12-07', 11000], [4504, '2026-12-08', 55000], [4967, '2026-12-10', 11000], [5682, '2026-12-14', 22000],
        [5753, '2026-12-15', 22000], [6218, '2026-12-17', 22000], [6535, '2026-12-18', 11000], [6733, '2026-12-21', 33000],
      ],
      eliminar: [
        { id: 3687, day_key: '2026-12-03', monto: 11000 },
        { id: 3991, day_key: '2026-12-04', monto: 11000 },
        { id: 4967, day_key: '2026-12-10', monto: 11000 },
      ],
      ediciones: [
        { id: 4504, day_key: '2026-12-08', montoAntes: 55000, montoDespues: 44000 },
        { id: 5682, day_key: '2026-12-14', montoAntes: 22000, montoDespues: 11000 },
      ],
      insert: { day_key: '2026-12-22', monto: 11000 },
      pagosFinales: [
        ['2026-11-25', 11000], ['2026-11-26', 11000], ['2026-11-27', 11000], ['2026-11-30', 22000],
        ['2026-12-01', 11000], ['2026-12-02', 22000], ['2026-12-07', 11000], ['2026-12-08', 44000],
        ['2026-12-14', 11000], ['2026-12-15', 22000], ['2026-12-17', 22000], ['2026-12-18', 11000],
        ['2026-12-21', 33000], ['2026-12-22', 11000],
      ] };
    const FACTOR_F3 = F3.totalDespues / F3.monto;
    const IDS_ELIMINAR_F3 = new Set(F3.eliminar.map((e) => e.id));
    const victorF3 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidF3 = victorF3 ? victorF3.id : null;
    const dineroF3 = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normF3 = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distF3 = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const nombreOkF3 = (cli, nombre) => normF3(cli.name) === normF3(nombre) || distF3(normF3(cli.name), normF3(nombre)) <= 2;
    const asentarF3 = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidF3, 'victor', PID_F3, null, accion, detalle);
      db.prepare('UPDATE config SET value = ? WHERE key = ?').run(marcaValor, MARCA_FIX_F3);
    };
    const asentarCliF3 = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidF3, 'victor', PID_F3, cliId, accion, detalle);
    };
    const cuotasDeF3 = (saldo, cuota) => (saldo === 0 ? 0 : Math.round((saldo / cuota) * 100) / 100);
    // Modo de un pago según su desglose efectivo/transferencia
    // (igual que en el fix anterior).
    const modoPagoF3 = (p) => {
      const ef = p.efectivo_cents, tr = p.transferencia_cents;
      if (ef == null && tr == null) return 'simple';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (ef || 0) > 0 && !(tr || 0)) return 'efectivo';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (tr || 0) > 0 && !(ef || 0)) return 'transferencia';
      return null;
    };
    const listaPagosF3 = (cliId) => db.prepare('SELECT day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId)
      .map((p) => `${p.day_key}:${p.amount_cents}`).join('|');
    const listaEsperadaF3 = (lista) => lista.map(([d, m]) => `${d}:${m}`).join('|');
    // Corroboración v3: camina los pagos aplicados en orden
    // cronológico (day_key, id) con la cadena anclada en el total
    // NORMAL ($2,750) y devuelve el primer pago CONSERVADO cuyo
    // «saldo de antes» asentado no sea el que le corresponde en
    // esa cadena (los pagos sin «saldo de antes» no corroboran ni
    // contradicen; los que se eliminan no se revisan, pero su
    // monto sí corre en la cadena porque ocurrieron en su fecha).
    const cadenaCorroboraF3 = (cliId) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      let corre = F3.totalDespues;
      for (const p of rows) {
        if (!IDS_ELIMINAR_F3.has(p.id) && p.saldo_antes_cents != null && p.saldo_antes_cents !== corre) {
          return { pago: p, esperado: corre };
        }
        corre -= p.amount_cents;
      }
      return null;
    };
    // Recalcula TODA la cadena de «saldo de antes» desde el total
    // normal sobre la lista final de pagos (solo los pagos que
    // traen la cadena asentada; el insertado del 22/12 queda con
    // saldo de antes NULL, como se ordenó) y devuelve en cuánto
    // cierra la cadena.
    const recalcularCadenaF3 = (cliId) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      const upd = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
      let corre = F3.totalDespues;
      let reparados = 0;
      for (const p of rows) {
        if (p.saldo_antes_cents != null) {
          upd.run(corre, cuotasDeF3(corre, F3.cuota), p.id);
          reparados += 1;
        }
        corre -= p.amount_cents;
      }
      return { reparados, cierra: corre };
    };
    const verificarCadenaF3 = (cliId) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      let corre = F3.totalDespues;
      for (const p of rows) {
        if (p.saldo_antes_cents != null && p.saldo_antes_cents !== corre) {
          throw new Error(`su cadena recalculada no cierra (el pago #${p.id} del ${p.day_key} trae ${dineroF3(p.saldo_antes_cents)} y correspondería ${dineroF3(corre)})`);
        }
        corre -= p.amount_cents;
      }
      if (corre !== F3.saldoFinal) throw new Error(`su cadena cierra en ${dineroF3(corre)} y no en su saldo final ${dineroF3(F3.saldoFinal)}`);
    };
    try {
      const antesF3 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_F3);
      const cajaF3 = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_F3);
      const porDiaF3 = new Map();
      const sumarDiaF3 = (dia, monto) => porDiaF3.set(dia, (porDiaF3.get(dia) || 0) + monto);
      let aplicadaF3 = false;
      let razonF3 = '';
      db.tx(() => {
        const insPagoF3 = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, metodo) VALUES (?, ?, ?, ?, 1, 'efectivo')");
        const delMarcaF3 = db.prepare("DELETE FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'");
        const F = F3;
        let planF3 = null;
        const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(F.id);
        if (!cli) razonF3 = `no existe el cliente ${F.id}`;
        else if (cli.portfolio_id !== PID_F3) razonF3 = `el cliente ${F.id} está en la cartera ${cli.portfolio_id} y no en la 6: no es el caso verificado`;
        else if (!nombreOkF3(cli, F.nombre)) razonF3 = `el cliente ${F.id} se llama «${cli.name}» y no «${F.nombre}»: no es el caso verificado`;
        else if (cli.termino_day_key !== F.terminoDia) razonF3 = `su crédito no está terminado el ${F.terminoDia} como el caso verificado (termino_day_key: ${cli.termino_day_key || 'sin término, sigue activo'}): no es el caso verificado`;
        else if (cli.termino_motivo === 'condonacion') razonF3 = 'su crédito terminó por condonación y el caso verificado es que liquidó su crédito especial: no se toca';
        else if (cli.fecha_desembolso !== F.fecha) razonF3 = `su fecha de desembolso es ${cli.fecha_desembolso} y no ${F.fecha} (la verificada): no es el caso verificado`;
        else if (cli.monto_otorgado_cents !== F.monto) razonF3 = `su monto otorgado es ${dineroF3(cli.monto_otorgado_cents)} y no ${dineroF3(F.monto)} (el verificado): no es el caso verificado`;
        else if (cli.cuota_cents !== F.cuota) razonF3 = `su cuota es ${dineroF3(cli.cuota_cents)} y no ${dineroF3(F.cuota)} (la verificada): no es el caso verificado`;
        else if (cli.saldo_cents !== F.saldoActual) razonF3 = `su saldo vivo es ${dineroF3(cli.saldo_cents)} y no ${dineroF3(F.saldoActual)} (el verificado): algo cambió después de la verificación`;
        else if (cli.factor != null && Math.abs(Number(cli.factor) - F.factorAntes) > 1e-9) razonF3 = `su factor es ${cli.factor} y no el del crédito especial verificado (1.485, total ${dineroF3(F.totalAntes)}): no es el caso verificado`;
        else {
          const suma = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
          if (suma.s !== F.pagadoActual || suma.n !== F.pagosActuales.length) razonF3 = `sus pagos aplicados suman ${dineroF3(suma.s)} en ${suma.n} pago(s) y el caso verificado es ${dineroF3(F.pagadoActual)} en ${F.pagosActuales.length}: algo cambió después de la verificación`;
          else {
            // LISTA EXACTA por folio: todos sus pagos (aplicados
            // o no) deben ser exactamente los 16 verificados, en
            // orden cronológico, cada uno aplicado y con su día
            // y monto.
            const filas = db.prepare('SELECT id, day_key, amount_cents, applied FROM payments WHERE client_id = ? ORDER BY day_key, id').all(cli.id);
            let difF3 = '';
            if (filas.length !== F.pagosActuales.length) difF3 = `trae ${filas.length} pago(s) en total y el caso verificado son exactamente ${F.pagosActuales.length}`;
            else {
              for (let i = 0; i < filas.length; i++) {
                const [fid, fdia, fmonto] = F.pagosActuales[i];
                const f = filas[i];
                if (f.id !== fid || f.day_key !== fdia || f.amount_cents !== fmonto || f.applied !== 1) {
                  difF3 = `su pago en la posición ${i + 1} es el #${f.id} del ${f.day_key} por ${dineroF3(f.amount_cents)}${f.applied === 1 ? '' : ' (sin aplicar)'} y el verificado es el #${fid} del ${fdia} por ${dineroF3(fmonto)} aplicado`;
                  break;
                }
              }
            }
            if (difF3) razonF3 = `su lista de pagos no es la verificada folio por folio en su estado de cuenta: ${difF3}: algo cambió después de la verificación y no se toca`;
            else {
              const nCond = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
              if (nCond > 0) razonF3 = `trae ${nCond} condonación(es) y el caso verificado es que no trae ninguna: su historial no es solo de pagos y no se toca`;
              else {
                planF3 = { eliminar: [], ediciones: [], disb: null };
                for (const el of F.eliminar) {
                  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(el.id);
                  if (!p || p.client_id !== cli.id || p.day_key !== el.day_key || p.amount_cents !== el.monto || p.applied !== 1) { razonF3 = `su pago #${el.id} a eliminar no está como el caso verificado (un pago aplicado de ${dineroF3(el.monto)} del ${el.day_key}): no se toca`; break; }
                  planF3.eliminar.push({ spec: el, pago: p });
                }
                if (!razonF3) for (const ed of F.ediciones) {
                  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(ed.id);
                  if (!p || p.client_id !== cli.id || p.day_key !== ed.day_key || p.amount_cents !== ed.montoAntes || p.applied !== 1) { razonF3 = `su pago #${ed.id} a editar no está como el caso verificado (un pago aplicado de ${dineroF3(ed.montoAntes)} del ${ed.day_key}): no se toca`; break; }
                  const modo = modoPagoF3(p);
                  if (!modo) { razonF3 = `el pago #${ed.id} del ${ed.day_key} trae un desglose efectivo/transferencia (${dineroF3(p.efectivo_cents || 0)} / ${dineroF3(p.transferencia_cents || 0)}) que no cuadra con su monto de ${dineroF3(p.amount_cents)}: no se toca`; break; }
                  planF3.ediciones.push({ spec: ed, pago: p, modo });
                }
                if (!razonF3) {
                  // El desembolso verificado en vivo trae saldo
                  // $2,750.00 (el total normal): se exige ese
                  // valor exacto.
                  const disbs = db.prepare('SELECT * FROM disbursements WHERE client_id = ? AND fecha_desembolso = ? ORDER BY id').all(cli.id, cli.fecha_desembolso);
                  if (disbs.length !== 1) razonF3 = `sus desembolsos con fecha ${cli.fecha_desembolso} son ${disbs.length} y el caso verificado es exactamente uno: no se toca`;
                  else if (disbs[0].monto_cents !== F.monto || disbs[0].cuota_cents !== F.cuota) razonF3 = `su desembolso trae monto ${dineroF3(disbs[0].monto_cents)} y cuota ${dineroF3(disbs[0].cuota_cents)} y el caso verificado es ${dineroF3(F.monto)} / ${dineroF3(F.cuota)}: no se toca`;
                  else if (disbs[0].saldo_cents !== F.disbSaldo) razonF3 = `su desembolso trae saldo ${dineroF3(disbs[0].saldo_cents)} y el verificado en vivo es ${dineroF3(F.disbSaldo)} (el total del crédito normal): no se toca`;
                  else planF3.disb = disbs[0];
                }
                if (!razonF3) {
                  // CORROBORACIÓN v3: la cadena vieja debe ser
                  // continua contra el total NORMAL ($2,750) en
                  // los pagos que se conservan. (Contra $2,970
                  // NO lo es: esa exigencia fue la causa de la
                  // omisión del intento anterior.)
                  const rota = cadenaCorroboraF3(cli.id);
                  if (rota) razonF3 = `su cadena de «saldo de antes» tampoco es continua contra el total normal de ${dineroF3(F.totalDespues)} en los pagos que se conservan (el pago #${rota.pago.id} del ${rota.pago.day_key}, que se conserva, trae ${dineroF3(rota.pago.saldo_antes_cents)} y por esa cadena correspondería ${dineroF3(rota.esperado)}): su historial no es el verificado y no se toca`;
                }
              }
            }
          }
        }
        if (razonF3) {
          asentarCliF3(cli ? cli.id : null, 'No aplicó la conversión de Fernando David Albino a crédito normal (tercer intento)',
            `Orden de Víctor (2026-12-28): Fernando David Albino Ortiz es crédito normal, como trae la hoja del empleador (monto ${dineroF3(F.monto)}, cuota ${dineroF3(F.cuota)}, total ${dineroF3(F.totalDespues)}), con sus 14 pagos de la hoja que suman ${dineroF3(F.pagadoFinal)} y saldo ${dineroF3(F.saldoFinal)}, activo. Es el tercer intento: el primero se omitió porque su guardia exigía el desembolso en ${dineroF3(F.totalAntes)} y en vivo trae ${dineroF3(F.disbSaldo)}; el segundo, porque exigía la cadena de «saldo de antes» continua contra ${dineroF3(F.totalAntes)}, cuando la cadena verificada está construida contra el total normal de ${dineroF3(F.totalDespues)} (su pago #3687 del 2026-12-03 trae saldo de antes ${dineroF3(187000)} = ${dineroF3(F.totalDespues)} − ${dineroF3(88000)} de los 6 pagos anteriores). Este fix trae la guardia corregida (lista exacta de sus 16 pagos por folio y corroboración de la cadena contra ${dineroF3(F.totalDespues)} en los pagos que se conservan). No aplicado: ${razonF3}. Su crédito y sus pagos siguen como estaban (crédito especial de total ${dineroF3(F.totalAntes)}, terminado el ${F.terminoDia}, saldo ${dineroF3(F.saldoActual)}).`);
        } else {
          const sp = 'sp_f3_fe';
          db.exec(`SAVEPOINT ${sp}`);
          try {
            for (const item of planF3.eliminar) {
              db.prepare('DELETE FROM payments WHERE id = ?').run(item.pago.id);
              sumarDiaF3(item.spec.day_key, -item.spec.monto);
            }
            for (const anc of planF3.ediciones) {
              db.prepare('UPDATE payments SET amount_cents = ? WHERE id = ?').run(anc.spec.montoDespues, anc.pago.id);
              if (anc.modo === 'efectivo') db.prepare('UPDATE payments SET efectivo_cents = ?, transferencia_cents = 0 WHERE id = ?').run(anc.spec.montoDespues, anc.pago.id);
              if (anc.modo === 'transferencia') db.prepare('UPDATE payments SET transferencia_cents = ?, efectivo_cents = 0 WHERE id = ?').run(anc.spec.montoDespues, anc.pago.id);
              sumarDiaF3(anc.spec.day_key, anc.spec.montoDespues - anc.spec.montoAntes);
            }
            const insF3 = insPagoF3.run(cli.id, PID_F3, F.insert.day_key, F.insert.monto);
            const marcasQuitadas = delMarcaF3.run(cli.id, F.insert.day_key).changes;
            sumarDiaF3(F.insert.day_key, F.insert.monto);
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, factor = ?, total_pagos = 25, termino_day_key = NULL, termino_motivo = NULL WHERE id = ?')
              .run(F.saldoFinal, cuotasDeF3(F.saldoFinal, F.cuota), FACTOR_F3, cli.id);
            db.prepare('UPDATE disbursements SET saldo_cents = ?, cuotas = 25, factor = ? WHERE id = ?')
              .run(F.totalDespues, FACTOR_F3, planF3.disb.id);
            const { reparados } = recalcularCadenaF3(cli.id);
            // ---------- Reverificación ----------
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
            if (cliN.saldo_cents !== F.saldoFinal) throw new Error(`su saldo quedó en ${dineroF3(cliN.saldo_cents)} y no en ${dineroF3(F.saldoFinal)}`);
            if (cliN.termino_day_key) throw new Error(`su crédito sigue marcado como terminado el ${cliN.termino_day_key} y debía quedar activo`);
            if (cliN.termino_motivo) throw new Error(`su crédito conserva motivo de término (${cliN.termino_motivo}) y debía quedar activo sin motivo`);
            if (Math.abs(Number(cliN.factor) - FACTOR_F3) > 1e-9) throw new Error(`su factor quedó en ${cliN.factor} y no en el del crédito normal (1.375)`);
            if (Number(cliN.total_pagos) !== 25) throw new Error(`su total de pagos quedó en ${cliN.total_pagos} y no en 25`);
            const sumaN = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
            if (sumaN.s !== F.pagadoFinal || sumaN.n !== 14) throw new Error(`sus pagos aplicados quedaron sumando ${dineroF3(sumaN.s)} en ${sumaN.n} pago(s) y debían quedar en ${dineroF3(F.pagadoFinal)} en 14 pagos, como trae la hoja`);
            if (listaPagosF3(cli.id) !== listaEsperadaF3(F.pagosFinales)) throw new Error('su lista final de pagos (fecha y monto, en orden) no es la de la hoja del empleador');
            for (const item of planF3.eliminar) {
              const queda = db.prepare('SELECT id FROM payments WHERE id = ?').get(item.pago.id);
              if (queda) throw new Error(`su pago #${item.spec.id} del ${item.spec.day_key} no se eliminó`);
            }
            for (const anc of planF3.ediciones) {
              const ed = db.prepare('SELECT * FROM payments WHERE id = ?').get(anc.pago.id);
              if (!ed || ed.amount_cents !== anc.spec.montoDespues) throw new Error(`su pago #${anc.spec.id} del ${anc.spec.day_key} no quedó en ${dineroF3(anc.spec.montoDespues)}`);
              if (anc.modo === 'efectivo' && ed.efectivo_cents !== anc.spec.montoDespues) throw new Error(`el desglose en efectivo de su pago #${anc.spec.id} del ${anc.spec.day_key} no quedó en ${dineroF3(anc.spec.montoDespues)}`);
              if (anc.modo === 'transferencia' && ed.transferencia_cents !== anc.spec.montoDespues) throw new Error(`el desglose en transferencia de su pago #${anc.spec.id} del ${anc.spec.day_key} no quedó en ${dineroF3(anc.spec.montoDespues)}`);
            }
            const regI = db.prepare("SELECT id, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(cli.id, F.insert.day_key, F.insert.monto);
            if (!regI) throw new Error(`el pago insertado de ${dineroF3(F.insert.monto)} del ${F.insert.day_key} no quedó registrado`);
            if (Number(regI.id) !== Number(insF3.lastInsertRowid)) throw new Error('el pago registrado del 2026-12-22 no es el insertado por este fix');
            if (regI.saldo_antes_cents != null) throw new Error('el pago insertado del 2026-12-22 debía quedar sin «saldo de antes» (convención del inserto) y trae uno asentado');
            const disbN = db.prepare('SELECT * FROM disbursements WHERE id = ?').get(planF3.disb.id);
            if (disbN.saldo_cents !== F.totalDespues || Number(disbN.cuotas) !== 25 || Math.abs(Number(disbN.factor) - FACTOR_F3) > 1e-9) throw new Error('su desembolso no quedó con los valores del crédito normal');
            verificarCadenaF3(cli.id);
            asentarCliF3(cli.id, 'Convirtió el crédito especial en crédito normal contra la hoja del empleador (tercer intento)',
              `Ajuste contra la hoja del empleador «Gestión de cobranza» (orden de Víctor, 2026-12-28: «es crédito normal»; tercer intento, con la guardia corregida tras verificar que su cadena de «saldo de antes» está construida contra el total normal): su crédito quedó como Diario normal, como trae la hoja: monto ${dineroF3(F.monto)}, cuota ${dineroF3(F.cuota)}, total ${dineroF3(F.totalAntes)} → ${dineroF3(F.totalDespues)} (interés ${dineroF3(F.totalDespues - F.monto)}, 37.5%, 25 pagos); su desembolso quedó con los mismos valores (traía saldo ${dineroF3(F.disbSaldo)} y queda en saldo ${dineroF3(F.totalDespues)} y 25 pagos). Se eliminaron sus pagos ${planF3.eliminar.map((i) => `#${i.spec.id} del ${i.spec.day_key} (${dineroF3(i.spec.monto)})`).join(', ')} que la hoja no trae; se editó su pago #4504 del 2026-12-08 de ${dineroF3(F.ediciones[0].montoAntes)} a ${dineroF3(F.ediciones[0].montoDespues)} y el #5682 del 2026-12-14 de ${dineroF3(F.ediciones[1].montoAntes)} a ${dineroF3(F.ediciones[1].montoDespues)} (el monto se reemplaza, como «Editar pago»); y se registró su pago de ${dineroF3(F.insert.monto)} del ${F.insert.day_key} que trae la hoja, en efectivo, con la convención de inserto de los fixes anteriores (sin saldo de antes). Sus pagos quedan en los 14 de la hoja, que suman ${dineroF3(F.pagadoFinal)}. Se revirtió su término del ${F.terminoDia}: el crédito queda ACTIVO con saldo ${dineroF3(F.saldoFinal)} (el de la hoja).${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) «No dio pago» del día registrado.` : ''}${reparados ? ` Se recalculó el «saldo de antes» de ${reparados} pago(s) desde el total ${dineroF3(F.totalDespues)} para que su cadena quede continua y cierre en su saldo.` : ''} No se tocó ningún otro pago suyo.`);
            db.exec(`RELEASE ${sp}`);
            aplicadaF3 = true;
          } catch (eF) {
            db.exec(`ROLLBACK TO ${sp}`);
            db.exec(`RELEASE ${sp}`);
            razonF3 = `la verificación final no cuadró y se revirtió la partida: ${eF && eF.message}`;
            asentarCliF3(cli.id, 'No aplicó la conversión de Fernando David Albino a crédito normal (tercer intento)',
              `Orden de Víctor (2026-12-28): Fernando David Albino Ortiz es crédito normal, como trae la hoja del empleador (total ${dineroF3(F.totalDespues)}, pagado ${dineroF3(F.pagadoFinal)}, saldo ${dineroF3(F.saldoFinal)}, activo). No aplicado: ${razonF3}. Su crédito y sus pagos siguen como estaban (crédito especial de total ${dineroF3(F.totalAntes)}, terminado el ${F.terminoDia}, saldo ${dineroF3(F.saldoActual)}).`);
          }
        }
        // ---------- Veredicto general (una sola vez: la marca
        // ya quedó reclamada atómicamente antes de la
        // transacción y aquí solo se actualiza su texto) ----------
        const despuesF3 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_F3);
        const diasF3 = [...porDiaF3.entries()].sort().map(([f, m]) => `${f}: ${m >= 0 ? '+' : '−'}${dineroF3(Math.abs(m))}`).join('; ');
        const detalleF3 = [
          'Orden de Víctor (2026-12-28), tras el cruce pago por pago contra la hoja del empleador «Gestión de cobranza» (corte 2026-12-24): Fernando David Albino Ortiz (cartera 6, Jorge Borvonio) «es crédito normal». Es el TERCER intento de su conversión: el primero (partida del ajuste de cuatro partidas de la cartera de Jorge) se omitió porque su guardia exigía que el registro de desembolso trajera saldo $2,970.00 y en vivo trae $2,750.00; el segundo (fix_fernando_normal_20261228) se omitió porque exigía la cadena de «saldo de antes» continua contra los $2,970.00 del encabezado, y la verificación directa de su estado (28/12/2026, 16:50) mostró que la cadena está construida contra el total NORMAL de $2,750.00 (su pago #3687 del 2026-12-03 trae saldo de antes $1,870.00 = $2,750.00 − $880.00 de los 6 pagos anteriores): el crédito nació normal y solo se alteró el encabezado a $2,970.00 (48.5%). Este fix verifica la lista exacta de sus 16 pagos por folio, el encabezado (total $2,970.00, saldo $0.00, terminado el 2026-12-21, sin condonación) y el desembolso en $2,750.00, y corrobora la cadena vieja contra $2,750.00 en los pagos que se conservan. El crédito queda como Diario normal (monto $2,000.00, cuota $110.00, total $2,750.00, interés $750.00, 37.5%, 25 pagos): se eliminan sus pagos #3687 del 2026-12-03, #3991 del 2026-12-04 y #4967 del 2026-12-10 ($110.00 c/u), se edita el #4504 del 2026-12-08 de $550.00 a $440.00 y el #5682 del 2026-12-14 de $220.00 a $110.00, se registra el del 2026-12-22 de $110.00, se recalcula toda la cadena de «saldo de antes» desde $2,750.00 y el crédito queda ACTIVO con los 14 pagos de la hoja que suman $2,530.00 y saldo $220.00 (se revierte su término del 2026-12-21).',
          aplicadaF3 ? `Aplicada: Fernando David Albino Ortiz convertido a crédito normal → saldo ${dineroF3(F.saldoFinal)}, activo.` : `Omitida: ${razonF3}.`,
          aplicadaF3 ? (diasF3 ? `Recaudado que cambia en los Cortes por día: ${diasF3}.` : 'Ningún Corte cambió.') : 'Ningún Corte cambió.',
          aplicadaF3 ? `La cartera 6 gana un crédito activo: el de Fernando David Albino Ortiz, que estaba terminado y queda activo con saldo ${dineroF3(F.saldoFinal)}.` : 'El crédito de Fernando David Albino Ortiz no cambió.',
          `Cartera 6 antes: ${antesF3.n} créditos activos, ${dineroF3(antesF3.s)} de saldo. Después: ${despuesF3.n} créditos activos, ${dineroF3(despuesF3.s)} de saldo.`,
          `Caja de la cartera 6 al aplicar: ${cajaF3 ? `abierta con día ${cajaF3.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni otros desembolsos, ni condonaciones, ni marcas de adelanto.',
        ].join(' ');
        asentarF3(aplicadaF3 ? 'Aplicó la conversión de Fernando David Albino a crédito normal contra la hoja del empleador (tercer intento)' : 'No aplicó la conversión de Fernando David Albino a crédito normal contra la hoja del empleador (tercer intento)',
          detalleF3,
          aplicadaF3
            ? `aplicado 2026-12-28: Fernando David Albino Ortiz convertido a crédito normal (total $2,750.00), 3 pagos eliminados (#3687, #3991, #4967), 2 editados (#4504 a $440.00, #5682 a $110.00) y el del 2026-12-22 registrado; cadena recalculada desde $2,750.00; queda ACTIVO con saldo $220.00; cartera 6 queda con ${despuesF3.n} activos y ${dineroF3(despuesF3.s)} de saldo`
            : `no aplicado 2026-12-28: el tercer intento no cumplió su guardia corregida (${razonF3}); cartera 6 queda con ${despuesF3.n} activos y ${dineroF3(despuesF3.s)} de saldo`);
        console.log(`[fix-fernando-normal-v3] ${aplicadaF3 ? 'Aplicada' : 'Omitida'}. Cartera 6: ${despuesF3.n} activos, ${dineroF3(despuesF3.s)}.`);
      });
    } catch (e) {
      console.error('[fix-fernando-normal-v3] Error al verificar/aplicar la conversión:', e && e.message);
      try {
        db.tx(() => {
          asentarF3('No aplicó la conversión de Fernando David Albino a crédito normal contra la hoja del empleador (tercer intento)',
            `Motivo: error interno al verificar/aplicar la conversión (${e && e.message}). La transacción se revirtió completa: no se registró, editó ni eliminó ningún pago ni se convirtió el crédito y la cartera 6 sigue como estaba.`,
            `no aplicado 2026-12-28: error interno (${e && e.message}); transacción revertida`);
        });
      } catch (e2) {
        console.error('[fix-fernando-normal-v3] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-28 (tarde) — Gabriela Estefania Vargas Ramirez
// (278, cartera 8, Rafaela Ficachi): su pago de HOY 2026-12-28 fue
// de $250.00 y quedó registrado en $200.00; Víctor indica que la
// app no le permite modificarlo ni quitarlo, así que la corrección
// entra por este ajuste, con la misma mecánica de «Editar pago»
// (el monto se reemplaza, nunca se suma).
//
// Estado vivo verificado (leído en vivo hoy 28/12/2026 por la
// tarde, tras el fix_pago_gabriela_20261228 que le registró su
// pago faltante del 2026-12-14): Semanal, monto $4,000.00,
// desembolso 2026-10-13, total $6,080.00, cuota $760.00, pagado
// $5,270.00 en 10 pagos aplicados, saldo $810.00, crédito activo,
// 12 movimientos. Su ÚLTIMO pago es el #7482: day_key 2026-12-28,
// $200.00, TRANSFERENCIA (así consta en su recibo verificado),
// con «saldo de antes» $1,010.00; su pago anterior es el del
// 2026-12-22 ($200.00, con «saldo de antes» $1,210.00 ya reparado
// por el fix de hoy).
//
// Operación: se EDITA el pago #7482 de $200.00 a $250.00,
// manteniéndolo como transferencia (su desglose queda en
// transferencia $250.00 / efectivo $0.00), con el mismo day_key
// 2026-12-28 y el mismo folio #7482 (el recibo se genera desde el
// pago, así que queda con el monto corregido). Es su último pago:
// ningún pago posterior necesita reparación de cadena y el
// «saldo de antes» del propio #7482 NO cambia ($1,010.00, el de
// antes de este pago). El saldo del crédito pasa de $810.00 a
// $760.00 (= $1,010.00 − $250.00, la fórmula de «Editar pago») y
// el pagado de $5,270.00 a $5,320.00; sus cuotas restantes quedan
// en 1 ($760.00 ÷ $760.00). El recaudado del Corte de hoy
// 2026-12-28 de la cartera 8 sube $50.00, en transferencia.
//
// GUARDIAS (si una falla, NO se toca nada y el motivo exacto
// queda en el veredicto): el renglón es el cliente 278, de la
// cartera 8, con su nombre (se tolera una errata de captura de
// hasta 2 letras, como en los fixes anteriores), crédito activo
// (sin término), fecha de desembolso 2026-10-13, monto otorgado
// $4,000.00 y cuota $760.00; su saldo vivo es EXACTAMENTE
// $810.00 y la suma de sus pagos aplicados es EXACTAMENTE
// $5,270.00 en 10 pagos; NO trae condonaciones; el pago #7482
// sigue siendo suyo, aplicado, del 2026-12-28, de $200.00, por
// transferencia (método y desglose) y con «saldo de antes»
// $1,010.00; es su ÚLTIMO pago (ningún pago con folio mayor ni
// aplicado con fecha posterior); su pago del 2026-12-22 sigue
// intacto ($200.00, «saldo de antes» $1,210.00); y su cadena de
// «saldo de antes» es continua anclada en su total de $6,080.00
// (los pagos sin cadena asentada, como el insertado del
// 2026-12-14, no corroboran ni contradicen, pero su monto sí
// corre en la cadena).
//
// EJECUCIÓN ÚNICA: la marca en config se RECLAMA con un INSERT
// OR IGNORE atómico y confirmado ANTES de hacer cualquier otra
// cosa: si la marca ya existe, el bloque no hace nada (ni la
// operación ni el veredicto se repiten); si la reclama, el
// veredicto y el texto final de la marca se escriben dentro de
// la misma transacción del ajuste. NO se toca a ningún otro
// cliente ni cartera, ni cajas (no se abre ni se cierra ninguna:
// la app está EN USO), ni movimientos, ni desembolsos, ni
// condonaciones, ni marcas de adelanto. El veredicto completo
// queda asentado en la bitácora de la cartera 8 en la misma
// transacción que la marca, porque los logs de Render no son
// accesibles. SW a v83.
{
  const MARCA_FIX_GM = 'fix_monto_pago_gabriela_20261228';
  const reclamoGM = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_GM,
    'reclamado 2026-12-28: un arranque tomó este fix; el veredicto queda asentado en la bitácora de la cartera 8 y este fix no se reintenta solo');
  if (reclamoGM.changes === 1) {
    const PID_GM = 8;
    const GM = { id: 278, nombre: 'Gabriela Estefania Vargas Ramirez', fecha: '2026-10-13',
      monto: 400000, cuota: 76000, total: 608000,
      pagadoActual: 527000, numPagos: 10, saldoActual: 81000,
      pagadoFinal: 532000, saldoFinal: 76000,
      pago: { id: 7482, day_key: '2026-12-28', montoAntes: 20000, montoDespues: 25000, saldoAntes: 101000 },
      previo: { day_key: '2026-12-22', monto: 20000, saldoAntes: 121000 } };
    const victorGM = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidGM = victorGM ? victorGM.id : null;
    const dineroGM = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normGM = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distGM = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const nombreOkGM = (cli, nombre) => normGM(cli.name) === normGM(nombre) || distGM(normGM(cli.name), normGM(nombre)) <= 2;
    const asentarGM = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidGM, 'victor', PID_GM, null, accion, detalle);
      db.prepare('UPDATE config SET value = ? WHERE key = ?').run(marcaValor, MARCA_FIX_GM);
    };
    const asentarCliGM = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidGM, 'victor', PID_GM, cliId, accion, detalle);
    };
    const cuotasDeGM = (saldo, cuota) => (saldo === 0 ? 0 : Math.round((saldo / cuota) * 100) / 100);
    // Modo de un pago según su desglose efectivo/transferencia
    // (igual que en los fixes anteriores).
    const modoPagoGM = (p) => {
      const ef = p.efectivo_cents, tr = p.transferencia_cents;
      if (ef == null && tr == null) return 'simple';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (ef || 0) > 0 && !(tr || 0)) return 'efectivo';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (tr || 0) > 0 && !(ef || 0)) return 'transferencia';
      return null;
    };
    // Camina los pagos aplicados en orden cronológico (day_key,
    // id) con la cadena anclada en el total del crédito y devuelve
    // el primer pago cuyo «saldo de antes» asentado no sea el que
    // le corresponde (los pagos sin cadena no corroboran ni
    // contradicen, pero su monto sí corre), o en cuánto cierra.
    const cadenaGM = (cliId) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      let corre = GM.total;
      for (const p of rows) {
        if (p.saldo_antes_cents != null && p.saldo_antes_cents !== corre) return { roto: p, esperado: corre };
        corre -= p.amount_cents;
      }
      return { cierra: corre };
    };
    try {
      const antesGM = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_GM);
      const cajaGM = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_GM);
      let aplicadoGM = false;
      let razonGM = '';
      db.tx(() => {
        const G = GM;
        let pagoGM = null;
        const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(G.id);
        if (!cli) razonGM = `no existe el cliente ${G.id}`;
        else if (cli.portfolio_id !== PID_GM) razonGM = `el cliente ${G.id} está en la cartera ${cli.portfolio_id} y no en la 8: no es el caso verificado`;
        else if (!nombreOkGM(cli, G.nombre)) razonGM = `el cliente ${G.id} se llama «${cli.name}» y no «${G.nombre}»: no es el caso verificado`;
        else if (cli.termino_day_key) razonGM = `su crédito ya terminó (el ${cli.termino_day_key}) y el caso verificado es un crédito activo: no se toca`;
        else if (cli.fecha_desembolso !== G.fecha) razonGM = `su fecha de desembolso es ${cli.fecha_desembolso} y no ${G.fecha} (la verificada): no es el caso verificado`;
        else if (cli.monto_otorgado_cents !== G.monto) razonGM = `su monto otorgado es ${dineroGM(cli.monto_otorgado_cents)} y no ${dineroGM(G.monto)} (el verificado): no es el caso verificado`;
        else if (cli.cuota_cents !== G.cuota) razonGM = `su cuota es ${dineroGM(cli.cuota_cents)} y no ${dineroGM(G.cuota)} (la verificada): no es el caso verificado`;
        else if (cli.saldo_cents !== G.saldoActual) razonGM = `su saldo vivo es ${dineroGM(cli.saldo_cents)} y no ${dineroGM(G.saldoActual)} (el verificado): algo cambió después de la verificación`;
        else {
          const suma = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
          if (suma.s !== G.pagadoActual || suma.n !== G.numPagos) razonGM = `sus pagos aplicados suman ${dineroGM(suma.s)} en ${suma.n} pago(s) y el caso verificado es ${dineroGM(G.pagadoActual)} en ${G.numPagos}: algo cambió después de la verificación`;
          else {
            const nCond = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
            if (nCond > 0) razonGM = `trae ${nCond} condonación(es) y el caso verificado es que no trae ninguna: su historial no es solo de pagos y no se toca`;
            else {
              const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(G.pago.id);
              if (!p) razonGM = `no existe el pago #${G.pago.id}: no es el caso verificado`;
              else if (p.client_id !== cli.id || p.portfolio_id !== PID_GM) razonGM = `el pago #${G.pago.id} no es de Gabriela (cliente ${p.client_id}, cartera ${p.portfolio_id}): no es el caso verificado`;
              else if (p.day_key !== G.pago.day_key) razonGM = `su pago #${G.pago.id} es del ${p.day_key} y no del ${G.pago.day_key} (el verificado): no se toca`;
              else if (p.amount_cents !== G.pago.montoAntes) razonGM = `su pago #${G.pago.id} del ${G.pago.day_key} es de ${dineroGM(p.amount_cents)} y no de ${dineroGM(G.pago.montoAntes)} (el verificado): algo cambió después de la verificación`;
              else if (p.applied !== 1) razonGM = `su pago #${G.pago.id} del ${G.pago.day_key} no está aplicado: no es el caso verificado`;
              else if (p.metodo !== 'transferencia') razonGM = `su pago #${G.pago.id} del ${G.pago.day_key} trae método «${p.metodo}» y el verificado es transferencia: no se toca`;
              else if (modoPagoGM(p) !== 'transferencia') razonGM = `su pago #${G.pago.id} del ${G.pago.day_key} trae un desglose efectivo/transferencia (${dineroGM(p.efectivo_cents || 0)} / ${dineroGM(p.transferencia_cents || 0)}) que no cuadra como transferencia pura de su monto de ${dineroGM(p.amount_cents)}: no se toca`;
              else if (p.saldo_antes_cents !== G.pago.saldoAntes) razonGM = `su pago #${G.pago.id} del ${G.pago.day_key} trae «saldo de antes» ${p.saldo_antes_cents == null ? 'sin asentar' : dineroGM(p.saldo_antes_cents)} y el verificado es ${dineroGM(G.pago.saldoAntes)}: no se toca`;
              else {
                const posterior = db.prepare('SELECT id, day_key, amount_cents, applied FROM payments WHERE client_id = ? AND id > ? ORDER BY id LIMIT 1').get(cli.id, G.pago.id);
                if (posterior) razonGM = `trae un pago posterior al #${G.pago.id} (el #${posterior.id} del ${posterior.day_key} por ${dineroGM(posterior.amount_cents)}${posterior.applied === 1 ? '' : ', sin aplicar'}): el #${G.pago.id} ya no es su último pago y no se toca`;
                else {
                  const prev = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').all(cli.id, G.previo.day_key);
                  if (prev.length !== 1 || prev[0].amount_cents !== G.previo.monto || prev[0].saldo_antes_cents !== G.previo.saldoAntes) razonGM = `su pago del ${G.previo.day_key} no está como el verificado (exactamente uno aplicado de ${dineroGM(G.previo.monto)} con «saldo de antes» ${dineroGM(G.previo.saldoAntes)}): no se toca`;
                  else {
                    const cad = cadenaGM(cli.id);
                    if (cad.roto) razonGM = `su cadena de «saldo de antes» no es continua contra su total de ${dineroGM(G.total)} (el pago #${cad.roto.id} del ${cad.roto.day_key} trae ${dineroGM(cad.roto.saldo_antes_cents)} y por su cadena correspondería ${dineroGM(cad.esperado)}): su historial no es el verificado y no se toca`;
                    else if (cad.cierra !== G.saldoActual) razonGM = `su cadena de pagos cierra en ${dineroGM(cad.cierra)} y no en su saldo verificado de ${dineroGM(G.saldoActual)}: su historial no es el verificado y no se toca`;
                    else pagoGM = p;
                  }
                }
              }
            }
          }
        }
        if (razonGM) {
          asentarCliGM(cli ? cli.id : null, 'No aplicó la corrección del monto del pago de hoy de Gabriela Vargas',
            `Orden de Víctor (2026-12-28): el pago de Gabriela Estefania Vargas Ramirez (cartera 8, Rafaela Ficachi) de hoy 2026-12-28 fue de $250.00 y quedó registrado en $200.00 (pago #7482, transferencia), y la app no le permite modificarlo ni quitarlo; se corrige con la mecánica de «Editar pago» (el monto se reemplaza). No aplicado: ${razonGM}. Su pago #7482 sigue en $200.00 y su saldo en $810.00.`);
        } else {
          const sp = 'sp_gm_pago';
          db.exec(`SAVEPOINT ${sp}`);
          try {
            db.prepare('UPDATE payments SET amount_cents = ?, efectivo_cents = 0, transferencia_cents = ?, metodo = ? WHERE id = ?')
              .run(G.pago.montoDespues, G.pago.montoDespues, 'transferencia', pagoGM.id);
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?')
              .run(G.saldoFinal, cuotasDeGM(G.saldoFinal, G.cuota), cli.id);
            // ---------- Reverificación ----------
            const pN = db.prepare('SELECT * FROM payments WHERE id = ?').get(G.pago.id);
            if (!pN || pN.amount_cents !== G.pago.montoDespues) throw new Error(`su pago #${G.pago.id} no quedó en ${dineroGM(G.pago.montoDespues)}`);
            if (pN.transferencia_cents !== G.pago.montoDespues || (pN.efectivo_cents || 0) !== 0) throw new Error(`el desglose de su pago #${G.pago.id} no quedó en transferencia ${dineroGM(G.pago.montoDespues)} / efectivo $0.00`);
            if (pN.metodo !== 'transferencia') throw new Error(`el método de su pago #${G.pago.id} no quedó en transferencia`);
            if (pN.day_key !== G.pago.day_key) throw new Error(`su pago #${G.pago.id} cambió de día (quedó el ${pN.day_key})`);
            if (pN.saldo_antes_cents !== G.pago.saldoAntes) throw new Error(`el «saldo de antes» de su pago #${G.pago.id} cambió (quedó en ${dineroGM(pN.saldo_antes_cents)}) y debía conservarse en ${dineroGM(G.pago.saldoAntes)}`);
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
            if (cliN.saldo_cents !== G.saldoFinal) throw new Error(`su saldo quedó en ${dineroGM(cliN.saldo_cents)} y no en ${dineroGM(G.saldoFinal)}`);
            if (cliN.termino_day_key) throw new Error(`su crédito quedó marcado como terminado el ${cliN.termino_day_key} y debía seguir activo`);
            const sumaN = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
            if (sumaN.s !== G.pagadoFinal || sumaN.n !== G.numPagos) throw new Error(`sus pagos aplicados quedaron sumando ${dineroGM(sumaN.s)} en ${sumaN.n} pago(s) y debían quedar en ${dineroGM(G.pagadoFinal)} en ${G.numPagos}`);
            const cadN = cadenaGM(cli.id);
            if (cadN.roto) throw new Error(`su cadena de «saldo de antes» no cierra tras la edición (el pago #${cadN.roto.id} del ${cadN.roto.day_key} trae ${dineroGM(cadN.roto.saldo_antes_cents)} y correspondería ${dineroGM(cadN.esperado)})`);
            if (cadN.cierra !== G.saldoFinal) throw new Error(`su cadena de pagos cierra en ${dineroGM(cadN.cierra)} y no en su saldo final ${dineroGM(G.saldoFinal)}`);
            const prevN = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').all(cli.id, G.previo.day_key);
            if (prevN.length !== 1 || prevN[0].amount_cents !== G.previo.monto || prevN[0].saldo_antes_cents !== G.previo.saldoAntes) throw new Error(`su pago del ${G.previo.day_key} no quedó intacto`);
            asentarCliGM(cli.id, 'Corrigió el monto del pago de hoy de Gabriela Vargas a $250.00',
              `Corrección del monto de su pago de hoy (orden de Víctor, 2026-12-28: su pago fue de ${dineroGM(G.pago.montoDespues)} y quedó registrado en ${dineroGM(G.pago.montoAntes)}; la app no le permitió modificarlo ni quitarlo): su pago #${G.pago.id} del ${G.pago.day_key} se editó de ${dineroGM(G.pago.montoAntes)} a ${dineroGM(G.pago.montoDespues)} con la mecánica de «Editar pago» (el monto se reemplaza, nunca se suma), manteniéndolo como transferencia (desglose: transferencia ${dineroGM(G.pago.montoDespues)} / efectivo $0.00), con el mismo folio y el mismo día; su recibo se genera desde el pago y queda con el monto corregido. Es su último pago: ningún pago posterior necesitó reparación de cadena y el «saldo de antes» del propio pago se conserva en ${dineroGM(G.pago.saldoAntes)}. Su saldo bajó de ${dineroGM(G.saldoActual)} a ${dineroGM(G.saldoFinal)} y su pagado subió de ${dineroGM(G.pagadoActual)} a ${dineroGM(G.pagadoFinal)}; le resta 1 cuota de ${dineroGM(G.cuota)}. El recaudado del Corte de hoy ${G.pago.day_key} de la cartera 8 sube ${dineroGM(G.pago.montoDespues - G.pago.montoAntes)}, en transferencia. No se tocó ningún otro pago suyo.`);
            db.exec(`RELEASE ${sp}`);
            aplicadoGM = true;
          } catch (eG) {
            db.exec(`ROLLBACK TO ${sp}`);
            db.exec(`RELEASE ${sp}`);
            razonGM = `la verificación final no cuadró y se revirtió la corrección: ${eG && eG.message}`;
            asentarCliGM(cli.id, 'No aplicó la corrección del monto del pago de hoy de Gabriela Vargas',
              `Orden de Víctor (2026-12-28): el pago de Gabriela Estefania Vargas Ramirez (cartera 8, Rafaela Ficachi) de hoy 2026-12-28 fue de $250.00 y quedó registrado en $200.00 (pago #7482, transferencia), y la app no le permite modificarlo ni quitarlo; se corrige con la mecánica de «Editar pago» (el monto se reemplaza). No aplicado: ${razonGM}. Su pago #7482 sigue en $200.00 y su saldo en $810.00.`);
          }
        }
        // ---------- Veredicto general (una sola vez: la marca
        // ya quedó reclamada atómicamente antes de la
        // transacción y aquí solo se actualiza su texto) ----------
        const despuesGM = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_GM);
        const detalleGM = [
          'Orden de Víctor (2026-12-28): el pago de Gabriela Estefania Vargas Ramirez (cartera 8, Rafaela Ficachi) de hoy 2026-12-28 fue de $250.00 y quedó registrado en $200.00 — su pago #7482, por transferencia, el último de su historial (Semanal de $4,000.00, desembolso 2026-10-13, total $6,080.00, cuota $760.00) — y la app no le permite modificarlo ni quitarlo. La corrección edita ese pago a $250.00 con la mecánica de «Editar pago» (el monto se reemplaza, nunca se suma), manteniéndolo como transferencia y con el mismo folio y día; su saldo pasa de $810.00 a $760.00 y su pagado de $5,270.00 a $5,320.00.',
          aplicadoGM ? `Aplicada: su pago #7482 del 2026-12-28 quedó en ${dineroGM(GM.pago.montoDespues)} por transferencia; Gabriela queda con saldo ${dineroGM(GM.saldoFinal)} y pagado ${dineroGM(GM.pagadoFinal)}.` : `Omitida: ${razonGM}.`,
          aplicadoGM ? `Recaudado que cambia en los Cortes por día: 2026-12-28: +${dineroGM(GM.pago.montoDespues - GM.pago.montoAntes)} (en transferencia, cartera 8).` : 'Ningún Corte cambió.',
          `Cartera 8 antes: ${antesGM.n} créditos activos, ${dineroGM(antesGM.s)} de saldo. Después: ${despuesGM.n} créditos activos, ${dineroGM(despuesGM.s)} de saldo.`,
          `Caja de la cartera 8 al aplicar: ${cajaGM ? `abierta con día ${cajaGM.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni otros desembolsos, ni condonaciones, ni marcas de adelanto.',
        ].join(' ');
        asentarGM(aplicadoGM ? 'Aplicó la corrección del monto del pago de hoy de Gabriela Vargas ($200.00 → $250.00)' : 'No aplicó la corrección del monto del pago de hoy de Gabriela Vargas ($200.00 → $250.00)',
          detalleGM,
          aplicadoGM
            ? `aplicado 2026-12-28: el pago #7482 de Gabriela Estefania Vargas Ramirez (cartera 8) del 2026-12-28 se editó de $200.00 a $250.00 (transferencia, mismo folio y día); su saldo bajó de $810.00 a $760.00 y su pagado subió a $5,320.00; cartera 8 queda con ${despuesGM.n} activos y ${dineroGM(despuesGM.s)} de saldo`
            : `no aplicado 2026-12-28: la corrección del pago #7482 de Gabriela Estefania Vargas Ramirez no cumplió su guardia (${razonGM}); cartera 8 queda con ${despuesGM.n} activos y ${dineroGM(despuesGM.s)} de saldo`);
        console.log(`[fix-monto-pago-gabriela] ${aplicadoGM ? 'Aplicada' : 'Omitida'}. Cartera 8: ${despuesGM.n} activos, ${dineroGM(despuesGM.s)}.`);
      });
    } catch (e) {
      console.error('[fix-monto-pago-gabriela] Error al verificar/aplicar la corrección:', e && e.message);
      try {
        db.tx(() => {
          asentarGM('No aplicó la corrección del monto del pago de hoy de Gabriela Vargas ($200.00 → $250.00)',
            `Motivo: error interno al verificar/aplicar la corrección (${e && e.message}). La transacción se revirtió completa: no se editó ningún pago y la cartera 8 sigue como estaba.`,
            `no aplicado 2026-12-28: error interno (${e && e.message}); transacción revertida`);
        });
      } catch (e2) {
        console.error('[fix-monto-pago-gabriela] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}
// =====================================================================
// FIX ÚNICO 2026-12-28 (v2) — Cartera 8 (Rafaela Ficachi): corrección
// del monto del pago de hoy de Gabriela Estefania Vargas Ramirez
// (cliente 278), de $200.00 a $250.00.
//
// SEGUNDO INTENTO. El fix anterior (fix_monto_pago_gabriela_20261228,
// SW v83) se OMITIÓ a sí mismo en producción y NO tocó nada: su
// guardia exigía que el pago #7482 fuera su último pago POR FOLIO
// (ningún pago con id mayor), pero el pago retroactivo del
// 2026-12-14 (#7519, insertado después por fix_pago_gabriela_20261228)
// tiene folio mayor aunque su day_key (2026-12-14) es ANTERIOR al del
// #7482 (2026-12-28). La bitácora de la cartera 8 asentó esa omisión
// a las 17:47 con la causa exacta, y la lectura en vivo de las 17:49
// confirmó que Gabriela sigue EXACTAMENTE en el estado verificado:
// saldo $810.00, pagado $5,270.00 en 10 pagos aplicados, pago #7482
// de $200.00 por transferencia con day_key 2026-12-28 y «saldo de
// antes» $1,010.00, pago #7519 de $200.00 en efectivo con day_key
// 2026-12-14, y pago del 2026-12-22 de $200.00 con «saldo de antes»
// $1,210.00.
//
// LA DIFERENCIA DE ESTE v2: la condición de «último pago» se evalúa
// POR FECHA (day_key, y en su caso id dentro del mismo día), NO por
// folio: el #7482 es su pago aplicado de fecha más reciente
// (2026-12-28) y ningún pago aplicado suyo trae un day_key posterior
// ni el mismo day_key con folio mayor. La guardia ACEPTA
// explícitamente la existencia del #7519 (day_key 2026-12-14,
// $200.00, efectivo) como pago cronológicamente anterior aunque
// tenga folio mayor, y la reverificación confirma que queda intacto.
//
// LA ORDEN (la misma): Víctor indica que el pago de hoy 2026-12-28
// de Gabriela fue de $250.00 y quedó registrado en $200.00 — es el
// pago #7482, por transferencia (12:59 p. m.; su recibo verificado
// trae ese monto y ese método) — y que la app no le permite
// modificarlo ni quitarlo (el «Editar pago» solo opera sobre el día
// de la caja abierta y el pago ya quedó asentado). La corrección usa
// la mecánica de «Editar pago»: el monto del pago #7482 se REEMPLAZA
// de $200.00 a $250.00 (nunca se suma un segundo pago), manteniendo
// método transferencia y el desglose transferencia $250.00 /
// efectivo $0.00, con el mismo folio y el mismo day_key 2026-12-28.
// Como es su último pago POR FECHA, ningún pago posterior necesita
// reparación de cadena y el «saldo de antes» del propio pago
// ($1,010.00) se conserva intacto. Su saldo baja de $810.00 a
// $760.00 y su pagado sube de $5,270.00 a $5,320.00; le resta 1
// cuota de $760.00. El recibo del pago se genera desde el pago y
// queda con el monto corregido. El recaudado del Corte de hoy
// 2026-12-28 de la cartera 8 sube $50.00, en transferencia.
//
// GUARDIAS (si una falla, NO se toca nada y el motivo exacto
// queda en el veredicto): el renglón es el cliente 278, de la
// cartera 8, con su nombre (se tolera una errata de captura de
// hasta 2 letras, como en los fixes anteriores), crédito activo
// (sin término), fecha de desembolso 2026-10-13, monto otorgado
// $4,000.00 y cuota $760.00; su saldo vivo es EXACTAMENTE
// $810.00 y la suma de sus pagos aplicados es EXACTAMENTE
// $5,270.00 en 10 pagos; NO trae condonaciones; el pago #7482
// sigue siendo suyo, aplicado, del 2026-12-28, de $200.00, por
// transferencia (método y desglose) y con «saldo de antes»
// $1,010.00; es su ÚLTIMO pago POR FECHA (ningún pago aplicado
// con day_key posterior a 2026-12-28 ni con el mismo day_key y
// folio mayor); el pago #7519 sigue siendo suyo, aplicado, del
// 2026-12-14, de $200.00 y en efectivo (pago anterior aunque su
// folio sea mayor); su pago del 2026-12-22 sigue intacto ($200.00,
// «saldo de antes» $1,210.00); y su cadena de «saldo de antes» es
// continua anclada en su total de $6,080.00 (los pagos sin cadena
// asentada, como el insertado del 2026-12-14, no corroboran ni
// contradicen, pero su monto sí corre en la cadena).
//
// EJECUCIÓN ÚNICA: la marca en config se RECLAMA con un INSERT
// OR IGNORE atómico y confirmado ANTES de hacer cualquier otra
// cosa: si la marca ya existe, el bloque no hace nada (ni la
// operación ni el veredicto se repiten); si la reclama, el
// veredicto y el texto final de la marca se escriben dentro de
// la misma transacción del ajuste. NO se toca a ningún otro
// cliente ni cartera, ni cajas (no se abre ni se cierra ninguna:
// la app está EN USO), ni movimientos, ni desembolsos, ni
// condonaciones, ni marcas de adelanto. El veredicto completo
// queda asentado en la bitácora de la cartera 8 en la misma
// transacción que la marca, porque los logs de Render no son
// accesibles. SW a v84.
{
  const MARCA_FIX_G2 = 'fix_monto_pago_gabriela_v2_20261228';
  const reclamoG2 = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_G2,
    'reclamado 2026-12-28: un arranque tomó este fix (v2); el veredicto queda asentado en la bitácora de la cartera 8 y este fix no se reintenta solo');
  if (reclamoG2.changes === 1) {
    const PID_G2 = 8;
    const G2 = { id: 278, nombre: 'Gabriela Estefania Vargas Ramirez', fecha: '2026-10-13',
      monto: 400000, cuota: 76000, total: 608000,
      pagadoActual: 527000, numPagos: 10, saldoActual: 81000,
      pagadoFinal: 532000, saldoFinal: 76000,
      pago: { id: 7482, day_key: '2026-12-28', montoAntes: 20000, montoDespues: 25000, saldoAntes: 101000 },
      retro: { id: 7519, day_key: '2026-12-14', monto: 20000 },
      previo: { day_key: '2026-12-22', monto: 20000, saldoAntes: 121000 } };
    const victorG2 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidG2 = victorG2 ? victorG2.id : null;
    const dineroG2 = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normG2 = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distG2 = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const nombreOkG2 = (cli, nombre) => normG2(cli.name) === normG2(nombre) || distG2(normG2(cli.name), normG2(nombre)) <= 2;
    const asentarG2 = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidG2, 'victor', PID_G2, null, accion, detalle);
      db.prepare('UPDATE config SET value = ? WHERE key = ?').run(marcaValor, MARCA_FIX_G2);
    };
    const asentarCliG2 = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidG2, 'victor', PID_G2, cliId, accion, detalle);
    };
    const cuotasDeG2 = (saldo, cuota) => (saldo === 0 ? 0 : Math.round((saldo / cuota) * 100) / 100);
    // Modo de un pago según su desglose efectivo/transferencia
    // (igual que en los fixes anteriores).
    const modoPagoG2 = (p) => {
      const ef = p.efectivo_cents, tr = p.transferencia_cents;
      if (ef == null && tr == null) return 'simple';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (ef || 0) > 0 && !(tr || 0)) return 'efectivo';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (tr || 0) > 0 && !(ef || 0)) return 'transferencia';
      return null;
    };
    // Camina los pagos aplicados en orden cronológico (day_key,
    // id) con la cadena anclada en el total del crédito y devuelve
    // el primer pago cuyo «saldo de antes» asentado no sea el que
    // le corresponde (los pagos sin cadena no corroboran ni
    // contradicen, pero su monto sí corre), o en cuánto cierra.
    const cadenaG2 = (cliId) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      let corre = G2.total;
      for (const p of rows) {
        if (p.saldo_antes_cents != null && p.saldo_antes_cents !== corre) return { roto: p, esperado: corre };
        corre -= p.amount_cents;
      }
      return { cierra: corre };
    };
    try {
      const antesG2 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_G2);
      const cajaG2 = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_G2);
      let aplicadoG2 = false;
      let razonG2 = '';
      db.tx(() => {
        const G = G2;
        let pagoG2 = null;
        const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(G.id);
        if (!cli) razonG2 = `no existe el cliente ${G.id}`;
        else if (cli.portfolio_id !== PID_G2) razonG2 = `el cliente ${G.id} está en la cartera ${cli.portfolio_id} y no en la 8: no es el caso verificado`;
        else if (!nombreOkG2(cli, G.nombre)) razonG2 = `el cliente ${G.id} se llama «${cli.name}» y no «${G.nombre}»: no es el caso verificado`;
        else if (cli.termino_day_key) razonG2 = `su crédito ya terminó (el ${cli.termino_day_key}) y el caso verificado es un crédito activo: no se toca`;
        else if (cli.fecha_desembolso !== G.fecha) razonG2 = `su fecha de desembolso es ${cli.fecha_desembolso} y no ${G.fecha} (la verificada): no es el caso verificado`;
        else if (cli.monto_otorgado_cents !== G.monto) razonG2 = `su monto otorgado es ${dineroG2(cli.monto_otorgado_cents)} y no ${dineroG2(G.monto)} (el verificado): no es el caso verificado`;
        else if (cli.cuota_cents !== G.cuota) razonG2 = `su cuota es ${dineroG2(cli.cuota_cents)} y no ${dineroG2(G.cuota)} (la verificada): no es el caso verificado`;
        else if (cli.saldo_cents !== G.saldoActual) razonG2 = `su saldo vivo es ${dineroG2(cli.saldo_cents)} y no ${dineroG2(G.saldoActual)} (el verificado): algo cambió después de la verificación`;
        else {
          const suma = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
          if (suma.s !== G.pagadoActual || suma.n !== G.numPagos) razonG2 = `sus pagos aplicados suman ${dineroG2(suma.s)} en ${suma.n} pago(s) y el caso verificado es ${dineroG2(G.pagadoActual)} en ${G.numPagos}: algo cambió después de la verificación`;
          else {
            const nCond = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
            if (nCond > 0) razonG2 = `trae ${nCond} condonación(es) y el caso verificado es que no trae ninguna: su historial no es solo de pagos y no se toca`;
            else {
              const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(G.pago.id);
              if (!p) razonG2 = `no existe el pago #${G.pago.id}: no es el caso verificado`;
              else if (p.client_id !== cli.id || p.portfolio_id !== PID_G2) razonG2 = `el pago #${G.pago.id} no es de Gabriela (cliente ${p.client_id}, cartera ${p.portfolio_id}): no es el caso verificado`;
              else if (p.day_key !== G.pago.day_key) razonG2 = `su pago #${G.pago.id} es del ${p.day_key} y no del ${G.pago.day_key} (el verificado): no se toca`;
              else if (p.amount_cents !== G.pago.montoAntes) razonG2 = `su pago #${G.pago.id} del ${G.pago.day_key} es de ${dineroG2(p.amount_cents)} y no de ${dineroG2(G.pago.montoAntes)} (el verificado): algo cambió después de la verificación`;
              else if (p.applied !== 1) razonG2 = `su pago #${G.pago.id} del ${G.pago.day_key} no está aplicado: no es el caso verificado`;
              else if (p.metodo !== 'transferencia') razonG2 = `su pago #${G.pago.id} del ${G.pago.day_key} trae método «${p.metodo}» y el verificado es transferencia: no se toca`;
              else if (modoPagoG2(p) !== 'transferencia') razonG2 = `su pago #${G.pago.id} del ${G.pago.day_key} trae un desglose efectivo/transferencia (${dineroG2(p.efectivo_cents || 0)} / ${dineroG2(p.transferencia_cents || 0)}) que no cuadra como transferencia pura de su monto de ${dineroG2(p.amount_cents)}: no se toca`;
              else if (p.saldo_antes_cents !== G.pago.saldoAntes) razonG2 = `su pago #${G.pago.id} del ${G.pago.day_key} trae «saldo de antes» ${p.saldo_antes_cents == null ? 'sin asentar' : dineroG2(p.saldo_antes_cents)} y el verificado es ${dineroG2(G.pago.saldoAntes)}: no se toca`;
              else {
                // «Último pago» POR FECHA (day_key), no por folio:
                // el pago retroactivo #7519 (2026-12-14) tiene
                // folio mayor que el #7482 y es cronológicamente
                // ANTERIOR, así que NO cuenta como posterior. Solo
                // bloquea un pago aplicado con day_key posterior
                // al del #7482, o con el mismo day_key y folio
                // mayor (ese sí quedaría después en el orden
                // cronológico day_key/id).
                const posteriorFecha = db.prepare('SELECT id, day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND (day_key > ? OR (day_key = ? AND id > ?)) ORDER BY day_key, id LIMIT 1').get(cli.id, G.pago.day_key, G.pago.day_key, G.pago.id);
                if (posteriorFecha) razonG2 = `trae un pago aplicado posterior por fecha al #${G.pago.id} (el #${posteriorFecha.id} del ${posteriorFecha.day_key} por ${dineroG2(posteriorFecha.amount_cents)}): el #${G.pago.id} ya no es su último pago por fecha y no se toca`;
                else {
                  const retro = db.prepare('SELECT * FROM payments WHERE id = ?').get(G.retro.id);
                  if (!retro) razonG2 = `no existe el pago retroactivo #${G.retro.id} del ${G.retro.day_key}: no es el caso verificado`;
                  else if (retro.client_id !== cli.id || retro.portfolio_id !== PID_G2) razonG2 = `el pago #${G.retro.id} no es de Gabriela (cliente ${retro.client_id}, cartera ${retro.portfolio_id}): no es el caso verificado`;
                  else if (retro.day_key !== G.retro.day_key) razonG2 = `su pago retroactivo #${G.retro.id} es del ${retro.day_key} y no del ${G.retro.day_key} (el verificado): no se toca`;
                  else if (retro.amount_cents !== G.retro.monto) razonG2 = `su pago retroactivo #${G.retro.id} del ${G.retro.day_key} es de ${dineroG2(retro.amount_cents)} y no de ${dineroG2(G.retro.monto)} (el verificado): no se toca`;
                  else if (retro.applied !== 1) razonG2 = `su pago retroactivo #${G.retro.id} del ${G.retro.day_key} no está aplicado: no es el caso verificado`;
                  else if (retro.metodo !== 'efectivo') razonG2 = `su pago retroactivo #${G.retro.id} del ${G.retro.day_key} trae método «${retro.metodo}» y el verificado es efectivo: no se toca`;
                  else {
                    const prev = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').all(cli.id, G.previo.day_key);
                    if (prev.length !== 1 || prev[0].amount_cents !== G.previo.monto || prev[0].saldo_antes_cents !== G.previo.saldoAntes) razonG2 = `su pago del ${G.previo.day_key} no está como el verificado (exactamente uno aplicado de ${dineroG2(G.previo.monto)} con «saldo de antes» ${dineroG2(G.previo.saldoAntes)}): no se toca`;
                    else {
                      const cad = cadenaG2(cli.id);
                      if (cad.roto) razonG2 = `su cadena de «saldo de antes» no es continua contra su total de ${dineroG2(G.total)} (el pago #${cad.roto.id} del ${cad.roto.day_key} trae ${dineroG2(cad.roto.saldo_antes_cents)} y por su cadena correspondería ${dineroG2(cad.esperado)}): su historial no es el verificado y no se toca`;
                      else if (cad.cierra !== G.saldoActual) razonG2 = `su cadena de pagos cierra en ${dineroG2(cad.cierra)} y no en su saldo verificado de ${dineroG2(G.saldoActual)}: su historial no es el verificado y no se toca`;
                      else pagoG2 = p;
                    }
                  }
                }
              }
            }
          }
        }
        if (razonG2) {
          asentarCliG2(cli ? cli.id : null, 'No aplicó la corrección del monto del pago de hoy de Gabriela Vargas (v2)',
            `Orden de Víctor (2026-12-28): el pago de Gabriela Estefania Vargas Ramirez (cartera 8, Rafaela Ficachi) de hoy 2026-12-28 fue de $250.00 y quedó registrado en $200.00 (pago #7482, transferencia), y la app no le permite modificarlo ni quitarlo; se corrige con la mecánica de «Editar pago» (el monto se reemplaza). Segundo intento (v2): la condición de último pago se evalúa por fecha y no por folio, aceptando el pago retroactivo #7519 del 2026-12-14 como anterior aunque su folio sea mayor. No aplicado: ${razonG2}. Su pago #7482 sigue en $200.00 y su saldo en $810.00.`);
        } else {
          const sp = 'sp_g2_pago';
          db.exec(`SAVEPOINT ${sp}`);
          try {
            db.prepare('UPDATE payments SET amount_cents = ?, efectivo_cents = 0, transferencia_cents = ?, metodo = ? WHERE id = ?')
              .run(G.pago.montoDespues, G.pago.montoDespues, 'transferencia', pagoG2.id);
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?')
              .run(G.saldoFinal, cuotasDeG2(G.saldoFinal, G.cuota), cli.id);
            // ---------- Reverificación ----------
            const pN = db.prepare('SELECT * FROM payments WHERE id = ?').get(G.pago.id);
            if (!pN || pN.amount_cents !== G.pago.montoDespues) throw new Error(`su pago #${G.pago.id} no quedó en ${dineroG2(G.pago.montoDespues)}`);
            if (pN.transferencia_cents !== G.pago.montoDespues || (pN.efectivo_cents || 0) !== 0) throw new Error(`el desglose de su pago #${G.pago.id} no quedó en transferencia ${dineroG2(G.pago.montoDespues)} / efectivo $0.00`);
            if (pN.metodo !== 'transferencia') throw new Error(`el método de su pago #${G.pago.id} no quedó en transferencia`);
            if (pN.day_key !== G.pago.day_key) throw new Error(`su pago #${G.pago.id} cambió de día (quedó el ${pN.day_key})`);
            if (pN.saldo_antes_cents !== G.pago.saldoAntes) throw new Error(`el «saldo de antes» de su pago #${G.pago.id} cambió (quedó en ${dineroG2(pN.saldo_antes_cents)}) y debía conservarse en ${dineroG2(G.pago.saldoAntes)}`);
            const retroN = db.prepare('SELECT * FROM payments WHERE id = ?').get(G.retro.id);
            if (!retroN || retroN.amount_cents !== G.retro.monto || retroN.day_key !== G.retro.day_key || retroN.metodo !== 'efectivo' || retroN.applied !== 1) throw new Error(`su pago retroactivo #${G.retro.id} del ${G.retro.day_key} no quedó intacto`);
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
            if (cliN.saldo_cents !== G.saldoFinal) throw new Error(`su saldo quedó en ${dineroG2(cliN.saldo_cents)} y no en ${dineroG2(G.saldoFinal)}`);
            if (cliN.termino_day_key) throw new Error(`su crédito quedó marcado como terminado el ${cliN.termino_day_key} y debía seguir activo`);
            const sumaN = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
            if (sumaN.s !== G.pagadoFinal || sumaN.n !== G.numPagos) throw new Error(`sus pagos aplicados quedaron sumando ${dineroG2(sumaN.s)} en ${sumaN.n} pago(s) y debían quedar en ${dineroG2(G.pagadoFinal)} en ${G.numPagos}`);
            const cadN = cadenaG2(cli.id);
            if (cadN.roto) throw new Error(`su cadena de «saldo de antes» no cierra tras la edición (el pago #${cadN.roto.id} del ${cadN.roto.day_key} trae ${dineroG2(cadN.roto.saldo_antes_cents)} y correspondería ${dineroG2(cadN.esperado)})`);
            if (cadN.cierra !== G.saldoFinal) throw new Error(`su cadena de pagos cierra en ${dineroG2(cadN.cierra)} y no en su saldo final ${dineroG2(G.saldoFinal)}`);
            const prevN = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').all(cli.id, G.previo.day_key);
            if (prevN.length !== 1 || prevN[0].amount_cents !== G.previo.monto || prevN[0].saldo_antes_cents !== G.previo.saldoAntes) throw new Error(`su pago del ${G.previo.day_key} no quedó intacto`);
            asentarCliG2(cli.id, 'Corrigió el monto del pago de hoy de Gabriela Vargas a $250.00 (v2)',
              `Corrección del monto de su pago de hoy (orden de Víctor, 2026-12-28: su pago fue de ${dineroG2(G.pago.montoDespues)} y quedó registrado en ${dineroG2(G.pago.montoAntes)}; la app no le permitió modificarlo ni quitarlo): su pago #${G.pago.id} del ${G.pago.day_key} se editó de ${dineroG2(G.pago.montoAntes)} a ${dineroG2(G.pago.montoDespues)} con la mecánica de «Editar pago» (el monto se reemplaza, nunca se suma), manteniéndolo como transferencia (desglose: transferencia ${dineroG2(G.pago.montoDespues)} / efectivo $0.00), con el mismo folio y el mismo día; su recibo se genera desde el pago y queda con el monto corregido. Es su último pago POR FECHA: ningún pago posterior necesitó reparación de cadena y el «saldo de antes» del propio pago se conserva en ${dineroG2(G.pago.saldoAntes)}. Su pago retroactivo #${G.retro.id} del ${G.retro.day_key} (${dineroG2(G.retro.monto)}, efectivo), de folio mayor pero fecha anterior, quedó intacto. Su saldo bajó de ${dineroG2(G.saldoActual)} a ${dineroG2(G.saldoFinal)} y su pagado subió de ${dineroG2(G.pagadoActual)} a ${dineroG2(G.pagadoFinal)}; le resta 1 cuota de ${dineroG2(G.cuota)}. El recaudado del Corte de hoy ${G.pago.day_key} de la cartera 8 sube ${dineroG2(G.pago.montoDespues - G.pago.montoAntes)}, en transferencia. No se tocó ningún otro pago suyo.`);
            db.exec(`RELEASE ${sp}`);
            aplicadoG2 = true;
          } catch (eG2) {
            db.exec(`ROLLBACK TO ${sp}`);
            db.exec(`RELEASE ${sp}`);
            razonG2 = `la verificación final no cuadró y se revirtió la corrección: ${eG2 && eG2.message}`;
            asentarCliG2(cli.id, 'No aplicó la corrección del monto del pago de hoy de Gabriela Vargas (v2)',
              `Orden de Víctor (2026-12-28): el pago de Gabriela Estefania Vargas Ramirez (cartera 8, Rafaela Ficachi) de hoy 2026-12-28 fue de $250.00 y quedó registrado en $200.00 (pago #7482, transferencia), y la app no le permite modificarlo ni quitarlo; se corrige con la mecánica de «Editar pago» (el monto se reemplaza). Segundo intento (v2): la condición de último pago se evalúa por fecha y no por folio. No aplicado: ${razonG2}. Su pago #7482 sigue en $200.00 y su saldo en $810.00.`);
          }
        }
        // ---------- Veredicto general (una sola vez: la marca
        // ya quedó reclamada atómicamente antes de la
        // transacción y aquí solo se actualiza su texto) ----------
        const despuesG2 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_G2);
        const detalleG2 = [
          'Orden de Víctor (2026-12-28): el pago de Gabriela Estefania Vargas Ramirez (cartera 8, Rafaela Ficachi) de hoy 2026-12-28 fue de $250.00 y quedó registrado en $200.00 — su pago #7482, por transferencia, el último de su historial POR FECHA (Semanal de $4,000.00, desembolso 2026-10-13, total $6,080.00, cuota $760.00) — y la app no le permite modificarlo ni quitarlo. La corrección edita ese pago a $250.00 con la mecánica de «Editar pago» (el monto se reemplaza, nunca se suma), manteniéndolo como transferencia y con el mismo folio y día; su saldo pasa de $810.00 a $760.00 y su pagado de $5,270.00 a $5,320.00.',
          'Segundo intento (v2): el fix anterior (fix_monto_pago_gabriela_20261228) se omitió porque exigía que el #7482 fuera su último pago por folio, sin contar que el pago retroactivo #7519 del 2026-12-14 tiene folio mayor con fecha anterior; este v2 evalúa el último pago por fecha (day_key) y acepta ese retroactivo como anterior, dejándolo intacto.',
          aplicadoG2 ? `Aplicada: su pago #7482 del 2026-12-28 quedó en ${dineroG2(G2.pago.montoDespues)} por transferencia; Gabriela queda con saldo ${dineroG2(G2.saldoFinal)} y pagado ${dineroG2(G2.pagadoFinal)}.` : `Omitida: ${razonG2}.`,
          aplicadoG2 ? `Recaudado que cambia en los Cortes por día: 2026-12-28: +${dineroG2(G2.pago.montoDespues - G2.pago.montoAntes)} (en transferencia, cartera 8).` : 'Ningún Corte cambió.',
          `Cartera 8 antes: ${antesG2.n} créditos activos, ${dineroG2(antesG2.s)} de saldo. Después: ${despuesG2.n} créditos activos, ${dineroG2(despuesG2.s)} de saldo.`,
          `Caja de la cartera 8 al aplicar: ${cajaG2 ? `abierta con día ${cajaG2.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni movimientos, ni otros desembolsos, ni condonaciones, ni marcas de adelanto.',
        ].join(' ');
        asentarG2(aplicadoG2 ? 'Aplicó la corrección del monto del pago de hoy de Gabriela Vargas ($200.00 → $250.00) (v2)' : 'No aplicó la corrección del monto del pago de hoy de Gabriela Vargas ($200.00 → $250.00) (v2)',
          detalleG2,
          aplicadoG2
            ? `aplicado 2026-12-28 (v2): el pago #7482 de Gabriela Estefania Vargas Ramirez (cartera 8) del 2026-12-28 se editó de $200.00 a $250.00 (transferencia, mismo folio y día); su saldo bajó de $810.00 a $760.00 y su pagado subió a $5,320.00; cartera 8 queda con ${despuesG2.n} activos y ${dineroG2(despuesG2.s)} de saldo`
            : `no aplicado 2026-12-28 (v2): la corrección del pago #7482 de Gabriela Estefania Vargas Ramirez no cumplió su guardia (${razonG2}); cartera 8 queda con ${despuesG2.n} activos y ${dineroG2(despuesG2.s)} de saldo`);
        console.log(`[fix-monto-pago-gabriela-v2] ${aplicadoG2 ? 'Aplicada' : 'Omitida'}. Cartera 8: ${despuesG2.n} activos, ${dineroG2(despuesG2.s)}.`);
      });
    } catch (e) {
      console.error('[fix-monto-pago-gabriela-v2] Error al verificar/aplicar la corrección:', e && e.message);
      try {
        db.tx(() => {
          asentarG2('No aplicó la corrección del monto del pago de hoy de Gabriela Vargas ($200.00 → $250.00) (v2)',
            `Motivo: error interno al verificar/aplicar la corrección (${e && e.message}). La transacción se revirtió completa: no se editó ningún pago y la cartera 8 sigue como estaba.`,
            `no aplicado 2026-12-28 (v2): error interno (${e && e.message}); transacción revertida`);
        });
      } catch (e2) {
        console.error('[fix-monto-pago-gabriela-v2] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-31 — Cartera 1 (Jennifer Fonseca): el crédito de
// Ana Luisa Oseguera Perez que faltaba y los pagos del 2026-12-30
// que trae la hoja de la asesora (órdenes de Víctor: 2026-12-30 «el
// desembolso de ayer de Jennifer de Ana Luisa fue por $3,000,
// modifícalo sin que se desface nada» — en vivo NO existía tal
// desembolso: su único crédito (413) es de $3,000.00 del 2026-12-04
// y terminó el 2026-12-24 — y 2026-12-31 «Haz todo», tras el cruce
// pago por pago de la hoja del 2026-12-30 contra la app: la hoja
// trae $17,660.00 en 46 pagos y la app $16,505.00 en 42).
//
// Partidas:
// (1) Se CREA el crédito de Ana Luisa replicando la renovación de
// Nueva Venta sobre su persona existente (la del cliente 413):
// Diario, monto $3,000.00, factor 1.375, total $4,125.00, cuota
// $165.00, 25 pagos, fecha de desembolso 2026-12-29. Como manda la
// mecánica de la app, su desembolso se asienta con day_key del día
// de registro (2026-12-31, caja abierta de la cartera 1) y entra el
// ingreso manual «Fondeo de lo desembolsado» de $3,000.00 con ese
// mismo day_key: el par netea $0 en la caja del 31/12.
// (2) Su pago de $330.00 del 2026-12-30 (el que trae la hoja), en
// efectivo, como primer pago del crédito nuevo: saldo $3,795.00.
// (3) Los tres pagos del 2026-12-30 que la hoja trae y la app no,
// primer pago de cada crédito nuevo de ese día (la app solo asentó
// los desembolsos): Victor Manuel Ortiz Valencia (621) $275.00,
// Iliana Ramirez Garcia (622) $165.00 y Emmanuel Marcelino Prieto
// (634) $275.00, en efectivo.
// (4) Martha Enriquez Rodriguez (38): su pago del 2026-12-30 quedó
// en $110.00 (folio #8137) y la hoja trae $220.00: se EDITA a
// $220.00 con la mecánica de «Editar pago» (se reemplaza el monto,
// nunca se suma); su saldo pasa de $550.00 a $440.00.
// (5) Las cuatro marcas «No dio pago» del 2026-12-30 que trae la
// hoja y en la app están solo como «sin registrar»: Ana Karina
// Antonio Dominguez (27), Aurora Montalvo Guzman (29), Omar de
// Jesus Antonio Rodriguez (411) y Santiago Wood Rodriguez (412).
// (6) El cuadre del 2026-12-30: con los $1,155.00 de pagos que
// entran (330 + 275 + 165 + 275 + 110 de la edición), el egreso
// «Entrega de lo recolectado» de ese día pasa de $16,505.00 a
// $17,660.00 para que el corte siga en $0. Esta partida SOLO aplica
// si el dinero de pagos aplicado en este mismo ajuste suma
// exactamente esos $1,155.00; si alguna partida de pago se omitió,
// la entrega NO se toca y el corte queda como estaba.
//
// Los pagos se insertan como los registra la app (aplicarPagoDelDia:
// applied=1, metodo 'efectivo', con su «saldo de antes» y «cuotas de
// antes», desglose todo en efectivo y el saldo del cliente ya
// actualizado), porque son los primeros pagos de créditos sin
// historial previo y así quedan idénticos a una captura real de ese
// día. Al insertar un pago se quita la marca de no pago de ese día
// del cliente, igual que hace la ruta de pago.
//
// GUARDIAS por partida (el estado vivo debe coincidir EXACTO con el
// verificado en vivo el 2026-12-31): Ana Luisa sin crédito activo y
// su crédito 413 terminado el 2026-12-24 con saldo $0; los tres
// créditos con su fecha de desembolso 2026-12-30, monto, cuota y
// saldo verificados y SIN ningún pago todavía; el pago de Martha es
// el #8137 de $110.00, sigue siendo su último pago por fecha y su
// saldo es $550.00; las marcas solo si el crédito está activo y ese
// día no trae pago, marca ni adelanto; la entrega solo si es el
// único egreso «Entrega de lo recolectado» del día y trae
// $16,505.00. Cada partida corre con su propio SAVEPOINT: la que no
// cumpla se OMITE sola, con su causa exacta en la bitácora de la
// cartera 1, y las demás aplican. El veredicto completo queda en la
// bitácora de la cartera 1 en la misma transacción que la marca de
// idempotencia, porque los logs de Render no son accesibles. NO se
// abre ni se cierra ninguna caja, no se toca a ningún otro cliente
// ni cartera, ni otros movimientos o desembolsos. Corre UNA sola
// vez (marca en config). SW a v91.
{
  const MARCA_FIX_JA = 'fix_jennifer_30dic_20261231';
  const yaJA = db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_JA);
  if (!yaJA) {
    const PID_JA = 1;
    const DIA_JA = '2026-12-30';
    const DIA_REG_JA = '2026-12-31';
    const ANA_JA = { idViejo: 413, nombre: 'Ana Luisa Oseguera Perez', termino: '2026-12-24', fecha: '2026-12-29',
      monto: 300000, total: 412500, cuota: 16500, cuotas: 25, pago: 33000, saldoFinal: 379500 };
    const PAGOS_JA = [
      { id: 621, nombre: 'Victor Manuel Ortiz Valencia', monto: 500000, cuota: 27500, saldoActual: 687500, pago: 27500, saldoFinal: 660000 },
      { id: 622, nombre: 'Iliana Ramirez Garcia', monto: 300000, cuota: 16500, saldoActual: 412500, pago: 16500, saldoFinal: 396000 },
      { id: 634, nombre: 'Emmanuel Marcelino Prieto', monto: 500000, cuota: 27500, saldoActual: 687500, pago: 27500, saldoFinal: 660000 },
    ];
    const MARTHA_JA = { id: 38, nombre: 'Martha Enriquez Rodriguez', pagoId: 8137, montoAntes: 11000, montoDespues: 22000, saldoActual: 55000, saldoFinal: 44000 };
    const MARCAS_JA = [
      { id: 27, nombre: 'Ana Karina Antonio Dominguez' },
      { id: 29, nombre: 'Aurora Montalvo Guzman' },
      { id: 411, nombre: 'Omar de Jesus Antonio Rodriguez' },
      { id: 412, nombre: 'Santiago Wood Rodriguez' },
    ];
    const ENTREGA_JA = { antes: 1650500, despues: 1766000, deltaEsperado: 115500 };
    const victorJA = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidJA = victorJA ? victorJA.id : null;
    const dineroJA = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normJA = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distJA = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const nombreOkJA = (cli, nombre) => normJA(cli.name) === normJA(nombre) || distJA(normJA(cli.name), normJA(nombre)) <= 2;
    const asentarJA = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidJA, 'victor', PID_JA, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_JA, marcaValor);
    };
    const asentarCliJA = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidJA, 'victor', PID_JA, cliId, accion, detalle);
    };
    const cadenaJA = (cliId, saldoFinal) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      const suma = rows.reduce((s, p) => s + p.amount_cents, 0);
      let corre = saldoFinal + suma;
      const esperado = new Map();
      for (const p of rows) { esperado.set(p.id, corre); corre -= p.amount_cents; }
      return { rows, esperado, cierra: corre };
    };
    const cadenaRotaJA = (cli) => {
      const { rows, esperado } = cadenaJA(cli.id, cli.saldo_cents);
      return rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== esperado.get(p.id)) || null;
    };
    const modoPagoJA = (p) => {
      const ef = p.efectivo_cents, tr = p.transferencia_cents;
      if (ef == null && tr == null) return 'simple';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (ef || 0) > 0 && !(tr || 0)) return 'efectivo';
      if (((ef || 0) + (tr || 0)) === p.amount_cents && (tr || 0) > 0 && !(ef || 0)) return 'transferencia';
      return null;
    };
    try {
      const antesJA = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_JA);
      const cajaJA = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_JA);
      const aplicadasJA = [], saltadasJA = [];
      let deltaJA = 0;
      let anaIdJA = null;
      db.tx(() => {
        const insPagoJA = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, lat, lng, metodo, saldo_antes_cents, cuotas_antes, descripcion, efectivo_cents, transferencia_cents, user_id) VALUES (?, ?, ?, ?, 1, NULL, NULL, 'efectivo', ?, ?, NULL, ?, 0, ?)");
        // ============ Partida 1: crédito nuevo de Ana Luisa + su pago del 30/12 ============
        {
          const A = ANA_JA;
          let razon = '';
          let viejo = db.prepare('SELECT * FROM clients WHERE id = ?').get(A.idViejo);
          if (!viejo) razon = `no existe el cliente ${A.idViejo}`;
          else if (viejo.portfolio_id !== PID_JA) razon = `el cliente ${A.idViejo} está en la cartera ${viejo.portfolio_id} y no en la 1: no es el caso verificado`;
          else if (!nombreOkJA(viejo, A.nombre)) razon = `el cliente ${A.idViejo} se llama «${viejo.name}» y no «${A.nombre}»: no es el caso verificado`;
          else if (viejo.termino_day_key !== A.termino) razon = `su crédito anterior terminó el ${viejo.termino_day_key || '—'} y no el ${A.termino} (lo verificado): no es el caso verificado`;
          else if (viejo.saldo_cents !== 0) razon = `su crédito anterior trae saldo ${dineroJA(viejo.saldo_cents)} y no $0.00 (el verificado): no es el caso verificado`;
          else {
            const pidA = viejo.persona_id || null;
            const activos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL AND id != ?').all(PID_JA, A.idViejo)
              .filter((o) => pidA ? o.persona_id === pidA : normJA(o.name) === normJA(A.nombre));
            if (activos.length) razon = `ya tiene un crédito activo en la cartera 1 (cliente ${activos[0].id}, saldo ${dineroJA(activos[0].saldo_cents)}): no se le crea otro`;
            else {
              const del29 = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND fecha_desembolso = ? AND id != ?').all(PID_JA, A.fecha, A.idViejo)
                .filter((o) => pidA ? o.persona_id === pidA : normJA(o.name) === normJA(A.nombre));
              if (del29.length) razon = `ya existe un crédito suyo con fecha de desembolso ${A.fecha} (cliente ${del29[0].id}): no se duplica`;
            }
          }
          if (razon) {
            saltadasJA.push(`Crédito de ${A.nombre} — ${razon}`);
            asentarCliJA(A.idViejo, 'No aplicó una partida del ajuste de la cartera de Jennifer (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-30 y 2026-12-31): crear el crédito de ${A.nombre} que faltaba (Diario, monto ${dineroJA(A.monto)}, fecha de desembolso ${A.fecha}) y registrar su pago de ${dineroJA(A.pago)} del ${DIA_JA} que trae la hoja. No aplicado: ${razon}. No se creó ningún crédito ni se registró ningún pago suyo.`);
          } else {
            const spA = 'sp_ja_ana';
            db.exec(`SAVEPOINT ${spA}`);
            try {
              const infoCli = db.prepare(`INSERT INTO clients (portfolio_id, name, phone, direccion, referencia_nombre, referencia_telefono, foto, persona_id, fecha_desembolso, cuotas_restantes, saldo_cents, cuota_cents, monto_otorgado_cents, created_at, tipo_credito, dia_pago, dia_pago2, total_pagos, factor)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'diario', NULL, NULL, ?, NULL)`)
                .run(PID_JA, viejo.name, viejo.phone || null, viejo.direccion || null, viejo.referencia_nombre || null, viejo.referencia_telefono || null, viejo.foto || null, viejo.persona_id || null, A.fecha, A.cuotas, A.total, A.cuota, A.monto, DIA_REG_JA, A.cuotas);
              const nuevoId = Number(infoCli.lastInsertRowid);
              db.prepare(`INSERT INTO disbursements (client_id, portfolio_id, day_key, monto_cents, saldo_cents, cuota_cents, cuotas, fecha_desembolso, prev_cuota_cents, prev_saldo_cents, created_at, tipo_credito, dia_pago, dia_pago2, factor)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, datetime('now'), 'diario', NULL, NULL, NULL)`)
                .run(nuevoId, PID_JA, DIA_REG_JA, A.monto, A.total, A.cuota, A.cuotas, A.fecha);
              const infoFon = db.prepare('INSERT INTO movimientos (portfolio_id, day_key, tipo, monto_cents, descripcion, user_id, username) VALUES (?, ?, ?, ?, ?, ?, ?)')
                .run(PID_JA, DIA_REG_JA, 'ingreso', A.monto, 'Fondeo de lo desembolsado', uidJA, 'victor');
              const fondeoId = Number(infoFon.lastInsertRowid);
              insPagoJA.run(nuevoId, PID_JA, DIA_JA, A.pago, A.total, A.cuotas, A.pago, uidJA);
              const cuotasFinalA = Math.round((A.saldoFinal / A.cuota) * 100) / 100;
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(A.saldoFinal, cuotasFinalA, nuevoId);
              // ---------- Reverificación ----------
              const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(nuevoId);
              if (!cliN || cliN.saldo_cents !== A.saldoFinal || cliN.monto_otorgado_cents !== A.monto || cliN.cuota_cents !== A.cuota || cliN.fecha_desembolso !== A.fecha || cliN.termino_day_key) throw new Error('el crédito nuevo no quedó con los valores verificados');
              const disbN = db.prepare('SELECT * FROM disbursements WHERE client_id = ? AND day_key = ?').get(nuevoId, DIA_REG_JA);
              if (!disbN || disbN.monto_cents !== A.monto || disbN.saldo_cents !== A.total || disbN.fecha_desembolso !== A.fecha) throw new Error('su desembolso no quedó asentado en el día de registro');
              const fonN = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(fondeoId);
              if (!fonN || fonN.monto_cents !== A.monto || fonN.tipo !== 'ingreso') throw new Error('el fondeo de lo desembolsado no quedó registrado');
              const pagoN = db.prepare("SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(nuevoId, DIA_JA, A.pago);
              if (!pagoN) throw new Error(`su pago de ${dineroJA(A.pago)} del ${DIA_JA} no quedó registrado`);
              asentarCliJA(nuevoId, 'Se creó su crédito y se registró su pago (ajuste contra la hoja del 2026-12-30)',
                `Ajuste contra la hoja de Jennifer del 2026-12-30 (orden de Víctor, 2026-12-30 y 2026-12-31): se creó el crédito que faltaba de ${A.nombre} como renovación sobre su registro anterior (cliente ${A.idViejo}, terminado el ${A.termino}): Diario, monto ${dineroJA(A.monto)}, total ${dineroJA(A.total)}, cuota ${dineroJA(A.cuota)}, 25 pagos, fecha de desembolso ${A.fecha}. Su desembolso se asentó en el día de registro ${DIA_REG_JA} (convención de la app) con su ingreso «Fondeo de lo desembolsado» de ${dineroJA(A.monto)} ese mismo día: el par netea $0 en la caja del ${DIA_REG_JA}. Se registró su pago de ${dineroJA(A.pago)} del ${DIA_JA} (el de la hoja), en efectivo, como primer pago: su saldo quedó en ${dineroJA(A.saldoFinal)}.`);
              db.exec(`RELEASE ${spA}`);
              anaIdJA = nuevoId;
              deltaJA += A.pago;
              aplicadasJA.push(`${A.nombre}: crédito nuevo creado (Diario ${dineroJA(A.monto)}, desembolso ${A.fecha}, asentado el ${DIA_REG_JA} con su fondeo) y pago de ${dineroJA(A.pago)} del ${DIA_JA} registrado → saldo ${dineroJA(A.saldoFinal)}`);
            } catch (eA) {
              db.exec(`ROLLBACK TO ${spA}`);
              db.exec(`RELEASE ${spA}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eA && eA.message}`;
              saltadasJA.push(`Crédito de ${A.nombre} — ${causa}`);
              asentarCliJA(A.idViejo, 'No aplicó una partida del ajuste de la cartera de Jennifer (hoja del 2026-12-30)',
                `Orden de Víctor (2026-12-30 y 2026-12-31): crear el crédito de ${A.nombre} que faltaba (Diario, monto ${dineroJA(A.monto)}, fecha de desembolso ${A.fecha}) y registrar su pago de ${dineroJA(A.pago)} del ${DIA_JA}. No aplicado: ${causa}. No se creó ningún crédito ni se registró ningún pago suyo.`);
            }
          }
        }
        // ============ Partidas 2-4: los tres pagos del 30/12 ============
        for (const caso of PAGOS_JA) {
          let razon = '';
          const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(caso.id);
          if (!cli) razon = `no existe el cliente ${caso.id}`;
          else if (cli.portfolio_id !== PID_JA) razon = `el cliente ${caso.id} está en la cartera ${cli.portfolio_id} y no en la 1: no es el caso verificado`;
          else if (!nombreOkJA(cli, caso.nombre)) razon = `el cliente ${caso.id} se llama «${cli.name}» y no «${caso.nombre}»: no es el caso verificado`;
          else if (cli.termino_day_key) razon = `su crédito ya terminó (el ${cli.termino_day_key}) y no se toca`;
          else if (cli.fecha_desembolso !== DIA_JA) razon = `su fecha de desembolso es ${cli.fecha_desembolso} y no ${DIA_JA} (la verificada): no es el caso verificado`;
          else if (cli.monto_otorgado_cents !== caso.monto) razon = `su monto otorgado es ${dineroJA(cli.monto_otorgado_cents)} y no ${dineroJA(caso.monto)} (el verificado): no es el caso verificado`;
          else if (cli.cuota_cents !== caso.cuota) razon = `su cuota es ${dineroJA(cli.cuota_cents)} y no ${dineroJA(caso.cuota)} (la verificada): no es el caso verificado`;
          else if (cli.saldo_cents !== caso.saldoActual) razon = `su saldo vivo es ${dineroJA(cli.saldo_cents)} y no ${dineroJA(caso.saldoActual)} (el verificado): algo cambió después de la verificación`;
          else {
            const nPagos = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ?').get(cli.id).n;
            if (nPagos > 0) razon = `ya trae ${nPagos} pago(s) registrado(s) y el caso verificado es que no trae ninguno: no se duplica`;
            else {
              const nCond = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
              if (nCond > 0) razon = `trae ${nCond} condonación(es) y el caso verificado es que no trae ninguna: no se toca`;
            }
          }
          if (razon) {
            saltadasJA.push(`${caso.nombre} — ${razon}`);
            asentarCliJA(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Jennifer (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): registrar el pago de ${dineroJA(caso.pago)} del ${DIA_JA} que trae la hoja de Jennifer y la app no trae (la app solo asentó su desembolso de ese día). No aplicado: ${razon}. No se registró ningún pago suyo y su saldo sigue en ${dineroJA(caso.saldoActual)}.`);
            continue;
          }
          const spP = `sp_ja_pago_${caso.id}`;
          db.exec(`SAVEPOINT ${spP}`);
          try {
            insPagoJA.run(cli.id, PID_JA, DIA_JA, caso.pago, caso.saldoActual, cli.cuotas_restantes, caso.pago, uidJA);
            const marcasQuitadas = db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(cli.id, DIA_JA).changes;
            const cuotasFinal = Math.round((caso.saldoFinal / caso.cuota) * 100) / 100;
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(caso.saldoFinal, cuotasFinal, cli.id);
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
            if (cliN.saldo_cents !== caso.saldoFinal) throw new Error(`su saldo quedó en ${dineroJA(cliN.saldo_cents)} y no en ${dineroJA(caso.saldoFinal)}`);
            const reg = db.prepare("SELECT id FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(cli.id, DIA_JA, caso.pago);
            if (!reg) throw new Error(`el pago insertado de ${dineroJA(caso.pago)} del ${DIA_JA} no quedó registrado`);
            asentarCliJA(cli.id, 'Registró el pago faltante contra la hoja del 2026-12-30',
              `Ajuste contra la hoja de Jennifer del 2026-12-30 (orden de Víctor, 2026-12-31): se registró su pago de ${dineroJA(caso.pago)} de ese día, en efectivo, como primer pago de su crédito (la app solo traía su desembolso). Saldo: de ${dineroJA(caso.saldoActual)} a ${dineroJA(caso.saldoFinal)}.${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) de no pago de ese día, como hace la app al registrar un pago.` : ''} No se tocó ningún otro pago suyo.`);
            db.exec(`RELEASE ${spP}`);
            deltaJA += caso.pago;
            aplicadasJA.push(`${caso.nombre}: pago de ${dineroJA(caso.pago)} del ${DIA_JA} registrado → saldo ${dineroJA(caso.saldoFinal)}`);
          } catch (eP) {
            db.exec(`ROLLBACK TO ${spP}`);
            db.exec(`RELEASE ${spP}`);
            const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eP && eP.message}`;
            saltadasJA.push(`${caso.nombre} — ${causa}`);
            asentarCliJA(cli.id, 'No aplicó una partida del ajuste de la cartera de Jennifer (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): registrar el pago de ${dineroJA(caso.pago)} del ${DIA_JA} que trae la hoja de Jennifer y la app no trae. No aplicado: ${causa}. No se registró ningún pago suyo y su saldo sigue en ${dineroJA(caso.saldoActual)}.`);
          }
        }
        // ============ Partida 5: edición del pago de Martha ============
        {
          const M = MARTHA_JA;
          let razon = '';
          let planM = null;
          const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(M.id);
          const pago = db.prepare('SELECT * FROM payments WHERE id = ?').get(M.pagoId);
          if (!cli) razon = `no existe el cliente ${M.id}`;
          else if (cli.portfolio_id !== PID_JA) razon = `el cliente ${M.id} está en la cartera ${cli.portfolio_id} y no en la 1: no es el caso verificado`;
          else if (!nombreOkJA(cli, M.nombre)) razon = `el cliente ${M.id} se llama «${cli.name}» y no «${M.nombre}»: no es el caso verificado`;
          else if (!pago) razon = `no existe el pago #${M.pagoId}`;
          else if (pago.client_id !== M.id || pago.portfolio_id !== PID_JA) razon = `el pago #${M.pagoId} no es de ${M.nombre} en la cartera 1: no es el caso verificado`;
          else if (pago.day_key !== DIA_JA) razon = `el pago #${M.pagoId} es del ${pago.day_key} y no del ${DIA_JA}: no es el caso verificado`;
          else if (pago.applied !== 1) razon = `el pago #${M.pagoId} no está aplicado: no es el caso verificado`;
          else if (pago.amount_cents !== M.montoAntes) razon = `el pago #${M.pagoId} es de ${dineroJA(pago.amount_cents)} y no de ${dineroJA(M.montoAntes)} (el verificado): no es el caso verificado`;
          else if (cli.saldo_cents !== M.saldoActual) razon = `su saldo vivo es ${dineroJA(cli.saldo_cents)} y no ${dineroJA(M.saldoActual)} (el verificado): algo cambió después de la verificación`;
          else {
            const posterior = db.prepare("SELECT id, day_key FROM payments WHERE client_id = ? AND applied = 1 AND (day_key > ? OR (day_key = ? AND id > ?)) ORDER BY day_key, id LIMIT 1").get(M.id, DIA_JA, DIA_JA, M.pagoId);
            if (posterior) razon = `trae un pago posterior (#${posterior.id} del ${posterior.day_key}) y el caso verificado es que el #${M.pagoId} sigue siendo su último pago por fecha: no se toca`;
            else {
              const modo = modoPagoJA(pago);
              if (!modo) razon = `el pago #${M.pagoId} trae un desglose efectivo/transferencia (${dineroJA(pago.efectivo_cents || 0)} / ${dineroJA(pago.transferencia_cents || 0)}) que no cuadra con su monto de ${dineroJA(pago.amount_cents)}: no se toca`;
              else if (modo === 'transferencia' || (modo === 'simple' && pago.metodo === 'transferencia')) razon = `el pago #${M.pagoId} es por transferencia y el caso verificado es que es en efectivo (el corte del ${DIA_JA} de la cartera fue todo en efectivo): no se toca`;
              else if (pago.saldo_antes_cents != null && pago.saldo_antes_cents !== M.saldoActual + M.montoAntes) razon = `el pago #${M.pagoId} trae «saldo de antes» ${dineroJA(pago.saldo_antes_cents)} y por su saldo verificado correspondería ${dineroJA(M.saldoActual + M.montoAntes)}: algo cambió después de la verificación`;
              else {
                const roto = cadenaRotaJA(cli);
                if (roto) razon = `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroJA(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroJA(cadenaJA(cli.id, cli.saldo_cents).esperado.get(roto.id))}): no se toca`;
                else planM = { pago, modo };
              }
            }
          }
          if (razon) {
            saltadasJA.push(`${M.nombre} — ${razon}`);
            asentarCliJA(M.id, 'No aplicó una partida del ajuste de la cartera de Jennifer (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): el pago de ${M.nombre} del ${DIA_JA} fue de ${dineroJA(M.montoDespues)} como trae la hoja, no de ${dineroJA(M.montoAntes)} como quedó en la app (folio #${M.pagoId}); se edita el monto (se reemplaza, como «Editar pago»). No aplicado: ${razon}. Su pago sigue en ${dineroJA(M.montoAntes)} y su saldo en ${dineroJA(M.saldoActual)}.`);
          } else {
            const spM = 'sp_ja_martha';
            db.exec(`SAVEPOINT ${spM}`);
            try {
              if (planM.pago.efectivo_cents != null || planM.pago.transferencia_cents != null) {
                db.prepare('UPDATE payments SET amount_cents = ?, efectivo_cents = ?, transferencia_cents = 0 WHERE id = ?').run(M.montoDespues, M.montoDespues, M.pagoId);
              } else {
                db.prepare('UPDATE payments SET amount_cents = ? WHERE id = ?').run(M.montoDespues, M.pagoId);
              }
              const cuotasFinalM = Math.round((M.saldoFinal / cli.cuota_cents) * 100) / 100;
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(M.saldoFinal, cuotasFinalM, M.id);
              const pagoN = db.prepare('SELECT * FROM payments WHERE id = ?').get(M.pagoId);
              if (!pagoN || pagoN.amount_cents !== M.montoDespues) throw new Error(`su pago #${M.pagoId} no quedó en ${dineroJA(M.montoDespues)}`);
              if (pagoN.efectivo_cents != null && pagoN.efectivo_cents !== M.montoDespues) throw new Error(`el desglose en efectivo de su pago #${M.pagoId} no quedó en ${dineroJA(M.montoDespues)}`);
              const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(M.id);
              if (cliN.saldo_cents !== M.saldoFinal) throw new Error(`su saldo quedó en ${dineroJA(cliN.saldo_cents)} y no en ${dineroJA(M.saldoFinal)}`);
              const verM = cadenaJA(M.id, M.saldoFinal);
              const rotoN = verM.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== verM.esperado.get(p.id));
              if (rotoN) throw new Error(`su cadena recalculada no cierra (el pago #${rotoN.id} del ${rotoN.day_key} trae ${dineroJA(rotoN.saldo_antes_cents)} y correspondería ${dineroJA(verM.esperado.get(rotoN.id))})`);
              asentarCliJA(M.id, 'Editó el pago contra la hoja del 2026-12-30',
                `Ajuste contra la hoja de Jennifer del 2026-12-30 (orden de Víctor, 2026-12-31): su pago de ese día (folio #${M.pagoId}) se editó de ${dineroJA(M.montoAntes)} a ${dineroJA(M.montoDespues)} (el monto se reemplaza, como «Editar pago», con el mismo folio y día, en efectivo). Saldo: de ${dineroJA(M.saldoActual)} a ${dineroJA(M.saldoFinal)}. No se tocó ningún otro pago suyo.`);
              db.exec(`RELEASE ${spM}`);
              deltaJA += (M.montoDespues - M.montoAntes);
              aplicadasJA.push(`${M.nombre}: pago #${M.pagoId} del ${DIA_JA} editado de ${dineroJA(M.montoAntes)} a ${dineroJA(M.montoDespues)} → saldo ${dineroJA(M.saldoFinal)}`);
            } catch (eM) {
              db.exec(`ROLLBACK TO ${spM}`);
              db.exec(`RELEASE ${spM}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eM && eM.message}`;
              saltadasJA.push(`${M.nombre} — ${causa}`);
              asentarCliJA(M.id, 'No aplicó una partida del ajuste de la cartera de Jennifer (hoja del 2026-12-30)',
                `Orden de Víctor (2026-12-31): el pago de ${M.nombre} del ${DIA_JA} fue de ${dineroJA(M.montoDespues)} como trae la hoja, no de ${dineroJA(M.montoAntes)} (folio #${M.pagoId}). No aplicado: ${causa}. Su pago sigue en ${dineroJA(M.montoAntes)} y su saldo en ${dineroJA(M.saldoActual)}.`);
            }
          }
        }
        // ============ Partidas 6-9: las cuatro marcas «No dio pago» del 30/12 ============
        for (const marca of MARCAS_JA) {
          let razon = '';
          const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(marca.id);
          if (!cli) razon = `no existe el cliente ${marca.id}`;
          else if (cli.portfolio_id !== PID_JA) razon = `el cliente ${marca.id} está en la cartera ${cli.portfolio_id} y no en la 1: no es el caso verificado`;
          else if (!nombreOkJA(cli, marca.nombre)) razon = `el cliente ${marca.id} se llama «${cli.name}» y no «${marca.nombre}»: no es el caso verificado`;
          else if (cli.termino_day_key) razon = `su crédito ya terminó (el ${cli.termino_day_key}) y no se marca`;
          else {
            const nPago = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, DIA_JA).n;
            if (nPago > 0) razon = `ya trae ${nPago} pago(s) aplicado(s) el ${DIA_JA}: no se marca`;
            else {
              const previa = db.prepare('SELECT reason FROM no_payments WHERE client_id = ? AND day_key = ?').get(cli.id, DIA_JA);
              if (previa) razon = `ya trae una marca ese día («${previa.reason}»): no se duplica`;
              else {
                const cubierto = db.prepare('SELECT 1 AS ok FROM adelantos WHERE client_id = ? AND day_key = ?').get(cli.id, DIA_JA);
                if (cubierto) razon = `está cubierto por adelanto el ${DIA_JA}: ese día no le tocaba pagar y no se marca`;
              }
            }
          }
          if (razon) {
            saltadasJA.push(`Marca de ${marca.nombre} — ${razon}`);
            asentarCliJA(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Jennifer (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): la hoja de Jennifer marca «No dio pago» a ${marca.nombre} el ${DIA_JA} y en la app está solo como «sin registrar»: se asienta la marca. No aplicado: ${razon}.`);
            continue;
          }
          const spK = `sp_ja_marca_${marca.id}`;
          db.exec(`SAVEPOINT ${spK}`);
          try {
            db.prepare("INSERT INTO no_payments (client_id, portfolio_id, day_key, reason) VALUES (?, ?, ?, 'sin_pago')").run(cli.id, PID_JA, DIA_JA);
            const reg = db.prepare("SELECT id FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'").get(cli.id, DIA_JA);
            if (!reg) throw new Error('la marca no quedó registrada');
            asentarCliJA(cli.id, 'Marcó «No dio pago» contra la hoja del 2026-12-30',
              `Ajuste contra la hoja de Jennifer del 2026-12-30 (orden de Víctor, 2026-12-31): la hoja lo marca «No dio pago» ese día y en la app estaba solo como «sin registrar»: quedó asentada la marca «No dio pago» del ${DIA_JA}. Su saldo no se mueve.`);
            db.exec(`RELEASE ${spK}`);
            aplicadasJA.push(`${marca.nombre}: marca «No dio pago» del ${DIA_JA} asentada`);
          } catch (eK) {
            db.exec(`ROLLBACK TO ${spK}`);
            db.exec(`RELEASE ${spK}`);
            const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eK && eK.message}`;
            saltadasJA.push(`Marca de ${marca.nombre} — ${causa}`);
            asentarCliJA(cli.id, 'No aplicó una partida del ajuste de la cartera de Jennifer (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): asentar la marca «No dio pago» de ${marca.nombre} del ${DIA_JA} que trae la hoja. No aplicado: ${causa}.`);
          }
        }
        // ============ Partida 10: cuadre del 30/12 (entrega de lo recolectado) ============
        {
          let razon = '';
          let movE = null;
          if (deltaJA !== ENTREGA_JA.deltaEsperado) razon = `el dinero de pagos aplicado en este ajuste suma ${dineroJA(deltaJA)} y no los ${dineroJA(ENTREGA_JA.deltaEsperado)} verificados (alguna partida de pago se omitió): ajustar la entrega descuadraría el corte y no se toca`;
          else {
            const filas = db.prepare("SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? AND tipo = 'egreso' AND descripcion = 'Entrega de lo recolectado'").all(PID_JA, DIA_JA);
            if (filas.length !== 1) razon = `los egresos «Entrega de lo recolectado» del ${DIA_JA} en la cartera 1 son ${filas.length} y el caso verificado es exactamente uno: no se toca`;
            else if (filas[0].monto_cents !== ENTREGA_JA.antes) razon = `la entrega del ${DIA_JA} trae ${dineroJA(filas[0].monto_cents)} y no ${dineroJA(ENTREGA_JA.antes)} (la verificada): algo cambió después de la verificación`;
            else movE = filas[0];
          }
          if (razon) {
            saltadasJA.push(`Entrega de lo recolectado del ${DIA_JA} — ${razon}`);
            asentarCliJA(null, 'No aplicó una partida del ajuste de la cartera de Jennifer (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): con los pagos que entran, la «Entrega de lo recolectado» del ${DIA_JA} pasa de ${dineroJA(ENTREGA_JA.antes)} a ${dineroJA(ENTREGA_JA.despues)} para que el corte de ese día siga en $0. No aplicado: ${razon}. La entrega sigue en ${dineroJA(ENTREGA_JA.antes)}.`);
          } else {
            const spE = 'sp_ja_entrega';
            db.exec(`SAVEPOINT ${spE}`);
            try {
              db.prepare('UPDATE movimientos SET monto_cents = ? WHERE id = ?').run(ENTREGA_JA.despues, movE.id);
              const movN = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(movE.id);
              if (!movN || movN.monto_cents !== ENTREGA_JA.despues) throw new Error('la entrega no quedó con el monto nuevo');
              asentarCliJA(null, 'Ajustó la entrega de lo recolectado del 2026-12-30',
                `Ajuste contra la hoja de Jennifer del 2026-12-30 (orden de Víctor, 2026-12-31): la «Entrega de lo recolectado» de ese día pasó de ${dineroJA(ENTREGA_JA.antes)} a ${dineroJA(ENTREGA_JA.despues)}, el total que la hoja trae, para que el corte del ${DIA_JA} siga cuadrando en $0 con los pagos registrados en este ajuste.`);
              db.exec(`RELEASE ${spE}`);
              aplicadasJA.push(`Entrega de lo recolectado del ${DIA_JA}: de ${dineroJA(ENTREGA_JA.antes)} a ${dineroJA(ENTREGA_JA.despues)} (el corte sigue en $0)`);
            } catch (eE) {
              db.exec(`ROLLBACK TO ${spE}`);
              db.exec(`RELEASE ${spE}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eE && eE.message}`;
              saltadasJA.push(`Entrega de lo recolectado del ${DIA_JA} — ${causa}`);
              asentarCliJA(null, 'No aplicó una partida del ajuste de la cartera de Jennifer (hoja del 2026-12-30)',
                `Orden de Víctor (2026-12-31): la «Entrega de lo recolectado» del ${DIA_JA} pasa a ${dineroJA(ENTREGA_JA.despues)} para que el corte siga en $0. No aplicado: ${causa}. La entrega sigue en ${dineroJA(ENTREGA_JA.antes)}.`);
            }
          }
        }
        // ---------- Veredicto general ----------
        const despuesJA = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_JA);
        const detalleJA = [
          'Órdenes de Víctor (2026-12-30 y 2026-12-31) sobre la cartera 1 (Jennifer Fonseca), tras el cruce pago por pago de su hoja del 2026-12-30 contra la app (hoja $17,660.00 en 46 pagos; app $16,505.00 en 42; diferencia $1,155.00): se crea el crédito de Ana Luisa Oseguera Perez que faltaba (Diario $3,000.00, desembolso 2026-12-29) con su pago de $330.00 del 2026-12-30; se registran los pagos del 2026-12-30 de Victor Manuel Ortiz Valencia ($275.00), Iliana Ramirez Garcia ($165.00) y Emmanuel Marcelino Prieto ($275.00) que la hoja trae y la app no; se edita el pago de Martha Enriquez Rodriguez de ese día de $110.00 a $220.00; se asientan las cuatro marcas «No dio pago» del 2026-12-30 (Ana Karina Antonio Dominguez, Aurora Montalvo Guzman, Omar de Jesus Antonio Rodriguez y Santiago Wood Rodriguez); y la «Entrega de lo recolectado» del 2026-12-30 se ajusta a $17,660.00 para que el corte siga en $0.',
          `Aplicadas (${aplicadasJA.length} de 10): ${aplicadasJA.length ? aplicadasJA.join(' · ') : 'ninguna'}.`,
          saltadasJA.length ? `Omitidas (${saltadasJA.length}): ${saltadasJA.join(' · ')}.` : 'Sin partidas omitidas.',
          `Recaudado que cambia en el Corte del 2026-12-30 de la cartera 1: ${deltaJA >= 0 ? '+' : '−'}${dineroJA(Math.abs(deltaJA))} (todo en efectivo).`,
          anaIdJA ? `Desembolsado que cambia en el Corte del 2026-12-31 de la cartera 1: +${dineroJA(ANA_JA.monto)} (el desembolso de Ana Luisa, asentado el día de registro como manda la app), compensado el mismo día con su ingreso «Fondeo de lo desembolsado» de +${dineroJA(ANA_JA.monto)}: la caja del 2026-12-31 no se mueve.` : 'El desembolso de Ana Luisa no se asentó (su partida no aplicó) y la caja del 2026-12-31 no cambió.',
          `Cartera 1 antes: ${antesJA.n} créditos activos, ${dineroJA(antesJA.s)} de saldo. Después: ${despuesJA.n} créditos activos, ${dineroJA(despuesJA.s)} de saldo.`,
          `Caja de la cartera 1 al aplicar: ${cajaJA ? `abierta con día ${cajaJA.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni otros movimientos o desembolsos, ni condonaciones, ni marcas de adelanto.',
        ].join(' ');
        asentarJA(aplicadasJA.length ? 'Aplicó el ajuste de la cartera de Jennifer contra su hoja del 2026-12-30 (crédito de Ana Luisa y pagos)' : 'No aplicó el ajuste de la cartera de Jennifer contra su hoja del 2026-12-30',
          detalleJA,
          aplicadasJA.length
            ? `aplicado 2026-12-31: ${aplicadasJA.length} de 10 partidas del ajuste de la cartera 1 contra la hoja del 2026-12-30 (crédito de Ana Luisa creado con desembolso 2026-12-29 y su pago de $330.00, 3 pagos del 30/12 registrados, pago de Martha editado a $220.00, 4 marcas «No dio pago» y la entrega ajustada a $17,660.00 según haya aplicado cada una); omitidas: ${saltadasJA.length}; cartera 1 queda con ${despuesJA.n} activos y ${dineroJA(despuesJA.s)} de saldo`
            : `no aplicado 2026-12-31: ninguna partida del ajuste de la cartera 1 cumplió sus guardias (${saltadasJA.map((s) => s.split(' — ')[0]).join(', ')}); cartera 1 queda con ${despuesJA.n} activos y ${dineroJA(despuesJA.s)} de saldo`);
        console.log(`[fix-jennifer-30dic] Aplicadas ${aplicadasJA.length} de 10; omitidas ${saltadasJA.length}. Cartera 1: ${despuesJA.n} activos, ${dineroJA(despuesJA.s)}.`);
      });
    } catch (e) {
      console.error('[fix-jennifer-30dic] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA_FIX_JA)) {
          db.tx(() => {
            asentarJA('No aplicó el ajuste de la cartera de Jennifer contra su hoja del 2026-12-30',
              `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se creó ningún crédito, no se registró ni editó ningún pago, no se asentó ninguna marca ni se ajustó ningún movimiento y la cartera 1 sigue como estaba.`,
              `no aplicado 2026-12-31: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error('[fix-jennifer-30dic] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-31 — Marcas de ADELANTO del 2026-12-31 para los
// créditos nuevos desembolsados el 2026-12-30, en TODAS las carteras
// EXCEPTO la 3 (Virginia Sanchez), por orden de Víctor (2026-12-31):
// «todos los creditos nuevos que se agregaron ayer excepto de la
// cartera de virginia sanchez agregales el pago adelanto, ya que hoy
// no se les cobró y ya pagarian hasta el lunes». El 2026-12-30 fue
// cobro doble (se cobraron las cuotas del 30 y del 31, porque el
// 2027-01-01 es festivo y no se cobra), así que a estos créditos hoy
// 2026-12-31 NO se les cobró: su siguiente pago es el lunes
// 2027-01-04. La marca deja asentado que hoy no pagan.
//
// La marca se inserta EXACTAMENTE como la guarda la app (ruta
// /cliente/:id/adelanto): un renglón en «adelantos» con amount_cents
// en 0, metodo NULL, sin descripción ni coordenadas, y el estado con
// su valor por omisión. Es SOLO una marca de control, sin dinero: no
// mueve saldo ni cuotas, no entra a la caja ni a ningún total, y NO
// cuenta en el cálculo de atraso de src/util.js (el atraso se
// calcula de los pagos programados contra (total − saldo) ÷ cuota,
// sin leer la tabla de adelantos); su único efecto es el del propio
// día en las vistas (el cliente sale como «Pagado con adelanto», su
// cuota sale de lo esperado del día y no cuenta como sin registrar
// ni como no pago, ver stats.js).
//
// GUARDIAS por crédito: el match es ÚNICO por (cartera, nombre,
// fecha de desembolso 2026-12-30, monto otorgado) — en la cartera 1
// se verifica además por su ID de cliente —, el crédito está activo,
// es Diario, y NO trae pago aplicado ni marca (de no pago o de
// adelanto) el 2026-12-31: si hoy ya pagó, se salta y se asienta el
// motivo. El crédito nuevo de Ana Luisa (FIX de arriba) NO va aquí:
// su desembolso es del 2026-12-29 y su pago de $330.00 ya cubre el
// 30 y el 31. Las carteras 7 y 8 no tuvieron desembolsos el
// 2026-12-30: nada que hacer. Cada cartera corre con su propia
// marca en config y su propio veredicto en su bitácora, con
// SAVEPOINT por crédito, porque los logs de Render no son
// accesibles. NO se abre ni se cierra ninguna caja. Corre UNA sola
// vez por cartera (marca en config). SW a v91.
{
  const DIA_AD31 = '2026-12-31';
  const FECHA_AD31 = '2026-12-30';
  const victorAD31 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
  const uidAD31 = victorAD31 ? victorAD31.id : null;
  const dineroAD31 = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const normAD31 = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  const distAD31 = (a, b) => {
    const m = a.length, n = b.length;
    if (Math.abs(m - n) > 2) return 99;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
      prev = cur;
    }
    return prev[n];
  };
  const nombreOkAD31 = (cli, nombre) => normAD31(cli.name) === normAD31(nombre) || distAD31(normAD31(cli.name), normAD31(nombre)) <= 2;
  function aplicarAdelantos31(pid, casos) {
    const MARCA = `fix_adelantos_31dic_20261231_c${pid}`;
    if (db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA)) return;
    const asentar = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidAD31, 'victor', pid, null, accion, detalle);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARCA, marcaValor);
    };
    const asentarCli = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidAD31, 'victor', pid, cliId, accion, detalle);
    };
    try {
      const caja = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(pid);
      const aplicadas = [], saltadas = [];
      db.tx(() => {
        const insAdelanto = db.prepare('INSERT INTO adelantos (client_id, portfolio_id, day_key, amount_cents, metodo, descripcion, user_id, lat, lng) VALUES (?, ?, ?, 0, NULL, NULL, ?, NULL, NULL)');
        for (const caso of casos) {
          let razon = '';
          let cli = null;
          if (caso.id) {
            cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(caso.id);
            if (!cli) razon = `no existe el cliente ${caso.id}`;
            else if (cli.portfolio_id !== pid) razon = `el cliente ${caso.id} está en la cartera ${cli.portfolio_id} y no en la ${pid}: no es el caso verificado`;
            else if (!nombreOkAD31(cli, caso.nombre)) razon = `el cliente ${caso.id} se llama «${cli.name}» y no «${caso.nombre}»: no es el caso verificado`;
            else if (cli.fecha_desembolso !== FECHA_AD31) razon = `su fecha de desembolso es ${cli.fecha_desembolso} y no ${FECHA_AD31} (la verificada): no es el caso verificado`;
            else if (cli.monto_otorgado_cents !== caso.monto) razon = `su monto otorgado es ${dineroAD31(cli.monto_otorgado_cents)} y no ${dineroAD31(caso.monto)} (el verificado): no es el caso verificado`;
          } else {
            const filas = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND fecha_desembolso = ? AND monto_otorgado_cents = ?').all(pid, FECHA_AD31, caso.monto)
              .filter((f) => nombreOkAD31(f, caso.nombre));
            if (filas.length === 0) razon = `no se encontró ningún crédito de ${caso.nombre} con desembolso ${FECHA_AD31} y monto ${dineroAD31(caso.monto)} en la cartera ${pid}: no es el caso verificado`;
            else if (filas.length > 1) razon = `hay ${filas.length} créditos que coinciden (cartera ${pid}, ${caso.nombre}, desembolso ${FECHA_AD31}, monto ${dineroAD31(caso.monto)}) y el match debía ser único: no se toca ninguno`;
            else cli = filas[0];
          }
          if (!razon && cli) {
            if (cli.termino_day_key) razon = `su crédito ya terminó (el ${cli.termino_day_key}): no se marca`;
            else if (cli.tipo_credito !== 'diario') razon = `su crédito es de tipo «${cli.tipo_credito || 'sin tipo'}» y la orden es solo para los Diario: no se marca`;
            else {
              const pagoHoy = db.prepare('SELECT id, amount_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? ORDER BY id LIMIT 1').get(cli.id, DIA_AD31);
              if (pagoHoy) razon = `ya pagó hoy ${DIA_AD31} (${dineroAD31(pagoHoy.amount_cents)}, pago #${pagoHoy.id}): no necesita la marca`;
              else {
                const adPrevio = db.prepare('SELECT id FROM adelantos WHERE client_id = ? AND day_key = ?').get(cli.id, DIA_AD31);
                if (adPrevio) razon = `ya trae una marca de adelanto hoy ${DIA_AD31} (#${adPrevio.id}): no se duplica`;
                else {
                  const npPrevio = db.prepare('SELECT reason FROM no_payments WHERE client_id = ? AND day_key = ?').get(cli.id, DIA_AD31);
                  if (npPrevio) razon = `ya trae una marca de no pago hoy ${DIA_AD31} («${npPrevio.reason}»): no se mezcla con el adelanto`;
                }
              }
            }
          }
          if (razon) {
            saltadas.push(`${caso.nombre} — ${razon}`);
            asentarCli(cli ? cli.id : null, 'No aplicó la marca de adelanto del 2026-12-31',
              `Orden de Víctor (2026-12-31): a los créditos nuevos desembolsados el ${FECHA_AD31} se les pone la marca de adelanto de hoy ${DIA_AD31} (hoy no se les cobró; su siguiente pago es el lunes 2027-01-04). No aplicado a ${caso.nombre}: ${razon}.`);
            continue;
          }
          const sp = `sp_ad31_${pid}_${cli.id}`;
          db.exec(`SAVEPOINT ${sp}`);
          try {
            const info = insAdelanto.run(cli.id, pid, DIA_AD31, uidAD31);
            const adId = Number(info.lastInsertRowid);
            const reg = db.prepare('SELECT * FROM adelantos WHERE id = ?').get(adId);
            if (!reg || reg.client_id !== cli.id || reg.day_key !== DIA_AD31 || reg.amount_cents !== 0) throw new Error('la marca de adelanto no quedó registrada como la guarda la app');
            asentarCli(cli.id, 'Marcó el adelanto del 2026-12-31 (crédito nuevo del 2026-12-30)',
              `Orden de Víctor (2026-12-31): crédito nuevo desembolsado el ${FECHA_AD31} (${dineroAD31(caso.monto)}); el cobro doble de ese día ya cubrió su cuota de hoy ${DIA_AD31} y hoy no se le cobró (su siguiente pago es el lunes 2027-01-04), así que queda su marca de adelanto de hoy: «Pagado con adelanto», no paga hoy. La marca es solo de control: no mueve su saldo (${dineroAD31(cli.saldo_cents)}) ni entra a la caja.`);
            db.exec(`RELEASE ${sp}`);
            aplicadas.push(`${caso.nombre} (${dineroAD31(caso.monto)})`);
          } catch (eA) {
            db.exec(`ROLLBACK TO ${sp}`);
            db.exec(`RELEASE ${sp}`);
            const causa = `la verificación final no cuadró y se revirtió solo esta marca: ${eA && eA.message}`;
            saltadas.push(`${caso.nombre} — ${causa}`);
            asentarCli(cli.id, 'No aplicó la marca de adelanto del 2026-12-31',
              `Orden de Víctor (2026-12-31): poner la marca de adelanto de hoy ${DIA_AD31} al crédito nuevo de ${caso.nombre} (desembolso ${FECHA_AD31}). No aplicado: ${causa}.`);
          }
        }
        const detalle = [
          `Orden de Víctor (2026-12-31): a los créditos nuevos desembolsados el ${FECHA_AD31} de esta cartera se les pone la marca de adelanto de hoy ${DIA_AD31}, porque el cobro doble del ${FECHA_AD31} ya cubrió la cuota de hoy y hoy no se les cobró; su siguiente pago es el lunes 2027-01-04. La cartera 3 (Virginia Sanchez) quedó fuera por la misma orden, y las carteras 7 y 8 no tuvieron desembolsos el ${FECHA_AD31}. La marca es solo de control, sin dinero: no mueve saldos, no entra a la caja y no cuenta en el cálculo de atraso.`,
          `Aplicadas (${aplicadas.length} de ${casos.length}): ${aplicadas.length ? aplicadas.join(' · ') : 'ninguna'}.`,
          saltadas.length ? `Omitidas (${saltadas.length}): ${saltadas.join(' · ')}.` : 'Sin marcas omitidas.',
          `Caja de la cartera ${pid} al aplicar: ${caja ? `abierta con día ${caja.day_key}` : 'sin caja abierta'} (no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni pagos, ni saldos, ni movimientos, ni desembolsos, ni condonaciones.',
        ].join(' ');
        asentar(aplicadas.length ? `Aplicó las marcas de adelanto del ${DIA_AD31} a los créditos nuevos del ${FECHA_AD31}` : `No aplicó las marcas de adelanto del ${DIA_AD31} a los créditos nuevos del ${FECHA_AD31}`,
          detalle,
          aplicadas.length
            ? `aplicado 2026-12-31: ${aplicadas.length} de ${casos.length} marcas de adelanto del ${DIA_AD31} asentadas a los créditos nuevos del ${FECHA_AD31} de la cartera ${pid}; omitidas: ${saltadas.length}`
            : `no aplicado 2026-12-31: ninguna marca de adelanto del ${DIA_AD31} de la cartera ${pid} cumplió sus guardias (${saltadas.map((s) => s.split(' — ')[0]).join(', ')})`);
        console.log(`[fix-adelantos-31dic-c${pid}] Aplicadas ${aplicadas.length} de ${casos.length}; omitidas ${saltadas.length}.`);
      });
    } catch (e) {
      console.error(`[fix-adelantos-31dic-c${pid}] Error al verificar/aplicar las marcas:`, e && e.message);
      try {
        if (!db.prepare('SELECT value FROM config WHERE key = ?').get(MARCA)) {
          db.tx(() => {
            asentar(`No aplicó las marcas de adelanto del ${DIA_AD31} a los créditos nuevos del ${FECHA_AD31}`,
              `Motivo: error interno al verificar/aplicar las marcas (${e && e.message}). La transacción se revirtió completa: no se asentó ninguna marca de adelanto en la cartera ${pid} y todo sigue como estaba.`,
              `no aplicado 2026-12-31: error interno (${e && e.message}); transacción revertida`);
          });
        }
      } catch (e2) {
        console.error(`[fix-adelantos-31dic-c${pid}] Tampoco se pudo asentar el veredicto:`, e2 && e2.message);
      }
    }
  }
  // Cartera 1 (Jennifer Fonseca): los tres créditos nuevos del
  // 2026-12-30, verificados por su ID (son los del FIX de arriba,
  // ya con su pago de ese día registrado; el adelanto es del 31/12).
  aplicarAdelantos31(1, [
    { id: 621, nombre: 'Victor Manuel Ortiz Valencia', monto: 500000 },
    { id: 622, nombre: 'Iliana Ramirez Garcia', monto: 300000 },
    { id: 634, nombre: 'Emmanuel Marcelino Prieto', monto: 500000 },
  ]);
  // Cartera 2 (Daniel Ficachi).
  aplicarAdelantos31(2, [
    { nombre: 'Tania Jazmin Maciel Lara', monto: 200000 },
    { nombre: 'Martina Diaz Jimenez', monto: 400000 },
    { nombre: 'Teresa Itzuky Morales Bueno', monto: 300000 },
    { nombre: 'Guadalupe Yadira Gil Torres', monto: 400000 },
    { nombre: 'Blanca Lidia Lorenzana Marin', monto: 400000 },
    { nombre: 'Guadalupe Trejo Garcia', monto: 300000 },
    { nombre: 'Idalia Mendoza Dominguez', monto: 400000 },
    { nombre: 'Roselia Maria Montalvo Salazar', monto: 500000 },
    { nombre: 'Beatriz Rodriguez Rivera', monto: 400000 },
  ]);
  // Cartera 4 (Nathanael Candelario). Petrona Lazaro Mateo: SOLO su
  // crédito nuevo del 2026-12-30 de $3,500.00; su crédito anterior
  // (2026-11-27, $3,000.00) NO se toca — el match por fecha y monto
  // lo separa.
  aplicarAdelantos31(4, [
    { nombre: 'Mayra Torres Ramirez', monto: 200000 },
    { nombre: 'Maria Isabel Cinta Santiago', monto: 400000 },
    { nombre: 'Miguel Angel Gonzalez Rodriguez', monto: 400000 },
    { nombre: 'Petrona Lazaro Mateo', monto: 350000 },
    { nombre: 'Sandra Ramirez Jeronimo', monto: 700000 },
    { nombre: 'Alicia del Carmen Hernandez de la Cruz', monto: 350000 },
  ]);
  // Cartera 5 (Mayra Isabel Antonio).
  aplicarAdelantos31(5, [
    { nombre: 'Fabiola Hernandez Gonzalez', monto: 300000 },
    { nombre: 'Miriam Yamileth Santiago Martinez', monto: 200000 },
    { nombre: 'Alessandro Martinez Torres', monto: 200000 },
    { nombre: 'Gerardo Reyes Martinez', monto: 500000 },
  ]);
  // Cartera 6 (Jorge Borvonio). Karla Janette con el apellido como
  // quedó asentado en la app («Hernnadez»).
  aplicarAdelantos31(6, [
    { nombre: 'Claudia Vazquez Leon', monto: 300000 },
    { nombre: 'Xochitl Patraca Valencia', monto: 600000 },
    { nombre: 'Alejandra Hernandez Hernandez', monto: 400000 },
    { nombre: 'Karla Janette Guillen Hernnadez', monto: 500000 },
    { nombre: 'Elias Baeza Lopez', monto: 300000 },
  ]);
}


// =====================================================================
// FIX ÚNICO 2026-12-31 — Ajuste combinado de la cartera 3 (Virginia
// Sanchez) contra su hoja del 2026-12-30: (P1) el pago faltante de
// Roberto Marquez Martinez de $200.00 de ese día, (P2) el reasiento
// del pago de Luis Torres Torres (su pago del 2026-12-29 fue de
// $660.00, pero $440.00 corresponden al 2026-12-30 según la hoja;
// su saldo NO cambia), y (P3/P4) el cuadre de las «Entrega de lo
// recolectado» de los días 2026-12-30 y 2026-12-29 para que ambos
// cortes sigan en $0. Órdenes de Víctor (2026-12-31): «agrega el de
// roberto, el de luis» y su fallo expreso de reasentar lo de Luis
// «para que quede como la hoja (su saldo no cambia)», tras el cruce
// pago por pago de la hoja de Virginia del 2026-12-30 contra la app
// (parte visible de la hoja: $12,531.00 en 28 pagos; app $12,220.00
// en 27 pagos; diferencia $311.00 explicada peso a peso: Roberto
// $200.00 sin registrar, Luis Torres $440.00 asentado en otro día,
// Beatriz Francisco $330.00 de más en la app y Dositela $1.00; de
// esa orden este ajuste asienta SOLO lo de Roberto y lo de Luis).
// Este fix SUSTITUYE al fix_roberto_virginia_20261231, que nunca se
// subió ni corrió en producción (solo existió localmente).
//
// Las cajas del 2026-12-29 y del 2026-12-30 de la cartera 3 ya
// están CERRADAS y «Editar pago» solo trabaja sobre el día de la
// caja abierta, así que los asientos entran por este ajuste
// guardado, idénticos a capturas reales de esos días (applied=1,
// metodo 'efectivo', con su «saldo de antes» y «cuotas de antes»,
// desglose todo en efectivo y el saldo del cliente ya
// actualizado). Lo de Luis es un REASIENTO, no un pago nuevo: el
// pago #7892 del 2026-12-29 baja de $660.00 a $220.00 (su «saldo
// de antes» se queda en $4,400.00) y entran $440.00 con fecha
// 2026-12-30 («saldo de antes» $4,180.00, «cuotas de antes» 6),
// con lo que su saldo final queda EXACTAMENTE igual ($3,740.00) y
// su cadena de «saldo de antes» sigue continua; su marca de
// adelanto del 2026-12-30 se borra porque ese día ya queda con
// pago real. Como los asientos mueven dinero entre cortes ya
// cerrados y ya entregados, las entregas se ajustan en el mismo
// ajuste: la del 2026-12-30 sube $640.00 ($200.00 de Roberto +
// $440.00 de Luis) y la del 2026-12-29 baja $440.00 (lo que sale
// de ese día por el reasiento de Luis).
//
// ESTADO VERIFICADO EN VIVO (2026-12-31) que las guardias exigen
// EXACTO: Roberto Marquez Martinez, cliente 162, cartera 3,
// Diario, monto otorgado $3,000.00, total $4,125.00, cuota
// $165.00, saldo $2,405.00, pagado $1,720.00 en 10 pagos; su
// último pago es el #7731 del 2026-12-29 por $200.00; NO trae
// pago ni marca el 2026-12-30 ni pago el 2026-12-31. Luis Torres
// Torres, cliente 530, cartera 3, Diario, monto otorgado
// $4,000.00, total $5,500.00, cuota $220.00, saldo $3,740.00,
// pagado $1,760.00 (8 cuotas en 5 pagos: 21/12 $220.00 #6674,
// 22/12 $220.00 #7018, 23/12 $440.00 #7103, 28/12 $220.00 #7541,
// 29/12 $660.00 #7892); trae marca de ADELANTO el 2026-12-30 y
// ningún pago con dinero ese día ni el 2026-12-31. La entrega del
// 2026-12-30 de la cartera 3 trae $12,220.00 y la del 2026-12-29
// trae $10,035.00 (recaudado de ese día, caja cerrada en $0).
//
// GUARDIAS: P1 exige todo el estado verificado de Roberto,
// incluida la cadena de «saldo de antes» continua. P2 exige el
// estado verificado de Luis: su saldo y su pagado exactos, que el
// pago #7892 exista aplicado el 2026-12-29 por $660.00 en
// efectivo con «saldo de antes» $4,400.00, que exista su marca de
// adelanto del 2026-12-30, que no traiga pago con dinero el
// 2026-12-30 ni el 2026-12-31 y que su cadena sea continua; tras
// operar reverifica la cadena completa y que su saldo final sea
// EXACTAMENTE $3,740.00 (si no, revierte solo esta partida). P3
// (entrega del 2026-12-30) solo corre si P1 Y P2 aplicaron y
// exige exactamente UN egreso «Entrega de lo recolectado» de ese
// día por exactamente $12,220.00, que queda en $12,860.00. P4
// (entrega del 2026-12-29) solo corre si P2 aplicó y exige
// exactamente UN egreso de ese día por exactamente $10,035.00,
// que queda en $9,595.00. Si el monto de una entrega no coincide,
// SOLO se omite esa partida y se dice en el veredicto. Cada
// partida corre con su propio SAVEPOINT: la que no cumpla se
// OMITE sola, con su causa exacta en la bitácora de la cartera 3,
// y las demás aplican. El veredicto completo queda en la bitácora
// de la cartera 3 en la misma transacción que el texto final de
// la marca, porque los logs de Render no son accesibles.
//
// EJECUCIÓN ÚNICA: este fix RECLAMA su marca en config con un
// INSERT OR IGNORE atómico y confirmado ANTES de hacer cualquier
// otra cosa: si la marca ya existe, el bloque no hace nada (ni la
// operación ni el veredicto se repiten). NO se abre ni se cierra
// ninguna caja, no se toca a ningún otro cliente ni cartera, ni
// otros movimientos o desembolsos, ni condonaciones. Corre UNA
// sola vez (marca en config). SW se queda en v92.
{
  const MARCA_FIX_VG = 'fix_virginia_30dic_20261231';
  const reclamoVG = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_VG,
    'reclamado 2026-12-31: un arranque tomó este fix; el veredicto queda asentado en la bitácora de la cartera 3 y este fix no se reintenta solo');
  if (reclamoVG.changes === 1) {
    const PID_VG = 3;
    const DIA30_VG = '2026-12-30';
    const DIA29_VG = '2026-12-29';
    const DIA31_VG = '2026-12-31';
    const ROB_VG = { id: 162, nombre: 'Roberto Marquez Martinez', monto: 300000, total: 412500, cuota: 16500,
      saldoActual: 240500, pagadoActual: 172000, nPagos: 10,
      ultimoPagoId: 7731, ultimoPagoDia: '2026-12-29', ultimoPagoMonto: 20000,
      pago: 20000, saldoFinal: 220500 };
    const LUIS_VG = { id: 530, nombre: 'Luis Torres Torres', monto: 400000, total: 550000, cuota: 22000,
      saldoActual: 374000, pagadoActual: 176000,
      editarId: 7892, editarDia: '2026-12-29', editarAntes: 66000, editarDespues: 22000,
      editarSaldoAntes: 440000, saldoIntermedio: 418000,
      pagoNuevo: 44000, cuotasAntesNuevo: 6 };
    const ENTREGA30_VG = { dia: DIA30_VG, antes: 1222000, despues: 1286000 };
    const ENTREGA29_VG = { dia: DIA29_VG, antes: 1003500, despues: 959500 };
    const victorVG = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidVG = victorVG ? victorVG.id : null;
    const dineroVG = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normVG = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distVG = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const nombreOkVG = (cli, nombre) => normVG(cli.name) === normVG(nombre) || distVG(normVG(cli.name), normVG(nombre)) <= 2;
    const asentarVG = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidVG, 'victor', PID_VG, null, accion, detalle);
      db.prepare('UPDATE config SET value = ? WHERE key = ?').run(marcaValor, MARCA_FIX_VG);
    };
    const asentarCliVG = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidVG, 'victor', PID_VG, cliId, accion, detalle);
    };
    const cadenaVG = (cliId, saldoFinal) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      const suma = rows.reduce((s, p) => s + p.amount_cents, 0);
      let corre = saldoFinal + suma;
      const esperado = new Map();
      for (const p of rows) { esperado.set(p.id, corre); corre -= p.amount_cents; }
      return { rows, esperado, cierra: corre };
    };
    const cadenaRotaVG = (cli) => {
      const { rows, esperado } = cadenaVG(cli.id, cli.saldo_cents);
      return rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== esperado.get(p.id)) || null;
    };
    try {
      const antesVG = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_VG);
      const cajaVG = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_VG);
      const aplicadasVG = [], saltadasVG = [];
      let p1VG = false, p2VG = false;
      let delta30VG = 0, delta29VG = 0;
      db.tx(() => {
        const insPagoVG = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, lat, lng, metodo, saldo_antes_cents, cuotas_antes, descripcion, efectivo_cents, transferencia_cents, user_id) VALUES (?, ?, ?, ?, 1, NULL, NULL, 'efectivo', ?, ?, NULL, ?, 0, ?)");
        // ============ P1: el pago de Roberto del 30/12 ============
        {
          const R = ROB_VG;
          let razon = '';
          const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(R.id);
          if (!cli) razon = `no existe el cliente ${R.id}`;
          else if (cli.portfolio_id !== PID_VG) razon = `el cliente ${R.id} está en la cartera ${cli.portfolio_id} y no en la 3: no es el caso verificado`;
          else if (!nombreOkVG(cli, R.nombre)) razon = `el cliente ${R.id} se llama «${cli.name}» y no «${R.nombre}»: no es el caso verificado`;
          else if (cli.termino_day_key) razon = `su crédito ya terminó (el ${cli.termino_day_key}) y no se toca`;
          else if (cli.tipo_credito && cli.tipo_credito !== 'diario') razon = `su tipo de crédito es «${cli.tipo_credito}» y no Diario (el verificado): no es el caso verificado`;
          else if (cli.monto_otorgado_cents !== R.monto) razon = `su monto otorgado es ${dineroVG(cli.monto_otorgado_cents)} y no ${dineroVG(R.monto)} (el verificado): no es el caso verificado`;
          else if (cli.cuota_cents !== R.cuota) razon = `su cuota es ${dineroVG(cli.cuota_cents)} y no ${dineroVG(R.cuota)} (la verificada): no es el caso verificado`;
          else if (cli.saldo_cents !== R.saldoActual) razon = `su saldo vivo es ${dineroVG(cli.saldo_cents)} y no ${dineroVG(R.saldoActual)} (el verificado): algo cambió después de la verificación`;
          else {
            const tot = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
            if (tot.n !== R.nPagos || tot.s !== R.pagadoActual) razon = `trae ${tot.n} pago(s) aplicado(s) por ${dineroVG(tot.s)} y el caso verificado es ${R.nPagos} pagos por ${dineroVG(R.pagadoActual)}: algo cambió después de la verificación`;
            else {
              const ultimo = db.prepare('SELECT id, day_key, amount_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key DESC, id DESC LIMIT 1').get(cli.id);
              if (!ultimo || ultimo.id !== R.ultimoPagoId || ultimo.day_key !== R.ultimoPagoDia || ultimo.amount_cents !== R.ultimoPagoMonto) razon = `su último pago aplicado es ${ultimo ? `#${ultimo.id} del ${ultimo.day_key} por ${dineroVG(ultimo.amount_cents)}` : 'ninguno'} y el caso verificado es el #${R.ultimoPagoId} del ${R.ultimoPagoDia} por ${dineroVG(R.ultimoPagoMonto)}: algo cambió después de la verificación`;
              else {
                const del30 = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, DIA30_VG).n;
                if (del30 > 0) razon = `ya trae ${del30} pago(s) aplicado(s) el ${DIA30_VG}: no se duplica`;
                else {
                  const del31 = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, DIA31_VG).n;
                  if (del31 > 0) razon = `ya trae ${del31} pago(s) aplicado(s) el ${DIA31_VG} y el caso verificado es que no trae ninguno: el pago del ${DIA30_VG} ya no sería su último movimiento y no se toca`;
                  else {
                    const roto = cadenaRotaVG(cli);
                    if (roto) razon = `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroVG(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroVG(cadenaVG(cli.id, cli.saldo_cents).esperado.get(roto.id))}): no se toca`;
                  }
                }
              }
            }
          }
          if (razon) {
            saltadasVG.push(`${R.nombre} — ${razon}`);
            asentarCliVG(cli ? cli.id : null, 'No aplicó una partida del ajuste combinado de la cartera de Virginia (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): registrar el pago de ${dineroVG(R.pago)} del ${DIA30_VG} de ${R.nombre} que trae la hoja de Virginia y la app no trae (en la app está solo como «sin registrar» ese día). No aplicado: ${razon}. No se registró ningún pago suyo y su saldo sigue en ${dineroVG(R.saldoActual)}.`);
          } else {
            const spR = 'sp_vg_roberto';
            db.exec(`SAVEPOINT ${spR}`);
            try {
              insPagoVG.run(cli.id, PID_VG, DIA30_VG, R.pago, R.saldoActual, cli.cuotas_restantes, R.pago, uidVG);
              const marcasQuitadas = db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(cli.id, DIA30_VG).changes;
              const cuotasFinalR = Math.round((R.saldoFinal / R.cuota) * 100) / 100;
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(R.saldoFinal, cuotasFinalR, cli.id);
              const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
              if (cliN.saldo_cents !== R.saldoFinal) throw new Error(`su saldo quedó en ${dineroVG(cliN.saldo_cents)} y no en ${dineroVG(R.saldoFinal)}`);
              const reg = db.prepare("SELECT id, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(cli.id, DIA30_VG, R.pago);
              if (!reg) throw new Error(`el pago insertado de ${dineroVG(R.pago)} del ${DIA30_VG} no quedó registrado`);
              if (reg.saldo_antes_cents !== R.saldoActual) throw new Error(`el pago insertado trae «saldo de antes» ${dineroVG(reg.saldo_antes_cents)} y no ${dineroVG(R.saldoActual)}`);
              const verR = cadenaVG(cli.id, R.saldoFinal);
              const rotoN = verR.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== verR.esperado.get(p.id));
              if (rotoN) throw new Error(`su cadena recalculada no cierra (el pago #${rotoN.id} del ${rotoN.day_key} trae ${dineroVG(rotoN.saldo_antes_cents)} y correspondería ${dineroVG(verR.esperado.get(rotoN.id))})`);
              asentarCliVG(cli.id, 'Registró el pago faltante contra la hoja del 2026-12-30',
                `Ajuste combinado contra la hoja de Virginia del 2026-12-30 (orden de Víctor, 2026-12-31): se registró su pago de ${dineroVG(R.pago)} de ese día, en efectivo, que la hoja trae y la app no traía (estaba solo como «sin registrar»). Saldo: de ${dineroVG(R.saldoActual)} a ${dineroVG(R.saldoFinal)}.${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) de no pago de ese día, como hace la app al registrar un pago.` : ''} No se tocó ningún otro pago suyo.`);
              db.exec(`RELEASE ${spR}`);
              p1VG = true;
              delta30VG += R.pago;
              aplicadasVG.push(`${R.nombre}: pago de ${dineroVG(R.pago)} del ${DIA30_VG} registrado → saldo ${dineroVG(R.saldoFinal)}`);
            } catch (eR) {
              db.exec(`ROLLBACK TO ${spR}`);
              db.exec(`RELEASE ${spR}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eR && eR.message}`;
              saltadasVG.push(`${R.nombre} — ${causa}`);
              asentarCliVG(cli.id, 'No aplicó una partida del ajuste combinado de la cartera de Virginia (hoja del 2026-12-30)',
                `Orden de Víctor (2026-12-31): registrar el pago de ${dineroVG(R.pago)} del ${DIA30_VG} de ${R.nombre} que trae la hoja de Virginia y la app no trae. No aplicado: ${causa}. No se registró ningún pago suyo y su saldo sigue en ${dineroVG(R.saldoActual)}.`);
            }
          }
        }
        // ============ P2: el reasiento de Luis Torres Torres ============
        {
          const L = LUIS_VG;
          let razon = '';
          let adelantoL = null;
          const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(L.id);
          if (!cli) razon = `no existe el cliente ${L.id}`;
          else if (cli.portfolio_id !== PID_VG) razon = `el cliente ${L.id} está en la cartera ${cli.portfolio_id} y no en la 3: no es el caso verificado`;
          else if (!nombreOkVG(cli, L.nombre)) razon = `el cliente ${L.id} se llama «${cli.name}» y no «${L.nombre}»: no es el caso verificado`;
          else if (cli.termino_day_key) razon = `su crédito ya terminó (el ${cli.termino_day_key}) y no se toca`;
          else if (cli.tipo_credito && cli.tipo_credito !== 'diario') razon = `su tipo de crédito es «${cli.tipo_credito}» y no Diario (el verificado): no es el caso verificado`;
          else if (cli.monto_otorgado_cents !== L.monto) razon = `su monto otorgado es ${dineroVG(cli.monto_otorgado_cents)} y no ${dineroVG(L.monto)} (el verificado): no es el caso verificado`;
          else if (cli.cuota_cents !== L.cuota) razon = `su cuota es ${dineroVG(cli.cuota_cents)} y no ${dineroVG(L.cuota)} (la verificada): no es el caso verificado`;
          else if (cli.saldo_cents !== L.saldoActual) razon = `su saldo vivo es ${dineroVG(cli.saldo_cents)} y no ${dineroVG(L.saldoActual)} (el verificado): algo cambió después de la verificación`;
          else {
            const tot = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
            if (tot.s !== L.pagadoActual) razon = `trae pagos aplicados por ${dineroVG(tot.s)} y el caso verificado es ${dineroVG(L.pagadoActual)}: algo cambió después de la verificación`;
            else {
              const pEd = db.prepare('SELECT * FROM payments WHERE id = ?').get(L.editarId);
              if (!pEd || pEd.client_id !== cli.id || pEd.applied !== 1 || pEd.day_key !== L.editarDia || pEd.amount_cents !== L.editarAntes) razon = `el pago #${L.editarId} a reasentar ${pEd ? `es del cliente ${pEd.client_id}, día ${pEd.day_key}, por ${dineroVG(pEd.amount_cents)}, applied=${pEd.applied}` : 'no existe'} y el caso verificado es el suyo, aplicado, del ${L.editarDia} por ${dineroVG(L.editarAntes)}: algo cambió después de la verificación`;
              else if (pEd.saldo_antes_cents !== L.editarSaldoAntes) razon = `el pago #${L.editarId} trae «saldo de antes» ${dineroVG(pEd.saldo_antes_cents)} y no ${dineroVG(L.editarSaldoAntes)} (el verificado): no es el caso verificado`;
              else if (pEd.metodo !== 'efectivo' || Number(pEd.efectivo_cents || 0) !== L.editarAntes || Number(pEd.transferencia_cents || 0) !== 0) razon = `el pago #${L.editarId} no es todo en efectivo como el verificado (método «${pEd.metodo}», efectivo ${dineroVG(pEd.efectivo_cents || 0)}, transferencia ${dineroVG(pEd.transferencia_cents || 0)}): no es el caso verificado`;
              else {
                const del30 = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, DIA30_VG).n;
                if (del30 > 0) razon = `ya trae ${del30} pago(s) con dinero el ${DIA30_VG} y el caso verificado es que ese día solo trae la marca de adelanto: no se duplica`;
                else {
                  const del31 = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, DIA31_VG).n;
                  if (del31 > 0) razon = `ya trae ${del31} pago(s) aplicado(s) el ${DIA31_VG} y el caso verificado es que no trae ninguno: algo cambió después de la verificación`;
                  else {
                    const adels = db.prepare('SELECT * FROM adelantos WHERE client_id = ? AND day_key = ?').all(cli.id, DIA30_VG);
                    if (adels.length !== 1) razon = `sus marcas de adelanto del ${DIA30_VG} son ${adels.length} y el caso verificado es exactamente una: no se toca`;
                    else {
                      adelantoL = adels[0];
                      const roto = cadenaRotaVG(cli);
                      if (roto) razon = `su cadena de «saldo de antes» no es continua (el pago #${roto.id} del ${roto.day_key} trae ${dineroVG(roto.saldo_antes_cents)} y por sus pagos correspondería ${dineroVG(cadenaVG(cli.id, cli.saldo_cents).esperado.get(roto.id))}): no se toca`;
                    }
                  }
                }
              }
            }
          }
          if (razon) {
            saltadasVG.push(`${L.nombre} — ${razon}`);
            asentarCliVG(cli ? cli.id : null, 'No aplicó una partida del ajuste combinado de la cartera de Virginia (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): reasentar ${dineroVG(L.pagoNuevo)} del pago #${L.editarId} de ${L.nombre} del ${L.editarDia} al ${DIA30_VG}, para que quede como la hoja, sin cambiar su saldo de ${dineroVG(L.saldoActual)}. No aplicado: ${razon}. No se movió ningún pago suyo y su saldo sigue en ${dineroVG(L.saldoActual)}.`);
          } else {
            const spL = 'sp_vg_luis';
            db.exec(`SAVEPOINT ${spL}`);
            try {
              db.prepare('UPDATE payments SET amount_cents = ?, efectivo_cents = ? WHERE id = ?').run(L.editarDespues, L.editarDespues, L.editarId);
              insPagoVG.run(cli.id, PID_VG, DIA30_VG, L.pagoNuevo, L.saldoIntermedio, L.cuotasAntesNuevo, L.pagoNuevo, uidVG);
              const adelBorrado = db.prepare('DELETE FROM adelantos WHERE id = ?').run(adelantoL.id).changes;
              if (adelBorrado !== 1) throw new Error('su marca de adelanto del 2026-12-30 no se pudo borrar');
              const marcasQuitadas = db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(cli.id, DIA30_VG).changes;
              const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
              if (cliN.saldo_cents !== L.saldoActual) throw new Error(`su saldo quedó en ${dineroVG(cliN.saldo_cents)} y no en ${dineroVG(L.saldoActual)}: el reasiento SÍ debe dejarlo igual`);
              const totN = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
              if (totN.s !== L.pagadoActual) throw new Error(`su pagado total quedó en ${dineroVG(totN.s)} y no en ${dineroVG(L.pagadoActual)}`);
              const pEdN = db.prepare('SELECT * FROM payments WHERE id = ?').get(L.editarId);
              if (!pEdN || pEdN.amount_cents !== L.editarDespues || pEdN.day_key !== L.editarDia || pEdN.saldo_antes_cents !== L.editarSaldoAntes) throw new Error(`el pago #${L.editarId} no quedó como debía (monto ${pEdN ? dineroVG(pEdN.amount_cents) : '—'}, día ${pEdN ? pEdN.day_key : '—'}, «saldo de antes» ${pEdN ? dineroVG(pEdN.saldo_antes_cents) : '—'})`);
              const reg = db.prepare("SELECT id, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ? AND metodo = 'efectivo'").get(cli.id, DIA30_VG, L.pagoNuevo);
              if (!reg) throw new Error(`el pago reasentado de ${dineroVG(L.pagoNuevo)} del ${DIA30_VG} no quedó registrado`);
              if (reg.saldo_antes_cents !== L.saldoIntermedio) throw new Error(`el pago reasentado trae «saldo de antes» ${dineroVG(reg.saldo_antes_cents)} y no ${dineroVG(L.saldoIntermedio)}`);
              const quedanAdel = db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(cli.id, DIA30_VG).n;
              if (quedanAdel !== 0) throw new Error(`aún quedan ${quedanAdel} marca(s) de adelanto suyas del ${DIA30_VG}`);
              const verL = cadenaVG(cli.id, L.saldoActual);
              const rotoN = verL.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== verL.esperado.get(p.id));
              if (rotoN) throw new Error(`su cadena recalculada no cierra (el pago #${rotoN.id} del ${rotoN.day_key} trae ${dineroVG(rotoN.saldo_antes_cents)} y correspondería ${dineroVG(verL.esperado.get(rotoN.id))})`);
              asentarCliVG(cli.id, 'Reasentó parte de su pago del 2026-12-29 al 2026-12-30 contra la hoja',
                `Ajuste combinado contra la hoja de Virginia del 2026-12-30 (orden de Víctor, 2026-12-31): su pago del ${L.editarDia} era de ${dineroVG(L.editarAntes)} y ${dineroVG(L.pagoNuevo)} de ese dinero corresponden al ${DIA30_VG} según la hoja, así que el pago del ${L.editarDia} quedó en ${dineroVG(L.editarDespues)} y los ${dineroVG(L.pagoNuevo)} quedaron asentados el ${DIA30_VG} en efectivo, como pago de ese día. Su marca de adelanto del ${DIA30_VG} se borró porque ese día ya quedó con pago real.${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) de no pago de ese día, como hace la app al registrar un pago.` : ''} Su saldo NO cambió: sigue en ${dineroVG(L.saldoActual)} y su pagado total sigue en ${dineroVG(L.pagadoActual)}. No se tocó ningún otro pago suyo.`);
              db.exec(`RELEASE ${spL}`);
              p2VG = true;
              delta30VG += L.pagoNuevo;
              delta29VG -= L.pagoNuevo;
              aplicadasVG.push(`${L.nombre}: reasentados ${dineroVG(L.pagoNuevo)} del ${L.editarDia} al ${DIA30_VG} (el pago #${L.editarId} quedó en ${dineroVG(L.editarDespues)} y su marca de adelanto del ${DIA30_VG} se borró) → saldo SIN cambio, ${dineroVG(L.saldoActual)}`);
            } catch (eL) {
              db.exec(`ROLLBACK TO ${spL}`);
              db.exec(`RELEASE ${spL}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eL && eL.message}`;
              saltadasVG.push(`${L.nombre} — ${causa}`);
              asentarCliVG(cli.id, 'No aplicó una partida del ajuste combinado de la cartera de Virginia (hoja del 2026-12-30)',
                `Orden de Víctor (2026-12-31): reasentar ${dineroVG(L.pagoNuevo)} del pago #${L.editarId} de ${L.nombre} del ${L.editarDia} al ${DIA30_VG}, sin cambiar su saldo. No aplicado: ${causa}. No se movió ningún pago suyo y su saldo sigue en ${dineroVG(L.saldoActual)}.`);
            }
          }
        }
        // ============ P3: cuadre del 30/12 (entrega de lo recolectado) ============
        {
          const E = ENTREGA30_VG;
          let razon = '';
          let movE = null;
          if (!(p1VG && p2VG)) razon = `las partidas de pagos que mueven este corte no aplicaron las dos (Roberto: ${p1VG ? 'sí' : 'no'}; Luis: ${p2VG ? 'sí' : 'no'}): ajustar la entrega en ${dineroVG(E.despues - E.antes)} descuadraría el corte y no se toca`;
          else {
            const filas = db.prepare("SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? AND tipo = 'egreso' AND descripcion = 'Entrega de lo recolectado'").all(PID_VG, E.dia);
            if (filas.length !== 1) razon = `los egresos «Entrega de lo recolectado» del ${E.dia} en la cartera 3 son ${filas.length} y el caso verificado es exactamente uno: no se toca`;
            else if (filas[0].monto_cents !== E.antes) razon = `la entrega del ${E.dia} trae ${dineroVG(filas[0].monto_cents)} y no ${dineroVG(E.antes)} (la verificada): algo cambió después de la verificación`;
            else movE = filas[0];
          }
          if (razon) {
            saltadasVG.push(`Entrega de lo recolectado del ${E.dia} — ${razon}`);
            asentarCliVG(null, 'No aplicó una partida del ajuste combinado de la cartera de Virginia (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): con los ${dineroVG(E.despues - E.antes)} que entran al ${E.dia} en este ajuste ($200.00 de Roberto Marquez Martinez y $440.00 reasentados de Luis Torres Torres), la «Entrega de lo recolectado» de ese día de la cartera 3 pasa de ${dineroVG(E.antes)} a ${dineroVG(E.despues)} para que el corte siga en $0. No aplicado: ${razon}. La entrega sigue en ${dineroVG(E.antes)}.`);
          } else {
            const spE = 'sp_vg_entrega30';
            db.exec(`SAVEPOINT ${spE}`);
            try {
              db.prepare('UPDATE movimientos SET monto_cents = ? WHERE id = ?').run(E.despues, movE.id);
              const movN = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(movE.id);
              if (!movN || movN.monto_cents !== E.despues) throw new Error('la entrega no quedó con el monto nuevo');
              asentarCliVG(null, 'Ajustó la entrega de lo recolectado del 2026-12-30',
                `Ajuste combinado contra la hoja de Virginia del 2026-12-30 (orden de Víctor, 2026-12-31): la «Entrega de lo recolectado» de ese día de la cartera 3 pasó de ${dineroVG(E.antes)} a ${dineroVG(E.despues)}, para que el corte del ${E.dia} siga cuadrando en $0 con el pago de Roberto Marquez Martinez y el reasiento de Luis Torres Torres asentados en este ajuste.`);
              db.exec(`RELEASE ${spE}`);
              aplicadasVG.push(`Entrega de lo recolectado del ${E.dia}: de ${dineroVG(E.antes)} a ${dineroVG(E.despues)} (el corte sigue en $0)`);
            } catch (eE) {
              db.exec(`ROLLBACK TO ${spE}`);
              db.exec(`RELEASE ${spE}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eE && eE.message}`;
              saltadasVG.push(`Entrega de lo recolectado del ${E.dia} — ${causa}`);
              asentarCliVG(null, 'No aplicó una partida del ajuste combinado de la cartera de Virginia (hoja del 2026-12-30)',
                `Orden de Víctor (2026-12-31): la «Entrega de lo recolectado» del ${E.dia} de la cartera 3 pasa a ${dineroVG(E.despues)} para que el corte siga en $0. No aplicado: ${causa}. La entrega sigue en ${dineroVG(E.antes)}.`);
            }
          }
        }
        // ============ P4: cuadre del 29/12 (entrega de lo recolectado) ============
        {
          const E = ENTREGA29_VG;
          let razon = '';
          let movE = null;
          if (!p2VG) razon = 'la partida del reasiento de Luis Torres Torres no aplicó: sin ese movimiento, ajustar esta entrega descuadraría el corte y no se toca';
          else {
            const filas = db.prepare("SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? AND tipo = 'egreso' AND descripcion = 'Entrega de lo recolectado'").all(PID_VG, E.dia);
            if (filas.length !== 1) razon = `los egresos «Entrega de lo recolectado» del ${E.dia} en la cartera 3 son ${filas.length} y el caso verificado es exactamente uno: no se toca`;
            else if (filas[0].monto_cents !== E.antes) razon = `la entrega del ${E.dia} trae ${dineroVG(filas[0].monto_cents)} y no ${dineroVG(E.antes)} (la verificada): algo cambió después de la verificación`;
            else movE = filas[0];
          }
          if (razon) {
            saltadasVG.push(`Entrega de lo recolectado del ${E.dia} — ${razon}`);
            asentarCliVG(null, 'No aplicó una partida del ajuste combinado de la cartera de Virginia (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): con los ${dineroVG(E.antes - E.despues)} que salen del ${E.dia} por el reasiento de Luis Torres Torres, la «Entrega de lo recolectado» de ese día de la cartera 3 pasa de ${dineroVG(E.antes)} a ${dineroVG(E.despues)} para que el corte siga en $0. No aplicado: ${razon}. La entrega sigue en ${dineroVG(E.antes)}.`);
          } else {
            const spE = 'sp_vg_entrega29';
            db.exec(`SAVEPOINT ${spE}`);
            try {
              db.prepare('UPDATE movimientos SET monto_cents = ? WHERE id = ?').run(E.despues, movE.id);
              const movN = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(movE.id);
              if (!movN || movN.monto_cents !== E.despues) throw new Error('la entrega no quedó con el monto nuevo');
              asentarCliVG(null, 'Ajustó la entrega de lo recolectado del 2026-12-29',
                `Ajuste combinado contra la hoja de Virginia del 2026-12-30 (orden de Víctor, 2026-12-31): la «Entrega de lo recolectado» del ${E.dia} de la cartera 3 pasó de ${dineroVG(E.antes)} a ${dineroVG(E.despues)}, para que el corte del ${E.dia} siga cuadrando en $0 con los $440.00 de Luis Torres Torres reasentados al 2026-12-30 en este ajuste.`);
              db.exec(`RELEASE ${spE}`);
              aplicadasVG.push(`Entrega de lo recolectado del ${E.dia}: de ${dineroVG(E.antes)} a ${dineroVG(E.despues)} (el corte sigue en $0)`);
            } catch (eE) {
              db.exec(`ROLLBACK TO ${spE}`);
              db.exec(`RELEASE ${spE}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eE && eE.message}`;
              saltadasVG.push(`Entrega de lo recolectado del ${E.dia} — ${causa}`);
              asentarCliVG(null, 'No aplicó una partida del ajuste combinado de la cartera de Virginia (hoja del 2026-12-30)',
                `Orden de Víctor (2026-12-31): la «Entrega de lo recolectado» del ${E.dia} de la cartera 3 pasa a ${dineroVG(E.despues)} para que el corte siga en $0. No aplicado: ${causa}. La entrega sigue en ${dineroVG(E.antes)}.`);
            }
          }
        }
        // ---------- Veredicto general ----------
        const despuesVG = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_VG);
        const detalleVG = [
          'Orden de Víctor (2026-12-31) sobre la cartera 3 (Virginia Sanchez), tras el cruce pago por pago de su hoja del 2026-12-30 contra la app (parte visible de la hoja $12,531.00 en 28 pagos; app $12,220.00 en 27; diferencia $311.00 explicada peso a peso): este ajuste combinado asienta el pago de Roberto Marquez Martinez de $200.00 del 2026-12-30 que la hoja trae y la app no trae, reasienta $440.00 del pago de Luis Torres Torres del 2026-12-29 al 2026-12-30 para que quede como la hoja (su saldo no cambia: sigue en $3,740.00), y ajusta las «Entrega de lo recolectado» de ambos días para que los dos cortes sigan en $0 (la del 2026-12-30 a $12,860.00 y la del 2026-12-29 a $9,595.00, según haya aplicado cada partida).',
          `Aplicadas (${aplicadasVG.length} de 4): ${aplicadasVG.length ? aplicadasVG.join(' · ') : 'ninguna'}.`,
          saltadasVG.length ? `Omitidas (${saltadasVG.length}): ${saltadasVG.join(' · ')}.` : 'Sin partidas omitidas.',
          `Recaudado que cambia en el Corte del 2026-12-30 de la cartera 3: ${delta30VG >= 0 ? '+' : '−'}${dineroVG(Math.abs(delta30VG))} (todo en efectivo); en el Corte del 2026-12-29: ${delta29VG >= 0 ? '+' : '−'}${dineroVG(Math.abs(delta29VG))} (todo en efectivo).`,
          `Cartera 3 antes: ${antesVG.n} créditos activos, ${dineroVG(antesVG.s)} de saldo. Después: ${despuesVG.n} créditos activos, ${dineroVG(despuesVG.s)} de saldo (el saldo de la cartera solo se mueve por el pago de Roberto; el reasiento de Luis no mueve saldo).`,
          `Caja de la cartera 3 al aplicar: ${cajaVG ? `abierta con día ${cajaVG.day_key}` : 'sin caja abierta'} (las del 2026-12-29 y 2026-12-30 ya estaban cerradas; no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni otros movimientos o desembolsos, ni condonaciones.',
        ].join(' ');
        asentarVG(aplicadasVG.length ? 'Aplicó el ajuste combinado de la cartera de Virginia contra su hoja del 2026-12-30 (Roberto Marquez y reasiento de Luis Torres)' : 'No aplicó el ajuste combinado de la cartera de Virginia contra su hoja del 2026-12-30',
          detalleVG,
          aplicadasVG.length
            ? `aplicado 2026-12-31: ${aplicadasVG.length} de 4 partidas del ajuste combinado de la cartera 3 contra la hoja del 2026-12-30 (pago de Roberto Marquez Martinez de $200.00, reasiento de $440.00 de Luis Torres Torres sin cambio de saldo y entregas de los días 2026-12-29 y 2026-12-30 según haya aplicado cada una); omitidas: ${saltadasVG.length}; cartera 3 queda con ${despuesVG.n} activos y ${dineroVG(despuesVG.s)} de saldo`
            : `no aplicado 2026-12-31: ninguna partida del ajuste combinado de la cartera 3 cumplió sus guardias (${saltadasVG.map((s) => s.split(' — ')[0]).join(', ')}); cartera 3 queda con ${despuesVG.n} activos y ${dineroVG(despuesVG.s)} de saldo`);
        console.log(`[fix-virginia-30dic] Aplicadas ${aplicadasVG.length} de 4; omitidas ${saltadasVG.length}. Cartera 3: ${despuesVG.n} activos, ${dineroVG(despuesVG.s)}.`);
      });
    } catch (e) {
      console.error('[fix-virginia-30dic] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        db.tx(() => {
          asentarVG('No aplicó el ajuste combinado de la cartera de Virginia contra su hoja del 2026-12-30',
            `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se registró ni se reasentó ningún pago ni se ajustó ningún movimiento y la cartera 3 sigue como estaba.`,
            `no aplicado 2026-12-31: error interno (${e && e.message}); transacción revertida`);
        });
      } catch (e2) {
        console.error('[fix-virginia-30dic] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// ============================================================
// FIX ÚNICO 2026-12-31 (fix_daniel_primerospagos_20261231):
// PRIMEROS PAGOS DEL 2026-12-30 DE LOS 9 CRÉDITOS NUEVOS DE LA
// CARTERA 2 (Daniel Ficachi).
//
// CONTEXTO: el cruce pago por pago de la hoja de Daniel del
// 2026-12-30 contra la app (hoja $14,746.00 en 45 pagos; app
// $12,766.00 en 36 pagos; diferencia $1,980.00 explicada peso a
// peso) dejó ver que los 9 créditos NUEVOS desembolsados el
// 2026-12-30 SÍ pagaron su primera cuota ese mismo día según la
// hoja, pero en la app esos créditos solo traen su desembolso,
// sin ese primer pago. Orden de Víctor (2026-12-31): «agrega los
// pagos de los que son su primer pago. de renan dejalo asi. y el
// de dulce tambien» — este ajuste registra SOLO esos 9 primeros
// pagos; lo de Renan Gregorio Sanchez (sus $440.00 del 2026-12-30
// asentados en la app como adelanto) y lo de Dulce Maria
// Santiago Francisco (la hoja la marca «No dio pago» y la app
// trae un pago suyo de $275.00 ese día) quedan EXACTAMENTE como
// están y NO se tocan en este ajuste.
//
// La caja del 2026-12-30 de la cartera 2 ya está CERRADA y
// «Editar pago» solo trabaja sobre el día de la caja abierta,
// así que los pagos entran por este ajuste guardado, idénticos a
// capturas reales de ese día (applied=1, metodo 'efectivo',
// desglose todo en efectivo, «saldo de antes» = el total del
// crédito, «cuotas de antes» 0 y el saldo del cliente ya
// actualizado). Como los pagos entran a un corte ya cerrado y ya
// entregado, la «Entrega de lo recolectado» de ese día se ajusta
// en el mismo ajuste por la suma de las partidas que SÍ apliquen
// (si aplican las 9: de $12,766.00 a $14,581.00, +$1,815.00),
// para que el corte siga en $0.
//
// LOS 9 CRÉDITOS (desembolsados el 2026-12-30 en la cartera 2,
// verificados en vivo el 2026-12-31; en la app traen saldo =
// total y CERO pagos aplicados; su primer pago de la hoja es
// exactamente una cuota):
//   Tania Jazmin Maciel Lara — monto $2,000.00, total $2,750.00,
//     cuota $110.00 → pago $110.00 → saldo $2,640.00
//   Martina Diaz Jimenez — monto $4,000.00, total $5,500.00,
//     cuota $220.00 → pago $220.00 → saldo $5,280.00
//   Teresa Itzuky Morales Bueno — monto $3,000.00, total
//     $4,125.00, cuota $165.00 → pago $165.00 → saldo $3,960.00
//   Guadalupe Yadira Gil Torres — monto $4,000.00, total
//     $5,500.00, cuota $220.00 → pago $220.00 → saldo $5,280.00
//   Blanca Lidia Lorenzana Marin — monto $4,000.00, total
//     $5,500.00, cuota $220.00 → pago $220.00 → saldo $5,280.00
//   Guadalupe Trejo Garcia — monto $3,000.00, total $4,125.00,
//     cuota $165.00 → pago $165.00 → saldo $3,960.00
//   Idalia Mendoza Dominguez — monto $4,000.00, total $5,500.00,
//     cuota $220.00 → pago $220.00 → saldo $5,280.00
//   Roselia Maria Montalvo Salazar — monto $5,000.00, total
//     $6,875.00, cuota $275.00 → pago $275.00 → saldo $6,600.00
//   Beatriz Rodriguez Rivera — monto $4,000.00, total $5,500.00,
//     cuota $220.00 → pago $220.00 → saldo $5,280.00
//
// GUARDIAS por cliente: el crédito se localiza por nombre
// (normalizado, con tolerancia ortográfica corta), cartera 2,
// ACTIVO (sin término), fecha de desembolso 2026-12-30 y monto
// otorgado exacto; debe haber EXACTAMENTE UNO. Su tipo debe ser
// Diario (si trae tipo asentado), su cuota EXACTA a la
// verificada y su saldo EXACTAMENTE el total del crédito, sin
// ningún pago aplicado ni registros de pago sin aplicar ni
// condonaciones sobre este crédito nuevo. Si el cliente trajera
// pago(s) con dinero POSTERIORES al 2026-12-30 (p. ej. uno del
// 2026-12-31 ya capturado), la partida SOLO aplica si su saldo
// cuadra peso a peso (saldo = total − pagos posteriores) y la
// cadena de «saldo de antes» de esos pagos se puede reparar de
// forma garantizada (cada pago posterior con «saldo de antes»
// asentado y continuo, que baja EXACTAMENTE el monto de este
// primer pago, recalculando también su «cuotas de antes» como
// en los arreglos anteriores); si no se puede garantizar, se
// OMITE ese cliente y se dice en el veredicto. La marca de
// ADELANTO que estos clientes puedan traer el 2026-12-31 NO es
// pago con dinero: no se cuenta como pago, no bloquea la
// partida y NO se toca. Cada partida corre con su propio
// SAVEPOINT: la que no cumpla se OMITE sola, con su causa exacta
// en la bitácora de la cartera 2, y las demás aplican. La
// partida de la entrega solo corre si aplicó al menos una
// partida de pago, exige exactamente UN egreso «Entrega de lo
// recolectado» del 2026-12-30 en la cartera 2 por exactamente
// $12,766.00 y lo deja en $12,766.00 más la suma aplicada (con
// las 9 partidas: $14,581.00). El veredicto completo (con los
// folios de los pagos creados y los saldos resultantes) queda
// en la bitácora de la cartera 2 en la misma transacción que el
// texto final de la marca, porque los logs de Render no son
// accesibles.
//
// EJECUCIÓN ÚNICA: este fix RECLAMA su marca en config con un
// INSERT OR IGNORE atómico y confirmado ANTES de hacer cualquier
// otra cosa: si la marca ya existe, el bloque no hace nada (ni
// la operación ni el veredicto se repiten). NO se abre ni se
// cierra ninguna caja, no se toca a ningún otro cliente ni
// cartera, ni otros movimientos o desembolsos, ni
// condonaciones, ni marcas de adelanto, ni lo de Renan Gregorio
// Sanchez ni lo de Dulce Maria Santiago Francisco. Corre UNA
// sola vez (marca en config). SW a v93.
{
  const MARCA_FIX_DP = 'fix_daniel_primerospagos_20261231';
  const reclamoDP = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_DP,
    'reclamado 2026-12-31: un arranque tomó este fix; el veredicto queda asentado en la bitácora de la cartera 2 y este fix no se reintenta solo');
  if (reclamoDP.changes === 1) {
    const PID_DP = 2;
    const DIA_DP = '2026-12-30';
    const DIA31_DP = '2026-12-31';
    const CASOS_DP = [
      { nombre: 'Tania Jazmin Maciel Lara', monto: 200000, total: 275000, cuota: 11000, pago: 11000, saldoFinal: 264000 },
      { nombre: 'Martina Diaz Jimenez', monto: 400000, total: 550000, cuota: 22000, pago: 22000, saldoFinal: 528000 },
      { nombre: 'Teresa Itzuky Morales Bueno', monto: 300000, total: 412500, cuota: 16500, pago: 16500, saldoFinal: 396000 },
      { nombre: 'Guadalupe Yadira Gil Torres', monto: 400000, total: 550000, cuota: 22000, pago: 22000, saldoFinal: 528000 },
      { nombre: 'Blanca Lidia Lorenzana Marin', monto: 400000, total: 550000, cuota: 22000, pago: 22000, saldoFinal: 528000 },
      { nombre: 'Guadalupe Trejo Garcia', monto: 300000, total: 412500, cuota: 16500, pago: 16500, saldoFinal: 396000 },
      { nombre: 'Idalia Mendoza Dominguez', monto: 400000, total: 550000, cuota: 22000, pago: 22000, saldoFinal: 528000 },
      { nombre: 'Roselia Maria Montalvo Salazar', monto: 500000, total: 687500, cuota: 27500, pago: 27500, saldoFinal: 660000 },
      { nombre: 'Beatriz Rodriguez Rivera', monto: 400000, total: 550000, cuota: 22000, pago: 22000, saldoFinal: 528000 },
    ];
    const ENTREGA_DP = { antes: 1276600, deltaCompleto: 181500, despuesCompleto: 1458100 };
    const victorDP = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidDP = victorDP ? victorDP.id : null;
    const dineroDP = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normDP = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distDP = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const nombreOkDP = (cli, nombre) => normDP(cli.name) === normDP(nombre) || distDP(normDP(cli.name), normDP(nombre)) <= 2;
    const asentarDP = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidDP, 'victor', PID_DP, null, accion, detalle);
      db.prepare('UPDATE config SET value = ? WHERE key = ?').run(marcaValor, MARCA_FIX_DP);
    };
    const asentarCliDP = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidDP, 'victor', PID_DP, cliId, accion, detalle);
    };
    const cadenaDP = (cliId, saldoFinal) => {
      const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cliId);
      const suma = rows.reduce((s, p) => s + p.amount_cents, 0);
      let corre = saldoFinal + suma;
      const esperado = new Map();
      for (const p of rows) { esperado.set(p.id, corre); corre -= p.amount_cents; }
      return { rows, esperado, cierra: corre };
    };
    try {
      const antesDP = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_DP);
      const cajaDP = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_DP);
      const aplicadasDP = [], saltadasDP = [];
      let sumaDP = 0, nPagosDP = 0;
      db.tx(() => {
        const insPagoDP = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, lat, lng, metodo, saldo_antes_cents, cuotas_antes, descripcion, efectivo_cents, transferencia_cents, user_id) VALUES (?, ?, ?, ?, 1, NULL, NULL, 'efectivo', ?, ?, NULL, ?, 0, ?)");
        // ============ Partidas 1-9: el primer pago de cada crédito nuevo ============
        for (const caso of CASOS_DP) {
          let razon = '';
          let cli = null;
          let posteriores = [];
          const cands = db.prepare('SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL AND fecha_desembolso = ? AND monto_otorgado_cents = ?').all(PID_DP, DIA_DP, caso.monto)
            .filter((c) => nombreOkDP(c, caso.nombre));
          if (cands.length === 0) razon = `no se encontró ningún crédito activo suyo en la cartera 2 con fecha de desembolso ${DIA_DP} y monto otorgado ${dineroDP(caso.monto)}: no es el caso verificado`;
          else if (cands.length > 1) razon = `hay ${cands.length} créditos activos que coinciden con su nombre, su fecha de desembolso ${DIA_DP} y su monto ${dineroDP(caso.monto)} (clientes ${cands.map((c) => c.id).join(', ')}): no se puede saber cuál es el verificado y no se toca`;
          else {
            cli = cands[0];
            if (!nombreOkDP(cli, caso.nombre)) razon = `el cliente ${cli.id} se llama «${cli.name}» y no «${caso.nombre}»: no es el caso verificado`;
            else if (cli.tipo_credito && cli.tipo_credito !== 'diario') razon = `su tipo de crédito es «${cli.tipo_credito}» y no Diario (el verificado): no es el caso verificado`;
            else if (cli.cuota_cents !== caso.cuota) razon = `su cuota es ${dineroDP(cli.cuota_cents)} y no ${dineroDP(caso.cuota)} (la verificada): no es el caso verificado`;
            else {
              const tot = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE client_id = ? AND applied = 1').get(cli.id);
              const totFilas = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ?').get(cli.id).n;
              const delDia = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key <= ?').get(cli.id, DIA_DP).n;
              if (delDia > 0) razon = `ya trae ${delDia} pago(s) aplicado(s) del ${DIA_DP} o de antes y el caso verificado es que su primer pago es justo el que falta: no se duplica`;
              else if (totFilas !== tot.n) razon = `trae ${totFilas - tot.n} registro(s) de pago sin aplicar y el caso verificado es que no trae ninguno: no se puede garantizar su cadena y no se toca`;
              else if (tot.n === 0) {
                if (cli.saldo_cents !== caso.total) razon = `su saldo vivo es ${dineroDP(cli.saldo_cents)} y no ${dineroDP(caso.total)} (su total verificado, sin ningún pago): algo cambió después de la verificación`;
              } else {
                // Trae pagos con dinero POSTERIORES al 2026-12-30: solo se
                // aplica si el saldo cuadra y la cadena se puede reparar
                // de forma garantizada (cada «saldo de antes» baja
                // EXACTAMENTE el monto de este primer pago).
                if (cli.saldo_cents !== caso.total - tot.s) razon = `trae ${tot.n} pago(s) posterior(es) al ${DIA_DP} por ${dineroDP(tot.s)} y su saldo vivo es ${dineroDP(cli.saldo_cents)}, cuando por su total ${dineroDP(caso.total)} correspondería ${dineroDP(caso.total - tot.s)}: no cuadra y no se puede garantizar su cadena`;
                else {
                  const rows = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(cli.id);
                  let corre = caso.total - caso.pago;
                  let mal = '';
                  for (const p of rows) {
                    if (p.saldo_antes_cents == null) { mal = `su pago posterior #${p.id} del ${p.day_key} no trae «saldo de antes» asentado: no se puede garantizar su cadena`; break; }
                    if (p.saldo_antes_cents - caso.pago !== corre) { mal = `su pago posterior #${p.id} del ${p.day_key} trae «saldo de antes» ${dineroDP(p.saldo_antes_cents)} y, con este primer pago asentado, correspondería ${dineroDP(corre + caso.pago)} antes de repararlo (su cadena no baja pareja): no se puede garantizar su cadena`; break; }
                    corre -= p.amount_cents;
                  }
                  if (!mal && corre !== cli.saldo_cents - caso.pago) mal = `su cadena de pagos posteriores no cierra contra su saldo: no se puede garantizar y no se toca`;
                  if (mal) razon = mal;
                  else posteriores = rows;
                }
              }
              if (!razon) {
                const nCond = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
                if (nCond > 0) razon = `trae ${nCond} condonación(es) asentada(s) sobre este crédito nuevo y el caso verificado es que no trae ninguna: no se toca`;
              }
            }
          }
          if (razon) {
            saltadasDP.push(`${caso.nombre} — ${razon}`);
            asentarCliDP(cli ? cli.id : null, 'No aplicó una partida del ajuste de primeros pagos de la cartera de Daniel (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): registrar el primer pago de ${dineroDP(caso.pago)} del ${DIA_DP} de ${caso.nombre} (crédito nuevo de ese día, monto ${dineroDP(caso.monto)}, total ${dineroDP(caso.total)}, cuota ${dineroDP(caso.cuota)}), que trae la hoja de Daniel y la app no trae (la app solo asentó su desembolso). No aplicado: ${razon}. No se registró ningún pago suyo y su saldo sigue como estaba.`);
            continue;
          }
          const spD = `sp_dp_${cli.id}`;
          db.exec(`SAVEPOINT ${spD}`);
          try {
            const infoPago = insPagoDP.run(cli.id, PID_DP, DIA_DP, caso.pago, caso.total, 0, caso.pago, uidDP);
            const pagoIdDP = Number(infoPago.lastInsertRowid);
            let reparados = 0;
            if (posteriores.length) {
              const updCad = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
              for (const p of posteriores) {
                const nuevoAntes = p.saldo_antes_cents - caso.pago;
                updCad.run(nuevoAntes, Math.round((nuevoAntes / caso.cuota) * 100) / 100, p.id);
                reparados++;
              }
            }
            const marcasQuitadas = db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(cli.id, DIA_DP).changes;
            const saldoNuevo = cli.saldo_cents - caso.pago;
            const cuotasFinal = Math.round((saldoNuevo / caso.cuota) * 100) / 100;
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(saldoNuevo, cuotasFinal, cli.id);
            // ---------- Reverificación ----------
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
            if (!cliN || cliN.saldo_cents !== saldoNuevo) throw new Error(`su saldo quedó en ${cliN ? dineroDP(cliN.saldo_cents) : '—'} y no en ${dineroDP(saldoNuevo)}`);
            const reg = db.prepare('SELECT * FROM payments WHERE id = ?').get(pagoIdDP);
            if (!reg || reg.client_id !== cli.id || reg.day_key !== DIA_DP || reg.amount_cents !== caso.pago || reg.applied !== 1 || reg.metodo !== 'efectivo') throw new Error(`el pago insertado (folio #${pagoIdDP}) no quedó registrado como debía`);
            if (reg.saldo_antes_cents !== caso.total) throw new Error(`el pago insertado trae «saldo de antes» ${dineroDP(reg.saldo_antes_cents)} y no ${dineroDP(caso.total)} (su total)`);
            if (Number(reg.cuotas_antes) !== 0) throw new Error(`el pago insertado trae «cuotas de antes» ${reg.cuotas_antes} y no 0 (es su primer pago)`);
            const verD = cadenaDP(cli.id, saldoNuevo);
            const rotoN = verD.rows.find((p) => p.saldo_antes_cents != null && p.saldo_antes_cents !== verD.esperado.get(p.id));
            if (rotoN) throw new Error(`su cadena recalculada no cierra (el pago #${rotoN.id} del ${rotoN.day_key} trae ${dineroDP(rotoN.saldo_antes_cents)} y correspondería ${dineroDP(verD.esperado.get(rotoN.id))})`);
            const nAdel31 = db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(cli.id, DIA31_DP).n;
            asentarCliDP(cli.id, 'Registró su primer pago contra la hoja del 2026-12-30',
              `Ajuste contra la hoja de Daniel del 2026-12-30 (orden de Víctor, 2026-12-31): se registró su primer pago de ${dineroDP(caso.pago)} de ese día, en efectivo (folio #${pagoIdDP}), que la hoja trae y la app no traía (la app solo traía su desembolso de ese día). Saldo: de ${dineroDP(cli.saldo_cents)} a ${dineroDP(saldoNuevo)}.${reparados ? ` Se reparó el «saldo de antes» de ${reparados} pago(s) posteriores suyos para que su cadena siga continua.` : ''}${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) de no pago de ese día, como hace la app al registrar un pago.` : ''}${nAdel31 ? ` Su marca de adelanto del ${DIA31_DP} NO se tocó (no es pago con dinero).` : ''} No se tocó ningún otro pago suyo.`);
            db.exec(`RELEASE ${spD}`);
            sumaDP += caso.pago;
            nPagosDP++;
            aplicadasDP.push(`${caso.nombre}: primer pago de ${dineroDP(caso.pago)} del ${DIA_DP} registrado (folio #${pagoIdDP}) → saldo ${dineroDP(saldoNuevo)}${reparados ? ` (cadena reparada en ${reparados} pago(s) posteriores)` : ''}`);
          } catch (eD) {
            db.exec(`ROLLBACK TO ${spD}`);
            db.exec(`RELEASE ${spD}`);
            const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eD && eD.message}`;
            saltadasDP.push(`${caso.nombre} — ${causa}`);
            asentarCliDP(cli.id, 'No aplicó una partida del ajuste de primeros pagos de la cartera de Daniel (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): registrar el primer pago de ${dineroDP(caso.pago)} del ${DIA_DP} de ${caso.nombre} que trae la hoja de Daniel y la app no trae. No aplicado: ${causa}. No se registró ningún pago suyo y su saldo sigue como estaba.`);
          }
        }
        // ============ Partida final: cuadre del 30/12 (entrega de lo recolectado) ============
        {
          const despuesE = ENTREGA_DP.antes + sumaDP;
          let razon = '';
          let movE = null;
          if (sumaDP <= 0) razon = 'ninguna partida de pago aplicó: ajustar la entrega descuadraría el corte y no se toca';
          else {
            const filas = db.prepare("SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? AND tipo = 'egreso' AND descripcion = 'Entrega de lo recolectado'").all(PID_DP, DIA_DP);
            if (filas.length !== 1) razon = `los egresos «Entrega de lo recolectado» del ${DIA_DP} en la cartera 2 son ${filas.length} y el caso verificado es exactamente uno: no se toca`;
            else if (filas[0].monto_cents !== ENTREGA_DP.antes) razon = `la entrega del ${DIA_DP} trae ${dineroDP(filas[0].monto_cents)} y no ${dineroDP(ENTREGA_DP.antes)} (la verificada): algo cambió después de la verificación`;
            else movE = filas[0];
          }
          if (razon) {
            saltadasDP.push(`Entrega de lo recolectado del ${DIA_DP} — ${razon}`);
            asentarCliDP(null, 'No aplicó una partida del ajuste de primeros pagos de la cartera de Daniel (hoja del 2026-12-30)',
              `Orden de Víctor (2026-12-31): con los ${dineroDP(sumaDP)} de primeros pagos que entran al ${DIA_DP} en este ajuste, la «Entrega de lo recolectado» de ese día de la cartera 2 pasa de ${dineroDP(ENTREGA_DP.antes)} a ${dineroDP(despuesE)} para que el corte siga en $0. No aplicado: ${razon}. La entrega sigue en ${dineroDP(ENTREGA_DP.antes)}.`);
          } else {
            const spE = 'sp_dp_entrega30';
            db.exec(`SAVEPOINT ${spE}`);
            try {
              db.prepare('UPDATE movimientos SET monto_cents = ? WHERE id = ?').run(despuesE, movE.id);
              const movN = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(movE.id);
              if (!movN || movN.monto_cents !== despuesE) throw new Error('la entrega no quedó con el monto nuevo');
              asentarCliDP(null, 'Ajustó la entrega de lo recolectado del 2026-12-30',
                `Ajuste contra la hoja de Daniel del 2026-12-30 (orden de Víctor, 2026-12-31): la «Entrega de lo recolectado» de ese día de la cartera 2 pasó de ${dineroDP(ENTREGA_DP.antes)} a ${dineroDP(despuesE)}, para que el corte del ${DIA_DP} siga cuadrando en $0 con los ${nPagosDP} primeros pagos de créditos nuevos asentados en este ajuste (${dineroDP(sumaDP)} en efectivo).`);
              db.exec(`RELEASE ${spE}`);
              aplicadasDP.push(`Entrega de lo recolectado del ${DIA_DP}: de ${dineroDP(ENTREGA_DP.antes)} a ${dineroDP(despuesE)} (+${dineroDP(sumaDP)}${sumaDP === ENTREGA_DP.deltaCompleto ? ', las 9 partidas' : `, solo ${nPagosDP} de las 9 partidas`}) (el corte sigue en $0)`);
            } catch (eE) {
              db.exec(`ROLLBACK TO ${spE}`);
              db.exec(`RELEASE ${spE}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eE && eE.message}`;
              saltadasDP.push(`Entrega de lo recolectado del ${DIA_DP} — ${causa}`);
              asentarCliDP(null, 'No aplicó una partida del ajuste de primeros pagos de la cartera de Daniel (hoja del 2026-12-30)',
                `Orden de Víctor (2026-12-31): la «Entrega de lo recolectado» del ${DIA_DP} de la cartera 2 pasa a ${dineroDP(despuesE)} para que el corte siga en $0. No aplicado: ${causa}. La entrega sigue en ${dineroDP(ENTREGA_DP.antes)}.`);
            }
          }
        }
        // ---------- Veredicto general ----------
        const despuesDP = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_DP);
        const detalleDP = [
          `Orden de Víctor (2026-12-31) sobre la cartera 2 (Daniel Ficachi), tras el cruce pago por pago de su hoja del 2026-12-30 contra la app (hoja $14,746.00 en 45 pagos; app $12,766.00 en 36 pagos; diferencia $1,980.00 explicada peso a peso): este ajuste registra el PRIMER pago del ${DIA_DP} de los 9 créditos nuevos desembolsados ese día, que la hoja trae y la app no trae (la app solo asentó sus desembolsos), y ajusta la «Entrega de lo recolectado» de ese día por la suma aplicada para que el corte siga en $0 (con las 9 partidas: a $14,581.00). Lo de Renan Gregorio Sanchez (asentado como adelanto) y lo de Dulce Maria Santiago Francisco quedan como están, por orden expresa de Víctor, y NO se tocaron.`,
          `Aplicadas (${aplicadasDP.length} de 10): ${aplicadasDP.length ? aplicadasDP.join(' · ') : 'ninguna'}.`,
          saltadasDP.length ? `Omitidas (${saltadasDP.length}): ${saltadasDP.join(' · ')}.` : 'Sin partidas omitidas.',
          `Recaudado que cambia en el Corte del ${DIA_DP} de la cartera 2: +${dineroDP(sumaDP)} (todo en efectivo, ${nPagosDP} pago(s) nuevo(s)).`,
          `Cartera 2 antes: ${antesDP.n} créditos activos, ${dineroDP(antesDP.s)} de saldo. Después: ${despuesDP.n} créditos activos, ${dineroDP(despuesDP.s)} de saldo (el saldo de la cartera baja exactamente la suma de los primeros pagos aplicados).`,
          `Caja de la cartera 2 al aplicar: ${cajaDP ? `abierta con día ${cajaDP.day_key}` : 'sin caja abierta'} (la del ${DIA_DP} ya estaba cerrada; no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni otros movimientos o desembolsos, ni condonaciones, ni marcas de adelanto.',
        ].join(' ');
        asentarDP(aplicadasDP.length ? 'Aplicó el ajuste de primeros pagos de la cartera de Daniel contra su hoja del 2026-12-30' : 'No aplicó el ajuste de primeros pagos de la cartera de Daniel contra su hoja del 2026-12-30',
          detalleDP,
          aplicadasDP.length
            ? `aplicado 2026-12-31: ${aplicadasDP.length} de 10 partidas del ajuste de primeros pagos de la cartera 2 contra la hoja del 2026-12-30 (${nPagosDP} primer(os) pago(s) por ${dineroDP(sumaDP)} y la entrega de ese día según haya aplicado); omitidas: ${saltadasDP.length}; cartera 2 queda con ${despuesDP.n} activos y ${dineroDP(despuesDP.s)} de saldo`
            : `no aplicado 2026-12-31: ninguna partida del ajuste de primeros pagos de la cartera 2 cumplió sus guardias (${saltadasDP.map((s) => s.split(' — ')[0]).join(', ')}); cartera 2 queda con ${despuesDP.n} activos y ${dineroDP(despuesDP.s)} de saldo`);
        console.log(`[fix-daniel-primerospagos] Aplicadas ${aplicadasDP.length} de 10; omitidas ${saltadasDP.length}. Cartera 2: ${despuesDP.n} activos, ${dineroDP(despuesDP.s)}.`);
      });
    } catch (e) {
      console.error('[fix-daniel-primerospagos] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        db.tx(() => {
          asentarDP('No aplicó el ajuste de primeros pagos de la cartera de Daniel contra su hoja del 2026-12-30',
            `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se registró ningún pago ni se ajustó ningún movimiento y la cartera 2 sigue como estaba.`,
            `no aplicado 2026-12-31: error interno (${e && e.message}); transacción revertida`);
        });
      } catch (e2) {
        console.error('[fix-daniel-primerospagos] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// ============================================================
// FIX ÚNICO 2026-12-31 (fix_nathanael_30dic_20261231):
// AJUSTE DEL 2026-12-30 DE LA CARTERA 4 (Nathanael Candelario
// Martinez) A SU HOJA DE EXCEL.
//
// CONTEXTO: el cruce pago por pago de la hoja de Nathanael del
// 2026-12-30 contra la app (hoja $16,894.00 en 40 pagos y 6
// «No dio pago»; app $15,786.00 en 35 pagos y 1 «No dio pago»;
// diferencia $1,108.00 explicada peso a peso) dejó 19 partidas
// por asentar y 2 pagos de la app que NO vienen en la hoja.
// Orden de Víctor (2026-12-31): «Ajústalo a la hoja: agrega los
// 7 pagos, corrige los 6 montos y marca los 6 "No dio pago" (los
// 2 de más en la app se quedan)». Este ajuste hace EXACTAMENTE
// eso y nada más:
//   A) 7 PAGOS NUEVOS del 2026-12-30, en efectivo, que la hoja
//      trae y la app no trae (suman $1,788.00): Gabriel Antonio
//      Antonio $660.00 · Miguel Angel Gonzalez Rodriguez $220.00
//      (su crédito NUEVO, desembolsado el 2026-12-30 por
//      $4,000.00; la condonación de $220.00 de ese día es de su
//      crédito ANTERIOR, otro registro, y NO se toca) · Maria
//      Isabel Cinta Santiago $220.00 (crédito nuevo del
//      2026-12-30, $4,000.00) · Victoria Jimenez Cruz $220.00 ·
//      Petrona Lazaro Mateo $193.00 (crédito nuevo del
//      2026-12-30, $3,500.00; en la app trae marca de «No dio
//      pago» ese día: se quita y entra su pago, como hace la app
//      al registrar) · Francisca Hernandez Fernandez $165.00 ·
//      Mayra Torres Ramirez $110.00 (crédito nuevo del
//      2026-12-30, $2,000.00).
//   B) 6 PAGOS del 2026-12-30 cuyo MONTO se corrige al de la
//      hoja (la app trae $310.00 menos en ellos): Maria del
//      Carmen Avelino Florentino $165.00 → $330.00 · Angel
//      Espinoza Lopez $110.00 → $220.00 · Alicia del Carmen
//      Hernandez de la Cruz $165.00 → $193.00 (su crédito nuevo
//      del 2026-12-30, $3,500.00) · Himelda Antonio Martinez
//      $495.00 → $500.00 · Cynthia Paola Sanchez Cruz $495.00 →
//      $496.00 · Jorge Alberto Pacheco Bautista $385.00 →
//      $386.00.
//   C) 6 MARCAS «No dio pago» del 2026-12-30 que la hoja trae y
//      en la app están solo como «sin registrar»: Maria de
//      Rosario Jimenez Gomez · Eufemia Molina Cadena · Maria
//      Martinez Hernandez · Maria Veronica Antonio · Rigoberto
//      Bautista Lara · Cristina Antonio Hernandez.
//   NO SE TOCAN, por orden expresa de Víctor: los pagos de
//   Alejandra Juarez Hernandez ($550.00) y Maria Elena
//   Velazquez Ramirez ($440.00) del 2026-12-30, que están en la
//   app y no vienen en la hoja; se quedan exactamente como
//   están.
// La caja del 2026-12-30 de la cartera 4 ya está CERRADA y
// «Editar pago» solo trabaja sobre el día de la caja abierta,
// así que los asientos entran por este ajuste guardado,
// idénticos a capturas reales de ese día (applied=1, metodo
// 'efectivo', desglose todo en efectivo en los pagos nuevos, con
// su «saldo de antes» y «cuotas de antes», y el saldo del
// cliente ya actualizado). Si un cliente trae pago(s) con dinero
// POSTERIORES al 2026-12-30, la cadena de «saldo de antes» de
// esos pagos se repara bajando EXACTAMENTE el monto asentado (y
// recalculando su «cuotas de antes» como en los arreglos
// anteriores); si la cadena no se puede garantizar, la partida
// se OMITE y se dice en el veredicto. Como los asientos mueven
// el recaudado de un corte ya cerrado y ya entregado, la
// «Entrega de lo recolectado» de ese día se ajusta en el mismo
// ajuste por la suma de lo que SÍ aplique (si aplica todo: de
// $15,786.00 a $17,884.00, +$2,098.00), para que el corte siga
// en $0. Si todo aplica, el Corte del 2026-12-30 de la cartera 4
// queda en $17,884.00 recaudados, 42 pagos y 6 «No dio pago»
// (la marca de Petrona sale porque entra su pago, y entran las
// 6 marcas del inciso C).
//
// GUARDIAS: cada cliente se localiza por nombre (normalizado,
// con tolerancia ortográfica corta) en la cartera 4; los
// créditos nuevos se localizan además por su fecha de
// desembolso 2026-12-30 y su monto otorgado exactos, exigiendo
// EXACTAMENTE UNO, activo, Diario, con su cuota y su total
// exactos (total = monto × 1.375, 25 pagos). En A se exige que
// el cliente NO traiga pago aplicado el 2026-12-30 (no se
// duplica), ni marca de adelanto ese día, ni condonaciones
// posteriores a ese día (en los créditos nuevos, ninguna
// condonación sobre ese registro), que su saldo alcance para el
// pago y que la cadena del tramo afectado sea continua y
// reparable. En B se exige exactamente UN pago aplicado del
// 2026-12-30 por el monto actual exacto, con «saldo de antes»
// asentado, desglose en un solo método (si es mixto no se puede
// saber el reparto de la hoja y se omite), cadena continua y
// saldo consistente con ese pago. En C se exige sin pago
// aplicado ese día, sin marca de no pago ya puesta y sin marca
// de adelanto ese día (la app no permite marcar «No dio pago» a
// quien está cubierto por adelanto). La partida de la entrega
// solo corre si aplicó al menos una partida de dinero, exige
// exactamente UN egreso «Entrega de lo recolectado» del
// 2026-12-30 en la cartera 4 por exactamente $15,786.00 y lo
// deja en $15,786.00 más la suma aplicada. Cada partida corre
// con su propio SAVEPOINT: la que no cumpla se OMITE sola, con
// su causa exacta en la bitácora de la cartera 4, y las demás
// aplican. El veredicto completo (con los folios de los pagos
// creados y los saldos resultantes) queda en la bitácora de la
// cartera 4 en la misma transacción que el texto final de la
// marca, porque los logs de Render no son accesibles.
//
// EJECUCIÓN ÚNICA: este fix RECLAMA su marca en config con un
// INSERT OR IGNORE atómico y confirmado ANTES de hacer cualquier
// otra cosa: si la marca ya existe, el bloque no hace nada (ni
// la operación ni el veredicto se repiten). NO se abre ni se
// cierra ninguna caja, no se toca a ningún otro cliente ni
// cartera, ni otros movimientos o desembolsos, ni
// condonaciones, ni marcas de adelanto, ni los pagos de
// Alejandra Juarez Hernandez ni de Maria Elena Velazquez
// Ramirez. Corre UNA sola vez (marca en config). SW a v94.
{
  const MARCA_FIX_NT = 'fix_nathanael_30dic_20261231';
  const reclamoNT = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_NT,
    'reclamado 2026-12-31: un arranque tomó este fix; el veredicto queda asentado en la bitácora de la cartera 4 y este fix no se reintenta solo');
  if (reclamoNT.changes === 1) {
    const PID_NT = 4;
    const DIA_NT = '2026-12-30';
    const DIA31_NT = '2026-12-31';
    // A: pagos nuevos. nuevo = datos del crédito nuevo de ese día
    // (monto otorgado, total y cuota exactos) cuando el pago va
    // sobre el crédito desembolsado el 2026-12-30.
    const CASOS_A_NT = [
      { nombre: 'Gabriel Antonio Antonio', pago: 66000, nuevo: null },
      { nombre: 'Miguel Angel Gonzalez Rodriguez', pago: 22000, nuevo: { monto: 400000, total: 550000, cuota: 22000 } },
      { nombre: 'Maria Isabel Cinta Santiago', pago: 22000, nuevo: { monto: 400000, total: 550000, cuota: 22000 } },
      { nombre: 'Victoria Jimenez Cruz', pago: 22000, nuevo: null },
      { nombre: 'Petrona Lazaro Mateo', pago: 19300, nuevo: { monto: 350000, total: 481250, cuota: 19250 } },
      { nombre: 'Francisca Hernandez Fernandez', pago: 16500, nuevo: null },
      { nombre: 'Mayra Torres Ramirez', pago: 11000, nuevo: { monto: 200000, total: 275000, cuota: 11000 } },
    ];
    // B: correcciones de monto de pagos ya aplicados del día.
    const CASOS_B_NT = [
      { nombre: 'Maria del Carmen Avelino Florentino', antes: 16500, despues: 33000, nuevo: null },
      { nombre: 'Angel Espinoza Lopez', antes: 11000, despues: 22000, nuevo: null },
      { nombre: 'Alicia del Carmen Hernandez de la Cruz', antes: 16500, despues: 19300, nuevo: { monto: 350000 } },
      { nombre: 'Himelda Antonio Martinez', antes: 49500, despues: 50000, nuevo: null },
      { nombre: 'Cynthia Paola Sanchez Cruz', antes: 49500, despues: 49600, nuevo: null },
      { nombre: 'Jorge Alberto Pacheco Bautista', antes: 38500, despues: 38600, nuevo: null },
    ];
    // C: marcas «No dio pago» del día.
    const CASOS_C_NT = [
      'Maria de Rosario Jimenez Gomez',
      'Eufemia Molina Cadena',
      'Maria Martinez Hernandez',
      'Maria Veronica Antonio',
      'Rigoberto Bautista Lara',
      'Cristina Antonio Hernandez',
    ];
    const ENTREGA_NT = { antes: 1578600, deltaCompleto: 209800, despuesCompleto: 1788400 };
    const TOTAL_PARTIDAS_NT = CASOS_A_NT.length + CASOS_B_NT.length + CASOS_C_NT.length + 1;
    const victorNT = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidNT = victorNT ? victorNT.id : null;
    const dineroNT = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normNT = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distNT = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    // Localiza los registros de la cartera 4 con ese nombre: primero
    // coincidencia exacta normalizada; si no hay, tolerancia corta.
    const localizarNT = (nombre) => {
      const todos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_NT);
      const exactos = todos.filter((c) => normNT(c.name) === normNT(nombre));
      if (exactos.length) return exactos;
      return todos.filter((c) => distNT(normNT(c.name), normNT(nombre)) <= 2);
    };
    const asentarNT = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidNT, 'victor', PID_NT, null, accion, detalle);
      db.prepare('UPDATE config SET value = ? WHERE key = ?').run(marcaValor, MARCA_FIX_NT);
    };
    const asentarCliNT = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidNT, 'victor', PID_NT, cliId, accion, detalle);
    };
    // Pagos aplicados POSTERIORES al día del ajuste, en orden de cadena.
    const posterioresNT = (cliId) => db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents, cuotas_antes FROM payments WHERE client_id = ? AND applied = 1 AND day_key > ? ORDER BY day_key, id').all(cliId, DIA_NT);
    // Simula el tramo de cadena que baja «delta» a partir de un ancla
    // (saldoAntesAncla, montoAncla): devuelve '' si el tramo es
    // continuo y cierra en saldoFinal, o la causa si no se puede
    // garantizar. «posts» trae los saldo_antes YA ajustados o por
    // ajustar según «deltaSim» (lo que se restará a cada uno).
    const tramoNT = (saldoAntesAncla, montoAncla, posts, deltaSim, saldoFinal) => {
      let corre = saldoAntesAncla - montoAncla;
      for (const p of posts) {
        if (p.saldo_antes_cents == null) return `su pago posterior #${p.id} del ${p.day_key} no trae «saldo de antes» asentado: no se puede garantizar su cadena`;
        if (p.saldo_antes_cents - deltaSim !== corre) return `su pago posterior #${p.id} del ${p.day_key} trae «saldo de antes» ${dineroNT(p.saldo_antes_cents)} y, con este asiento, correspondería ${dineroNT(corre + deltaSim)} antes de repararlo (su cadena no baja pareja): no se puede garantizar su cadena`;
        corre -= p.amount_cents;
      }
      if (corre !== saldoFinal) return `su cadena no cierra contra su saldo (cerraría en ${dineroNT(corre)} y su saldo es ${dineroNT(saldoFinal)}): no se puede garantizar y no se toca`;
      return '';
    };
    try {
      const antesNT = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_NT);
      const cajaNT = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_NT);
      const aplicadasNT = [], saltadasNT = [];
      let sumaANT = 0, sumaDeltaBNT = 0, nPagosNuevosNT = 0, nMontosNT = 0, nMarcasNT = 0;
      db.tx(() => {
        const insPagoNT = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, lat, lng, metodo, saldo_antes_cents, cuotas_antes, descripcion, efectivo_cents, transferencia_cents, user_id) VALUES (?, ?, ?, ?, 1, NULL, NULL, 'efectivo', ?, ?, NULL, ?, 0, ?)");
        // ============ A: los 7 pagos nuevos del 2026-12-30 ============
        for (const caso of CASOS_A_NT) {
          let razon = '';
          let cli = null;
          let posts = [];
          const pool = localizarNT(caso.nombre);
          if (caso.nuevo) {
            const cand = pool.filter((c) => c.fecha_desembolso === DIA_NT && c.monto_otorgado_cents === caso.nuevo.monto);
            if (cand.length === 0) razon = `no se encontró ningún crédito suyo en la cartera 4 con fecha de desembolso ${DIA_NT} y monto otorgado ${dineroNT(caso.nuevo.monto)}: no es el caso verificado`;
            else if (cand.length > 1) razon = `hay ${cand.length} créditos suyos que coinciden con su nombre, su fecha de desembolso ${DIA_NT} y su monto ${dineroNT(caso.nuevo.monto)} (clientes ${cand.map((c) => c.id).join(', ')}): no se puede saber cuál es el verificado y no se toca`;
            else {
              cli = cand[0];
              if (cli.termino_day_key) razon = `su crédito nuevo del ${DIA_NT} ya terminó (el ${cli.termino_day_key}) y no se toca`;
              else if (cli.tipo_credito && cli.tipo_credito !== 'diario') razon = `su tipo de crédito es «${cli.tipo_credito}» y no Diario (el verificado): no es el caso verificado`;
              else if (cli.cuota_cents !== caso.nuevo.cuota) razon = `su cuota es ${dineroNT(cli.cuota_cents)} y no ${dineroNT(caso.nuevo.cuota)} (la verificada): no es el caso verificado`;
            }
          } else {
            const activos = pool.filter((c) => !c.termino_day_key);
            if (pool.length === 0) razon = `no se encontró ningún cliente con su nombre en la cartera 4: no es el caso verificado`;
            else if (activos.length === 0) razon = `su crédito en la cartera 4 ya terminó (el ${pool[0].termino_day_key}) y no se toca`;
            else if (activos.length > 1) razon = `hay ${activos.length} créditos activos suyos en la cartera 4 (clientes ${activos.map((c) => c.id).join(', ')}): no se puede saber cuál es el de la hoja y no se toca`;
            else cli = activos[0];
          }
          if (cli && !razon) {
            const delDia = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, DIA_NT).n;
            if (delDia > 0) razon = `ya trae ${delDia} pago(s) aplicado(s) el ${DIA_NT}: no se duplica`;
            else {
              const adelDia = db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(cli.id, DIA_NT).n;
              if (adelDia > 0) razon = `trae marca de adelanto el ${DIA_NT} y el caso verificado es un pago con dinero de ese día: no se toca`;
              else {
                const nCond = caso.nuevo
                  ? db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n
                  : db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ? AND day_key > ?').get(cli.id, DIA_NT).n;
                if (nCond > 0) razon = caso.nuevo
                  ? `trae ${nCond} condonación(es) asentada(s) sobre este crédito nuevo y el caso verificado es que no trae ninguna: no se toca`
                  : `trae ${nCond} condonación(es) posterior(es) al ${DIA_NT} y su «saldo de antes» de ese día ya no se puede reconstruir solo con pagos: no se puede garantizar su cadena`;
                else if (cli.saldo_cents < caso.pago) razon = `su saldo vivo es ${dineroNT(cli.saldo_cents)} y el pago de la hoja es ${dineroNT(caso.pago)}: asentarlo lo dejaría en negativo y no se toca`;
                else {
                  if (caso.nuevo) {
                    const totFilas = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ?').get(cli.id).n;
                    const totApl = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1').get(cli.id).n;
                    if (totFilas !== totApl) razon = `trae ${totFilas - totApl} registro(s) de pago sin aplicar y el caso verificado es que no trae ninguno: no se puede garantizar su cadena y no se toca`;
                  }
                  if (!razon) {
                    posts = posterioresNT(cli.id);
                    const sumaPosts = posts.reduce((s, p) => s + p.amount_cents, 0);
                    const saldoAntesNuevo = cli.saldo_cents + sumaPosts;
                    if (caso.nuevo && saldoAntesNuevo !== caso.nuevo.total) razon = `su saldo más sus pagos posteriores suma ${dineroNT(saldoAntesNuevo)} y no ${dineroNT(caso.nuevo.total)} (su total verificado): algo cambió después de la verificación`;
                    else {
                      const mal = tramoNT(saldoAntesNuevo, caso.pago, posts, caso.pago, cli.saldo_cents - caso.pago);
                      if (mal) razon = mal;
                      else caso._saldoAntesNuevo = saldoAntesNuevo;
                    }
                  }
                }
              }
            }
          }
          if (razon) {
            saltadasNT.push(`${caso.nombre} (pago nuevo) — ${razon}`);
            asentarCliNT(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
              `Orden de Víctor (2026-12-31): registrar el pago de ${dineroNT(caso.pago)} del ${DIA_NT} de ${caso.nombre} que trae la hoja de Nathanael y la app no trae. No aplicado: ${razon}. No se registró ningún pago suyo y su saldo sigue como estaba.`);
            continue;
          }
          const spA = `sp_nt_a_${cli.id}`;
          db.exec(`SAVEPOINT ${spA}`);
          try {
            const saldoAntesNuevo = caso._saldoAntesNuevo;
            const cuotasAntesNuevo = Math.round((saldoAntesNuevo / cli.cuota_cents) * 100) / 100;
            const infoPago = insPagoNT.run(cli.id, PID_NT, DIA_NT, caso.pago, saldoAntesNuevo, cuotasAntesNuevo, caso.pago, uidNT);
            const pagoIdNT = Number(infoPago.lastInsertRowid);
            let reparados = 0;
            if (posts.length) {
              const updCad = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
              for (const p of posts) {
                const nuevoAntes = p.saldo_antes_cents - caso.pago;
                updCad.run(nuevoAntes, Math.round((nuevoAntes / cli.cuota_cents) * 100) / 100, p.id);
                reparados++;
              }
            }
            const marcasQuitadas = db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(cli.id, DIA_NT).changes;
            const saldoNuevo = cli.saldo_cents - caso.pago;
            const cuotasFinal = saldoNuevo === 0 ? 0 : Math.round((saldoNuevo / cli.cuota_cents) * 100) / 100;
            if (saldoNuevo === 0) {
              const diaTermino = posts.length ? posts[posts.length - 1].day_key : DIA_NT;
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ? WHERE id = ?').run(saldoNuevo, cuotasFinal, diaTermino, cli.id);
            } else {
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(saldoNuevo, cuotasFinal, cli.id);
            }
            // ---------- Reverificación ----------
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
            if (!cliN || cliN.saldo_cents !== saldoNuevo) throw new Error(`su saldo quedó en ${cliN ? dineroNT(cliN.saldo_cents) : '—'} y no en ${dineroNT(saldoNuevo)}`);
            const reg = db.prepare('SELECT * FROM payments WHERE id = ?').get(pagoIdNT);
            if (!reg || reg.client_id !== cli.id || reg.day_key !== DIA_NT || reg.amount_cents !== caso.pago || reg.applied !== 1 || reg.metodo !== 'efectivo') throw new Error(`el pago insertado (folio #${pagoIdNT}) no quedó registrado como debía`);
            if (reg.saldo_antes_cents !== saldoAntesNuevo) throw new Error(`el pago insertado trae «saldo de antes» ${dineroNT(reg.saldo_antes_cents)} y no ${dineroNT(saldoAntesNuevo)}`);
            const postsN = posterioresNT(cli.id);
            const malN = tramoNT(reg.saldo_antes_cents, reg.amount_cents, postsN, 0, saldoNuevo);
            if (malN) throw new Error(`su cadena recalculada no cierra: ${malN}`);
            const quedanMarcas = db.prepare('SELECT COUNT(*) AS n FROM no_payments WHERE client_id = ? AND day_key = ?').get(cli.id, DIA_NT).n;
            if (quedanMarcas !== 0) throw new Error(`aún quedan ${quedanMarcas} marca(s) de no pago suyas del ${DIA_NT}`);
            const nAdel31 = db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(cli.id, DIA31_NT).n;
            asentarCliNT(cli.id, 'Registró el pago faltante contra la hoja del 2026-12-30',
              `Ajuste contra la hoja de Nathanael del 2026-12-30 (orden de Víctor, 2026-12-31): se registró su pago de ${dineroNT(caso.pago)} de ese día, en efectivo (folio #${pagoIdNT}), que la hoja trae y la app no traía. Saldo: de ${dineroNT(cli.saldo_cents)} a ${dineroNT(saldoNuevo)}.${reparados ? ` Se reparó el «saldo de antes» de ${reparados} pago(s) posteriores suyos para que su cadena siga continua.` : ''}${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) de no pago de ese día, como hace la app al registrar un pago.` : ''}${nAdel31 ? ` Su marca de adelanto del ${DIA31_NT} NO se tocó (no es pago con dinero).` : ''} No se tocó ningún otro pago suyo.`);
            db.exec(`RELEASE ${spA}`);
            sumaANT += caso.pago;
            nPagosNuevosNT++;
            aplicadasNT.push(`${caso.nombre}: pago de ${dineroNT(caso.pago)} del ${DIA_NT} registrado (folio #${pagoIdNT}) → saldo ${dineroNT(saldoNuevo)}${reparados ? ` (cadena reparada en ${reparados} pago(s) posteriores)` : ''}`);
          } catch (eA) {
            db.exec(`ROLLBACK TO ${spA}`);
            db.exec(`RELEASE ${spA}`);
            const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eA && eA.message}`;
            saltadasNT.push(`${caso.nombre} (pago nuevo) — ${causa}`);
            asentarCliNT(cli.id, 'No aplicó una partida del ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
              `Orden de Víctor (2026-12-31): registrar el pago de ${dineroNT(caso.pago)} del ${DIA_NT} de ${caso.nombre} que trae la hoja de Nathanael y la app no trae. No aplicado: ${causa}. No se registró ningún pago suyo y su saldo sigue como estaba.`);
          }
        }
        // ============ B: las 6 correcciones de monto del 2026-12-30 ============
        for (const caso of CASOS_B_NT) {
          const delta = caso.despues - caso.antes;
          let razon = '';
          let cli = null;
          let pago = null;
          let posts = [];
          let nuevoEf = null, nuevoTr = null;
          const pool = localizarNT(caso.nombre);
          const poolB = caso.nuevo ? pool.filter((c) => c.fecha_desembolso === DIA_NT && c.monto_otorgado_cents === caso.nuevo.monto) : pool;
          if (caso.nuevo && poolB.length === 0) razon = `no se encontró ningún crédito suyo en la cartera 4 con fecha de desembolso ${DIA_NT} y monto otorgado ${dineroNT(caso.nuevo.monto)}: no es el caso verificado`;
          else {
            const hallados = [];
            for (const c of poolB) {
              const ps = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ?').all(c.id, DIA_NT, caso.antes);
              for (const p of ps) hallados.push({ cli: c, pago: p });
            }
            if (hallados.length === 0) razon = `no se encontró ningún pago suyo aplicado del ${DIA_NT} por ${dineroNT(caso.antes)} (el monto verificado en la app): algo cambió después de la verificación`;
            else if (hallados.length > 1) razon = `hay ${hallados.length} pagos suyos aplicados del ${DIA_NT} por ${dineroNT(caso.antes)}: no se puede saber cuál es el verificado y no se toca`;
            else { cli = hallados[0].cli; pago = hallados[0].pago; }
          }
          if (cli && !razon) {
            if (pago.saldo_antes_cents == null) razon = `su pago del ${DIA_NT} por ${dineroNT(caso.antes)} no trae «saldo de antes» asentado (es del historial): no se puede garantizar su cadena y no se toca`;
            else {
              const nCondPost = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ? AND day_key > ?').get(cli.id, DIA_NT).n;
              if (nCondPost > 0) razon = `trae ${nCondPost} condonación(es) posterior(es) al ${DIA_NT} y su cadena ya no se puede reconstruir solo con pagos: no se toca`;
              else {
                const condMismoDia = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ? AND day_key = ? AND created_at >= ?').get(cli.id, DIA_NT, pago.created_at).n;
                if (condMismoDia > 0) razon = `trae una condonación del ${DIA_NT} registrada después de este pago: como en la app, primero se resuelve esa condonación y no se toca el pago`;
                else {
                  posts = posterioresNT(cli.id);
                  const sumaPosts = posts.reduce((s, p) => s + p.amount_cents, 0);
                  if (pago.saldo_antes_cents - caso.antes - sumaPosts !== cli.saldo_cents) razon = `su saldo vivo es ${dineroNT(cli.saldo_cents)} y por su pago del ${DIA_NT} (saldo de antes ${dineroNT(pago.saldo_antes_cents)}, monto ${dineroNT(caso.antes)}) y sus ${posts.length} pago(s) posteriores correspondería ${dineroNT(pago.saldo_antes_cents - caso.antes - sumaPosts)}: algo cambió después de la verificación`;
                  else if (cli.saldo_cents < delta) razon = `su saldo vivo es ${dineroNT(cli.saldo_cents)} y la corrección es de +${dineroNT(delta)}: aplicarla lo dejaría en negativo y no se toca`;
                  else {
                    const ef = pago.efectivo_cents, tr = pago.transferencia_cents;
                    if (ef == null && tr == null) {
                      if (pago.metodo === 'transferencia') { nuevoEf = 0; nuevoTr = caso.despues; }
                      else { nuevoEf = caso.despues; nuevoTr = 0; }
                    } else if (Number(ef) === caso.antes && Number(tr) === 0) { nuevoEf = caso.despues; nuevoTr = 0; }
                    else if (Number(tr) === caso.antes && Number(ef) === 0) { nuevoEf = 0; nuevoTr = caso.despues; }
                    else razon = `su pago del ${DIA_NT} es mixto (efectivo ${dineroNT(ef || 0)}, transferencia ${dineroNT(tr || 0)}) y la hoja no dice el reparto de la corrección: no se toca`;
                    if (!razon) {
                      const mal = tramoNT(pago.saldo_antes_cents, caso.despues, posts, delta, cli.saldo_cents - delta);
                      if (mal) razon = mal;
                    }
                  }
                }
              }
            }
          }
          if (razon) {
            saltadasNT.push(`${caso.nombre} (corrección de monto) — ${razon}`);
            asentarCliNT(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
              `Orden de Víctor (2026-12-31): corregir el pago del ${DIA_NT} de ${caso.nombre} de ${dineroNT(caso.antes)} (lo que trae la app) a ${dineroNT(caso.despues)} (lo que trae la hoja de Nathanael). No aplicado: ${razon}. Su pago sigue en ${dineroNT(caso.antes)} y su saldo como estaba.`);
            continue;
          }
          const spB = `sp_nt_b_${pago.id}`;
          db.exec(`SAVEPOINT ${spB}`);
          try {
            const nuevoMetodo = nuevoEf > 0 && nuevoTr > 0 ? pago.metodo : (nuevoTr > 0 ? 'transferencia' : 'efectivo');
            db.prepare('UPDATE payments SET amount_cents = ?, efectivo_cents = ?, transferencia_cents = ?, metodo = ? WHERE id = ?')
              .run(caso.despues, nuevoEf, nuevoTr, nuevoMetodo, pago.id);
            let reparados = 0;
            if (posts.length) {
              const updCad = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
              for (const p of posts) {
                const nuevoAntes = p.saldo_antes_cents - delta;
                updCad.run(nuevoAntes, Math.round((nuevoAntes / cli.cuota_cents) * 100) / 100, p.id);
                reparados++;
              }
            }
            const saldoNuevo = cli.saldo_cents - delta;
            const cuotasFinal = saldoNuevo === 0 ? 0 : Math.round((saldoNuevo / cli.cuota_cents) * 100) / 100;
            if (saldoNuevo === 0) {
              const diaTermino = posts.length ? posts[posts.length - 1].day_key : DIA_NT;
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ? WHERE id = ?').run(saldoNuevo, cuotasFinal, diaTermino, cli.id);
            } else {
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(saldoNuevo, cuotasFinal, cli.id);
            }
            // ---------- Reverificación ----------
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
            if (!cliN || cliN.saldo_cents !== saldoNuevo) throw new Error(`su saldo quedó en ${cliN ? dineroNT(cliN.saldo_cents) : '—'} y no en ${dineroNT(saldoNuevo)}`);
            const reg = db.prepare('SELECT * FROM payments WHERE id = ?').get(pago.id);
            if (!reg || reg.amount_cents !== caso.despues || reg.day_key !== DIA_NT || reg.applied !== 1) throw new Error(`su pago del ${DIA_NT} no quedó en ${dineroNT(caso.despues)}`);
            if (reg.saldo_antes_cents !== pago.saldo_antes_cents) throw new Error(`su pago del ${DIA_NT} cambió su «saldo de antes» a ${dineroNT(reg.saldo_antes_cents)} y debía quedarse en ${dineroNT(pago.saldo_antes_cents)}`);
            if (Number(reg.efectivo_cents) !== nuevoEf || Number(reg.transferencia_cents) !== nuevoTr) throw new Error(`el desglose de su pago del ${DIA_NT} no quedó como debía (efectivo ${dineroNT(reg.efectivo_cents)}, transferencia ${dineroNT(reg.transferencia_cents)})`);
            const postsN = posterioresNT(cli.id);
            const malN = tramoNT(reg.saldo_antes_cents, reg.amount_cents, postsN, 0, saldoNuevo);
            if (malN) throw new Error(`su cadena recalculada no cierra: ${malN}`);
            asentarCliNT(cli.id, 'Corrigió el monto de su pago del 2026-12-30 contra la hoja',
              `Ajuste contra la hoja de Nathanael del 2026-12-30 (orden de Víctor, 2026-12-31): su pago de ese día era de ${dineroNT(caso.antes)} en la app y la hoja trae ${dineroNT(caso.despues)}; quedó corregido a ${dineroNT(caso.despues)}. Saldo: de ${dineroNT(cli.saldo_cents)} a ${dineroNT(saldoNuevo)}.${reparados ? ` Se reparó el «saldo de antes» de ${reparados} pago(s) posteriores suyos para que su cadena siga continua.` : ''} No se tocó ningún otro pago suyo.`);
            db.exec(`RELEASE ${spB}`);
            sumaDeltaBNT += delta;
            nMontosNT++;
            aplicadasNT.push(`${caso.nombre}: pago del ${DIA_NT} corregido de ${dineroNT(caso.antes)} a ${dineroNT(caso.despues)} → saldo ${dineroNT(saldoNuevo)}${reparados ? ` (cadena reparada en ${reparados} pago(s) posteriores)` : ''}`);
          } catch (eB) {
            db.exec(`ROLLBACK TO ${spB}`);
            db.exec(`RELEASE ${spB}`);
            const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eB && eB.message}`;
            saltadasNT.push(`${caso.nombre} (corrección de monto) — ${causa}`);
            asentarCliNT(cli.id, 'No aplicó una partida del ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
              `Orden de Víctor (2026-12-31): corregir el pago del ${DIA_NT} de ${caso.nombre} de ${dineroNT(caso.antes)} a ${dineroNT(caso.despues)} según la hoja de Nathanael. No aplicado: ${causa}. Su pago sigue en ${dineroNT(caso.antes)} y su saldo como estaba.`);
          }
        }
        // ============ C: las 6 marcas «No dio pago» del 2026-12-30 ============
        for (const nombre of CASOS_C_NT) {
          let razon = '';
          let cli = null;
          const pool = localizarNT(nombre);
          const activos = pool.filter((c) => !c.termino_day_key);
          if (pool.length === 0) razon = `no se encontró ningún cliente con su nombre en la cartera 4: no es el caso verificado`;
          else if (activos.length === 0) razon = `su crédito en la cartera 4 ya terminó (el ${pool[0].termino_day_key}) y no se toca`;
          else if (activos.length > 1) razon = `hay ${activos.length} créditos activos suyos en la cartera 4 (clientes ${activos.map((c) => c.id).join(', ')}): no se puede saber cuál es el de la hoja y no se toca`;
          else cli = activos[0];
          if (cli && !razon) {
            const delDia = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ?').get(cli.id, DIA_NT).n;
            if (delDia > 0) razon = `ya trae ${delDia} pago(s) aplicado(s) el ${DIA_NT}: no se le puede marcar «No dio pago» ese día`;
            else {
              const marca = db.prepare('SELECT * FROM no_payments WHERE client_id = ? AND day_key = ?').get(cli.id, DIA_NT);
              if (marca) razon = `ya trae una marca de ese día («${marca.reason}»): no se duplica`;
              else {
                const adelDia = db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(cli.id, DIA_NT).n;
                if (adelDia > 0) razon = `trae marca de adelanto el ${DIA_NT}: como en la app, quien está cubierto por adelanto no se marca «No dio pago»`;
              }
            }
          }
          if (razon) {
            saltadasNT.push(`${nombre} (marca de no pago) — ${razon}`);
            asentarCliNT(cli ? cli.id : null, 'No aplicó una partida del ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
              `Orden de Víctor (2026-12-31): marcar «No dio pago» el ${DIA_NT} a ${nombre}, como trae la hoja de Nathanael (en la app está solo como «sin registrar»). No aplicado: ${razon}. No se asentó ninguna marca suya.`);
            continue;
          }
          const spC = `sp_nt_c_${cli.id}`;
          db.exec(`SAVEPOINT ${spC}`);
          try {
            db.prepare("INSERT INTO no_payments (client_id, portfolio_id, day_key, reason) VALUES (?, ?, ?, 'sin_pago')").run(cli.id, PID_NT, DIA_NT);
            const marcas = db.prepare('SELECT * FROM no_payments WHERE client_id = ? AND day_key = ?').all(cli.id, DIA_NT);
            if (marcas.length !== 1 || marcas[0].reason !== 'sin_pago') throw new Error('la marca de «No dio pago» no quedó asentada como debía');
            asentarCliNT(cli.id, 'Marcó «No dio pago» el 2026-12-30 contra la hoja',
              `Ajuste contra la hoja de Nathanael del 2026-12-30 (orden de Víctor, 2026-12-31): se le marcó «No dio pago» ese día, como trae la hoja (en la app estaba solo como «sin registrar»). La marca no mueve dinero: su saldo sigue en ${dineroNT(cli.saldo_cents)}.`);
            db.exec(`RELEASE ${spC}`);
            nMarcasNT++;
            aplicadasNT.push(`${nombre}: marca «No dio pago» del ${DIA_NT} asentada`);
          } catch (eC) {
            db.exec(`ROLLBACK TO ${spC}`);
            db.exec(`RELEASE ${spC}`);
            const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eC && eC.message}`;
            saltadasNT.push(`${nombre} (marca de no pago) — ${causa}`);
            asentarCliNT(cli.id, 'No aplicó una partida del ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
              `Orden de Víctor (2026-12-31): marcar «No dio pago» el ${DIA_NT} a ${nombre}, como trae la hoja de Nathanael. No aplicado: ${causa}. No se asentó ninguna marca suya.`);
          }
        }
        // ============ Partida final: cuadre del 30/12 (entrega de lo recolectado) ============
        {
          const deltaTotalNT = sumaANT + sumaDeltaBNT;
          const despuesE = ENTREGA_NT.antes + deltaTotalNT;
          let razon = '';
          let movE = null;
          if (deltaTotalNT <= 0) razon = 'ninguna partida de dinero aplicó: ajustar la entrega descuadraría el corte y no se toca';
          else {
            const filas = db.prepare("SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? AND tipo = 'egreso' AND descripcion = 'Entrega de lo recolectado'").all(PID_NT, DIA_NT);
            if (filas.length !== 1) razon = `los egresos «Entrega de lo recolectado» del ${DIA_NT} en la cartera 4 son ${filas.length} y el caso verificado es exactamente uno: no se toca`;
            else if (filas[0].monto_cents !== ENTREGA_NT.antes) razon = `la entrega del ${DIA_NT} trae ${dineroNT(filas[0].monto_cents)} y no ${dineroNT(ENTREGA_NT.antes)} (la verificada): algo cambió después de la verificación`;
            else movE = filas[0];
          }
          if (razon) {
            saltadasNT.push(`Entrega de lo recolectado del ${DIA_NT} — ${razon}`);
            asentarCliNT(null, 'No aplicó una partida del ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
              `Orden de Víctor (2026-12-31): con los ${dineroNT(deltaTotalNT)} que entran al ${DIA_NT} en este ajuste (${dineroNT(sumaANT)} de pagos nuevos y ${dineroNT(sumaDeltaBNT)} de correcciones de monto), la «Entrega de lo recolectado» de ese día de la cartera 4 pasa de ${dineroNT(ENTREGA_NT.antes)} a ${dineroNT(despuesE)} para que el corte siga en $0. No aplicado: ${razon}. La entrega sigue en ${dineroNT(ENTREGA_NT.antes)}.`);
          } else {
            const spE = 'sp_nt_entrega30';
            db.exec(`SAVEPOINT ${spE}`);
            try {
              db.prepare('UPDATE movimientos SET monto_cents = ? WHERE id = ?').run(despuesE, movE.id);
              const movN = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(movE.id);
              if (!movN || movN.monto_cents !== despuesE) throw new Error('la entrega no quedó con el monto nuevo');
              asentarCliNT(null, 'Ajustó la entrega de lo recolectado del 2026-12-30',
                `Ajuste contra la hoja de Nathanael del 2026-12-30 (orden de Víctor, 2026-12-31): la «Entrega de lo recolectado» de ese día de la cartera 4 pasó de ${dineroNT(ENTREGA_NT.antes)} a ${dineroNT(despuesE)}, para que el corte del ${DIA_NT} siga cuadrando en $0 con los ${nPagosNuevosNT} pagos nuevos (${dineroNT(sumaANT)}) y las ${nMontosNT} correcciones de monto (+${dineroNT(sumaDeltaBNT)}) asentados en este ajuste.`);
              db.exec(`RELEASE ${spE}`);
              aplicadasNT.push(`Entrega de lo recolectado del ${DIA_NT}: de ${dineroNT(ENTREGA_NT.antes)} a ${dineroNT(despuesE)} (+${dineroNT(deltaTotalNT)}${deltaTotalNT === ENTREGA_NT.deltaCompleto ? ', todas las partidas de dinero' : ', solo las partidas de dinero que aplicaron'}) (el corte sigue en $0)`);
            } catch (eE) {
              db.exec(`ROLLBACK TO ${spE}`);
              db.exec(`RELEASE ${spE}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eE && eE.message}`;
              saltadasNT.push(`Entrega de lo recolectado del ${DIA_NT} — ${causa}`);
              asentarCliNT(null, 'No aplicó una partida del ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
                `Orden de Víctor (2026-12-31): la «Entrega de lo recolectado» del ${DIA_NT} de la cartera 4 pasa a ${dineroNT(despuesE)} para que el corte siga en $0. No aplicado: ${causa}. La entrega sigue en ${dineroNT(ENTREGA_NT.antes)}.`);
            }
          }
        }
        // ---------- Veredicto general ----------
        const despuesNT = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_NT);
        const deltaTotalNT2 = sumaANT + sumaDeltaBNT;
        const detalleNT = [
          `Orden de Víctor (2026-12-31) sobre la cartera 4 (Nathanael Candelario Martinez), tras el cruce pago por pago de su hoja del 2026-12-30 contra la app (hoja $16,894.00 en 40 pagos y 6 «No dio pago»; app $15,786.00 en 35 pagos y 1 «No dio pago»; diferencia $1,108.00 explicada peso a peso): este ajuste asienta los 7 pagos de ese día que la hoja trae y la app no trae ($1,788.00), corrige el monto de 6 pagos de ese día al de la hoja (+$310.00), marca los 6 «No dio pago» de la hoja y ajusta la «Entrega de lo recolectado» de ese día por la suma aplicada para que el corte siga en $0 (con todo aplicado: a $17,884.00, y el corte queda en $17,884.00 recaudados, 42 pagos y 6 «No dio pago»). Los pagos de Alejandra Juarez Hernandez ($550.00) y Maria Elena Velazquez Ramirez ($440.00) de ese día, que están en la app y no vienen en la hoja, se quedan EXACTAMENTE como están, por orden expresa de Víctor, y NO se tocaron.`,
          `Aplicadas (${aplicadasNT.length} de ${TOTAL_PARTIDAS_NT}): ${aplicadasNT.length ? aplicadasNT.join(' · ') : 'ninguna'}.`,
          saltadasNT.length ? `Omitidas (${saltadasNT.length}): ${saltadasNT.join(' · ')}.` : 'Sin partidas omitidas.',
          `Recaudado que cambia en el Corte del ${DIA_NT} de la cartera 4: +${dineroNT(deltaTotalNT2)} (${dineroNT(sumaANT)} de ${nPagosNuevosNT} pago(s) nuevo(s) en efectivo y +${dineroNT(sumaDeltaBNT)} de ${nMontosNT} corrección(es) de monto); marcas «No dio pago» nuevas: ${nMarcasNT} (y la de Petrona Lazaro Mateo sale si su pago aplicó, porque ese día ya quedó con pago real).`,
          `Cartera 4 antes: ${antesNT.n} créditos activos, ${dineroNT(antesNT.s)} de saldo. Después: ${despuesNT.n} créditos activos, ${dineroNT(despuesNT.s)} de saldo (el saldo de la cartera baja exactamente la suma de dinero aplicada).`,
          `Caja de la cartera 4 al aplicar: ${cajaNT ? `abierta con día ${cajaNT.day_key}` : 'sin caja abierta'} (la del ${DIA_NT} ya estaba cerrada; no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni otros movimientos o desembolsos, ni condonaciones, ni marcas de adelanto.',
        ].join(' ');
        asentarNT(aplicadasNT.length ? 'Aplicó el ajuste de la cartera de Nathanael contra su hoja del 2026-12-30' : 'No aplicó el ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
          detalleNT,
          aplicadasNT.length
            ? `aplicado 2026-12-31: ${aplicadasNT.length} de ${TOTAL_PARTIDAS_NT} partidas del ajuste de la cartera 4 contra la hoja del 2026-12-30 (${nPagosNuevosNT} pago(s) nuevo(s) por ${dineroNT(sumaANT)}, ${nMontosNT} corrección(es) de monto por +${dineroNT(sumaDeltaBNT)}, ${nMarcasNT} marca(s) «No dio pago» y la entrega de ese día según haya aplicado); omitidas: ${saltadasNT.length}; cartera 4 queda con ${despuesNT.n} activos y ${dineroNT(despuesNT.s)} de saldo`
            : `no aplicado 2026-12-31: ninguna partida del ajuste de la cartera 4 cumplió sus guardias (${saltadasNT.map((s) => s.split(' — ')[0]).join(', ')}); cartera 4 queda con ${despuesNT.n} activos y ${dineroNT(despuesNT.s)} de saldo`);
        console.log(`[fix-nathanael-30dic] Aplicadas ${aplicadasNT.length} de ${TOTAL_PARTIDAS_NT}; omitidas ${saltadasNT.length}. Cartera 4: ${despuesNT.n} activos, ${dineroNT(despuesNT.s)}.`);
      });
    } catch (e) {
      console.error('[fix-nathanael-30dic] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        db.tx(() => {
          asentarNT('No aplicó el ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
            `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se registró ni se corrigió ningún pago, no se asentó ninguna marca ni se ajustó ningún movimiento y la cartera 4 sigue como estaba.`,
            `no aplicado 2026-12-31: error interno (${e && e.message}); transacción revertida`);
        });
      } catch (e2) {
        console.error('[fix-nathanael-30dic] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// ============================================================
// FIX ÚNICO 2026-12-31 (fix_nathanael_30dic_v2_20261231):
// COMPLEMENTO DEL AJUSTE DEL 2026-12-30 DE LA CARTERA 4
// (Nathanael Candelario Martinez) CONTRA SU HOJA DE EXCEL.
//
// CONTEXTO: el ajuste anterior de hoy (fix_nathanael_30dic_
// 20261231) aplicó 17 de sus 20 partidas y el Corte del
// 2026-12-30 de la cartera 4 quedó verificado en $17,471.00
// recaudados, 40 pagos, 7 «No dio pago», «Entrega de lo
// recolectado» $17,471.00 y saldo de caja $0. Quedaron dos
// cabos de ese ajuste, que este complemento cierra por la
// misma orden de Víctor de ajustar ese día a su hoja:
//   1) ALICIA DEL CARMEN HERNANDEZ DE LA CRUZ — corrección de
//      monto: su pago aplicado del 2026-12-30 en la app es de
//      $165.00 y la hoja dice $193.00. El ajuste anterior la
//      omitió porque localizó el pago SOLO en su crédito nuevo
//      del 2026-12-30 ($3,500.00) y el pago no está asentado en
//      ese registro. Esta vez el pago se localiza por el NOMBRE
//      de la persona + cartera 4 + day_key 2026-12-30 + monto
//      actual EXACTAMENTE $165.00, sea cual sea el crédito de
//      esa persona al que esté asentado; si hay más de un pago
//      suyo ese día por ese monto, o más de una persona con ese
//      nombre en la cartera con ese pago, la partida se OMITE y
//      se dice. La corrección ($165.00 → $193.00, +$28.00)
//      repara la cadena de «saldo de antes» / «cuotas de antes»
//      de ese crédito (y de sus pagos posteriores, si los hay)
//      como en los arreglos anteriores; si la cadena no se
//      puede garantizar, se omite.
//   2) PETRONA LAZARO MATEO — quitar su marca «No dio pago»
//      (sin_pago) del 2026-12-30: su pago de $193.00 de ese día
//      YA quedó registrado por el ajuste anterior (folio
//      #8250), pero la marca sigue visible en el corte. Guardas:
//      existe su pago aplicado del 2026-12-30 por $193.00 y
//      existe la marca; se elimina SOLO la marca, sin tocar el
//      pago ni su saldo. Esta partida NO mueve dinero.
//   PARTIDA FINAL — ENTREGA: SOLO si la partida 1 aplicó, la
//   «Entrega de lo recolectado» del 2026-12-30 de la cartera 4
//   se ajusta de $17,471.00 a $17,499.00 (+$28.00), solo si
//   existe exactamente una y su monto actual es $17,471.00;
//   si no, se omite y se dice. Con todo aplicado, el Corte del
//   2026-12-30 de la cartera 4 queda en $17,499.00 recaudados,
//   40 pagos (la partida 1 es corrección, no pago nuevo), 6
//   «No dio pago», entrega $17,499.00 y saldo $0.
//
// GUARDIAS: cada partida corre con su propio SAVEPOINT: la que
// no cumpla se OMITE sola, con su causa exacta en la bitácora
// de la cartera 4, y las demás aplican. El veredicto completo
// queda en la bitácora de la cartera 4 en la misma transacción
// que el texto final de la marca, porque los logs de Render no
// son accesibles.
//
// EJECUCIÓN ÚNICA: este fix RECLAMA su marca en config con un
// INSERT OR IGNORE atómico y confirmado ANTES de hacer
// cualquier otra cosa: si la marca ya existe, el bloque no hace
// nada (ni la operación ni el veredicto se repiten). NO se abre
// ni se cierra ninguna caja, no se toca a ningún otro cliente
// ni cartera, ni otros movimientos o desembolsos, ni
// condonaciones, ni marcas de adelanto. Corre UNA sola vez
// (marca en config). SW a v95.
{
  const MARCA_FIX_NV = 'fix_nathanael_30dic_v2_20261231';
  const reclamoNV = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_NV,
    'reclamado 2026-12-31: un arranque tomó este fix; el veredicto queda asentado en la bitácora de la cartera 4 y este fix no se reintenta solo');
  if (reclamoNV.changes === 1) {
    const PID_NV = 4;
    const DIA_NV = '2026-12-30';
    const DIA31_NV = '2026-12-31';
    const ALICIA_NV = { nombre: 'Alicia del Carmen Hernandez de la Cruz', antes: 16500, despues: 19300 };
    const PETRONA_NV = { nombre: 'Petrona Lazaro Mateo', pago: 19300 };
    const ENTREGA_NV = { antes: 1747100, despues: 1749900 };
    const TOTAL_PARTIDAS_NV = 3;
    const victorNV = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidNV = victorNV ? victorNV.id : null;
    const dineroNV = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normNV = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distNV = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    // Localiza los registros de la cartera 4 con ese nombre: primero
    // coincidencia exacta normalizada; si no hay, tolerancia corta.
    const localizarNV = (nombre) => {
      const todos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_NV);
      const exactos = todos.filter((c) => normNV(c.name) === normNV(nombre));
      if (exactos.length) return exactos;
      return todos.filter((c) => distNV(normNV(c.name), normNV(nombre)) <= 2);
    };
    const asentarNV = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidNV, 'victor', PID_NV, null, accion, detalle);
      db.prepare('UPDATE config SET value = ? WHERE key = ?').run(marcaValor, MARCA_FIX_NV);
    };
    const asentarCliNV = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidNV, 'victor', PID_NV, cliId, accion, detalle);
    };
    // Pagos aplicados POSTERIORES al día del ajuste, en orden de cadena.
    const posterioresNV = (cliId) => db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents, cuotas_antes FROM payments WHERE client_id = ? AND applied = 1 AND day_key > ? ORDER BY day_key, id').all(cliId, DIA_NV);
    // Simula el tramo de cadena que baja «delta» a partir de un ancla
    // (saldoAntesAncla, montoAncla): devuelve '' si el tramo es
    // continuo y cierra en saldoFinal, o la causa si no se puede
    // garantizar.
    const tramoNV = (saldoAntesAncla, montoAncla, posts, deltaSim, saldoFinal) => {
      let corre = saldoAntesAncla - montoAncla;
      for (const p of posts) {
        if (p.saldo_antes_cents == null) return `su pago posterior #${p.id} del ${p.day_key} no trae «saldo de antes» asentado: no se puede garantizar su cadena`;
        if (p.saldo_antes_cents - deltaSim !== corre) return `su pago posterior #${p.id} del ${p.day_key} trae «saldo de antes» ${dineroNV(p.saldo_antes_cents)} y, con este asiento, correspondería ${dineroNV(corre + deltaSim)} antes de repararlo (su cadena no baja pareja): no se puede garantizar su cadena`;
        corre -= p.amount_cents;
      }
      if (corre !== saldoFinal) return `su cadena no cierra contra su saldo (cerraría en ${dineroNV(corre)} y su saldo es ${dineroNV(saldoFinal)}): no se puede garantizar y no se toca`;
      return '';
    };
    try {
      const antesNV = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_NV);
      const cajaNV = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_NV);
      const aplicadasNV = [], saltadasNV = [];
      let aliciaAplicoNV = false;
      db.tx(() => {
        // ============ Partida 1: corrección del pago de Alicia del Carmen ($165.00 → $193.00) ============
        {
          const caso = ALICIA_NV;
          const delta = caso.despues - caso.antes;
          let razon = '';
          let cli = null;
          let pago = null;
          let posts = [];
          let nuevoEf = null, nuevoTr = null;
          const pool = localizarNV(caso.nombre);
          if (pool.length === 0) razon = `no se encontró ningún cliente con su nombre en la cartera 4: no es el caso verificado`;
          else {
            const hallados = [];
            for (const c of pool) {
              const ps = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ?').all(c.id, DIA_NV, caso.antes);
              for (const p of ps) hallados.push({ cli: c, pago: p });
            }
            if (hallados.length === 0) razon = `no se encontró ningún pago suyo aplicado del ${DIA_NV} por ${dineroNV(caso.antes)} (el monto verificado en la app) en ninguno de sus ${pool.length} registro(s) de la cartera 4: algo cambió después de la verificación`;
            else if (hallados.length > 1) razon = `hay ${hallados.length} pagos suyos aplicados del ${DIA_NV} por ${dineroNV(caso.antes)} en la cartera 4 (folios ${hallados.map((h) => '#' + h.pago.id).join(', ')}): puede haber más de un pago suyo ese día o más de una persona con su nombre y no se puede saber cuál es el verificado; no se toca`;
            else { cli = hallados[0].cli; pago = hallados[0].pago; }
          }
          if (cli && !razon) {
            if (pago.saldo_antes_cents == null) razon = `su pago del ${DIA_NV} por ${dineroNV(caso.antes)} no trae «saldo de antes» asentado (es del historial): no se puede garantizar su cadena y no se toca`;
            else {
              const nCondPost = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ? AND day_key > ?').get(cli.id, DIA_NV).n;
              if (nCondPost > 0) razon = `trae ${nCondPost} condonación(es) posterior(es) al ${DIA_NV} en el crédito de este pago y su cadena ya no se puede reconstruir solo con pagos: no se toca`;
              else {
                const condMismoDia = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ? AND day_key = ? AND created_at >= ?').get(cli.id, DIA_NV, pago.created_at).n;
                if (condMismoDia > 0) razon = `trae una condonación del ${DIA_NV} registrada después de este pago: como en la app, primero se resuelve esa condonación y no se toca el pago`;
                else {
                  posts = posterioresNV(cli.id);
                  const sumaPosts = posts.reduce((s, p) => s + p.amount_cents, 0);
                  if (pago.saldo_antes_cents - caso.antes - sumaPosts !== cli.saldo_cents) razon = `su saldo vivo es ${dineroNV(cli.saldo_cents)} y por su pago del ${DIA_NV} (saldo de antes ${dineroNV(pago.saldo_antes_cents)}, monto ${dineroNV(caso.antes)}) y sus ${posts.length} pago(s) posteriores correspondería ${dineroNV(pago.saldo_antes_cents - caso.antes - sumaPosts)}: algo cambió después de la verificación`;
                  else if (cli.saldo_cents < delta) razon = `su saldo vivo es ${dineroNV(cli.saldo_cents)} y la corrección es de +${dineroNV(delta)}: aplicarla lo dejaría en negativo y no se toca`;
                  else {
                    const ef = pago.efectivo_cents, tr = pago.transferencia_cents;
                    if (ef == null && tr == null) {
                      if (pago.metodo === 'transferencia') { nuevoEf = 0; nuevoTr = caso.despues; }
                      else { nuevoEf = caso.despues; nuevoTr = 0; }
                    } else if (Number(ef) === caso.antes && Number(tr) === 0) { nuevoEf = caso.despues; nuevoTr = 0; }
                    else if (Number(tr) === caso.antes && Number(ef) === 0) { nuevoEf = 0; nuevoTr = caso.despues; }
                    else razon = `su pago del ${DIA_NV} es mixto (efectivo ${dineroNV(ef || 0)}, transferencia ${dineroNV(tr || 0)}) y la hoja no dice el reparto de la corrección: no se toca`;
                    if (!razon) {
                      const mal = tramoNV(pago.saldo_antes_cents, caso.despues, posts, delta, cli.saldo_cents - delta);
                      if (mal) razon = mal;
                    }
                  }
                }
              }
            }
          }
          if (razon) {
            saltadasNV.push(`${caso.nombre} (corrección de monto) — ${razon}`);
            asentarCliNV(cli ? cli.id : null, 'No aplicó una partida del ajuste complementario de la cartera de Nathanael del 2026-12-30',
              `Orden de Víctor (2026-12-31): corregir el pago del ${DIA_NV} de ${caso.nombre} de ${dineroNV(caso.antes)} (lo que trae la app) a ${dineroNV(caso.despues)} (lo que trae la hoja de Nathanael), buscándolo por su nombre en cualquiera de sus créditos de la cartera 4. No aplicado: ${razon}. Su pago sigue en ${dineroNV(caso.antes)} y su saldo como estaba.`);
          } else {
            const spA = `sp_nv_alicia_${pago.id}`;
            db.exec(`SAVEPOINT ${spA}`);
            try {
              const nuevoMetodo = nuevoEf > 0 && nuevoTr > 0 ? pago.metodo : (nuevoTr > 0 ? 'transferencia' : 'efectivo');
              db.prepare('UPDATE payments SET amount_cents = ?, efectivo_cents = ?, transferencia_cents = ?, metodo = ? WHERE id = ?')
                .run(caso.despues, nuevoEf, nuevoTr, nuevoMetodo, pago.id);
              let reparados = 0;
              if (posts.length) {
                const updCad = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
                for (const p of posts) {
                  const nuevoAntes = p.saldo_antes_cents - delta;
                  updCad.run(nuevoAntes, Math.round((nuevoAntes / cli.cuota_cents) * 100) / 100, p.id);
                  reparados++;
                }
              }
              const saldoNuevo = cli.saldo_cents - delta;
              const cuotasFinal = saldoNuevo === 0 ? 0 : Math.round((saldoNuevo / cli.cuota_cents) * 100) / 100;
              if (saldoNuevo === 0) {
                const diaTermino = posts.length ? posts[posts.length - 1].day_key : DIA_NV;
                db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ? WHERE id = ?').run(saldoNuevo, cuotasFinal, diaTermino, cli.id);
              } else {
                db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(saldoNuevo, cuotasFinal, cli.id);
              }
              // ---------- Reverificación ----------
              const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
              if (!cliN || cliN.saldo_cents !== saldoNuevo) throw new Error(`su saldo quedó en ${cliN ? dineroNV(cliN.saldo_cents) : '—'} y no en ${dineroNV(saldoNuevo)}`);
              const reg = db.prepare('SELECT * FROM payments WHERE id = ?').get(pago.id);
              if (!reg || reg.amount_cents !== caso.despues || reg.day_key !== DIA_NV || reg.applied !== 1) throw new Error(`su pago del ${DIA_NV} no quedó en ${dineroNV(caso.despues)}`);
              if (reg.saldo_antes_cents !== pago.saldo_antes_cents) throw new Error(`su pago del ${DIA_NV} cambió su «saldo de antes» a ${dineroNV(reg.saldo_antes_cents)} y debía quedarse en ${dineroNV(pago.saldo_antes_cents)}`);
              if (Number(reg.efectivo_cents) !== nuevoEf || Number(reg.transferencia_cents) !== nuevoTr) throw new Error(`el desglose de su pago del ${DIA_NV} no quedó como debía (efectivo ${dineroNV(reg.efectivo_cents)}, transferencia ${dineroNV(reg.transferencia_cents)})`);
              const postsN = posterioresNV(cli.id);
              const malN = tramoNV(reg.saldo_antes_cents, reg.amount_cents, postsN, 0, saldoNuevo);
              if (malN) throw new Error(`su cadena recalculada no cierra: ${malN}`);
              const nAdel31 = db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(cli.id, DIA31_NV).n;
              asentarCliNV(cli.id, 'Corrigió el monto de su pago del 2026-12-30 contra la hoja',
                `Ajuste complementario contra la hoja de Nathanael del 2026-12-30 (orden de Víctor, 2026-12-31): su pago de ese día era de ${dineroNV(caso.antes)} en la app y la hoja trae ${dineroNV(caso.despues)}; quedó corregido a ${dineroNV(caso.despues)} (folio #${pago.id}, asentado en su crédito cliente ${cli.id}). Saldo: de ${dineroNV(cli.saldo_cents)} a ${dineroNV(saldoNuevo)}.${reparados ? ` Se reparó el «saldo de antes» de ${reparados} pago(s) posteriores suyos para que su cadena siga continua.` : ''}${nAdel31 ? ` Su marca de adelanto del ${DIA31_NV} NO se tocó (no es pago con dinero).` : ''} No se tocó ningún otro pago suyo.`);
              db.exec(`RELEASE ${spA}`);
              aliciaAplicoNV = true;
              aplicadasNV.push(`${caso.nombre}: pago del ${DIA_NV} corregido de ${dineroNV(caso.antes)} a ${dineroNV(caso.despues)} (folio #${pago.id}) → saldo ${dineroNV(saldoNuevo)}${reparados ? ` (cadena reparada en ${reparados} pago(s) posteriores)` : ''}`);
            } catch (eA) {
              db.exec(`ROLLBACK TO ${spA}`);
              db.exec(`RELEASE ${spA}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eA && eA.message}`;
              saltadasNV.push(`${caso.nombre} (corrección de monto) — ${causa}`);
              asentarCliNV(cli.id, 'No aplicó una partida del ajuste complementario de la cartera de Nathanael del 2026-12-30',
                `Orden de Víctor (2026-12-31): corregir el pago del ${DIA_NV} de ${caso.nombre} de ${dineroNV(caso.antes)} a ${dineroNV(caso.despues)} según la hoja de Nathanael. No aplicado: ${causa}. Su pago sigue en ${dineroNV(caso.antes)} y su saldo como estaba.`);
            }
          }
        }
        // ============ Partida 2: quitar la marca «No dio pago» de Petrona Lazaro Mateo del 2026-12-30 ============
        {
          const caso = PETRONA_NV;
          let razon = '';
          let cliPago = null;
          let pagoPet = null;
          let marcasSP = [];
          const pool = localizarNV(caso.nombre);
          if (pool.length === 0) razon = `no se encontró ningún cliente con su nombre en la cartera 4: no es el caso verificado`;
          else {
            const hallados = [];
            for (const c of pool) {
              const ps = db.prepare('SELECT * FROM payments WHERE client_id = ? AND applied = 1 AND day_key = ? AND amount_cents = ?').all(c.id, DIA_NV, caso.pago);
              for (const p of ps) hallados.push({ cli: c, pago: p });
            }
            if (hallados.length === 0) razon = `no se encontró su pago aplicado del ${DIA_NV} por ${dineroNV(caso.pago)} (el que asentó el ajuste anterior) en ninguno de sus ${pool.length} registro(s) de la cartera 4: sin ese pago NO se quita la marca`;
            else if (hallados.length > 1) razon = `hay ${hallados.length} pagos suyos aplicados del ${DIA_NV} por ${dineroNV(caso.pago)} en la cartera 4 (folios ${hallados.map((h) => '#' + h.pago.id).join(', ')}): no se puede garantizar cuál es el del ajuste anterior y no se toca`;
            else {
              cliPago = hallados[0].cli;
              pagoPet = hallados[0].pago;
              const otrasRazones = [];
              for (const c of pool) {
                const ms = db.prepare('SELECT * FROM no_payments WHERE client_id = ? AND day_key = ?').all(c.id, DIA_NV);
                for (const m of ms) {
                  if (m.reason === 'sin_pago') marcasSP.push({ cli: c, marca: m });
                  else otrasRazones.push(m.reason);
                }
              }
              if (marcasSP.length === 0) razon = otrasRazones.length
                ? `trae ${otrasRazones.length} marca(s) de ese día pero ninguna es «sin_pago» (son: ${otrasRazones.join(', ')}): no es la marca verificada y no se toca`
                : `ya no trae ninguna marca de «No dio pago» del ${DIA_NV} en la cartera 4: no hay nada que quitar`;
            }
          }
          if (razon) {
            saltadasNV.push(`${caso.nombre} (quitar marca de no pago) — ${razon}`);
            asentarCliNV(cliPago ? cliPago.id : null, 'No aplicó una partida del ajuste complementario de la cartera de Nathanael del 2026-12-30',
              `Orden de Víctor (2026-12-31): quitar la marca de «No dio pago» del ${DIA_NV} de ${caso.nombre}, porque su pago de ${dineroNV(caso.pago)} de ese día ya está registrado (folio #8250) y la marca sigue visible en el corte. No aplicado: ${razon}. No se quitó ninguna marca suya y su pago no se tocó.`);
          } else {
            const spP = `sp_nv_petrona_${pagoPet.id}`;
            db.exec(`SAVEPOINT ${spP}`);
            try {
              const saldoAntesPet = cliPago.saldo_cents;
              const delMarca = db.prepare('DELETE FROM no_payments WHERE id = ?');
              for (const m of marcasSP) delMarca.run(m.marca.id);
              // ---------- Reverificación ----------
              let quedan = 0;
              for (const c of pool) quedan += db.prepare("SELECT COUNT(*) AS n FROM no_payments WHERE client_id = ? AND day_key = ? AND reason = 'sin_pago'").get(c.id, DIA_NV).n;
              if (quedan !== 0) throw new Error(`aún quedan ${quedan} marca(s) de «No dio pago» suyas del ${DIA_NV}`);
              const regP = db.prepare('SELECT * FROM payments WHERE id = ?').get(pagoPet.id);
              if (!regP || regP.amount_cents !== caso.pago || regP.day_key !== DIA_NV || regP.applied !== 1) throw new Error(`su pago del ${DIA_NV} (folio #${pagoPet.id}) ya no está como debía: esta partida no debía tocarlo y se revierte`);
              const cliPN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cliPago.id);
              if (!cliPN || cliPN.saldo_cents !== saldoAntesPet) throw new Error(`su saldo cambió de ${dineroNV(saldoAntesPet)} a ${cliPN ? dineroNV(cliPN.saldo_cents) : '—'}: esta partida no mueve dinero y se revierte`);
              asentarCliNV(cliPago.id, 'Quitó la marca de «No dio pago» del 2026-12-30 contra la hoja',
                `Ajuste complementario contra la hoja de Nathanael del 2026-12-30 (orden de Víctor, 2026-12-31): se le quitó la marca de «No dio pago» de ese día (${marcasSP.length} marca(s) eliminada(s)), porque su pago de ${dineroNV(caso.pago)} de ese día ya está registrado (folio #${pagoPet.id}) y la marca seguía visible en el corte. SOLO se quitó la marca: su pago NO se tocó y su saldo sigue en ${dineroNV(saldoAntesPet)}.`);
              db.exec(`RELEASE ${spP}`);
              aplicadasNV.push(`${caso.nombre}: marca «No dio pago» del ${DIA_NV} eliminada (${marcasSP.length} marca(s)); su pago de ${dineroNV(caso.pago)} (folio #${pagoPet.id}) y su saldo ${dineroNV(saldoAntesPet)} no se tocaron`);
            } catch (eP) {
              db.exec(`ROLLBACK TO ${spP}`);
              db.exec(`RELEASE ${spP}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eP && eP.message}`;
              saltadasNV.push(`${caso.nombre} (quitar marca de no pago) — ${causa}`);
              asentarCliNV(cliPago.id, 'No aplicó una partida del ajuste complementario de la cartera de Nathanael del 2026-12-30',
                `Orden de Víctor (2026-12-31): quitar la marca de «No dio pago» del ${DIA_NV} de ${caso.nombre}. No aplicado: ${causa}. No se quitó ninguna marca suya y su pago no se tocó.`);
            }
          }
        }
        // ============ Partida final: cuadre del 30/12 (entrega de lo recolectado) ============
        {
          let razon = '';
          let movE = null;
          if (!aliciaAplicoNV) razon = 'la corrección de monto de Alicia del Carmen no aplicó: sin ese dinero nuevo, mover la entrega descuadraría el corte y no se toca (la marca de Petrona no mueve dinero)';
          else {
            const filas = db.prepare("SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? AND tipo = 'egreso' AND descripcion = 'Entrega de lo recolectado'").all(PID_NV, DIA_NV);
            if (filas.length !== 1) razon = `los egresos «Entrega de lo recolectado» del ${DIA_NV} en la cartera 4 son ${filas.length} y el caso verificado es exactamente uno: no se toca`;
            else if (filas[0].monto_cents !== ENTREGA_NV.antes) razon = `la entrega del ${DIA_NV} trae ${dineroNV(filas[0].monto_cents)} y no ${dineroNV(ENTREGA_NV.antes)} (la verificada tras el ajuste anterior): algo cambió después de la verificación`;
            else movE = filas[0];
          }
          if (razon) {
            saltadasNV.push(`Entrega de lo recolectado del ${DIA_NV} — ${razon}`);
            asentarCliNV(null, 'No aplicó una partida del ajuste complementario de la cartera de Nathanael del 2026-12-30',
              `Orden de Víctor (2026-12-31): si la corrección del pago de Alicia del Carmen Hernandez de la Cruz aplica (+${dineroNV(ALICIA_NV.despues - ALICIA_NV.antes)} al ${DIA_NV}), la «Entrega de lo recolectado» de ese día de la cartera 4 pasa de ${dineroNV(ENTREGA_NV.antes)} a ${dineroNV(ENTREGA_NV.despues)} para que el corte siga en $0. No aplicado: ${razon}. La entrega sigue en ${dineroNV(ENTREGA_NV.antes)}.`);
          } else {
            const spE = 'sp_nv_entrega30';
            db.exec(`SAVEPOINT ${spE}`);
            try {
              db.prepare('UPDATE movimientos SET monto_cents = ? WHERE id = ?').run(ENTREGA_NV.despues, movE.id);
              const movN = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(movE.id);
              if (!movN || movN.monto_cents !== ENTREGA_NV.despues) throw new Error('la entrega no quedó con el monto nuevo');
              asentarCliNV(null, 'Ajustó la entrega de lo recolectado del 2026-12-30',
                `Ajuste complementario contra la hoja de Nathanael del 2026-12-30 (orden de Víctor, 2026-12-31): la «Entrega de lo recolectado» de ese día de la cartera 4 pasó de ${dineroNV(ENTREGA_NV.antes)} a ${dineroNV(ENTREGA_NV.despues)}, para que el corte del ${DIA_NV} siga cuadrando en $0 con la corrección del pago de Alicia del Carmen Hernandez de la Cruz (+${dineroNV(ALICIA_NV.despues - ALICIA_NV.antes)}). La marca quitada a Petrona Lazaro Mateo no mueve dinero.`);
              db.exec(`RELEASE ${spE}`);
              aplicadasNV.push(`Entrega de lo recolectado del ${DIA_NV}: de ${dineroNV(ENTREGA_NV.antes)} a ${dineroNV(ENTREGA_NV.despues)} (+${dineroNV(ENTREGA_NV.despues - ENTREGA_NV.antes)}, por la corrección de Alicia del Carmen) (el corte sigue en $0)`);
            } catch (eE) {
              db.exec(`ROLLBACK TO ${spE}`);
              db.exec(`RELEASE ${spE}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eE && eE.message}`;
              saltadasNV.push(`Entrega de lo recolectado del ${DIA_NV} — ${causa}`);
              asentarCliNV(null, 'No aplicó una partida del ajuste complementario de la cartera de Nathanael del 2026-12-30',
                `Orden de Víctor (2026-12-31): la «Entrega de lo recolectado» del ${DIA_NV} de la cartera 4 pasa a ${dineroNV(ENTREGA_NV.despues)} para que el corte siga en $0. No aplicado: ${causa}. La entrega sigue en ${dineroNV(ENTREGA_NV.antes)}.`);
            }
          }
        }
        // ---------- Veredicto general ----------
        const despuesNV = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_NV);
        const detalleNV = [
          `Orden de Víctor (2026-12-31) sobre la cartera 4 (Nathanael Candelario Martinez): complemento del ajuste de hoy contra su hoja del 2026-12-30, que aplicó 17 de 20 partidas y dejó el corte verificado en $17,471.00 recaudados, 40 pagos, 7 «No dio pago», entrega de $17,471.00 y saldo $0. Este complemento cierra los dos cabos que quedaron: (1) la corrección del pago del 2026-12-30 de Alicia del Carmen Hernandez de la Cruz, de $165.00 (app) a $193.00 (hoja), que el ajuste anterior omitió por buscar el pago solo en su crédito nuevo de ese día; aquí se localiza por su nombre, el día y el monto exacto, en cualquiera de sus créditos de la cartera 4; y (2) la marca de «No dio pago» del 2026-12-30 de Petrona Lazaro Mateo, que sigue visible en el corte aunque su pago de $193.00 de ese día sí quedó registrado (folio #8250): se quita SOLO la marca, sin tocar su pago ni su saldo. Si la corrección de Alicia aplica, la «Entrega de lo recolectado» de ese día se ajusta de $17,471.00 a $17,499.00 (+$28.00) para que el corte siga en $0. Con todo aplicado, el Corte del 2026-12-30 de la cartera 4 queda en $17,499.00 recaudados, 40 pagos (la corrección no es pago nuevo) y 6 «No dio pago».`,
          `Aplicadas (${aplicadasNV.length} de ${TOTAL_PARTIDAS_NV}): ${aplicadasNV.length ? aplicadasNV.join(' · ') : 'ninguna'}.`,
          saltadasNV.length ? `Omitidas (${saltadasNV.length}): ${saltadasNV.join(' · ')}.` : 'Sin partidas omitidas.',
          `Dinero que cambia en el Corte del ${DIA_NV} de la cartera 4: ${aliciaAplicoNV ? `+${dineroNV(ALICIA_NV.despues - ALICIA_NV.antes)} (la corrección del pago de Alicia del Carmen)` : '$0.00 (la corrección de Alicia del Carmen no aplicó; la marca de Petrona no mueve dinero)'}.`,
          `Cartera 4 antes: ${antesNV.n} créditos activos, ${dineroNV(antesNV.s)} de saldo. Después: ${despuesNV.n} créditos activos, ${dineroNV(despuesNV.s)} de saldo.`,
          `Caja de la cartera 4 al aplicar: ${cajaNV ? `abierta con día ${cajaNV.day_key}` : 'sin caja abierta'} (la del ${DIA_NV} ya estaba cerrada; no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni otros movimientos o desembolsos, ni condonaciones, ni marcas de adelanto, ni el pago de Petrona Lazaro Mateo.',
        ].join(' ');
        asentarNV(aplicadasNV.length ? 'Aplicó el ajuste complementario de la cartera de Nathanael del 2026-12-30' : 'No aplicó el ajuste complementario de la cartera de Nathanael del 2026-12-30',
          detalleNV,
          aplicadasNV.length
            ? `aplicado 2026-12-31: ${aplicadasNV.length} de ${TOTAL_PARTIDAS_NV} partidas del ajuste complementario de la cartera 4 del 2026-12-30 (corrección de Alicia del Carmen ${aliciaAplicoNV ? 'aplicada (+$28.00)' : 'omitida'}, marca de Petrona Lazaro Mateo según haya aplicado, y la entrega de ese día según haya aplicado); omitidas: ${saltadasNV.length}; cartera 4 queda con ${despuesNV.n} activos y ${dineroNV(despuesNV.s)} de saldo`
            : `no aplicado 2026-12-31: ninguna partida del ajuste complementario de la cartera 4 cumplió sus guardias (${saltadasNV.map((s) => s.split(' — ')[0]).join(', ')}); cartera 4 queda con ${despuesNV.n} activos y ${dineroNV(despuesNV.s)} de saldo`);
        console.log(`[fix-nathanael-30dic-v2] Aplicadas ${aplicadasNV.length} de ${TOTAL_PARTIDAS_NV}; omitidas ${saltadasNV.length}. Cartera 4: ${despuesNV.n} activos, ${dineroNV(despuesNV.s)}.`);
      });
    } catch (e) {
      console.error('[fix-nathanael-30dic-v2] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        db.tx(() => {
          asentarNV('No aplicó el ajuste complementario de la cartera de Nathanael del 2026-12-30',
            `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se corrigió ningún pago, no se quitó ninguna marca ni se ajustó ningún movimiento y la cartera 4 sigue como estaba.`,
            `no aplicado 2026-12-31: error interno (${e && e.message}); transacción revertida`);
        });
      } catch (e2) {
        console.error('[fix-nathanael-30dic-v2] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// ============================================================
// FIX ÚNICO 2026-12-31 (fix_nathanael_30dic_v3_20261231):
// TERCER AJUSTE DEL 2026-12-30 DE LA CARTERA 4 (Nathanael
// Candelario Martinez): TRES PAGOS NUEVOS DE ESE DÍA.
//
// CONTEXTO: los dos ajustes anteriores de hoy contra la hoja
// del 2026-12-30 de Nathanael (fix_nathanael_30dic_20261231,
// 17 de 20 partidas, y fix_nathanael_30dic_v2_20261231, que
// solo quitó la marca de «No dio pago» de Petrona Lazaro
// Mateo) dejaron el Corte del 2026-12-30 de la cartera 4
// verificado en $17,471.00 recaudados, 40 pagos, 6 «No dio
// pago», «Entrega de lo recolectado» $17,471.00 y saldo de
// caja $0. Quedaron tres pagos de ese día sin asentar, que
// Víctor ordenó registrar (2026-12-31), todos en efectivo y
// con day_key 2026-12-30:
//   1) VICTORIA JIMENEZ CRUZ (cliente 653) — pago de $220.00
//      sobre su crédito Diario NUEVO: monto otorgado
//      $2,000.00, desembolso 2026-12-29, total $2,750.00,
//      cuota $110.00, saldo verificado $2,750.00 y SIN pagos.
//      En el primer ajuste su partida se omitió porque
//      todavía no existía ningún cliente con su nombre en la
//      cartera 4; Víctor la dio de alta después (cliente 653)
//      y su pago entra ahora. Saldo resultante: $2,530.00.
//   2) ALICIA DEL CARMEN HERNANDEZ DE LA CRUZ — pago NUEVO
//      de $193.00 sobre su crédito NUEVO del 2026-12-30:
//      monto otorgado $3,500.00, total $4,812.50, cuota
//      $192.50, saldo verificado $4,812.50 y CERO pagos sobre
//      ESE crédito. OJO: su pago de $165.00 del 2026-12-30
//      está asentado en su crédito ANTERIOR, ya terminado
//      (saldo $0), y NO se toca: por eso los dos ajustes
//      anteriores omitieron «corregir» ese pago (subirlo a
//      $193.00 habría dejado ese crédito en negativo). Este
//      asiento es un pago distinto, el primero de su crédito
//      nuevo, como trae la hoja. Saldo resultante: $4,619.50.
//   3) FRANCISCA HERNANDEZ FERNANDEZ (cliente 654) — pago de
//      $165.00 sobre su crédito Diario NUEVO: monto otorgado
//      $3,000.00, desembolso 2026-12-30, total $4,125.00,
//      cuota $165.00, saldo verificado $4,125.00 y SIN pagos.
//      En el primer ajuste su partida se omitió porque su
//      crédito anterior ya había terminado (el 2026-12-29);
//      Víctor registró su crédito nuevo después (cliente
//      654) y su pago entra ahora como primer pago de ESE
//      crédito. Saldo resultante: $3,960.00.
//   PARTIDA FINAL — ENTREGA: la «Entrega de lo recolectado»
//   del 2026-12-30 de la cartera 4 se ajusta de $17,471.00 a
//   $17,471.00 más la suma de las partidas SÍ aplicadas (con
//   las tres: $18,049.00, +$578.00), solo si existe
//   exactamente una y su monto actual es $17,471.00; si no,
//   se omite y se dice. Con todo aplicado, el Corte del
//   2026-12-30 de la cartera 4 queda en $18,049.00
//   recaudados, 43 pagos, 6 «No dio pago», entrega
//   $18,049.00 y saldo $0.
//
// GUARDIAS: cada crédito se localiza por el nombre de la
// persona (normalizado, con tolerancia ortográfica corta) en
// la cartera 4 — Victoria y Francisca además por su registro
// verificado (clientes 653 y 654) — y se exige que coincida
// EXACTAMENTE con los datos verificados: fecha de desembolso,
// monto otorgado, cuota, tipo Diario, activo, saldo exacto y
// CERO pagos aplicados sobre ese crédito; además sin
// registros de pago sin aplicar, sin condonaciones sobre ese
// crédito y sin marca de adelanto el 2026-12-30 (las marcas
// de adelanto de otros días NO se tocan ni cuentan como
// pago). Los asientos entran idénticos a capturas reales de
// ese día (applied=1, metodo 'efectivo', desglose todo en
// efectivo, con su «saldo de antes» y «cuotas de antes», y el
// saldo del cliente ya actualizado); si el cliente trajera
// pagos posteriores (no es el caso verificado: cero pagos),
// la cadena se repararía como en los arreglos anteriores o
// la partida se omite. Cada partida corre con su propio
// SAVEPOINT: la que no cumpla se OMITE sola, con su causa
// exacta en la bitácora de la cartera 4, y las demás aplican.
// El veredicto completo (con los folios de los pagos creados
// y los saldos resultantes) queda en la bitácora de la
// cartera 4 en la misma transacción que el texto final de la
// marca, porque los logs de Render no son accesibles.
//
// EJECUCIÓN ÚNICA: este fix RECLAMA su marca en config con un
// INSERT OR IGNORE atómico y confirmado ANTES de hacer
// cualquier otra cosa: si la marca ya existe, el bloque no
// hace nada (ni la operación ni el veredicto se repiten). NO
// se abre ni se cierra ninguna caja, no se toca a ningún otro
// cliente ni cartera, ni otros movimientos o desembolsos, ni
// condonaciones, ni marcas de adelanto, ni el pago de $165.00
// de Alicia del Carmen Hernandez de la Cruz en su crédito
// anterior. Corre UNA sola vez (marca en config). SW a v96.
{
  const MARCA_FIX_N3 = 'fix_nathanael_30dic_v3_20261231';
  const reclamoN3 = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_N3,
    'reclamado 2026-12-31: un arranque tomó este fix; el veredicto queda asentado en la bitácora de la cartera 4 y este fix no se reintenta solo');
  if (reclamoN3.changes === 1) {
    const PID_N3 = 4;
    const DIA_N3 = '2026-12-30';
    const DIA31_N3 = '2026-12-31';
    // Los tres pagos nuevos del 2026-12-30, en efectivo. credito
    // trae los datos EXACTOS verificados del crédito al que va
    // el pago (desembolso, monto otorgado, total, cuota y saldo
    // vivo, con cero pagos aplicados sobre ese crédito).
    const CASOS_N3 = [
      { nombre: 'Victoria Jimenez Cruz', clienteId: 653, pago: 22000, credito: { fechaDesembolso: '2026-12-29', monto: 200000, total: 275000, cuota: 11000, saldo: 275000 } },
      { nombre: 'Alicia del Carmen Hernandez de la Cruz', clienteId: null, pago: 19300, credito: { fechaDesembolso: '2026-12-30', monto: 350000, total: 481250, cuota: 19250, saldo: 481250 } },
      { nombre: 'Francisca Hernandez Fernandez', clienteId: 654, pago: 16500, credito: { fechaDesembolso: '2026-12-30', monto: 300000, total: 412500, cuota: 16500, saldo: 412500 } },
    ];
    const ENTREGA_N3 = { antes: 1747100, deltaCompleto: 57800, despuesCompleto: 1804900 };
    const TOTAL_PARTIDAS_N3 = CASOS_N3.length + 1;
    const victorN3 = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidN3 = victorN3 ? victorN3.id : null;
    const dineroN3 = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normN3 = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distN3 = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    // Localiza los registros de la cartera 4 con ese nombre: primero
    // coincidencia exacta normalizada; si no hay, tolerancia corta.
    const localizarN3 = (nombre) => {
      const todos = db.prepare('SELECT * FROM clients WHERE portfolio_id = ?').all(PID_N3);
      const exactos = todos.filter((c) => normN3(c.name) === normN3(nombre));
      if (exactos.length) return exactos;
      return todos.filter((c) => distN3(normN3(c.name), normN3(nombre)) <= 2);
    };
    const asentarN3 = (accion, detalle, marcaValor) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidN3, 'victor', PID_N3, null, accion, detalle);
      db.prepare('UPDATE config SET value = ? WHERE key = ?').run(marcaValor, MARCA_FIX_N3);
    };
    const asentarCliN3 = (cliId, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidN3, 'victor', PID_N3, cliId, accion, detalle);
    };
    // Pagos aplicados POSTERIORES al día del ajuste, en orden de cadena.
    const posterioresN3 = (cliId) => db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents, cuotas_antes FROM payments WHERE client_id = ? AND applied = 1 AND day_key > ? ORDER BY day_key, id').all(cliId, DIA_N3);
    // Simula el tramo de cadena que baja «delta» a partir de un ancla
    // (saldoAntesAncla, montoAncla): devuelve '' si el tramo es
    // continuo y cierra en saldoFinal, o la causa si no se puede
    // garantizar.
    const tramoN3 = (saldoAntesAncla, montoAncla, posts, deltaSim, saldoFinal) => {
      let corre = saldoAntesAncla - montoAncla;
      for (const p of posts) {
        if (p.saldo_antes_cents == null) return `su pago posterior #${p.id} del ${p.day_key} no trae «saldo de antes» asentado: no se puede garantizar su cadena`;
        if (p.saldo_antes_cents - deltaSim !== corre) return `su pago posterior #${p.id} del ${p.day_key} trae «saldo de antes» ${dineroN3(p.saldo_antes_cents)} y, con este asiento, correspondería ${dineroN3(corre + deltaSim)} antes de repararlo (su cadena no baja pareja): no se puede garantizar su cadena`;
        corre -= p.amount_cents;
      }
      if (corre !== saldoFinal) return `su cadena no cierra contra su saldo (cerraría en ${dineroN3(corre)} y su saldo es ${dineroN3(saldoFinal)}): no se puede garantizar y no se toca`;
      return '';
    };
    // Localiza EL crédito verificado del caso entre los registros
    // con ese nombre: exige coincidencia EXACTA de desembolso,
    // monto otorgado, cuota y tipo Diario; si el caso trae
    // registro verificado (clienteId), el crédito debe ser ese.
    const localizarCreditoN3 = (caso) => {
      const cr = caso.credito;
      const pool = localizarN3(caso.nombre);
      if (pool.length === 0) return { razon: `no se encontró ningún cliente con su nombre en la cartera 4: no es el caso verificado` };
      const cand = pool.filter((c) => c.fecha_desembolso === cr.fechaDesembolso && c.monto_otorgado_cents === cr.monto && c.cuota_cents === cr.cuota && (!c.tipo_credito || c.tipo_credito === 'diario'));
      if (caso.clienteId != null) {
        const porId = pool.find((c) => c.id === caso.clienteId);
        if (!porId) return { razon: `no se encontró su registro verificado (cliente ${caso.clienteId}) entre los registros con su nombre en la cartera 4: no es el caso verificado` };
        if (cand.length !== 1 || cand[0].id !== caso.clienteId) return { razon: `su registro verificado (cliente ${caso.clienteId}) no coincide con los datos exactos del crédito verificado (desembolso ${cr.fechaDesembolso}, monto otorgado ${dineroN3(cr.monto)}, cuota ${dineroN3(cr.cuota)}, Diario): ese registro trae desembolso ${porId.fecha_desembolso}, monto otorgado ${dineroN3(porId.monto_otorgado_cents)}, cuota ${dineroN3(porId.cuota_cents)} y tipo «${porId.tipo_credito || '—'}»: algo cambió después de la verificación` };
        return { cli: cand[0] };
      }
      if (cand.length === 0) return { razon: `no se encontró ningún crédito suyo en la cartera 4 con desembolso ${cr.fechaDesembolso}, monto otorgado ${dineroN3(cr.monto)} y cuota ${dineroN3(cr.cuota)}: no es el caso verificado` };
      if (cand.length > 1) return { razon: `hay ${cand.length} créditos suyos que coinciden con su nombre, su desembolso ${cr.fechaDesembolso}, su monto ${dineroN3(cr.monto)} y su cuota ${dineroN3(cr.cuota)} (clientes ${cand.map((c) => c.id).join(', ')}): no se puede saber cuál es el verificado y no se toca` };
      return { cli: cand[0] };
    };
    try {
      const antesN3 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_N3);
      const cajaN3 = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_N3);
      const aplicadasN3 = [], saltadasN3 = [];
      let sumaN3 = 0, nPagosNuevosN3 = 0;
      db.tx(() => {
        const insPagoN3 = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, lat, lng, metodo, saldo_antes_cents, cuotas_antes, descripcion, efectivo_cents, transferencia_cents, user_id) VALUES (?, ?, ?, ?, 1, NULL, NULL, 'efectivo', ?, ?, NULL, ?, 0, ?)");
        // ============ Los 3 pagos nuevos del 2026-12-30 ============
        for (const caso of CASOS_N3) {
          const cr = caso.credito;
          let razon = '';
          let cli = null;
          let posts = [];
          const loc = localizarCreditoN3(caso);
          if (loc.razon) razon = loc.razon;
          else cli = loc.cli;
          if (cli && !razon) {
            if (cli.termino_day_key) razon = `ese crédito ya terminó (el ${cli.termino_day_key}) y no se toca`;
            else if (cli.saldo_cents !== cr.saldo) razon = `su saldo vivo en ese crédito es ${dineroN3(cli.saldo_cents)} y no ${dineroN3(cr.saldo)} (el verificado, sin ningún pago): algo cambió después de la verificación`;
            else {
              const totApl = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied = 1').get(cli.id).n;
              if (totApl > 0) razon = `ese crédito ya trae ${totApl} pago(s) aplicado(s) y el caso verificado es que no trae ninguno: no se duplica`;
              else {
                const totFilas = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ?').get(cli.id).n;
                if (totFilas !== totApl) razon = `ese crédito trae ${totFilas - totApl} registro(s) de pago sin aplicar y el caso verificado es que no trae ninguno: no se puede garantizar su cadena y no se toca`;
                else {
                  const nCond = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(cli.id).n;
                  if (nCond > 0) razon = `ese crédito trae ${nCond} condonación(es) asentada(s) y el caso verificado es que no trae ninguna: no se toca`;
                  else {
                    const adelDia = db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(cli.id, DIA_N3).n;
                    if (adelDia > 0) razon = `ese crédito trae marca de adelanto el ${DIA_N3} y el caso verificado es un pago con dinero de ese día: no se toca`;
                    else {
                      posts = posterioresN3(cli.id);
                      const sumaPosts = posts.reduce((s, p) => s + p.amount_cents, 0);
                      const saldoAntesNuevo = cli.saldo_cents + sumaPosts;
                      if (saldoAntesNuevo !== cr.total) razon = `su saldo más sus pagos posteriores suma ${dineroN3(saldoAntesNuevo)} y no ${dineroN3(cr.total)} (su total verificado): algo cambió después de la verificación`;
                      else {
                        const mal = tramoN3(saldoAntesNuevo, caso.pago, posts, caso.pago, cli.saldo_cents - caso.pago);
                        if (mal) razon = mal;
                        else caso._saldoAntesNuevo = saldoAntesNuevo;
                      }
                    }
                  }
                }
              }
            }
          }
          if (razon) {
            saltadasN3.push(`${caso.nombre} (pago nuevo) — ${razon}`);
            asentarCliN3(cli ? cli.id : (caso.clienteId != null ? caso.clienteId : null), 'No aplicó una partida del tercer ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
              `Orden de Víctor (2026-12-31): registrar el pago de ${dineroN3(caso.pago)} del ${DIA_N3} de ${caso.nombre} sobre su crédito nuevo (monto otorgado ${dineroN3(cr.monto)}, desembolso ${cr.fechaDesembolso}), que trae la hoja de Nathanael y la app no trae. No aplicado: ${razon}. No se registró ningún pago suyo en ese crédito y su saldo sigue como estaba.`);
            continue;
          }
          const spN3 = `sp_n3_pago_${cli.id}`;
          db.exec(`SAVEPOINT ${spN3}`);
          try {
            const saldoAntesNuevo = caso._saldoAntesNuevo;
            const cuotasAntesNuevo = Math.round((saldoAntesNuevo / cli.cuota_cents) * 100) / 100;
            const infoPago = insPagoN3.run(cli.id, PID_N3, DIA_N3, caso.pago, saldoAntesNuevo, cuotasAntesNuevo, caso.pago, uidN3);
            const pagoIdN3 = Number(infoPago.lastInsertRowid);
            let reparados = 0;
            if (posts.length) {
              const updCad = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
              for (const p of posts) {
                const nuevoAntes = p.saldo_antes_cents - caso.pago;
                updCad.run(nuevoAntes, Math.round((nuevoAntes / cli.cuota_cents) * 100) / 100, p.id);
                reparados++;
              }
            }
            const marcasQuitadas = db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(cli.id, DIA_N3).changes;
            const saldoNuevo = cli.saldo_cents - caso.pago;
            const cuotasFinal = saldoNuevo === 0 ? 0 : Math.round((saldoNuevo / cli.cuota_cents) * 100) / 100;
            if (saldoNuevo === 0) {
              const diaTermino = posts.length ? posts[posts.length - 1].day_key : DIA_N3;
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ?, termino_day_key = ? WHERE id = ?').run(saldoNuevo, cuotasFinal, diaTermino, cli.id);
            } else {
              db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(saldoNuevo, cuotasFinal, cli.id);
            }
            // ---------- Reverificación ----------
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(cli.id);
            if (!cliN || cliN.saldo_cents !== saldoNuevo) throw new Error(`su saldo quedó en ${cliN ? dineroN3(cliN.saldo_cents) : '—'} y no en ${dineroN3(saldoNuevo)}`);
            const reg = db.prepare('SELECT * FROM payments WHERE id = ?').get(pagoIdN3);
            if (!reg || reg.client_id !== cli.id || reg.day_key !== DIA_N3 || reg.amount_cents !== caso.pago || reg.applied !== 1 || reg.metodo !== 'efectivo') throw new Error(`el pago insertado (folio #${pagoIdN3}) no quedó registrado como debía`);
            if (reg.saldo_antes_cents !== saldoAntesNuevo) throw new Error(`el pago insertado trae «saldo de antes» ${dineroN3(reg.saldo_antes_cents)} y no ${dineroN3(saldoAntesNuevo)}`);
            const postsN = posterioresN3(cli.id);
            const malN = tramoN3(reg.saldo_antes_cents, reg.amount_cents, postsN, 0, saldoNuevo);
            if (malN) throw new Error(`su cadena recalculada no cierra: ${malN}`);
            const quedanMarcas = db.prepare('SELECT COUNT(*) AS n FROM no_payments WHERE client_id = ? AND day_key = ?').get(cli.id, DIA_N3).n;
            if (quedanMarcas !== 0) throw new Error(`aún quedan ${quedanMarcas} marca(s) de no pago suyas del ${DIA_N3}`);
            const nAdel31 = db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(cli.id, DIA31_N3).n;
            asentarCliN3(cli.id, 'Registró el pago faltante contra la hoja del 2026-12-30',
              `Tercer ajuste contra la hoja de Nathanael del 2026-12-30 (orden de Víctor, 2026-12-31): se registró su pago de ${dineroN3(caso.pago)} de ese día, en efectivo (folio #${pagoIdN3}), sobre su crédito nuevo (cliente ${cli.id}: monto otorgado ${dineroN3(cr.monto)}, desembolso ${cr.fechaDesembolso}), que la hoja trae y la app no traía. Saldo: de ${dineroN3(cli.saldo_cents)} a ${dineroN3(saldoNuevo)}.${reparados ? ` Se reparó el «saldo de antes» de ${reparados} pago(s) posteriores suyos para que su cadena siga continua.` : ''}${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) de no pago de ese día, como hace la app al registrar un pago.` : ''}${nAdel31 ? ` Su marca de adelanto del ${DIA31_N3} NO se tocó (no es pago con dinero).` : ''} No se tocó ningún otro pago suyo ni ningún otro crédito suyo.`);
            db.exec(`RELEASE ${spN3}`);
            sumaN3 += caso.pago;
            nPagosNuevosN3++;
            aplicadasN3.push(`${caso.nombre}: pago de ${dineroN3(caso.pago)} del ${DIA_N3} registrado (folio #${pagoIdN3}) → saldo ${dineroN3(saldoNuevo)}${reparados ? ` (cadena reparada en ${reparados} pago(s) posteriores)` : ''}`);
          } catch (eN3) {
            db.exec(`ROLLBACK TO ${spN3}`);
            db.exec(`RELEASE ${spN3}`);
            const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eN3 && eN3.message}`;
            saltadasN3.push(`${caso.nombre} (pago nuevo) — ${causa}`);
            asentarCliN3(cli.id, 'No aplicó una partida del tercer ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
              `Orden de Víctor (2026-12-31): registrar el pago de ${dineroN3(caso.pago)} del ${DIA_N3} de ${caso.nombre} sobre su crédito nuevo (monto otorgado ${dineroN3(cr.monto)}, desembolso ${cr.fechaDesembolso}), que trae la hoja de Nathanael y la app no trae. No aplicado: ${causa}. No se registró ningún pago suyo en ese crédito y su saldo sigue como estaba.`);
          }
        }
        // ============ Partida final: cuadre del 30/12 (entrega de lo recolectado) ============
        {
          const despuesE = ENTREGA_N3.antes + sumaN3;
          let razon = '';
          let movE = null;
          if (sumaN3 <= 0) razon = 'ninguna partida de dinero aplicó: ajustar la entrega descuadraría el corte y no se toca';
          else {
            const filas = db.prepare("SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? AND tipo = 'egreso' AND descripcion = 'Entrega de lo recolectado'").all(PID_N3, DIA_N3);
            if (filas.length !== 1) razon = `los egresos «Entrega de lo recolectado» del ${DIA_N3} en la cartera 4 son ${filas.length} y el caso verificado es exactamente uno: no se toca`;
            else if (filas[0].monto_cents !== ENTREGA_N3.antes) razon = `la entrega del ${DIA_N3} trae ${dineroN3(filas[0].monto_cents)} y no ${dineroN3(ENTREGA_N3.antes)} (la verificada tras los dos ajustes anteriores): algo cambió después de la verificación`;
            else movE = filas[0];
          }
          if (razon) {
            saltadasN3.push(`Entrega de lo recolectado del ${DIA_N3} — ${razon}`);
            asentarCliN3(null, 'No aplicó una partida del tercer ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
              `Orden de Víctor (2026-12-31): con los ${dineroN3(sumaN3)} que entran al ${DIA_N3} en este ajuste (los pagos nuevos de Victoria Jimenez Cruz, Alicia del Carmen Hernandez de la Cruz y Francisca Hernandez Fernandez que SÍ apliquen), la «Entrega de lo recolectado» de ese día de la cartera 4 pasa de ${dineroN3(ENTREGA_N3.antes)} a ${dineroN3(despuesE)} para que el corte siga en $0. No aplicado: ${razon}. La entrega sigue en ${dineroN3(ENTREGA_N3.antes)}.`);
          } else {
            const spE = 'sp_n3_entrega30';
            db.exec(`SAVEPOINT ${spE}`);
            try {
              db.prepare('UPDATE movimientos SET monto_cents = ? WHERE id = ?').run(despuesE, movE.id);
              const movN = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(movE.id);
              if (!movN || movN.monto_cents !== despuesE) throw new Error('la entrega no quedó con el monto nuevo');
              asentarCliN3(null, 'Ajustó la entrega de lo recolectado del 2026-12-30',
                `Tercer ajuste contra la hoja de Nathanael del 2026-12-30 (orden de Víctor, 2026-12-31): la «Entrega de lo recolectado» de ese día de la cartera 4 pasó de ${dineroN3(ENTREGA_N3.antes)} a ${dineroN3(despuesE)}, para que el corte del ${DIA_N3} siga cuadrando en $0 con los ${nPagosNuevosN3} pagos nuevos (${dineroN3(sumaN3)}) asentados en este ajuste.`);
              db.exec(`RELEASE ${spE}`);
              aplicadasN3.push(`Entrega de lo recolectado del ${DIA_N3}: de ${dineroN3(ENTREGA_N3.antes)} a ${dineroN3(despuesE)} (+${dineroN3(sumaN3)}${sumaN3 === ENTREGA_N3.deltaCompleto ? ', todas las partidas de dinero' : ', solo las partidas de dinero que aplicaron'}) (el corte sigue en $0)`);
            } catch (eE) {
              db.exec(`ROLLBACK TO ${spE}`);
              db.exec(`RELEASE ${spE}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eE && eE.message}`;
              saltadasN3.push(`Entrega de lo recolectado del ${DIA_N3} — ${causa}`);
              asentarCliN3(null, 'No aplicó una partida del tercer ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
                `Orden de Víctor (2026-12-31): la «Entrega de lo recolectado» del ${DIA_N3} de la cartera 4 pasa a ${dineroN3(despuesE)} para que el corte siga en $0. No aplicado: ${causa}. La entrega sigue en ${dineroN3(ENTREGA_N3.antes)}.`);
            }
          }
        }
        // ---------- Veredicto general ----------
        const despuesN3 = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_N3);
        const detalleN3 = [
          `Orden de Víctor (2026-12-31) sobre la cartera 4 (Nathanael Candelario Martinez): tercer ajuste contra su hoja del 2026-12-30. Los dos ajustes anteriores de hoy dejaron ese corte verificado en $17,471.00 recaudados, 40 pagos, 6 «No dio pago», entrega de $17,471.00 y saldo $0, y quedaron tres pagos de ese día sin asentar, que este ajuste registra en efectivo: (1) Victoria Jimenez Cruz (cliente 653): $220.00 sobre su crédito Diario nuevo (monto otorgado $2,000.00, desembolso 2026-12-29, total $2,750.00, cuota $110.00), que en el primer ajuste no existía en la cartera y Víctor dio de alta después; (2) Alicia del Carmen Hernandez de la Cruz: $193.00 como PRIMER pago de su crédito nuevo del 2026-12-30 (monto otorgado $3,500.00, total $4,812.50, cuota $192.50) — su pago de $165.00 de ese día está en su crédito anterior, ya terminado, y NO se toca —; y (3) Francisca Hernandez Fernandez (cliente 654): $165.00 como primer pago de su crédito Diario nuevo (monto otorgado $3,000.00, desembolso 2026-12-30, total $4,125.00, cuota $165.00), registrado por Víctor después del primer ajuste. La «Entrega de lo recolectado» de ese día se ajusta por la suma aplicada para que el corte siga en $0 (con todo aplicado: a $18,049.00, y el corte queda en $18,049.00 recaudados, 43 pagos y 6 «No dio pago»).`,
          `Aplicadas (${aplicadasN3.length} de ${TOTAL_PARTIDAS_N3}): ${aplicadasN3.length ? aplicadasN3.join(' · ') : 'ninguna'}.`,
          saltadasN3.length ? `Omitidas (${saltadasN3.length}): ${saltadasN3.join(' · ')}.` : 'Sin partidas omitidas.',
          `Recaudado que cambia en el Corte del ${DIA_N3} de la cartera 4: +${dineroN3(sumaN3)} (${dineroN3(sumaN3)} de ${nPagosNuevosN3} pago(s) nuevo(s) en efectivo).`,
          `Cartera 4 antes: ${antesN3.n} créditos activos, ${dineroN3(antesN3.s)} de saldo. Después: ${despuesN3.n} créditos activos, ${dineroN3(despuesN3.s)} de saldo (el saldo de la cartera baja exactamente la suma de dinero aplicada; Victoria Jimenez Cruz y Francisca Hernandez Fernandez ya contaban como créditos activos desde su alta, así que el conteo de activos no cambia por este ajuste).`,
          `Caja de la cartera 4 al aplicar: ${cajaN3 ? `abierta con día ${cajaN3.day_key}` : 'sin caja abierta'} (la del ${DIA_N3} ya estaba cerrada; no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni otros movimientos o desembolsos, ni condonaciones, ni marcas de adelanto, ni el pago de $165.00 de Alicia del Carmen Hernandez de la Cruz en su crédito anterior.',
        ].join(' ');
        asentarN3(aplicadasN3.length ? 'Aplicó el tercer ajuste de la cartera de Nathanael contra su hoja del 2026-12-30' : 'No aplicó el tercer ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
          detalleN3,
          aplicadasN3.length
            ? `aplicado 2026-12-31: ${aplicadasN3.length} de ${TOTAL_PARTIDAS_N3} partidas del tercer ajuste de la cartera 4 contra la hoja del 2026-12-30 (${nPagosNuevosN3} pago(s) nuevo(s) por ${dineroN3(sumaN3)}: Victoria Jimenez Cruz $220.00, Alicia del Carmen Hernandez de la Cruz $193.00 y Francisca Hernandez Fernandez $165.00, según hayan aplicado, y la entrega de ese día según haya aplicado); omitidas: ${saltadasN3.length}; cartera 4 queda con ${despuesN3.n} activos y ${dineroN3(despuesN3.s)} de saldo`
            : `no aplicado 2026-12-31: ninguna partida del tercer ajuste de la cartera 4 cumplió sus guardias (${saltadasN3.map((s) => s.split(' — ')[0]).join(', ')}); cartera 4 queda con ${despuesN3.n} activos y ${dineroN3(despuesN3.s)} de saldo`);
        console.log(`[fix-nathanael-30dic-v3] Aplicadas ${aplicadasN3.length} de ${TOTAL_PARTIDAS_N3}; omitidas ${saltadasN3.length}. Cartera 4: ${despuesN3.n} activos, ${dineroN3(despuesN3.s)}.`);
      });
    } catch (e) {
      console.error('[fix-nathanael-30dic-v3] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        db.tx(() => {
          asentarN3('No aplicó el tercer ajuste de la cartera de Nathanael contra su hoja del 2026-12-30',
            `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se registró ningún pago ni se ajustó ningún movimiento y la cartera 4 sigue como estaba.`,
            `no aplicado 2026-12-31: error interno (${e && e.message}); transacción revertida`);
        });
      } catch (e2) {
        console.error('[fix-nathanael-30dic-v3] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}

// =====================================================================
// FIX ÚNICO 2026-12-31 (fix_renombre_carteras_20261231): renombre de
// DOS carteras por orden de Víctor: la cartera 7 pasa de «Antonio
// Eslava» a «Semanal Foráneo» y la cartera 8 pasa de «Rafaela
// Ficachi» a «Semanal Minatitlán». SOLO cambia el nombre guardado en
// `portfolios` de cada una: NO se toca la cuenta de usuario de
// Antonio ni la de Rafaela, ni asesores, clientes, créditos, pagos,
// cajas ni ninguna otra cartera, y las reglas por ID de cartera
// (tipos de venta de la 7 y la 8 en util.js) NO cambian — solo el
// nombre visible.
//
// Guardas por cartera (cada una con su propio SAVEPOINT, para que
// una pueda aplicar aunque la otra se omita):
// - La cartera debe existir y llamarse EXACTAMENTE como se espera
//   (7: «Antonio Eslava», el nombre que dejó el renombre del
//   2026-12-21; 8: «Rafaela Ficachi», su nombre de siembra).
// - Si ya trae el nombre nuevo, se reporta como verificado y no se
//   mueve nada.
// - Si trae cualquier otro nombre, esa cartera se omite y el
//   veredicto lo dice.
// - Tras renombrar se relee el nombre y se verifica que quedó el
//   nuevo; si no cuadra, esa cartera se revierte sola.
//
// El marcador en config se reclama atómicamente (INSERT OR IGNORE)
// ANTES de operar: si la marca ya existe, el bloque no hace nada (ni
// la operación ni el veredicto se repiten). El veredicto de cada
// cartera (aplicado, verificado u omitido, con el motivo) queda en
// SU bitácora, asentado junto con su propio cambio, porque los logs
// de Render no son accesibles. Corre UNA sola vez. SW a v97.
{
  const MARCA_FIX_RC = 'fix_renombre_carteras_20261231';
  const reclamoRC = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_RC,
    'reclamado 2026-12-31: un arranque tomó este fix; el veredicto queda asentado en la bitácora de las carteras 7 y 8 y este fix no se reintenta solo');
  if (reclamoRC.changes === 1) {
    const CASOS_RC = [
      { pid: 7, antes: 'Antonio Eslava', nuevo: 'Semanal Foráneo' },
      { pid: 8, antes: 'Rafaela Ficachi', nuevo: 'Semanal Minatitlán' },
    ];
    const ORDEN_RC = 'Orden de Víctor (2026-12-31): renombrar dos carteras — la cartera 7, de «Antonio Eslava» a «Semanal Foráneo», y la cartera 8, de «Rafaela Ficachi» a «Semanal Minatitlán». Solo cambia el nombre guardado de cada cartera: no se tocan cuentas de usuario, asesores, clientes, créditos, pagos ni cajas, y las reglas por id de cartera (tipos de venta) no cambian.';
    const victorRC = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidRC = victorRC ? victorRC.id : null;
    const asentarRC = (pid, accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidRC, 'victor', pid, null, accion, detalle);
    };
    const resultadosRC = [];
    try {
      for (const casoRC of CASOS_RC) {
        const spRC = `sp_fix_rc_${casoRC.pid}`;
        db.exec(`SAVEPOINT ${spRC}`);
        try {
          const carteraRC = db.prepare('SELECT * FROM portfolios WHERE id = ?').get(casoRC.pid);
          if (!carteraRC) {
            resultadosRC.push(`cartera ${casoRC.pid}: omitida (no existe una cartera con id ${casoRC.pid})`);
            asentarRC(casoRC.pid, 'No aplicó el renombre de la cartera',
              `${ORDEN_RC} En esta cartera (${casoRC.pid}): no existe una cartera con ese id. No se tocó nada.`);
          } else if (carteraRC.name === casoRC.nuevo) {
            resultadosRC.push(`cartera ${casoRC.pid}: verificada (ya se llamaba «${casoRC.nuevo}», sin cambios)`);
            asentarRC(casoRC.pid, 'Verificó el renombre de la cartera',
              `${ORDEN_RC} En esta cartera (${casoRC.pid}): ya se llamaba «${casoRC.nuevo}»; este ajuste solo lo verificó y no movió nada.`);
          } else if (carteraRC.name === casoRC.antes) {
            const updRC = db.prepare('UPDATE portfolios SET name = ? WHERE id = ? AND name = ?')
              .run(casoRC.nuevo, casoRC.pid, casoRC.antes);
            if (updRC.changes !== 1) throw new Error(`el renombre no afectó exactamente un renglón (afectó ${updRC.changes})`);
            const despuesRC = db.prepare('SELECT name FROM portfolios WHERE id = ?').get(casoRC.pid);
            if (!despuesRC || despuesRC.name !== casoRC.nuevo) throw new Error('la verificación posterior al renombre no cuadró');
            resultadosRC.push(`cartera ${casoRC.pid}: renombrada de «${casoRC.antes}» a «${casoRC.nuevo}»`);
            asentarRC(casoRC.pid, 'Renombró la cartera',
              `${ORDEN_RC} En esta cartera (${casoRC.pid}): se llamaba exactamente «${casoRC.antes}» y quedó renombrada a «${casoRC.nuevo}», verificado tras el cambio. Solo cambió el nombre de la cartera.`);
          } else {
            resultadosRC.push(`cartera ${casoRC.pid}: omitida (se llama «${carteraRC.name}» y no «${casoRC.antes}»)`);
            asentarRC(casoRC.pid, 'No aplicó el renombre de la cartera',
              `${ORDEN_RC} En esta cartera (${casoRC.pid}): se llama «${carteraRC.name}» y este ajuste solo aplica si se llama exactamente «${casoRC.antes}». No se tocó nada: la cartera sigue con su nombre actual.`);
          }
          db.exec(`RELEASE ${spRC}`);
        } catch (eP) {
          try { db.exec(`ROLLBACK TO ${spRC}`); db.exec(`RELEASE ${spRC}`); } catch (eRb) { /* la causa original manda */ }
          resultadosRC.push(`cartera ${casoRC.pid}: omitida (error al procesarla: ${eP && eP.message})`);
          try {
            asentarRC(casoRC.pid, 'No aplicó el renombre de la cartera',
              `${ORDEN_RC} En esta cartera (${casoRC.pid}): error al procesarla (${eP && eP.message}); se revirtió solo esta cartera y sigue con su nombre actual.`);
          } catch (eA) {
            console.error(`[fix-renombre-carteras] Tampoco se pudo asentar el error de la cartera ${casoRC.pid}:`, eA && eA.message);
          }
        }
      }
      db.tx(() => {
        db.prepare('UPDATE config SET value = ? WHERE key = ?')
          .run(`aplicado 2026-12-31: ${resultadosRC.join('; ')}`, MARCA_FIX_RC);
      });
      console.log(`[fix-renombre-carteras] ${resultadosRC.join(' · ')}`);
    } catch (e) {
      console.error('[fix-renombre-carteras] Error al verificar los renombres:', e && e.message);
      try {
        db.tx(() => {
          for (const casoRC of CASOS_RC) {
            asentarRC(casoRC.pid, 'No aplicó el renombre de la cartera',
              `${ORDEN_RC} Motivo: error interno al verificar los renombres (${e && e.message}). Las carteras quedan como sigue: ${resultadosRC.length ? resultadosRC.join('; ') : 'no se alcanzó a procesar ninguna'}.`);
          }
          db.prepare('UPDATE config SET value = ? WHERE key = ?')
            .run(`no aplicado 2026-12-31: error interno al verificar (${e && e.message}); procesadas antes del error: ${resultadosRC.length ? resultadosRC.join('; ') : 'ninguna'}`, MARCA_FIX_RC);
        });
      } catch (e2) {
        console.error('[fix-renombre-carteras] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}
// =====================================================================
// FIX ÚNICO 2026-12-31 (fix_pago_judith_20261231): PAGO FALTANTE
// DEL 2026-12-24 DE JUDITH DEL CARMEN DOMINGUEZ POSADA
// (cliente 316, cartera 8 «Semanal Minatitlán»).
//
// Orden de Víctor (2026-12-31): agregar el pago de $950.00 del
// 2026-12-24 de Judith Del Carmen Dominguez Posada, que la app
// no trae.
//
// ESTADO VERIFICADO EN VIVO de su crédito (Semanal): monto
// otorgado $5,000.00, desembolso 2026-11-27, total $7,600.00,
// cuota $950.00, día de pago viernes, pagado $4,750.00, saldo
// EXACTO $2,850.00, activo. Sus pagos existentes, TODOS por
// transferencia: 2026-12-04 $1,900.00 · 2026-12-11 $950.00 ·
// 2026-12-18 $950.00 · 2026-12-31 $950.00 (folio #8174). NO
// tiene pago el 2026-12-24.
//
// PARTIDA 1 — EL PAGO: se inserta el pago de $950.00 con
// day_key 2026-12-24, método TRANSFERENCIA, como captura real
// (applied=1, desglose todo en transferencia, con su «saldo
// de antes» y «cuotas de antes»). Cronológicamente su «saldo
// de antes» es $3,800.00 (tras los pagos del 04, 11 y 18/12),
// y la cadena del pago POSTERIOR del 2026-12-31 (#8174) se
// repara: su «saldo de antes» baja de $2,850.00 a $1,900.00.
// Resultado: pagado $5,700.00, saldo $1,900.00, le restan 2
// pagos. Si ese día trajera marca de «sin pago», se quita
// como hace la app al registrar un pago.
//
// PARTIDA 2 — ENTREGA DEL 2026-12-24: el corte de ese día de
// la cartera 8 está cerrado con recaudado $8,520.00 (9
// pagos), «Entrega de lo recolectado» de $8,520.00 y saldo
// $0. Si la partida 1 aplicó, esa entrega se ajusta de
// $8,520.00 a $9,470.00, solo si existe exactamente una y su
// monto actual es $8,520.00; si no, se omite y se dice.
// Resultado esperado: Corte del 2026-12-24 de la cartera 8
// en $9,470.00 recaudados, 10 pagos, entrega $9,470.00 y
// saldo $0.
//
// GUARDIAS: el crédito se localiza por su registro verificado
// (cliente 316) en la cartera 8 y se exige que coincida
// EXACTAMENTE con el estado verificado: nombre, tipo Semanal
// (los registros sin tipo se tratan como semanales), factor
// 1.52 si lo trae guardado, desembolso 2026-11-27, monto
// otorgado $5,000.00, cuota $950.00, saldo $2,850.00, activo
// (sin terminar), su historia de pagos aplicados EXACTA (los
// 4 pagos de arriba, todos por transferencia, sin registros
// sin aplicar, sin condonaciones y sin marca de adelanto el
// 2026-12-24) y su cadena de «saldo de antes» continua desde
// su total de $7,600.00 hasta su saldo; y que NO exista ya un
// pago aplicado el 2026-12-24. Cada partida corre con su
// propio SAVEPOINT: la que no cumpla se OMITE sola, con su
// causa exacta en la bitácora de la cartera 8, y la otra
// aplica. El veredicto completo (con el folio del pago
// creado y el saldo resultante) queda en la bitácora de la
// cartera 8 (general y de la clienta) en la misma
// transacción que el texto final de la marca, porque los
// logs de Render no son accesibles.
//
// EJECUCIÓN ÚNICA: este fix RECLAMA su marca en config con
// un INSERT OR IGNORE atómico y confirmado ANTES de hacer
// cualquier otra cosa: si la marca ya existe, el bloque no
// hace nada (ni la operación ni el veredicto se repiten). NO
// se abre ni se cierra ninguna caja, no se toca a ningún
// otro cliente ni cartera, ni otros movimientos o
// desembolsos, ni condonaciones, ni marcas de adelanto.
// Corre UNA sola vez (marca en config). SW a v100.
{
  const MARCA_FIX_J = 'fix_pago_judith_20261231';
  const reclamoJ = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(MARCA_FIX_J,
    'reclamado 2026-12-31: un arranque tomó este fix; el veredicto queda asentado en la bitácora de la cartera 8 y este fix no se reintenta solo');
  if (reclamoJ.changes === 1) {
    const PID_J = 8;
    const DIA_J = '2026-12-24';
    const CLI_J = 316;
    const NOMBRE_J = 'Judith Del Carmen Dominguez Posada';
    const PAGO_J = 95000;
    // Datos EXACTOS verificados de su crédito Semanal.
    const CREDITO_J = { fechaDesembolso: '2026-11-27', monto: 500000, total: 760000, cuota: 95000, saldo: 285000 };
    // Su historia EXACTA de pagos aplicados, en orden cronológico,
    // todos por transferencia.
    const HISTORIA_J = [
      { dia: '2026-12-04', monto: 190000 },
      { dia: '2026-12-11', monto: 95000 },
      { dia: '2026-12-18', monto: 95000 },
      { dia: '2026-12-31', monto: 95000 },
    ];
    const SALDO_ANTES_NUEVO_J = 380000;
    const SALDO_NUEVO_J = 190000;
    const ENTREGA_J = { antes: 852000, despues: 947000 };
    const TOTAL_PARTIDAS_J = 2;
    const victorJ = db.prepare("SELECT id FROM users WHERE username = 'victor'").get();
    const uidJ = victorJ ? victorJ.id : null;
    const dineroJ = (cents) => '$' + (Number(cents) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const normJ = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const distJ = (a, b) => {
      const m = a.length, n = b.length;
      if (Math.abs(m - n) > 2) return 99;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[n];
    };
    const asentarGralJ = (accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidJ, 'victor', PID_J, null, accion, detalle);
    };
    const asentarCliJ = (accion, detalle) => {
      db.prepare('INSERT INTO actividad (user_id, username, portfolio_id, client_id, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uidJ, 'victor', PID_J, CLI_J, accion, detalle);
    };
    const asentarFinalJ = (accion, detalle, marcaValor) => {
      asentarGralJ(accion, detalle);
      db.prepare('UPDATE config SET value = ? WHERE key = ?').run(marcaValor, MARCA_FIX_J);
    };
    // Cadena completa de pagos aplicados de la clienta, en orden
    // cronológico de cadena.
    const cadenaJ = () => db.prepare('SELECT id, day_key, amount_cents, metodo, saldo_antes_cents, cuotas_antes FROM payments WHERE client_id = ? AND applied = 1 ORDER BY day_key, id').all(CLI_J);
    // Recorre la cadena desde el total del crédito: cada pago debe
    // traer su «saldo de antes» igual al saldo corrido y el recorrido
    // debe cerrar en saldoEsperado. Devuelve '' si la cadena es
    // continua, o la causa si no se puede garantizar.
    const tramoJ = (pagos, saldoEsperado) => {
      let corre = CREDITO_J.total;
      for (const p of pagos) {
        if (p.saldo_antes_cents == null) return `su pago #${p.id} del ${p.day_key} no trae «saldo de antes» asentado: no se puede garantizar su cadena`;
        if (p.saldo_antes_cents !== corre) return `su pago #${p.id} del ${p.day_key} trae «saldo de antes» ${dineroJ(p.saldo_antes_cents)} y correspondería ${dineroJ(corre)} (su cadena no baja pareja): no se puede garantizar su cadena`;
        corre -= p.amount_cents;
      }
      if (corre !== saldoEsperado) return `su cadena no cierra contra su saldo (cerraría en ${dineroJ(corre)} y su saldo es ${dineroJ(saldoEsperado)}): no se puede garantizar y no se toca`;
      return '';
    };
    try {
      const antesJ = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_J);
      const cajaJ = db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(PID_J);
      const aplicadasJ = [], saltadasJ = [];
      let folioJ = null;
      db.tx(() => {
        // ============ Guardias de la partida 1 (el pago) ============
        let razon = '';
        const cli = db.prepare('SELECT * FROM clients WHERE id = ?').get(CLI_J);
        if (!cli) razon = `no existe el cliente ${CLI_J} en la base: no es el caso verificado`;
        else if (cli.portfolio_id !== PID_J) razon = `el cliente ${CLI_J} está en la cartera ${cli.portfolio_id} y no en la 8: no es el caso verificado`;
        else if (!(normJ(cli.name) === normJ(NOMBRE_J) || distJ(normJ(cli.name), normJ(NOMBRE_J)) <= 2)) razon = `el cliente ${CLI_J} se llama «${cli.name}» y no «${NOMBRE_J}»: no es el caso verificado`;
        else if (cli.tipo_credito && cli.tipo_credito !== 'semanal') razon = `su crédito es de tipo «${cli.tipo_credito}» y el verificado es Semanal: no se toca`;
        else if (cli.factor != null && Number.isFinite(Number(cli.factor)) && Math.abs(Number(cli.factor) - 1.52) > 0.001) razon = `su crédito trae factor ${cli.factor} y el verificado es 1.52 (52%): no se toca`;
        else if (cli.fecha_desembolso !== CREDITO_J.fechaDesembolso) razon = `su desembolso es ${cli.fecha_desembolso} y no ${CREDITO_J.fechaDesembolso} (el verificado): algo cambió después de la verificación`;
        else if (cli.monto_otorgado_cents !== CREDITO_J.monto) razon = `su monto otorgado es ${dineroJ(cli.monto_otorgado_cents)} y no ${dineroJ(CREDITO_J.monto)} (el verificado): algo cambió después de la verificación`;
        else if (cli.cuota_cents !== CREDITO_J.cuota) razon = `su cuota es ${dineroJ(cli.cuota_cents)} y no ${dineroJ(CREDITO_J.cuota)} (la verificada): algo cambió después de la verificación`;
        else if (cli.termino_day_key) razon = `ese crédito ya terminó (el ${cli.termino_day_key}) y no se toca`;
        else if (cli.saldo_cents !== CREDITO_J.saldo) razon = `su saldo vivo es ${dineroJ(cli.saldo_cents)} y no ${dineroJ(CREDITO_J.saldo)} (el verificado): algo cambió después de la verificación`;
        if (!razon) {
          const sinAplicar = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE client_id = ? AND applied != 1').get(CLI_J).n;
          if (sinAplicar > 0) razon = `ese crédito trae ${sinAplicar} registro(s) de pago sin aplicar y el caso verificado trae solo sus 4 pagos aplicados: no se puede garantizar su cadena y no se toca`;
        }
        if (!razon) {
          const pagos = cadenaJ();
          if (pagos.length !== HISTORIA_J.length) razon = `ese crédito trae ${pagos.length} pago(s) aplicado(s) y el caso verificado trae exactamente 4: no se toca`;
          else {
            for (let i = 0; i < HISTORIA_J.length; i++) {
              const p = pagos[i], h = HISTORIA_J[i];
              if (p.day_key !== h.dia || p.amount_cents !== h.monto) { razon = `su pago aplicado #${p.id} es del ${p.day_key} por ${dineroJ(p.amount_cents)} y el verificado en ese lugar de su historia es del ${h.dia} por ${dineroJ(h.monto)}: algo cambió después de la verificación`; break; }
              if (p.metodo !== 'transferencia') { razon = `su pago #${p.id} del ${p.day_key} trae método «${p.metodo || '—'}» y el verificado es transferencia: algo cambió después de la verificación`; break; }
            }
            if (!razon && pagos.some((p) => p.day_key === DIA_J)) razon = `ese crédito YA trae un pago aplicado el ${DIA_J}: no se duplica`;
            if (!razon) {
              const mal = tramoJ(pagos, CREDITO_J.saldo);
              if (mal) razon = mal;
            }
            if (!razon) {
              const previos = pagos.filter((p) => p.day_key < DIA_J).reduce((s, p) => s + p.amount_cents, 0);
              if (CREDITO_J.total - previos !== SALDO_ANTES_NUEVO_J) razon = `su «saldo de antes» para el pago del ${DIA_J} sería ${dineroJ(CREDITO_J.total - previos)} y no ${dineroJ(SALDO_ANTES_NUEVO_J)} (el verificado): algo cambió después de la verificación`;
            }
            if (!razon) {
              const nCond = db.prepare('SELECT COUNT(*) AS n FROM condonaciones WHERE client_id = ?').get(CLI_J).n;
              if (nCond > 0) razon = `ese crédito trae ${nCond} condonación(es) asentada(s) y el caso verificado es que no trae ninguna: no se toca`;
              else {
                const adelDia = db.prepare('SELECT COUNT(*) AS n FROM adelantos WHERE client_id = ? AND day_key = ?').get(CLI_J, DIA_J).n;
                if (adelDia > 0) razon = `ese crédito trae marca de adelanto el ${DIA_J} y el caso verificado es un pago con dinero de ese día: no se toca`;
              }
            }
          }
        }
        // ============ Partida 1: el pago del 2026-12-24 ============
        let pagoAplicado = false;
        if (razon) {
          saltadasJ.push(`${NOMBRE_J} (pago del ${DIA_J}) — ${razon}`);
          asentarCliJ('No aplicó el pago faltante del 2026-12-24',
            `Orden de Víctor (2026-12-31): registrar el pago de ${dineroJ(PAGO_J)} del ${DIA_J} de ${NOMBRE_J} (cliente ${CLI_J}, cartera 8), por transferencia, que la app no trae. No aplicado: ${razon}. No se registró ningún pago suyo y su saldo sigue como estaba.`);
        } else {
          const spJ = 'sp_j_pago';
          db.exec(`SAVEPOINT ${spJ}`);
          try {
            const cuotasAntesNuevo = Math.round((SALDO_ANTES_NUEVO_J / CREDITO_J.cuota) * 100) / 100;
            const infoPago = db.prepare("INSERT INTO payments (client_id, portfolio_id, day_key, amount_cents, applied, lat, lng, metodo, saldo_antes_cents, cuotas_antes, descripcion, efectivo_cents, transferencia_cents, user_id) VALUES (?, ?, ?, ?, 1, NULL, NULL, 'transferencia', ?, ?, NULL, 0, ?, ?)")
              .run(CLI_J, PID_J, DIA_J, PAGO_J, SALDO_ANTES_NUEVO_J, cuotasAntesNuevo, PAGO_J, uidJ);
            folioJ = Number(infoPago.lastInsertRowid);
            // Reparar la cadena de los pagos POSTERIORES al insertado
            // (el del 2026-12-31): su «saldo de antes» baja el monto
            // del pago insertado.
            const posts = db.prepare('SELECT id, day_key, amount_cents, saldo_antes_cents FROM payments WHERE client_id = ? AND applied = 1 AND day_key > ? ORDER BY day_key, id').all(CLI_J, DIA_J);
            const updCad = db.prepare('UPDATE payments SET saldo_antes_cents = ?, cuotas_antes = ? WHERE id = ?');
            let reparados = 0;
            for (const p of posts) {
              const nuevoAntes = p.saldo_antes_cents - PAGO_J;
              updCad.run(nuevoAntes, Math.round((nuevoAntes / CREDITO_J.cuota) * 100) / 100, p.id);
              reparados++;
            }
            const marcasQuitadas = db.prepare('DELETE FROM no_payments WHERE client_id = ? AND day_key = ?').run(CLI_J, DIA_J).changes;
            const cuotasFinal = Math.round((SALDO_NUEVO_J / CREDITO_J.cuota) * 100) / 100;
            db.prepare('UPDATE clients SET saldo_cents = ?, cuotas_restantes = ? WHERE id = ?').run(SALDO_NUEVO_J, cuotasFinal, CLI_J);
            // ---------- Reverificación ----------
            const cliN = db.prepare('SELECT * FROM clients WHERE id = ?').get(CLI_J);
            if (!cliN || cliN.saldo_cents !== SALDO_NUEVO_J) throw new Error(`su saldo quedó en ${cliN ? dineroJ(cliN.saldo_cents) : '—'} y no en ${dineroJ(SALDO_NUEVO_J)}`);
            const reg = db.prepare('SELECT * FROM payments WHERE id = ?').get(folioJ);
            if (!reg || reg.client_id !== CLI_J || reg.portfolio_id !== PID_J || reg.day_key !== DIA_J || reg.amount_cents !== PAGO_J || reg.applied !== 1 || reg.metodo !== 'transferencia') throw new Error(`el pago insertado (folio #${folioJ}) no quedó registrado como debía`);
            if (reg.saldo_antes_cents !== SALDO_ANTES_NUEVO_J) throw new Error(`el pago insertado trae «saldo de antes» ${dineroJ(reg.saldo_antes_cents)} y no ${dineroJ(SALDO_ANTES_NUEVO_J)}`);
            if ((reg.transferencia_cents || 0) !== PAGO_J || (reg.efectivo_cents || 0) !== 0) throw new Error('el pago insertado no trae su desglose todo en transferencia');
            const malN = tramoJ(cadenaJ(), SALDO_NUEVO_J);
            if (malN) throw new Error(`su cadena recalculada no cierra: ${malN}`);
            const quedanMarcas = db.prepare('SELECT COUNT(*) AS n FROM no_payments WHERE client_id = ? AND day_key = ?').get(CLI_J, DIA_J).n;
            if (quedanMarcas !== 0) throw new Error(`aún quedan ${quedanMarcas} marca(s) de no pago suyas del ${DIA_J}`);
            asentarCliJ('Registró el pago faltante del 2026-12-24',
              `Ajuste contra lo verificado en vivo (orden de Víctor, 2026-12-31): se registró su pago de ${dineroJ(PAGO_J)} del ${DIA_J}, por transferencia (folio #${folioJ}), sobre su crédito Semanal (cliente ${CLI_J}: monto otorgado ${dineroJ(CREDITO_J.monto)}, desembolso ${CREDITO_J.fechaDesembolso}, total ${dineroJ(CREDITO_J.total)}, cuota ${dineroJ(CREDITO_J.cuota)}), que la app no traía. Saldo: de ${dineroJ(CREDITO_J.saldo)} a ${dineroJ(SALDO_NUEVO_J)}; le restan 2 pagos.${reparados ? ` Se reparó el «saldo de antes» de ${reparados} pago(s) posteriores suyos (el del 2026-12-31 bajó de ${dineroJ(CREDITO_J.saldo)} a ${dineroJ(SALDO_NUEVO_J)}) para que su cadena siga continua.` : ''}${marcasQuitadas ? ` Se quitaron ${marcasQuitadas} marca(s) de no pago de ese día, como hace la app al registrar un pago.` : ''} No se tocó ningún otro pago suyo ni ningún otro crédito suyo.`);
            db.exec(`RELEASE ${spJ}`);
            pagoAplicado = true;
            aplicadasJ.push(`${NOMBRE_J}: pago de ${dineroJ(PAGO_J)} del ${DIA_J} registrado por transferencia (folio #${folioJ}) → saldo ${dineroJ(SALDO_NUEVO_J)}${reparados ? ` (cadena reparada en ${reparados} pago(s) posteriores)` : ''}`);
          } catch (eJ) {
            db.exec(`ROLLBACK TO ${spJ}`);
            db.exec(`RELEASE ${spJ}`);
            folioJ = null;
            const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eJ && eJ.message}`;
            saltadasJ.push(`${NOMBRE_J} (pago del ${DIA_J}) — ${causa}`);
            asentarCliJ('No aplicó el pago faltante del 2026-12-24',
              `Orden de Víctor (2026-12-31): registrar el pago de ${dineroJ(PAGO_J)} del ${DIA_J} de ${NOMBRE_J} (cliente ${CLI_J}, cartera 8), por transferencia, que la app no trae. No aplicado: ${causa}. No se registró ningún pago suyo y su saldo sigue como estaba.`);
          }
        }
        // ============ Partida 2: cuadre del 24/12 (entrega de lo recolectado) ============
        {
          let razonE = '';
          let movE = null;
          if (!pagoAplicado) razonE = 'el pago de Judith no aplicó en este ajuste: ajustar la entrega descuadraría el corte y no se toca';
          else {
            const filas = db.prepare("SELECT * FROM movimientos WHERE portfolio_id = ? AND day_key = ? AND tipo = 'egreso' AND descripcion = 'Entrega de lo recolectado'").all(PID_J, DIA_J);
            if (filas.length !== 1) razonE = `los egresos «Entrega de lo recolectado» del ${DIA_J} en la cartera 8 son ${filas.length} y el caso verificado es exactamente uno: no se toca`;
            else if (filas[0].monto_cents !== ENTREGA_J.antes) razonE = `la entrega del ${DIA_J} trae ${dineroJ(filas[0].monto_cents)} y no ${dineroJ(ENTREGA_J.antes)} (la verificada): algo cambió después de la verificación`;
            else movE = filas[0];
          }
          if (razonE) {
            saltadasJ.push(`Entrega de lo recolectado del ${DIA_J} — ${razonE}`);
            asentarGralJ('No aplicó una partida del ajuste del pago de Judith Del Carmen Dominguez Posada del 2026-12-24',
              `Orden de Víctor (2026-12-31): con los ${dineroJ(PAGO_J)} que entran al ${DIA_J} en este ajuste (el pago de ${NOMBRE_J}), la «Entrega de lo recolectado» de ese día de la cartera 8 pasa de ${dineroJ(ENTREGA_J.antes)} a ${dineroJ(ENTREGA_J.despues)} para que el corte siga en $0. No aplicado: ${razonE}. La entrega sigue en ${dineroJ(ENTREGA_J.antes)}.`);
          } else {
            const spE = 'sp_j_entrega24';
            db.exec(`SAVEPOINT ${spE}`);
            try {
              db.prepare('UPDATE movimientos SET monto_cents = ? WHERE id = ?').run(ENTREGA_J.despues, movE.id);
              const movN = db.prepare('SELECT * FROM movimientos WHERE id = ?').get(movE.id);
              if (!movN || movN.monto_cents !== ENTREGA_J.despues) throw new Error('la entrega no quedó con el monto nuevo');
              asentarGralJ('Ajustó la entrega de lo recolectado del 2026-12-24',
                `Ajuste del pago faltante de ${NOMBRE_J} (orden de Víctor, 2026-12-31): la «Entrega de lo recolectado» del ${DIA_J} de la cartera 8 pasó de ${dineroJ(ENTREGA_J.antes)} a ${dineroJ(ENTREGA_J.despues)}, para que el corte del ${DIA_J} siga cuadrando en $0 con el pago de ${dineroJ(PAGO_J)} asentado en este ajuste.`);
              db.exec(`RELEASE ${spE}`);
              aplicadasJ.push(`Entrega de lo recolectado del ${DIA_J}: de ${dineroJ(ENTREGA_J.antes)} a ${dineroJ(ENTREGA_J.despues)} (+${dineroJ(PAGO_J)}, el pago asentado) (el corte sigue en $0)`);
            } catch (eE) {
              db.exec(`ROLLBACK TO ${spE}`);
              db.exec(`RELEASE ${spE}`);
              const causa = `la verificación final no cuadró y se revirtió solo esta partida: ${eE && eE.message}`;
              saltadasJ.push(`Entrega de lo recolectado del ${DIA_J} — ${causa}`);
              asentarGralJ('No aplicó una partida del ajuste del pago de Judith Del Carmen Dominguez Posada del 2026-12-24',
                `Orden de Víctor (2026-12-31): la «Entrega de lo recolectado» del ${DIA_J} de la cartera 8 pasa a ${dineroJ(ENTREGA_J.despues)} para que el corte siga en $0. No aplicado: ${causa}. La entrega sigue en ${dineroJ(ENTREGA_J.antes)}.`);
            }
          }
        }
        // ---------- Veredicto general ----------
        const despuesJ = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(saldo_cents), 0) AS s FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL').get(PID_J);
        const detalleJ = [
          `Orden de Víctor (2026-12-31) sobre la cartera 8 (Semanal Minatitlán): registrar el pago de $950.00 del 2026-12-24 de Judith Del Carmen Dominguez Posada (cliente 316), por transferencia, que la app no trae. Su crédito Semanal verificado en vivo: monto otorgado $5,000.00, desembolso 2026-11-27, total $7,600.00, cuota $950.00, pagado $4,750.00 (2026-12-04 $1,900.00 · 2026-12-11 $950.00 · 2026-12-18 $950.00 · 2026-12-31 $950.00, todos por transferencia) y saldo $2,850.00, sin pago el 2026-12-24. El pago entra con «saldo de antes» $3,800.00 y la cadena de su pago posterior del 2026-12-31 se repara (su «saldo de antes» baja de $2,850.00 a $1,900.00): su saldo queda en $1,900.00 y le restan 2 pagos. La «Entrega de lo recolectado» del 2026-12-24 de la cartera 8 se ajusta por el pago para que el corte siga en $0 (con todo aplicado: de $8,520.00 a $9,470.00, y el corte queda en $9,470.00 recaudados y 10 pagos).`,
          `Aplicadas (${aplicadasJ.length} de ${TOTAL_PARTIDAS_J}): ${aplicadasJ.length ? aplicadasJ.join(' · ') : 'ninguna'}.`,
          saltadasJ.length ? `Omitidas (${saltadasJ.length}): ${saltadasJ.join(' · ')}.` : 'Sin partidas omitidas.',
          `Recaudado que cambia en el Corte del ${DIA_J} de la cartera 8: ${pagoAplicado ? `+${dineroJ(PAGO_J)} (un pago nuevo por transferencia)` : '$0.00'}.`,
          `Cartera 8 antes: ${antesJ.n} créditos activos, ${dineroJ(antesJ.s)} de saldo. Después: ${despuesJ.n} créditos activos, ${dineroJ(despuesJ.s)} de saldo${pagoAplicado ? ' (el saldo de la cartera baja exactamente el pago aplicado; el conteo de activos no cambia)' : ''}.`,
          `Caja de la cartera 8 al aplicar: ${cajaJ ? `abierta con día ${cajaJ.day_key}` : 'sin caja abierta'} (la del ${DIA_J} ya estaba cerrada; no se abrió ni se cerró ninguna caja).`,
          'No se tocó a ningún otro cliente, ni otra cartera, ni cajas, ni otros movimientos o desembolsos, ni condonaciones, ni marcas de adelanto.',
        ].join(' ');
        asentarFinalJ(aplicadasJ.length ? 'Aplicó el pago faltante de Judith Del Carmen Dominguez Posada del 2026-12-24' : 'No aplicó el pago faltante de Judith Del Carmen Dominguez Posada del 2026-12-24',
          detalleJ,
          aplicadasJ.length
            ? `aplicado 2026-12-31: ${aplicadasJ.length} de ${TOTAL_PARTIDAS_J} partidas del ajuste del pago de Judith Del Carmen Dominguez Posada (cliente 316) del 2026-12-24 por $950.00 en transferencia${folioJ ? ` (folio #${folioJ})` : ''}, según hayan aplicado, y la entrega de ese día según haya aplicado; omitidas: ${saltadasJ.length}; cartera 8 queda con ${despuesJ.n} activos y ${dineroJ(despuesJ.s)} de saldo`
            : `no aplicado 2026-12-31: ninguna partida del ajuste del pago de Judith Del Carmen Dominguez Posada cumplió sus guardias (${saltadasJ.map((s) => s.split(' — ')[0]).join(', ')}); cartera 8 queda con ${despuesJ.n} activos y ${dineroJ(despuesJ.s)} de saldo`);
        console.log(`[fix-pago-judith] Aplicadas ${aplicadasJ.length} de ${TOTAL_PARTIDAS_J}; omitidas ${saltadasJ.length}. Cartera 8: ${despuesJ.n} activos, ${dineroJ(despuesJ.s)}.`);
      });
    } catch (e) {
      console.error('[fix-pago-judith] Error al verificar/aplicar el ajuste:', e && e.message);
      try {
        db.tx(() => {
          asentarFinalJ('No aplicó el pago faltante de Judith Del Carmen Dominguez Posada del 2026-12-24',
            `Motivo: error interno al verificar/aplicar el ajuste (${e && e.message}). La transacción se revirtió completa: no se registró ningún pago ni se ajustó ningún movimiento y la cartera 8 sigue como estaba.`,
            `no aplicado 2026-12-31: error interno (${e && e.message}); transacción revertida`);
        });
      } catch (e2) {
        console.error('[fix-pago-judith] Tampoco se pudo asentar el veredicto:', e2 && e2.message);
      }
    }
  }
}
