'use strict';
// Notificaciones push (Web Push) de Crecimiento Futuro:
//  · Aviso a la cuenta maestra cuando un asesor cierra el día de su cartera.
//  · Resumen CADA HORA por cartera a las cuentas maestras con los pagos y
//    adelantos de la hora anterior (Víctor, 2026-12-10: en vez de un aviso
//    por cada pago, que le sonaba el teléfono a cada rato, los eventos se
//    guardan en digest_eventos y se manda un solo aviso por cartera).
//  · Recordatorio la mañana del día de cobranza a los asesores de la cartera.
//  · Alerta de mora semanal a la cuenta maestra y al coordinador cuando
//    la mora de una cartera sube 3.0 puntos o más en la semana.
// Las claves VAPID se generan una sola vez y quedan guardadas en la tabla
// config; la clave privada nunca sale del servidor. Cada celular se suscribe
// desde el menú lateral («Activar notificaciones») y su suscripción queda en
// push_subs. En iPhone el aviso solo llega si la app está instalada en la
// pantalla de inicio (iOS 16.4 o más nuevo).
const webpush = require('web-push');
const db = require('./db');
const stats = require('./stats');
const { fmtMoney, todayKey, addDaysKey, atrasoPagos } = require('./util');

const SUJETO = 'mailto:victorpinedafu@gmail.com';
let claves = null;

function asegurarClaves() {
  if (claves) return claves;
  const fila = db.prepare("SELECT value FROM config WHERE key = 'vapid'").get();
  if (fila) {
    claves = JSON.parse(fila.value);
  } else {
    claves = webpush.generateVAPIDKeys();
    db.prepare("INSERT INTO config (key, value) VALUES ('vapid', ?)").run(JSON.stringify(claves));
  }
  webpush.setVapidDetails(SUJETO, claves.publicKey, claves.privateKey);
  return claves;
}

function clavePublica() { return asegurarClaves().publicKey; }

function guardarSuscripcion(userId, sub) {
  db.prepare(`INSERT INTO push_subs (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`)
    .run(userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth);
}

function quitarSuscripcion(endpoint) {
  db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(endpoint);
}

async function enviarASuscripcion(sub, payload) {
  asegurarClaves();
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload)
    );
    return true;
  } catch (e) {
    // 404/410: ese celular ya no acepta avisos (app borrada o permiso quitado).
    if (e.statusCode === 404 || e.statusCode === 410) quitarSuscripcion(sub.endpoint);
    else console.error('push: no se pudo enviar (' + (e.statusCode || e.message) + ')');
    return false;
  }
}

// Envía el aviso a todos los celulares de los usuarios dados y devuelve a
// cuántos llegó.
async function enviarAUsuarios(userIds, payload) {
  if (!userIds.length) return 0;
  const marcas = userIds.map(() => '?').join(',');
  const subs = db.prepare(`SELECT * FROM push_subs WHERE user_id IN (${marcas})`).all(...userIds);
  let enviados = 0;
  for (const sub of subs) { if (await enviarASuscripcion(sub, payload)) enviados++; }
  return enviados;
}

// Aviso al cerrar el día. Lo llama la ruta de cierre con las cifras del día
// ya calculadas. No se avisa a quien cerró: si Víctor cierra él mismo una
// cartera, no se manda un aviso a sí mismo.
function avisarCierreDia({ portfolio, s, usuarioQueCerro }) {
  const admins = db.prepare("SELECT id FROM users WHERE role = 'admin' AND id != ?")
    .all(usuarioQueCerro.id).map(r => r.id);
  if (!admins.length) return Promise.resolve(0);
  return enviarAUsuarios(admins, {
    title: `Día cerrado — ${portfolio.name}`,
    body: `${usuarioQueCerro.display_name} cerró el día · Recaudó ${fmtMoney(s.recaudado)} de ${fmtMoney(s.esperado)}`,
    url: `/cartera/${portfolio.id}/corte`,
  });
}

