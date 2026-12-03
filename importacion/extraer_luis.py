#!/usr/bin/env python3
"""Extrae la cartera de Luis Nicida (en la hoja: «Luis Enrique
Nicida») desde su Excel (hoja «Ventas») y genera el JSON para
import-once-luis.js.

Uso:
  extraer_luis.py <xlsx> <salida.json>

El formato es el MISMO de Rafaela (ver extraer_rafaela.py): columnas
A–I normales y J–AD «SEMANA 1» a «SEMANA 21» con el monto pagado cada
semana, y las FECHAS reales en la fila inmediatamente abajo de cada
cliente (las demás filas de fechas del archivo se ignoran). Las
diferencias de esta hoja:

- Las fechas vienen en formatos mixtos: seriales Excel, datetime y
  textos 'dd/mm/aaaa' con errores de captura ('18//05/2026' con doble
  diagonal; el desembolso de Nicolasa Lazaro Martinez truncado:
  '27/10/202'). Se parsean los tres formatos; el año truncado a 3
  dígitos se completa a 2026 y las diagonales repetidas se colapsan.
- Irene Rueda Villaseca NO trae fila de fechas (la fila de abajo es
  otra clienta): las fechas de sus 15 movimientos se aproximan por
  el ritmo de su día de pago (martes semanal desde su primer día de
  pago tras el desembolso) y quedan contadas en la salida.
- 68 clientes en la hoja: los primeros 57 son Semanal y a partir de
  Diego Alcala Mcgregor Hernandez (cliente 58) los 11 restantes son
  2x15 (instrucción expresa de Víctor): 8 con días «Lunes / Viernes»
  y 3 con «Lunes / Jueves» (Diego, Celinda Bautista Lopez y Jacinto
  Francisco Rueda). Cuota 2x15 = monto x 1.575 / 15.
- 7 clientes Semanal traen TASA PREFERENCIAL del 44% (confirmada por
  Víctor el 2026-12-03: es una tasa válida de esos créditos, no un
  error): cuota = monto x 1.44 / 8 y sus filas reconcilian exacto
  con factor 1.44. Son Patricia Feria Gomez, Eva Morrugares Dolores,
  Leticia Hernandez Perez, Isabel Hernandez Torres, Minerva Sanchez
  Molina, Danilo Cruz Martinez y Mary Carmen Villa Paredes. El JSON
  guarda el factor de CADA crédito y la app lo conserva por crédito
  (clients.factor / disbursements.factor), como guarda su tipo.
- Norma Bautista Melendez: sus pagos suman $100 MÁS que
  (total − saldo); su saldo de hoja es $950 y se importa exacto. La
  diferencia queda tolerada y documentada (DIFERENCIA_TOLERADA).
- Yuli Hanel Luria Cruz (saldo $0, crédito terminado) NO se importa:
  instrucción expresa de Víctor el 2026-12-03 («no la importes en
  absoluto»). Vive en EXCLUIR; la hoja sola, con ella, da 68
  clientes, $316,000 desembolsados y $295,820 de saldo; sin ella:
  67 clientes y $313,000 (el saldo no cambia).
- Alicia Vidaña Magaña NO viene en el Excel: crédito nuevo
  autorizado por Víctor el 2026-12-03 (lo mandó en una captura).
  Diario (25 pagos lun–vie, 37.5%), monto $3,000, desembolso
  2026-12-02 → saldo $4,125, 25 pagos de $165, primer pago el jueves
  2026-12-03, sin pagos y sin mora. Vive en EXTRA_AUTORIZADO abajo
  para que el import sea reproducible. Con ella, Luis queda en 68
  clientes importados, $316,000 desembolsados y $299,945 de saldo.

Fechas de pago ilegibles o fuera de rango (anteriores al desembolso
o posteriores al corte): se aproximan por el ritmo de la propia
fila (siguiente día de pago del cliente tras la última fecha
asignada; la primera, tras el desembolso), igual que en Rafaela.
Los seriales con el año en 2062 se reparan a 2026. Los 0 con fecha
válida quedan como marcas «No dio pago»; un 0 sin fecha válida se
omite (salvo en la fila sin fechas de Irene, donde todo se aproxima
por ritmo).

El Excel no trae teléfonos ni direcciones: quedan vacíos.
"""
import json, datetime, re, sys, unicodedata
import openpyxl

