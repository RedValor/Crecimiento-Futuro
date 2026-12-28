# Crecimiento Futuro — Resumen del proyecto

Estado al 2026-12-03: **las 8 carteras están importadas y conciliadas
(391 clientes, $1,369,806 de saldo) y el código ya está subido a
GitHub** (ver «Publicación» al final). Solo falta crear el servicio en
Render desde el Blueprint del repositorio.

## Auditoría de identidad propia (2026-12-03, instrucción de Víctor)

Son empresas diferentes y no debe quedar NADA de la otra empresa en lo
que se publique. Se buscó en TODO el árbol de la app y de la copia de
despliegue cualquier rastro de la otra empresa: su nombre y sus
variantes escritas, sus siglas, su logo, textos de WhatsApp, recibos y
plantillas que la mencionen, claves de caché PWA, nombres de servicio
y comentarios. El código, las pantallas, los PDF, el manifiesto y el
service worker (caché `crecimientofuturo-*`) ya traían solo la
identidad de Crecimiento Futuro. Lo encontrado estaba en documentación
y metadatos, y se corrigió en la app y en la copia de despliegue:

- `package-lock.json`: el nombre del paquete traía el de la otra
  empresa; quedó `crecimiento-futuro-app`.
- `src/app.js`: el texto alternativo del logo traía las siglas de la
  otra empresa (2 lugares); quedó `alt="CF"`.
- `README.md` y este RESUMEN: se quitaron las menciones y comparaciones
  con la otra empresa.
- Se agregó el `.gitignore` que faltaba en la copia de despliegue.

Verificación posterior: cero coincidencias en ambos árboles, la página
de entrada servida en local solo muestra «Crecimiento Futuro», y la
cadena completa de arranque (seed + los 8 importadores) se corrió en
una base temporal: las 8 carteras imprimen «CONCILIA con la hoja ✔» y
los totales dan 391 clientes y $1,369,806.

## Qué es

Aplicación de cobranza de Crecimiento Futuro, en
`~/workspace/crecimiento-futuro-app/`, con su copia limpia lista para subir en
`~/workspace/crecimiento-futuro-deploy/`.

## Identidad y motor

