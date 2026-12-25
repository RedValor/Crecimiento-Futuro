'use strict';
const db = require('./db');
const { todayKey, weekStartKey, addDaysKey, tocaPagar, tipoDe, factorDe, atrasoPagos, enAtraso, desglosePago } = require('./util');

// Clientes activos al inicio del día: no terminaron antes de ese día.
function clientesActivosAlInicio(portfolioId, dayKey) {
  return db.prepare(
    `SELECT * FROM clients WHERE portfolio_id = ?
       AND (termino_day_key IS NULL OR termino_day_key >= ?)
     ORDER BY cuotas_restantes ASC, name ASC`
  ).all(portfolioId, dayKey);
}
function clientesActivos(portfolioId) {
  return db.prepare(
    `SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NULL
     ORDER BY cuotas_restantes ASC, name ASC`
  ).all(portfolioId);
}
function clientesTerminados(portfolioId) {
  return db.prepare(
    `SELECT * FROM clients WHERE portfolio_id = ? AND termino_day_key IS NOT NULL
     ORDER BY termino_day_key DESC, name ASC`
  ).all(portfolioId);
}
function pagosDelDia(portfolioId, dayKey) {
  return db.prepare(
    `SELECT p.*, c.name AS client_name, c.cuota_cents AS client_cuota, c.tipo_credito AS client_tipo, c.factor AS client_factor, u.display_name AS autor_nombre, u.role AS autor_rol
     FROM payments p JOIN clients c ON c.id = p.client_id
     LEFT JOIN users u ON u.id = p.user_id
     WHERE p.portfolio_id = ? AND p.day_key = ? ORDER BY p.id ASC`
  ).all(portfolioId, dayKey);
}
function marcasDelDia(portfolioId, dayKey) {
  return db.prepare(
    `SELECT n.*, c.name AS client_name, c.cuota_cents AS client_cuota, c.saldo_cents AS client_saldo
     FROM no_payments n JOIN clients c ON c.id = n.client_id
     WHERE n.portfolio_id = ? AND n.day_key = ? ORDER BY c.name ASC`
  ).all(portfolioId, dayKey);
}
function desembolsosDelDia(portfolioId, dayKey) {
  return db.prepare(
    `SELECT d.*, c.name AS client_name FROM disbursements d JOIN clients c ON c.id = d.client_id
     WHERE d.portfolio_id = ? AND d.day_key = ? ORDER BY d.id ASC`
  ).all(portfolioId, dayKey);
}
// Condonaciones del día: bajan la deuda del cliente pero ese dinero nunca
// entró, así que NO forman parte de pagos, recaudado ni caja. Se consultan
// aparte solo para mostrarlas en el Corte y en el estado de cuenta.
function condonacionesDelDia(portfolioId, dayKey) {
  return db.prepare(
    `SELECT cd.*, c.name AS client_name FROM condonaciones cd JOIN clients c ON c.id = cd.client_id
     WHERE cd.portfolio_id = ? AND cd.day_key = ? ORDER BY cd.id ASC`
  ).all(portfolioId, dayKey);
}
// Adelantos de un día: marcas de control (sin dinero) registradas ESE
// día de caja. La marca cubre al cliente EL MISMO DÍA en que se registra
// (corrección de Víctor, 2026-12-02: «el que no paga es el del día que
// está abierto la caja, no el siguiente»): ese día el cliente queda
// CUBIERTO («Pagado con adelanto»): su cuota sale de lo esperado, no
// cuenta como sin registrar ni como no pago, y su saldo NO se mueve (el
// adelanto es solo control, sin dinero). La marca no se arrastra a
// ningún día posterior: pasado su día queda solo como nota histórica.
// Las columnas estado/applied_day_key son del modelo anterior (la marca
// se aplicaba al abrir la siguiente caja) y ya NO se usan.
function adelantosDelDia(portfolioId, dayKey) {
  return db.prepare(
    `SELECT a.*, c.name AS client_name FROM adelantos a JOIN clients c ON c.id = a.client_id
     WHERE a.portfolio_id = ? AND a.day_key = ? ORDER BY a.id ASC`
  ).all(portfolioId, dayKey);
}
function diaCerrado(portfolioId, dayKey) {
  return !!db.prepare('SELECT 1 AS ok FROM day_closes WHERE portfolio_id = ? AND day_key = ?').get(portfolioId, dayKey);
}
// ================= Cajas explícitas por cartera (Víctor, 2026-12-02) =================
// La caja de cada cartera la abre y la cierra SOLO la cuenta maestra. El
// día de trabajo de la cartera es el day_key de su caja abierta: la caja
// no rueda a medianoche, así que ese sigue siendo «el día» aunque el
// calendario ya marque otra fecha. Sin caja abierta no hay día de
// trabajo (null) y no se puede registrar nada en esa cartera.
function cajaAbierta(portfolioId) {
  return db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1')
    .get(portfolioId) || null;
}
function diaDeTrabajo(portfolioId) {
  const c = cajaAbierta(portfolioId);
  return c ? c.day_key : null;
}
function cajaDelDia(portfolioId, dayKey) {
  return db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? AND day_key = ? ORDER BY id DESC LIMIT 1')
    .get(portfolioId, dayKey) || null;
}
// La caja más reciente de la cartera (la abierta si la hay; si no, la
// última que se cerró), o null si la cartera nunca ha tenido caja. La usa
// el panel «Resumen de carteras» para mostrar el resumen de la última
// caja cuando está cerrada.
function ultimaCaja(portfolioId) {
  return db.prepare('SELECT * FROM cajas WHERE portfolio_id = ? ORDER BY id DESC LIMIT 1')
    .get(portfolioId) || null;
}
function nombreUsuario(userId) {
  if (!userId) return null;
  const u = db.prepare('SELECT display_name, username FROM users WHERE id = ?').get(userId);
  return u ? (u.display_name || u.username) : null;
}
// Apertura de un día de una cartera (tabla cajas): a qué hora abrió
// Víctor la caja de ese día y quién la abrió. Devuelve null si ese día
// no tuvo caja (los días anteriores a esta función quedan así: su
// apertura se muestra «sin registro», nunca se inventa una hora).
function aperturaDelDia(portfolioId, dayKey) {
  const row = cajaDelDia(portfolioId, dayKey);
  if (!row) return null;
  return { opened_at: row.opened_at, usuario: nombreUsuario(row.opened_by) };
}
// Cierre del día de una cartera (tabla day_closes): hora exacta y quién
// cerró. Los cierres viejos no guardaron el usuario en day_closes: se
// busca en la bitácora, en el evento «Cerró el día» de esa cartera dentro
// de ese día (el día de Chihuahua va de las 06:00 UTC a las 06:00 UTC del
// día siguiente, igual que la página de bitácora).
function cierreDelDia(portfolioId, dayKey) {
  const row = db.prepare('SELECT * FROM day_closes WHERE portfolio_id = ? AND day_key = ?').get(portfolioId, dayKey);
  if (!row) {
    // Sin corte registrado pero con la caja de ese día cerrada (no debería
    // pasar: cerrar marca ambas cosas; queda como respaldo de lectura).
    const caja = cajaDelDia(portfolioId, dayKey);
    if (caja && caja.closed_at) return { closed_at: caja.closed_at, usuario: nombreUsuario(caja.closed_by) };
    return null;
  }
  let usuario = row.closed_by_name || null;
  if (!usuario && row.closed_by) {
    const u = db.prepare('SELECT display_name FROM users WHERE id = ?').get(row.closed_by);
    usuario = (u && u.display_name) || null;
  }
  if (!usuario) {
    const act = db.prepare(
      `SELECT user_id, username FROM actividad
       WHERE accion = 'Cerró el día' AND portfolio_id = ? AND ts >= ? AND ts < ?
       ORDER BY id ASC LIMIT 1`
    ).get(portfolioId, `${dayKey} 06:00:00`, `${addDaysKey(dayKey, 1)} 06:00:00`);
    if (act) {
      const u = act.user_id ? db.prepare('SELECT display_name FROM users WHERE id = ?').get(act.user_id) : null;
      usuario = (u && u.display_name) || act.username || null;
    }
  }
  return { closed_at: row.closed_at, usuario };
}

