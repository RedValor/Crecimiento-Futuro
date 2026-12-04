#!/usr/bin/env python3
"""Extrae los datos de contacto de los directorios de clientes que pasó
Víctor para las 7 carteras restantes de Crecimiento Futuro y genera
import-directorios.json para import-once-directorios.js.

Víctor mandó un directorio por cartera (hoja «Clientes»: Cedula,
Nombre, Apellido, Apodo, Celular, Ciudad, Barrio, Direccion) y pidió
agregar a TODOS: los clientes activos de la cartera reciben sus datos
de contacto en su registro, y quienes no están activos se registran
como personas «Sin crédito» de esa cartera, por si se reactivan.
Mapeo fijado por Víctor: se omiten Cédula, Apodo y Barrio; la Ciudad
es el municipio y la Dirección trae calle y colonia.

Reglas de cruce (las de la carga de Jennifer, extendidas):
- Cruce por nombre completo normalizado (minúsculas, sin acentos,
  espacios colapsados: el criterio de normalizarTexto de la app).
- Coincidencias con error de dedo evidente (una letra cambiada,
  apellido truncado, «de/del», segundo nombre agregado o duplicado)
  SÍ se cargan: están en el mapa ALIAS de abajo, revisado nombre por
  nombre contra ambos listados, y cada uno queda documentado en el
  RESUMEN.
- Coincidencias DUDOSAS no se cargan en absoluto (mapa DUDOSOS):
  cuando el parecido es con un cliente de OTRA cartera o difiere un
  apellido completo. Casos señalados por el coordinador: «Ana Lilia
  Zeferino Jimenez» del directorio de Luis es la clienta de Jennifer
  (NO la «Ana Lilia Zeferino Martinez» de Luis) y «Celinda Bautista
  Mendoza» no es su «Celinda Bautista Lopez»; «Carlos Ricardo
  Fernandez Ledesma» no es el «Carlos Ricardo Sanchez Ledesma» de
  Jorge; «Jose Alberto Meza Cruz» y «Luis Alberto Izquierdo Jimenez»
  no son los Meza Torres / Izquierdo Martinez de Virginia.
- Quien es cliente activo de OTRA cartera no se enriquece ni se
  registra como persona desde un directorio ajeno: se omite y se
  cuenta. Lo mismo si el nombre es una variante evidente de ese
  cliente (p. ej. «Idalia Yazadeth Romero Cruz» en el directorio de
  Nathanael es la clienta de Mayra «…Romero de la Cruz»).
- Personas nuevas: quien no es cliente de ninguna cartera se
  registra como persona «Sin crédito» asociada a la cartera del
  directorio, UNA sola vez (en la primera cartera donde aparezca),
  cruzando también contra las personas ya elegidas de directorios
  anteriores y contra variantes evidentes de clientes (mismos
  apellidos en otro orden, nombre sin el segundo nombre, etc.): esas
  variantes NO se registran como persona para no duplicar registros.
- Teléfonos claramente falsos (no 10 dígitos, o todos los dígitos
  iguales: 0000000, 111111111, «-------», 922-000000…) NO se cargan
  como teléfono (para que no aparezca un botón de WhatsApp falso),
  pero sí la dirección, y quedan documentados.
- Registros repetidos dentro de un directorio se deduplican por
  nombre normalizado, prefiriendo el que traiga teléfono válido.
- Caso especial: Dora Simota (Rafaela) se carga desde el directorio
  de Cartera 1, por instrucción expresa (ver DORA abajo); en el
  directorio propio de Rafaela también aparece, como «Dora Simota
  Sanchez», pero con OTRO teléfono (922-141-4482): se carga el de
  Cartera 1 (922-157-6618) y la discrepancia queda asentada.

El script se detiene con error si los conteos por cartera no
reproducen exactamente los verificados a mano (ESPERADO).
"""
import difflib
import glob
import json
import re
import sys
import unicodedata
from collections import Counter

import openpyxl

APP = '/home/hatch/workspace/crecimiento-futuro-app'
FILES = '/home/hatch/workspace/user/files'
OUT = f'{APP}/import-directorios.json'


def norm(s):
    s = str(s or '').lower()
    s = ''.join(c for c in unicodedata.normalize('NFD', s)
                if unicodedata.category(c) != 'Mn')
    return re.sub(r'\s+', ' ', s).strip()


