#!/usr/bin/env python3
"""Extrae la cartera de Rafaela Ficachi desde su Excel (hoja «Ventas»)
y genera el JSON para import-once-rafaela.js.

Uso:
  extraer_rafaela.py <xlsx> <salida.json>

A diferencia de las demás carteras (todas Diario, con historial en
columnas de FECHAS), esta hoja es SEMANAL y su formato es otro:

- Columnas A–I: ASESOR, NOMBRE, FECHA DE DESEMBOLSO (serial Excel),
  DIA DE PAGO, NO DE PAGOS (faltantes equivalentes, puede ser
  fraccionario), MONTO DESEMBOLSADO, MONTO CAPITAL, MONTO + INTERES
  (= SALDO actual) y CUOTA.
- Columnas J–AC: «SEMANA 1» a «SEMANA 20», el monto pagado cada semana.
- Cada cliente ocupa una fila y DEBAJO de ella (la fila inmediata
  siguiente) vienen las FECHAS reales de cada pago semanal, alineadas
  por columna. Instrucción expresa de Víctor: usar SOLO esa fila de
  fechas; las demás filas de fechas que aparecen más abajo en el
  archivo se IGNORAN (aquí ni siquiera se leen).
- Tipos: 60 clientes Semanal (8 pagos, 52%: cuota = monto x 1.52 / 8,
  día de pago según la columna D) y los 2 últimos (Erick Gonzalo
  Vargas Ramirez e Irving Alberto Ortiz Vazquez) 2x15 (15 pagos,
  57.5%: cuota = monto x 1.575 / 15, días «Lunes / Viernes»).

Fechas basura de la fila de fechas (pocas, ya revisadas a mano):
- Seriales con el año mal capturado (59495 → 2062-11-20 y 59486 →
  2062-11-11): se repara el año a 2026 conservando mes y día, y solo
  se acepta si la fecha reparada cae entre el desembolso y el corte.
- 3 pagos cuya fecha es ilegible o falta (Dora Simota semana 2,
  Angelica Rosaldo Martinez semana 2, Erick semana 9): se les asigna
  la fecha por el ritmo de la propia fila (fecha válida anterior +
  intervalo a su siguiente día de pago: +7 días en Semanal; en 2x15 el
  siguiente lunes/viernes). Son fechas APROXIMADAS y quedan contadas
  en la salida del extractor; montos y saldos no se tocan.
- Los 0 («no pagó esa semana») con fecha válida quedan como marcas
  «No dio pago»; un 0 cuya fecha coincide con un pago del mismo
  cliente ese día se omite (contradicción de la hoja, 1 caso: Erick).

Casos especiales:
- Dora Simota ($8,000): su cuota de hoja ($1,240) NO sale de la
  fórmula semanal ($1,520), pero su fila es internamente consistente
  con esa cuota (saldo $4,960 = 4 faltantes x $1,240; pagos suman
  $7,440; total implícito $12,400). Se importa como Semanal con cuota
  y saldo EXACTOS de la hoja, como las cuotas redondeadas de
  Nathanael, y queda señalado a Víctor en el RESUMEN.
- Irving: su NO DE PAGOS viene como '#VALUE!' en la hoja; sus
  faltantes se calculan como saldo / cuota = 8.
- Alvaro Alor NO viene en el Excel: es un crédito nuevo autorizado
  por Víctor el 2026-12-03 (Semanal, viernes, $10,000, desembolso
  2026-12-02 → saldo $15,200, 8 pagos de $1,900, primer pago el
  viernes 2026-12-04, sin pagos). Vive en EXTRA_AUTORIZADO abajo para
  que el import sea reproducible; sin él la hoja sola da 62 clientes,
  $306,000 desembolsados y $244,985 de saldo.

El Excel no trae teléfonos ni direcciones: quedan vacíos.
"""
import json, datetime, sys, unicodedata
import openpyxl

CORTE = datetime.date(2026, 12, 2)
BASE = datetime.date(1899, 12, 30)

EXTRA_AUTORIZADO = [{
    'nombre': 'Alvaro Alor',
    'fechaDesembolso': '2026-12-02',
    'pagosFaltantes': 8,
    'montoOtorgado': 10000.0,
    'saldo': 15200.0,
    'cuota': 1900.0,
    'tipoCredito': 'semanal',
    'diaPago': 5,
    'diaPago2': None,
    'totalPagos': 8,
    'pagos': [],
    'noPagos': [],
    'extraAutorizado': True,
}]