// Estadísticas completas de una cartera para un día (conciliación incluida).
function statsCartera(portfolio, dayKey) {
  const pid = portfolio.id;
  const activosInicio = clientesActivosAlInicio(pid, dayKey);
  const pagos = pagosDelDia(pid, dayKey);
  const marcas = marcasDelDia(pid, dayKey);
  const desembolsos = desembolsosDelDia(pid, dayKey);
  const activosAhora = clientesActivos(pid);
  const terminados = clientesTerminados(pid);
  const terminadosHoy = terminados.filter(c => c.termino_day_key === dayKey);
  const condonaciones = condonacionesDelDia(pid, dayKey);
  const condonadoCents = condonaciones.reduce((s, cd) => s + cd.amount_cents, 0);
  // Clientes cuyo crédito terminó ESE día por una condonación total: esa
  // venta ya quedó cerrada (Víctor, 2026-12-01), así que no cuentan como
  // «sin registrar» en ningún lado ni su cuota entra en lo esperado del
  // día, con el mismo criterio que quien desembolsó hoy.
  const condonadosTotalHoy = terminadosHoy.filter(c => c.termino_motivo === 'condonacion');

  // Crecimiento Futuro: lo que se espera cobrar hoy es SOLO de los
  // clientes a los que hoy les toca pagar según su tipo de crédito y
  // su(s) día(s) de pago (diario = lunes a viernes; semanal = su día;
  // 2x15 = sus dos días). Los demás activos no entran a lo esperado, a
  // «sin registrar» ni a los ajustes del día.
  const queTocanInicio = activosInicio.filter(c => tocaPagar(c, dayKey));
  const idsQueTocan = new Set(queTocanInicio.map(c => c.id));
  const sumaCuotasInicio = queTocanInicio.reduce((s, c) => s + c.cuota_cents, 0);
  const deltaDesembolsos = desembolsos.filter(d => idsQueTocan.has(d.client_id)).reduce((s, d) => s + (d.cuota_cents - (d.prev_cuota_cents || 0)), 0);
  const seIbaARecuperar = sumaCuotasInicio - deltaDesembolsos;
  const ajusteDesembolsos = desembolsos.filter(d => idsQueTocan.has(d.client_id)).reduce((s, d) => s + (d.prev_cuota_cents || 0), 0);
  // Cuotas que dejan de esperarse por las ventas condonadas hoy: solo las
  // de clientes activos al inicio del día que no pagaron ni desembolsaron
  // hoy (si pagó, su cuota sí se esperaba y se cobró; si desembolsó, su
  // cuota ya salió de lo esperado con el ajuste de desembolsos). Así la
  // conciliación sigue cerrando exacta: la cuota sale de lo esperado y
  // también de «sin registrar» al mismo tiempo.
  const idsActivosInicio = new Set(activosInicio.map(c => c.id));
  const idsConPagoAjuste = new Set(pagos.map(p => p.client_id));
  const idsConDesembolsoAjuste = new Set(desembolsos.map(d => d.client_id));
  const ajusteCondonaciones = condonadosTotalHoy
    .filter(c => idsQueTocan.has(c.id) && !idsConPagoAjuste.has(c.id) && !idsConDesembolsoAjuste.has(c.id))
    .reduce((s, c) => s + c.cuota_cents, 0);
  // ---------- Adelantos (marca de control, sin dinero) ----------
  // Los registrados HOY cubren HOY: quien tiene su marca hoy NO debía
  // pagar este día, así que su cuota sale de lo esperado con el mismo
  // criterio de los ajustes de arriba (solo si no pagó, no desembolsó
  // ni quedó condonado hoy: en esos casos su cuota ya se trató por otra
  // vía). Así la conciliación sigue cerrando exacta: la cuota sale de
  // lo esperado y el cliente también sale de «sin registrar».
  const adelantos = adelantosDelDia(pid, dayKey);
  const idsCubiertos = new Set(adelantos.map(a => a.client_id));
  const idsCondonadosTotal = new Set(condonadosTotalHoy.map(c => c.id));
  const ajusteAdelantos = queTocanInicio
    .filter(c => idsCubiertos.has(c.id) && !idsConPagoAjuste.has(c.id) && !idsConDesembolsoAjuste.has(c.id) && !idsCondonadosTotal.has(c.id))
    .reduce((s, c) => s + c.cuota_cents, 0);
  const esperado = seIbaARecuperar - ajusteDesembolsos - ajusteCondonaciones - ajusteAdelantos;

  const recaudado = pagos.reduce((s, p) => s + p.amount_cents, 0);
  // Desglose por forma de pago: cuánto del día entró en efectivo y cuánto
  // por transferencia. Sale del desglose guardado en cada registro
  // (efectivo_cents / transferencia_cents), porque un registro fusionado
  // puede sumar capturas de ambos métodos (registro único por día,
  // Víctor 2026-12-03); los registros sin desglose guardado se deducen
  // de su metodo, como siempre.
  const recaudadoTransferencia = pagos.reduce((s, p) => s + desglosePago(p).transferencia, 0);
  const recaudadoEfectivo = recaudado - recaudadoTransferencia;
  // Reparto de lo cobrado en capital e interés (Víctor, 2026-12-20): cada
  // pago se reparte con el factor del tipo de crédito de ese cliente
  // (Diario 1.375, Semanal 1.52, 2x15 1.575 o su factor guardado):
  // capital = pago ÷ factor; el interés es el resto, para que capital +
  // interés cierre exacto con lo recaudado.
  const capitalCobrado = Math.round(pagos.reduce((s, p) => s + p.amount_cents / factorDe({ tipo_credito: p.client_tipo, factor: p.client_factor }), 0));
  const interesCobrado = recaudado - capitalCobrado;
  const desembolsado = desembolsos.reduce((s, d) => s + d.monto_cents, 0);

  // Adelantos (continuación): un cliente queda «Pagado con adelanto»
  // hoy si su marca se registró hoy y él era cliente activo al inicio
  // del día. El adelanto NO es dinero: lo recuperado del día es solo lo
  // recaudado en pagos.
  const pagoPorCliente = {};
  for (const p of pagos) pagoPorCliente[p.client_id] = (pagoPorCliente[p.client_id] || 0) + p.amount_cents;
  const pagadosConAdelanto = queTocanInicio.filter(c => idsCubiertos.has(c.id)).map(c => c.id);
  const idsPagadosConAdelanto = new Set(pagadosConAdelanto);
  const recuperado = recaudado;

  // Quien está cubierto por adelanto hoy no puede contar como «No dio
  // pago»: ese día no le tocaba pagar.
  const sinPago = marcas.filter(m => m.reason === 'sin_pago' && !idsCubiertos.has(m.client_id));
  const moraCents = sinPago.reduce((s, m) => s + m.client_cuota, 0);

  // Faltas («No dio pago») de los últimos 30 días por cliente: se sigue
  // calculando y devolviendo (huella de la vista), pero en Crecimiento
  // Futuro el semáforo y la mora YA NO se definen por faltas.
  const faltasPorCliente = {};
  for (const r of db.prepare(
    `SELECT client_id, COUNT(*) AS n FROM no_payments
     WHERE portfolio_id = ? AND reason = 'sin_pago' AND day_key >= ?
     GROUP BY client_id`
  ).all(pid, addDaysKey(dayKey, -30))) {
    faltasPorCliente[r.client_id] = r.n;
  }

  // Semáforo y mora de Crecimiento Futuro (regla confirmada por Víctor
  // el 2026-12-03): un cliente está EN MORA cuando va EN ATRASO, y el
  // atraso es ACUMULADO: pagos que ya debían ir según su(s) día(s) de
  // pago (tope: el nº total de pagos de su crédito) menos los pagos
  // equivalentes ya hechos ((total − saldo) ÷ pago).
  // NO se cuentan los días en 0: un pago doble o triple cubre los días
  // siguientes. El cliente entra en mora cuando al cierre del día su
  // acumulado queda por debajo de lo programado y sale al ponerse al
  // corriente. Semáforo: atraso > 0 = Atrasado; 2 o más pagos de atraso
  // = Crítico. La mora de la cartera (indicador de la vista de cartera,
  // del menú lateral y de la tarjeta del inicio) es el SALDO COMPLETO
  // de los clientes en atraso ÷ saldo total por recaudar. Es distinta
  // de moraCents (solo la cuota de los marcados hoy «No dio pago»), que
  // es la que usan el Resumen general y la conciliación del día.
  //
  // CORTE DE LA MORA: SIEMPRE AL CIERRE DE AYER (instrucción de Víctor,
  // 2026-12-03: «la mora cuéntala a partir de mañana»). Los pagos
  // programados se cuentan hasta el día ANTERIOR al día en pantalla
  // (el último día ya cerrado), NUNCA incluyendo el día en curso: el
  // pago de hoy vence para efectos de mora recién mañana, así que en
  // la mañana, antes de cobrar, la mora que se ve es la del cierre de
  // ayer y no se dispara con el pago programado de hoy aún sin cobrar.
  // Si hoy no paga, mañana sí aparece en mora. Los «hechos» siguen
  // saliendo del saldo actual: un pago registrado hoy sí baja el atraso
  // hoy mismo (el cliente se puso al corriente). El «Resumen de ayer»
  // (moraAlDia con el día del cierre) ya medía así y no cambia.
  const corteMora = addDaysKey(dayKey, -1);
  const atrasoPorCliente = {};
  for (const c of activosAhora) atrasoPorCliente[c.id] = atrasoPagos(c, corteMora);
  const clientesEnMora = activosAhora.filter(c => enAtraso(c, corteMora));
  const moraSaldoCents = clientesEnMora.reduce((s, c) => s + c.saldo_cents, 0);
  const moraClientes = clientesEnMora.length;
  // La lista de esos clientes, para la vista «Clientes en mora» (la que
  // abren el menú lateral y el Resumen del día): con su atraso en pagos
  // y ordenada primero los Críticos (2 o más pagos de atraso), luego
  // por más atraso y luego por mayor saldo. Sale del MISMO cálculo del
  // indicador (moraSaldoCents / moraClientes / pctMoraSaldo), así que
  // la vista siempre cuadra con la cifra que ya se muestra.
  const enMora = clientesEnMora
    .map(c => ({ ...c, atraso: atrasoPorCliente[c.id] || 0, faltas: faltasPorCliente[c.id] || 0 }))
    .sort((a, b) => ((b.atraso >= 2) - (a.atraso >= 2)) || (b.atraso - a.atraso) || (b.saldo_cents - a.saldo_cents));

  const conPago = new Set(pagos.map(p => p.client_id));
  const conMarca = new Set(marcas.map(m => m.client_id));
  // Quien recibió un desembolso ese día (crédito nuevo o redesembolso) ya
  // quedó atendido: no cuenta como «sin registrar», igual que su cuota no
  // entra en lo esperado del día (ver ajusteDesembolsos).
  const conDesembolso = new Set(desembolsos.map(d => d.client_id));
  // Quien quedó condonado por completo hoy tampoco es «sin registrar»:
  // su venta ya se cerró con la condonación (ver condonadosTotalHoy).
  const conCondonadoTotal = new Set(condonadosTotalHoy.map(c => c.id));
  const sinRegistrar = queTocanInicio.filter(c => !conPago.has(c.id) && !conMarca.has(c.id) && !conDesembolso.has(c.id) && !conCondonadoTotal.has(c.id) && !idsPagadosConAdelanto.has(c.id));
  const sinRegistrarCents = sinRegistrar.reduce((s, c) => s + c.cuota_cents, 0);

  const saldoPorRecaudar = activosAhora.reduce((s, c) => s + c.saldo_cents, 0);
  // El capital de cada saldo se reparte con el factor de SU crédito
  // (el de su tipo: diario 1.375, semanal 1.52, 2x15 1.575; o el
  // guardado si trae tasa preferencial, ej. 1.44), no con uno solo.
  const capitalPorRecaudar = activosAhora.reduce((s, c) => s + Math.round(c.saldo_cents / factorDe(c)), 0);
  const interesPorRecaudar = saldoPorRecaudar - capitalPorRecaudar;

  const pctCobrado = esperado > 0 ? (recaudado / esperado) * 100 : 0;
  const pctMora = esperado > 0 ? (moraCents / esperado) * 100 : 0;
  const pctMoraSaldo = saldoPorRecaudar > 0 ? (moraSaldoCents / saldoPorRecaudar) * 100 : 0;

  return {
    portfolio,
    dayKey,
    cerrado: diaCerrado(pid, dayKey),
    caja: cajaAbierta(pid),
    apertura: aperturaDelDia(pid, dayKey),
    cierre: cierreDelDia(pid, dayKey),
    activosInicio,
    queTocanInicio,
    activosAhora,
    terminados,
    terminadosHoy,
    pagos,
    marcas,
    condonaciones,
    condonadoCents,
    adelantos,
    ajusteAdelantos,
    pagadosConAdelanto,
    recuperado,
    condonadosHoy: condonadosTotalHoy,
    ajusteCondonaciones,
    sinPago,
    desembolsaron: marcas.filter(m => m.reason === 'nuevo_desembolso'),
    desembolsos,
    sinRegistrar,
    sinRegistrarCents,
    faltasPorCliente,
    atrasoPorCliente,
    seIbaARecuperar,
    ajusteDesembolsos,
    esperado,
    recaudado,
    capitalCobrado,
    interesCobrado,
    recaudadoEfectivo,
    recaudadoTransferencia,
    desembolsado,
    moraCents,
    moraSaldoCents,
    pctMoraSaldo,
    moraClientes,
    enMora,
    saldoPorRecaudar,
    capitalPorRecaudar,
    interesPorRecaudar,
    pctCobrado,
    pctMora,
    conteos: {
      total: activosAhora.length + terminados.length,
      activos: activosAhora.length,
      aVisitar: queTocanInicio.length,
      visitados: queTocanInicio.length - sinRegistrar.length,
      terminados: terminados.length,
      terminadosHoy: terminadosHoy.length,
      // «Pagaron» incluye a los pagados con adelanto que no registraron
      // además un pago normal (esos ya cuentan en pagos.length).
      pagaron: pagos.length + pagadosConAdelanto.filter(id => !pagoPorCliente[id]).length,
      // Clientes con pago real hoy y clientes que tocaban hoy según la
      // conciliación (para el «Pagos: X de Y» del Resumen de carteras,
      // Víctor 2026-12-25): el denominador descuenta a quienes hoy
      // desembolsaron, quedaron condonados por completo o cubiertos
      // por adelanto, igual que el esperado en dinero; el numerador
      // cuenta solo pagos de esa misma base (en CF un pago adelantado
      // de un día que no tocaba entra en el recaudo, no en este conteo,
      // para que nunca salga más de cuántos).
      pagaronClientes: [...conPago].filter(id => idsQueTocan.has(id)).length,
      esperados: queTocanInicio.length
        - queTocanInicio.filter(c => conDesembolso.has(c.id)).length
        - condonadosTotalHoy.filter(c => idsQueTocan.has(c.id) && !idsConPagoAjuste.has(c.id) && !idsConDesembolsoAjuste.has(c.id)).length
        - queTocanInicio.filter(c => idsCubiertos.has(c.id) && !idsConPagoAjuste.has(c.id) && !idsConDesembolsoAjuste.has(c.id) && !idsCondonadosTotal.has(c.id)).length,
      noDieronPago: sinPago.length,
      sinRegistrar: sinRegistrar.length,
      desembolsaron: desembolsos.length,
      condonadosHoy: condonadosTotalHoy.length,
      conAdelanto: pagadosConAdelanto.length,
    },
  };
}