def limpio(v):
    """Texto limpio o None; un valor de puro relleno ('.', '-', '0') no es dato."""
    s = re.sub(r'\s+', ' ', str(v or '')).strip()
    if not s or set(s) <= set('.,- '):
        return None
    return s


def tel_valido(v):
    d = re.sub(r'\D', '', str(v or ''))
    if len(d) != 10 or len(set(d)) == 1:
        return None
    return d


def componer_direccion(direccion, ciudad):
    """Direccion + Ciudad (municipio) con el criterio de la app, como en
    la carga de Jennifer: la ciudad va al final salvo que ya viniera."""
    partes = []
    if direccion:
        partes.append(direccion.rstrip(',').strip())
    if ciudad:
        ultima = norm(partes[-1].split(',')[-1]) if partes else ''
        if ultima != norm(ciudad):
            partes.append(ciudad)
    return ', '.join(p for p in partes if p) or None


# ---------------------------------------------------------------------------
# Mapa de alias revisado a mano: nombre del DIRECTORIO (normalizado) ->
# nombre del cliente en la app. Solo errores de dedo evidentes.
ALIAS = {
    'rafaela': {
        'guadalupe ibanez absalon': 'Guadalupe Ibañes Absalon',
        'guadalupe del carmen mendez rodriguez': 'Guadalupe de Carmen Mendez Rodriguez',
        'jessica del carmen leon patino': 'Jessica de Carmen Leon Patiño',
        'jesus benjamin linares ramirez': 'Jesus Benjamin Linarez Ramirez',
        'juan vicente mateo orriz': 'Juan Vicente Mateo Ortiz',
        'lidia toledo toledo cordova': 'Lidia Toledo Cordova',
        'maria esther rdriguez ordaz': 'Maria Esther Rodriguez Ordaz',
        'maria magdelana pantoja ixtepan': 'Maria Magdalena Pantoja Ixtepan',
        'nora patricia torres izquierdo': 'Nora Patricia Torres Izquiero',
        'rafel perez hernandez': 'Rafael Perez Hernandez',
        'teresa sancehz villalobos': 'Teresa Sanchez Villalobos',
        'teresa ramirez candado': 'Teresa Ramirez Condado',
        'xachiel arlette torres bernabe': 'Xachiel Torres Bernabe',
        'alvaro alor santos': 'Alvaro Alor',
    },
    'mayra': {
        'esefania gonzalez sanchez': 'Estefana Gonzalez Sanchez',
        'estefania gonzalez sanchez': 'Estefana Gonzalez Sanchez',
        'idalia yazadeth romero cruz': 'Idalia Yazadeth Romero de la Cruz',
        'karla maria antonio gonzalez': 'Karla Mariana Antonio Gonzalez',
    },
    'nathanael': {
        'cynthia paol sanchez cruz': 'Cynthia Paola Sanchez Cruz',
        'haylin castillo torres': 'Haylin Castillo Tores',
        'juana luz ramis mejia': 'Juana Luz Ramos Mejia',
        'leonila hernandez fernandez': 'Leonila Hernandez Hernandez',
        'maria del rosario jimenez gomez': 'Maria de Rosario Jimenez Gomez',
        'maria veronica antonio martinez': 'Maria Veronica Antonio',
    },
    'jorge': {
        'claudia vasquez leon': 'Claudia Vazquez Leon',
        'jose antonio cordova hernandez': 'Jose Antonio Cordova Fernandez',
        'karla jeanette guillen hernandez': 'Karla Janette Guillen Hernnadez',
        'luis daniel pacheco mistega': 'Luis Daniel Pachec Mistega',
        'rosa erika perez paredes': 'Rosa Erika Perez Pareds',
        'tomasa hernandez hernandez': 'Tomasa Hernandez Hernnadez',
    },
    'luis': {
        'dali zay cruz huervo': 'Dalizay Cruz Huervo',
        'karen esther espinoza hernandez': 'Karen Esther Espinosa Hernandez',
        'samia guadalupe garcia hernandes': 'Samia Guadalupe Garcia Hernandez',
        'luz elena ucanga elvirez': 'Luz Elena Uscanga Elvirez',
        'lorena morrugares cortez': 'Lorena Morrugares Cortes',
        'jazmin aidee perez dioniosio': 'Jazmin Aidee Perez Dionisio',
        'rosa itzel grcia rodriguez': 'Rosa Itzel Garcia Rodriguez',
        'emanuel martinez lopez': 'Enmanuel Martinez Lopez',
        'keila maria jimenez francisco': 'Keyla Maria Jimenez Francisco',
        'maria del carmen gomez antonio': 'Maria del Carmen Gonzalez Antonio',
        'esmeralda de rosario moreno munoz': 'Esmeralda del Rosario Moreno Muñoz',
        'danilo danilo cruz martinez': 'Danilo Cruz Martinez',
        'jacqueline pacheco francisco': 'Jacquelin Pacheco Francisco',
        'alicia vidan magana': 'Alicia Vidaña Magaña',
        'zuleyma del carmen morales joaquin': 'Zuleyma Morales Joaquin',
    },
    'virginia': {
        'dositela villanueva hernandez': 'Dositela Villanueva Hernnadez',
        'felicitas chiguil bustamante': 'Felicitas Chiguel Bustamante',
        'freddy salomon gomez valencia': 'Freddy Salomo Gomez Valencia',
        'ruth maria rodriguez santos': 'Ruth Maria Rodirguez Santos',
        'sobeida sanchez lopez': 'Zobeyda Sanchez Lopez',
    },
    'daniel': {
        'adihail hernandez alor': 'Adihail Hernnadez Alor',
        'alma delia lopez mateo': 'Alma Delia Lopez Toledo',
        'aurora nallely jarquin jarquin': 'Aurora Nayeli Jarquin Jarquin',
        'bernardo marcelo alor campos': 'Bernardo Alor Campos',
        'guillermina ramirez solis': 'Guillermina Ramirez Rolis',
        'keyla josseline milagro hipolito': 'Keyla Joseline Milagr Hipolito',
        'marcos cazarez vazquez': 'Marcos Cazares Vazquez',
        'nohemi alor oropeza': 'Noemi Alor Oropeza',
        'rocio guadalupe alvizar organist': 'Rocio Guadalupe Alvizar Organista',
        'thalia estefania de la cruz perez': 'Thalia Estefana de la Cruz Perez',
    },
}