// ---------- Recordatorio del día de cobranza ----------
// Crecimiento Futuro cobra de lunes a viernes, pero a cada cliente le
// toca en su(s) día(s) según su tipo de crédito: el recordatorio se
// manda cualquier día hábil en que la cartera tenga clientes por
// visitar hoy (conteos.aVisitar de stats, que ya filtra por tipo y
// días). Entre las 8:00 y las 12:00 (hora de Chihuahua) se revisa cada
// 10 minutos y se avisa una sola vez por cartera a sus asesores. La
// marca en avisos_enviados evita duplicados, y solo se pone si el aviso
// llegó a por lo menos un celular: si el asesor activa las
// notificaciones a media mañana, todavía alcanza a recibirlo.
async function revisarRecordatorios() {
  const ahora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chihuahua' }));
  const hora = ahora.getHours();
  if (hora < 8 || hora >= 12) return;
  const diaSemana = ahora.getDay(); // 1 = lunes … 5 = viernes
  if (diaSemana < 1 || diaSemana > 5) return;
  const hoy = todayKey();
  const carteras = db.prepare('SELECT * FROM portfolios ORDER BY id').all();
  for (const p of carteras) {
    const clave = `recordatorio-${p.id}-${hoy}`;
    if (db.prepare('SELECT 1 FROM avisos_enviados WHERE clave = ?').get(clave)) continue;
    const asesores = db.prepare(`SELECT up.user_id AS id FROM user_portfolios up
      JOIN users u ON u.id = up.user_id WHERE up.portfolio_id = ? AND u.role != 'admin'`)
      .all(p.id).map(r => r.id);
    if (!asesores.length) continue;
    const s = stats.statsCartera(p, hoy);
    if (!s.conteos.aVisitar) continue;
    const enviados = await enviarAUsuarios(asesores, {
      title: `Hoy es día de cobranza — ${p.name}`,
      body: `Tienes ${s.conteos.aVisitar} clientes por visitar hoy. ¡Buen día de cobranza!`,
      url: `/cartera/${p.id}`,
    });
    if (enviados > 0) {
      db.prepare('INSERT OR IGNORE INTO avisos_enviados (clave) VALUES (?)').run(clave);
      console.log(`push: recordatorio de ${p.name} enviado a ${enviados} celular(es)`);
    }
  }
}

// ---------- Resumen de ayer para el asesor ----------
// Al día siguiente de que una cartera cierra su día, el asesor asignado
// recibe UN aviso: «Tu resumen de ayer está listo», que abre la pantalla
// /cartera/:id/resumen-ayer (clientes en mora, % de mora y su gráfica, sin
// ningún saldo de la cartera). Se manda en la mañana (8:00–10:00, hora de
// Chihuahua) y la marca en avisos_enviados evita duplicados; como en el
// recordatorio, la marca solo se pone si llegó a por lo menos un celular.
async function enviarResumenesAyer(ayer) {
  const cierres = db.prepare('SELECT * FROM day_closes WHERE day_key = ?').all(ayer);
  for (const cierre of cierres) {
    const clave = `resumen-ayer-${cierre.portfolio_id}-${ayer}`;
    if (db.prepare('SELECT 1 FROM avisos_enviados WHERE clave = ?').get(clave)) continue;
    const portfolio = db.prepare('SELECT * FROM portfolios WHERE id = ?').get(cierre.portfolio_id);
    if (!portfolio) continue;
    const asesores = db.prepare(`SELECT up.user_id AS id FROM user_portfolios up
      JOIN users u ON u.id = up.user_id WHERE up.portfolio_id = ? AND u.role != 'admin'`)
      .all(portfolio.id).map(r => r.id);
    if (!asesores.length) continue;
    const enviados = await enviarAUsuarios(asesores, {
      title: 'Tu resumen de ayer está listo',
      body: `Mira cómo quedó ${portfolio.name}: tus clientes en mora, tu % de mora y la gráfica de las últimas semanas.`,
      url: `/cartera/${portfolio.id}/resumen-ayer`,
    });
    if (enviados > 0) {
      db.prepare('INSERT OR IGNORE INTO avisos_enviados (clave) VALUES (?)').run(clave);
      console.log(`push: resumen de ayer de ${portfolio.name} enviado a ${enviados} celular(es)`);
    }
  }
}