# Cliente cuya cuota de hoja no sale de la fórmula pero cuya fila es
# consistente con ella: se conserva exacta (ver docstring).
CUOTA_FUERA_DE_FORMULA = {'dora simota'}

DIAS = {'lunes': 1, 'martes': 2, 'miercoles': 3, 'jueves': 4, 'viernes': 5}
FACTORES = {'semanal': 1.52, '2x15': 1.575}
PAGOS_TIPO = {'semanal': 8, '2x15': 15}

def norm(s):
    s = unicodedata.normalize('NFD', str(s)).encode('ascii', 'ignore').decode().lower()
    return ' '.join(s.split())

def serial_a_fecha(v):
    if isinstance(v, (int, float)):
        return BASE + datetime.timedelta(days=int(v))
    return None

def fecha_valida(f, des):
    return f is not None and des < f <= CORTE

def reparar_o_intervalo(cruda, des, previas, dias):
    """Devuelve (fecha, modo) para una celda de fecha ilegible:
    primero intenta reparar el año; si no, aproxima por intervalo
    desde la última fecha válida de la fila."""
    f = serial_a_fecha(cruda)
    if f is not None and f.year > 2030:
        for anio in (2026, 2025):
            try:
                cand = f.replace(year=anio)
            except ValueError:
                continue
            if fecha_valida(cand, des):
                return cand, 'año reparado'
    if previas:
        if len(dias) == 1:
            d = previas[-1] + datetime.timedelta(days=7)
        else:
            d = previas[-1]
            for _ in range(1, 8):
                d += datetime.timedelta(days=1)
                if (d.weekday() + 1) in dias:
                    break
        if fecha_valida(d, des):
            return d, 'aproximada por intervalo'
    return None, None

xlsx, out = sys.argv[1], sys.argv[2]
wb = openpyxl.load_workbook(xlsx, data_only=True)
ws = wb['Ventas']
filas = list(ws.iter_rows(values_only=True))

clientes = []
cont = {'fechaHoja': 0, 'año reparado': 0, 'aproximada por intervalo': 0,
        'ceros': 0, 'cerosOmitidos': 0, 'sinFecha': 0}
for i, row in enumerate(filas):
    if i == 0 or not row[1] or not str(row[1]).strip():
        continue
    nombre = str(row[1]).strip()
    if norm(row[0]) != 'rafaela ficachi':
        raise SystemExit(f'Asesor inesperado en la fila {i + 1}: {row[0]!r}')
    frow = filas[i + 1]  # SOLO la fila inmediatamente abajo: sus fechas
    des = serial_a_fecha(row[2])
    monto, saldo, cuota = float(row[5]), float(row[7]), float(row[8])
    diatxt = norm(row[3])
    if 'lunes' in diatxt and 'viernes' in diatxt:
        tipo, dias = '2x15', [1, 5]
    else:
        tipo, dias = 'semanal', [DIAS[diatxt]]
    factor, total_pagos = FACTORES[tipo], PAGOS_TIPO[tipo]
    esp_cuota = round(monto * factor / total_pagos, 2)
    if nombre.lower() not in CUOTA_FUERA_DE_FORMULA and abs(cuota - esp_cuota) > 0.51:
        raise SystemExit(f'NO CUMPLE cuota = monto x {factor} / {total_pagos}: {nombre}: {cuota} vs {esp_cuota}')
    # Faltantes: los de la hoja; si no son número (Irving: '#VALUE!'),
    # se calculan como saldo / cuota.
    if isinstance(row[4], (int, float)):
        faltantes = round(float(row[4]), 5)
    else:
        faltantes = round(saldo / cuota, 5)
        print(f'AVISO: {nombre}: NO DE PAGOS no numérico ({row[4]!r}); faltantes = saldo/cuota = {faltantes}')
    if abs(faltantes - saldo / cuota) > 0.01:
        raise SystemExit(f'NO CUMPLE faltantes = saldo / cuota: {nombre}: {faltantes} vs {saldo / cuota}')

    pagos, ceros = [], []
    previas = []
    for j in range(9, 29):
        v = row[j]
        if not isinstance(v, (int, float)):
            continue
        cruda = frow[j]
        f = serial_a_fecha(cruda)
        if fecha_valida(f, des):
            if v > 0:
                cont['fechaHoja'] += 1
            previas.append(f)
        elif v > 0:
            f, modo = reparar_o_intervalo(cruda, des, previas, dias)
            if f is None:
                raise SystemExit(f'Pago sin fecha utilizable: {nombre}, semana {j - 8}, ${v}')
            cont[modo] += 1
            previas.append(f)
            print(f'AVISO: {nombre} semana {j - 8}: fecha {cruda!r} → {f} ({modo})')
        else:
            f = None  # 0 sin fecha válida: la marca se omite
        if v > 0:
            pagos.append({'fecha': f.isoformat(), 'monto': v})
        elif f is not None:
            ceros.append(f.isoformat())
    fechas_pago = {p['fecha'] for p in pagos}
    no_pagos = []
    for f in ceros:
        if f in fechas_pago or f in no_pagos:
            cont['cerosOmitidos'] += 1
            continue
        no_pagos.append(f)
    cont['ceros'] += len(no_pagos)
    # Reconciliación fila por fila: suma de pagos = total − saldo.
    suma = sum(p['monto'] for p in pagos)
    total_credito = suma + saldo if nombre.lower() in CUOTA_FUERA_DE_FORMULA else round(monto * factor, 2)
    if abs(suma - (total_credito - saldo)) > 0.02:
        raise SystemExit(f'NO RECONCILIA: {nombre}: pagos ${suma:,.2f} vs (total − saldo) ${total_credito - saldo:,.2f}')
    clientes.append({
        'nombre': nombre,
        'fechaDesembolso': des.isoformat(),
        'pagosFaltantes': faltantes,
        'montoOtorgado': monto,
        'saldo': saldo,
        'cuota': cuota,
        'tipoCredito': tipo,
        'diaPago': dias[0],
        'diaPago2': dias[1] if len(dias) > 1 else None,
        'totalPagos': total_pagos,
        'pagos': pagos,
        'noPagos': no_pagos,
    })