# Coincidencias dudosas señaladas: NO se cargan en absoluto (ni al
# cliente parecido ni como persona). Clave: nombre del directorio.
DUDOSOS = {
    'luis': {
        'ana lilia zeferino jimenez': 'es la clienta de Jennifer (directorio de Cartera 1, mismo teléfono); NO es la «Ana Lilia Zeferino Martinez» de Luis',
        'celinda bautista mendoza': 'no es la «Celinda Bautista Lopez» de Luis (difiere el segundo apellido)',
    },
    'jorge': {
        'carlos ricardo fernandez ledesma': 'no es el «Carlos Ricardo Sanchez Ledesma» de Jorge (difiere el primer apellido)',
    },
    'virginia': {
        'jose alberto meza cruz': 'no es el «Jose Alberto Meza Torres» de Virginia (difiere el segundo apellido)',
        'luis alberto izquierdo jimenez': 'no es el «Luis Alberto Izquierdo Martinez» de Virginia (difiere el segundo apellido)',
    },
}

DIRECTORIOS = [
    ('rafaela', 'Rafaela Ficachi', 'Clientes_Cartera_2-Mina_-_Semanal_y_2x15_2026-12-04.xlsx'),
    ('mayra', 'Mayra Isabel', 'Clientes_Cartera_3-Cosolea_-_Diario_1_2026-12-04.xlsx'),
    ('nathanael', 'Nathanael Candelario', 'Clientes_Cartera_4-Cosolea_-_Diario_2_2026-12-04.xlsx'),
    ('jorge', 'Jorge Borvonio', 'Clientes_Cartera_5-Jaltipan_-_Diario_2026-12-04.xlsx'),
    ('luis', 'Luis Nicida', 'Clientes_Cartera_6-Cos._Jal_-_Semanal_y_2_x15_2026-12-04.xlsx'),
    ('virginia', 'Virginia Sanchez', 'Clientes_Cartera_Mina_diario_2_2026-12-04.xlsx'),
    ('daniel', 'Daniel Ficachi', 'Clientes_Cartera_Mina_diario_3_2026-12-04.xlsx'),
]