CORTE = datetime.date(2026, 12, 2)
BASE = datetime.date(1899, 12, 30)

EXTRA_AUTORIZADO = [{
    'nombre': 'Alicia Vidaña Magaña',
    'fechaDesembolso': '2026-12-02',
    'pagosFaltantes': 25,
    'montoOtorgado': 3000.0,
    'saldo': 4125.0,
    'cuota': 165.0,
    'tipoCredito': 'diario',
    'diaPago': None,
    'diaPago2': None,
    'totalPagos': 25,
    'factor': 1.375,
    'tasaPreferencial': False,
    'pagos': [],
    'noPagos': [],
    'extraAutorizado': True,
}]

# Instrucción de Víctor (2026-12-03): no importarla en absoluto.
EXCLUIR = {'yuli hanel luria cruz'}

# Tasa preferencial 44% confirmada por Víctor (2026-12-03).
TASA_PREFERENCIAL_44 = {
    'patricia feria gomez', 'eva morrugares dolores',
    'leticia hernandez perez', 'isabel hernandez torres',
    'minerva sanchez molina', 'danilo cruz martinez',
    'mary carmen villa paredes',
}
FACTOR_PREFERENCIAL = 1.44

# Diferencia de reconciliación tolerada y documentada:
# nombre -> (suma de pagos) − (total − saldo) en pesos.
DIFERENCIA_TOLERADA = {'norma bautista melendez': 100.0}

PRIMER_2X15 = 58  # a partir de Diego Alcala (instrucción de Víctor)

DIAS = {'lunes': 1, 'martes': 2, 'miercoles': 3, 'jueves': 4, 'viernes': 5}
FACTORES = {'semanal': 1.52, '2x15': 1.575, 'diario': 1.375}
PAGOS_TIPO = {'semanal': 8, '2x15': 15, 'diario': 25}

def norm(s):
    s = unicodedata.normalize('NFD', str(s)).encode('ascii', 'ignore').decode().lower()
    return ' '.join(s.split())

def parse_fecha(v):
    """Serial Excel, datetime o texto 'dd/mm/aaaa' (con diagonales
    repetidas o el año truncado) -> date, o None si no se puede."""
    if isinstance(v, datetime.datetime):
        return v.date()
    if isinstance(v, datetime.date):
        return v
    if isinstance(v, (int, float)):
        return BASE + datetime.timedelta(days=int(v))
    if isinstance(v, str):
        m = re.search(r'(\d{1,2})/+(\d{1,2})/+(\d{2,4})', v)
        if not m:
            return None
        d, mes, anio = (int(x) for x in m.groups())
        if anio < 100:
            anio += 2000
        elif anio < 1000:
            anio = 2026  # año truncado en la captura ('27/10/202')
        try:
            return datetime.date(anio, mes, d)
        except ValueError:
            return None
    return None

def fecha_valida(f, des):
    return f is not None and des < f <= CORTE

def reparar_anio(f, des):
    """Serial con el año mal capturado (2062): se repara a 2026/2025
    conservando mes y día, si cae entre el desembolso y el corte."""
    if f is not None and f.year > 2030:
        for anio in (2026, 2025):
            try:
                cand = f.replace(year=anio)
            except ValueError:
                continue
            if fecha_valida(cand, des):
                return cand
    return None

def siguiente_dia_pago(desde, dias):
    """Primer día estrictamente posterior a `desde` cuyo día de
    semana (1 = lunes … 5 = viernes) esté en `dias`."""
    d = desde
    for _ in range(8):
        d += datetime.timedelta(days=1)
        if (d.weekday() + 1) in dias:
            return d
    return None

xlsx, out = sys.argv[1], sys.argv[2]
wb = openpyxl.load_workbook(xlsx, data_only=True)
ws = wb['Ventas']
filas = list(ws.iter_rows(values_only=True))

clientes = []
cont = {'fechaHoja': 0, 'año reparado': 0, 'aproximada por intervalo': 0,
        'sinFilaFechas': 0, 'ceros': 0, 'cerosOmitidos': 0}