function resumenGeneral(dayKey) {
  const portfolios = db.prepare('SELECT * FROM portfolios ORDER BY id').all();
  // El «hoy» de cada cartera es el día de su caja abierta (la caja no
  // rueda a medianoche); solo si no tiene caja abierta se usa el día
  // pedido (el calendario). El global suma esos días por cartera.
  const porCartera = portfolios.map(p => statsCartera(p, diaDeTrabajo(p.id) || dayKey));
  const g = {
    name: 'Todas las carteras',
    saldoPorRecaudar: 0, capitalPorRecaudar: 0, interesPorRecaudar: 0,
    seIbaARecuperar: 0, ajusteDesembolsos: 0, ajusteCondonaciones: 0, ajusteAdelantos: 0, esperado: 0, recaudado: 0, capitalCobrado: 0, interesCobrado: 0,
    desembolsado: 0, moraCents: 0, sinRegistrarCents: 0,
    recuperado: 0,
    conteos: { total: 0, activos: 0, aVisitar: 0, visitados: 0, terminados: 0, terminadosHoy: 0, pagaron: 0, pagaronClientes: 0, esperados: 0, noDieronPago: 0, sinRegistrar: 0, desembolsaron: 0, condonadosHoy: 0, conAdelanto: 0 },
  };
  for (const s of porCartera) {
    for (const k of ['saldoPorRecaudar', 'capitalPorRecaudar', 'interesPorRecaudar', 'seIbaARecuperar', 'ajusteDesembolsos', 'ajusteCondonaciones', 'ajusteAdelantos', 'esperado', 'recaudado', 'capitalCobrado', 'interesCobrado', 'desembolsado', 'moraCents', 'sinRegistrarCents', 'recuperado']) {
      g[k] += s[k];
    }
    for (const k of Object.keys(g.conteos)) g.conteos[k] += s.conteos[k];
  }
  g.pctCobrado = g.esperado > 0 ? (g.recaudado / g.esperado) * 100 : 0;
  g.pctMora = g.esperado > 0 ? (g.moraCents / g.esperado) * 100 : 0;
  return { global: g, porCartera };
}