async function revisarResumenesAyer() {
  const ahora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chihuahua' }));
  const hora = ahora.getHours();
  if (hora < 8 || hora >= 10) return;
  await enviarResumenesAyer(addDaysKey(todayKey(), -1));
}

// ---------- Alerta de mora semanal (supervisión) ----------
// Cuando el % de mora de una cartera SUBE 3.0 puntos o más contra la
// semana anterior —diferencia entre porcentajes, en PUNTOS, como pide
// Víctor; nunca el cambio relativo—, la cuenta maestra y el coordinador
// reciben UNA push por esa cartera y semana, que abre la mora DE ESA
// CARTERA (/cartera/:id/mora). Se apoya en los cortes que ya
// guarda mora_semanal (ensureWeeklySnapshots los crea al cierre de
// cada semana), sin recalcular nada. La revisión corre con el ciclo de
// cada 10 minutos, en la mañana (8:00–12:00, hora de Chihuahua), y la
// marca en avisos_enviados (alerta-mora-<cartera>-<semana>) garantiza
// que no se repita; como en los demás avisos, la marca solo se pone si
// la alerta llegó a por lo menos un celular. Sin montos en pesos: solo
// el %, la subida en puntos y el nº de clientes en mora.
const UMBRAL_ALERTA_MORA = 3.0;

function payloadAlertaMora(portfolio, pctMora, difPuntos, clientesMora) {
  return {
    title: `📈 Mora en aumento · ${portfolio.name}`,
    body: `Su mora subió a ${pctMora.toFixed(1)}% (+${difPuntos.toFixed(1)} puntos esta semana). ${clientesMora} cliente${clientesMora === 1 ? '' : 's'} en mora. Toca para ver el detalle.`,
    // Al tocarla abre la mora DE ESA CARTERA (la del asesor), no la
    // pantalla general de mora de la semana (Víctor, 2026-12-26: «que
    // cuando toque la notificación me lleve a la cartera del asesor»).
    url: `/cartera/${portfolio.id}/mora`,
  };
}

async function enviarAlertasMora() {
  stats.ensureWeeklySnapshots();
  const destinatarios = db.prepare("SELECT id FROM users WHERE role IN ('admin', 'coordinador') AND active = 1")
    .all().map(r => r.id);
  if (!destinatarios.length) return 0;
  const carteras = db.prepare('SELECT * FROM portfolios ORDER BY id').all();
  let alertas = 0;
  for (const p of carteras) {
    const { actual, previa } = stats.ultimasMoras(p.id);
    if (!actual || !previa) continue;
    const dif = Math.round((actual.pct_mora - previa.pct_mora) * 10) / 10;
    if (dif < UMBRAL_ALERTA_MORA) continue;
    const clave = `alerta-mora-${p.id}-${actual.week_start}`;
    if (db.prepare('SELECT 1 FROM avisos_enviados WHERE clave = ?').get(clave)) continue;
    const enviados = await enviarAUsuarios(destinatarios, payloadAlertaMora(p, actual.pct_mora, dif, actual.clientes_mora));
    if (enviados > 0) {
      db.prepare('INSERT OR IGNORE INTO avisos_enviados (clave) VALUES (?)').run(clave);
      alertas++;
      console.log(`push: alerta de mora de ${p.name} enviada a ${enviados} celular(es)`);
    }
  }
  return alertas;
}

async function revisarAlertasMora() {
  const ahora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chihuahua' }));
  const hora = ahora.getHours();
  if (hora < 8 || hora >= 12) return;
  await enviarAlertasMora();
}

