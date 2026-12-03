#!/usr/bin/env python3
"""Extrae los datos de contacto de los clientes ACTIVOS de Jennifer
Fonseca desde el directorio general de clientes que pasó Víctor
(Clientes_Cartera_1-Mina_-_Diario_2026-12-03.xlsx, hoja «Clientes») y
genera import-contactos-jennifer.json para
import-once-contactos-jennifer.js.

Reglas (verificadas contra el directorio el 2026-12-03):
- El directorio trae 139 registros de VARIAS carteras; solo se cruza
  contra los 41 clientes de Jennifer (los nombres de
  import-jennifer.json, extraídos de ventas_jeni.xlsx). Nadie más se
  toca, aunque su nombre aparezca en el directorio.
- El cruce es por nombre completo normalizado (minúsculas, sin
  acentos, espacios colapsados: el mismo criterio de normalizarTexto
  de la app). Resultado verificado: 36 de 41 tienen datos.
- 35 cruzan exactos y 1 con el apellido recortado en el directorio:
  «Almareli de la Rosa Molin» es Almareli de la Rosa Molina (nombre
  único en ambas listas; se incluye con el alias documentado abajo).
- 5 clientes de Jennifer NO aparecen en el directorio y quedan como
  están: Susana Sarmiento Symes, Nereida dela Rosa Lopez, Santiago
  Wood Rodriguez, Omar de Jesus Antonio Rodriguez y Rosalba Nieto
  Linarez. Si el cruce no reproduce exactamente ese resultado, el
  script se detiene con error y no genera nada.
- Campos: Celular -> phone (solo dígitos; los 36 traen 10 dígitos; es
  el campo que alimenta el botón de WhatsApp). Direccion + Ciudad ->
  direccion compuesta con el criterio de la app («Calle, Colonia,
  Municipio», solo las partes llenas): la columna Direccion ya trae
  calle y colonia («Quintana Roo 43, Emiliano Zapata»), la Ciudad va
  como municipio al final, salvo que la dirección ya la traiga
  escrita. La columna Barrio viene vacía o con «.» en todo el
  directorio: no aporta nada. Juan Ortiz Leon no trae Direccion: su
  direccion queda solo con el municipio («Minatitlan»), tal como lo
  compondría el formulario de la app.
"""
import json, re, sys, unicodedata
import openpyxl

XLSX = sys.argv[1] if len(sys.argv) > 1 else '/home/hatch/workspace/user/files/Clientes_Cartera_1-Mina_-_Diario_2026-12-03.xlsx'
JENI = sys.argv[2] if len(sys.argv) > 2 else '/home/hatch/workspace/crecimiento-futuro-app/import-jennifer.json'
OUT = sys.argv[3] if len(sys.argv) > 3 else '/home/hatch/workspace/crecimiento-futuro-app/import-contactos-jennifer.json'


def norm(s):
    s = str(s or '').lower()
    s = ''.join(c for c in unicodedata.normalize('NFD', s)
                if unicodedata.category(c) != 'Mn')
    return re.sub(r'\s+', ' ', s).strip()


def limpio(v):
    s = re.sub(r'\s+', ' ', str(v or '')).strip()
    return s or None


# Alias verificado a mano: nombre completo en la app -> nombre tal como
# viene en el directorio (apellido recortado, misma persona).
ALIAS = {'almareli de la rosa molina': 'almareli de la rosa molin'}

SIN_DATOS_ESPERADOS = {
    'susana sarmiento symes',
    'nereida dela rosa lopez',
    'santiago wood rodriguez',
    'omar de jesus antonio rodriguez',
    'rosalba nieto linarez',
}

wb = openpyxl.load_workbook(XLSX, data_only=True)
ws = wb['Clientes']

# El directorio trae nombres repetidos de OTRAS carteras (p. ej. Jose
# Duran Gutierrez viene dos veces): no son asunto de esta carga. Se
# guarda la lista por nombre y solo se exige registro único cuando el
# nombre es de un cliente de Jennifer.
directorio = {}
for row in ws.iter_rows(min_row=2, values_only=True):
    nombre_dir = limpio(f"{row[1] or ''} {row[2] or ''}")
    if not nombre_dir:
        continue
    directorio.setdefault(norm(nombre_dir), []).append({
        'celular': row[4], 'ciudad': limpio(row[5]),
        'barrio': limpio(row[6]), 'direccion': limpio(row[7]),
    })


def buscar(clave, nombre_app):
    regs = directorio.get(clave)
    if not regs:
        return None
    if len(regs) > 1:
        raise SystemExit(
            f'{nombre_app} tiene {len(regs)} registros en el directorio; '
            'no se puede decidir cuál es el bueno. No se generó nada.')
    return regs[0]

jeni = json.load(open(JENI))
contactos, sin_datos = [], []
for c in jeni['clientes']:
    nombre = c['nombre']
    clave = norm(nombre)
    reg = buscar(clave, nombre)
    if reg is None and clave in ALIAS:
        reg = buscar(ALIAS[clave], nombre)
    if reg is None:
        sin_datos.append(nombre)
        continue
    phone = re.sub(r'\D', '', str(reg['celular'] or ''))
    if len(phone) != 10:
        raise SystemExit(f'Celular inesperado para {nombre}: {reg["celular"]!r}')
    partes = []
    if reg['direccion']:
        partes.append(reg['direccion'])
    ciudad = reg['ciudad']
    if ciudad:
        # La ciudad va al final como municipio, salvo que la dirección
        # ya la traiga como última parte (p. ej. «…, Minatitlán»).
        ultima = norm(partes[-1].split(',')[-1]) if partes else ''
        if ultima != norm(ciudad):
            partes.append(ciudad)
    contactos.append({
        'nombre': nombre,
        'phone': phone,
        'direccion': ', '.join(partes) if partes else None,
    })

if len(contactos) != 36 or {norm(n) for n in sin_datos} != SIN_DATOS_ESPERADOS:
    raise SystemExit(
        f'Cruce inesperado: {len(contactos)} con datos y sin datos '
        f'{sin_datos}; se esperaban 36 y los 5 conocidos. No se generó nada.')

salida = {
    'cartera': jeni['cartera'],
    'generadoDe': 'Clientes_Cartera_1-Mina_-_Diario_2026-12-03.xlsx (hoja «Clientes»)',
    'esperado': {'conDatos': 36, 'sinDatos': 5, 'saldoCartera': jeni['esperado']['saldo']},
    'contactos': contactos,
    'sinDatos': sin_datos,
}
with open(OUT, 'w', encoding='utf-8') as f:
    json.dump(salida, f, ensure_ascii=False, indent=1)
print(f'{OUT}: {len(contactos)} contactos, {len(sin_datos)} sin datos en el directorio')