num = 0
for i, row in enumerate(filas):
    if i == 0 or not row[1] or not str(row[1]).strip():
        continue
    nombre = str(row[1]).strip()
    if not norm(row[0]).startswith('luis enrique nicida'):
        # En la hoja firma «Luis Enrique Nicida» y, desde Diego
        # Alcala, «Luis Enrique Nicida Dominguez»: el mismo asesor.
        raise SystemExit(f'Asesor inesperado en la fila {i + 1}: {row[0]!r}')
    num += 1
    # La fila de fechas es SOLO la inmediata abajo, y solo si no es
    # la fila de datos de otro cliente (caso Irene Rueda).
    frow = filas[i + 1] if i + 1 < len(filas) else ()
    hay_fechas = not (frow and len(frow) > 1 and frow[1] and str(frow[1]).strip())
    des = parse_fecha(row[2])
    if des is None or des > CORTE:
        raise SystemExit(f'Desembolso no parseable: {nombre}: {row[2]!r}')
    monto, saldo, cuota = float(row[5]), float(row[7]), float(row[8])
    diatxt = norm(row[3])
    dias = [DIAS[d] for d in DIAS if d in diatxt]
    if num >= PRIMER_2X15:
        tipo = '2x15'
        if len(dias) != 2:
            raise SystemExit(f'{nombre}: es 2x15 (cliente {num}) pero trae días {diatxt!r}')
    else:
        tipo = 'semanal'
        if len(dias) != 1:
            raise SystemExit(f'{nombre}: es Semanal (cliente {num}) pero trae días {diatxt!r}')
    total_pagos = PAGOS_TIPO[tipo]
    # Factor del crédito: el de su tipo, salvo la tasa preferencial
    # del 44% en Semanal (cuota = monto x factor / pagos lo decide).
    factor = None
    for cand in ([FACTORES[tipo]] if tipo != 'semanal' else [1.52, FACTOR_PREFERENCIAL]):
        if abs(cuota - round(monto * cand / total_pagos, 2)) <= 0.51:
            factor = cand
            break
    if factor is None:
        raise SystemExit(f'NO CUMPLE cuota con ningún factor conocido: {nombre}: cuota {cuota}, monto {monto}, tipo {tipo}')
    preferencial = (factor == FACTOR_PREFERENCIAL)
    if preferencial and norm(nombre) not in TASA_PREFERENCIAL_44:
        raise SystemExit(f'{nombre}: cuota de 44% pero no está en la lista confirmada por Víctor')
    if isinstance(row[4], (int, float)):
        faltantes = round(float(row[4]), 5)
    else:
        faltantes = round(saldo / cuota, 5)
        print(f'AVISO: {nombre}: NO DE PAGOS no numérico ({row[4]!r}); faltantes = saldo/cuota = {faltantes}')
    if abs(faltantes - saldo / cuota) > 0.01:
        raise SystemExit(f'NO CUMPLE faltantes = saldo / cuota: {nombre}: {faltantes} vs {saldo / cuota}')

    pagos, ceros = [], []
    ultima = None
    for j in range(9, 30):
        v = row[j]
        if not isinstance(v, (int, float)):
            continue
        f = None
        if hay_fechas:
            cruda = frow[j] if j < len(frow) else None
            f = parse_fecha(cruda)
            if not fecha_valida(f, des):
                f = reparar_anio(f, des)
                if f is not None:
                    cont['año reparado'] += 1
                    print(f'AVISO: {nombre} semana {j - 8}: fecha {cruda!r} → {f} (año reparado)')
            if fecha_valida(f, des):
                cont['fechaHoja'] += 1 if v > 0 else 0
            else:
                f = None
        if f is None and (v > 0 or not hay_fechas):
            f = siguiente_dia_pago(ultima or des, dias)
            if f is None or f > CORTE:
                raise SystemExit(f'Pago sin fecha utilizable: {nombre}, semana {j - 8}, ${v}')
            if hay_fechas:
                cont['aproximada por intervalo'] += 1
                print(f'AVISO: {nombre} semana {j - 8}: fecha aproximada por ritmo → {f}')
            else:
                cont['sinFilaFechas'] += 1
        if f is not None:
            ultima = f
            if v > 0:
                pagos.append({'fecha': f.isoformat(), 'monto': v})
            else:
                ceros.append(f.isoformat())
        else:
            cont['cerosOmitidos'] += 1
    fechas_pago = {p['fecha'] for p in pagos}
    no_pagos = []
    for f in ceros:
        if f in fechas_pago or f in no_pagos:
            cont['cerosOmitidos'] += 1
            continue
        no_pagos.append(f)
    cont['ceros'] += len(no_pagos)
    # Reconciliación fila por fila: suma de pagos = total − saldo
    # (con SU factor), salvo la diferencia tolerada y documentada.
    suma = sum(p['monto'] for p in pagos)
    total_credito = round(monto * factor, 2)
    dif = round(suma - (total_credito - saldo), 2)
    if abs(dif) > 0.02:
        if norm(nombre) in DIFERENCIA_TOLERADA and abs(dif - DIFERENCIA_TOLERADA[norm(nombre)]) <= 0.02:
            print(f'AVISO: {nombre}: pagos suman ${dif:,.2f} de MÁS que (total − saldo); se importa con el saldo exacto de la hoja (${saldo:,.2f})')
        else:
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
        'factor': factor,
        'tasaPreferencial': preferencial,
        'pagos': pagos,
        'noPagos': no_pagos,
    })