# Conteos verificados a mano contra ambos listados (clientes de la app
# tomados de los import-*.json). Si el cruce no los reproduce, el
# script se detiene y no genera nada.
ESPERADO = {
    'rafaela': {'exactos': 47, 'alias': 14, 'especiales': 1, 'sinDatos': ['Reyna Hipolito Alvarado'], 'otraCartera': 1},
    'mayra': {'exactos': 26, 'alias': 3, 'especiales': 0, 'sinDatos': ['Manuel Alejandro Pineda Trujillo'], 'otraCartera': 0},
    'nathanael': {'exactos': 44, 'alias': 6, 'especiales': 0, 'sinDatos': [], 'otraCartera': 6},
    'jorge': {'exactos': 30, 'alias': 6, 'especiales': 0, 'sinDatos': ['Carlos Ricardo Sanchez Ledesma', 'Guadalupe Candido de Jesus', 'Feliciana Martinez Vidal', 'Manuela Guillen Cruz'], 'otraCartera': 3},
    'luis': {'exactos': 45, 'alias': 15, 'especiales': 0, 'sinDatos': ['Claudia Luria Lopez', 'Eva Morrugares Dolores', 'Judith Gonzalez Hernandez', 'Yessica Jimenez Cruz', 'Paula Morales', 'Ana Lilia Zeferino Martinez', 'Celinda Bautista Lopez', 'Manuela Guilen Cruz'], 'otraCartera': 1},
    'virginia': {'exactos': 43, 'alias': 5, 'especiales': 0, 'sinDatos': ['Jose Alberto Meza Torres', 'Luis Alberto Izquierdo Martinez'], 'otraCartera': 3},
    'daniel': {'exactos': 36, 'alias': 10, 'especiales': 0, 'sinDatos': ['Maria del Rosario Guzman Marmolejo', 'Reyna Cruz Hipolito', 'Guadalupe Trejo Garcia'], 'otraCartera': 3},
}


def cargar_directorio(fname):
    path = glob.glob(f'{FILES}/{fname}')[0]
    wb = openpyxl.load_workbook(path, data_only=True)
    ws = wb['Clientes']
    regs, orden, duplicados = {}, [], 0
    for row in ws.iter_rows(min_row=2, values_only=True):
        nombre_dir = limpio(f"{row[1] or ''} {row[2] or ''}")
        if not nombre_dir:
            continue
        nombre_dir = nombre_dir.rstrip('.').strip()
        k = norm(nombre_dir)
        reg = {
            'nombreDir': nombre_dir,
            'phone': tel_valido(row[4]),
            'celularCrudo': row[4],
            'direccion': componer_direccion(limpio(row[7]), limpio(row[5])),
        }
        if k in regs:
            duplicados += 1
            # Se prefiere el registro con teléfono válido (y con dirección).
            prev = regs[k]
            if (prev['phone'] is None and reg['phone'] is not None) or \
               (prev['phone'] == reg['phone'] and not prev['direccion'] and reg['direccion']):
                regs[k] = reg
        else:
            regs[k] = reg
            orden.append(k)
    return regs, orden, duplicados


def tokens(k):
    return Counter(k.split())


def primer_compatible(a, b):
    """El primer nombre debe ser el mismo o una variante de dedo: si el
    primer nombre es otro (Ana vs María, Carlos vs Raúl, María vs
    Macrina, Mayra vs María), es otra persona aunque comparta
    apellidos. La variante de dedo exige parecido alto y a lo más una
    letra de diferencia de largo (Esefania/Estefania, Rafel/Rafael)."""
    if a == b:
        return True
    return abs(len(a) - len(b)) <= 1 and \
        difflib.SequenceMatcher(None, a, b).ratio() >= 0.85


