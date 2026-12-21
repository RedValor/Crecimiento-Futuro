'use strict';

// ---------- Dinero ----------
function fmtMoney(cents) {
  const v = (Number(cents) || 0) / 100;
  return '$' + v.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function parsePesosToCents(str) {
  if (str === null || str === undefined) return null;
  const s = String(str).replace(/[$,\s]/g, '');
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}
// Cuotas pueden ser decimales (pagos incompletos): 1.7037, 6.55556...
function fmtCuotas(n) {
  const v = Number(n) || 0;
  if (Number.isInteger(v)) return String(v);
  return String(parseFloat(v.toFixed(5)));
}

// ---------- Fechas ----------
const TZ = 'America/Chihuahua';
function todayKey(date = new Date()) {
  // YYYY-MM-DD en la zona horaria de Chihuahua
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const p = {};
  for (const part of parts) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day}`;
}
function fmtFechaCorta(ymd) {
  if (!ymd) return '';
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
}
function fmtFechaLarga(ymd) {
  if (!ymd) return '';
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return new Intl.DateTimeFormat('es-MX', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(dt);
}

function fmtHora(tsUtc) {
  // Hora local (Chihuahua) de una marca guardada en UTC ('YYYY-MM-DD HH:MM:SS').
  if (!tsUtc) return '';
  const d = new Date(String(tsUtc).replace(' ', 'T') + 'Z');
  if (isNaN(d)) return '';
  return new Intl.DateTimeFormat('es-MX', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(d);
}
function fmtFechaHora(tsUtc) {
  // Fecha y hora local (Chihuahua) de una marca guardada en UTC.
  if (!tsUtc) return '';
  const d = new Date(String(tsUtc).replace(' ', 'T') + 'Z');
  if (isNaN(d)) return '';
  const fecha = new Intl.DateTimeFormat('es-MX', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);
  const hora = new Intl.DateTimeFormat('es-MX', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return `${fecha} ${hora}`;
}

// ---------- Semanas (lunes a domingo) ----------
function parseKey(ymd) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
}
function keyFromDate(dt) {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
function addDaysKey(ymd, n) {
  const dt = parseKey(ymd);
  dt.setUTCDate(dt.getUTCDate() + n);
  return keyFromDate(dt);
}
function weekStartKey(ymd) {
  const dt = parseKey(ymd);
  const offset = (dt.getUTCDay() + 6) % 7; // lunes = 0
  dt.setUTCDate(dt.getUTCDate() - offset);
  return keyFromDate(dt);
}
function weekEndKey(ymd) {
  return addDaysKey(weekStartKey(ymd), 6);
}

// ---------- Texto ----------
// Normaliza un nombre para comparar y buscar: minúsculas, sin acentos y
// con los espacios colapsados. Sirve para que «María López» y «maria
// lopez» se encuentren como la misma persona en el buscador de
// renovaciones y en el aviso de posible registro doble.
function normalizarTexto(s) {
  return String(s === null || s === undefined ? '' : s)
    .toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ').trim();
}

// ---------- HTML ----------
function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function waLink(phone, text) {
  const t = encodeURIComponent(text);
  const p = String(phone || '').replace(/\D/g, '');
  if (p) {
    const full = p.length === 10 ? '52' + p : p;
    return `https://wa.me/${full}?text=${t}`;
  }
  return `https://wa.me/?text=${t}`;
}