// ---------- Bono de quincena por crecimiento de clientes ----------
// Víctor (2026-12-09): cada asesor gana un bono si su cartera crece +4
// clientes netos en la quincena (del 1 al 15 y del 16 al fin de mes).
// Para empujarlo, SU avance le llega por push CADA 3 DÍAS dentro de la
// quincena (días 3, 6, 9 y 12 de cada quincena) y el día de cierre, en
// la misma ventana de la mañana (8:00–12:00, Chihuahua) y con la misma
// idempotencia de los demás avisos: la marca bono-quincena-<cartera>-
// <fecha> en avisos_enviados, que solo se pone si el aviso llegó a por
// lo menos un celular del asesor. El avance sale de
// stats.avanceQuincena (foto fija del inicio contra los activos de
// hoy); el push va SOLO al asesor de la cartera, con SUS números.
function esDiaAvisoBono(hoy) {
  const q = stats.quincenaDe(hoy);
  if (hoy === q.fin) return true; // día de cierre de la quincena
  const dia = Number(hoy.split('-')[2]);
  const diaInicio = Number(q.inicio.split('-')[2]);
  return [2, 5, 8, 11].includes(dia - diaInicio); // días 3, 6, 9 y 12 de la quincena
}

function payloadBono(portfolio, a, esCierre) {
  const url = `/cartera/${portfolio.id}`;
  // Mismo formato que la tarjeta de la app (Víctor, 2026-12-09): los
  // días que faltan para cerrar la quincena junto con el avance, y la
  // frase según la situación (stats.situacionBono).
  const diasTxt = a.diasRestantes === 0
    ? 'Hoy cierra la quincena'
    : a.diasRestantes === 1
      ? 'Falta 1 día para cerrar la quincena'
      : `Faltan ${a.diasRestantes} días para cerrar la quincena`;
  const numTxt = a.crecimiento > 0 ? `+${a.crecimiento}` : a.crecimiento < 0 ? `−${Math.abs(a.crecimiento)}` : '0';
  const faltanTxt = `te falta${a.faltan === 1 ? '' : 'n'} ${a.faltan} cliente${a.faltan === 1 ? '' : 's'} para tu bono`;
  if (a.situacion === 'sobrado' || a.situacion === 'bono') {
    if (esCierre) {
      return { title: '🎉 ¡Alcanzaste tu bono de quincena!', body: `Cerraste la quincena con ${a.actuales} clientes (tu meta era ${a.meta}). ¡Felicidades!`, url };
    }
    const sobradoTxt = a.situacion === 'sobrado' ? ` Llevas ${numTxt} — ¡vas sobrado!` : '';
    return { title: '🎉 ¡Ya alcanzaste tu bono de quincena!', body: `${diasTxt}: llevas ${a.actuales} clientes y tu meta era ${a.meta}.${sobradoTxt} ¡Sigue así!`, url };
  }
  if (a.situacion === 'negativo') {
    return {
      title: '🎯 Tu bono de quincena',
      body: `📉 ${diasTxt}: llevas ${numTxt} clientes (${a.actuales} de ${a.inicio}; tu meta es ${a.meta}). ¡A darle!`,
      url,
    };
  }
  if (a.situacion === 'cierre') {
    return {
      title: '🎯 Tu bono de quincena',
      body: `⏳ Ya estás por terminar la quincena, ¡mantente! ${diasTxt}: ${faltanTxt} (llevas ${a.actuales} de ${a.meta}).`,
      url,
    };
  }
  return {
    title: '🎯 Tu bono de quincena',
    body: `🎯 ${diasTxt}: ${faltanTxt} (llevas ${a.actuales} de ${a.meta}).`,
    url,
  };
}

async function enviarAvisosBono() {
  const hoy = todayKey();
  if (!esDiaAvisoBono(hoy)) return 0;
  stats.ensureQuincenaSnapshots();
  const esCierre = hoy === stats.quincenaDe(hoy).fin;
  const carteras = db.prepare('SELECT * FROM portfolios ORDER BY id').all();
  let avisos = 0;
  for (const p of carteras) {
    const clave = `bono-quincena-${p.id}-${hoy}`;
    if (db.prepare('SELECT 1 FROM avisos_enviados WHERE clave = ?').get(clave)) continue;
    const asesores = db.prepare(`SELECT up.user_id AS id FROM user_portfolios up
      JOIN users u ON u.id = up.user_id WHERE up.portfolio_id = ? AND u.role != 'admin'`)
      .all(p.id).map(r => r.id);
    if (!asesores.length) continue;
    const enviados = await enviarAUsuarios(asesores, payloadBono(p, stats.avanceQuincena(p.id, hoy), esCierre));
    if (enviados > 0) {
      db.prepare('INSERT OR IGNORE INTO avisos_enviados (clave) VALUES (?)').run(clave);
      avisos++;
      console.log(`push: aviso de bono de quincena de ${p.name} enviado a ${enviados} celular(es)`);
    }
  }
  return avisos;
}