n_hoja = len(clientes)
des_hoja = sum(c['montoOtorgado'] for c in clientes)
saldo_hoja = sum(c['saldo'] for c in clientes)
print(f'Hoja sola: {n_hoja} clientes, desembolsado ${des_hoja:,.2f}, saldo ${saldo_hoja:,.2f}')
if (n_hoja, des_hoja, saldo_hoja) != (62, 306000.0, 244985.0):
    raise SystemExit('NO CONCILIA la hoja contra las cifras verificadas (62 / $306,000 / $244,985)')

clientes.extend(EXTRA_AUTORIZADO)
tot_des = sum(c['montoOtorgado'] for c in clientes)
tot_saldo = sum(c['saldo'] for c in clientes)
tot_pagado = sum(p['monto'] for c in clientes for p in c['pagos'])
if (len(clientes), tot_des, tot_saldo) != (63, 316000.0, 260185.0):
    raise SystemExit(f'NO CONCILIA el total con el extra autorizado: {len(clientes)} / ${tot_des:,.2f} / ${tot_saldo:,.2f}')

data = {
    'cartera': 'Rafaela Ficachi',
    'generadoDe': f'{xlsx.split("/")[-1]} (hoja Ventas, filas de cliente con su fila de fechas inmediata abajo) + 1 crédito autorizado por Víctor que no viene en el Excel (Alvaro Alor)',
    'esperado': {
        'clientes': 63,
        'desembolsado': 316000.0,
        'saldo': 260185.0,
        'pagadoHistorico': round(tot_pagado, 2),
    },
    'clientes': clientes,
}
with open(out, 'w', encoding='utf-8') as fh:
    json.dump(data, fh, ensure_ascii=False, indent=1)
print(f'{out}: {len(clientes)} clientes (62 de la hoja + Alvaro Alor autorizado), desembolsado ${tot_des:,.2f}, '
      f'saldo ${tot_saldo:,.2f}, pagos en celdas ${tot_pagado:,.2f} '
      f'({sum(len(c["pagos"]) for c in clientes)} pagos: {cont["fechaHoja"]} con fecha de la hoja, '
      f'{cont["año reparado"]} con año reparado, {cont["aproximada por intervalo"]} aproximadas por intervalo; '
      f'{cont["ceros"]} no-pagos, {cont["cerosOmitidos"]} ceros omitidos) — CONCILIA ✔')