// ---------- Tipos de crédito de Crecimiento Futuro ----------
// Tres tipos, elegibles en cada alta o redesembolso. El asesor solo
// captura el monto otorgado; la app calcula el saldo total como
// monto × (1 + tasa) y cada pago como saldo ÷ nº de pagos, redondeando
// a centavos igual que siempre.
//   diario  : 25 pagos, de lunes a viernes, interés 37.5%.
//   semanal : 8 pagos (8 semanas), interés 52%; cada cliente elige su
//             día de pago de lunes a viernes.
//   2x15    : 15 pagos, dos pagos por semana, interés 57.5%; cada
//             cliente tiene DOS días de pago de lunes a viernes.
const TIPOS_CREDITO = {
  diario: { key: 'diario', label: 'Diario', tasa: 0.375, factor: 1.375, pagos: 25 },
  semanal: { key: 'semanal', label: 'Semanal', tasa: 0.52, factor: 1.52, pagos: 8 },
  '2x15': { key: '2x15', label: '2x15', tasa: 0.575, factor: 1.575, pagos: 15 },
};
function tipoCredito(key) {
  return TIPOS_CREDITO[key] || TIPOS_CREDITO.semanal;
}
// Tipos que ofrece la Nueva Venta según la cartera (Víctor, 2026-12-03;
// ajustado el 2026-12-21): la regla va por ID de cartera, NO por nombre
// — la cartera 7 se renombró de «Luis Nicida» a «Antonio Eslava» y la
// regla vieja, por nombre, dejó de reconocerla y la bajó a solo Diario.
// Por ID, un renombre futuro ya no rompe la regla.
//   · Cartera 7 (Antonio Eslava): SOLO Semanal y 2x15, SIN Diario.
//     Además su Semanal trae selector de interés: 52% (el de siempre)
//     o 44% preferencial (ver carteraSelectorTasaSemanal y
//     factorSemanalElegible); el 2x15 queda fijo en 57.5%.
//   · Cartera 8 (Rafaela Ficachi): los tres tipos, como siempre.
//   · Todas las demás — las actuales y cualquier futura — venden
//     únicamente DIARIO, sin selector de tipo y sin pedir día
//     específico, porque el Diario cobra de lunes a viernes.
// La regla se aplica en la interfaz y en el servidor: en las carteras
// de un solo tipo el servidor lo impone aunque la petición traiga
// otro; en las de varios tipos, uno fuera de su lista se rechaza.
const TIPOS_VENTA_POR_CARTERA = {
  7: ['semanal', '2x15'],
  8: ['diario', 'semanal', '2x15'],
};
function tiposVentaDe(portfolio) {
  const lista = portfolio ? TIPOS_VENTA_POR_CARTERA[Number(portfolio.id)] : null;
  return lista ? lista.slice() : ['diario'];
}
// ¿La cartera elige tipo al vender? (trae selector en la Nueva Venta y
// en la edición de venta, como antes con la regla por nombre).
function carteraTiposCompletos(portfolio) {
  return tiposVentaDe(portfolio).length > 1;
}
// Selector de interés del Semanal SOLO en la cartera 7 (Antonio
// Eslava, Víctor 2026-12-21): al vender un Semanal ahí se escoge la
// tasa — 52% (la de siempre, predeterminada) o 44% preferencial, la
// misma que ya traen guardada los créditos preferenciales de esa
// cartera (factor 1.44). El 2x15 NO trae selector: fijo en 57.5%.
function carteraSelectorTasaSemanal(portfolio) {
  return !!portfolio && Number(portfolio.id) === 7;
}
// Factor (1 + tasa) de la tasa pedida en ese selector: sin dato manda
// el 52% (1.52); «44» da 1.44; cualquier otro valor devuelve null y el
// servidor rechaza la venta.
function factorSemanalElegible(valor) {
  if (valor === undefined || valor === null || String(valor).trim() === '') return 1.52;
  const v = String(valor).trim();
  if (v === '52') return 1.52;
  if (v === '44') return 1.44;
  return null;
}
// Tipo guardado en un cliente/desembolso (los registros sin tipo se
// tratan como semanales, el tipo «de antes»).
function tipoDe(c) {
  return tipoCredito(c && c.tipo_credito);
}
// Factor del crédito (1 + tasa): el guardado por crédito si lo trae
// (tasa preferencial, ej. los Semanal de Luis Nicida al 44% → 1.44,
// confirmada por Víctor el 2026-12-03); si no, el de su tipo.
function factorDe(c) {
  const f = Number(c && c.factor);
  return Number.isFinite(f) && f > 0 ? f : tipoDe(c).factor;
}
// Los desembolsos son cantidades cerradas SIEMPRE (Víctor, 2026-12-06:
// «aquí no damos centavos»): todo monto otorgado se redondea al peso
// entero más cercano, traiga los centavos que traiga.
function ajustarMontoCerrado(cents) {
  return Math.round(cents / 100) * 100;
}