// ================= Clientes por semana (cortes semanales) =================
// Semana = lunes a domingo. Los conteos se pueden reconstruir para cualquier
// semana a partir de clients.created_at (alta del cliente) y
// clients.termino_day_key (cuándo terminó de pagar):
//   activos al cierre = dados de alta a más tardar el domingo de esa semana y
//                       que no hubieran terminado a más tardar ese domingo.
//   nuevos            = altas dentro de la semana.
//   terminados        = termino_day_key dentro de la semana.
function conteosSemana(portfolioId, weekStart) {
  const weekEnd = addDaysKey(weekStart, 6);
  const activos = db.prepare(
    `SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?
       AND COALESCE(NULLIF(created_at, ''), '0000-00-00') <= ?
       AND (termino_day_key IS NULL OR termino_day_key > ?)`
  ).get(portfolioId, weekEnd, weekEnd).n;
  const nuevos = db.prepare(
    `SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?
       AND created_at >= ? AND created_at <= ?`
  ).get(portfolioId, weekStart, weekEnd).n;
  const terminados = db.prepare(
    `SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?
       AND termino_day_key >= ? AND termino_day_key <= ?`
  ).get(portfolioId, weekStart, weekEnd).n;
  return { weekStart, weekEnd, activos, nuevos, terminados };
}

