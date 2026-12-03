#!/usr/bin/env python3
"""Extrae una cartera de Crecimiento Futuro desde su Excel (hoja
«Ventas», mismo formato que la de Jennifer) y genera el JSON para su
import-once-*.js.

Uso:
  extraer_cartera.py <xlsx> <salida.json> <cartera> <clientes> <desembolsado> <saldo> [estricto=1] [excluir=Nombre1|Nombre2]

Con estricto=1 se exige que la suma de pagos del bloque de fechas
reconcilia fila por fila contra (total del crédito − saldo); sin él,
solo se reporta cuántas filas reconcilian (ej. Mayra: Valentin pagó
antes de la primera columna y su fila no puede reconciliar).
Con excluir= se saltan las filas cuyo nombre contenga alguno de los
textos separados por «|» (ej. una fila en conflicto pendiente de
confirmación: se importa el resto de la cartera y esa fila queda
fuera hasta que se resuelva).

Reglas (verificadas contra las hojas el 2026-12-03):
- Todas las filas con nombre desde la fila 2 son clientes reales.
- Todos son créditos Diario: pago = monto x 1.375 / 25, sin excepciones
  (se verifica fila por fila y se falla si alguna no cumple).
- El saldo que manda es «MONTO CON INTERES» (saldo actual exacto);
  «PAGOS FALTANTES» puede ser fraccionario por pagos parciales, así que
  se guarda tal cual y NO se reconstruye el saldo desde pagos enteros.
- Las 35 columnas de fechas hábiles (14-oct-2026 a 02-dic-2026; no hay
  columna del lunes 16-nov-2026, festivo) son el historial: monto > 0 =
  pago de ese día; 0 (después del desembolso) = no pagó; vacío = sin
  registro / antes del desembolso.
- Un cliente desembolsado ANTES de la primera columna (ej. Valentin
  Lara Pacheco, 25-sep-2026, en Mayra) entra con su saldo y faltantes
  exactos; su historial previo al 14-oct no viene en la hoja y no se
  inventa: solo se importan las celdas que sí vienen.
- El Excel no trae teléfonos ni direcciones: quedan vacíos, no se
  inventa ningún dato de contacto.
"""
import json, datetime, sys
import openpyxl

# Correcciones CONFIRMADAS por Víctor a errores de captura de las
# propias hojas (no son datos inventados: son la corrección que el
# dueño de la hoja dictó). Clave: (archivo, nombre en minúsculas).
CORRECCIONES = {
    # 2026-12-03: su pago diario era $275, no $2,785; de ese error
    # salían el capital $50,636.38 y el saldo $69,625 de la hoja. Su
    # crédito real: $5,000 Diario, saldo inicial $6,875, 25 faltantes.
    ('cartera_jorge_borvonio.xlsx', 'benita imelda garcia lopez'): {'pagoDiario': 275, 'saldo': 6875},
}

xlsx, out, cartera = sys.argv[1], sys.argv[2], sys.argv[3]
esp_clientes, esp_desembolsado, esp_saldo = int(sys.argv[4]), float(sys.argv[5]), float(sys.argv[6])
estricto = len(sys.argv) > 7 and sys.argv[7] == '1'
excluir = []
if len(sys.argv) > 8 and sys.argv[8].startswith('excluir='):
    excluir = [t.strip().lower() for t in sys.argv[8][len('excluir='):].split('|') if t.strip()]

wb = openpyxl.load_workbook(xlsx, data_only=True)
ws = wb['Ventas']
hdr = [c.value for c in ws[1]]
base = datetime.date(1899, 12, 30)
fechas_todas = [base + datetime.timedelta(days=int(v)) for v in hdr[9:] if isinstance(v, (int, float))]
# Regla general: si los encabezados de fecha se REINICIAN, ahí se corta
# el bloque válido. La hoja de Nathanael trae un segundo bloque pegado
# al lado (otra tabla, con cuotas ajenas) cuyos encabezados vuelven a
# empezar; solo el primer bloque reconcilia contra los saldos.
fechas = []
for f in fechas_todas:
    if fechas and f <= fechas[-1]:
        break
    fechas.append(f)
if len(fechas) < len(fechas_todas):
    print(f'AVISO: encabezados de fecha reiniciados; se usa solo el primer bloque '
          f'({len(fechas)} de {len(fechas_todas)} columnas, {fechas[0]} a {fechas[-1]}).')