# Totales de la HOJA completa (con Yuli): verificados de antemano.
n_hoja = len(clientes)
des_hoja = sum(c['montoOtorgado'] for c in clientes)
saldo_hoja = sum(c['saldo'] for c in clientes)
print(f'Hoja completa: {n_hoja} clientes, desembolsado ${des_hoja:,.2f}, saldo ${saldo_hoja:,.2f}')
if (n_hoja, des_hoja, saldo_hoja) != (68, 316000.0, 295820.0):
    raise SystemExit('NO CONCILIA la hoja contra las cifras verificadas (68 / $316,000 / $295,820)')
pref = {norm(c['nombre']) for c in clientes if c['tasaPreferencial']}
if pref != TASA_PREFERENCIAL_44:
    raise SystemExit(f'La lista de tasa preferencial 44% no coincide con la confirmada: {sorted(pref)}')

clientes = [c for c in clientes if norm(c['nombre']) not in EXCLUIR]
n_imp = len(clientes)
des_imp = sum(c['montoOtorgado'] for c in clientes)
saldo_imp = sum(c['saldo'] for c in clientes)
print(f'Sin los excluidos ({", ".join(sorted(EXCLUIR))}): {n_imp} clientes, desembolsado ${des_imp:,.2f}, saldo ${saldo_imp:,.2f}')
if (n_imp, des_imp, saldo_imp) != (67, 313000.0, 295820.0):
    raise SystemExit('NO CONCILIA tras la exclusión (67 / $313,000 / $295,820)')

clientes.extend(EXTRA_AUTORIZADO)
tot_des = sum(c['montoOtorgado'] for c in clientes)
tot_saldo = sum(c['saldo'] for c in clientes)
tot_pagado = sum(p['monto'] for c in clientes for p in c['pagos'])
if (len(clientes), tot_des, tot_saldo) != (68, 316000.0, 299945.0):
    raise SystemExit(f'NO CONCILIA el total con el extra autorizado: {len(clientes)} / ${tot_des:,.2f} / ${tot_saldo:,.2f}')

data = {
    'cartera': 'Luis Nicida',
    'generadoDe': f'{xlsx.split("/")[-1]} (hoja Ventas, filas de cliente con su fila de fechas inmediata abajo) + 1 crédito autorizado por Víctor que no viene en el Excel (Alicia Vidaña Magaña); Yuli Hanel Luria Cruz excluida por instrucción de Víctor',
    'esperado': {
        'clientes': 68,
        'desembolsado': 316000.0,
        'saldo': 299945.0,
        'pagadoHistorico': round(tot_pagado, 2),
    },
    'clientes': clientes,
}
with open(out, 'w', encoding='utf-8') as fh:
    json.dump(data, fh, ensure_ascii=False, indent=1)
print(f'{out}: {len(clientes)} clientes (67 de la hoja + Alicia Vidaña Magaña autorizada), desembolsado ${tot_des:,.2f}, '
      f'saldo ${tot_saldo:,.2f}, pagos en celdas ${tot_pagado:,.2f} '
      f'({sum(len(c["pagos"]) for c in clientes)} pagos: {cont["fechaHoja"]} con fecha de la hoja, '
      f'{cont["año reparado"]} con año reparado, {cont["aproximada por intervalo"]} aproximadas por ritmo, '
      f'{cont["sinFilaFechas"]} de la fila sin fechas de Irene Rueda; '
      f'{cont["ceros"]} no-pagos, {cont["cerosOmitidos"]} ceros omitidos) — CONCILIA ✔')