function guardarCorteSemanal(portfolioId, weekStart) {
  const c = conteosSemana(portfolioId, weekStart);
  const previos = db.prepare('SELECT COUNT(*) AS n FROM weekly_snapshots WHERE portfolio_id = ?').get(portfolioId).n;
  db.prepare(`INSERT OR IGNORE INTO weekly_snapshots (portfolio_id, week_start, activos, nuevos, terminados, es_inicial)
              VALUES (?, ?, ?, ?, ?, ?)`)
    .run(portfolioId, weekStart, c.activos, c.nuevos, c.terminados, previos === 0 ? 1 : 0);
  guardarCorteMora(portfolioId, weekStart);
  return c;
}

// Al primer acceso de un día (o tras cerrar un día) guarda los cortes de todas
// las semanas ya terminadas que aún no tengan corte, para cada cartera. La
// semana en curso NO se guarda: se muestra en vivo. Memorizado por día para no
// repetir el trabajo en cada petición.
let ultimaRevisionSemanal = null;
function ensureWeeklySnapshots(force = false) {
  const hoy = todayKey();
  if (!force && ultimaRevisionSemanal === hoy) return;
  ultimaRevisionSemanal = hoy;
  const semanaActual = weekStartKey(hoy);
  const portfolios = db.prepare('SELECT id FROM portfolios').all();
  for (const p of portfolios) {
    const ultimo = db.prepare('SELECT MAX(week_start) AS w FROM weekly_snapshots WHERE portfolio_id = ?').get(p.id);
    let siguiente;
    if (ultimo && ultimo.w) {
      siguiente = addDaysKey(ultimo.w, 7);
    } else {
      // Sin ningún corte: se empieza en la semana del alta más antigua de la
      // cartera (esa semana queda marcada como inicial).
      const primera = db.prepare("SELECT MIN(created_at) AS f FROM clients WHERE portfolio_id = ? AND created_at IS NOT NULL AND created_at <> ''").get(p.id);
      siguiente = primera && primera.f ? weekStartKey(primera.f) : semanaActual;
    }
    let guard = 0;
    while (siguiente < semanaActual && guard++ < 520) {
      guardarCorteSemanal(p.id, siguiente);
      siguiente = addDaysKey(siguiente, 7);
    }
  }
}

// Semana en curso calculada en vivo + diferencia de activos contra el corte de
// la semana anterior (null si no hay semana anterior con qué comparar).
function semanaActual(portfolioId) {
  const inicio = weekStartKey(todayKey());
  const live = conteosSemana(portfolioId, inicio);
  const previa = db.prepare(
    'SELECT * FROM weekly_snapshots WHERE portfolio_id = ? AND week_start < ? ORDER BY week_start DESC LIMIT 1'
  ).get(portfolioId, inicio);
  return {
    ...live,
    enCurso: true,
    diferencia: previa ? live.activos - previa.activos : null,
  };
}

// Cortes guardados, de la semana más reciente a la más antigua, cada uno con su
// diferencia de activos contra el corte anterior.
function historialSemanas(portfolioId) {
  const rows = db.prepare(
    'SELECT * FROM weekly_snapshots WHERE portfolio_id = ? ORDER BY week_start DESC'
  ).all(portfolioId);
  return rows.map((r, i) => {
    const anterior = rows[i + 1];
    return {
      weekStart: r.week_start,
      weekEnd: addDaysKey(r.week_start, 6),
      activos: r.activos,
      nuevos: r.nuevos,
      terminados: r.terminados,
      esInicial: !!r.es_inicial,
      diferencia: (!r.es_inicial && anterior) ? r.activos - anterior.activos : null,
    };
  });
}

// ============ Mora a una fecha (para el «Resumen de ayer» del asesor) ============
// Mora con la regla de Crecimiento Futuro (atraso acumulado, ver
// statsCartera), calculada como quedó al cierre de un día: clientes en
// mora = activos a ese día cuyo acumulado pagado quedó por debajo de lo
// programado a ese día según su(s) día(s) de pago; % de mora = saldo
// completo de esos clientes ÷ saldo total por recaudar de la cartera a
// ese día. Los saldos son los actuales (la pantalla se abre al día
// siguiente del cierre, cuando aún no cambian); para semanas ya
// cortadas se usa el corte guardado en mora_semanal. Devuelve SOLO
// conteos y porcentaje: ningún monto en pesos, porque esta vista es
// para el asesor.
function moraAlDia(portfolioId, dayKey) {
  const activos = db.prepare(
    `SELECT * FROM clients WHERE portfolio_id = ?
       AND COALESCE(NULLIF(created_at, ''), '0000-00-00') <= ?
       AND (termino_day_key IS NULL OR termino_day_key > ?)`
  ).all(portfolioId, dayKey, dayKey);
  const enMora = activos.filter(c => enAtraso(c, dayKey));
  const moraSaldo = enMora.reduce((s, c) => s + c.saldo_cents, 0);
  const saldoTotal = activos.reduce((s, c) => s + c.saldo_cents, 0);
  return {
    activos: activos.length,
    clientesMora: enMora.length,
    pctMora: saldoTotal > 0 ? (moraSaldo / saldoTotal) * 100 : 0,
  };
}

function guardarCorteMora(portfolioId, weekStart) {
  const m = moraAlDia(portfolioId, addDaysKey(weekStart, 6));
  db.prepare(`INSERT OR IGNORE INTO mora_semanal (portfolio_id, week_start, pct_mora, clientes_mora, activos)
              VALUES (?, ?, ?, ?, ?)`)
    .run(portfolioId, weekStart, m.pctMora, m.clientesMora, m.activos);
  return m;
}

// Mora de una semana (lunes a domingo): el corte guardado si existe; si no,
// se calcula al cierre del domingo de esa semana.
function moraSemana(portfolioId, weekStart) {
  const row = db.prepare('SELECT * FROM mora_semanal WHERE portfolio_id = ? AND week_start = ?').get(portfolioId, weekStart);
  if (row) return { weekStart, pctMora: row.pct_mora, clientesMora: row.clientes_mora, activos: row.activos };
  return { weekStart, ...moraAlDia(portfolioId, addDaysKey(weekStart, 6)) };
}

// Los dos cortes semanales de mora más recientes de una cartera (el de la
// última semana cerrada y el de la anterior), tal como quedaron guardados
// en mora_semanal. Base de la «Alerta de mora» y de la pantalla «Mora de
// la semana»: la diferencia entre ambos es en PUNTOS porcentuales.
// Devuelve { actual, previa } con filas de mora_semanal o null.
function ultimasMoras(portfolioId) {
  const rows = db.prepare(
    'SELECT * FROM mora_semanal WHERE portfolio_id = ? ORDER BY week_start DESC LIMIT 2'
  ).all(portfolioId);
  return { actual: rows[0] || null, previa: rows[1] || null };
}

