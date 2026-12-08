# Crecimiento Futuro — Aplicación de cobranza

Aplicación web multiusuario de **Crecimiento Futuro**. Una sola aplicación con
inicio de sesión: cada asesor entra con su usuario y contraseña y solo ve su
cartera; la cuenta maestra (Víctor) ve todas las carteras, el panel «Resumen de
carteras» y la administración de usuarios.

Aplicación de cobranza con pagos que se
aplican al momento, cajas manuales que solo abre/cierra la cuenta maestra,
bitácora, GPS y hora por pago, modo sin conexión, adelanto como marca de $0,
condonación solo maestra, resumen del día siguiente sin montos para asesores y
lista imprimible), con la identidad de Crecimiento Futuro (vino #7a1e2c /
#571222 + azul marino #0d2b52 + blanco, logo oficial CF) y sus propias reglas
de crédito y de mora, descritas abajo.

## Tipos de crédito

El asesor solo captura el **monto otorgado**; la app calcula el saldo total
como monto × (1 + tasa) y cada pago como saldo ÷ nº de pagos, redondeando a
centavos:

| Tipo      | Pagos | Días de pago              | Interés fijo | Ejemplo con $3,000        |
|-----------|-------|---------------------------|--------------|---------------------------|
| Diario    | 25    | Lunes a viernes           | 37.5%        | Saldo $4,125 · pago $165  |
| Semanal   | 8     | Un día elegido (lun–vie)  | 52%          | Saldo $4,560 · pago $570  |
| 2x15      | 15    | Dos días elegidos (lun–vie)| 57.5%       | Saldo $4,725 · pago $315  |

El tipo y el/los día(s) de pago quedan guardados en cada crédito y se muestran
en la tarjeta del cliente, el estado de cuenta y los PDF. La cobranza la manda
el día de pago de **cada cliente** según su tipo (no hay un día fijo por
cartera): la lista de Ventas y lo esperado del día solo incluyen a quienes les
toca pagar ese día. Sábados, domingos y días festivos no cobra nadie
(festivos cargados: 16-sep-2026, 16-nov-2026, 25-dic-2026 y 01-ene-2027, los
que las hojas de los asesores no traen como columna de cobro).

## Mora por atraso acumulado

Un cliente está **en mora** cuando va **en atraso**, y el atraso se mide
acumulado a la fecha, no contando días sin pago (un pago doble o triple cubre
los días siguientes):

> atraso = pagos que ya debían ir − pagos equivalentes ya hechos
> programados: días de pago del cliente desde su primer pago hasta la fecha
> (tope: el nº total de pagos de su crédito); hechos: (total del crédito −
> saldo actual) ÷ pago.

La mora de la cartera es el **saldo completo** de los clientes en atraso ÷
saldo total por recaudar de la cartera. Semáforo: atraso > 0 = «Atrasado»;
2 o más pagos de atraso = «Crítico». El cliente sale de mora al ponerse al
corriente. (La mora del día de la conciliación — la cuota de los marcados
«No dio pago» hoy — se mantiene como concepto aparte.)

## Usuarios iniciales (contraseñas temporales)

| Usuario        | Contraseña temporal | Rol     | Cartera          |
|----------------|---------------------|---------|------------------|
| `victor`       | `victor2026`        | Maestra | Todas + panel + Administración |
| `gregorio`     | `gregorio2026`      | Maestra | Todas + panel + Administración (segunda cuenta maestra, creada el 2026-12-08) |
| `jennifer`     | `jennifer2026`      | Asesora | Jennifer Fonseca |
| `daniel`       | `daniel2026`        | Asesor  | Daniel Ficachi   |
| `virginia`     | `virginia2026`      | Asesora | Virginia Sanchez |
| `nathanael`    | `nathanael2026`     | Asesor  | Nathanael Candelario |
| `mayra`        | `mayra2026`         | Asesora | Mayra Isabel     |
| `jorgeborvonio`| `jorgeborvonio2026` | Asesor  | Jorge Borvonio   |
| `luis`         | `luis2026`          | Asesor  | Luis Nicida      |
| `rafaela`      | `rafaela2026`       | Asesora | Rafaela Ficachi  |

**Importante:** cada quien debe cambiar su contraseña al entrar por primera
vez (en «Mi contraseña»). La cuenta maestra puede crear y desactivar
asesores, asignar carteras, restablecer contraseñas y crear carteras nuevas
desde «Administración».

## Cómo correrla en local

Requiere Node.js 22 o más nuevo (usa el SQLite integrado de Node).

```bash
npm install
npm run seed     # crea la base con la cuenta maestra y las 8 carteras vacías
npm start        # http://localhost:3000
```

Variables de entorno:

- `PORT` — puerto (por defecto 3000).
- `DB_PATH` — ruta del archivo SQLite (por defecto `data/crecimientofuturo.db`).
- `SESSION_SECRET` — secreto para firmar las sesiones. **Pon uno propio en producción.**

## Importación de carteras (hojas de los asesores)

Las carteras llegan como Excel con la hoja «Ventas» (mismo formato):
`importacion/extraer_cartera.py` (y `extraer_jennifer.py` para la primera)
genera un `import-<asesor>.json` y cada `import-once-<asesor>.js` carga esa
cartera **una sola vez** al arrancar (si ya tiene clientes, no hace nada).
Se guarda el saldo exacto de la hoja (nunca se reconstruye como pagos enteros
× cuota, porque los pagos parciales lo mueven y «PAGOS FALTANTES» puede ser
fraccionario), el historial diario como pagos ya aplicados y los días en 0
como marcas «No dio pago». Sin datos de contacto: las hojas no los traen y no
se inventan.

Carteras importadas al 2026-12-03 (todas Diario por ahora):

| Cartera          | Clientes | Desembolsado | Saldo por pagar |
|------------------|----------|--------------|-----------------|
| Jennifer Fonseca | 41       | $172,000     | $126,450        |
| Mayra Isabel     | 30       | $109,000     | $81,695         |
| Daniel Ficachi   | 49       | $208,000     | $179,703        |
| Virginia Sanchez | 50       | $212,000     | $152,877        |
| Nathanael Candelario | 50   | $229,500     | $157,501        |
| Jorge Borvonio   | 40       | $164,000     | $111,450        |

Total importado: **260 clientes, saldo $809,676**. Faltan solo las hojas
de Luis Nicida y Rafaela Ficachi. El detalle de cada importación y su
verificación de mora está en `RESUMEN.md`.