async function revisarBonoQuincena() {
  const ahora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chihuahua' }));
  const hora = ahora.getHours();
  if (hora < 8 || hora >= 12) return;
  await enviarAvisosBono();
}

// ---------- Alertas de atraso a supervisión (2 y 3 pagos) ----------
// Víctor (2026-12-09): cuando un cliente LLEGA a 2 pagos de atraso —y
// otra vez cuando llega a 3— y su cuenta no se ha movido, los
// coordinadores y la cuenta maestra reciben una push para darle
// seguimiento a la cobranza. El atraso es el de la regla de CF
// (atrasoPagos con corte a AYER, como las pantallas) y «no se ha
// movido» se lee del propio atraso: un pago que lo baja del nivel
// cierra el episodio. El estado por cliente vive en atraso_estado:
// nivel_alertado es el nivel ya avisado del episodio actual; si el
// atraso baja del nivel avisado, el guardado se re-arma al nivel real
// y un nuevo cruce vuelve a avisar. La primera vez que se ve a un
// cliente se guarda su nivel SIN avisar (línea base): la función no
// inunda de avisos con el atraso que ya existía cuando nació. El nivel
// guardado solo sube si el aviso llegó a por lo menos un celular. Los
// asesores NO reciben estas alertas.
function nivelAtrasoAlerta(atraso) {
  return atraso >= 3 ? 3 : atraso >= 2 ? 2 : 0;
}

async function enviarAlertasAtraso() {
  const corte = addDaysKey(todayKey(), -1);
  const destinatarios = db.prepare("SELECT id FROM users WHERE role IN ('admin', 'coordinador') AND active = 1")
    .all().map(r => r.id);
  if (!destinatarios.length) return 0;
  const carteras = db.prepare('SELECT * FROM portfolios ORDER BY id').all();
  let alertas = 0;
  for (const p of carteras) {
    const asesor = db.prepare(`SELECT u.display_name FROM user_portfolios up
      JOIN users u ON u.id = up.user_id WHERE up.portfolio_id = ? AND u.role = 'asesor' ORDER BY u.id LIMIT 1`)
      .get(p.id);
    const nombreAsesor = asesor ? asesor.display_name : p.name;
    for (const c of stats.clientesActivos(p.id)) {
      const nivel = nivelAtrasoAlerta(atrasoPagos(c, corte));
      const est = db.prepare('SELECT * FROM atraso_estado WHERE client_id = ?').get(c.id);
      if (!est) {
        // Línea base silenciosa: se guarda el nivel actual sin avisar.
        db.prepare('INSERT OR IGNORE INTO atraso_estado (client_id, portfolio_id, nivel_alertado) VALUES (?, ?, ?)')
          .run(c.id, p.id, nivel);
        continue;
      }
      if (nivel <= est.nivel_alertado) {
        if (nivel !== est.nivel_alertado) {
          // Bajó del nivel avisado (se movió su cuenta): se re-arma.
          db.prepare("UPDATE atraso_estado SET nivel_alertado = ?, actualizado = datetime('now') WHERE client_id = ?")
            .run(nivel, c.id);
        }
        continue;
      }
      const enviados = await enviarAUsuarios(destinatarios, {
        title: `⚠️ Cliente con ${nivel} pagos de atraso · ${p.name}`,
        body: `${c.name} llegó a ${nivel} pagos de atraso y su cuenta no se ha movido. Asesor: ${nombreAsesor}. Toca para ver el detalle.`,
        url: `/cartera/${p.id}/mora`,
      });
      if (enviados > 0) {
        db.prepare("UPDATE atraso_estado SET nivel_alertado = ?, actualizado = datetime('now') WHERE client_id = ?")
          .run(nivel, c.id);
        alertas++;
        console.log(`push: alerta de atraso (${nivel} pagos) de ${c.name} en ${p.name} enviada a ${enviados} celular(es)`);
      }
    }
  }
  return alertas;
}