// Datos de la pantalla «Tu resumen de ayer» del asesor para el día que se
// cerró (cierreDay): clientes en mora y % de mora al cierre, su diferencia
// en puntos contra el cierre de la semana anterior, clientes activos y su
// diferencia, y el % de mora de las últimas 5 semanas (la del cierre es la
// última) para la gráfica de barras. Sin ningún monto en pesos.
function resumenAsesor(portfolioId, cierreDay) {
  const actual = moraAlDia(portfolioId, cierreDay);
  const semanaCierre = weekStartKey(cierreDay);
  const previa = moraSemana(portfolioId, addDaysKey(semanaCierre, -7));
  const semanas = [];
  for (let i = 4; i >= 0; i--) {
    const ws = addDaysKey(semanaCierre, -7 * i);
    if (ws === semanaCierre) semanas.push({ weekStart: ws, pctMora: actual.pctMora, esCierre: true });
    else semanas.push({ weekStart: ws, pctMora: moraSemana(portfolioId, ws).pctMora, esCierre: false });
  }
  return {
    cierreDay,
    clientesMora: actual.clientesMora,
    pctMora: actual.pctMora,
    difPuntos: actual.pctMora - previa.pctMora,
    activos: actual.activos,
    difActivos: actual.activos - previa.activos,
    semanas,
  };
}

// ============ Recibido y desembolsado por semana (panel de la maestra) ============
// Para el apartado semanal del «Resumen de carteras» (Víctor, 2026-12-07):
// por semana, cuánto se RECIBIÓ (suma de los pagos registrados, por su
// day_key de caja) y cuánto se DESMBOLSÓ (suma de los montos otorgados,
// por la fecha de desembolso), por cartera y en total. La semana de
// Crecimiento Futuro corre de lunes a domingo, la misma de los cortes
// mora_semanal. El desembolsado sale de la tabla disbursements (cada
// desembolso y redesembolso es un renglón) MÁS los créditos importados
// que no tengan ningún renglón ahí (su monto otorgado y su fecha de
// desembolso; el mismo criterio de la reposición de desembolsos): así
// ningún crédito se cuenta dos veces ni se pierde uno importado.
// Devuelve la semana en curso y las anteriores con datos (al menos las
// últimas 4 con datos), de la más reciente a la más antigua.
function flujoSemanal() {
  const actual = weekStartKey(todayKey());
  const desde = addDaysKey(actual, -7 * 30);
  const hasta = addDaysKey(actual, 6);
  const pagos = db.prepare(
    `SELECT portfolio_id, day_key AS fecha, SUM(amount_cents) AS total
       FROM payments WHERE day_key >= ? AND day_key <= ?
      GROUP BY portfolio_id, day_key`).all(desde, hasta);
  const desembolsos = db.prepare(
    `SELECT portfolio_id, fecha, SUM(monto) AS total FROM (
       SELECT portfolio_id, fecha_desembolso AS fecha, monto_cents AS monto FROM disbursements
       UNION ALL
       SELECT c.portfolio_id, c.fecha_desembolso AS fecha, c.monto_otorgado_cents AS monto
         FROM clients c
        WHERE c.monto_otorgado_cents IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM disbursements d WHERE d.client_id = c.id)
     ) WHERE fecha >= ? AND fecha <= ? GROUP BY portfolio_id, fecha`).all(desde, hasta);
  const porSemana = new Map();
  const acum = (rows, campo) => {
    for (const r of rows) {
      const ws = weekStartKey(r.fecha);
      if (!porSemana.has(ws)) porSemana.set(ws, new Map());
      const m = porSemana.get(ws);
      const e = m.get(r.portfolio_id) || { recibido: 0, desembolsado: 0 };
      e[campo] += r.total;
      m.set(r.portfolio_id, e);
    }
  };
  acum(pagos, 'recibido');
  acum(desembolsos, 'desembolsado');
  const semanas = [];
  let previas = 0;
  for (let i = 0; i <= 30; i++) {
    const ws = addDaysKey(actual, -7 * i);
    const datos = porSemana.get(ws) || null;
    if (i > 0 && !datos) continue; // semana vieja sin movimientos: no se muestra
    if (i > 0) previas++;
    let totalRecibido = 0, totalDesembolsado = 0;
    if (datos) for (const e of datos.values()) { totalRecibido += e.recibido; totalDesembolsado += e.desembolsado; }
    semanas.push({ weekStart: ws, weekEnd: addDaysKey(ws, 6), enCurso: i === 0, porCartera: datos || new Map(), totalRecibido, totalDesembolsado });
    if (previas >= 4) break;
  }
  return semanas;
}

// ============ Clientes por quincena y bono de crecimiento ============
// Víctor (2026-12-09): los asesores ganan un bono si su cartera CRECE
// +4 clientes netos en la quincena. Las quincenas son fijas: del 1 al
// 15 y del 16 al último día del mes (30, 31 o el que traiga el mes).
// El avance compara los clientes activos HOY contra la foto fija del
// inicio de la quincena (quincena_snapshots, tomada el día 1 o el 16;
// si la función nace a media quincena, el primer conteo que se toma
// queda como inicio: se reconstruye al cierre del día anterior al
// inicio con created_at/termino_day_key, el mismo criterio con que
// conteosSemana reconstruye los activos al cierre de una semana).
const META_BONO_QUINCENA = 4;

function quincenaDe(dayKey) {
  const [y, m, d] = String(dayKey).split('-').map(Number);
  const mm = String(m).padStart(2, '0');
  if (d <= 15) return { inicio: `${y}-${mm}-01`, fin: `${y}-${mm}-15`, numero: 1 };
  const ultimoDia = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { inicio: `${y}-${mm}-16`, fin: `${y}-${mm}-${String(ultimoDia).padStart(2, '0')}`, numero: 2 };
}
// Inicio de la quincena siguiente a la que empieza en quincenaStart.
function quincenaSiguiente(quincenaStart) {
  return addDaysKey(quincenaDe(quincenaStart).fin, 1);
}
// Clientes activos al cierre de un día cualquiera (altas a más tardar
// ese día y sin terminar a más tardar ese día): la misma fórmula de
// conteosSemana, reutilizada para las fotos de quincena.
function activosAlCierre(portfolioId, dayKey) {
  return db.prepare(
    `SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ?
       AND COALESCE(NULLIF(created_at, ''), '0000-00-00') <= ?
       AND (termino_day_key IS NULL OR termino_day_key > ?)`
  ).get(portfolioId, dayKey, dayKey).n;
}

function guardarCorteQuincena(portfolioId, quincenaStart) {
  const previos = db.prepare('SELECT COUNT(*) AS n FROM quincena_snapshots WHERE portfolio_id = ?').get(portfolioId).n;
  const inicio = activosAlCierre(portfolioId, addDaysKey(quincenaStart, -1));
  db.prepare(`INSERT OR IGNORE INTO quincena_snapshots (portfolio_id, quincena_start, activos_inicio, es_inicial)
              VALUES (?, ?, ?, ?)`)
    .run(portfolioId, quincenaStart, inicio, previos === 0 ? 1 : 0);
  return inicio;
}