def es_variante(k_dir, k_ref):
    """¿Es k_dir una variante evidente del mismo nombre k_ref? Mismo
    primer nombre (o su variante de dedo) y el resto casi idéntico:
    mismos tokens en otro orden, subconjunto (falta/sobra un nombre o
    apellido) o parecido alto del resto."""
    ta, tb = k_dir.split(), k_ref.split()
    if not ta or not tb or not primer_compatible(ta[0], tb[0]):
        return False
    ra, rb = ' '.join(ta[1:]), ' '.join(tb[1:])
    ca, cb = tokens(' '.join(ta[1:])), tokens(' '.join(tb[1:]))
    if ca == cb:
        return True
    if ca and cb and (ca <= cb or cb <= ca):
        return True
    inter = sum((ca & cb).values())
    if max(sum(ca.values()), sum(cb.values()), 1) and inter / max(sum(ca.values()), sum(cb.values())) >= 0.85:
        return True
    return difflib.SequenceMatcher(None, ra, rb).ratio() >= 0.85


# Clientes de la app por cartera (de los import-*.json, que son los
# listados con los que se cargaron las carteras).
clientes, clientes_todos = {}, {}
for clave in ['jennifer', 'rafaela', 'mayra', 'nathanael', 'jorge', 'luis', 'virginia', 'daniel']:
    d = json.load(open(f'{APP}/import-{clave}.json'))
    clientes[clave] = {norm(c['nombre']): c['nombre'] for c in d['clientes']}
    for k, v in clientes[clave].items():
        clientes_todos.setdefault(k, (clave, v))

salida = {'carteras': []}
pool_personas = {}   # norm -> (cartera, registro) de personas ya elegidas
errores = []