async function revisarAlertasAtraso() {
  const ahora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chihuahua' }));
  const hora = ahora.getHours();
  if (hora < 8 || hora >= 12) return;
  await enviarAlertasAtraso();
}

function iniciarRecordatorios() {
  asegurarClaves();
  const revisar = () => {
    revisarRecordatorios().catch(e => console.error('push: recordatorios:', e.message));
    revisarResumenesAyer().catch(e => console.error('push: resumen de ayer:', e.message));
    revisarAlertasMora().catch(e => console.error('push: alerta de mora:', e.message));
    revisarBonoQuincena().catch(e => console.error('push: bono de quincena:', e.message));
    revisarAlertasAtraso().catch(e => console.error('push: alertas de atraso:', e.message));
    revisarDigestHorario().catch(e => console.error('push: resumen por hora:', e.message));
  };
  setTimeout(revisar, 30 * 1000);
  setInterval(revisar, 10 * 60 * 1000);
  console.log('push: recordatorios de cobranza activos (revisión cada 10 min, 8:00–12:00)');
}

// ---------- Resumen cada hora por cartera (cuentas maestras) ----------
// Antes, cada pago o adelanto que registraba un asesor le llegaba a la
// cuenta maestra como un aviso individual, y el teléfono sonaba a cada
// rato. Desde 2026-12-10 (orden de Víctor) esos avisos ya no salen en el
// momento: el evento se guarda en digest_eventos y, al cerrar cada hora
// (hora de Chihuahua), se manda UN solo aviso por cartera y por cuenta
// maestra con lo de la hora anterior: «N pagos por $X en la última
// hora» y, si hubo, «M adelantos». Como antes, una cuenta maestra no
// recibe lo que ella misma registró. Los eventos se marcan como
// enviados solo si el resumen llegó a por lo menos un celular o si la
// cartera no tenía nada que avisarle a nadie; si no, se reintentan en
// la siguiente revisión.
function registrarEventoDigest({ portfolioId, tipo, cantidad, monto, actorId }) {
  db.prepare('INSERT INTO digest_eventos (portfolio_id, tipo, cantidad, monto_cents, actor_user_id) VALUES (?, ?, ?, ?, ?)')
    .run(portfolioId, tipo, cantidad || 1, monto || 0, actorId || null);
}

async function revisarDigestHorario() {
  // Corte: inicio de la hora actual en Chihuahua, expresado en UTC
  // (created_at se guarda en UTC). Solo salen los eventos de horas ya
  // cerradas; los de la hora en curso esperan al siguiente corte.
  const ahoraUtc = new Date();
  const ahoraLocal = new Date(ahoraUtc.toLocaleString('en-US', { timeZone: 'America/Chihuahua' }));
  const offsetMs = ahoraLocal.getTime() - ahoraUtc.getTime();
  const inicioHora = new Date(ahoraLocal);
  inicioHora.setMinutes(0, 0, 0);
  const corte = new Date(inicioHora.getTime() - offsetMs).toISOString().slice(0, 19).replace('T', ' ');
  const pendientes = db.prepare('SELECT * FROM digest_eventos WHERE enviado = 0 AND created_at < ? ORDER BY id').all(corte);
  if (!pendientes.length) return;
  const admins = db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map(r => r.id);
  const porCartera = new Map();
  for (const e of pendientes) {
    if (!porCartera.has(e.portfolio_id)) porCartera.set(e.portfolio_id, []);
    porCartera.get(e.portfolio_id).push(e);
  }
  for (const [portfolioId, eventos] of porCartera) {
    const cartera = db.prepare('SELECT * FROM portfolios WHERE id = ?').get(portfolioId);
    if (!cartera) {
      db.prepare('UPDATE digest_eventos SET enviado = 1 WHERE id IN (' + eventos.map(e => e.id).join(',') + ')').run();
      continue;
    }
    let llego = false;
    let sinAudiencia = true;
    for (const adminId of admins) {
      const ajenos = eventos.filter(e => e.actor_user_id !== adminId);
      if (!ajenos.length) continue;
      sinAudiencia = false;
      const pagos = ajenos.filter(e => e.tipo === 'pago');
      const adelantos = ajenos.filter(e => e.tipo === 'adelanto');
      const nPagos = pagos.reduce((s, e) => s + e.cantidad, 0);
      const totalPagos = pagos.reduce((s, e) => s + e.monto_cents, 0);
      const nAdelantos = adelantos.reduce((s, e) => s + e.cantidad, 0);
      const partes = [];
      if (nPagos) partes.push(`${nPagos} pago${nPagos === 1 ? '' : 's'} por ${fmtMoney(totalPagos)}`);
      if (nAdelantos) partes.push(`${nAdelantos} adelanto${nAdelantos === 1 ? '' : 's'}`);
      if (!partes.length) continue;
      const enviados = await enviarAUsuarios([adminId], {
        title: `Resumen de la hora — ${cartera.name}`,
        body: `${partes.join(' · ')} en la última hora`,
        url: `/cartera/${portfolioId}`,
      });
      if (enviados > 0) llego = true;
    }
    if (llego || sinAudiencia) {
      db.prepare('UPDATE digest_eventos SET enviado = 1 WHERE id IN (' + eventos.map(e => e.id).join(',') + ')').run();
      if (llego) console.log(`push: resumen por hora de ${cartera.name} enviado`);
    }
  }
}