// ===== Cortes OFICIALES de la empresa (corrección de Víctor, 2026-12-09) =====
// El comparativo impreso oficial de la empresa («Comparativo de
// clientes por asesor, 15 nov → 1 dic 2026») trae los conteos buenos;
// la reconstrucción automática de la app no coincidía con ese reporte
// (la carga inicial no reproduce fielmente los movimientos de
// noviembre). Los números oficiales MANDAN: la foto de inicio de la
// quincena 1–15 dic es la columna «1 DIC» del reporte, y se impone
// sobre la foto guardada cada vez que se revisan los cortes (es
// idempotente: solo escribe si el valor difiere). El conteo de «hoy»
// sigue saliendo en vivo de los créditos activos, sin tocar.
const CORTES_OFICIALES_QUINCENA = [
  {
    quincenaStart: '2026-12-01',
    porNombre: {
      'Jennifer Fonseca': 40,
      'Daniel Ficachi': 50,
      'Virginia Sanchez': 50,
      'Nathanael Candelario': 49,
      'Mayra Isabel': 32,
      'Jorge Borvonio': 38,
      'Luis Nicida': 70,
      'Rafaela Ficachi': 60,
    },
  },
];
function aplicarCortesOficialesQuincena() {
  for (const corte of CORTES_OFICIALES_QUINCENA) {
    for (const [nombre, valor] of Object.entries(corte.porNombre)) {
      const p = db.prepare('SELECT id FROM portfolios WHERE name = ?').get(nombre);
      if (!p) continue;
      const actual = db.prepare('SELECT activos_inicio FROM quincena_snapshots WHERE portfolio_id = ? AND quincena_start = ?')
        .get(p.id, corte.quincenaStart);
      if (!actual) {
        db.prepare('INSERT INTO quincena_snapshots (portfolio_id, quincena_start, activos_inicio, es_inicial) VALUES (?, ?, ?, 0)')
          .run(p.id, corte.quincenaStart, valor);
      } else if (actual.activos_inicio !== valor) {
        db.prepare('UPDATE quincena_snapshots SET activos_inicio = ? WHERE portfolio_id = ? AND quincena_start = ?')
          .run(valor, p.id, corte.quincenaStart);
      }
    }
  }
}

// Periodo oficial 15 nov → 1 dic 2026 del mismo comparativo impreso:
// no es una quincena del calendario de la app (es el «quince → uno»
// del reporte), así que se muestra en el historial como renglón
// oficial con el inicio (15 nov), el cierre (1 dic) y su diferencia
// por cartera, tal como viene en el papel.
const HISTORIAL_OFICIAL_QUINCENA = [
  {
    quincenaInicio: '2026-11-15',
    quincenaFin: '2026-12-01',
    porNombre: {
      'Jennifer Fonseca': { inicio: 41, cierre: 40 },
      'Daniel Ficachi': { inicio: 50, cierre: 50 },
      'Virginia Sanchez': { inicio: 51, cierre: 50 },
      'Nathanael Candelario': { inicio: 51, cierre: 49 },
      'Mayra Isabel': { inicio: 39, cierre: 32 },
      'Jorge Borvonio': { inicio: 43, cierre: 38 },
      'Luis Nicida': { inicio: 67, cierre: 70 },
      'Rafaela Ficachi': { inicio: 69, cierre: 60 },
    },
  },
];

// Guarda las fotos de inicio de todas las quincenas que falten (las ya
// terminadas y la actual) para cada cartera. Memorizado por día, como
// ensureWeeklySnapshots.
let ultimaRevisionQuincena = null;
function ensureQuincenaSnapshots(force = false) {
  const hoy = todayKey();
  if (!force && ultimaRevisionQuincena === hoy) return;
  ultimaRevisionQuincena = hoy;
  const actual = quincenaDe(hoy).inicio;
  const portfolios = db.prepare('SELECT id FROM portfolios').all();
  for (const p of portfolios) {
    const ultimo = db.prepare('SELECT MAX(quincena_start) AS q FROM quincena_snapshots WHERE portfolio_id = ?').get(p.id);
    let siguiente;
    if (ultimo && ultimo.q) {
      siguiente = quincenaSiguiente(ultimo.q);
    } else {
      const primera = db.prepare("SELECT MIN(created_at) AS f FROM clients WHERE portfolio_id = ? AND created_at IS NOT NULL AND created_at <> ''").get(p.id);
      siguiente = primera && primera.f ? quincenaDe(primera.f).inicio : actual;
    }
    let guard = 0;
    while (siguiente <= actual && guard++ < 240) {
      guardarCorteQuincena(p.id, siguiente);
      if (siguiente === actual) break;
      siguiente = quincenaSiguiente(siguiente);
    }
  }
  aplicarCortesOficialesQuincena();
}

// Avance del bono de UNA cartera en la quincena en curso: inicio (foto
// fija), activos hoy, meta (inicio + 4), crecimiento neto, cuántos
// faltan y el estado: 'bono' (crecimiento >= 4), 'abajo' (crecimiento
// negativo: lleva −N) o 'faltan'.
function avanceQuincena(portfolioId, hoy = todayKey()) {
  ensureQuincenaSnapshots();
  const q = quincenaDe(hoy);
  const corte = db.prepare('SELECT * FROM quincena_snapshots WHERE portfolio_id = ? AND quincena_start = ?')
    .get(portfolioId, q.inicio);
  const inicio = corte ? corte.activos_inicio : activosAlCierre(portfolioId, addDaysKey(q.inicio, -1));
  const actuales = clientesActivos(portfolioId).length;
  const meta = inicio + META_BONO_QUINCENA;
  const crecimiento = actuales - inicio;
  const avance = {
    quincenaInicio: q.inicio,
    quincenaFin: q.fin,
    numero: q.numero,
    inicio,
    actuales,
    meta,
    crecimiento,
    faltan: Math.max(0, meta - actuales),
    estado: crecimiento >= META_BONO_QUINCENA ? 'bono' : crecimiento < 0 ? 'abajo' : 'faltan',
    esInicial: corte ? !!corte.es_inicial : false,
    diasRestantes: Math.max(0, Math.round((Date.parse(q.fin + 'T00:00:00Z') - Date.parse(hoy + 'T00:00:00Z')) / 86400000)),
  };
  avance.situacion = situacionBono(avance);
  return avance;
}

// Situación del bono para las frases llamativas de la tarjeta del
// asesor y de las pushes (Víctor, 2026-12-09): 'sobrado' (creció más
// de la meta), 'bono' (meta justa), 'negativo' (abajo del inicio),
// 'cierre' (quedan 3 días o menos y va en positivo o cerca de la
// meta: a mantenerse) o 'faltan' (el caso general).
function situacionBono(a) {
  if (a.crecimiento > META_BONO_QUINCENA) return 'sobrado';
  if (a.crecimiento >= META_BONO_QUINCENA) return 'bono';
  if (a.crecimiento < 0) return 'negativo';
  if (a.diasRestantes <= 3 && (a.crecimiento > 0 || a.faltan <= 2)) return 'cierre';
  return 'faltan';
}