for clave, nombre_cartera, fname in DIRECTORIOS:
    regs, orden, duplicados = cargar_directorio(fname)
    propios = clientes[clave]
    otros = {k: v for k, v in clientes_todos.items() if v[0] != clave}
    alias = ALIAS.get(clave, {})
    dudosos = DUDOSOS.get(clave, {})
    contactos, por_cliente = [], {}
    otra_cartera, no_cargadas, variantes, personas, tel_invalidos = [], [], [], [], []

    def agregar_contacto(nombre_app, reg, fuente, nombre_dir=None):
        if nombre_app in por_cliente:
            prev = por_cliente[nombre_app]
            if prev['phone'] and reg['phone'] and prev['phone'] != reg['phone']:
                errores.append(f'{clave}: {nombre_app} recibe dos teléfonos distintos '
                               f'({prev["phone"]} y {reg["phone"]}); no se generó nada.')
            if not prev['phone'] and reg['phone']:
                prev['phone'] = reg['phone']
            if not prev['direccion'] and reg['direccion']:
                prev['direccion'] = reg['direccion']
            prev['fuente'] += f'+{fuente}'
            return
        c = {'nombre': nombre_app, 'phone': reg['phone'], 'direccion': reg['direccion'],
             'fuente': fuente}
        if nombre_dir:
            c['nombreDirectorio'] = nombre_dir
        por_cliente[nombre_app] = c
        contactos.append(c)
        if reg['phone'] is None and reg['celularCrudo'] not in (None, ''):
            tel_invalidos.append({'nombre': nombre_app, 'celular': str(reg['celularCrudo'])})

    cubiertos = set()
    for k in orden:
        r = regs[k]
        if k in dudosos:
            no_cargadas.append({'nombreDirectorio': r['nombreDir'], 'motivo': dudosos[k]})
            continue
        if k in alias:
            destino = alias[k]
            agregar_contacto(destino, r, 'alias', r['nombreDir'])
            cubiertos.add(norm(destino))
            continue
        if k in propios:
            agregar_contacto(propios[k], r, 'exacto')
            cubiertos.add(k)
            continue
        if k in otros:
            otra_cartera.append({'nombreDirectorio': r['nombreDir'],
                                 'clienteDe': otros[k][1], 'nombreApp': otros[k][0]})
            continue
        # ¿Variante evidente de un cliente (de esta u otra cartera)?
        candidatos = [kk for kk in list(propios) + list(otros)]
        var = next((kk for kk in candidatos if es_variante(k, kk)), None)
        if var is not None:
            dueno = clave if var in propios else otros[var][0]
            variantes.append({'nombreDirectorio': r['nombreDir'],
                              'parecidoA': (propios.get(var) or otros[var][1]),
                              'carteraDelParecido': dueno})
            continue
        # ¿Persona ya elegida en un directorio anterior (o en este)?
        if k in pool_personas:
            variantes.append({'nombreDirectorio': r['nombreDir'],
                              'parecidoA': pool_personas[k][1]['nombre'],
                              'carteraDelParecido': pool_personas[k][0], 'yaRegistrada': True})
            continue
        dup = next((kk for kk in pool_personas
                    if es_variante(k, kk) or
                    (r['phone'] and pool_personas[kk][1]['phone'] == r['phone']
                     and primer_compatible(k.split()[0], kk.split()[0])
                     and difflib.SequenceMatcher(None, k, kk).ratio() >= 0.8)), None)
        if dup is not None:
            variantes.append({'nombreDirectorio': r['nombreDir'],
                              'parecidoA': pool_personas[dup][1]['nombre'],
                              'carteraDelParecido': pool_personas[dup][0], 'yaRegistrada': True})
            continue
        p = {'nombre': r['nombreDir'], 'phone': r['phone'], 'direccion': r['direccion']}
        personas.append(p)
        pool_personas[k] = (clave, p)
        if r['phone'] is None and r['celularCrudo'] not in (None, ''):
            tel_invalidos.append({'nombre': r['nombreDir'], 'celular': str(r['celularCrudo'])})

    # Caso especial: Dora Simota (Rafaela) se carga desde Cartera 1.
    especiales = 0
    if clave == 'rafaela':
        regs1, _, _ = cargar_directorio('Clientes_Cartera_1-Mina_-_Diario_2026-12-03.xlsx')
        r1 = regs1.get('dora simota sanchez') or regs1.get('dora simota')
        if not r1:
            errores.append('rafaela: no se encontró a Dora Simota en el directorio de Cartera 1.')
        else:
            agregar_contacto('Dora Simota', r1, 'especial-cartera1', 'Dora Simota Sanchez (Cartera 1)')
            cubiertos.add('dora simota')
            especiales = 1

    sin_datos = [propios[k] for k in propios if k not in cubiertos]
    n_exactos = sum(1 for c in contactos if c['fuente'] == 'exacto')
    n_alias = sum(1 for c in contactos if 'alias' in c['fuente'])
    esp = ESPERADO[clave]
    resumen = {
        'registrosDirectorio': len(orden), 'duplicadosEnDirectorio': duplicados,
        'exactos': n_exactos, 'alias': n_alias, 'especiales': especiales,
        'contactos': len(contactos), 'personasNuevas': len(personas),
        'sinDatos': sin_datos, 'otraCartera': otra_cartera,
        'noCargadas': no_cargadas, 'variantesOmitidas': variantes,
        'telefonosInvalidos': tel_invalidos,
    }
    if (n_exactos, n_alias, especiales, len(otra_cartera)) != \
       (esp['exactos'], esp['alias'], esp['especiales'], esp['otraCartera']) or \
       sorted(sin_datos) != sorted(esp['sinDatos']):
        errores.append(
            f'{clave}: cruce inesperado — exactos {n_exactos} (esp. {esp["exactos"]}), '
            f'alias {n_alias} (esp. {esp["alias"]}), especiales {especiales} (esp. {esp["especiales"]}), '
            f'otraCartera {len(otra_cartera)} (esp. {esp["otraCartera"]}), '
            f'sinDatos {sin_datos} (esp. {esp["sinDatos"]}).')
    salida['carteras'].append({
        'clave': clave, 'cartera': nombre_cartera, 'archivo': fname,
        'contactos': contactos, 'personas': personas, 'resumen': resumen,
    })
    print(f"{clave}: {len(orden)} registros → {len(contactos)} contactos "
          f"({n_exactos} exactos, {n_alias} alias, {especiales} especiales), "
          f"{len(personas)} personas nuevas, {len(sin_datos)} clientes sin datos, "
          f"{len(otra_cartera)} de otra cartera, {len(no_cargadas)} dudosas no cargadas, "
          f"{len(variantes)} variantes omitidas, {len(tel_invalidos)} teléfonos inválidos")

if errores:
    print('\nERRORES:', file=sys.stderr)
    for e in errores:
        print(' -', e, file=sys.stderr)
    sys.exit(1)

with open(OUT, 'w', encoding='utf-8') as f:
    json.dump(salida, f, ensure_ascii=False, indent=1)
total_p = sum(len(c['personas']) for c in salida['carteras'])
total_c = sum(len(c['contactos']) for c in salida['carteras'])
print(f'\n{OUT}: {total_c} contactos y {total_p} personas nuevas en total')