// Aviso de pago: ya NO sale en el momento; se guarda como evento del
// resumen por hora (ver revisarDigestHorario). Si el pago lo registra la
// propia cuenta maestra, su evento queda sin audiencia y no le llega.
function avisarPago({ portfolioId, portfolioNombre, clienteNombre, monto, metodo, usuarioQuePago }) {
  registrarEventoDigest({ portfolioId, tipo: 'pago', cantidad: 1, monto, actorId: usuarioQuePago.id });
  return Promise.resolve(0);
}

// Los pagos que el asesor guardó sin conexión llegan en lote al sincronizar:
// entran al resumen por hora como un solo evento con el conteo y el total.
function avisarPagosSincronizados({ portfolioId, portfolioNombre, cantidad, total, usuario }) {
  if (!cantidad) return Promise.resolve(0);
  registrarEventoDigest({ portfolioId, tipo: 'pago', cantidad, monto: total, actorId: usuario.id });
  return Promise.resolve(0);
}

// Aviso de adelanto: como los pagos, ya no sale en el momento; se guarda
// como evento del resumen por hora. El adelanto es solo una marca de
// control (sin dinero): en el resumen solo cuenta cuántos hubo.
function avisarAdelanto({ portfolioId, portfolioNombre, clienteNombre, usuarioQueRegistro }) {
  registrarEventoDigest({ portfolioId, tipo: 'adelanto', cantidad: 1, monto: 0, actorId: usuarioQueRegistro.id });
  return Promise.resolve(0);
}

// Los adelantos guardados sin conexión llegan en lote al sincronizar:
// entran al resumen por hora como un solo evento con el conteo.
function avisarAdelantosSincronizados({ portfolioId, portfolioNombre, cantidad, usuario }) {
  if (!cantidad) return Promise.resolve(0);
  registrarEventoDigest({ portfolioId, tipo: 'adelanto', cantidad, monto: 0, actorId: usuario.id });
  return Promise.resolve(0);
}

module.exports = {
  clavePublica, guardarSuscripcion, quitarSuscripcion,
  enviarAUsuarios, enviarASuscripcion, avisarCierreDia, iniciarRecordatorios,
  enviarResumenesAyer, revisarResumenesAyer,
  enviarAlertasMora, revisarAlertasMora, payloadAlertaMora, UMBRAL_ALERTA_MORA,
  enviarAvisosBono, revisarBonoQuincena, payloadBono, esDiaAvisoBono,
  enviarAlertasAtraso, revisarAlertasAtraso, nivelAtrasoAlerta,
  avisarPago, avisarPagosSincronizados,
  avisarAdelanto, avisarAdelantosSincronizados,
  revisarDigestHorario,
};