// Historial de quincenas ya cerradas de una cartera (de la más reciente
// a la más antigua): inicio (foto guardada), cierre (activos al cierre
// de su último día), crecimiento y si se alcanzó el bono.
function historialQuincenas(portfolioId, limite = 6) {
  ensureQuincenaSnapshots();
  const actual = quincenaDe(todayKey()).inicio;
  const rows = db.prepare(
    'SELECT * FROM quincena_snapshots WHERE portfolio_id = ? AND quincena_start < ? ORDER BY quincena_start DESC LIMIT ?'
  ).all(portfolioId, actual, limite);
  const lista = rows.map(r => {
    const q = quincenaDe(r.quincena_start);
    const cierre = activosAlCierre(portfolioId, q.fin);
    const crecimiento = cierre - r.activos_inicio;
    return {
      quincenaInicio: r.quincena_start,
      quincenaFin: q.fin,
      inicio: r.activos_inicio,
      cierre,
      crecimiento,
      bono: crecimiento >= META_BONO_QUINCENA,
      esInicial: !!r.es_inicial,
      oficial: false,
    };
  });
  // Renglón(es) del comparativo oficial impreso de la empresa (periodo
  // 15 nov → 1 dic), con los números del reporte, tal cual.
  const cartera = db.prepare('SELECT name FROM portfolios WHERE id = ?').get(portfolioId);
  if (cartera) {
    for (const h of HISTORIAL_OFICIAL_QUINCENA) {
      const dato = h.porNombre[cartera.name];
      if (!dato || h.quincenaInicio >= actual) continue;
      const crecimiento = dato.cierre - dato.inicio;
      lista.push({
        quincenaInicio: h.quincenaInicio,
        quincenaFin: h.quincenaFin,
        inicio: dato.inicio,
        cierre: dato.cierre,
        crecimiento,
        bono: crecimiento >= META_BONO_QUINCENA,
        esInicial: false,
        oficial: true,
      });
    }
  }
  lista.sort((a, b) => (a.quincenaInicio < b.quincenaInicio ? 1 : a.quincenaInicio > b.quincenaInicio ? -1 : 0));
  return lista.slice(0, limite);
}

// Altas y términos dentro de una quincena (para la pantalla de detalle).
function movimientosQuincena(portfolioId, quincenaStart) {
  const q = quincenaDe(quincenaStart);
  const nuevos = db.prepare(
    `SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ? AND created_at >= ? AND created_at <= ?`
  ).get(portfolioId, q.inicio, q.fin).n;
  const terminados = db.prepare(
    `SELECT COUNT(*) AS n FROM clients WHERE portfolio_id = ? AND termino_day_key >= ? AND termino_day_key <= ?`
  ).get(portfolioId, q.inicio, q.fin).n;
  return { nuevos, terminados };
}

// Cortes de días anteriores de una cartera (Víctor, 2026-12-20): los
// días que tuvieron caja, del más reciente al más viejo, con lo cobrado
// y su reparto en capital e interés (con el factor del tipo de cada
// cliente), cuántos pagos y no pagos hubo y lo desembolsado. Alimenta
// el apartado «Cortes de días anteriores» del Resumen de carteras; el
// detalle completo de cada día es su página de corte.
function cortesAnteriores(portfolioId, limite = 8) {
  const cajas = db.prepare('SELECT day_key, closed_at FROM cajas WHERE portfolio_id = ? ORDER BY day_key DESC LIMIT ?').all(portfolioId, limite);
  return cajas.map(cj => {
    const pagos = db.prepare(`SELECT p.amount_cents, c.tipo_credito, c.factor FROM payments p JOIN clients c ON c.id = p.client_id
      WHERE p.portfolio_id = ? AND p.day_key = ?`).all(portfolioId, cj.day_key);
    const cobrado = pagos.reduce((s, p) => s + p.amount_cents, 0);
    const capital = Math.round(pagos.reduce((s, p) => s + p.amount_cents / factorDe(p), 0));
    const nNoPagos = db.prepare("SELECT COUNT(*) AS n FROM no_payments WHERE portfolio_id = ? AND day_key = ? AND reason = 'sin_pago'").get(portfolioId, cj.day_key).n;
    const desemb = db.prepare('SELECT COALESCE(SUM(monto_cents), 0) AS t FROM disbursements WHERE portfolio_id = ? AND day_key = ?').get(portfolioId, cj.day_key).t;
    return { day: cj.day_key, abierta: !cj.closed_at, cobrado, capital, interes: cobrado - capital, nPagos: pagos.length, nNoPagos, desembolsado: desemb };
  });
}

// Resumen de la semana de lunes a lunes (Víctor, 2026-12-20): el
// concentrado de TODAS las carteras de la semana en curso — total
// recaudado con su desglose en capital e interés, y total
// desembolsado — para el Resumen de carteras.
function resumenSemanaLunes() {
  const lunes = weekStartKey(todayKey());
  const lunesSig = addDaysKey(lunes, 7);
  const pagos = db.prepare(
    `SELECT pay.amount_cents, c.tipo_credito AS client_tipo, c.factor AS client_factor
     FROM payments pay JOIN clients c ON c.id = pay.client_id
     WHERE pay.day_key >= ? AND pay.day_key < ?`
  ).all(lunes, lunesSig);
  const recaudado = pagos.reduce((s, p) => s + p.amount_cents, 0);
  const capital = Math.round(pagos.reduce((s, p) => s + p.amount_cents / factorDe({ tipo_credito: p.client_tipo, factor: p.client_factor }), 0));
  const desembolsado = db.prepare(
    'SELECT COALESCE(SUM(monto_cents), 0) AS t FROM disbursements WHERE day_key >= ? AND day_key < ?'
  ).get(lunes, lunesSig).t;
  return { desde: lunes, hasta: lunesSig, recaudado, capital, interes: recaudado - capital, desembolsado, numPagos: pagos.length };
}

module.exports = {
  clientesActivosAlInicio, clientesActivos, clientesTerminados,
  pagosDelDia, marcasDelDia, desembolsosDelDia, condonacionesDelDia,
  adelantosDelDia, diaCerrado,
  cajaAbierta, diaDeTrabajo, cajaDelDia, ultimaCaja, nombreUsuario, aperturaDelDia, cierreDelDia,
  statsCartera, resumenGeneral, cortesAnteriores, resumenSemanaLunes,
  conteosSemana, ensureWeeklySnapshots, semanaActual, historialSemanas,
  moraAlDia, moraSemana, ultimasMoras, resumenAsesor, flujoSemanal,
  META_BONO_QUINCENA, quincenaDe, quincenaSiguiente, activosAlCierre,
  ensureQuincenaSnapshots, avanceQuincena, historialQuincenas, movimientosQuincena, situacionBono,
};