clientes = []
for row in ws.iter_rows(min_row=2, values_only=True):
    if not row[1] or not str(row[1]).strip():
        continue
    nombre = str(row[1]).strip()
    if any(t in nombre.lower() for t in excluir):
        print(f'EXCLUIDA a propósito (pendiente de confirmación): {nombre}')
        continue
    fecha_des = row[2].date()
    monto, saldo, pago = float(row[5]), float(row[7]), float(row[8])
    faltantes = round(float(row[4]), 5)
    clave_corr = (xlsx.split('/')[-1], nombre.lower())
    if clave_corr in CORRECCIONES:
        corr = CORRECCIONES[clave_corr]
        print(f'CORREGIDA (confirmado por Víctor): {nombre}: pago ${pago:,.2f} → ${corr["pagoDiario"]:,.2f}, '
              f'saldo ${saldo:,.2f} → ${corr["saldo"]:,.2f}')
        pago = float(corr['pagoDiario'])
        saldo = float(corr['saldo'])
        faltantes = round(saldo / pago, 5)
    esperado_pago = round(monto * 1.375 / 25, 2)
    # La cuota de la hoja manda y se conserva EXACTA: en montos no
    # redondos puede venir redondeada al peso (ej. $3,500 → $193 en vez
    # de $192.50; $4,500 → $248 en vez de $247.50), así que se tolera
    # hasta medio peso de diferencia contra la fórmula.
    if abs(pago - esperado_pago) > 0.51:
        raise SystemExit(f'NO CUMPLE pago = monto x 1.375 / 25: {nombre}: pago {pago} vs {esperado_pago}')
    pagos, no_pagos = [], []
    for f, v in zip(fechas, row[9:]):
        if isinstance(v, (int, float)) and v > 0:
            pagos.append({'fecha': f.isoformat(), 'monto': v})
        elif v == 0 and f > fecha_des:
            no_pagos.append(f.isoformat())
    # Reconciliación del bloque usado contra el saldo de la fila:
    # suma de pagos del bloque = total del crédito − saldo, donde el
    # total de la hoja es cuota x 25 (en los créditos de cuota
    # redondeada al peso, la hoja trabaja con ese total, no con el
    # exacto monto x 1.375: difieren $12.50).
    suma_bloque = sum(p['monto'] for p in pagos)
    esperado_suma = round(pago * 25, 2) - saldo
    if abs(suma_bloque - esperado_suma) > 0.02:
        msg = (f'NO RECONCILIA el bloque de fechas: {nombre}: pagos del bloque '
               f'${suma_bloque:,.2f} vs (total − saldo) ${esperado_suma:,.2f}')
        if estricto:
            raise SystemExit(msg)
        print('AVISO: ' + msg)
    clientes.append({
        'nombre': nombre,
        'fechaDesembolso': fecha_des.isoformat(),
        'pagosFaltantes': faltantes,
        'montoOtorgado': monto,
        'saldo': saldo,
        'pagoDiario': pago,
        'pagos': pagos,
        'noPagos': no_pagos,
    })

tot_des = sum(c['montoOtorgado'] for c in clientes)
tot_saldo = sum(c['saldo'] for c in clientes)
tot_pagado = sum(p['monto'] for c in clientes for p in c['pagos'])
if len(clientes) != esp_clientes or abs(tot_des - esp_desembolsado) > 0.01 or abs(tot_saldo - esp_saldo) > 0.01:
    raise SystemExit(f'NO CONCILIA: {len(clientes)} clientes (esp {esp_clientes}), '
                     f'desembolsado ${tot_des:,.2f} (esp ${esp_desembolsado:,.2f}), '
                     f'saldo ${tot_saldo:,.2f} (esp ${esp_saldo:,.2f})')

data = {
    'cartera': cartera,
    'tipoCredito': 'diario',
    'generadoDe': f'{xlsx.split("/")[-1]} (hoja Ventas), todas las filas con nombre desde la fila 2',
    'esperado': {
        'clientes': esp_clientes,
        'desembolsado': esp_desembolsado,
        'saldo': esp_saldo,
        'pagadoHistorico': round(tot_pagado, 2),
    },
    'clientes': clientes,
}
with open(out, 'w', encoding='utf-8') as fh:
    json.dump(data, fh, ensure_ascii=False, indent=1)
print(f'{out}: {len(clientes)} clientes, desembolsado ${tot_des:,.2f}, saldo ${tot_saldo:,.2f}, '
      f'pagos en celdas ${tot_pagado:,.2f} ({sum(len(c["pagos"]) for c in clientes)} pagos, '
      f'{sum(len(c["noPagos"]) for c in clientes)} no-pagos) — CONCILIA ✔')
