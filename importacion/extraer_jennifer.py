#!/usr/bin/env python3
"""Extrae la cartera de Jennifer Fonseca desde ventas_jeni.xlsx (hoja
«Ventas») y genera import-jennifer.json para import-once-jennifer.js.

Reglas (verificadas contra la hoja el 2026-12-03):
- Filas 2 a 42 = 41 clientes reales; la fila 43 es una fila de ejemplo
  de Victor Manuel Ortiz Valencia (ya es cliente en su fila normal) y
  se EXCLUYE.
- Todos son créditos Diario: pago = monto x 1.375 / 25, sin excepciones.
- El saldo que manda es «MONTO CON INTERES» (saldo actual exacto);
  «PAGOS FALTANTES» puede ser fraccionario por pagos parciales, así que
  se guarda tal cual y NO se reconstruye el saldo desde pagos enteros.
- Las 35 columnas de fechas hábiles (14-oct-2026 a 02-dic-2026) son el
  historial: monto > 0 = pago de ese día; 0 (después del desembolso) =
  no pagó; vacío = sin registro / antes del desembolso.
- El Excel no trae teléfonos ni direcciones: quedan vacíos, no se
  inventa ningún dato de contacto.
"""
import json, datetime, sys
import openpyxl

XLSX = sys.argv[1] if len(sys.argv) > 1 else '/home/hatch/workspace/user/files/ventas_jeni.xlsx'
OUT = sys.argv[2] if len(sys.argv) > 2 else '/home/hatch/workspace/crecimiento-futuro-app/import-jennifer.json'

wb = openpyxl.load_workbook(XLSX, data_only=True)
ws = wb['Ventas']
hdr = [c.value for c in ws[1]]
base = datetime.date(1899, 12, 30)
fechas = [base + datetime.timedelta(days=int(v)) for v in hdr[9:]]

clientes = []
for row in ws.iter_rows(min_row=2, max_row=42, values_only=True):
    nombre = str(row[1]).strip()
    fecha_des = row[2].date()
    pagos, no_pagos = [], []
    for f, v in zip(fechas, row[9:]):
        if isinstance(v, (int, float)) and v > 0:
            pagos.append({'fecha': f.isoformat(), 'monto': v})
        elif v == 0 and f > fecha_des:
            no_pagos.append(f.isoformat())
    clientes.append({
        'nombre': nombre,
        'fechaDesembolso': fecha_des.isoformat(),
        'pagosFaltantes': round(float(row[4]), 5),
        'montoOtorgado': row[5],
        'saldo': row[7],
        'pagoDiario': row[8],
        'pagos': pagos,
        'noPagos': no_pagos,
    })

data = {
    'cartera': 'Jennifer Fonseca',
    'tipoCredito': 'diario',
    'generadoDe': 'ventas_jeni.xlsx (hoja Ventas), filas 2-42; fila 43 de ejemplo excluida',
    'esperado': {
        'clientes': 41,
        'desembolsado': 172000,
        'saldo': 126450,
        'pagadoHistorico': 110050,
    },
    'clientes': clientes,
}
with open(OUT, 'w', encoding='utf-8') as fh:
    json.dump(data, fh, ensure_ascii=False, indent=1)
print(f'{OUT}: {len(clientes)} clientes, '
      f"desembolsado ${sum(c['montoOtorgado'] for c in clientes):,}, "
      f"saldo ${sum(c['saldo'] for c in clientes):,}, "
      f"pagos historicos {sum(len(c['pagos']) for c in clientes)}, "
      f"no-pagos {sum(len(c['noPagos']) for c in clientes)}")