- **Identidad**: «Crecimiento Futuro» en toda la app y los PDF; paleta vino
  (#7a1e2c / #571222) + azul marino (#0d2b52) + blanco; logo oficial CF
  (transparente) en `public/logo.png`, sobre pastilla blanca en la banda vino
  de los PDF porque su azul marino no contrasta sobre vino; íconos PWA
  regenerados desde ese logo; service worker con caché propio
  (`crecimientofuturo-*`); base `data/crecimientofuturo.db`; `render.yaml`
  con servicio `crecimiento-futuro` y disco `crecimiento-futuro-data`.
- **Motor completo de cobranza**: pagos que se aplican al
  momento, cajas manuales que solo abre/cierra la cuenta maestra desde el
  panel «Resumen de carteras», bitácora, GPS y hora por pago, modo sin
  conexión, adelanto como marca de $0 del día de la caja, condonación solo
  maestra (con «Quitar condonación»), semáforo, resumen del día siguiente sin
  montos para asesores, lista imprimible, vista de PC con menú fijo.
- **Seed**: solo la cuenta maestra y 8 carteras vacías, una por asesor de CF
  (Jennifer Fonseca, Daniel Ficachi, Virginia Sanchez, Nathanael Candelario,
  Mayra Isabel, Jorge Borvonio, Luis Nicida, Rafaela Ficachi), con usuario =
  primer nombre (Jorge Borvonio = `jorgeborvonio`) y contraseñas temporales
  `<usuario>2026`, documentadas en el README (no aquí).

## Tipos de crédito (modelado)

El asesor solo pone el **monto otorgado**; la app calcula
saldo = monto × (1 + tasa) y pago = saldo ÷ nº de pagos, redondeando a
centavos:

| Tipo    | Pagos | Tasa  | Factor | Días de pago |
|---------|-------|-------|--------|--------------|
| Diario  | 25    | 37.5% | 1.375  | Lunes a viernes |
| Semanal | 8     | 52%   | 1.52   | Un día elegido por cliente (lun–vie, obligatorio) |
| 2x15    | 15    | 57.5% | 1.575  | Dos días elegidos por cliente (lun–vie, distintos) |

- Columnas nuevas: `clients.tipo_credito / dia_pago / dia_pago2 /
  total_pagos` y lo mismo en `disbursements` (migración en `src/db.js`).
  Registros sin tipo (legado) se leen como Semanal de 8 pagos.
- **La tasa también se guarda por crédito**: `clients.factor` y
  `disbursements.factor` (factor = 1 + tasa; NULL = el de su tipo).
  La estrenan los 7 créditos Semanal de Luis Nicida con **tasa
  preferencial del 44%** (factor 1.44), confirmada por Víctor el
  2026-12-03 como tasa válida de esos créditos: su atraso y el
  reparto de su capital se calculan con SU factor (`factorDe` en
  `src/util.js`), no con el 52% general del Semanal.
- El tipo y los días se eligen en el alta, la edición (maestra) y el
  redesembolso, y se muestran en la tarjeta, la información de la venta, el
  estado de cuenta (página, texto y PDF) y los PDF.
- **Cobranza por cliente, no por cartera**: lo que manda es el día de pago de
  cada cliente según su tipo (`tocaPagar` en `src/util.js`). Lo esperado, la
  conciliación, la lista imprimible y el recordatorio push solo incluyen a
  quienes les toca pagar el día de la caja. La LISTA de Ventas es la
  excepción desde 2026-12-03: muestra a TODOS los activos con su día
  marcado (ver la sección «Ventas muestra a todos los clientes» abajo). El
  capital por recaudar se reparte con el factor del tipo de **cada**
  cliente.
- **Festivos sin cobro**: sábados, domingos y festivos no le toca pagar a
  nadie. Festivos cargados: **16-sep-2026** y **16-nov-2026** (verificados:
  son los únicos días hábiles sin columna en las hojas de los asesores),
  25-dic-2026 y 01-ene-2027.

## Rol «coordinador» y cuenta de Arturo (2026-12-03)

Víctor pidió un usuario para su coordinador que viera TODAS las carteras.
Como la Administración solo creaba asesores (rol fijo en el código), se
creó un rol nuevo, **«coordinador» = supervisión de SOLO CONSULTA**:

- **Ve todo lo de la maestra en lectura**: las 8 carteras sin asignación
  (`accessiblePortfolios`/`canAccessPortfolio` tratan a admin y
  coordinador igual), el panel «Resumen de carteras» con los totales
  globales y el saldo por recaudar, el detalle de cada caja (sin los
  botones de Abrir/Cerrar), el Resumen del día con su tarjeta de saldo
  por recaudar, «Clientes en mora», estados de cuenta, la lista
  imprimible CON su fila de totales, y la **Bitácora** en lectura.
  Las rutas del panel y la bitácora pasaron de `requireAdmin` a
  `requireSupervision` (admin o coordinador).
- **No opera nada**: una guarda global en `src/app.js` responde **403 a
  cualquier POST del coordinador** que no sea de su propia sesión
  (salir, su contraseña, sus notificaciones push): no abre/cierra cajas,
  no registra pagos, marcas, adelantos ni movimientos, no condona, no
  crea/edita clientes ni créditos y no entra a Administración (esa sigue
  siendo solo `requireAdmin`). Su página de Ventas se pinta en modo
  consulta (sin botones de pago) y el formulario de Editar le da 403.
- **Esquema**: el CHECK de `users.role` ahora admite
  `('admin','asesor','coordinador')`. En `src/db.js` hay una migración
  al arranque, segura e idempotente, que reconstruye la tabla `users`
  de las bases viejas conservando columnas y filas (copia la definición
  de `sqlite_master`, cambia solo el CHECK, verifica el conteo y trabaja
  con claves foráneas apagadas para no tocar `sessions` ni
  `user_portfolios`); probada contra una base con el CHECK viejo sin
  perder ningún dato.
- **Administración**: el formulario de alta trae **selector de rol**
  (Asesor / Coordinador / Maestra) y `POST /admin/usuarios` respeta el
  rol elegido — solo la maestra entra ahí, así que solo ella puede crear
  coordinadores o maestras. Las casillas de carteras solo se asignan al
  rol Asesor. La lista de usuarios muestra el chip «Coordinador».
- **Cuenta creada**: usuario **`arturo`**, nombre «Arturo», rol
  coordinador, contraseña temporal `arturo2026` (debe cambiarla al
  entrar, en «Mi contraseña»). Creada desde la propia Administración ya
  desplegada, con la sesión de la cuenta maestra.
- **Verificado en local** (base fresca): arturo ve panel, totales,
  bitácora y las 8 carteras; todos sus POST de operación dan 403; la
  asesora (Jennifer) sigue viendo solo su cartera, sin panel ni bitácora
  (403) y sin saldos totales.

## El atraso se presenta en pesos, no en pagos (2026-12-03)

Instrucción de Víctor del mismo día: donde la app mostraba el atraso de
un cliente como fracción de pagos («0.27 pagos de atraso»), ahora se
muestra **la cantidad en pesos: atraso en pagos × la cuota de ese
crédito**, con el formato de dinero de la app (`fmtAtrasoPesos` en
`src/util.js`). Aplica en el sello del semáforo de la tarjeta del
cliente, en la vista «Clientes en mora», y en el semáforo del estado de
cuenta (página y PDF). **El cálculo de la mora NO cambia**: sigue
siendo el atraso acumulado en pagos con corte a ayer, y el monto de
mora sigue siendo el saldo completo del cliente. Control verificado con
Jennifer al 02-dic: Denisse Bernal Luis (atraso 0.2727 pagos, su cuota
es $275 — su crédito es de $5,000) muestra **$75.00 de atraso**, y
Dulce Lilia Ortigosa Garcia (atraso 1.8485, su cuota es $330 — crédito
de $6,000) muestra **$610.00 de atraso**. (Ojo: $165 sería la cuota de
un crédito de $3,000; los de ellas son mayores y por eso el atraso en
pesos no es 0.27 × 165.)

## Ventas muestra a TODOS los clientes, marcados con su día (2026-12-03)

Instrucción de Víctor (2026-12-03 por la tarde): en Luis y Rafaela «aparecen
pocos clientes» — la lista de Ventas solo traía a los que les toca pagar el
día de la caja (un jueves: Luis 23 de 68, Rafaela 10 de 63) — y pidió:
«quiero que aparezcan todos, pero marcados los días que les toca, por si
algún cliente quiere adelantar».

- **La lista principal de Ventas ahora trae a TODOS los clientes activos**
  de la cartera (`vistaCartera` en `src/app.js`), con los condonados de hoy
  al final, como antes. Se mantiene la lógica de registro del día: el chip
  «Todos» sigue mostrando solo a los SIN registro hoy (al registrar pago,
  «No dio pago», adelanto o condonación, el cliente sale de «Todos» y queda
  en su apartado), y los conteos de los chips se calculan sobre la lista
  completa con el mismo predicado que usa el navegador al recontar.
- **Cada tarjeta trae marcado su día o días de pago** (`marcaDiasPago` en
  `src/util.js`, insignia `.cc-badge.dias`): Semanal → «Paga los jueves»
  (su día); 2x15 → «Paga Lun y Vie» (sus dos días, en corto); Diario →
  «Diario · Lun a Vie». **Los que les toca HOY van primero** (en su orden
  de siempre) y con la insignia verde «● Hoy» (`.cc-badge.hoy`); los demás
  van ordenados por su próximo día de pago. La ruta del día se sigue
  viendo de un vistazo y el encabezado «Clientes (N)» ahora cuenta a
  todos los activos.
- **Pago anticipado (adelanto de cuota con dinero, no la marca
  «Adelanto»)**: la hoja de un cliente que hoy NO le toca trae «Registrar
  pago» como siempre (el endpoint de pago nunca validó el día de pago) y
  una nota que lo explica; ese pago entra como **pago normal del día de
  la caja**: baja saldo y cuotas al momento, suma a lo recaudado y al
  saldo de caja, y en el atraso acumulado cuenta como pago hecho, así
  que cubre su próximo día programado (el mismo modelo con que un pago
  doble cubre días siguientes). **Lo esperado del día NO cambia**: sigue
  siendo solo la suma de las cuotas de los que les toca hoy
  (`statsCartera` no se tocó), así que la conciliación cierra como
  siempre — el anticipado es dinero recibido fuera de lo esperado, igual
  que ya pasaba con la segunda cuota de un «pago doble» en «Adelantar
  cuotas», y queda listado con su nombre en los «Pagos recibidos» del
  Corte. Para proteger las cifras del día, la hoja de quien hoy no le
  toca NO trae «No dio pago» ni la marca «Adelanto» (hoy no debe pago:
  una marca de no pago suya metería su cuota a la mora del día); si ya
  trae una marca de hoy, «Quitar marca» sigue visible.
- **Sin cambios** en el cálculo de mora, el semáforo, la lista
  imprimible, el recordatorio push ni ninguna cifra: todo eso sigue
  trabajando solo con los que les toca pagar el día de la caja.
- **Verificado en local** (base fresca, «hoy» jueves 2026-12-03): la
  lista de Luis muestra sus **68 clientes (23 con «Hoy»)** y la de
  Rafaela **63 (10 con «Hoy»)**; el asesor Luis y el coordinador Arturo
  ven la misma lista completa. Pago de prueba de una cuota ($760) a
  Gilberta Vidal Bautista (Semanal de viernes) en jueves: su saldo bajó
  de $1,520 a $760 y sus pagos por cobrar de 2 a 1, lo recaudado del día
  subió a $760 y **lo esperado de Luis quedó intacto en $18,510**; su
  tarjeta quedó en «Pagaron» con su marca «Paga los viernes». El pago
  de prueba se quitó y todo volvió a su estado exacto (saldo $1,520,
  recaudado $0, mora de Luis $35,680 = 11.90% y la de Jennifer $1,785 =
  1.41%, sin cambios).
- **Publicado el mismo 2026-12-03** (commit `3382b6c`, 48 archivos) y
  verificado EN VIVO con la cuenta maestra: Ventas de Luis muestra sus
  68 clientes (23 con «Hoy», en orden, los 68 con su marca de días) y la
  de Rafaela sus 63 (10 con «Hoy»); Jennifer sigue en mora 1.4% y
  Arturo entra como coordinador y ve la lista completa en modo
  consulta, sin regresiones.

## Instalación PWA en Chrome de Android (2026-12-03)

Queja de los asesores (2026-12-03 por la tarde): en Chrome de Android
NO les aparece la opción de instalar la app / añadirla a pantalla
principal. Revisión completa de instalabilidad:

- **Lo que ya estaba bien:** el HTML (login y pantallas internas) enlaza
  `/manifest.webmanifest` (200, `application/manifest+json`, JSON
  válido: name/short_name «Crecimiento Futuro», `start_url: /`,
  `display: standalone`, theme `#571222`, fondo blanco) y los íconos
  192, 512 y maskable 512 existen con sus dimensiones exactas y
  responden 200. La estructura es la misma de la app hermana.
- **Causa raíz (tres huecos):** (1) `/manifest.json` respondía **404**
  (ya observado el día del lanzamiento): el manifiesto solo vivía en
  `.webmanifest` y cualquier flujo de Chrome/Android que busca la ruta
  `.json` lo daba por inexistente. (2) El service worker solo se
  registraba desde `public/app.js`, que **no carga en la página de
  inicio de sesión** — justo la primera que abre el asesor al tocar el
  enlace — y solo tras el `load` de una pantalla interna; en la primera
  visita Chrome no tenía worker activo/controlando al momento de
  evaluar la instalación. (3) La instalación del worker usaba
  `cache.addAll`: si UN estático fallaba en el celular del asesor (red
  inestable), la instalación entera del worker fallaba en silencio
  (el `.catch` vacío) y Chrome jamás ofrecía instalar.
- **Corrección:** ruta nueva `GET /manifest.json` que sirve el mismo
  manifiesto con su tipo correcto (`src/app.js`); registro del worker
  en línea dentro de `PWA_HEAD`, presente en TODAS las páginas incluida
  la de login, inmediato y sin depender de `app.js`; e instalación del
  worker resiliente en `public/sw.js` (cada estático se cachea por
  separado con `Promise.allSettled`) con cachés renombradas a **v2**
  (`crecimientofuturo-estaticos-v2` / `-paginas-v2`) para que el worker
  corregido llegue también a los celulares que ya traían el v1.
- **Verificado en local y EN VIVO** tras el redespliegue (commit
  `7cc8cb2ed1d22416eaba9b3dba7bca8156760072`, 48 archivos): en
  producción `/manifest.json` y `/manifest.webmanifest` responden 200
  con el manifiesto, los tres íconos 200, `/sw.js` sirve la v2 y el
  HTML de login trae el enlace al manifiesto y el registro en línea.
  Nota para los asesores: el enlace debe abrirse en el Chrome completo
  (si lo abren dentro de WhatsApp u otra app, ese navegador interno no
  ofrece instalar; ahí es ⋮ → «Abrir en Chrome»), entrar con su cuenta
  y luego ⋮ → «Instalar app»; también aparece el botón «Instalar la
  app en este celular» en el menú lateral cuando Chrome ya la ofrece.

## Registro único de pago por día y venta saldada visible (2026-12-03)

Caso real del día: la asesora Mayra registró DOS VECES por error el
pago de **Jorge Libert Torres Jimenez** (cartera de Mayra, Diario,
cuota $275; su saldo era $550 = 2 pagos): capturó $275 a las 5:16 p.m.
(pago #3486) y otros $275 a las 5:17 p.m. (pago #3488), el saldo quedó
en $0, el crédito se dio por liquidado y el cliente salió de Ventas, así
que Víctor ya no pudo corregirlo desde la lista. **Corrección en vivo
(Parte A):** con la caja de Mayra abierta, desde la cuenta maestra se
quitó el pago duplicado #3488 con el «Quitar pago» de la propia app:
Jorge quedó con **saldo $275 y 1 pago por cobrar, activo de nuevo**, el
recaudo del día de Mayra bajó de $6,490.00 a **$6,215.00** y la
bitácora asentó «Pago eliminado: $275.00 (saldo revertido)» (7:02 p.m.).

**Instrucción de Víctor (Parte B):** «sí puede dar más pagos pero
solamente registrarlo en una sola, en un solo apartado» y «si la venta
se salda no la quites automáticamente… que aparezca venta saldada y una
vez cerrado el día desaparecerá de la lista». Quedó así:

- **Un solo registro de pago por cliente por día** (`registrarPagoDelDia`
  y `pagoFusionableDelDia` en `src/app.js`): si el cliente ya tiene un
  pago en el día de la caja y se le registra otro, el monto se SUMA al
  mismo registro. Un solo renglón en Ventas, Corte y Resumen, y un solo
  «Quitar pago» que lo retira completo: el registro conserva el saldo y
  las cuotas de ANTES de la primera captura del día, así que quitarlo
  regresa al cliente a como amaneció. Aplica al pago en línea y a los
  que llegan por sincronización sin conexión (la rama de sync usa la
  misma función).
- **Qué conserva el registro fusionado:** la hora, el GPS y la
  descripción de la PRIMERA captura (si la primera no traía descripción
  y una posterior sí, se adopta; si ambas traen, se concatenan con
  « · »). El desglose efectivo/transferencia se acumula captura por
  captura en las columnas nuevas `payments.efectivo_cents` /
  `transferencia_cents` (migración en `src/db.js`), así que el desglose
  del Corte sigue exacto aunque las capturas traigan métodos distintos
  (la columna `metodo` conserva el de la primera captura; las vistas
  muestran el desglose con `metodoDetallePago` / `metodoPagoTexto`).
  Cada captura queda asentada por separado en la bitácora con su monto,
  método, hora y autor (la línea de bitácora anota «sumado a su pago de
  hoy» cuando fusiona), así que la trazabilidad de cada cobro no se
  pierde aunque el registro sea uno.
- **Cuándo NO se fusiona:** si después del último registro del día hubo
  una condonación del mismo cliente, la captura nueva va en su propio
  renglón (fusionarla rompería la reversión exacta de «Quitar pago» /
  «Quitar condonación», porque el saldo de antes de la condonación ya
  trae el pago aplicado). Los pagos del historial importado o del
  modelo anterior (`saldo_antes` en NULL) nunca son destino de fusión.
- **Protección contra doble envío del mismo registro:** el formulario
  de pago trae un identificador único por captura (`reg_id`, nuevo en
  cada pintura de la tarjeta) que al aplicarse queda guardado en
  `sync_ops` —la misma tabla anti-duplicados de la sincronización—.
  Un reenvío idéntico (doble toque, reintento del navegador, o la
  respuesta que se perdió y el celular reenvió) se responde como éxito
  SIN volver a registrarlo («Ese pago ya estaba registrado… no se
  duplicó»). La cola sin conexión usa ese mismo identificador como
  opId del pago (en `public/app.js`, `guardarPagoOffline`/`encolar`):
  si el envío en línea sí llegó pero la respuesta se perdió y el pago
  también quedó encolado, al sincronizar el servidor lo reporta
  «duplicado» y no lo aplica dos veces. Una segunda captura intencional
  usa el formulario nuevo que la interfaz pinta tras cada registro
  (identificador nuevo) y sí entra, fusionándose. Cachés del service
  worker subidas a v3 para que el `app.js` nuevo llegue a los celulares.
- **Venta saldada visible hasta el cierre** (`vistaCartera` y
  `clienteCardHtml` en `src/app.js`): cuando un pago deja el saldo en
  $0, el cliente YA NO desaparece de Ventas: mientras el día está
  abierto queda en la lista (cuenta en «Pagaron») con el sello verde
  **«✅ Venta saldada · Liquidó con $X»** (X = lo que pagó hoy, el total
  de su registro único) y su «Quitar pago» disponible en la hoja, igual
  que los condonados de hoy con su «Venta condonada». Al cerrar la
  caja/día sale de la lista y queda en «Ya terminaron», como siempre.
  En «Ya terminaron» no se duplica mientras el día está abierto
  (`idsOcultarTerminados` cubre condonados y saldados de hoy).
- **Sin tocar** mora, esperado del día ni conciliación (el recaudado y
  su desglose salen de los mismos renglones, ahora fusionados; el
  conteo «Pagaron» de la lista se calcula sobre la lista completa con
  el mismo predicado del navegador, incluyendo a los saldados).
- **Verificado en local** (base fresca, caja de Mayra abierta el
  2026-12-03, cliente Jorge Libert con su saldo importado de $550):
  dos capturas de $275 (identificadores distintos) = **un registro de
  $550** (`saldo_antes` $550, desglose efectivo $550); su tarjeta quedó
  en Ventas con «Venta saldada · Liquidó con $550.00» y «Quitar pago»,
  fuera de «Ya terminaron»; el Corte trae un solo renglón suyo por
  $550; «Quitar pago» lo regresó a **saldo $550 y 2 pagos por cobrar**.
  Doble envío con el MISMO identificador: respondido como ya
  registrado, el saldo bajó una sola vez. Capturas mixtas ($100
  transferencia + $100 efectivo a otra clienta): un registro de $200
  con desglose $100/$100 y el Corte lo muestra «Efectivo $100.00 ·
  Transferencia $100.00» con el desglose del día exacto. Sync: dos ops
  distintas del mismo cliente se fusionan en un registro ($330) y el
  reenvío del lote se reporta «duplicado» sin reaplicar; un op con el
  identificador de un pago ya aplicado en línea también sale
  «duplicado». Guarda de condonación: pago → condonación → pago crea
  su propio renglón (saldos exactos en cada paso). Al cerrar el día, el
  saldado sale de la lista y queda en «Ya terminaron». Mora de
  Jennifer en local: 1.4% / $1,785, sin cambios.
- **Despliegue y verificación en vivo (2026-12-03):** commit `2def639`
  (48 archivos); Render redesplegó y el service worker v3 ya se sirve
  en producción. La corrección de la Parte A quedó intacta tras el
  redespliegue: Jorge Libert sigue con saldo $275.00, 1 pago por
  cobrar, activo, con UN solo pago de hoy (#3486, $275, 5:16 p.m.), un
  solo renglón en el Corte de Mayra y su tarjeta visible en Ventas con
  saldo $275. **Arturo** entra como coordinador y abre el panel
  «Resumen de carteras» (200) con el código nuevo. La mora de Jennifer
  en vivo marca 0.5% ($610, solo Dulce) y NO es regresión: Jennifer
  cobró $12,005 hoy (36 pagos) y Denisse pagó, saliendo de la mora (su
  atraso era de solo $75); Dulce conserva exactas sus cifras ($610 de
  saldo y de atraso, cuota $330) y la regla sigue midiendo al cierre de
  ayer — en la base local fresca, sin actividad, la mora reproduce
  1.4% / $1,785 exactos.

## Paleta suave: blanco, grises claros y vino suave (2026-12-03)

Víctor pidió que la aplicación «se vea más limpia»: colores «un poco
no tan fuertes», cada apartado «más claro», y señaló Ventas como la
pantalla que «se ve muy fuerte». Su precisión del mismo día fijó la
dirección: el **gris** como parte importante del lenguaje visual
(fondos, bandas, bordes y textos de apoyo en grises claros y medios),
el **azul marino deja de ser protagonista** — queda solo como acento
menor en textos puntuales donde ya existía (encabezados, montos, el
logo) — y la base queda **blanco + grises claros + vino suave como
color de marca principal**. Es solo presentación (`public/style.css`):
no cambia estructura, textos ni comportamiento.

- **Variables nuevas en `:root`:** `--vino-soft #9e4353`,
  `--vino-tint2 #f3dde1`, `--vino-line #dfaeb6`, `--gray-tint #eef1f4`,
  `--gray-tint2 #e3e8ed`, `--gray-line #c3ccd6`, `--slate #43536a` y los
  pasteles de categoría (`--ok-tint`, `--bad-tint`, `--warn-tint`,
  `--teal-tint` con sus textos oscuros). El fondo general bajó a un
  gris neutro (`--bg #f3f4f6`) y el borde general a `#d9dee4`.
- **Bandas y encabezados:** la barra superior y el encabezado del menú
  lateral pasaron del degradado vino sólido a un degradado claro
  (tinte vino → gris claro) con texto oscuro y la marca en vino; el
  login, de fondo vino sólido a degradado de tintes claros; los
  encabezados de pantalla completa («Nuevo pago», «Nuevo movimiento»)
  y el pie de totales de «Nueva Venta», de bloques azul marino sólidos
  a bandas gris claro con el total en vino.
- **Ventas (la prioridad):** tarjetas con borde izquierdo vino suave,
  avatar de iniciales en gris claro con texto pizarra, insignias en
  gris («Paga los…») y verde pastel («● Hoy»), chips de filtro activos
  en tinte vino (y los de categoría en su pastel), y los bloques de
  estado que eran sólidos (Pagado, Desembolso, Venta saldada,
  Condonada, Adelanto) ahora son pasteles claros con texto de su color.
  El halo de color de los filtros (Pagaron/No pagaron/Condonaciones/
  Adelantos) bajó ~1/3 de intensidad (alfas ~.55/.42/.20) sin
  quitarse. El sello nuevo **«Venta saldada»** nació ya en pastel
  verde (se retiró una regla duplicada que lo pintaba verde oscuro
  sólido).
- **Resto de pantallas, mismo lenguaje:** botones base en gris claro y
  botón primario en vino suave; barras de avance en degradado vino
  suave; nodos de la línea de tiempo del estado de cuenta en pasteles;
  bandas de totales del Corte y el Resumen con el monto fuerte en
  vino; barras del Resumen general (capital en vino suave, interés en
  gris); gráfica de mora semanal en grises con el cierre en vino
  suave; FAB y botón «+» del stepper en vino suave; enlaces en vino.
  Los anillos de avance de las tarjetas de cartera conservan su arco
  marino/verde (trazo fino, acento menor).
- **Service worker v4:** las cachés subieron a
  `crecimientofuturo-estaticos-v4` / `-paginas-v4` para que el nuevo
  `style.css` llegue de inmediato a los celulares.
- **Pruebas locales (base fresca, siembra + 8 importadores):** panel
  con el total $1,369,806; Ventas de Jennifer con sus 41 tarjetas,
  mora 1.4% e insignias «● Hoy» / «Diario · Lun a Vie» y atrasos en
  pesos ($610 y $75); Luis 68 tarjetas y Rafaela 63. Sobre la misma
  base se ejercitó el flujo completo del registro único: Denisse
  liquidó con $1,175 y Dulce con dos capturas ($300 + $310) que se
  fusionaron en UN registro de $610 (el reenvío del mismo `reg_id`
  respondió «ya estaba registrado», sin duplicar); ambas tarjetas
  quedaron con el sello «✅ Venta saldada» en su pastel y el Corte
  mostró un solo renglón de Dulce con el desglose «Efectivo $300.00 ·
  Transferencia $310.00».
- **Despliegue y verificación en vivo (2026-12-03):** commit `82a3e9f`
  (48 archivos; el árbol subido ya incluía completo el trabajo del
  registro único y la venta saldada del commit `2def639`). Render
  redesplegó: `/style.css` sirve la paleta nueva y `/sw.js` la v4.
  Con la cuenta maestra en producción: Ventas de Jennifer con sus 41
  tarjetas e insignias, Luis con sus 68 y sus días («Paga los jueves»
  ×19, «Lun y Vie» ×8…), Mayra con sus 30 y **Jorge Libert intacto**
  tras el redespliegue (saldo $275.00, «✓ Pago: $275.00», un solo
  pago); **Arturo** entra como coordinador y el panel responde 200.
  La mora de Jennifer en vivo marca **0.5% ($610, solo Dulce)** y NO
  es regresión de este pase visual: es la actividad real de hoy
  (Jennifer cobró $12,005 en 36 pagos y Denisse salió de la mora, como
  quedó asentado en la sección anterior); en la base local fresca la
  misma regla reproduce **1.4% / $1,785** exactos.
- **Segundo pase del mismo día (botones de la hoja y luz del pago):**
  a partir de su foto de la hoja del cliente en PC, Víctor pidió dos
  cosas. (1) **«Registrar pago» en VERDE**: la hoja del cliente queda
  con sus tres botones grandes en verde (pago) / naranja «Adelanto» /
  rojo «No dio pago», y por consistencia también van verdes «Guardar
  pago» y «Cuota completa / Pagar todo el saldo» del formulario de
  pago (regla CSS sobre `.btn.primary.abrir-pago`,
  `.btn.primary.pago-guardar` y `.pay-form .btn.primary` con
  `background: var(--ok)`; el primario del resto de la app sigue en
  vino suave). (2) **La luz del pago un poco más fuerte**: el sello
  «✓ Pago: $X» de la tarjeta (y el de «Venta saldada») ganó su propio
  halo luminoso verde (`box-shadow 0 0 14px rgba(23,114,69,.45),
  0 0 36px rgba(23,114,69,.22)`) y el halo de tarjeta del filtro
  «Pagaron» subió un paso (borde .68, capas .52/.28). En el Corte y el
  Resumen el pago no usa ese sello (es monto en texto verde), así que
  ahí no aplica. SW a **v5**. Probado en local (base fresca: botones
  presentes en las 41 hojas con la caja abierta y sello de pago con
  halo tras registrar) y **verificado en vivo** (commit `bb8fb92`):
  `/style.css` sirve la regla verde y el halo, Ventas de Jennifer
  renderiza 41 tarjetas con 37 botones «Registrar pago» y 32 sellos
  «✓ Pago» (su caja sigue abierta en producción) y la mora en 0.5%
  ($610), sin regresiones.

## El buscador de Ventas se limpia tras registrar, y WhatsApp directo en la tarjeta (2026-12-03)

Dos pedidos de Víctor de la misma tarde, en un solo despliegue:

1. **El buscador se limpia al completar una operación desde la hoja.**
   Molestia: buscaba un nombre, registraba el pago (o el «No dio pago»)
   y al volver a la lista el nombre seguía en el buscador, así que la
   lista seguía filtrada y había que borrarlo a mano para ver a los
   demás pendientes. Ahora, al completarse desde la hoja una operación
   que saca al cliente de los pendientes — **pago, «No dio pago»,
   adelanto o condonación** — el buscador queda limpio y la lista
   muestra a todos los que faltan por registrar. Si solo se busca y se
   abre/cierra la hoja **sin registrar nada, la búsqueda se conserva**.
   Mecanismo (todo en `public/app.js`, sin tocar cifras ni el filtro):
   - La sección del buscador expone `limpiarBusquedaVentas()` (vacía el
     input y reaplica el filtro con conteos), hermana de
     `refrescarListaClientes()`. La llaman los éxitos en línea del pago
     y del adelanto (tras reemplazar la tarjeta) y los guardados sin
     conexión de pago y adelanto (al encolarse desde la hoja se limpia
     igual).
   - Los flujos que **recargan la página** («No dio pago» en línea y la
     condonación, que es un envío normal del formulario) dejan antes de
     salir una marca `rvLimpiarBusqueda` en `sessionStorage`; el
     arranque de la lista la consume y nace con el buscador limpio
     (aunque el navegador restaure el texto que traía el campo al
     recargar). «Quitar marca» NO pone la marca ni limpia: ese cliente
     vuelve a los pendientes.
   - La actualización en vivo de la cartera (cambios de OTRA persona)
     sigue conservando el texto del buscador, como siempre.
2. **Botón de WhatsApp directo en la tarjeta de Ventas.** Cada tarjeta
   trae, junto al avatar, un botón chico redondo verde suave
   (`.cc-wa`, solo si el cliente tiene teléfono; sin número no aparece)
   que abre `wa.me` con **el mismo mensaje de siempre**
   (`waMensajePagoLink`: saludo con el nombre y SOLO el monto de su
   pago/cuota, nunca el saldo). Es un enlace: el clic de la tarjeta ya
   ignora los enlaces, así que tocarlo **no abre la hoja**. La hoja del
   cliente ya traía la opción «Enviar mensaje por WhatsApp» en sus dos
   vistas (opciones y «Más opciones»), así que ahí no se agregó nada.
   SW a **v6**.

   Probado en local (base fresca, caja de Jennifer abierta, suite jsdom
   contra el servidor local con la página y el `app.js` reales, 17/17):
   buscar «denisse» filtra la lista; abrir y cerrar su hoja sin
   registrar conserva la búsqueda; registrar su cuota limpia el
   buscador, Denisse queda «pagado» fuera de los pendientes y los demás
   (Dulce) se ven sin borrar nada; su saldo bajó de $1,175 a $900. La
   tarjeta de Denisse trae el botón con
   `https://wa.me/529221778088?text=…` (mensaje con su nombre y su pago
   de $275, sin saldo) y tocarlo no abre la hoja; 36 de 41 tarjetas
   traen el botón (las que tienen teléfono) y la de Susana Sarmiento
   (sin teléfono) no. Con la marca de recarga puesta, la lista nace con
   el buscador limpio y la marca se consume; sin marca, el texto
   restaurado se conserva (control).

## Nueva Venta solo Diario (salvo Luis y Rafaela), letras más chicas y dos créditos por pantalla (2026-12-03)

Tres ajustes pedidos por Víctor la misma noche:

1. **Nueva Venta solo Diario en casi todas las carteras.** Al registrar
   una venta, en TODAS las carteras **excepto las de Luis Nicida y
   Rafaela Ficachi** la única opción es **Diario**: el formulario ya no
   trae selector de tipo ni pide día específico (tarjeta fija «Diario —
   25 pagos, lunes a viernes · interés 37.5%» con el tipo en un campo
   oculto), porque el Diario cobra de lunes a viernes por definición.
   En Luis y Rafaela el formulario sigue con los tres tipos y sus días,
   como siempre. La regla también es del **servidor**
   (`carteraTiposCompletos` en `src/util.js`, por nombre normalizado de
   la cartera; cualquier otra cartera, actual o futura, queda Diario
   por defecto): en `POST /cartera/:id/clientes` una venta en cartera
   que no sea una de esas dos queda **Diario aunque la petición traiga
   otro tipo o días**. No se tocó ningún crédito ya registrado, ni la
   edición de créditos, ni el redesembolso (que conserva el tipo del
   crédito del cliente). Probado en local: el POST forzado con
   `tipo_credito=semanal, dia_pago=3` en Jennifer creó el crédito como
   Diario ($3,000 → saldo $4,125, 25 pagos de $165, sin día); en Luis
   el Semanal (día jueves, $4,560, 8 × $570) y el 2x15 (lun/vie,
   $4,725, 15 × $315) entran normales y el Semanal sin día se sigue
   rechazando; el resumen en vivo del formulario calcula bien en ambos
   mundos (37.5%/25 en Jennifer; 52%/8, 57.5%/15 y 37.5%/25 en Luis).
2. **Letras un poco más chicas en toda la app.** La base tipográfica
   baja de 16px a **15px** (`html { font-size: 15px }`): como casi todo
   va en rem, el texto completo se reduce un paso (~6%), y bajan otro
   poco los números de exhibición (h1, `.big-num`, `%` del avance del
   día, saldo de Movimientos, nombre/saldo de la hoja, nombre de la
   cartera). Los campos de captura quedan en **16px fijos** (input,
   select, buscador, descripción de la hoja, monto de la hoja, selector
   del menú): por debajo de eso el iPhone hace zoom solo al tocarlos.
   La paleta suave no cambia.
3. **En Ventas caben dos créditos completos por pantalla.** La tarjeta
   se compactó SIN quitar ningún dato: la cabecera se reordenó (fila
   de nombre con avatar y WhatsApp, y dirección/desembolso/crédito/
   insignias a **ancho completo** — antes compartían columna con el
   avatar y todo se envolvía a dos renglones), la etiqueta y el monto
   de PAGO/SALDO van en el mismo renglón, avatar y botón de WhatsApp
   más chicos, progreso y la línea «Toca la tarjeta…» más apretados y
   discretos, y en pantallas ≤380px las columnas PAGO/SALDO apilan la
   etiqueta sobre el monto para que no se envuelvan. La barra superior
   también bajó (108→93px) y el offset de las herramientas pegajosas
   en el celular se alineó a 93px. **Medido con Puppeteer (base local
   fresca)**: tarjeta pendiente típica de **226px** (antes 250–321px);
   en viewport **390×640**: barra 93 + buscador/chips 91 + dos tarjetas
   de 226 = **636px ≤ 640**, con las dos completas visibles sin tapar;
   a 360px la tarjeta mide 236px y también se ven dos completas
   (borde a borde, 638px). La tarjeta con sello «✓ Pago» mide ~269px
   (el sello y su halo se quedan). Sin desborde horizontal ni errores
   JS en Ventas, Carteras, Resumen, Clientes, Corte, Bitácora y Admin.
   SW a **v7**.

## Navegación del Resumen, encabezado de Ventas simple, sin «Ruta en mapa» y ejemplos de CF en Administración (2026-12-04)

Cuatro pedidos de Víctor, en una sola entrega:

- **Selector de cartera en el detalle del Resumen**: al abrir el
  resumen de una cartera desde el panel «Resumen de carteras», arriba
  a la derecha va el selector con el nombre de la cartera actual
  (mismo patrón del selector de Ventas: mismas clases `cartera-switch`
  y el mismo script en línea, con la variante `.der` que alinea la
  lista al borde derecho; helper `selectorResumenHtml` en
  `src/app.js`). Despliega las carteras accesibles y salta directo al
  resumen de otra sin regresar al panel. Lo ven la cuenta maestra y el
  coordinador (la ruta ya es `requireSupervision`).
- **Abrir/cerrar caja SIN salir del Resumen**: los formularios de
  abrir/cerrar del panel y del detalle mandan el campo oculto
  `volver` (`/resumen-carteras` o `/resumen-carteras/<id>`) y las
  rutas `abrir-caja`/`cerrar-dia` regresan ahí mismo con su mensaje
  flash, con el estado de la caja ya actualizado (helper
  `destinoTrasCaja`, que valida el valor contra el patrón exacto del
  resumen). Víctor abre todas las cajas en una sola pasada desde el
  resumen y ya no tiene que regresarse con cada una. Sin `volver`
  válido, los destinos son los de siempre (Ventas al abrir, el Corte
  al cerrar); quién puede abrir/cerrar no cambió (solo la maestra; el
  coordinador recibe 403, verificado).
- **Encabezado de Ventas simple**: fuera el renglón «Día de cobranza»
  de la tarjeta de estado de Ventas (todas las carteras); quedan el
  «Día» y la píldora de la caja como estaban. La tira de dinero del
  encabezado ya no desglosa: un solo total **«💰 Recaudado hoy: $X»**
  (efectivo + transferencia, `s.recaudado`), que se refresca en vivo
  al registrar pagos con el nuevo `data-forma="recaudado"` en
  `public/app.js`. El desglose efectivo/transferencia sigue intacto
  en el Corte, el Resumen y el menú lateral; ningún cálculo cambió.
- **«Ruta en mapa» retirada**: la opción salió de las «Opciones de la
  cartera» del menú lateral («porque no se ocupa», Víctor) y la ruta
  `GET /cartera/:id/mapa` quedó como un regreso directo a Ventas, para
  que ningún enlace guardado se rompa. El mapa de ubicaciones de pagos
  del estado de cuenta (`/cliente/:id/mapa-pagos`) es otra función y
  no se tocó.
- **Ejemplos de Administración con nombres de CF**: el formulario de
  crear usuarios traía placeholders heredados de la otra financiera
  («ej. adriel» / «ej. Adriel»); quedaron «ej. jennifer» /
  «ej. Jennifer». Barrido con grep de `src/` y `public/`: sin ningún
  otro nombre ni texto de la otra empresa.

**Pruebas locales** (base temporal sembrada y, aparte, base fresca con
la cadena completa de importadores): batería de 18 verificaciones del
Resumen (selector presente y enlazando a los 8 resúmenes, abrir/cerrar
desde panel y detalle quedándose en el Resumen con su mensaje, flujos
sin `volver` intactos, `volver` externo ignorado, coordinador con
selector y 403 al intentar abrir) y batería integral de 23 (encabezado
de Ventas de Jennifer y de Rafaela sin «Día de cobranza» ni desglose y
con «Recaudado hoy», mapa redirigiendo a Ventas, placeholders nuevos,
personas «Sin crédito» de los directorios visibles en Clientes, mora
de Jennifer reproduciendo $1,785 / 1.41% al corte del 03-dic). SW a
**v8** por los cambios en `public/app.js` y `public/style.css`.

## Tarjeta de Ventas: bajo el nombre solo la ubicación (2026-12-04)

Pedido de Víctor: en la letra pequeña de las tarjetas de cliente de
Ventas sobraban cosas. De los tres renglones que iban bajo el nombre
(📍 ubicación, «Desembolso: dd/mm/aaaa · Tel: 922…» y «Crédito:
Semanal · 8 pagos · Lunes») queda **solo la ubicación**:

- **Fuera el teléfono** de la tarjeta: ya está el botón de WhatsApp a
  un costado. El teléfono sigue guardado y funcionando igual en la
  ficha del cliente, en el botón y en el estado de cuenta.
- **Fuera la fecha de desembolso** completa.
- **Fuera el renglón «Crédito: … · N pagos · día»**: abajo ya vienen
  las cuotas («Le faltan X pagos» y «Progreso: n/N»).

Lo demás de la tarjeta no cambia (nombre, avatar, botón de WhatsApp,
insignias «● Hoy»/día/semáforo en pesos, PAGO, SALDO ACTUAL, total del
crédito, barra y progreso), y la hoja del cliente, la lista de
Clientes, el estado de cuenta y los PDF conservan todos sus datos:
el cambio es solo la cabecera de la tarjeta en `src/app.js` (se
quitaron los dos `div.cc-fecha`; la regla CSS `.cc-fecha` quedó sin
uso en `public/style.css`). Probado en local con base fresca
conciliada ($1,369,806): Jennifer (Diario), Luis y Rafaela (Semanal y
2x15) muestran una sola línea de ubicación por tarjeta —o «Sin
registrar»—, cero renglones de desembolso/teléfono/crédito, y los
botones de WhatsApp coinciden con los clientes con teléfono (36/59/58).
SW a **v9**.

## Hoja del cliente: botones medianos de Recibo y Estado de cuenta (2026-12-04)

Pedido de Víctor (con capturas de otro sistema como referencia, donde
«Recibo de pago» y «Estado de cuenta» son opciones de primer nivel):
en la hoja del cliente, ambos accesos quedan **promovidos a botones
visibles con emoji**, en una fila de dos botones medianos
(`.sheet-btnrow` / `.btn.sheet-mid` en `public/style.css`, tinte vino
suave) bajo los tres botones grandes de pago («Registrar pago» verde,
«Adelanto» naranja, «No dio pago» rojo): se ven sin competir con
ellos. Solo cambia la presentación; ninguna función de fondo se tocó:

- **«🧾 Recibo del pago del día»** → la página de recibo de siempre
  (`/pago/:id/recibo`, con su PDF y sus envíos por WhatsApp). Apunta
  al registro del día del cliente (el pago único fusionado; si una
  condonación intermedia dejó un segundo registro, al más reciente).
  Solo aparece **si el cliente tiene pago registrado hoy**: sin pago
  no hay recibo que mandar, como siempre. El botón chico «Recibo» que
  vivía en el grupo «Pago de hoy:» salió de ahí (sin duplicar); el
  grupo se queda con «Quitar pago», que es la corrección de ese pago.
- **«📄 Estado de cuenta»** → el estado de cuenta de siempre
  (`/cliente/:id/estado`). Reemplaza al enlace de texto plano
  (`sheet-opt`) que ocupaba ese lugar en la hoja.
- La fila se ve también en modo consulta (caja cerrada y
  coordinador): consultar recibos y estados es justo lo que ese modo
  permite. En «⋮ Más opciones» no vivía ninguno de los dos (ahí siguen
  Información de la venta, WhatsApp y Condonar), así que ahí no se
  movió nada.

Probado en local con base fresca conciliada ($1,369,806), 22
comprobaciones HTTP: sin caja y con caja, cada hoja trae su botón de
Estado (Jennifer 41/41, Luis 68/68, Rafaela 63/63); antes de pagar,
cero botones de Recibo; tras registrar un pago por el flujo normal,
la hoja de ese cliente trae exactamente un «🧾 Recibo del pago del
día» apuntando al recibo recién creado (que se abre con su contenido
y envíos de siempre), «Quitar pago» sigue en su grupo, y la asesora
ve ambos botones en la hoja del que pagó. SW a **v10**.

## Tarjeta de Ventas: el renglón es «Crédito: $ neto», sin intereses (2026-12-04)

Pedido de Víctor en la misma entrega: el renglón bajo SALDO ACTUAL
decía «Total del crédito: $X» con el total **con intereses**, y él
quiere «solamente por cuánto fue el crédito, no contando los
intereses». Ahora dice **«Crédito: $N»** con el **monto otorgado**
(`monto_otorgado_cents`, el neto desembolsado; misma fórmula del
capital que en «Información de la venta» por si faltara el dato). Es
solo lo que el renglón muestra: saldo, pagado, progreso y mora siguen
calculándose con el total con intereses, como siempre. Los 391
clientes importados traen su monto otorgado (verificado: Denisse
$5,000 —su total con intereses es $6,875—; Dora Simota $8,000 aun con
su cuota anómala de $1,240).

**No se tocó** el estado de cuenta ni los PDF (su desglose
capital/interés va completo), ni el panel «Información de la venta»
de la hoja: ahí el renglón «Total del crédito» es parte del desglose
completo junto a «Monto otorgado (capital)» e «Interés», el mismo
criterio con el que se respeta el estado de cuenta. Probado en local:
41/41 tarjetas de Jennifer con «Crédito: $…», cero renglones viejos
en tarjetas, y el estado de cuenta idéntico. SW a **v11**.

## Tarjetas de Ventas: un paso más de aire (2026-12-04)

Víctor: la compactación anterior dejó las tarjetas «muy pegadas».
Sube un paso el aire, buscando el punto medio entre la tarjeta
original y la compacta, sin quitar ningún dato (solo
`public/style.css`): relleno de la tarjeta 8px 12px → **11px 14px**
(el original era 12px 14px) y margen entre tarjetas 6px → 8px;
márgenes internos un paso arriba (ubicación 2→3px, insignias 3→4px
con relleno 1px 7px → 2px 8px, columnas PAGO/SALDO 5→8px con
separación 8→10px, subrenglones 1→2px, barra de progreso 5px 0 2px →
7px 0 3px, línea «Toca la tarjeta…» 2→4px, sello del día 8→10px) y
un toque la letra chica (ubicación .85→.87rem, subrenglones
.82→.84rem, texto de progreso .85→.87rem; en pantallas ≤380px el
relleno lateral queda en 12px y el sub en .80rem). La tarjeta típica
pasa de ~226px a ~244px de alto (la original medía 250px o más):
respirable sin volver a tarjetas enormes. SW a **v12** (con la
sección siguiente).

## Hoja del cliente: todo en botones «glass» (2026-12-04)

Víctor refinó la presentación de la hoja: al tocar un crédito, TODO
lo accionable va como **botón estilo cristal** — fondo translúcido
con desenfoque (`backdrop-filter`, también `-webkit-` para el
iPhone), borde suave, brillo interior y sombra ligera, sobre la
paleta suave. Reglas acotadas a `#client-sheet` en
`public/style.css`; funciones y destinos no cambian:

- **Principales (grandes, `.big`)**: «Registrar pago» verde,
  «Adelanto» naranja y «No dio pago» rojo conservan tamaño y color,
  en versión glass casi sólida (degradado al 94% + desenfoque) para
  que el texto blanco se lea como siempre; con la misma lógica van
  «Guardar pago» (verde), «Guardar adelanto» (naranja), «Guardar
  condonación» (vino) y «Quitar marca» (glass claro rojizo).
- **Chicos (glass)**: «🧾 Recibo del pago del día» y «📄 Estado de
  cuenta» (la fila `.sheet-btnrow`, ahora en cristal vino suave) y
  las demás acciones como botones glass grises claros con ícono:
  «✏️ Editar», «💬 Enviar mensaje por WhatsApp» (la de la vista
  principal ganó el 💬 que ya traía la de Más opciones), «⋮ Más
  opciones», «‹ Atrás», «ℹ️ Información de la venta», «💙 Condonar
  deuda», y los «🗑️ Quitar pago / adelanto / condonación» de los
  grupos en glass rojizo chico. El botón «Cancelar» de la hoja
  también quedó en glass suave.
- Esto sustituye la presentación anterior de Recibo/Estado como
  botones medianos tintos: ahora son dos botones chicos de la fila,
  dentro del sistema glass de toda la hoja. En PC la hoja se ve
  igual (las reglas son fluidas y el cristal se apoya en degradados
  y sombras, no solo en el desenfoque del fondo).

Verificado en local con la entrega completa: la hoja trae ambos
botones con emoji y destinos de siempre, y el CSS servido trae el
sistema glass y el nuevo aire de tarjetas. SW a **v12**.

## Mora por atraso acumulado (regla de CF, confirmada por Víctor el 2026-12-03)

Un cliente está **en mora** cuando va **en atraso**, y el atraso es
ACUMULADO a la fecha — no se cuentan los días en 0, porque los pagos dobles o
triples cubren días posteriores:

> atraso = pagos programados − pagos equivalentes hechos
> programados = días de pago del cliente desde su primer pago (el primer día
> de pago de su tipo tras el desembolso) hasta la fecha, sin sábados,
> domingos ni festivos, con tope en el nº total de pagos de su crédito.
> hechos = (total del crédito − saldo actual) ÷ pago, con total =
> monto otorgado × factor del crédito (el guardado por crédito si
> trae tasa preferencial; si no, el de su tipo).

- Entra en mora cuando al cierre del día su acumulado queda por debajo de lo
  programado; sale al ponerse al corriente. Tolerancia de 0.01 pagos por
  redondeos de centavos.
- **CORTE DE LA MORA: A PARTIR DEL DÍA SIGUIENTE (instrucción de Víctor,
  2026-12-03 por la tarde: «la mora cuéntala a partir de mañana»)**: las
  pantallas miden la mora SIEMPRE con los pagos programados **hasta el día
  anterior** al día en curso (el último día ya cerrado), nunca incluyendo
  el día en curso. Antes el corte era el propio día, y en la mañana, con
  el pago de hoy ya contado como programado y el día aún sin trabajar, la
  mora se disparaba (a Jennifer le aparecía 96–97% en vez de su 1.41%
  real). Ahora: con la caja de hoy abierta se ve la mora del cierre de
  ayer; el pago de hoy vence para efectos de mora recién mañana — si hoy
  no paga, mañana aparece en mora. Los «hechos» siguen saliendo del saldo
  actual, así que un pago registrado hoy sí baja el atraso hoy mismo.
  Implementación: `statsCartera` (src/stats.js) calcula el atraso con
  corte `addDaysKey(dayKey, -1)` — de ahí salen el semáforo de las
  tarjetas, la vista «Clientes en mora», el % del menú y del Resumen y
  el panel — y el estado de cuenta (página y PDF) aplica el mismo −1 en
  `estadoDatos` (src/app.js). `moraAlDia` NO cambió: ya medía al cierre
  de un día dado, así que el «Resumen de ayer» y los cortes semanales
  dan exactamente lo mismo, y lo que el «Resumen de ayer» muestra del
  cierre de un día es justo la mora que se ve al día siguiente.
  Verificado en local con base fresca (siembra + 8 importadores):
  simulando «hoy» 2026-12-03, la mora visible de las 8 carteras salió
  EXACTA a la verificada al 02-dic (Jennifer $1,785/1.41%, Mayra $17,840,
  Daniel $25,578, Virginia $20,712, Nathanael $35,796, Jorge $18,115,
  Rafaela $64,605, Luis $35,680); simulando «hoy» 2026-12-04 da la mora
  al cierre del 03-dic según los datos (altísima en la base de prueba
  porque el historial importado termina el 02-dic y nadie «pagó» el
  03-dic ahí; en producción los pagos del 03-dic sí están registrados),
  cruzada peso a peso contra una implementación independiente en Python.
  Publicado el mismo 2026-12-03 (commit `aa99cf5`) y verificado EN VIVO:
  con la cuenta de Jennifer su menú muestra «Mora de la cartera 1.4%» y
  su vista de mora $1,785 con sus 2 clientes (Dulce y Denisse); con la
  cuenta maestra, el Resumen de las 8 carteras muestra los mismos montos
  verificados del 02-dic. (El saldo total en vivo ya bajó a $1,369,146
  por pagos reales registrados el 03-dic en producción; este cambio no
  toca datos, solo el corte del cálculo.)
- Semáforo: atraso > 0 = «Atrasado»; ≥ 2 pagos = «Crítico». Sustituye a la
  regla de faltas por marcas en tarjetas, filtro «Críticos», vista
  «Clientes en mora», estado de cuenta (página y PDF) y «Resumen de ayer»
  (`moraAlDia`). La mora del día de la conciliación (la cuota de los marcados
  «No dio pago» hoy) sigue existiendo como concepto aparte.
- Mora de la cartera = saldo completo de los clientes en atraso ÷ saldo
  total por recaudar.
- **Matiz de cuota redondeada**: en las hojas, el saldo de los créditos con
  cuota redondeada al peso (Nathanael: $3,500 → pago $193; $4,500 → $248) se
  construyó sobre pago × 25, que difiere $12.50 del total exacto
  (monto × 1.375). Los atrasos verificados contra las hojas salen con el
  **total exacto**, y ese es el que usa la app (verificado: Maria de Rosario
  Jimenez Gomez atraso 8.05 y Cynthia Paola Sanchez Cruz 0.05, exactos).

## Importación de carteras (hojas «Ventas» de los asesores)

Patrón por cartera: `importacion/extraer_cartera.py` (la de Jennifer tiene el
suyo, `extraer_jennifer.py`) genera `import-<asesor>.json`, y
`import-once-<asesor>.js` lo carga **una sola vez** al arrancar (enganchado
en `render.yaml` y en el `Dockerfile`, después del seed; si la cartera ya
tiene clientes, no hace nada).

Las carteras de Rafaela y de Luis traen otro formato (Semanal, ver
sus apartados) y tienen sus propios extractores,
`importacion/extraer_rafaela.py` e `importacion/extraer_luis.py`.

Qué se guarda por cliente (Diario en las primeras 6 carteras):

- Persona + cliente con el **saldo exacto** de la hoja («MONTO CON INTERES»)
  y los **pagos faltantes tal cual** (pueden ser fraccionarios por pagos
  parciales; el saldo NO se reconstruye como pagos enteros × cuota).
- Su desembolso original con el total del crédito.
- El historial diario (columnas de fechas) como pagos ya aplicados
  (`applied = 1`, sin `saldo_antes`: son historial, no se pueden quitar) y
  los días en 0 tras el desembolso como marcas «No dio pago».
- **Sin teléfono ni dirección**: las hojas no los traen y no se inventan.

Reglas del extractor aprendidas de las hojas:

- Las fechas se leen de los encabezados, **sin asumir un número fijo de
  columnas** (Jennifer/Mayra/Daniel: 35 columnas, 14-oct a 02-dic-2026;
  Virginia: 90, 28-jul a 02-dic-2026; Nathanael: bloque válido de 40,
  07-oct a 02-dic-2026).
- **Si los encabezados de fecha se reinician, se corta ahí**: la hoja de
  Nathanael trae un segundo bloque pegado (50 columnas que reinician el
  23-sep) que es otra tabla con cuotas ajenas y NO cuadra con los saldos;
  se usa solo el primer bloque y se valida que reconcilia fila por fila
  (suma de pagos del bloque = total de la hoja − saldo).
- Se verifica fila por fila que pago = monto × 1.375 ÷ 25 (tolerando la
  cuota redondeada al peso en montos no redondos).

### La hoja de Rafaela (formato Semanal, distinto)

- Columnas A–I normales (asesor, nombre, desembolso, día de pago,
  «NO DE PAGOS» = faltantes equivalentes, monto, capital, «MONTO +
  INTERES» = saldo, cuota) y columnas J–AC «SEMANA 1» a «SEMANA 20»
  con el monto pagado cada semana. Las FECHAS de esos pagos vienen en
  la fila **inmediatamente abajo** de cada cliente, alineadas por
  columna; por instrucción de Víctor se usa SOLO esa fila y las demás
  filas de fechas del archivo se ignoran.
- 60 clientes **Semanal** (8 pagos, 52%, día según la hoja) y 2
  **2x15** (Erick e Irving, lunes y viernes). Se verifica fila por
  fila cuota = monto × factor ÷ pagos y faltantes = saldo ÷ cuota, y
  que la suma de pagos semanales = total del crédito − saldo.
- Fechas basura de la fila de fechas (5 pagos): 2 seriales con el año
  mal capturado (59495 y 59486, año 2062) se repararon a 2026
  conservando mes y día (quedan entre el desembolso y el corte), y 3
  fechas ilegibles/ausentes se aproximaron por el ritmo de la propia
  fila (fecha válida anterior + 7 días en Semanal; en 2x15, el
  siguiente de sus dos días). Los montos y saldos no se tocaron. Un 0
  cuya fecha coincidía con un pago del mismo cliente ese día se omitió
  como marca (1 caso).

### La hoja de Luis (formato Semanal, como la de Rafaela)

- Mismo formato que Rafaela (en la hoja firma «Luis Enrique Nicida»,
  y desde Diego Alcala «Luis Enrique Nicida Dominguez»), con columnas
  «SEMANA 1» a «SEMANA 21» y las fechas SOLO de la fila inmediata
  abajo de cada cliente; las filas de fechas extra se ignoran.
- 68 clientes en la hoja: los primeros 57 **Semanal** (8 pagos, 52%)
  y, por instrucción de Víctor, a partir de Diego Alcala Mcgregor
  Hernandez los 11 restantes **2x15** (15 pagos, 57.5%): 8 con días
  lunes/viernes y 3 con lunes/jueves (Diego, Celinda Bautista Lopez
  y Jacinto Francisco Rueda).
- Las fechas vienen en formatos mixtos (seriales Excel, datetime y
  textos 'dd/mm/aaaa') con errores de captura que el extractor
  repara sin tocar montos: '18//05/2026' con doble diagonal, el
  desembolso de Nicolasa Lazaro Martinez con el año truncado
  ('27/10/202' → 2026) y un serial con año 2062 (Paula Morales →
  2026-11-09). Dos pagos de Jose Rodolfo Morgan Hernandez traen
  fechas anteriores a su desembolso y se aproximaron por el ritmo
  de su fila (lunes).
- **Irene Rueda Villaseca no trae fila de fechas** (la fila de abajo
  es otra clienta): las fechas de sus 15 movimientos (10 pagos y 5
  no-pagos) se aproximaron por el ritmo de su día (martes semanal
  desde su primer día de pago). Su atraso sale del saldo, así que
  su mora es exacta de todos modos.

### Contactos de Jennifer (directorio de clientes, 2026-12-03)

Víctor pasó un directorio general de clientes
(`Clientes_Cartera_1-Mina_-_Diario_2026-12-03.xlsx`, hoja «Clientes»,
139 registros de varias carteras: Cedula, Nombre, Apellido, Apodo,
Celular, Ciudad, Barrio, Direccion) y pidió enriquecer SOLO a los
clientes activos de Jennifer Fonseca. Lo hace
`importacion/extraer_contactos_jennifer.py` →
`import-contactos-jennifer.json` → `import-once-contactos-jennifer.js`
(enganchado al arranque después de los 8 importadores de carteras):

- Cruce por nombre completo normalizado (el criterio de la app)
  contra los 41 de Jennifer: **36 con datos y 5 sin datos**. 35
  cruzan exactos; **Almareli de la Rosa Molina** viene en el
  directorio como «Almareli de la Rosa Molin» (apellido recortado,
  nombre único en ambas listas) y se incluyó con ese alias
  documentado en el extractor. Los 5 que NO aparecen y quedan como
  están: Susana Sarmiento Symes, Nereida dela Rosa Lopez, Santiago
  Wood Rodriguez, Omar de Jesus Antonio Rodriguez y Rosalba Nieto
  Linarez. El extractor se detiene con error si el cruce no
  reproduce exactamente ese resultado.
- Qué se guarda: Celular → `clients.phone` (solo dígitos, 10; es el
  campo que alimenta el botón de WhatsApp) y Direccion + Ciudad →
  `clients.direccion` compuesta con el criterio de la app (la
  columna Direccion ya trae calle y colonia; la Ciudad va al final
  como municipio, salvo que la dirección ya la trajera). La columna
  Barrio viene vacía o con «.» en todo el directorio: no aporta
  nada. Juan Ortiz Leon no trae Direccion: su dirección queda solo
  con el municipio. La persona enlazada de cada cliente se rellena
  con los mismos datos.
- El script NO crea clientes ni toca saldos, pagos, cuotas ni
  fechas: solo rellena phone/direccion **vacíos** de clientes
  existentes y activos de esa cartera (si en producción ya tuvieran
  un dato, se respeta), y no toca ninguna otra cartera. Idempotente.
- Verificado en local con base fresca: 36 actualizados, segunda
  corrida sin cambios, Jennifer intacta (41 clientes, $126,450) y
  total de la app sin cambio ($1,369,806).

### Directorios de las 7 carteras restantes (2026-12-04)

Víctor pasó los directorios de las 7 carteras que faltaban y pidió
para TODAS lo mismo que con Jennifer, y además **agregar a todos**:
los clientes activos reciben sus datos de contacto en su registro y
quien no está activo se registra también como persona «Sin crédito»
en la cartera de ese asesor, «en dado caso que se reactiven». Mapeo
fijado por Víctor: se omiten Cédula, Apodo y Barrio; Nombre,
Apellido y Celular tal cual; Ciudad = municipio; Dirección = calle
y colonia (compuesta «Calle, Colonia, Municipio» como en la app).

Archivos (`~/workspace/user/files/`): Rafaela →
`Clientes_Cartera_2-Mina_-_Semanal_y_2x15_2026-12-04.xlsx` (174
registros, 173 únicos); Mayra → `Clientes_Cartera_3-Cosolea_-_Diario_1_2026-12-04.xlsx`
(100); Nathanael → `Clientes_Cartera_4-Cosolea_-_Diario_2_2026-12-04.xlsx`
(126); Jorge → `Clientes_Cartera_5-Jaltipan_-_Diario_2026-12-04.xlsx`
(140); Luis → `Clientes_Cartera_6-Cos._Jal_-_Semanal_y_2_x15_2026-12-04.xlsx`
(168); Virginia → `Clientes_Cartera_Mina_diario_2_2026-12-04.xlsx`
(118); Daniel → `Clientes_Cartera_Mina_diario_3_2026-12-04.xlsx`
(103). Mismo patrón de proyecto: `importacion/extraer_directorios.py`
(con aserciones duras por cartera) → `import-directorios.json` →
`import-once-directorios.js`, enganchado al arranque tras
`import-once-contactos-jennifer.js` en `render.yaml` y `Dockerfile`.
El import rellena SOLO campos de contacto vacíos de los clientes
activos (y de su persona enlazada), registra las personas nuevas con
`personas.portfolio_id` de la cartera y antes de insertar verifica
contra la base que no exista ya una persona o un cliente con ese
nombre normalizado en ninguna cartera. No toca dinero, pagos ni
fechas: el propio import verifica que el saldo total sea idéntico
antes y después.

**Resultado (verificado en local con base fresca conciliada; la
segunda corrida no cambia nada — idempotente):**

| Cartera | Contactos cargados (exactos / alias / especial) | Clientes con teléfono | Sin datos | Personas «Sin crédito» nuevas |
|---|---|---|---|---|
| Rafaela Ficachi | 62 (47 / 14 / 1) | 58 | 1 | 108 |
| Mayra Isabel | 29 (26 / 3 / 0) | 28 | 1 | 69 |
| Nathanael Candelario | 50 (44 / 6 / 0) | 45 | 0 | 59 |
| Jorge Borvonio | 36 (30 / 6 / 0) | 28 | 4 | 96 |
| Luis Nicida | 60 (45 / 15 / 0) | 59 | 8 | 94 |
| Virginia Sanchez | 48 (43 / 5 / 0) | 47 | 2 | 65 |
| Daniel Ficachi | 46 (36 / 10 / 0) | 44 | 3 | 49 |
| **Total** | **331** | **309** (345 con Jennifer) | **19** | **540** |

Saldo total de la app antes y después de la carga: **$1,369,806, sin
cambio** ✔. Personas totales en la base: 931 (391 de los clientes +
540 nuevas).

**Alias cargados** (error de dedo evidente en el directorio; entre
paréntesis, lo que trae el directorio cuando no es obvio): Rafaela
(14): Alvaro Alor Santos → Alvaro Alor; Guadalupe Ibañez → Ibañes
Absalon; Guadalupe del Carmen → de Carmen Mendez Rodriguez; Jessica
del Carmen → de Carmen Leon Patiño; Linares → Linarez Ramirez;
Orriz → Mateo Ortiz; Lidia Toledo Toledo Cordova → Lidia Toledo
Cordova (solo dirección: su teléfono es 111111111); Rdriguez →
Rodriguez Ordaz; Magdelana → Magdalena Pantoja Ixtepan; Izquierdo →
Torres Izquiero; Rafel → Rafael Perez Hernandez; Sancehz → Sanchez
Villalobos; Candado → Ramirez Condado; Xachiel Arlette → Xachiel
Torres Bernabe (solo dirección: teléfono 0000000000). Mayra (3):
Esefania y Estefania Gonzalez Sanchez → Estefana Gonzalez Sanchez
(el directorio la trae dos veces con esas dos grafías, mismo
teléfono 922-177-8692 y misma dirección: es la misma persona);
Idalia Yazadeth Romero Cruz → Romero de la Cruz; Karla Maria →
Karla Mariana Antonio Gonzalez. Nathanael (6): Paol → Paola Sanchez
Cruz; Castillo Torres → Castillo Tores (solo dirección: teléfono
0000000000); Ramis → Ramos Mejia; Hernandez Fernandez → Hernandez
Hernandez; Maria del Rosario → Maria de Rosario Jimenez Gomez;
Antonio Martinez → Maria Veronica Antonio (segundo apellido de
más). Jorge (6): Vasquez → Vazquez Leon; Cordova Hernandez →
Cordova Fernandez; Jeanette → Janette Guillen Hernnadez; Pacheco →
Pachec Mistega; Paredes → Perez Pareds; Tomasa Hernandez Hernandez
→ Hernnadez (solo dirección: teléfono «-------»). Luis (15): Dali
Zay → Dalizay Cruz Huervo; Espinoza → Espinosa Hernandez; Hernandes
→ Garcia Hernandez; Ucanga → Uscanga Elvirez; Cortez → Morrugares
Cortes; Dioniosio → Perez Dionisio; Grcia → Garcia Rodriguez;
Emanuel → Enmanuel Martinez Lopez; Keila → Keyla Jimenez Francisco;
Gomez Antonio → Gonzalez Antonio (solo dirección: teléfono
00000000); de Rosario → del Rosario Moreno Muñoz; Danilo Danilo →
Danilo Cruz Martinez (nombre repetido); Jacqueline → Jacquelin
Pacheco Francisco; Vidañ → Vidaña Magaña; Zuleyma del Carmen →
Zuleyma Morales Joaquin («del Carmen» insertado, la misma clase de
error cargada en Rafaela). Virginia (5): Hernandez → Villanueva
Hernnadez; Chiguil → Chiguel Bustamante; Salomon → Salomo Gomez
Valencia; Rodriguez → Rodirguez Santos; Sobeida → Zobeyda Sanchez
Lopez. Daniel (10): Hernandez → Hernnadez Alor; Lopez Mateo →
Lopez Toledo (mismo teléfono 922-116-3729 que su registro de
Cartera 1); Nallely → Nayeli Jarquin Jarquin; Bernardo Marcelo →
Bernardo Alor Campos (segundo nombre de más); Solis → Ramirez
Rolis; Josseline Milagro → Joseline Milagr Hipolito; Cazarez →
Cazares Vazquez; Nohemi → Noemi Alor Oropeza; Organist → Alvizar
Organista; Estefania → Estefana de la Cruz Perez.

**Coincidencias dudosas NO cargadas** (ni al cliente ni como
persona): «Ana Lilia Zeferino Jimenez» del directorio de Luis es la
clienta de Jennifer, NO su «Ana Lilia Zeferino Martinez»;
«Celinda Bautista Mendoza» (Luis) no es su «Celinda Bautista
Lopez»; «Carlos Ricardo Fernandez Ledesma» (Jorge) no es su
«Carlos Ricardo Sanchez Ledesma»; «Jose Alberto Meza Cruz» y «Luis
Alberto Izquierdo Jimenez» (Virginia) no son sus Meza Torres /
Izquierdo Martinez. Y «Guadalupe Trejo Rivera» en el directorio de
Daniel es la clienta de Jorge (coincidencia exacta): se omitió en
Daniel y se cargó en Jorge desde su propio directorio; la «Guadalupe
Trejo Garcia» de Daniel quedó sin datos. En total, 17 registros de
los directorios eran clientes activos de OTRA cartera con
coincidencia exacta: se omitieron ahí y cada uno se cargó desde el
directorio de su propia cartera.

**Variantes omitidas (39):** registros que sin ser coincidencia
exacta se parecen demasiado a un cliente activo (de la cartera o de
otra) sin ser un error de dedo claro — apellidos en orden
intercambiado, un nombre de pila distinto o un apellido completo
distinto — no se cargan al cliente NI se registran como persona,
para no duplicar a nadie. Casos con nombre: «Reyna Alvarado
Hipólito» (directorio de Rafaela; apellidos invertidos de su
clienta Reyna Hipolito Alvarado, que quedó sin datos); «Feliciana
Vidal Martinez» y «Guadalupe de Jesus Candido» (Jorge; apellidos
invertidos de sus clientas, que quedaron sin datos); «Manuel Pineda
Trujillo» (Mayra; sin el segundo nombre «Alejandro» de su cliente,
que quedó sin datos); «Eva Morrugares» y «Paula Morales Martinez»
(Luis; variantes de sus propias clientas Eva Morrugares Dolores y
Paula Morales, que quedaron sin datos); «Maria Candelaria Martinez
Rodriguez» (Nathanael; parecida a la Martinez Gomez de Mayra);
«Karen Esther Espinoza Hernandez» en el directorio de Jorge
(variante de la clienta de Luis); y los duplicados entre
directorios: una persona se registra una sola vez, en la primera
cartera donde aparece (orden fijo: Rafaela, Mayra, Nathanael,
Jorge, Luis, Virginia, Daniel) — así, «Leticia Alfonso Torres»
quedó registrada en Nathanael aunque el directorio de Jorge también
la trae.

**Teléfonos claramente falsos:** 89 registros entre contactos y
personas traen teléfono inválido (0000000, 111111111, 0000000000,
«-------», 922-000000 y similares; Rafaela 21, Mayra 7, Nathanael
14, Jorge 25, Luis 15, Virginia 3, Daniel 4): NO se cargan como
teléfono (para que no aparezca un botón de WhatsApp falso) pero SÍ
se carga la dirección. Por eso 22 de los 331 contactos quedaron
solo con dirección.

**Sin datos (19) y diferencias contra el cruce preliminar:** Rafaela
1 (Reyna Hipolito Alvarado); Mayra 1 (Manuel Alejandro Pineda
Trujillo); Nathanael 0 (sus 50 clientes quedaron completos); Jorge
4 (Carlos Ricardo Sanchez Ledesma — su única candidata era la
dudosa Fernandez Ledesma —, Guadalupe Candido de Jesus, Feliciana
Martinez Vidal y Manuela Guillen Cruz); Luis 8 (Claudia Luria
Lopez, Eva Morrugares Dolores, Judith Gonzalez Hernandez, Yessica
Jimenez Cruz, Paula Morales, Ana Lilia Zeferino Martinez, Celinda
Bautista Lopez y Manuela Guilen Cruz); Virginia 2 (Jose Alberto
Meza Torres y Luis Alberto Izquierdo Martinez); Daniel 3 (Maria del
Rosario Guzman Marmolejo — la del directorio es «Maria de los
Angeles Guzman Marmolejo», otra persona, registrada como persona —,
Reyna Cruz Hipolito y Guadalupe Trejo Garcia). El cruce preliminar
contaba 6 sin datos en Luis y 3 en Jorge; la diferencia: Zuleyma
Morales Joaquin SÍ se cargó (alias «del Carmen», arriba) y en cambio
las clientas cuyos únicos candidatos eran dudosos o variantes
(Zeferino Martinez, Bautista Lopez y Guilen Cruz en Luis; Sanchez
Ledesma en Jorge) quedaron fuera por las reglas. **Manuela Guilen
Cruz (Luis):** su único registro parecido en el directorio de Luis
viene con la grafía de la clienta de Jorge («Guillen»), teléfono
falso 922-000000 y sin dirección: no había nada aprovechable que
cargarle a ninguna de las dos (la de Jorge tampoco recibió datos de
ese registro).

**Caso especial — Dora Simota (Rafaela):** no viene en el
directorio de Cartera 2, pero sí en el de Cartera 1 como «Dora
Simota Sanchez»: se cargó desde ahí por instrucción expresa
(teléfono 922-157-6618, «Gaviotas 6, Villas del sol», Minatitlan).
⚠️ **Ojo:** el directorio de Cartera 2 (el de la propia Rafaela) SÍ
la trae, con la MISMA dirección pero OTRO teléfono: **922-141-4482**.
Se cargó el de Cartera 1 por la instrucción; si el bueno es el de
Cartera 2, se corrige en su ficha. (El registro de Cartera 2 quedó
consumido por el caso especial, no se registró como persona.)

### Conciliación y mora verificadas (contra las cifras de Víctor)

| Cartera | Clientes | Desembolsado | Saldo | Mora verificada |
|---------|----------|--------------|-------|-----------------|
| Jennifer Fonseca | 41 | $172,000 | $126,450 | 02-dic: **$1,785 (1.41%)**, 2 clientes — Dulce $610 (atraso 1.85) y Denisse $1,175 (0.27). Al 01-dic: $610 (solo Dulce). |
| Mayra Isabel | 30 | $109,000 | $81,695 | 01-dic: **$2,630**, solo Valentin (atraso 15.94) — **exacto a la comparativa de Víctor del 01-dic**. 02-dic: $17,840 (21.84%), 7 clientes, atrasos exactos (Sergio 0.15, Adrian 0.39, Carolina 0.12, Eladio 0.05; Maria Candelaria y Martha no pagaron el 02-dic). |
| Daniel Ficachi | 49 | $208,000 | $179,703 | 30-nov: **$4,020**, solo Yazmin (atraso 12.18) — coincide con la comparativa del 01-dic. 02-dic: $25,578 (14.23%), 6 clientes con sus atrasos exactos. |
| Virginia Sanchez | 50 | $212,000 | $152,877 | 01-dic: $15,102, 8 clientes (la comparativa dio $15,007: diferencia de $95, un pago de ese día). 02-dic: $20,712 (13.55%), 10 clientes con atrasos exactos (el mayor: Jose Luis Marquez Martinez, 20.0 pagos, saldo $5,500). |
| Nathanael Candelario | 50 | $229,500 | $157,501 | 30-nov: $20,836 (13.23%), 7 clientes. 02-dic: $35,796 (22.73%), 12 clientes con atrasos exactos (Dalia 11.45, Maria de Rosario 8.05, Cynthia 0.05…). |
| Jorge Borvonio | 40 | $164,000 | $111,450 | 02-dic: $18,115 (16.25%), 7 clientes con atrasos exactos (Manuela Guillen Cruz $6,875, atraso 11.0 — nunca ha pagado; Rosa Erika 2.38; Rocio 1.24). Con Benita ya corregida e importada (ver abajo). |
| Rafaela Ficachi | 63 | $316,000 | $260,185 | 01-dic: $60,735, 22 clientes. 02-dic: **$64,605 (24.83%)**, 24 clientes, entre ellos Erick (2x15, atraso 4.0 exacto, saldo $5,040); Irving NO está en mora. Incluye a Alvaro Alor, crédito nuevo autorizado que no viene en la hoja (ver abajo); la hoja sola: 62 clientes, $306,000, $244,985. |
| Luis Nicida | 68 | $316,000 | $299,945 | 30-nov, 01-dic y 02-dic dan lo mismo: **$35,680 (11.90%)**, 15 clientes con sus atrasos exactos en la app (Yessica Jimenez Cruz $12,160, atraso 1.0 — desembolso 25-nov, nunca ha pagado; Virginia Alfonso Cristobal 5.25; Martha Beatriz Santos Cruz 5.39; Diego Alcala, el único 2x15 en mora, ver su nota abajo). Incluye a Alicia Vidaña Magaña, crédito nuevo autorizado que no viene en la hoja (ver abajo); de la hoja se importaron 67 de 68 clientes (Yuli excluida por instrucción de Víctor): $313,000 y $295,820. |

**Total importado: 391 clientes, $1,726,500 desembolsados, $1,369,806 de
saldo por pagar.** Cada importador imprime su conciliación («CONCILIA con
la hoja ✔») y una segunda corrida no duplica nada. Verificado además en
una base fresca corriendo la ruta completa de arranque (seed + los 8
importadores en orden): las 8 carteras concilian y los totales globales
cuadran.

Casos especiales documentados:

- **Jennifer, fila 43 del Excel**: fila de ejemplo de Victor Manuel Ortiz
  Valencia (ya es cliente en su fila normal); excluida del import.
- **Mayra — Valentin Lara Pacheco**: desembolsado el 25-sep-2026, antes de
  la primera columna de fechas; su historial previo no viene en la hoja. Se
  importó con saldo exacto ($2,630) y faltantes exactos (15.94); su primer
  pago según la regla es el lunes 28-sep-2026. Sus pagos previos al 14-oct
  ($495) no están en el historial importado; el atraso se calcula desde el
  saldo, así que su mora sale exacta de todos modos.
- **Mayra — la propia asesora es clienta**: Mayra Isabel Antonio aparece
  como cliente de su cartera ($3,000, desembolso 04-nov, saldo $990);
  importada como cliente normal, es un dato válido de la hoja.
- **Daniel — 5 clientes del 02-dic**: con 25 pagos faltantes y sin pagos;
  su primer pago es el jueves 03-dic-2026.
- **Virginia — crédito de $10,000**: Simon Pedro Dominguez Garcia, pago $550.
- **Nathanael — montos no redondos**: $3,500 (pago $193) y dos de $4,500
  (pago $248); se conservaron cuota y saldo exactos de la hoja.
- **Jorge — fila en conflicto, RESUELTA**: Benita Imelda Garcia Lopez
  (desembolso 02-dic-2026) venía con el pago mal capturado en la hoja:
  $2,785 en vez de $275, y de ahí salían el capital $50,636.38 y el saldo
  $69,625. Víctor confirmó el 2026-12-03 que su pago es $275: quedó
  importada normal (monto $5,000, Diario, saldo inicial $6,875, 25 pagos
  faltantes, primer pago 03-dic; no está en mora). La corrección vive en
  la tabla `CORRECCIONES` del extractor, documentada como confirmada por
  Víctor (el extractor también soporta `excluir=` para filas que queden
  en conflicto en el futuro).
- **Jorge — desembolsos antes de las columnas**: Rocio Martinez Landa
  (28-ago, saldo $205) y Rosa Erika Perez Pareds (24-sep, saldo $655),
  mismo tratamiento que Valentin: saldo exacto, historial previo fuera de
  la hoja ($2,220 y $2,200 pagados antes del 07-oct, no importados como
  pagos); su atraso sale exacto desde el saldo (1.24 y 2.38).
- **Nathanael reenviado**: Víctor reenvió `cartera_nata.xlsx` como
  corregido pero el archivo llegó idéntico (mismo doble bloque); se
  mantuvo el import solo con el bloque A, verificado.
- **Rafaela — Dora Simota, cuota fuera de fórmula (señalado a
  Víctor)**: su cuota de hoja ($1,240) no sale de la fórmula Semanal
  para $8,000 ($1,520), pero su fila es internamente consistente con
  esa cuota (saldo $4,960 = 4 faltantes × $1,240; pagos suman $7,440;
  total implícito $12,400). Se importó como Semanal conservando cuota
  y saldo exactos de la hoja, como las cuotas redondeadas de
  Nathanael. En la app su atraso al 02-dic es 2.19 (la app calcula los
  hechos sobre el total exacto monto × 1.52 = $12,160); con el total
  implícito de su hoja sería 2.0. Está en mora con cualquiera de los
  dos cálculos y la mora total de la cartera no cambia.
- **Rafaela — Irving Alberto Ortiz Vazquez**: su «NO DE PAGOS» viene
  como `#VALUE!` en la hoja; sus faltantes se calcularon como
  saldo ÷ cuota = 8. Es 2x15 (lunes y viernes) junto con Erick; no
  está en mora (al 02-dic va adelantado: 7 pagos hechos contra 6
  programados, porque pagó también el 16-nov que la app cuenta como
  festivo sin cobro).
- **Rafaela — Alvaro Alor (crédito nuevo, NO viene en el Excel)**:
  autorizado por Víctor el 2026-12-03. Semanal con día viernes, monto
  $10,000, desembolso 2026-12-02: saldo $15,200, 8 pagos de $1,900,
  primer pago el viernes 2026-12-04, sin pagos registrados y sin mora.
  Vive en la lista `EXTRA_AUTORIZADO` del extractor para que el
  import sea reproducible.
- **Luis — tasa preferencial 44% (confirmada por Víctor, NO es un
  error)**: 7 créditos Semanal de Luis vienen con interés del 44%
  (cuota = monto × 1.44 ÷ 8; sus filas reconcilian exacto con ese
  factor): Patricia Feria Gomez ($10,000, cuota $1,800), Eva
  Morrugares Dolores ($3,000, $540), Leticia Hernandez Perez
  ($7,000, $1,260), Isabel Hernandez Torres ($10,000, $1,800),
  Minerva Sanchez Molina ($10,000, $1,800), Danilo Cruz Martinez
  ($2,000, $360) y Mary Carmen Villa Paredes ($15,000, $2,700).
  Víctor confirmó el 2026-12-03 que son **tasas preferenciales**
  válidas de esos créditos. Se importaron con su factor 1.44
  guardado por crédito (`clients.factor` / `disbursements.factor`),
  y ninguno de los 7 está en mora.
- **Luis — Yuli Hanel Luria Cruz NO se importó**: en la hoja ya
  terminó (saldo $0, sus 8 pagos completos) y Víctor instruyó el
  2026-12-03 no importarla en absoluto, ni como terminada. Vive en
  la lista `EXCLUIR` del extractor; por ella la hoja cuenta 68
  clientes y el import 67 (su monto era $3,000; el saldo no cambia).
- **Luis — Norma Bautista Melendez, diferencia de $100**: sus pagos
  de la hoja suman $100 MÁS que (total del crédito − saldo). Se
  importó con el saldo exacto de la hoja ($950) y sus pagos tal
  cual; la diferencia queda tolerada y documentada en el extractor
  (`DIFERENCIA_TOLERADA`). Su atraso (1.67) sale del saldo, así que
  su mora es exacta.
- **Luis — Diego Alcala y el festivo 16-nov**: su hoja SÍ trae el
  lunes 16-nov-2026 como día de cobro (con un 0 registrado), así
  que contando los días de su hoja su atraso al 02-dic es 4.37. En
  la app ese día es festivo sin cobro para todos y no corre como
  programado: su atraso en la app es 3.37 (mismo fenómeno que
  Irving en Rafaela, al revés). Está en mora con cualquiera de los
  dos conteos y la mora total de la cartera no cambia ($35,680).
- **Luis — Alicia Vidaña Magaña (crédito nuevo, NO viene en el
  Excel)**: autorizada por Víctor el 2026-12-03 (la mandó en una
  captura). Diario (25 pagos lun–vie, 37.5%), monto $3,000,
  desembolso 2026-12-02: saldo $4,125, 25 pagos de $165, primer
  pago el jueves 2026-12-03 (confirmado por la app), sin pagos y
  sin mora. Vive en la lista `EXTRA_AUTORIZADO` del extractor
  para que el import sea reproducible.
- **Corrección en `src/util.js` (primer pago)**: la búsqueda del
  primer día de pago miraba solo 10 días tras el desembolso; un
  Semanal cuyo único día cae en festivo esa primera semana (Dora:
  desembolso mié 09-sep-2026, su día es miércoles y el mié 16-sep es
  festivo) tiene su primer pago 14 días después y quedaba fuera de la
  ventana, así que nunca entraba en mora. La ventana subió a 21 días;
  para Diario el primer pago se encuentra en ≤ 4 días, así que las 6
  carteras ya importadas dan idénticas cifras de mora (reverificado).
- **Nota de capital (Jennifer)**: la app reparte el capital del saldo como
  saldo ÷ 1.375 por cliente y da $91,963.64 contra $91,963.67 de la hoja
  (la hoja guarda centavos fraccionarios por cliente): diferencia de $0.03
  por redondeo, solo en el desglose capital/interés; el saldo cuadra exacto.

## Pruebas locales realizadas

- **Tipos de crédito** (base temporal, clientes de $3,000 creados desde la
  app): Diario → saldo $4,125, pago $165, 25 pagos; Semanal (día jueves) →
  $4,560, $570, 8; 2x15 (lunes y jueves) → $4,725, $315, 15. Tras registrar
  un pago completo de cada uno: saldos $3,960 / $3,990 / $4,410 y pagos
  restantes 24 / 7 / 14. Un Semanal de lunes quedó intacto en jueves.
- **Inclusión por día** (`statsCartera`): jueves 03-dic-2026 → a visitar 3
  (Diario, Semanal-jueves, 2x15); viernes 04-dic → solo Diario (esperado
  $165); sábado 05-dic → nadie ($0); lunes 07-dic → Diario + Semanal-lunes +
  2x15 (esperado $1,050). (El esperado del mismo día del alta es $0 porque,
  quien desembolsa hoy no debe pago hoy.)
- **Imports**: las 8 carteras concilian contra sus hojas y la mora de cada
  una reproduce las cifras verificadas (tabla de arriba), incluyendo dos
  coincidencias exactas con las comparativas de Víctor (Mayra 01-dic
  $2,630; Daniel 30-nov $4,020). Rafaela verificado con la regla de la
  propia app sobre la base importada: mora 01-dic $60,735 (22 clientes)
  y 02-dic $64,605 (24 clientes, 24.83%), Erick con atraso exacto 4.0,
  Irving fuera de mora y Alvaro con primer pago el 2026-12-04. Luis
  verificado igual: mora $35,680 con los mismos 15 clientes y sus
  atrasos exactos al 30-nov, 01-dic y 02-dic (solo difiere el atraso
  individual de Diego por el festivo 16-nov, ver su nota), los 7 de
  tasa preferencial con su factor 1.44 guardado, Yuli ausente y Alicia
  con primer pago el 2026-12-03 y sin mora.
- **Vistas en vivo** (servidor local con la base de las 5 carteras): login
  de la maestra, vista «Clientes en mora» de Virginia ($20,712, 13.5%,
  «20 pagos de atraso») y de Jennifer ($1,785, atrasos 1.85 y 0.27), estado
  de cuenta de Jose Luis Marquez Martinez («Requiere atención · 20 pagos de
  atraso acumulado») y su PDF generado sin errores.
- Bug corregido en el camino: el INSERT de altas traía 18 columnas y 17
  parámetros (500 al dar de alta); quedó en 18.

## Publicación (autorizada por Víctor el 2026-12-03)

Estado: **código SUBIDO a GitHub el 2026-12-03; falta solo crear el
servicio en Render**.

- El bloqueo inicial (el token de grano fino no cubría un repositorio
  nuevo y la API respondió 403 al intentar crearlo) ya se resolvió:
  Víctor creó el repositorio público y vacío `Crecimiento-Futuro` en su
  cuenta de GitHub y agregó ese repositorio al token con Contents en
  lectura y escritura.
- Repositorio: **https://github.com/RedValor/Crecimiento-Futuro**
- Subida hecha por API con el script preparado
  (`custom-connectors/custom.github/bin/gh_cf.py push RedValor
  Crecimiento-Futuro ~/workspace/crecimiento-futuro-deploy`), con
  mensaje de commit solo de Crecimiento Futuro.
  **Commit: `fe20b2f6bd23eaeb01d6f8b0dd3e3fa4f5018f17`** («Aplicación
  Crecimiento Futuro lista para Render», 45 archivos).
- Verificación por API tras la subida: el árbol del repositorio
  coincide archivo por archivo con la copia de despliegue (45 de 45,
  sin faltantes ni sobrantes), `render.yaml` presente y los 8
  importadores enganchados en `render.yaml`/`Dockerfile`. Barrido de
  textos del repositorio: ninguna referencia a la otra empresa en la
  aplicación (código, README, `render.yaml`, manifiestos); las únicas
  coincidencias de la búsqueda están en este RESUMEN, donde se nombra
  la cuenta de GitHub de Víctor en las instrucciones de subida.
- Después, en Render (panel web): crear el servicio desde el Blueprint
  del repositorio nuevo. El `render.yaml` ya define el servicio
  `crecimiento-futuro` (plan Starter, ~$7.25 USD/mes), su disco
  `crecimiento-futuro-data`, la base aparte
  (`/var/data/crecimientofuturo.db`) y `SESSION_SECRET` con
  `generateValue: true` (Render lo genera solo). Si la GitHub App de
  Render pide autorizar el repositorio nuevo, ese clic también es de
  Víctor.
- URL final del servicio: **aún no existe** (se anota aquí al crearse;
  sería `https://crecimiento-futuro.onrender.com` si el nombre está
  libre).
- Al quedar en vivo: verificar que la cuenta maestra ve las 8 carteras
  con 391 clientes y los saldos de la tabla de conciliación, que cada
  asesor solo ve su cartera, y que cada asesor cambie su contraseña
  temporal al entrar.
- **Segunda subida (2026-12-03):** contactos de Jennifer desde el
  directorio de clientes (ver «Contactos de Jennifer» arriba):
  `import-once-contactos-jennifer.js` + `import-contactos-jennifer.json`
  enganchados al arranque en `render.yaml` y `Dockerfile`, subidos con
  el mismo `gh_cf.py push` para que Render redespliegue y la carga se
  aplique sola al arrancar (rellena solo campos vacíos, así que es
  segura sobre la base ya poblada). Commit:
  `f3882382fad7ce6b88917fc3461cb61f645db08f` (48 archivos).
  Verificado en vivo tras el redespliegue: el directorio de Jennifer
  muestra los 36 teléfonos y direcciones (Denisse Bernal Luis con
  WhatsApp 9221778088 y botón wa.me funcionando; Dulce Lilia Ortigosa
  Garcia con 9221628181) y el saldo total se mantiene en $1,369,806
  (la diferencia de $660 vista después en el panel es un pago real
  que Jorge Borvonio registró en producción, según la bitácora).
- **Tercera subida (2026-12-04):** directorios de las 7 carteras
  restantes (ver «Directorios de las 7 carteras restantes» arriba):
  `import-once-directorios.js` + `import-directorios.json` +
  `importacion/extraer_directorios.py`, enganchados al arranque tras
  los contactos de Jennifer. La subida se hizo sobre el árbol que ya
  traía el trabajo simultáneo de «Nueva Venta solo Diario» (SW v7),
  sin tocarlo. Commit: `cb13bf376966162a48ec25c3cf46cc6bb921c93d`
  (51 archivos). Verificado en vivo tras el redespliegue con la
  cuenta maestra: el Directorio de cada cartera muestra las personas
  «Sin crédito» nuevas (Rafaela 108, Jorge 96, Luis 94, Mayra 69,
  Virginia 65, Nathanael 59, Daniel 49) y los teléfonos cargados
  (Dora Simota con 9221576618 y su dirección de Cartera 1, con botón
  de WhatsApp; Zuleyma Morales Joaquin con 9221954775; Estefana
  Gonzalez Sanchez con 9221778692; las sin-datos — Celinda Bautista
  Lopez, entre otras — sin teléfono, como quedó asentado); el saldo
  total en el panel es $1,362,509.50, menor que los $1,369,806 de la
  importación por la cobranza real de los asesores desde el
  2026-12-03 (la carga en sí no mueve dinero: en local dejó el saldo
  idéntico); y la Nueva Venta sigue solo Diario en Jennifer y con
  los tres tipos en Luis, con el SW en v7.

## Alerta de mora semanal y pantalla «Mora de la semana» (2026-12-04)

Víctor aprobó el ejemplo visual que se le mostró y eligió SOLO esta
idea (la lista de clientes por terminar quedó fuera por ahora):

- **Disparo**: cuando el % de mora de una cartera sube **3.0 puntos
  porcentuales o más** contra la semana anterior (diferencia entre
  porcentajes, en puntos, como en sus comparativas; nunca cambio
  relativo), se manda **UNA sola push por cartera y semana**.
- **Destinatarios**: solo la cuenta maestra y el rol coordinador;
  los asesores NO la reciben.
- **Texto** (el del ejemplo aprobado): título «📈 Mora en aumento ·
  {Cartera}» y cuerpo «Su mora subió a {X}% (+{D} puntos esta
  semana). {N} clientes en mora. Toca para ver el detalle.». Sin
  montos en pesos.
- **Implementación** (`src/push.js`): `enviarAlertasMora()` se apoya
  en los cortes que ya guarda `mora_semanal` — llama a
  `stats.ensureWeeklySnapshots()` y compara los dos cortes más
  recientes de cada cartera (`stats.ultimasMoras`, nuevo en
  `src/stats.js`); no recalcula la mora ni toca su regla (atraso
  acumulado al último día cerrado, con festivos). La diferencia se
  redondea a 1 decimal para comparar y mostrar lo mismo. La marca
  `alerta-mora-<cartera>-<semana>` en `avisos_enviados` garantiza
  que no se repita, y solo se pone si la alerta llegó a por lo menos
  un celular (patrón de los demás avisos). La revisión
  (`revisarAlertasMora`) corre en el ciclo de 10 minutos de
  `iniciarRecordatorios`, en la mañana (8:00–12:00, Chihuahua).
  Si ninguna cartera cruza el umbral, no se manda nada.
- **Pantalla de detalle** (`src/app.js`): la push abre
  **`/mora-semana`** (requireSupervision: maestra y coordinador;
  asesor 403), enlazada también con un botón «📈 Mora de la semana»
  en el panel «Resumen de carteras». Lista las 8 carteras con su %
  de la última semana cerrada, su diferencia en puntos (▲ roja si
  subió, ▼ verde si bajó, con el `difPuntosHtml` del resumen de
  ayer) y su nº de clientes en mora, ordenadas con las que más
  subieron primero. Solo % y conteos: sin saldos ni montos.
- **Prueba local** (base fresca conciliada, $1,369,806): receptor
  push HTTPS local con suscripciones de mentira para la maestra, un
  coordinador de prueba y una asesora. Escenario fabricado
  (Jennifer +3.5 pts, 14 en mora): el payload sale exacto al
  ejemplo; la alerta llegó a maestra y coordinador (1 c/u) y NO a
  la asesora; la segunda corrida no repitió nada (marca en
  `avisos_enviados`); sin subidas ≥3 no se manda nada. La pantalla
  respondió 200 para maestra y coordinador y 403 para la asesora,
  con las 8 carteras ordenadas por diferencia y sin ningún «$».
  Dato de la base real importada: en la última semana cerrada
  (23–29 nov) Nathanael subió +9.9 pts y Luis +3.1 pts, así que con
  los datos reales esas dos carteras SÍ cruzan el umbral (la alerta
  que reciban al entrar en la ventana de la mañana es la función
  trabajando con datos reales, no una prueba). SW a **v13**.

## Tarjeta «Sin registrar» en gris medio-oscuro (2026-12-04)

Víctor, en la misma entrega: la tarjeta de Ventas del cliente **sin
pago registrado hoy** (estado «Sin registrar») se veía en **vino
pastel** (el borde izquierdo de la tarjeta) y la quiere en un **gris
un poco oscuro**: que se vea «sin nada» —inactivo, aún sin
movimiento— pero bonito, elegante y con el texto legible, en
armonía con la paleta suave. Cambio solo en `public/style.css`:

- Nueva regla `.client-card.cc[data-status="sin-registrar"]`: el
  borde izquierdo pasa del vino pastel a **#5f6b7a** (gris
  medio-oscuro) y la tarjeta gana un tinte gris muy suave de fondo
  (`linear-gradient(180deg, #f4f5f7, #eceef1)`), sobre el que el
  texto se lee igual que siempre.
- Como el tono cuelga del atributo `data-status` que la tarjeta ya
  trae, también aplica cuando el navegador repinta la tarjeta sin
  recargar (quitar un pago local, sincronizar, etc.).
- Los demás estados NO se tocaron: «✓ Pago» y «Venta saldada» con
  su halo verde, «Adelanto» naranja, «No dio pago» rojo y el
  semáforo Atrasado/Crítico con sus colores.
- Verificado en local: el CSS servido trae la regla nueva y las 41
  tarjetas de Jennifer en la base fresca salen con
  `data-status="sin-registrar"`. SW a **v13** (con la sección
  anterior).
- **Publicación de esta entrega**: commit `50a6b53b35d68ca3fdecd44c5001a04db259658f`
  (51 archivos, sobre `c02a6fc`). Verificado en vivo tras el
  redespliegue (solo lectura): `sw.js` sirve **v13**, el CSS trae la
  regla gris de «Sin registrar», `/mora-semana` responde 200 con la
  cuenta maestra y con la del coordinador, y el panel «Resumen de
  carteras» trae el botón «📈 Mora de la semana». La pantalla en
  producción muestra los datos reales de la semana 23–29 nov:
  Nathanael 15.9% (▲ +9.9) y Luis 14.8% (▲ +3.1) van arriba; las dos
  cruzan el umbral de 3.0, así que en la primera ventana de revisión
  (8:00–12:00) la alerta real de esas dos carteras llegará a Víctor
  y a Arturo: es la función trabajando con datos reales, no una
  prueba (de noche no se disparó nada: la revisión es matutina).

## La ubicación ya no se pide al navegar; el coordinador, nunca (2026-12-04)

Víctor reportó que a **Antonio (coordinador)** la app le pedía la
ubicación **cada que entraba a un apartado**. Diagnóstico: en
`public/app.js`, `pedirUbicacion()` se llamaba **sin condiciones al
cargar el script**, y el script va en TODAS las páginas (layout), así
que cada navegación disparaba `getCurrentPosition` — para quien no ha
concedido el permiso (o cuyo navegador vuelve a preguntar), eso es un
aviso en cada pantalla. El coordinador ni siquiera registra pagos:
para él la petición no tenía ningún sentido.

Corrección (solo cambia CUÁNDO y A QUIÉN se pide; el dato que guarda
un pago no cambió):

- **Fuera la llamada al cargar la página.** La ubicación ahora se pide
  únicamente desde donde ya se pedía «cuando hace falta»:
  `pintarGpsEstado()` al abrir la vista «Nuevo pago» y el envío de
  `.pay-form` si el cache está vacío o viejo (>5 min).
- **El layout marca el rol** (`<body data-rol="…">`, en `src/app.js`)
  y `pedirUbicacion()` **regresa de inmediato para el rol
  coordinador**: navegando como coordinador no se hace ni una sola
  llamada a geolocalización en ninguna pantalla.
- **Se respeta el estado del permiso** con la Permissions API:
  concedido → la posición se lee en silencio, sin preguntar; negado →
  no se vuelve a llamar en toda la sesión (marca
  `sessionStorage.cfGeoPreguntado`); sin resolver (`prompt`) → se
  pregunta **como máximo una vez por sesión** y solo desde el flujo de
  pago. Sin Permissions API (Safari antiguo), la misma marca de sesión
  limita la pregunta a una por sesión.
- `pintarGpsEstado()` repinta el estado del GPS a los 700 ms además de
  a los 2.6 s de siempre: como ya no se «precalienta» la posición al
  abrir la app, el «✅ Ubicación GPS lista» de la primera vista de
  pago de la sesión aparece en cuanto el GPS responde.
- El botón explícito «Guardar mi ubicación actual como la del
  cliente» (formulario de Editar) NO se tocó: es una acción que el
  usuario pide a propósito (y el coordinador ni ve ese formulario).
- SW a **v14**.

**Probado en local** (base fresca conciliada, navegador headless
contando las llamadas reales a `getCurrentPosition`): coordinador
navegando Carteras, Resumen de carteras, Mora de la semana, Bitácora,
Ventas, detalle del resumen y la hoja de un cliente = **0 llamadas**;
asesora navegando = 0, al abrir «Nuevo pago» con permiso concedido =
1 llamada, el estado pasa a «✅ Ubicación GPS lista» y **el pago
guardó su GPS** (lat/lng exactos del GPS de prueba en la base);
asesora con permiso negado = 0 llamadas incluso en la vista de pago;
asesora con permiso sin resolver = 0 navegando, exactamente 1 en la
primera vista de pago y ninguna más en la segunda vista de la misma
sesión.
- **Publicación**: commit `685de4b55f7a79bad04a86a11407ad8fd126632f`
  (51 archivos, sobre `9b8a923`). Verificado EN VIVO tras el
  redespliegue: `sw.js` sirve **v14**, el `app.js` servido trae el
  nuevo control de permiso y ya no trae la llamada al cargar; con la
  cuenta real de **Antonio (coordinador)**, navegando Carteras,
  Resumen de carteras, Mora de la semana, Bitácora, las Ventas de una
  cartera y la hoja de un cliente = **0 llamadas a
  geolocalización** (la página ya trae `data-rol="coordinador"`); con
  la cuenta de la asesora Jennifer, navegando = también 0. La prueba
  del pago con GPS se hizo en local para no registrar pagos de prueba
  en producción.

## Coordinadores sin saldos de cartera en el Resumen (2026-12-04, noche)

Pedido de Víctor (2026-12-04, 15:08, programado para después de las
21:00 para no estorbar la cobranza): en «Resumen de carteras», los
coordinadores (Arturo y Antonio) siguen viendo los resúmenes, pero
SIN los saldos completos de las carteras. Solo visibilidad por rol en
`src/app.js`; no se tocó ningún cálculo, dato ni permiso de operación
(el coordinador sigue sin poder operar):

- **Panel `/resumen-carteras`**: para el rol `coordinador` ya NO se
  pinta la tarjeta global «Saldo por recaudar (todas)» con su desglose
  «Capital · Interés». El texto de bienvenida del coordinador ahora
  dice que ve las cifras operativas del día sin los saldos totales.
- **Detalle `/resumen-carteras/:id`**: en la sección «Resumen general
  de la cartera», para el coordinador ya NO se pintan el número grande
  de saldo por recaudar ni los renglones «Capital por recaudar» e
  «Interés por recaudar» (guardados tras `req.user.role === 'admin'`).
- **Lo que el coordinador SÍ sigue viendo, igual que hoy**: las 8
  carteras con asesor, día de cobranza, clientes activos, estado y
  apertura de cada caja y su saldo de caja; los totales operativos
  globales (esperado, recaudo del día y mora del día, con su %); y en
  el detalle, esperado del día, avance %, la conciliación completa del
  día, el «Resumen de caja» con recaudado/efectivo/transferencia,
  desembolsado, ingresos, egresos y saldo de caja, y las bandas
  RECAUDO DEL DÍA / DESEMBOLSOS / TOTAL CAJA. El saldo de caja NO es
  saldo de cartera: es el dinero operativo del día, por eso se queda.
  El menú lateral de estas pantallas ya no traía saldo por recaudar
  para nadie (solo el % de mora), así que ahí no hubo que tocar nada.
  La explicación «Cómo se calcula» se queda: es texto sin cifras.
- La cuenta maestra ve todo exactamente como hoy, en panel y en los
  8 detalles. Los asesores siguen sin acceso al panel (403).
- SW a **v15**.

**Probado en local** (base fresca: siembra + los 8 importadores,
conciliada en $1,369,806, con un coordinador de prueba): el panel del
coordinador no trae «Saldo por recaudar (todas)» ni el total
$1,369,806 y conserva esperado/recaudo/mora del día, saldo de caja y
clientes activos; en los 8 detalles el coordinador no ve el saldo de
ninguna cartera (126,450 / 179,703 / 152,877 / 157,501 / 81,695 /
111,450 / 299,945 / 260,185, todos ocultos) ni los renglones de
capital/interés, y conserva esperado, avance, conciliación, resumen
de caja y bandas del día; la maestra ve todos los saldos en panel y
en los 8 detalles, como hoy.
- **Publicación**: commit `bd5b3b156f59c7bb2b09cc97c8e19b344faa442e`
  (51 archivos, sobre `6f8a68e`; antes de tocar se verificó que el
  árbol de despliegue local coincidía archivo por archivo con el
  HEAD de GitHub). Verificado EN VIVO tras el redespliegue
  (`sw.js` sirve **v15**) con la cuenta maestra y con la cuenta real
  del coordinador **Arturo**: su panel ya no trae «Saldo por
  recaudar (todas)» ni el total global ($1,358,444.50 al momento de
  la revisión, solo visible para la maestra) y conserva esperado,
  recaudo y mora del día, saldos de caja, clientes activos y días de
  cobranza; en los 8 detalles en vivo el saldo grande de cada cartera
  y los renglones de capital/interés no aparecen para Arturo y sí
  para la maestra, y él conserva esperado, avance, conciliación,
  resumen de caja y bandas del día en todos. Sin regresiones.

## 2026-12-07 — Cajas sin perder el lugar, comparativo semanal de mora, apartado semanal de dinero y Resumen simplificado (SW v19)

Cuatro pedidos de Víctor en una sola pasada (la misma se aplicó en Red
Valor con sus diferencias: allá la semana de dinero corre de miércoles
a martes y el GPS sí acosaba):

- **Abrir/cerrar caja sin perder el lugar**: en el PANEL
  «Resumen de carteras» el envío de abrir/cerrar se hace en segundo
  plano (fetch urlencoded; con FormData el servidor no lee los campos
  y devolvía 403) y solo se re-pinta la tarjeta de esa cartera y los
  totales globales (`data-cartera-id` en `.rc-card`, `id="rc-totales"`);
  la página NO se recarga, el scroll no se mueve y el aviso llega como
  toast. En el DETALLE y como respaldo, la posición del scroll se
  guarda en sessionStorage (`scrollCajaResumen`) y se restaura al
  volver (inmediato, rAF, load y 350 ms; `history.scrollRestoration`
  en manual). La confirmación (confirm) sigue igual.
- **Comparativo semanal de mora por asesor** (`stats.ultimasMoras()`,
  lee los cortes `mora_semanal`, sin cambiar ningún cálculo): en la
  vista de mora de su cartera (`/cartera/:id/mora`) cada asesor ve la
  tarjeta «📊 Comparativo semanal de mora» SOLO con su renglón: % de la
  última semana cerrada con sus fechas, clientes en mora, % de la
  semana anterior y la diferencia en PUNTOS (`difPuntosHtml`); si no
  hay semana anterior, la diferencia sale «—». Sin montos en pesos. La
  tabla completa sigue en `/mora-semana` para maestra y coordinador,
  sin cambios.
- **Apartado semanal de dinero** (`stats.flujoSemanal()`): tarjeta
  «📅 Recibido y desembolsado por semana» en el panel, DESPUÉS de las
  tarjetas de cartera y antes de «Cómo se calcula». Semanas de LUNES a
  DOMINGO (como los cortes de CF): Recibido = suma de pagos por su
  `day_key`; Desembolsado = renglones de `disbursements` más, por si
  algún crédito no tuviera renglón, su `monto_otorgado_cents` por
  `fecha_desembolso` (sin duplicar). Muestra la semana en curso
  (marcada «en curso») y las últimas 4 semanas con datos, cada una
  etiquetada con sus fechas («lun 30 de nov – dom 6 de dic»), con
  desglose por cartera y renglón Total. Lo ve también el coordinador
  (son cifras operativas del periodo, no saldos; sus saldos siguen
  ocultos).
- **Auditoría de redundancias del Resumen** (Víctor: «lo más detallado
  posible pero lo más simple»): se quitaron SOLO presentaciones
  repetidas de la misma cifra en la misma pantalla del DETALLE; cada
  dato único sigue accesible:
  1. La franja de bandas bajo los botones (RECAUDO DEL DÍA /
     DESEMBOLSOS / TOTAL CAJA): las tres cifras quedan en las bandas
     de «Totales de caja» del mismo detalle.
  2. El párrafo «🟢 Apertura / 🔴 Último cierre» bajo las píldoras: la
     apertura (con hora y autor) y el cierre quedan en «Información».
  3. Renglones de «Información»: «Abierta por» (ya va dentro de la
     apertura), «Día de cobranza» y «Estado» (ambos ya van en las
     píldoras de arriba).
  4. Renglones de «Operativo»: «Pagos en efectivo» y «Pagos por
     transferencia» (quedan como bandas de «Totales de caja»).
  5. «Esperado del día» en «Resumen general de la cartera» (queda como
     «= Lo esperado» de la conciliación de la misma tarjeta).
  El panel no perdió nada: sus tarjetas no repetían cifras entre sí.
  El menú lateral conserva sus bandas de dinero en vivo (es global).
  La ubicación NO se tocó: ya estaba corregida (685de4b).

**Probado en local** (base fresca conciliada en $1,369,806, 391
clientes): panel — abrir y cerrar la tarjeta de Rafaela (la última)
sin recarga, scroll intacto al pixel (2368), tarjeta re-pintada y
toast con el aviso; detalle — cerrar a 650 px de scroll y volver
exactamente a 650; asesora Jennifer ve su comparativo sin mencionar a
otra cartera y con 0 peticiones de GPS navegando; el coordinador de
prueba ve el apartado semanal, no ve «Saldo por recaudar (todas)» y sí
abre /mora-semana. **Conciliación del apartado semanal a mano**: semana
23–29 nov: Recibido $284,459.00 y Desembolsado $244,500.00; semana
30 nov–6 dic: $195,426.00 y $189,000.00 (Jennifer $33,190.00 y
$24,345.00 de recibido) — idénticos a las sumas directas de la base.
**Publicación**: commit `d8ec3c9a1569056e74fd4d7983afc8e820d98531`
(51 archivos). Verificado EN VIVO: `sw.js` sirve **v19**, el panel en
producción muestra el apartado semanal con las semanas reales y las 8
tarjetas, y /mora-semana muestra la tabla completa de la semana
30 nov–6 dic. SW a **v19**.

## 2026-12-07 — El coordinador ya puede registrar pagos (SW v20)

Pedido urgente de Víctor (12:19): hoy Arturo (coordinador) cubre la
cartera de Daniel Ficachi y debe capturar los pagos con su propia
cuenta. El rol coordinador deja de ser de solo consulta SOLO en eso:

- **Guarda global de POST** (`src/app.js`): al coordinador se le
  permiten, además de su sesión, `POST /cliente/:id/pago` y
  `POST /sync-offline`. Todo lo demás le sigue dando 403 (marcas,
  adelantos, quitar pago, condonar, desembolsar, abrir/cerrar cajas,
  movimientos, altas, ediciones, administración).
- **Sync sin conexión**: la ruta le está permitida, pero por dentro
  solo se le aplican operaciones `tipo === 'pago'`; cualquier otra
  (sin_pago, adelanto, quitar_marca) se rechaza por operación.
- **Hoja del cliente reducida**: con caja abierta sus tarjetas ya no
  salen en solo lectura (Ventas y el refresco en vivo usan el
  `soloLectura` de la caja, sin el forzado por rol), pero su hoja solo
  trae «💵 Registrar pago»: sin «Adelanto», sin «No dio pago»/«Quitar
  marca», sin «Quitar pago» ni «Quitar adelanto» (`esCoordinador` en
  `clienteCardHtml`). Con caja cerrada queda en consulta con candado,
  como todos. Editar sigue sin mostrarse y su GET da 403.
- **Autor del pago**: nueva columna `payments.user_id` (migración en
  `src/db.js`); `registrarPagoDelDia` la guarda al crear el registro
  (en la fusión del día manda el autor de la primera captura; las
  demás quedan en bitácora). `stats.pagosDelDia` y el estado de
  cuenta traen el autor, y el Corte, el Resumen del día y la línea de
  tiempo del estado muestran «Registrado por {nombre}» cuando el autor
  no es un asesor (coordinador o cuenta maestra). La bitácora ya lo
  registraba por usuario, sin cambios.
- **Ubicación: intacta la regla** — al coordinador NUNCA se le pide
  (`geoBloqueada` en `public/app.js` no cambió); sus pagos quedan sin
  GPS y la hoja le avisa «Tu rol no registra ubicación». La respuesta
  AJAX de su pago no incluye `saldoPorRecaudar` (solo admin), y su
  panel sigue sin saldos de cartera ni totales globales (cambio del
  2026-12-04 intacto).
- Textos actualizados: Administración (chip del rol y nota del
  usuario), el aviso del panel del coordinador y comentarios.

**Probado en local** (base fresca sembrada + coordinador de prueba +
cliente en la cartera de Daniel; 30 comprobaciones, todas ✔): el
coordinador ve «Registrar pago» y no las marcas; registra en línea
($570 → recaudado $570.00), la segunda captura se suma al registro
del día ($670.00), el reenvío con el mismo `reg_id` no duplica;
sincroniza un pago sin conexión (aplicado) y su `sin_pago` se
rechaza; «No dio pago», Adelanto, Condonar, Quitar pago, abrir/cerrar
caja, Editar y Administración le dan 403; el Corte y el estado
muestran «Registrado por Arturo» y la bitácora trae sus capturas con
su usuario; sus pagos quedan con `lat/lng` NULL; el pago del asesor
Daniel sigue igual y el panel del coordinador sigue sin «Saldo por
recaudar» (el de la maestra sí).

**Publicación**: commit `155eea7e58d8460448853b463537a4e161a268ba`
(51 archivos), SW a **v20**. Verificado EN VIVO con la cuenta real de
Arturo (entró sin problema): su panel sigue sin «Saldo por recaudar»
y en Ventas de la cartera de Daniel (caja de hoy abierta) ya le
aparece «💵 Registrar pago», sin «Adelanto» ni «No dio pago». No se
capturó ningún pago real en producción.

## 2026-12-08 — Movimientos ordenados para la maestra, «Editar pago» y desglose en Ventas (SW v21)

Tres pedidos de Víctor, aplicados igual en Red Valor (allá SW v38):

- **Movimientos de la caja**: hasta arriba, uno por uno y en orden
  cronológico, los movimientos que opera la **cuenta maestra**
  (desembolsos y movimientos capturados a mano: ingresos, egresos,
  ajustes y cuadres), bajo el título «Movimientos de la cuenta
  maestra». Los pagos ya **no se listan uno por uno**: se agrupan en
  **una línea por quien los registró** («Pagos de {nombre} — $X · N
  pagos») bajo «Pagos de los asesores»; los pagos sin autor asentado se
  atribuyen al asesor de la cartera. Solo cambió la presentación: el
  conteo de movimientos, los totales de Ingresos/Egresos y el BALANCE
  salen de las mismas cuentas de siempre, y el saldo corrido de cada
  renglón se acumula en el orden mostrado hasta cerrar en el mismo
  balance (verificado en local: ingresos $930 − egresos $1,400 =
  balance −$470, idéntico al cálculo anterior).
- **«Editar pago»** (ruta nueva `POST /pago/:id/editar`): en la hoja
  del cliente, junto a «Quitar pago», botón que despliega en el lugar
  un formulario con el **monto total** y el **desglose
  efectivo/transferencia** del registro del día (el registro único
  fusionado de CF); al escribir efectivo o transferencia el total se
  ajusta a la suma. Guarda por AJAX con el patrón sin-recarga de
  Ventas (tarjeta actualizada, scroll restaurado). El registro
  conserva su hora, su GPS y su autor; el saldo y las cuotas se
  recalculan exactos desde `saldo_antes_cents` (si la corrección
  liquida, el crédito termina ese día; si lo revive, se le quita el
  término), y el Corte refleja el nuevo desglose. Reglas: solo con la
  caja del día del pago abierta; solo si es el último movimiento de
  dinero del cliente en el día (con un pago o una condonación
  posteriores, primero se corrige eso); monto > $0 y ≤ saldo actual +
  monto del pago; efectivo + transferencia = monto total; solo lo
  edita **quien lo registró o la cuenta maestra** — el coordinador
  puede editar **los suyos** (el guardia de POST del coordinador
  admite la ruta y la ruta verifica la autoría; «Quitar pago» sigue
  sin ofrecérsele). Queda en bitácora como **«Editó un pago»** con
  monto anterior → nuevo. Los pagos del historial sin aplicar se
  corrigen sin mover el saldo; los ya aplicados al cerrar su día no
  se pueden editar.
- **Encabezado de Ventas**: junto al total ahora va el desglose —
  «💰 Recaudado hoy: $X · Efectivo $A · Transferencia $B» — de los
  mismos pagos del día (efectivo + transferencia = total), y se
  actualiza en vivo con cada registro/edición sin recargar.

**Probado en local** (base fresca sembrada + coordinador de prueba +
3 clientes en la cartera de Daniel): pagos del asesor y del
coordinador, movimientos manuales y un desembolso; Movimientos con el
nuevo orden y el cuadre idéntico; edición 165 → 200 con desglose
120/80 (saldo $1,450.00 exacto, bitácora «Editó un pago» ×2);
coordinador edita el suyo (100 → 150) y se le niega el del asesor (y
al revés); tope, monto $0 y desglose que no suma rechazados; editar
hasta liquidar ($0) y de vuelta revive el crédito sin término;
encabezado de Ventas con el desglose correcto ($515 = $270 + $245).

**Publicación**: commits `f1c5471` y `fd7753c` (51 archivos; el
segundo repitió el mismo árbol tras un corte de red en la primera
subida), SW a **v21**. Render tardó ~10 minutos en servir la versión
nueva (502 mientras desplegaba los dos commits en cola). Verificado
EN VIVO con la cuenta maestra, solo lectura: Ventas de Daniel muestra
«Recaudado hoy: $11,495.00 · Efectivo $9,845.00 · Transferencia
$1,650.00» y su Movimientos (caja del 07/12) agrupa los 48 pagos de
Arturo en una sola línea de $11,495 con los movimientos de la maestra
arriba; balance e ingresos cuadran ($14,495 = $11,495 + $3,000). No se
tocó ningún dato real.

## Fecha de desembolso elegible en «Nueva Venta» (2026-12-08)

Víctor pidió registrar ventas hechas días atrás sin que el crédito
nazca con la fecha de la caja abierta. El campo «Fecha de la venta» de
la Nueva Venta se renombró a **«Fecha de desembolso»**: viene
preseleccionado con el día de la caja abierta y la maestra puede
escoger un día anterior; el input trae `max` = día de la caja y el
servidor valida en `POST /cartera/:id/clientes` que la fecha sea real
y **nunca posterior al día de la caja abierta** (antes el campo ya
viajaba como `fecha_desembolso`, pero sin validación ni ese nombre).
El crédito nace con la fecha elegida y todo su calendario (primer
pago según tipo y día(s) de pago, vencimientos y atraso) se calcula
desde ahí — el resumen en vivo ya recalculaba el «Primer cobro» desde
la fecha elegida. El **egreso se queda en la caja abierta actual**: el
renglón de `disbursements` lleva `day_key` = día de la caja y
`fecha_desembolso` = la elegida; no se reabren cajas. Si la fecha
difiere, la bitácora lo asienta: «Agregó un cliente … — fecha de
desembolso: DD/MM/AAAA (registrada en la caja del DD/MM/AAAA)».

**Probado en local** (base fresca): Semanal en Luis con fecha de hace
7 días (desembolso 01/12, primer pago mié 02/12, saldo $4,560, 8 ×
$570) y Diario en Daniel de hace 8 días (30/11, primer pago 01/12,
$2,750, 25 × $110); en ambos el desembolso quedó con day_key del día
de la caja (08/12) y la bitácora con la nota; fecha futura rechazada
con su mensaje; venta normal de hoy sin cambios ni nota.
**Publicación**: commit `e048f78`, SW a **v22**; verificado EN VIVO
con la cuenta maestra (solo lectura): el formulario de Nueva Venta en
Daniel y Luis muestra «Fecha de desembolso» con valor y max del día
de la caja. Despliegue solo de código: sin tocar cajas, sesiones ni
datos.

## Segunda cuenta maestra: Gregorio (2026-12-08)

Víctor pidió un usuario para **Gregorio** que «pueda ver absolutamente
todo, así como yo». Se creó con el mecanismo propio de la app, el mismo
con que se creó a Arturo: desde la Administración ya desplegada, con la
sesión de la cuenta maestra, usando el selector de rol en «Maestra».

- **Cuenta creada en producción**: usuario **`gregorio`**, nombre
  «Gregorio», rol **`admin`** — el mismo rol de la cuenta `victor`, NO
  el de coordinador: ve y opera todo. Contraseña temporal
  `gregorio2026` (la del patrón; debe cambiarla al entrar, en
  «Mi contraseña»). Sin carteras asignadas: la maestra las ve todas
  sin asignación, igual que `victor`.
- **Sin cambios de código**: todas las guardias y vistas de la app ya
  distinguen por rol (`role === 'admin'`), no por una cuenta única, así
  que una segunda cuenta con rol `admin` funciona idéntica a la
  maestra en todo (panel, saldos, cajas, Administración, bitácora).
- **Verificado EN VIVO** iniciando sesión con la cuenta nueva, solo
  lectura (sin tocar datos ni cajas): el menú la presenta como
  «Gregorio · Cuenta maestra»; el panel «Resumen de carteras» muestra
  las **8 carteras con sus saldos completos** y los botones de
  «Cerrar caja» de la maestra; **Administración** responde y lista a
  `gregorio` entre las cuentas maestras; **Bitácora** y **Mora de la
  semana** abren completas. Las sesiones de verificación se cerraron
  al terminar.

## Editar venta y Eliminar venta desde la hoja + Editar movimiento (2026-12-08)

Víctor pidió corregir una venta sin pasar por toda la ficha del
cliente, y poder corregir sus movimientos manuales sin quitarlos y
volverlos a capturar. Todo solo para la cuenta maestra (rol `admin`),
con despliegue solo de código (commit `4164db1`, SW **v23**), sin
cerrar cajas, sin invalidar sesiones y sin tocar datos operativos.

- **«✏️ Editar venta»** — en la hoja del cliente (Ventas → ⋮ Más
  opciones), botón que abre DENTRO de la misma hoja un formulario
  compacto estilo «Nueva Venta», solo con los datos de la venta: monto
  otorgado, fecha de desembolso y —solo en las carteras con los tres
  tipos (Luis Nicida y Rafaela Ficachi)— tipo de crédito y día(s) de
  pago; en las demás carteras el tipo queda fijo como el actual. El
  resumen se recalcula EN VIVO al escribir (valor neto, interés, total
  a pagar, nº de pagos y cuota, primera cuota según tipo y fecha, y el
  saldo que resultaría). Ruta nueva `POST /cliente/:id/editar-venta`
  (solo admin): el crédito se recalcula desde el monto con el factor
  del tipo (si el tipo cambia, el factor preferencial guardado se
  descarta y manda el del tipo nuevo; si no cambia, se conserva el
  factor del crédito, incluido el 44% preferencial de Luis). Los pagos
  y condonaciones ya registrados SE CONSERVAN aplicados: saldo nuevo =
  total nuevo − pagado − condonado, y se RECHAZA la edición si el
  saldo quedaría negativo. La fecha no puede ser posterior al día en
  que se registró la venta (el `day_key` de su desembolso). El
  desembolso más reciente se actualiza con los mismos términos
  conservando su `day_key` (el egreso se queda en su caja). Si el saldo
  nuevo es $0 la venta queda terminada; si vuelve a tener saldo,
  revive. Bitácora: «Editó una venta» con monto y total anterior →
  nuevo. El guardado va por AJAX con la tarjeta refrescada en el
  lugar, como las demás acciones de la hoja.
- **«🗑️ Eliminar venta»** — junto a Editar venta en ⋮ Más opciones,
  con su confirmación clara (ruta nueva `POST
  /cliente/:id/eliminar-venta`, solo admin): borra el crédito con su
  desembolso, pagos y registros en cascada (las tablas ya traían
  `ON DELETE CASCADE`); la PERSONA queda registrada. Bitácora:
  «Eliminó una venta». Es independiente del «Eliminar cliente» de la
  ficha completa, que se queda como estaba. El envío es normal (no
  AJAX) a propósito: así la confirmación puede cancelar el borrado de
  verdad.
- **«✏️ Editar» un movimiento** — en Movimientos, junto a «Quitar»,
  solo en los movimientos MANUALES (ingresos, egresos y ajustes de la
  maestra) y solo con la caja abierta: despliega en el lugar el
  formulario con monto y descripción y guarda en el sitio (`POST
  /movimiento/:id/editar`, solo admin, mismas reglas de caja abierta
  que al quitar). El saldo de caja y el cuadre se recalculan exactos
  porque salen de la misma tabla. NO aplica a pagos (esos tienen
  «Editar pago») ni a desembolsos (se corrigen desde la venta).
  Bitácora: «Editó un movimiento» con descripción y monto anterior →
  nuevo.
- **Probado en local con base fresca** (41 verificaciones): venta
  Semanal $3,000 (total $4,560, 8 × $570) con un pago de $570 →
  editar a $4,000 deja saldo $5,510 (total $6,080 − $570), cuota $760;
  cambio de tipo a Diario → total $5,500, 25 × $220, saldo $4,930;
  monto que deja saldo negativo rechazado sin mover nada; en cartera
  de solo Diario el tipo no se puede cambiar aunque la petición lo
  traiga; fecha de desembolso movida hacia atrás sin tocar el
  `day_key`; movimiento manual $1,000 → $1,500 con el balance de la
  página exacto al centavo (Daniel $1,500.00; Luis −$4,430.00 =
  $570 − $4,000 − $1,000); eliminar venta conserva a la persona; el
  asesor recibe 403 en ambas rutas nuevas.
- **Verificado en vivo** con la sesión maestra, solo lectura: la hoja
  de Ventas de la cartera 1 trae «Editar venta», la vista del
  formulario y «Eliminar venta», y Movimientos trae «Editar» en un
  movimiento manual. El mismo cambio se hizo en Red Valor (SW v40).

## Bono por quincena, alertas de atraso a supervisión y blindaje sin conexión (2026-12-09)

Pedido de Víctor SOLO para Crecimiento Futuro (Red Valor no se tocó),
publicado con su autorización expresa y en **un solo commit**, porque
los asesores estaban en plena cobranza: sin invalidar sesiones, sin
cerrar cajas y sin tocar la sincronización existente.

- **Bono por crecimiento de clientes, por QUINCENA** (antes la vista
  de clientes era por semana). Quincenas: **1 al 15** y **16 al último
  día del mes**. El asesor gana el bono si su cartera crece **+4
  clientes netos** en la quincena (`META_BONO_QUINCENA` en stats.js).
  - **Foto de inicio**: tabla nueva `quincena_snapshots` (cartera +
    inicio de quincena, única). El conteo de inicio es el de activos
    al cierre del día anterior (misma fórmula histórica de los conteos
    semanales: `created_at <= día` y sin término o con término
    posterior). `ensureQuincenaSnapshots()` rellena hacia atrás desde
    el primer cliente registrado; como la función nació a media
    quincena (9-dic), la foto del 1-dic se reconstruyó exacta con esa
    fórmula, y si un día no hubiera forma de reconstruirla, el primer
    conteo tomado queda como inicio (`es_inicial`).
  - **Pantallas**: la ruta `/cartera/:id/semana` ahora es «🎯 Clientes
    por quincena» (el menú dice lo mismo): el asesor ve SU avance con
    la tarjeta llamativa; supervisión ve inicio/hoy/meta/estado de su
    cartera, nuevos y terminados de la quincena y el **historial de
    quincenas** (inicio, activos al cierre, crecimiento y si hubo
    bono). En **Resumen de carteras** hay apartado nuevo «🎯 Clientes
    por quincena — bono de crecimiento» con la tabla de las 8 carteras
    (conteos, sin saldos: también lo ven los coordinadores). En
    **Ventas**, cada asesor ve arriba su tarjeta «🎯 Tu bono de
    quincena» con barra de progreso: «Te faltan N clientes para tu
    bono 🎯», «Llevas −N clientes 📉» o «¡Bono alcanzado! 🎉», con
    inicio/hoy/meta y las fechas de la quincena. La maquinaria semanal
    (mora_semanal, comparativo de mora, flujo semanal) NO se tocó.
  - **Push a cada asesor con SU avance cada 3 días** dentro de la
    quincena (días 3, 6, 9, 12 de cada quincena y el **día de cierre**),
    en la revisión de la mañana (8:00–12:00) de `push.js`, idempotente
    por cartera y día (marca `bono-quincena-<cartera>-<día>` en
    `avisos_enviados`, solo si llegó a ≥1 celular). Textos: «Te faltan
    N clientes para tu bono (llevas X de META)», «📉 Llevas −N clientes
    esta quincena (…)», y al cierre con la meta cumplida «🎉
    ¡Alcanzaste tu bono de quincena!». Solo lo recibe el asesor de la
    cartera, nunca supervisión.
- **Alertas a coordinadores y maestra por atraso de 2 y 3 pagos**
  (tabla nueva `atraso_estado` por cliente). En la misma revisión de
  la mañana, con el corte de mora de CF (programados vencidos hasta
  **ayer**, con los festivos 16-sep y 16-nov-2026 fuera): cuando un
  cliente **llega** a 2 pagos de atraso se manda UNA push a los
  usuarios `admin` y `coordinador` («⚠️ Cliente con 2 pagos de atraso
  · <Cartera>» + cliente y asesor; abre la mora de la cartera), y otra
  al llegar a 3. **Una por nivel por episodio**: si el cliente paga y
  su atraso baja, el episodio se cierra (el nivel se re-arma solo) y
  si recae a 2/3 se vuelve a alertar. Los asesores NO reciben estas
  alertas. **Anti-avalancha**: la primera vez que la revisión ve a un
  cliente, su nivel actual queda como línea base SIN avisar — así el
  arranque no inundó a supervisión con los atrasos que ya existían;
  solo se avisa de cruces nuevos.
- **Service worker v24 — adiós a la pantalla gris de «no encontrado»**:
  la navegación ahora sirve la **copia guardada** también cuando el
  servidor responde con error HTTP (el 502 de Render mientras el
  servicio se reinicia tras un despliegue), no solo cuando la red
  rechaza; y si no hubiera ninguna copia, sirve una **pantalla propia
  de «Sin conexión»** de la app (logo y aviso de que lo guardado en el
  celular se envía solo), nunca la página de error del navegador.
- **Pagos sin conexión, completos de punta a punta**: se verificó el
  flujo entero (la hoja del cliente viaja dentro de la página de
  Ventas, así que abre sin red; el pago queda en la cola del celular
  marcado «⏳ Pago guardado en el celular» y se sincroniza solo con el
  `reg_id` anti-duplicados). Se cerró el hueco que faltaba: si el
  envío del pago o del adelanto recibía una **pantalla de error del
  servidor (5xx) o una respuesta ilegible** — justo lo que pasa si el
  servicio se reinicia a media captura — antes salía «Respuesta
  inesperada del servidor» y el registro se perdía; ahora cuenta como
  falta de conexión y **se guarda en el celular** igual que sin red.
- **Probado en local con base fresca** (37 verificaciones de lógica +
  14 de pantallas HTTP + 9 de navegador real con Chrome headless):
  el ejemplo de Víctor al pie de la letra (Mayra inicio 30 → meta 34;
  con 32 «te faltan 2»; con 28 «llevas −2»; con 34 «¡bono
  alcanzado!»); alertas en 2 y 3 pagos sin duplicar, con reinicio del
  episodio tras un pago y re-alerta al recaer; línea base silenciosa
  al arrancar; el push del bono llegó solo a la asesora y el de atraso
  solo a maestra y coordinador (receptor push local); con el servidor
  respondiendo 502 el navegador mostró la pantalla guardada de la app;
  el pago capturado sin conexión y el capturado contra el 502 quedaron
  en el celular y se sincronizaron **exactamente una vez** al volver
  el servicio.

## Corrección de la base de quincena con el comparativo oficial (2026-12-09)

Víctor revisó el panel «Clientes por quincena» y los inicios NO eran
los clientes que las carteras traían: la reconstrucción automática
(created_at/termino_day_key sobre la carga inicial) no reproduce los
movimientos de noviembre. Mandó la foto del **comparativo impreso
oficial de la empresa** («Comparativo de clientes por asesor, 15 nov
→ 1 dic 2026», total 411 → 389) y **esos son los números buenos**:

- **Foto de inicio de la quincena 1–15 dic = columna 1 DIC del
  reporte**: Jennifer 40, Daniel 50, Virginia 50, Nathanael 49,
  Mayra 32, Jorge 38, Luis 70, Rafaela 60 (metas: 44, 54, 54, 53,
  36, 42, 74, 64). En `stats.js`, `CORTES_OFICIALES_QUINCENA` +
  `aplicarCortesOficialesQuincena()` imponen esos valores en
  `quincena_snapshots` al revisar los cortes (idempotente; solo
  escribe si difiere). El panel, la tarjeta de Ventas y las **pushes
  del bono** leen de ahí, así que todo quedó con la base oficial.
  (La reconstrucción traía: 38, 42, 49, 47, 27, 36, 64, 59.)
- **Historial**: el periodo **15 nov → 1 dic** del mismo reporte se
  muestra como renglón «reporte oficial» en el historial de cada
  cartera (`HISTORIAL_OFICIAL_QUINCENA` en stats.js): 15-nov → 1-dic
  por cartera — Jennifer 41→40, Daniel 50→50, Virginia 51→50,
  Nathanael 51→49, Mayra 39→32, Jorge 43→38, Luis 67→70,
  Rafaela 69→60 — con su diferencia, como en el papel.
- El conteo de **«hoy» no se tocó**: sigue en vivo desde
  `clientesActivos` (termino_day_key IS NULL).
- SW v25. Probado en local con base temporal (13 verificaciones:
  corrección de la foto en tabla, metas, estados y el renglón
  oficial del historial) y verificado en vivo con sesión maestra.
- **Formato llamativo de la tarjeta del asesor** (misma pasada, a
  pedido de Víctor): la tarjeta «🎯 Tu bono de quincena» (Ventas y su
  vista de quincena) ahora trae el **crecimiento EN GRANDE con signo
  y color** (+N verde / −N rojo / 0 vino) y la línea de días y
  faltantes según la situación (`stats.situacionBono`, compartida con
  las pushes): general «Faltan X días para cerrar la quincena» +
  «te faltan Y clientes para tu bono»; bono «🎉 ¡Bono alcanzado!»;
  sobrado (crecimiento > 4) «Llevas +N — ¡vas sobrado!»; cierre
  cercano (≤3 días, en positivo o cerca) «Ya estás por terminar la
  quincena, ¡mantente!»; negativo «Llevas −N clientes» + «Te quedan
  X días para recuperarte». `avanceQuincena` ahora también devuelve
  `diasRestantes` y `situacion`. Las **pushes del bono** incluyen los
  días que faltan con la misma lógica («🎯 Faltan 3 días para cerrar
  la quincena: te faltan 2 clientes para tu bono (llevas X de META)»).
  SW v26.

## Corrección del crédito de Karina Ines Mijangos Aguirre (2026-12-09)

Orden directa de Víctor: en la cartera de **Jennifer Fonseca**, el
crédito de **Karina Ines Mijangos Aguirre** estaba capturado por
**$7,000 con cuota de $385**, pero el crédito real es de **$6,000 con
cuota de $330** (Diario 25 pagos: $6,000 × 1.375 = $8,250 =
25 × $330). Como 4 de sus 5 pagos ya quedaron en cajas cerradas, las
rutas de la app no podían corregirlos; la corrección se aplicó con un
bloque único y guardado al final de `src/db.js` (marca
`fix_karina_mijangos_20261209` en config): corre una sola vez al
arrancar y SOLO si el estado coincide exacto con el verificado en
producción (monto $7,000, cuota $385, saldo $7,700, pagos
#3595/#3952/#4248/#4456/#4708 de $385 en efectivo, sin
condonaciones). En una sola transacción: pagos de $385 → $330 con su
cadena de saldo/cuotas de antes recalculada, monto $6,000, total
$8,250, cuota $330, **saldo final exacto $6,600** (restan 20 pagos),
desembolso corregido y rastro en bitácora («Corrigió un crédito»).
El pago de hoy (#4708) también bajó a $330, así que el recaudado de
hoy de Jennifer bajó $55 ($11,170 → $11,115, todo en efectivo).
Probado en local con base sintética que replica el estado de
producción: aplica exacto, es idempotente y no toca nada si el
estado difiere. (Los pagos del 3–7 dic traen efectivo_cents en NULL
porque son de antes del desglose efectivo/transferencia; la guarda
los acepta por su metodo='efectivo' y la corrección les llena el
desglose en $330 efectivo.) SW v28.

## Corrección del pago del 08/12 de Carlos Ricardo Sanchez Ledesma (2026-12-10)

Orden directa de Víctor: en la cartera de **Jorge Borvonio**, el
crédito de **Carlos Ricardo Sanchez Ledesma** (Diario, 25 pagos) se
capturó por **$4,000** y ya se corrigió por pantalla a **$3,000,
total $4,125, cuota $165**; el pago del 09/12 (#4757) ya quedó en
$165, pero el pago del **08/12 (#4514) quedó en $220** y la pantalla
no lo deja editar porque su caja ya cerró. La corrección se aplicó
con un bloque único y guardado al final de `src/db.js` (marca
`fix_carlos_ricardo_20261210` en config): corre una sola vez al
arrancar y SOLO si el estado coincide exacto con el verificado en
producción (nombre exacto, cartera 6, monto $3,000, cuota $165,
saldo $3,740 (guardado como 22.67 pagos restantes, porque la app guarda saldo ÷ cuota con dos decimales), pagos #4514 del 08/12 de $220 en
efectivo y #4757 del 09/12 de $165 en efectivo — verificados POR ID,
no por «todos los pagos del cliente», porque el cliente tiene otro
crédito anterior ya terminado, desembolso 02/11/2026, cuyos pagos
comparten client_id y NO se tocan —, desembolso más reciente $3,000
/ $4,125 / $165, sin condonaciones). En una sola transacción: pago
#4514 de $220 → $165 (con su saldo/cuotas de antes: $4,125 y 25
pagos) y el saldo de antes del pago #4757 de $3,905 → $3,960 (para
que un futuro «Quitar pago» revierta exacto), **saldo final exacto
$3,795** (restan 23 pagos); monto, total, cuota y desembolso ya
estaban bien y NO se reescribieron. El recaudado del 08/12 de Jorge
Borvonio baja $55 ($220 → $165, todo en efectivo). Quedó rastro en
bitácora («Corrigió un crédito», por Víctor). Probado en local con
base sintética que replica el estado de producción (incluido el
crédito anterior terminado): aplica exacto, es idempotente y no toca
nada si el estado difiere. Cambio solo de servidor: sin subida de
SW (el reinicio del servicio aplica el fix).

## Resumen por hora a las cuentas maestras (2026-12-10)
Orden de Víctor: el aviso individual por cada pago le sonaba el teléfono
a cada rato. Los avisos de pago y de adelanto a las cuentas maestras ya
NO salen en el momento: `avisarPago`, `avisarPagosSincronizados`,
`avisarAdelanto` y `avisarAdelantosSincronizados` (src/push.js) solo
guardan un evento en la tabla `digest_eventos`, y `revisarDigestHorario`
(corre en la revisión de cada 10 minutos) manda, al cerrar cada hora de
Chihuahua, UN aviso por cartera y por cuenta maestra: «Resumen de la
hora — {cartera}: N pagos por $X · M adelantos en la última hora». Una
cuenta maestra no recibe lo que ella misma registró. Los eventos se
marcan enviados solo si el aviso llegó a un celular o la cartera no
tenía audiencia. El aviso de cierre de día sigue saliendo en el
momento. Solo Crecimiento Futuro; Red Valor no se tocó.

## Corrección: pago del 07/12 eliminado de Elizabeth Galmich Llano (2026-12-10)

Orden directa de Víctor: en la cartera de **Daniel Ficachi**, a
**Elizabeth Galmich Llano** (cliente 431, Diario de $3,000: total
$4,125, 25 pagos de $165) se le dio el crédito el **07/12/2026** y
sus pagos le tocaban **a partir del 08/12**, pero quedó registrado
un pago el mismo día del desembolso (**#4173, 07/12, $165 en
efectivo, registrado por Arturo**) que no debió existir. La
corrección se aplicó con un bloque único y guardado al final de
`src/db.js` (marca `fix_elizabeth_galmich_20261210` en config):
corre una sola vez al arrancar y SOLO si el estado coincide exacto
con el verificado en producción antes de desplegar (cliente 431,
cartera 2, monto $3,000, cuota $165, saldo $3,465, 21 pagos
restantes, desembolso 07/12/2026, exactamente 4 pagos
#4173/#4334/#4594/#4852 de $165 en efectivo con su cadena de saldo
de antes $4,125/$3,960/$3,795/$3,630 y cuotas de antes 25/24/23/22,
el #4173 registrado por Arturo, desembolso $3,000/$4,125/$165 del
07/12, sin condonaciones). En una sola transacción: se **elimina el
pago #4173** y se recorre la cadena de saldo/cuotas de antes de los
pagos posteriores (#4334 → $4,125/25, #4594 → $3,960/24, #4852 →
$3,795/23; sus montos NO se tocan), con **saldo final exacto
$3,630** (restan 22 pagos) y el primer pago válido en el del 08/12.
El recaudado del 07/12 de Daniel baja $165 solo, porque las vistas
lo calculan de los pagos y el Corte de ese día sigue cuadrando con
los registros corregidos. No se pudo quitar por pantalla porque la
caja del 07/12 ya cerró. Quedó rastro en bitácora («Quitó un pago»,
por Víctor). Probado en local con base sintética que replica el
estado de producción: aplica exacto, es idempotente y no toca nada
si el estado difiere. Desplegado en un solo commit (`a2c9e34`) con
SW v29, sin cerrar cajas ni sesiones; verificado en vivo en su
estado de cuenta (saldo $3,630, pagado $495, restan 22, sin el pago
del 07/12) y en la bitácora.

## Festivos de fin de año: 25-dic-2026 y 01-ene-2027 sin cobro (decisión de Víctor, 2026-12-13)

Víctor decidió (domingo 2026-12-13) que el **viernes 25 de diciembre de
2026** y el **viernes 1 de enero de 2027 NO se cobra** en Crecimiento
Futuro: esos dos días quedan excluidos del cálculo de mora y de las
alertas, igual que el 16-sep y el 16-nov-2026. El 24 y el 31 de
diciembre NO se excluyeron (Víctor eligió solo el 25 y el 1): esos
jueves se cobra normal.

Al ir a aplicarlo se verificó que **ambas fechas ya estaban cargadas**
en el conjunto `FESTIVOS` de `src/util.js` (junto a `2026-09-16` y
`2026-11-16`) y **ya estaban en producción** (el `util.js` del repo
`main`, del que despliega Render, las trae; el servicio en vivo sirve
SW v29). Por eso **no hizo falta ningún despliegue nuevo**: no se tocó
ninguna caja, ninguna sesión ni ningún dato de clientes.

El mecanismo es único y cubre todo: `FESTIVOS` → `esFestivo` →
`tocaPagar` → `pagosProgramados` → `atrasoPagos`, y de ahí salen la
mora de las vistas y de «Clientes en mora», los snapshots de
`mora_semanal` y la alerta de +3 puntos (`src/stats.js`), y las
alertas de atraso de 2 y 3 pagos a coordinadores (`src/push.js`). Aplica
a los tres tipos (Diario, Semanal y 2x15): si el día de pago programado
de un cliente cae en 25-dic o 1-ene, ese pago no corre como vencido; el
crédito conserva su mismo número de pagos, solo se corre el calendario.

**Pruebas en local (2026-12-13, 25 verificaciones, todas OK)** contra
`src/util.js`: Diario con desembolso lun 21-dic-2026 y sin pagos: al
corte del dom 27-dic lleva 3 pagos programados con la exclusión (22, 23
y 24) contra 4 sin ella (el 25 contaría como vencido extra el lunes
28); Semanal con día de pago viernes y desembolso vie 18-dic-2026: su
primer pago se corre al vie 08-ene-2027 y al 07-ene lleva 0 programados
contra 2 sin la exclusión; el 16-sep y el 16-nov-2026 siguen excluidos
igual que antes; `esFestivo('2026-12-24')` y `esFestivo('2026-12-31')`
dan falso. Verificado en vivo el mismo día: el servicio responde
(302 a login) y sirve el SW v29.

## Editar pago con UN SOLO menú (el de Registrar pago) y sin editar información del cliente en la hoja (2026-12-16)

Pedido de Víctor: «necesito que el apartado de editar venta sea mucho
más sencillo ya que abre uno donde editas el pago y de ahí te abre de
nuevo el menú normal de agregar pago y esos dos se suman, solo que te
aparezca el segundo menú. Y que se quite el apartado de editar la
información de cliente en el apartado de venta.»

- **Qué eran los dos menús:** (1) el formulario en línea de «Editar
  pago» del grupo «Pago de hoy:» de la hoja (tres campos — monto
  total, efectivo, transferencia — que debían sumar entre sí), y
  (2) la pantalla normal de «Registrar pago». La suma que veía Víctor
  sale del registro único del día: cualquier captura nueva en el menú
  normal se FUSIONA al pago de hoy, así que corregir en el primer
  menú y capturar después en el segundo dejaba el total sumado en vez
  del monto corregido.
- **El cambio — un solo menú:** el botón «✏️ Editar pago» abre ahora
  una pantalla propia (`sheet-view-editarpago`) que es EL MISMO menú
  de «Registrar pago» (resumen del crédito, tipo de pago, «Pago total
  de la deuda», stepper de «Adelantar cuotas», valor, fecha,
  descripción y nota de GPS), precargado con los datos del pago de
  hoy. El formulario (clase `editarpago-form`, SIN la clase `pay-form`
  a propósito) envía a la ruta de siempre `POST /pago/:id/editar`,
  que REEMPLAZA: el saldo y las cuotas se recalculan exactos desde
  `saldo_antes_cents`, el Corte y lo recaudado salen por diferencia y
  queda en bitácora «Editó un pago». Ya no existe el formulario de
  tres campos (`.editar-pago-form` / `.ep-grid` fuera del servidor,
  del `app.js` y del CSS).
- **La ruta acepta el tipo del menú:** como el menú normal trae solo
  `metodo` (efectivo o transferencia), la ruta ahora deriva el
  desglose de ahí (el monto completo va a ese tipo) y sigue aceptando
  el desglose explícito anterior si llega; también corrige la
  `descripcion` si el campo viene. Si el pago de hoy traía desglose
  mixto (capturas fusionadas de ambos métodos), el tipo arranca en el
  método del registro y al guardar el monto queda completo en el tipo
  elegido, como en un pago nuevo. El registro conserva su hora, su
  GPS y su autor, como siempre.
- **Detalles del menú de edición:** su «saldo» para el stepper y el
  «Pago total» es el saldo de ANTES del pago (el actual más este
  pago), que es el tope que la ruta acepta; y un monto que no es
  múltiplo exacto de la cuota (un pago parcial o fusionado) NO se
  sobrescribe al abrir el menú — el stepper se pinta sin tocar el
  valor y solo actúa si el asesor lo mueve o escribe a mano. El menú
  trae la nota «Este valor reemplaza el pago de hoy…» junto al valor.
  Su envío es solo en línea (como el «Editar pago» anterior): el
  formulario jamás entra a la cola sin conexión de pagos nuevos, que
  es la que sumaría.
- **Fuera la información del cliente de la hoja:** el enlace «✏️
  Editar» a la ficha completa (`/cliente/:id/editar`) salió de la
  vista de opciones de la hoja del cliente en Ventas. La ficha sigue
  existiendo y se llega desde Clientes/Directorio, como siempre; la
  ruta no se tocó.
- **Reglas intactas:** solo con la caja del día del pago abierta,
  solo si es el último movimiento de dinero del cliente en el día,
  monto > $0 y ≤ saldo actual + monto del pago, y solo quien lo
  registró o la cuenta maestra (el coordinador, solo los suyos; el
  guardia de POST del coordinador ya admitía la ruta). «Editar
  venta», «Eliminar venta», «Quitar pago» y el registro normal de
  pagos (con su fusión) no cambiaron.
- **Probado en local** (base fresca sembrada + importadores, caja de
  Daniel abierta): 27 verificaciones HTTP — editar con monto+método
  deja UN SOLO registro con el monto nuevo (cuota $330 → $380: saldo
  ajustado exacto a la diferencia, desglose completo en
  transferencia, descripción corregida, bitácora «Editó un pago»),
  editar a la baja también reemplaza exacto, el desglose explícito
  anterior sigue entrando, el tope se rechaza, un pago nuevo después
  de editar sigue fusionando en el mismo registro (flujo intacto) y
  la hoja ya no trae ni el formulario viejo ni el enlace «✏️
  Editar» — y 19 de interfaz con jsdom (página y `app.js` reales):
  la hoja abre en opciones, «Editar pago» muestra SOLO el menú de
  pago con el encabezado «Editar pago», el valor parcial fusionado
  ($430) no se sobrescribe al abrir, el stepper sube/baja cuotas
  como en el menú normal y el envío va únicamente a
  `/pago/:id/editar` (ninguno a la ruta de pago nuevo). Regresión:
  Resumen, Corte, Movimientos, estado de cuenta, Bitácora y Mora de
  la semana responden 200 y el asesor no ve el «Editar pago» de un
  pago ajeno. SW a **v30**.
- **Publicación**: commit `72d3848fcd5449ced41658385e345cbf252694d4`
  (51 archivos), SW a **v30**; verificado EN VIVO con la cuenta
  maestra, solo lectura: el servicio sirve el SW v30 y el `app.js`
  nuevo, las 8 carteras cargan (una con pagos editables hoy ya trae
  la vista nueva en su hoja) y ninguna hoja trae ya el enlace «✏️
  Editar» ni el formulario viejo. Despliegue solo de código: sin
  tocar cajas, sesiones ni datos.

## Cobranza de Jorge pasada del 16/12 al 15/12 (corrección única, 2026-12-16)

La lista de cobro que Víctor mandó de la cartera de **Jorge Borvonio**
era la cobranza del **martes 2026-12-15**, pero se capturó en la caja
abierta del **miércoles 2026-12-16** (Jorge registró 10 pagos temprano
y Víctor los otros 23 desde su cuenta, guiado por la lista). Víctor
ordenó pasarla a ayer, **incluido el egreso manual «corte» de
$8,250**, y dejar la caja de hoy sin pagos porque hoy también abonan
los clientes. Como los pagos ya quedaron en una caja que además se
cerró y reabrió el mismo día (el Corte es por día, no por instancia
de caja), la corrección va como bloque único protegido al final de
`src/db.js` (`fix_cobranza_jorge_20261216`), con el patrón de siempre:

- **Qué mueve** (cartera 6, `day_key` 2026-12-16 → 2026-12-15, solo
  cambia el día; montos, horas, autores, GPS y saldos de clientes
  intactos): los **33 pagos** del día (total **$8,250.00**), los **5
  «No dio pago»** (`sin_pago`), el **adelanto** de Karla Mariana
  Gonzalez Bautista y el **egreso manual «corte» de $8,250.00**.
- **Qué NO mueve**: los desembolsos de las renovaciones de Carlos
  Andres ($5,000) y Feliciana ($4,000), el ingreso manual «ds del
  dia» (+$9,000) y las condonaciones ($550 y $880), que sí son del
  16/12. Resultado: caja del 16/12 con **recaudado $0 y saldo $0**
  (ingresos $9,000 = egresos $9,000) y caja del 15/12 con el
  recaudado sumando $8,250 y **su saldo sin cambio neto** (+$8,250
  de pagos, −$8,250 del «corte»).
- **Guarda exacta** (si algo difiere, aborta sin tocar nada): los 33
  pagos por nombre y monto contra la lista verificada en vivo (con
  emparejamiento insensible a acentos y la grafía «Duare» de Maria
  Candelaria), los 5 «No dio pago» por nombre, el adelanto de Karla,
  exactamente 2 movimientos manuales en el día (el «corte» y el «ds
  del dia»), 2 desembolsos por $9,000 y 2 condonaciones por $1,430
  como contexto, la caja del 15/12 existente y cerrada, y **ningún
  cliente de esos pagos con un pago ya registrado el 15/12** (en CF
  dos pagos del mismo día se fusionan en las vistas: se duplicaría
  el cobro). Deja su rastro en bitácora («Corrigió la fecha de la
  cobranza») y su marca de idempotencia en config.
- **Probado en local** con bases sintéticas que reproducen el estado
  verificado: el camino feliz mueve los 40 registros y deja ambos
  días cuadrados (15: saldo sin cambio; 16: recaudado $0, saldo $0),
  correr dos veces no duplica, y la guarda aborta sin tocar nada si
  falta un pago o si un cliente ya trae pago el 15/12. La app
  completa arranca con el bloque (login 200). SW a **v31**.

## Cobranza de Jorge 16/12 → 15/12: la v1 no aplicó y la v2 la corrige (2026-12-16)

La corrección de la sección anterior (`fix_cobranza_jorge_20261216`,
commit `639dee9`, SW v31) **NO se aplicó en producción**: la
verificación en vivo de las 11:00 mostró el Corte del 16/12 intacto
(33 pagos, $8,250) y el del 15/12 en $0. Diagnóstico con evidencia:

- **La única guarda que falló fue la de la caja del 15/12.** La v1
  pedía una fila en `cajas` de la cartera 6 con `day_key`
  2026-12-15, cerrada. Esa caja **nunca existió**: las filas de
  `cajas` solo nacen del botón «Abrir caja» de la maestra (único
  `INSERT INTO cajas`, en `src/app.js`) y la del 15/12 de Jorge jamás
  se abrió — justo por eso su cobranza del 15 se capturó el 16 en la
  caja del 16. En vivo, el Corte del 15/12 encabeza «Apertura: sin
  registro · Cierre: sin cierre», que según `aperturaDelDia()` /
  `cierreDelDia()` (`src/stats.js`) solo ocurre sin fila en `cajas`
  ni en `day_closes` para ese día. Las pruebas locales de la v1
  pasaron porque la base sintética SÍ incluía la caja cerrada del 15:
  la suposición no se cumplía en producción. Reproduciendo el estado
  real en local, el propio veredicto de la v1 imprime todas sus
  guardas en verdadero **excepto `caja15Ok: false`**.
- **La caja no hace falta para el dinero**: todas las cifras del
  Corte se calculan en `src/stats.js` filtrando pagos, «No dio
  pago», desembolsos, condonaciones y movimientos por `day_key`; la
  tabla `cajas` solo define el día de trabajo (su única caja abierta)
  y aporta apertura/cierre al encabezado. Adscribir por `day_key`
  basta y no se inventa ninguna apertura.

**La v2** (`fix_cobranza_jorge_20261216_v2`, al final de
`src/db.js`, tras la v1) mueve exactamente lo mismo con **las
guardas de dinero idénticas** (lista de 33 pagos por cliente y monto
= $825,000 centavos, nadie con pago ya el 15/12, los 5 «No dio pago»,
el adelanto de Karla, los 2 movimientos manuales exactos y el
contexto de desembolsos/condonaciones) y sustituye solo la guarda de
la caja del 15 por la del día destino: **el 15/12 no puede ser un día
vivo** (ninguna caja abierta con ese `day_key`) y la caja abierta de
la cartera debe ser la del 16/12. Novedad: **el veredicto queda
siempre en la bitácora de la cartera 6** — «Aplicó la corrección de
fecha de la cobranza» o «No aplicó la corrección de fecha de la
cobranza» con el motivo — asentado en la misma transacción que la
marca de idempotencia, una sola vez, sin depender de los logs del
servidor. Si la cobranza ya estaba en el 15/12 (la aplicó la v1 en un
arranque previo), lo asienta como aplicado sin mover nada; al
aplicar, la v2 también deja puesta la marca de la v1 para que esta
no vuelva a evaluarse.

**Probado en local** con bases sintéticas por escenario: (A) sin
caja del 15 — el caso real — aplica y deja el 15 con 33 pagos
($825,000), 5 «No dio pago», 1 adelanto y el «corte», y el 16 solo
con el «ds del dia»; segundo arranque sin cambios ni veredicto
duplicado. (B) con caja del 15 cerrada: aplica la v1 y la v2 asienta
«ya estaba». (C) un monto alterado (suma $8,090): aborta sin tocar
nada, con el motivo en bitácora. (D) un cliente con pago ya el 15:
aborta por choque. (E) caja del 15 abierta: aborta por día destino
vivo. La app completa arranca con el bloque (login 200). SW a
**v32**. La confirmación final en vivo (Corte del 15 con la cobranza
y el veredicto en la bitácora de la cartera 6, día 16/12) la hace
Víctor/Muse desde el navegador tras el despliegue.

## Dos pagos del 15/12 de Daniel corregidos al alza (2026-12-16)

Víctor ordenó modificar el pago de AYER (2026-12-15) de dos clientas
de la cartera de **Daniel Ficachi** (cartera 2), capturados por menos
de lo que pagaron en realidad; por pantalla ya no se podía porque
«Editar pago» solo trabaja sobre el día de la caja abierta:

- **Reyna Ventura Martinez (cliente 100)**: pago #5669 del 15/12,
  $440 en efectivo (registrado por daniel a las 17:19) → **$880**;
  saldo $4,440 → **$4,000**.
- **Olga Lidia Escandón Miguel (cliente 88)**: pago #5642 del 15/12,
  $220 en efectivo (registrado por daniel a las 16:22) → **$260**;
  saldo $920 → **$880**.

Bloque único protegido `fix_pagos_daniel_20261216` al final de
`src/db.js`, con el patrón de siempre y el veredicto **siempre en la
bitácora de la cartera 2** (como la v2 del fix de Jorge): reproduce
exacto la mecánica de `POST /pago/:id/editar` — cambia el monto del
registro único del día y recalcula el saldo desde el
`saldo_antes_cents` del pago (Reyna $4,880 − $880 = $4,000; Olga
$1,140 − $260 = $880), con sus cuotas recalculadas de la misma
fórmula — conservando hora, autor (daniel), método (efectivo),
descripción y GPS. Guardas exactas contra el estado verificado en
vivo: cliente, cartera, folio, monto, desglose en efectivo, autor,
saldo de antes y saldo actual de cada una, y que ninguna tenga pago
hoy 16/12, ni un pago posterior, ni una condonación encima del pago
del 15; si algo difiere, aborta sin tocar dinero y asienta el motivo.
Al aplicar deja por cada clienta su entrada «Editó un pago» (monto
anterior → nuevo, atribuida a la corrección por instrucción de
Víctor) y el veredicto general «Aplicó la corrección de pagos de
Daniel». El recaudado del Corte del 15/12 de Daniel sube **$480**
entre los dos pagos.

**Probado en local** con bases sintéticas que reproducen el estado
verificado: (a) camino feliz — pagos en $880/$260, saldos $4,000 y
$880, recaudado del 15/12 de $660 a $1,140 (+$480), bitácora y marca
asentadas; (b) monto de Olga alterado ($230): aborta sin tocar nada
(ni siquiera el pago de Reyna, que sí coincidía) y el motivo queda
en bitácora; (c) segundo arranque sin cambios ni entradas
duplicadas (idempotente). La app completa arranca con el bloque
(login 200). SW a **v33**. La confirmación final en vivo (Corte del
15/12 de Daniel con el recaudado +$480, saldos de ambas clientas y
el veredicto en la bitácora de la cartera 2) la hace Víctor/Muse
desde el navegador tras el despliegue.

## El desembolso ya no cuenta como movimiento en el estado de cuenta (2026-12-16)

Instrucción de Víctor: en el «Historial» del estado de cuenta del
cliente, el contador de movimientos sumaba también el desembolso
(«marca 20 movimientos pero son 19 pagos»). Ahora **solo cuentan como
movimientos los pagos, los «No dio pago» y los adelantos**; el
desembolso se sigue mostrando en la línea de tiempo como la apertura
del crédito, pero fuera del conteo, y la condonación tampoco cuenta
(es una baja de deuda, no un movimiento de cobranza; también se sigue
mostrando).

- **Dónde estaba:** el contador era `eventos.length` en la ruta
  `GET /cliente/:id/estado` (`src/app.js`, el `<span class="hist-count">`
  junto al título «Historial»); la lista `eventos` mezcla pagos,
  «No dio pago», desembolsos, condonaciones y adelantos. Quedó una
  cuenta explícita `numMovimientos` que filtra solo los tipos
  `pago`/`nopago`/`adelanto`. Los renglones NO llevan numeración
  secuencial (el «#» de cada pago es su folio/id, no un correlativo),
  así que no hubo nada que renumerar.
- **El PDF del estado ya era consistente:** su historial es solo de
  «pagos y no pagos» (con condonaciones y adelantos como eventos) y
  los desembolsos van en su propia sección «Desembolsos», sin ningún
  contador total de movimientos; el texto para WhatsApp tampoco trae
  ese total. Nada que unificar ahí.
- **Ningún dato ni otro cálculo cambió:** saldos, atraso, progreso y
  pagado/restan salen de las mismas consultas de siempre; esto es
  solo el número del contador.
- **Probado en local** (base sintética, servidor de prueba): cliente
  con desembolso + 19 pagos + 2 «No dio pago» + 1 adelanto → el
  contador marca **22** (antes 23) y la línea de tiempo sigue
  mostrando sus 23 renglones; cliente con desembolso + 5 pagos →
  **5** (antes 6); cliente recién desembolsado sin pagos → **0**
  (antes 1), con su renglón de desembolso visible y sin el texto
  «Sin movimientos». El PDF del estado se sigue generando (200).
  SW a **v34**.

## Fuera el bloque «Ya terminaron» del final de Ventas (2026-12-17)

Pedido de Víctor: en Ventas, hasta abajo de todo, aparecía el apartado
de los clientes que **ya terminaron** («Ya terminaron») y «ya está de
más ahí», porque los créditos cerrados ya tienen su propio apartado
**«✅ Terminados» en las Opciones de la cartera**
(`/cartera/:id/terminados`, publicado hoy con el SW v35).

- **Qué se quitó:** el bloque inferior completo de Ventas — el
  `<div id="terminados-wrap">` al final de la página de la cartera y
  la función `terminadosHtmlDe` que lo pintaba (`src/app.js`) — y su
  gemelo en la actualización en vivo: el endpoint
  `GET /cartera/:id/estado` ya no manda `terminadosHtml` y
  `public/app.js` ya no lo repinta (el renglón del navegador quedó
  retirado; su guarda toleraba la ausencia de todos modos).
- **Lo que NO se tocó:** los terminados de HOY siguen en la lista
  principal de Ventas mientras el día está abierto — el que liquidó
  con su sello «✅ Venta saldada» en «Pagaron» y el condonado con su
  «Venta condonada», cada uno con su «Quitar pago» / «Quitar
  condonación» en la hoja (`vistaCartera` no cambió: la lista sigue
  siendo activos + condonadosHoy + saldadosHoy) —; al cerrar el día
  salen de Ventas y quedan solo en «✅ Terminados», como siempre. El
  Corte del día y el Resumen del día conservan su sección
  «Terminaron de pagar hoy» intacta. Ningún dato ni contador cambió.
- **Probado en local** (mismo escenario HTTP contra el código anterior
  y el nuevo, bases sintéticas sembradas: cartera de Jennifer con caja
  abierta, una clienta que liquida hoy, una condonada hoy, una con
  pago parcial y una que terminó ayer): antes Ventas traía el bloque
  «Ya terminaron» con la terminada de ayer; después **ya no aparece**
  (ni el título, ni el contenedor, y la terminada de ayer ya no se
  menciona en Ventas) y el endpoint en vivo ya no trae
  `terminadosHtml`. Las tarjetas de la saldada y la condonada salen
  **idénticas** (mismo estado, sellos y botones) y los contadores de
  los chips cuadran **exactos** antes y después (Pagaron 2,
  Condonaciones 1, Nuevos 3, resto en 0); el «Quitar pago» de la
  saldada funciona igual (vuelve a «sin registrar» con su saldo de
  $1,375 restaurado y los chips se mueven igual que antes:
  Pagaron 1, Sin registrar 1). El Corte del día sigue mostrando su
  sección «Terminaron de pagar hoy» con ambas clientas. SW a **v36**.

## Tarjeta de Ventas: la cuota junto a lo que pagó (2026-12-17)

Pedido de Víctor: en Ventas, que la **cuota del cliente aparezca al
lado de lo que dio en los pagos**, para detectar de un vistazo si dio
completo o dio de menos. El sello de la tarjeta de los que ya pagaron
hoy decía solo «✓ Pago: $X»; ahora dice **«✓ Pago: $275 · Cuota:
$330»** — la cuota va SIEMPRE junto al pago, aunque sean iguales,
para que el formato sea uniforme. Es solo presentación (un renglón en
`clienteCardHtml`, `src/app.js`: el monto sale del mismo registro
único del día y la cuota de `c.cuota_cents`): no cambia montos,
saldos, contadores ni ningún cálculo. La cuota junto al pago en el
Corte y el Resumen (SW v35) no se tocó. SW a **v37**.

**Probado en local** (base temporal sembrada, caja de Jennifer
abierta hoy 2026-12-17, verificación HTTP real contra Ventas con la
cuenta maestra): una clienta Diario de cuota $330 que pagó su cuota
completa muestra «✓ Pago: $330.00 · Cuota: $330.00» y otra que pagó
$275 muestra «✓ Pago: $275.00 · Cuota: $330.00»; exactamente 2 sellos
con el formato nuevo y 0 con el viejo en la página.

## Sin «Salir» arriba y selector de cartera dentro de Movimientos (2026-12-17)

Dos pedidos de Víctor de la misma tarde, en un solo despliegue:

1. **Fuera el «Salir» de la parte de arriba.** Los asesores le daban
   sin querer a la píldora «🚪 Salir (nombre)» de la barra superior
   (`layout` en `src/app.js`) y se salían de su sesión. Se quitó ese
   formulario completo de la `topnav` (y su regla CSS muerta
   `.topnav .nav-pill.salir` en `public/style.css`). El ÚNICO
   «Salir» que queda en toda la app es el del **menú lateral**, hasta
   abajo (`drawerHtml`, formulario POST a `/logout` con su botón
   `.drawer-linkbtn`), que no se tocó: sigue cerrando la sesión igual.
2. **Selector de cartera DENTRO de Movimientos.** La cuenta maestra
   cuadra cartera por cartera y para cambiar tenía que salirse del
   apartado. La vista de Movimientos (`GET /cartera/:id/movimientos`)
   ahora trae arriba la misma barra del detalle del Resumen
   (`.rc-topbar`: «← Volver a la cartera» a la izquierda y el selector
   a la derecha) con el nuevo helper `selectorMovimientosHtml`: el
   mismo patrón de Ventas/Resumen (clases `cartera-switch` y el mismo
   script en línea, por la caché del service worker), con enlaces a
   `/cartera/<id>/movimientos` **sin `?day=`**, así que `diaVista`
   cae en el día de trabajo de la cartera elegida (su caja abierta) y
   el usuario se queda en Movimientos, con los movimientos y el
   cuadre de esa cartera. Solo se pinta cuando el usuario ve más de
   una cartera (maestra y coordinadores, vía
   `auth.accessiblePortfolios`); el asesor no lo ve.

**Probado en local** (base temporal sembrada, servidor de prueba,
batería HTTP de 19 verificaciones, todas ✔): con la maestra y con
una asesora, ninguna pantalla trae «Salir» en la barra superior y el
del menú lateral sigue presente y cierra la sesión (tras usarlo, la
app redirige a login); Movimientos de la cartera 1 trae el selector
con enlaces a los Movimientos de las 8 carteras y la actual marcada;
siguiendo el enlace se queda en Movimientos de la cartera elegida
(Daniel) con su balance; abriendo la caja de Daniel y capturando un
movimiento manual de $1,500, su Movimientos muestra el movimiento y
el balance en **$1,500.00**, y ese movimiento NO aparece en los
Movimientos de la cartera 1; la asesora entra a sus Movimientos sin
selector. Revisión de paso: Ventas y el detalle del Resumen
conservan intactos sus propios selectores y ninguna página (Corte,
Bitácora, Administración) trae el «Salir» superior. SW a **v38**.

## La cuota NO va en Ventas: va en el Resumen y el Corte (y el texto del Resumen la gana) (2026-12-17)

Corrección de Víctor el mismo día del SW v37: «nooo, en el apartado de
ventas estaba bien. Es en el apartado del resumen y corte del día; el
apartado de ventas déjalo como estaba».

- **Ventas revertida:** el sello de la tarjeta de los que ya pagaron
  vuelve a ser solo **«✓ Pago: $X»** (`clienteCardHtml` en
  `src/app.js`); se retira el «· Cuota: $Y» agregado en la v37.
  Ningún otro comportamiento de Ventas cambia.
- **Dónde SÍ estaba ya la cuota (verificado con evidencia en local,
  base sintética con caja abierta y dos pagos —uno parcial de $275
  con cuota $330 y uno completo de $220—, contra el código de la
  v38):** la página del **Corte** la trae en el detalle de cada pago
  («Cuota $330.00 · Efectivo · 5:43 p.m.», vía `pagoDetalleHtml`); la
  página del **Resumen** la trae igual (mismo renglón, vía
  `secPagoRow`); el **PDF del Corte** la trae junto al nombre
  («Nombre · Cuota $330.00» con el monto a la derecha, `cortePDF` en
  `src/pdf.js`) y el **PDF del Resumen** también (`resumenPDF`). La
  ÚNICA superficie sin la cuota era el **texto del Resumen para
  WhatsApp** (`resumenTexto` en `src/app.js`): sus renglones de «YA
  PAGARON» iban «- Nombre: $275.00», sin cuota.
- **El texto del Resumen la gana:** cada pago del texto ahora va
  «- Nombre: $275.00 (cuota $330.00)».
- **Probado en local** (misma base y mismos pagos, ya con el cambio):
  (a) Ventas muestra «✓ Pago: $275.00» sin cuota y la saldada con su
  sello de siempre; (b) el Corte en página muestra «Cuota $…» en el
  detalle de cada pago; (c) el Resumen en página igual; (d) los PDF
  de Corte y Resumen se generan bien y traen la cuota junto a cada
  pago; el texto del Resumen trae «(cuota $…)»; (e) ninguna cifra
  cambió: total recaudado $495.00 y saldos $55.00 / $0.00, idénticos
  a antes del cambio. SW a **v39**.

## Logo de la barra superior más chico (2026-12-21)

Víctor: en Android el logo horizontal «CRECIMIENTO FUTURO» de la barra
superior se veía muy grande. Se redujo la altura de despliegue de
`.brand-logo-h` en `public/style.css` de **30px a 18px** (−40%), solo
con `height` (el ancho queda automático, se conserva la proporción).
No se tocó ningún otro elemento de la barra (píldoras de datos intactas)
ni el logo del menú lateral (`.drawer-logo-h`, 34px) ni el del login.
SW a **v55**.

## La cartera 7 cambia de nombre: «Luis Nicida» → «Antonio Eslava» (2026-12-21)

Instrucción de Víctor: la cartera 7 pasa a otro asesor (Antonio Eslava,
que era coordinador) y la cartera se renombra.

- **Ajuste protegido de una sola vez** en `src/db.js` (marca
  `fix_renombre_cartera7_20261221` en `config`), con el patrón de los
  `fix_...` anteriores: al arrancar, SOLO si la cartera 7 se llama
  exactamente «Luis Nicida» le cambia el nombre a **«Antonio Eslava»**
  en una sola transacción y lo asienta en la bitácora de la cartera
  («Renombró la cartera»). Si ya se llama «Antonio Eslava» solo lo
  verifica y lo asienta; si trae cualquier otro nombre, **aborta sin
  tocar nada**. En todos los casos el veredicto (aplicado o abortado,
  con el motivo) queda en la bitácora de la cartera 7.
- **No se tocó**: las cuentas de usuario (ni la de Luis ni la de
  Antonio), clientes, créditos, pagos, cajas ni ninguna otra cartera.
- **Ojo, consecuencia de la regla por nombre**: las carteras con los
  tres tipos de crédito en Nueva Venta se reconocen por el NOMBRE de
  la cartera (`CARTERAS_TIPOS_COMPLETOS` en `src/util.js`: «luis
  nicida» y «rafaela ficachi»). Al renombrar, la cartera 7 deja de
  coincidir con esa lista y sus ventas nuevas quedan **solo Diario**
  (forzado también en el servidor), como todas las demás salvo
  Rafaela. Los créditos ya registrados no cambian en nada. Si Víctor
  quiere que esta cartera conserve los tres tipos, hay que poner
  «antonio eslava» en esa lista en un cambio aparte.
- **Probado en local** (bases temporales sembradas): aplica y es
  idempotente (segundo arranque no duplica el asiento); con el nombre
  ya cambiado solo verifica; con un nombre distinto aborta sin tocar
  nada y deja el motivo en la bitácora. Por HTTP con la cuenta
  maestra, la lista de carteras muestra «Antonio Eslava» y las demás
  conservan su nombre. **Sin cambio de SW (sigue v55)**: el cambio es
  solo de servidor/datos.

## Retiro de 12 créditos de la cartera 7 por condonación (2026-12-21)

Instrucción de Víctor: al pasar la cartera 7 a Antonio Eslava se
quitan de ella los créditos activos que NO vienen en la hoja del
empleador (los que se quedan fuera con el cambio de asesor). Son 12,
verificados en vivo hoy con sus saldos exactos: Mayela Torres Nazario
($820), Rosa Martinez Gomez ($980), Jose Rodolfo Morgan Hernandez
($1,305), Beatriz Francisco Martinez ($1,080), Dalizay Cruz Huervo
($1,140), Alicia Vidaña Magaña ($2,640), Samia Guadalupe Garcia
Hernandez ($4,125), Irene Rueda Villaseca ($370), Norma Bautista
Melendez ($950), Sofia Luria Francisco ($2,450), Martha Beatriz
Santos Cruz ($3,070) y Virginia Alfonso Cristobal ($5,980) — total
**$24,910**. (Ana Moreno Muñoz NO se tocó: su crédito del miércoles
tampoco viene en la hoja, pero Víctor no la incluyó en la orden.)

- **Ajuste protegido de una sola vez** en `src/db.js` (marca
  `fix_retiro_cartera7_20261221` en `config`), con el patrón de los
  `fix_...` anteriores. Aplica la **condonación total** de cada
  crédito replicando el flujo normal de la app (`POST
  /cliente/:id/condonar`): renglón en `condonaciones` (monto = saldo,
  descripción «Retiro de la cartera por cambio de asesor», saldo y
  cuotas de antes), cliente en $0 con `termino_day_key` = día de la
  caja abierta y `termino_motivo = 'condonacion'`, se quita su marca
  «No dio pago» de ese día si la hubiera, y asiento «Condonó deuda»
  por clienta en la bitácora. Quedan en el historial de
  condonados/terminados y fuera de Ventas y de la mora, como cuando
  se condona desde la interfaz.
- **Guardas estrictas, todo en UNA sola transacción**: la caja de la
  cartera 7 debe estar abierta y su día debe ser 2026-12-21 (si no,
  no se toca nada); cada nombre debe coincidir EXACTO con un único
  crédito activo de la cartera 7 y su saldo debe ser EXACTAMENTE el
  verificado — si alguno difiere (p. ej. le registraron un pago
  después de la verificación), ese no se toca. El veredicto completo
  (aplicados y no aplicados con montos y motivos, y los totales de la
  cartera antes y después) queda en la bitácora de la cartera 7.
- **Esperado al aplicar los 12**: la cartera 7 pasa de 68 créditos
  activos y $264,130 de saldo a **56 activos y $239,220**.
- **Probado en local** (base temporal: siembra + importador de Luis,
  saldos ajustados a los verificados y caja del 2026-12-21 abierta):
  aplican los 12 ($24,910) con todos sus registros idénticos al flujo
  normal y el segundo arranque no duplica nada; con un saldo cambiado
  a propósito, ese crédito se salta intacto y los otros 11 aplican;
  sin caja abierta no aplica ninguno y el veredicto lo dice. **Sin
  cambio de SW (sigue v55)**: el cambio es solo de servidor/datos.

## Cartera 7 (Antonio Eslava): solo Semanal y 2x15, con interés elegible 52%/44% (2026-12-21)

Instrucción de Víctor tras el renombre de la cartera 7 («Luis Nicida»
→ «Antonio Eslava»): en esa cartera la Nueva Venta deja SOLO las
opciones **Semanal y 2x15** (sin Diario), y el Semanal trae **selector
de interés: 52% (el que se ocupa siempre, predeterminado) o 44%**
para los clientes con tasa preferencial.

- **La regla de tipos ahora va por ID de cartera, no por nombre**
  (`tiposVentaDe` en `src/util.js`): la regla vieja
  (`CARTERAS_TIPOS_COMPLETOS`, por nombre normalizado) dejó de
  reconocer a la cartera 7 al renombrarla y la bajó a solo Diario.
  Mapa por ID: **7 → ['semanal','2x15']**, **8 (Rafaela Ficachi) →
  los tres tipos** (sin cambio), y **todas las demás → solo Diario**
  (sin cambio). Un renombre futuro ya no rompe la regla.
  `carteraTiposCompletos` se conserva como «trae selector de tipo»
  (lo usan la Nueva Venta y la edición de venta; la 7 recupera el
  selector que tenía como «Luis Nicida»).
- **Servidor** (`POST /cartera/:id/clientes`): en las carteras de un
  solo tipo se sigue imponiendo ese tipo aunque la petición traiga
  otro; en las de varios tipos, uno **fuera de su lista se RECHAZA**
  con mensaje (Diario en la 7 → «En esta cartera las ventas nuevas
  son solo Semanal y 2x15: no se vende Diario»). En el modo «lista»
  no se tocó nada.
- **Selector de tasa (solo cartera 7, solo Semanal):** campo
  `tasa_semanal` con opciones 52 (predeterminada) y 44
  (`carteraSelectorTasaSemanal` / `factorSemanalElegible` en
  `src/util.js`). Sin dato manda el 52%; otra tasa se rechaza («El
  interés del crédito semanal en esta cartera solo puede ser 52% o
  44%»). La elegida manda en el cálculo (saldo = monto × factor,
  cuota = saldo ÷ 8, vía `creditoDesdeMonto` con factor) y **queda
  guardada como `factor` del crédito y de su desembolso** (1.52 o
  1.44), igual que los preferenciales que ya existían en esa cartera.
  El **2x15 queda fijo en 57.5%**, sin selector (su factor queda NULL
  y manda el de su tipo, como siempre).
- **Interfaz:** en la cartera 7 el selector de tipo trae solo Semanal
  (preseleccionado) y 2x15, y debajo va la tarjeta «Interés del
  crédito semanal» (52% — el de siempre / 44% — preferencial), que el
  resumen en vivo (`public/app.js`) muestra solo con el tipo Semanal
  y cuyo valor manda en el factor del cálculo en vivo. Rafaela sigue
  con sus tres tipos y sin tarjeta de tasa; las demás, con su tarjeta
  fija de Diario. SW a **v56** (cambia `public/app.js`).
- **Probado en local** (base temporal sembrada, cartera 7 renombrada
  a «Antonio Eslava» como en producción; 16 verificaciones HTTP +
  base): el formulario de la 7 trae solo Semanal/2x15 y el selector
  de tasa; Semanal $5,000 al 44% → saldo $7,200, cuota $900, factor
  1.44 guardado; al 52% y sin tasa → $7,600 / $950 / 1.52; Diario en
  la 7 rechazado sin crear cliente; tasa 40% rechazada; 2x15 $4,000 →
  $6,300 / $420 sin factor propio; Rafaela con sus tres tipos y su
  Semanal de siempre ($7,600, sin factor); Daniel sin selector y su
  venta forzada a Diario aunque la petición pida Semanal ($3,000 →
  $4,125, 25 pagos). Sin tocar datos de producción.

## Retiro de 7 créditos de la cartera 8 (Rafaela) por condonación (2026-12-21)

Instrucción de Víctor, del cruce app vs reporte del empleador
«Gestión de cobranza 18-12» (solo pestañas Diario/Semanal/2x15): los
créditos activos de Rafaela que NO aparecen en el reporte se quitan
de su cartera. Son 7, verificados en vivo hoy con sus saldos
exactos: Damaris Jael Gomez Dominguez ($2,520), Yesenia Patricia
Gomez Garcia ($3,170), Maria del Rosario Montillo Gan ($1,880),
Juneisi Sarai Pacheco Gonzalez ($70), Rosa Sanchez Castillo ($570),
Rosa Alicia Herrera Cobos ($2,580) y Gilberto Torres Hernandez
($2,900) — total **$13,690**. (Manuel Segovia Aleman también falta
en el reporte, pero Víctor NO lo incluyó en la orden y no se tocó.)

- **Ajuste protegido de una sola vez** en `src/db.js` (marca
  `fix_retiro_cartera8_20261221` en `config`), clon del retiro de la
  cartera 7 del mismo día: **condonación total** replicando el flujo
  normal (`POST /cliente/:id/condonar`), con descripción «Retiro de
  la cartera: no aparece en el reporte de gestión», saldo en $0 con
  `termino_day_key` = día de la caja abierta y
  `termino_motivo = 'condonacion'`, sin su marca «No dio pago» del
  día, y asiento «Condonó deuda» por persona en la bitácora. Quedan
  en «✅ Terminados» como condonados, fuera de Ventas y de la mora.
- **Guardas estrictas, UNA sola transacción**: la caja de la cartera
  8 debe estar abierta con día 2026-12-21 (verificado antes en vivo:
  abierta 09:13 por Víctor, 61 activos y $230,830 por recaudar, $0
  cobrado hoy); cada nombre debe coincidir EXACTO con un único
  crédito activo y su saldo debe ser EXACTAMENTE el verificado — si
  alguno difiere, ese no se toca y el motivo queda asentado. El
  veredicto completo queda en la bitácora de la cartera 8.
- **Esperado al aplicar los 7**: la cartera 8 pasa de 61 créditos
  activos y $230,830 de saldo a **54 activos y $217,140**.
- **Probado en local** (base temporal: siembra + importador de
  Rafaela, saldos ajustados a los verificados y caja del 2026-12-21
  abierta): aplican los 7 ($13,690) con registros idénticos al flujo
  normal y el segundo arranque no duplica nada; con un saldo
  cambiado a propósito, ese crédito se salta intacto y los otros 6
  aplican; sin caja abierta no aplica ninguno y el veredicto lo
  dice. **Sin cambio de SW (sigue v56)**: el cambio es solo de
  servidor/datos.

## Cobranza de Jorge pasada del 21/12 al 18/12 (corrección única, 2026-12-21)

La cobranza del **viernes 2026-12-18** de Jorge Borvonio nunca se
capturó en la app ese día: el viernes solo quedó asentado el egreso
manual «Corte» de **$7,810.00** (registrado por Víctor) y el día se
cerró con 0 pagos. Hoy lunes 2026-12-21 por la mañana Jorge registró
esa cobranza del viernes en la caja de hoy; Víctor cerró la caja de
hoy, detuvo la captura y ordenó pasarle la fecha al viernes, para
que el 21/12 quede limpio y se puedan ingresar los pagos de hoy.
Bloque único protegido `fix_cobranza_jorge_20261221` al final de
`src/db.js`, con el patrón de la v2 del 2026-12-16:

- **Qué mueve** (cartera 6, `day_key` 2026-12-21 → 2026-12-18; solo
  cambia el día: montos, horas, autores, GPS y saldos de clientes
  intactos): TODOS los **pagos** del día, los **«No dio pago»**
  (`sin_pago`) y los **adelantos**. Referencia verificada en vivo
  hoy ~10:28: 37 pagaron, 4 «No dio pago», 1 sin registrar, con un
  total que ronda los **$7,810.00**.
- **Qué NO mueve**: el egreso «Corte» del viernes (ya está en el
  18/12), ni ningún movimiento manual, desembolso, condonación o
  marca «nuevo_desembolso» del 21/12: lo que haya de eso se queda en
  su día y se lista en el veredicto.
- **Guardas** (si algo no cuadra, aborta sin tocar nada): que exista
  al menos un registro que mover en el 21/12; que ningún cliente de
  los que se mueven traiga ya un pago, una marca o un adelanto el
  18/12 (se duplicaría el cobro); y que no haya una caja ABIERTA con
  día 18/12 ni con día 21/12. El ajuste **no depende de que haya caja
  abierta** (la de hoy está cerrada) y **no abre ni cierra ninguna**.
  Aplique o aborte, el veredicto (conteos, total movido y registros
  no movidos) queda en la bitácora de la cartera 6 y la marca en
  config, en la misma transacción. Sin cambio de SW.
- **Probado en local** con bases sintéticas por escenario: (A) el
  caso real aplica y el viernes queda cuadrado (recaudado $7,810.00
  contra su egreso «Corte» de $7,810.00) y el lunes en ceros, con el
  ingreso y el desembolso del 21 intactos y listados en el veredicto;
  segundo arranque sin cambios (idempotente). (B) un cliente con pago
  ya el 18/12: aborta. (C) origen vacío: aborta y lo asienta. (D)
  caja del 21/12 abierta: aborta. (E) caja del 18/12 abierta:
  aborta. La app completa arranca con el bloque (login 200).
  La confirmación en vivo (Corte del 18/12 con la cobranza contra su
  egreso «Corte», el 21/12 en ceros y el veredicto en la bitácora de
  la cartera 6) se hace tras el redespliegue.

## Cobranza de Jorge del 21/12 al 18/12, v2 con guarda de conjunto exacto (2026-12-21)

La v1 de la sección anterior **NO aplicó**: su veredicto quedó en la
bitácora de la cartera 6 (10:50 a.m.) — la caja del 21/12 estaba
ABIERTA (Víctor la cerró y la **reabrió a las 10:26**, tras registrar
el egreso «Entrega de lo recolectado», y otra vez a las 10:44), y la
v1 exigía que no hubiera caja abierta en el día origen. La
verificación en vivo de esa mañana corrigió además las premisas de
la v1: el total real capturado es **$8,820.00** (37 pagos, todo
efectivo, 4 «No dio pago», 0 adelantos); el viernes 18/12 **no tiene
ningún egreso** (ese día nunca se abrió caja; su Corte está en $0) y
el egreso «Corte» de $7,810 pertenece al **jueves 17/12**, cuyo Corte
ya está cuadrado y cerrado. En el 21/12 quedó el egreso «Entrega de
lo recolectado» de **$8,820.00** (Víctor, 10:26).

Víctor mantuvo la orden y la amplió (10:54): se pasa TODO al
viernes, incluido el egreso «Entrega», para que el viernes cuadre en
$0 y hoy quede totalmente limpio. Bloque único protegido
`fix_cobranza_jorge_20261221_v2` al final de `src/db.js` (marca
nueva; la v1 ya gastó la suya):

- **Guarda de conjunto exacto** (aplica AUN con la caja del 21/12
  abierta; si Jorge ya capturó un pago de hoy, el conjunto cambia y
  aborta): cartera 6, day_key 2026-12-21 con EXACTAMENTE **37 pagos
  por $8,820.00, todos en efectivo, 4 «No dio pago» y 0 adelantos**.
  Cualquier registro más o monto distinto → aborta sin mover nada,
  con el motivo exacto (esperado vs encontrado) en la bitácora.
- **El egreso «Entrega de lo recolectado» se mueve en la misma
  transacción**, con su propia guarda exacta (un solo egreso con ese
  concepto y $8,820.00 en el 21/12): si no coincide, el egreso no se
  mueve y el motivo va en el veredicto — los pagos sí pueden aplicar.
  Si el conjunto de pagos aborta, no se mueve nada, tampoco el
  egreso. Se conservan las guardas de integridad de la v1 contra
  choques en el día destino (ningún cliente del conjunto con pago,
  marca o adelanto ya en el 18/12).
- **Resultado esperado al aplicar**: viernes 18/12 con recaudado
  $8,820.00, egreso «Entrega» $8,820.00 y **saldo $0**; el 21/12 sin
  pagos, sin «No dio pago» y sin ese egreso, listo para la cobranza
  de hoy. Saldos de clientes intactos; no se abre ni se cierra
  ninguna caja. Sin cambio de SW.
- **Probado en local** (bases temporales con siembra + conjunto
  preparado): (A) conjunto exacto + egreso exacto, con la caja del
  21/12 ABIERTA → aplica todo, el 18 queda con 37 pagos / 4 no-pago /
  egreso y el 21 en ceros; segundo arranque sin cambios. (B)
  conjunto exacto sin el egreso → los pagos aplican y el veredicto
  explica que el egreso no se movió. (C) un pago de más ($100) →
  aborta todo, egreso incluido, con el motivo exacto asentado.
  La confirmación en vivo (Corte del 18/12 cuadrado en $0, el 21/12
  limpio, Ventas de Jorge sin «pagaron» hoy y el veredicto en la
  bitácora de la cartera 6) se hace tras el redespliegue.
- **Confirmado en vivo tras el redespliegue** (commit `3132f0b`):
  el veredicto «Aplicó la corrección de fecha de la cobranza (v2)»
  está en la bitácora de la cartera 6; el Corte del viernes 18/12
  muestra 37 pagos, recaudado $8,820.00, 4 «No dio pago», el egreso
  «Entrega de lo recolectado» de $8,820.00 y **saldo de caja $0.00**;
  el Corte del 21/12 quedó con 0 pagos, 0 «No dio pago», 42 sin
  registrar y movimientos en $0; y en Ventas ningún cliente de Jorge
  aparece como pagado hoy (0 sellos «✓ Pago»). La caja del 21/12
  sigue abierta, lista para la cobranza de hoy. (Esta confirmación
  quedó asentada en el RESUMEN local y viaja en el próximo commit.)

## Estado de cuenta PDF: diseño «minimalista con toques vino» (2026-12-28)

Víctor aprobó la plantilla y se aplicó a `estadoPDF` en `src/pdf.js`
(SW v76, commit 26600d6). Carta → A4, fondo blanco, sin banda vino ni
pastilla del logo: logo oficial a color sin fondo, título y folio en
azul marino (folio «EC-{id}/{año}»), nombre del cliente en vino
(#6E1423), banda principal «Saldo pendiente por pagar» en azul marino
(#16294d) con barra de avance, resumen de 4 cifras entre líneas finas
(monto otorgado, interés %/$, total, cuota), aviso de atraso en vino
solo si hay atraso (al corriente: «Estás al corriente» + próximo pago;
terminado/condonado: línea de cierre del crédito), historial en tabla
limpia (N°/Fecha/Concepto/Cantidad/Situación, con condonaciones,
adelantos y redesembolsos como renglones), «Total pagado en el periodo»
en vino, cierre «Tu siguiente paso» y nota legal de la maqueta. SIN
«Sucursal Minatitlán» y sin mencionar la cartera. OJO: el estado
anterior NO tenía QR; el cierre deja el espacio del QR de la maqueta
VACÍO (sin imagen ni «Escanea el código QR») hasta que Víctor decida
el destino — no se inventó ninguno. La página HTML del estado (vista
del asesor, con botones y datos de contacto) no cambió: el diseño
aprobado es el documento PDF que se descarga y se manda por WhatsApp.
Probado local con 4 casos (Semanal con mora idéntico a la maqueta,
Diario al corriente, 2x15 con condonación/adelanto/nota, y Diario
terminado con 27 movimientos en 2 páginas).