// Cálculo del crédito desde el monto otorgado. El tercer parámetro es
// el factor elegido cuando el tipo trae tasa elegible (el Semanal de
// la cartera 7 al 44% → 1.44); sin él manda el factor del tipo.
function creditoDesdeMonto(montoCents, tipoKey, factorElegido) {
  const t = tipoCredito(tipoKey);
  const f = Number(factorElegido);
  const factor = Number.isFinite(f) && f > 0 ? f : t.factor;
  const saldo = Math.round(montoCents * factor);
  const cuota = Math.round(saldo / t.pagos);
  return { saldoCents: saldo, cuotaCents: cuota, cuotas: t.pagos, tipo: t.key, tasa: Math.round((factor - 1) * 10000) / 10000, factor };
}
// Nº total de pagos del crédito de un cliente: el guardado al otorgarlo
// (total_pagos) o, si no lo trae, el de su tipo.
function totalPagosDe(c) {
  const n = Number(c && c.total_pagos);
  return Number.isFinite(n) && n > 0 ? n : tipoDe(c).pagos;
}
// Días de pago: 1 = lunes … 5 = viernes (sábado = 6, domingo = 0/7).
const DIAS_PAGO = [null, 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes'];
function diaPagoNombre(n) {
  return DIAS_PAGO[Number(n)] || '';
}
function diasPagoDe(c) {
  const t = tipoDe(c);
  if (t.key === 'diario') return [1, 2, 3, 4, 5];
  const dias = [];
  if (c && c.dia_pago) dias.push(Number(c.dia_pago));
  if (t.key === '2x15' && c && c.dia_pago2) dias.push(Number(c.dia_pago2));
  return dias;
}
function diasPagoLabel(c) {
  const t = tipoDe(c);
  if (t.key === 'diario') return 'Lunes a viernes';
  const dias = diasPagoDe(c).map(diaPagoNombre).filter(Boolean);
  return dias.length ? dias.join(' y ') : 'Sin día asignado';
}
const DIAS_PAGO_CORTO = [null, 'Lun', 'Mar', 'Mié', 'Jue', 'Vie'];
function diaPagoCorto(n) {
  return DIAS_PAGO_CORTO[Number(n)] || '';
}
// Marca visible de la tarjeta en Ventas: el día o los días en que le
// toca pagar a este cliente, en corto («Paga los jueves», «Paga Lun y
// Vie», «Diario · Lun a Vie»). Desde 2026-12-03 la lista de Ventas
// muestra a TODOS los clientes activos (instrucción de Víctor), así
// que la marca es la que dice de un vistazo cuándo le toca a cada uno,
// por si alguno quiere adelantar su pago en un día que no es el suyo.
function marcaDiasPago(c) {
  const t = tipoDe(c);
  if (t.key === 'diario') return 'Diario · Lun a Vie';
  const dias = diasPagoDe(c);
  if (!dias.length) return 'Sin día asignado';
  if (t.key === '2x15') return `Paga ${dias.map(diaPagoCorto).filter(Boolean).join(' y ')}`;
  return `Paga los ${diaPagoNombre(dias[0]).toLowerCase()}`;
}
// Etiqueta completa del crédito para tarjetas, estado de cuenta y PDF:
// «Semanal · 8 pagos · Pago los Martes», «2x15 · 15 pagos · Lunes y Jueves».
function etiquetaCredito(c) {
  const t = tipoDe(c);
  if (t.key === 'diario') return `${t.label} · ${totalPagosDe(c)} pagos · Lunes a viernes`;
  return `${t.label} · ${totalPagosDe(c)} pagos · ${diasPagoLabel(c)}`;
}
// Días festivos en que Crecimiento Futuro NO cobra (ningún tipo):
// las hojas de cartera de los asesores no traen columna para esos días
// (verificado en las hojas de Jennifer, Mayra y Daniel: falta el lunes
// 16-nov-2026, festivo de la Revolución, entre sus 35 columnas de
// fechas hábiles del 14-oct al 02-dic-2026; y en la de Virginia, con 90
// columnas del 28-jul al 02-dic-2026, faltan el 16-sep-2026,
// Independencia, y el mismo 16-nov). Sin columna = ese día no se cobra
// y tampoco corre como pago programado para el atraso.
const FESTIVOS = new Set(['2026-09-16', '2026-11-16', '2026-12-25', '2027-01-01']);
function esFestivo(dayKey) {
  return FESTIVOS.has(dayKey);
}
// ¿Le toca pagar a este cliente en el día dayKey (YYYY-MM-DD)?
// diario: todo día de lunes a viernes; semanal: solo su día elegido;
// 2x15: solo sus dos días. Sábado, domingo y festivos no cobra nadie.
function tocaPagar(c, dayKey) {
  if (!c || !dayKey) return false;
  if (esFestivo(dayKey)) return false;
  const wd = parseKey(dayKey).getUTCDay(); // 0 domingo … 6 sábado
  if (wd === 0 || wd === 6) return false;
  return diasPagoDe(c).includes(wd);
}

// ---------- Atraso acumulado y mora (regla de Crecimiento Futuro) ----------
// Confirmado por Víctor (2026-12-03): un cliente está EN MORA cuando va
// EN ATRASO, y el atraso se mide ACUMULADO a la fecha de corte, NO
// contando los días en que no pagó: los pagos dobles o triples cubren
// los días siguientes. Atraso (en pagos, puede ser fraccionario) =
//   pagos que ya debían ir − pagos equivalentes ya hechos,
// donde los programados se cuentan en los días que le toca pagar desde
// su primer pago hasta el corte (tope: el nº total de pagos de su
// crédito) y los hechos son (total del crédito − saldo actual) ÷ pago.
// Un cliente entra en mora cuando al cierre del día su acumulado queda
// por debajo de lo programado, y sale cuando se pone al corriente.
// CORTE (Víctor, 2026-12-03: «la mora cuéntala a partir de mañana»):
// las pantallas SIEMPRE invocan estas funciones con el día ANTERIOR al
// día en curso (el último día ya cerrado) como fecha de corte, nunca
// con hoy: el pago programado de hoy vence para efectos de mora recién
// mañana. Solo moraAlDia (cifras históricas de un cierre ya pasado,
// «Resumen de ayer» y cortes semanales) recibe el propio día del
// cierre, que es exactamente ese mismo corte visto al día siguiente.
// Total del crédito con el que nació el crédito actual del cliente:
// monto otorgado × factor del crédito (el suyo si trae tasa
// preferencial guardada; si no, el de su tipo — el total exacto de la fórmula
// de atraso: (total − saldo) ÷ pago). Ojo: en las hojas, el saldo de
// los créditos con cuota redondeada al peso (ej. $3,500 → pago $193
// en vez de $192.50) se construyó sobre pago × 25, que difiere $12.50
// del total exacto; aun así, los atrasos verificados contra las hojas
// (Nathanael: Maria de Rosario 8.05, Cynthia 0.05) salen con el total
// exacto, así que ese manda. Sin monto guardado: pago × nº de pagos.
function totalCreditoAtrasoDe(c) {
  if (c && c.monto_otorgado_cents != null) return Math.round(c.monto_otorgado_cents * factorDe(c));
  return (Number(c && c.cuota_cents) || 0) * totalPagosDe(c);
}
// Primer día en que le toca pagar: el primer día de pago de su tipo
// DESPUÉS del desembolso (para el diario, el siguiente día hábil).
// La ventana llega a 21 días: un Semanal cuyo único día cae en festivo
// la semana del desembolso (ej. miércoles 16-sep-2026) tiene su primer
// pago hasta 14 días después, y con 10 días la búsqueda fallaba y el
// cliente nunca entraba en mora (caso Dora Simota, cartera Rafaela).
function primerDiaPago(c) {
  if (!c || !c.fecha_desembolso) return null;
  for (let i = 1; i <= 21; i++) {
    const d = addDaysKey(c.fecha_desembolso, i);
    if (tocaPagar(c, d)) return d;
  }
  return null;
}
function pagosProgramados(c, dayKey) {
  const primero = primerDiaPago(c);
  if (!primero || !dayKey || dayKey < primero) return 0;
  const total = totalPagosDe(c);
  let n = 0;
  let d = primero;
  // Tope amplio de iteración: ningún crédito dura más de ~1 año.
  for (let i = 0; i < 400 && d <= dayKey && n < total; i++) {
    if (tocaPagar(c, d)) n++;
    d = addDaysKey(d, 1);
  }
  return n;
}
// Tolerancia en pagos: no marcar mora por centavos de redondeo.
const TOLERANCIA_ATRASO = 0.01;
function atrasoPagos(c, dayKey) {
  const cuota = Number(c && c.cuota_cents) || 0;
  if (cuota <= 0) return 0;
  const hechos = (totalCreditoAtrasoDe(c) - (Number(c.saldo_cents) || 0)) / cuota;
  return pagosProgramados(c, dayKey) - hechos;
}
function enAtraso(c, dayKey) {
  return atrasoPagos(c, dayKey) > TOLERANCIA_ATRASO;
}
// Nivel del semáforo por atraso: 0 = al corriente, 1 = atrasado,
// 2 = crítico (2 o más pagos de atraso).
function nivelAtraso(atraso) {
  return atraso >= 2 ? 2 : atraso > TOLERANCIA_ATRASO ? 1 : 0;
}
function fmtAtraso(a) {
  return String(Math.round((Number(a) || 0) * 100) / 100);
}
// Presentación del atraso EN PESOS (Víctor, 2026-12-03): en pantalla el
// atraso de un cliente se muestra como dinero — atraso en pagos × la
// cuota de SU crédito, con el formato de dinero de la app — y no como
// fracción de pagos («0.27 pagos de atraso» se lee «$45.00 de atraso»).
// Es SOLO presentación: el cálculo de la mora no cambia (sigue siendo
// el atraso acumulado en pagos, con el corte a ayer, y el monto de mora
// el saldo completo del cliente).
function fmtAtrasoPesos(atraso, cuotaCents) {
  return fmtMoney(Math.round((Number(atraso) || 0) * (Number(cuotaCents) || 0)));
}

// Forma de pago de un cobro: «efectivo» o «transferencia». Los pagos
// registrados antes de que existiera el dato (NULL) se tratan como efectivo.
function metodoPagoLabel(m) {
  return m === 'transferencia' ? 'Transferencia' : 'Efectivo';
}

// Desglose de un registro de pago: cuánto de su monto entró en efectivo
// y cuánto por transferencia. Desde el registro único por día (Víctor,
// 2026-12-03) el renglón guarda el desglose en sus columnas
// efectivo_cents / transferencia_cents, porque un registro fusionado
// puede sumar capturas de ambos métodos; los registros anteriores (sin
// desglose guardado) se deducen de su columna metodo, como siempre.
function desglosePago(p) {
  if (!p) return { efectivo: 0, transferencia: 0 };
  if (p.efectivo_cents != null || p.transferencia_cents != null) {
    return { efectivo: p.efectivo_cents || 0, transferencia: p.transferencia_cents || 0 };
  }
  return p.metodo === 'transferencia'
    ? { efectivo: 0, transferencia: p.amount_cents }
    : { efectivo: p.amount_cents, transferencia: 0 };
}

// Texto de la forma de pago de un registro, ya con su desglose: si el
// registro fusionado suma capturas de ambos métodos, lo dice («Efectivo
// y transferencia»); si es de un solo método, el de siempre.
function metodoPagoTexto(p) {
  const d = desglosePago(p);
  if (d.efectivo > 0 && d.transferencia > 0) return 'Efectivo y transferencia';
  if (d.transferencia > 0) return 'Transferencia';
  return 'Efectivo';
}

module.exports = { fmtMoney, parsePesosToCents, fmtCuotas, todayKey, fmtFechaCorta, fmtFechaLarga, fmtHora, fmtFechaHora, addDaysKey, weekStartKey, weekEndKey, parseKey, esc, waLink, creditoDesdeMonto, ajustarMontoCerrado, metodoPagoLabel, desglosePago, metodoPagoTexto, normalizarTexto, TIPOS_CREDITO, tipoCredito, carteraTiposCompletos, tiposVentaDe, carteraSelectorTasaSemanal, factorSemanalElegible, tipoDe, factorDe, totalPagosDe, DIAS_PAGO, diaPagoNombre, diaPagoCorto, diasPagoDe, diasPagoLabel, marcaDiasPago, etiquetaCredito, tocaPagar, FESTIVOS, esFestivo, totalCreditoAtrasoDe, primerDiaPago, pagosProgramados, TOLERANCIA_ATRASO, atrasoPagos, enAtraso, nivelAtraso, fmtAtraso, fmtAtrasoPesos };
