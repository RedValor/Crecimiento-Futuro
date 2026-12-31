// Crecimiento Futuro — comportamientos del cliente: interfaz viva para la cobranza.
(function () {
  function fmt(n) {
    return '$' + n.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtCents(cents) { return fmt((Number(cents) || 0) / 100); }

  // ---------- Tipos de crédito de Crecimiento Futuro ----------
  var TIPOS_CF = {
    diario: { factor: 1.375, pagos: 25, tasaTxt: '37.5%' },
    semanal: { factor: 1.52, pagos: 8, tasaTxt: '52%' },
    '2x15': { factor: 1.575, pagos: 15, tasaTxt: '57.5%' }
  };
  function tipoDeForm(form) {
    var sel = form ? form.querySelector('[name="tipo_credito"]') : null;
    return TIPOS_CF[sel && sel.value] || TIPOS_CF.semanal;
  }

  // ---------- Vista previa del cálculo de crédito nuevo (según su tipo) ----------
  function actualizarPreviews() {
    document.querySelectorAll('.monto-credito').forEach(function (input) {
      var form = input.closest('form');
      if (!form) return;
      var preview = form.querySelector('.calc-preview');
      if (!preview) return;
      var monto = parseFloat(input.value);
      var tc = tipoDeForm(form);
      if (!monto || monto <= 0) {
        preview.textContent = 'Interés fijo ' + tc.tasaTxt + ' a ' + tc.pagos + ' pagos: saldo = monto × ' + tc.factor + ', pago = saldo ÷ ' + tc.pagos + '.';
        return;
      }
      var saldo = Math.round(monto * tc.factor * 100) / 100;
      var cuota = Math.round((saldo / tc.pagos) * 100) / 100;
      preview.textContent = 'Cálculo: saldo total ' + fmt(saldo) + ' · ' + tc.pagos + ' pagos de ' + fmt(cuota) + '.';
    });
  }
  document.addEventListener('input', function (e) {
    if (e.target.classList && e.target.classList.contains('monto-credito')) actualizarPreviews();
  });
  document.addEventListener('change', function (e) {
    if (e.target.name === 'tipo_credito') actualizarPreviews();
  });

  // ---------- Nueva Venta: seleccionar cliente, crear cliente y resumen en vivo ----------
  // El «+» de la cartera abre la pantalla «Nueva Venta»: primero se
  // SELECCIONA al cliente en su propia pantalla (buscador sobre las
  // personas DE ESTA CARTERA de /api/personas?cartera=…, con la tarjeta «Crear cliente» que
  // abre el formulario de datos personales y deja a la persona creada y
  // seleccionada vía POST /api/personas), y solo se captura el crédito
  // (monto y fecha de la venta). El resumen del pie se calcula en vivo
  // con las reglas del tipo elegido: total = monto × factor de su tipo
  // y pago = total ÷ nº de pagos, con el mismo redondeo a centavos del servidor. Guardar
  // envía el formulario al endpoint de altas de siempre, con el
  // persona_id de la selección (renovación enlazada, sin recapturar).
  (function () {
    var form = document.getElementById('form-venta');
    if (!form) return;
    var overlay = document.getElementById('venta-overlay');
    var addBtn = document.getElementById('venta-add');
    var cancelBtn = document.getElementById('venta-cancel');
    var campoCliente = document.getElementById('venta-cliente-campo');
    var clienteTxt = document.getElementById('venta-cliente-txt');
    var detalleBox = document.getElementById('venta-cliente-detalle');
    var aviso = document.getElementById('venta-aviso');
    var personaId = document.getElementById('venta-persona-id');
    var inNombre = document.getElementById('venta-name');
    var inPhone = document.getElementById('venta-phone');
    var inDireccion = document.getElementById('venta-direccion');
    var inRefNombre = document.getElementById('venta-ref-nombre');
    var inRefTelefono = document.getElementById('venta-ref-telefono');
    var montoInp = document.getElementById('venta-monto');
    var fechaInp = document.getElementById('venta-fecha');
    var primerCobro = document.getElementById('venta-primer-cobro');
    var selOverlay = document.getElementById('selector-overlay');
    var selBuscar = document.getElementById('sel-buscar');
    var selLista = document.getElementById('sel-lista');
    var selCrear = document.getElementById('sel-crear');
    var selCancel = document.getElementById('selector-cancel');
    var crearOverlay = document.getElementById('crear-overlay');
    var crearForm = document.getElementById('form-crear-persona');
    var crearAviso = document.getElementById('crear-aviso');
    var crearCancel = document.getElementById('crear-cancel');
    var seleccion = null;
    var todasPersonas = null;

    function norm(s) {
      return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
    }
    function inicialesDe(nombreTxt) {
      var parts = String(nombreTxt || '').trim().split(/\s+/).filter(Boolean);
      if (!parts.length) return '?';
      var a = parts[0].charAt(0);
      var b = parts.length > 1 ? parts[1].charAt(0) : '';
      return (a + b).toUpperCase();
    }
    var PASTELES = ['#fde8e0', '#e2f0cb', '#cde7f0', '#f9e7b2', '#ead9f5', '#d5f0e0', '#fde0ec', '#dde7fb', '#e6f4d7', '#fbe9d5'];
    function colorDe(id) {
      var base = String(id == null ? '' : id);
      var h = 0;
      for (var i = 0; i < base.length; i++) h = (h * 31 + base.charCodeAt(i)) >>> 0;
      return PASTELES[h % PASTELES.length];
    }
    function abrir(el) { if (el) { el.hidden = false; document.body.classList.add('sheet-open'); } }
    function cerrar(el) {
      if (el) el.hidden = true;
      if (overlay.hidden && selOverlay.hidden && crearOverlay.hidden) document.body.classList.remove('sheet-open');
    }
    function setTxt(id, txt) { var el = document.getElementById(id); if (el) el.textContent = txt; }

    // ----- Abrir y cerrar las pantallas -----
    if (addBtn) addBtn.addEventListener('click', function () { abrir(overlay); });
    if (cancelBtn) cancelBtn.addEventListener('click', function () { cerrar(overlay); });
    if (selCancel) selCancel.addEventListener('click', function () { cerrar(selOverlay); });
    if (crearCancel) crearCancel.addEventListener('click', function () { cerrar(crearOverlay); });
    if (campoCliente) campoCliente.addEventListener('click', abrirSelector);
    if (selCrear) selCrear.addEventListener('click', function () {
      crearAviso.hidden = true;
      abrir(crearOverlay);
      var primero = crearForm.querySelector('input[name="nombre"]');
      if (primero) primero.focus();
    });

    // ----- Pantalla «Seleccionar cliente» -----
    function abrirSelector() {
      abrir(selOverlay);
      if (todasPersonas) pintarSel();
      else {
        selLista.innerHTML = '<p class="muted">Cargando clientes…</p>';
        fetch('/api/personas?cartera=' + encodeURIComponent(crearForm.getAttribute('data-cartera') || '') + '&q=', { headers: { 'Accept': 'application/json' } })
          .then(function (r) { return r.ok ? r.json() : []; })
          .then(function (lista) { todasPersonas = lista || []; pintarSel(); })
          .catch(function () { selLista.innerHTML = '<p class="muted">Sin conexión: no se pudo cargar la lista de clientes.</p>'; });
      }
      if (selBuscar) selBuscar.focus();
    }
    function pintarSel() {
      var q = norm(selBuscar.value);
      var qTel = selBuscar.value.replace(/\D/g, '');
      selLista.innerHTML = '';
      var visibles = (todasPersonas || []).filter(function (p) {
        if (!q && qTel.length < 3) return true;
        var porNombre = q.length >= 1 && norm(p.nombre).includes(q);
        var porTel = qTel.length >= 3 && p.phone && String(p.phone).replace(/\D/g, '').includes(qTel);
        return porNombre || porTel;
      });
      if (!visibles.length) {
        selLista.innerHTML = '<p class="muted">Ningún cliente coincide con la búsqueda. Si no está en la lista, créalo con la tarjeta «Crear cliente».</p>';
        return;
      }
      visibles.forEach(function (p) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sel-row';
        if (p.tieneFoto) {
          var img = document.createElement('img');
          img.className = 'sel-ava foto';
          img.src = '/persona/' + p.id + '/foto';
          img.alt = 'Foto de ' + p.nombre;
          btn.appendChild(img);
        } else {
          var av = document.createElement('span');
          av.className = 'sel-ava';
          av.style.background = colorDe(p.id);
          av.textContent = inicialesDe(p.nombre);
          btn.appendChild(av);
        }
        var info = document.createElement('span');
        info.className = 'sel-info';
        var nom = document.createElement('span');
        nom.className = 'sel-nombre';
        nom.textContent = p.nombre;
        info.appendChild(nom);
        var sub = [];
        if (p.phone) sub.push('📞 ' + p.phone);
        if (p.direccion) sub.push('📍 ' + p.direccion);
        if (sub.length) {
          var subEl = document.createElement('span');
          subEl.className = 'sel-sub';
          subEl.textContent = sub.join('  ·  ');
          info.appendChild(subEl);
        }
        var estado = document.createElement('span');
        if (p.activoEn) {
          estado.className = 'sel-estado alerta';
          estado.textContent = '⚠️ Crédito activo en ' + p.activoEn + (p.activoDetalle ? ' · saldo ' + fmtCents(p.activoDetalle.saldo) + ' · le restan ' + p.activoDetalle.restan + (p.activoDetalle.restan === 1 ? ' pago' : ' pagos') : '');
        } else if (p.sinCredito) {
          estado.className = 'sel-estado';
          estado.textContent = 'Sin crédito' + (p.registradaEn ? ' · registrada en ' + p.registradaEn : '');
        } else {
          estado.className = 'sel-estado';
          estado.textContent = (p.carteras && p.carteras.length ? p.carteras.join(', ') : 'Crecimiento Futuro') +
            ' · ' + p.numCreditos + (p.numCreditos === 1 ? ' crédito' : ' créditos') + ' · Sin crédito activo';
        }
        info.appendChild(estado);
        btn.appendChild(info);
        btn.addEventListener('click', function () { elegir(p); });
        selLista.appendChild(btn);
      });
    }
    if (selBuscar) selBuscar.addEventListener('input', function () { if (todasPersonas) pintarSel(); });

    // ----- Elegir / quitar la selección -----
    function elegir(p) {
      seleccion = p;
      personaId.value = String(p.id);
      inNombre.value = p.nombre || '';
      inPhone.value = p.phone || '';
      inDireccion.value = p.direccion || '';
      inRefNombre.value = p.referencia_nombre || '';
      inRefTelefono.value = p.referencia_telefono || '';
      clienteTxt.textContent = '👤 ' + p.nombre;
      aviso.hidden = true;
      pintarDetalle(p);
      cerrar(crearOverlay);
      cerrar(selOverlay);
      if (montoInp) montoInp.focus();
    }
    function pintarDetalle(p) {
      detalleBox.innerHTML = '';
      var filas = [
        ['Dirección', p.direccion],
        ['WhatsApp', p.phone],
        ['Referencia', [p.referencia_nombre, p.referencia_telefono].filter(Boolean).join(' · ')],
        ['Nota de referencia', p.referencia]
      ];
      filas.forEach(function (f) {
        if (!f[1]) return;
        var row = document.createElement('div');
        row.className = 'persona-resumen-row';
        var k = document.createElement('span');
        k.textContent = f[0];
        var v = document.createElement('b');
        v.textContent = f[1];
        row.appendChild(k);
        row.appendChild(v);
        detalleBox.appendChild(row);
      });
      var nota = document.createElement('p');
      nota.className = 'muted';
      nota.textContent = p.sinCredito
        ? 'Persona registrada sin crédito: esta será su primera venta y quedará enlazada a su registro.'
        : 'Sus datos ya están guardados: solo captura el crédito nuevo y quedará enlazado a su historial.';
      detalleBox.appendChild(nota);
      if (p.activoEn) {
        var alerta = document.createElement('div');
        alerta.className = 'persona-alerta';
        var det = p.activoDetalle;
        var mismaCartera = det && String(det.portfolio_id) === String(crearForm.getAttribute('data-cartera') || '');
        // Aviso corto (Víctor, 2026-12-20: sin leyendas largas, él sabe
        // por qué hay que quitar el crédito anterior) y, si el crédito
        // activo es de ESTA cartera, la opción de condonarlo dentro del
        // mismo proceso de la venta nueva, para no hacerlo después.
        alerta.textContent = mismaCartera
          ? '⚠️ Tiene un crédito activo en esta cartera: saldo ' + fmtCents(det.saldo) + ' · le restan ' + det.restan + (det.restan === 1 ? ' pago' : ' pagos') + '.'
          : '⚠️ Tiene un crédito activo en ' + p.activoEn + (det ? ': saldo ' + fmtCents(det.saldo) + ' · le restan ' + det.restan + (det.restan === 1 ? ' pago' : ' pagos') + '.' : '.');
        detalleBox.appendChild(alerta);
        if (mismaCartera) {
          var condLabel = document.createElement('label');
          condLabel.className = 'persona-condonar';
          var condCheck = document.createElement('input');
          condCheck.type = 'checkbox';
          condCheck.name = 'condonar_activo';
          condCheck.value = '1';
          condLabel.appendChild(condCheck);
          condLabel.appendChild(document.createTextNode(' Condonar este crédito al guardar la venta nueva'));
          detalleBox.appendChild(condLabel);
        }
      }
      var quitar = document.createElement('button');
      quitar.type = 'button';
      quitar.className = 'btn small';
      quitar.textContent = 'Quitar selección';
      quitar.addEventListener('click', limpiarSeleccion);
      detalleBox.appendChild(quitar);
      detalleBox.hidden = false;
    }
    function limpiarSeleccion() {
      seleccion = null;
      personaId.value = '';
      inNombre.value = '';
      inPhone.value = '';
      inDireccion.value = '';
      inRefNombre.value = '';
      inRefTelefono.value = '';
      clienteTxt.textContent = '👤 Seleccionar cliente';
      detalleBox.hidden = true;
      detalleBox.innerHTML = '';
    }

    // ----- «Crear cliente»: crea la persona y la deja seleccionada -----
    function guardarCrear() {
      var datos = {};
      crearForm.querySelectorAll('input[name]').forEach(function (i) { datos[i.name] = i.value; });
      if (!String(datos.nombre || '').trim() || !String(datos.apellido || '').trim()) {
        crearAviso.hidden = false;
        crearAviso.textContent = 'El nombre y el apellido son obligatorios.';
        return;
      }
      var tokenInput = form.querySelector('input[name="_csrf"]');
      datos._csrf = tokenInput ? tokenInput.value : '';
      datos.portfolio_id = crearForm.getAttribute('data-cartera');
      fetch('/api/personas', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify(datos)
      })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, body: j }; }); })
        .then(function (resp) {
          if (resp.ok) {
            todasPersonas = null; // la lista del selector se recarga con la persona nueva
            crearForm.reset();
            crearAviso.hidden = true;
            elegir(resp.body);
            return;
          }
          crearAviso.innerHTML = '';
          var txt = document.createElement('p');
          txt.textContent = (resp.body && resp.body.error) || 'No se pudo guardar. Revisa los datos.';
          crearAviso.appendChild(txt);
          if (resp.status === 409 && resp.body && resp.body.existente) {
            var fila = document.createElement('div');
            fila.className = 'aviso-btns';
            var usar = document.createElement('button');
            usar.type = 'button';
            usar.className = 'btn primary small';
            usar.textContent = 'Usar el registro existente';
            usar.addEventListener('click', function () { crearAviso.hidden = true; elegir(resp.body.existente); });
            fila.appendChild(usar);
            crearAviso.appendChild(fila);
          }
          crearAviso.hidden = false;
        })
        .catch(function () {
          crearAviso.textContent = 'Sin conexión: no se pudo guardar a la persona.';
          crearAviso.hidden = false;
        });
    }
    ['crear-guardar', 'crear-guardar-2'].forEach(function (id) {
      var b = document.getElementById(id);
      if (b) b.addEventListener('click', guardarCrear);
    });
    crearForm.addEventListener('submit', function (e) { e.preventDefault(); guardarCrear(); });

    // ----- Resumen en vivo de las condiciones -----
    function sumarDias(ymd, n) {
      var p = String(ymd || '').split('-').map(Number);
      if (p.length !== 3 || !p[0]) return null;
      var dt = new Date(Date.UTC(p[0], p[1] - 1, p[2], 12, 0, 0));
      dt.setUTCDate(dt.getUTCDate() + n);
      return dt;
    }
    function fmtCorta(dt) {
      if (!dt) return '—';
      var d = String(dt.getUTCDate()).padStart(2, '0');
      var m = String(dt.getUTCMonth() + 1).padStart(2, '0');
      return d + '/' + m + '/' + dt.getUTCFullYear();
    }
    var tipoSel = document.getElementById('venta-tipo');
    var tasaSel = document.getElementById('venta-tasa');
    var tasaCard = document.getElementById('venta-tasa-card');
    var dia1Card = document.getElementById('venta-dia1-card');
    var dia2Card = document.getElementById('venta-dia2-card');
    var dia1Label = document.getElementById('venta-dia1-label');
    function tipoVenta() { return TIPOS_CF[tipoSel && tipoSel.value] || TIPOS_CF.semanal; }
    // El siguiente día de pago (lunes a viernes) a partir de la fecha de
    // la venta, según el tipo y el/los día(s) elegidos: diario = el
    // siguiente día hábil; semanal = su día de la semana siguiente;
    // 2x15 = el primero de sus dos días que siga.
    function siguienteDiaPago() {
      var base = sumarDias(fechaInp.value, 0);
      if (!base) return null;
      var tipo = tipoSel ? tipoSel.value : 'semanal';
      var dias = [];
      if (tipo === 'diario') dias = [1, 2, 3, 4, 5];
      else {
        var d1 = parseInt((document.getElementById('venta-dia-pago') || {}).value, 10);
        if (d1 >= 1 && d1 <= 5) dias.push(d1);
        if (tipo === '2x15') {
          var d2 = parseInt((document.getElementById('venta-dia-pago2') || {}).value, 10);
          if (d2 >= 1 && d2 <= 5) dias.push(d2);
        }
      }
      if (!dias.length) return sumarDias(fechaInp.value, 7);
      for (var i = 1; i <= 7; i++) {
        var cand = sumarDias(fechaInp.value, i);
        if (dias.indexOf(cand.getUTCDay()) >= 0) return cand;
      }
      return sumarDias(fechaInp.value, 7);
    }
    function actualizarResumen() {
      var monto = parseFloat(montoInp.value);
      var netoCents = (monto && monto > 0) ? Math.round(monto * 100) : 0;
      var tc = tipoVenta();
      // Interés elegible del Semanal (solo la cartera de Antonio
      // Eslava): el selector de tasa manda en el factor del resumen en
      // vivo, y su tarjeta solo se ve cuando el tipo es Semanal.
      var tipoKeyV = tipoSel ? tipoSel.value : 'semanal';
      if (tasaCard) tasaCard.hidden = (tipoKeyV !== 'semanal');
      if (tipoKeyV === 'semanal' && tasaSel) {
        tc = { factor: tasaSel.value === '44' ? 1.44 : 1.52, pagos: 8, tasaTxt: tasaSel.value === '44' ? '44%' : '52%' };
      }
      var totalCents = Math.round(netoCents * tc.factor);
      var cuotaCents = Math.round(totalCents / tc.pagos);
      setTxt('vp-neto', fmtCents(netoCents));
      setTxt('vp-interes', fmtCents(totalCents - netoCents));
      setTxt('vp-interes-label', 'Interés (' + tc.tasaTxt + ')');
      setTxt('vp-total', fmtCents(totalCents));
      setTxt('vp-cuotas', tc.pagos + ' pagos de ' + fmtCents(cuotaCents));
      var primera = fmtCorta(siguienteDiaPago());
      setTxt('vp-primera', primera);
      if (primerCobro) primerCobro.textContent = primera;
      var tipo = tipoSel ? tipoSel.value : 'semanal';
      if (dia1Card) dia1Card.hidden = (tipo === 'diario');
      if (dia2Card) dia2Card.hidden = (tipo !== '2x15');
      if (dia1Label) dia1Label.textContent = tipo === '2x15' ? 'Primer día de pago' : 'Día de pago del cliente';
    }
    if (montoInp) montoInp.addEventListener('input', actualizarResumen);
    if (fechaInp) fechaInp.addEventListener('change', actualizarResumen);
    if (tipoSel) tipoSel.addEventListener('change', actualizarResumen);
    if (tasaSel) tasaSel.addEventListener('change', actualizarResumen);
    ['venta-dia-pago', 'venta-dia-pago2'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('change', actualizarResumen);
    });
    actualizarResumen();

    // ----- Guardar la venta: sin cliente seleccionado no se envía -----
    form.addEventListener('submit', function (e) {
      if (!seleccion) {
        e.preventDefault();
        aviso.textContent = 'Primero selecciona al cliente de la venta: toca «Seleccionar cliente» (o créalo ahí mismo si no está en la lista).';
        aviso.hidden = false;
        abrirSelector();
        return;
      }
      if (!montoInp.value || parseFloat(montoInp.value) <= 0) {
        e.preventDefault();
        aviso.textContent = 'Escribe el monto otorgado.';
        aviso.hidden = false;
        montoInp.focus();
        return;
      }
      var tipoV = tipoSel ? tipoSel.value : 'semanal';
      var dv1 = (document.getElementById('venta-dia-pago') || {}).value;
      var dv2 = (document.getElementById('venta-dia-pago2') || {}).value;
      if (tipoV === 'semanal' && !dv1) {
        e.preventDefault();
        aviso.textContent = 'El crédito semanal necesita el día de pago del cliente (lunes a viernes).';
        aviso.hidden = false;
        return;
      }
      if (tipoV === '2x15' && (!dv1 || !dv2 || dv1 === dv2)) {
        e.preventDefault();
        aviso.textContent = 'El crédito 2x15 necesita dos días de pago distintos (lunes a viernes).';
        aviso.hidden = false;
      }
    });
  })();

  // ---------- Compartir PDF por WhatsApp ----------
  document.querySelectorAll('[data-share-pdf]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var url = btn.getAttribute('data-share-pdf');
      var title = btn.getAttribute('data-share-title') || 'Crecimiento Futuro';
      fetch(url)
        .then(function (r) { return r.blob(); })
        .then(function (blob) {
          var name = (url.split('/').pop() || 'crecimiento-futuro.pdf').split('?')[0];
          var file = new File([blob], name, { type: 'application/pdf' });
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            return navigator.share({ files: [file], title: title });
          }
          var a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = name;
          document.body.appendChild(a);
          a.click();
          a.remove();
          alert('El PDF se descargó. Ábrelo y compártelo por WhatsApp, o adjúntalo desde el chat.');
        })
        .catch(function () { window.location.href = url; });
    });
  });

  // ---------- Contadores animados (los montos suben contando) ----------
  function animarDinero(el, desdeCents, hastaCents, dur) {
    var inicio = null;
    function paso(ts) {
      if (!inicio) inicio = ts;
      var t = Math.min(1, (ts - inicio) / (dur || 900));
      var ease = 1 - Math.pow(1 - t, 3);
      var valor = Math.round(desdeCents + (hastaCents - desdeCents) * ease);
      el.textContent = fmtCents(valor);
      if (t < 1) requestAnimationFrame(paso);
      else el.dataset.currentCents = String(hastaCents);
    }
    requestAnimationFrame(paso);
  }
  document.querySelectorAll('[data-count-cents]').forEach(function (el) {
    var destino = Number(el.getAttribute('data-count-cents')) || 0;
    el.dataset.currentCents = '0';
    animarDinero(el, 0, destino, 900);
  });

  // ---------- Barra de avance del día + mensajes motivadores ----------
  function mensajeMotivador(pct, cerrado) {
    if (cerrado) return 'Día cerrado ✔ ¡Buen trabajo!';
    if (pct >= 100) return '🎉 ¡Meta del día cumplida! ¡Excelente trabajo!';
    if (pct >= 75) return '🔥 ¡Ya casi! Falta poco para llegar a la meta';
    if (pct >= 50) return '🚀 ¡Ya vas a la mitad! Vas muy bien, sigue así';
    if (pct > 0) return '👏 ¡Buen arranque! A seguir cobrando';
    return '💪 ¡A darle! A empezar la cobranza de hoy';
  }
  function pintarAvance(cont, animar) {
    var recaudado = Number(cont.getAttribute('data-recaudado-cents')) || 0;
    var esperado = Number(cont.getAttribute('data-esperado-cents')) || 0;
    var cerrado = cont.getAttribute('data-cerrado') === '1';
    var pct = esperado > 0 ? Math.min(100, (recaudado / esperado) * 100) : 0;
    var fill = cont.querySelector('[data-fill]');
    if (fill) {
      if (!animar) fill.style.transition = 'none';
      // Se pone en el siguiente frame para que la transición CSS anime el ancho
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          fill.style.transition = '';
          fill.style.width = pct.toFixed(1) + '%';
        });
      });
    }
    var pctEl = cont.querySelector('[data-pct]');
    if (pctEl) {
      if (pctEl.classList.contains('dp-pct')) {
        // Porcentaje grande: también sube contando
        var desde = Number(pctEl.dataset.actual || 0);
        var inicio = null;
        (function paso(ts) {
          if (!inicio) inicio = ts;
          var t = Math.min(1, (ts - inicio) / 800);
          var v = desde + (pct - desde) * (1 - Math.pow(1 - t, 3));
          pctEl.textContent = v.toFixed(0) + '%';
          if (t < 1) requestAnimationFrame(paso); else pctEl.dataset.actual = String(pct);
        })(performance.now());
      } else {
        pctEl.textContent = pct.toFixed(0) + '%';
      }
    }
    var mot = cont.querySelector('[data-motivador]');
    if (mot) mot.textContent = mensajeMotivador(pct, cerrado);
    // Línea «Recaudado $X de $Y esperado» dentro de la tarjeta de avance.
    var linR = cont.querySelector('[data-avance-recaudado]');
    if (linR) linR.textContent = fmtCents(recaudado);
    var linE = cont.querySelector('[data-avance-esperado]');
    if (linE) linE.textContent = fmtCents(esperado);
    cont.dataset.pctActual = String(pct);
    return pct;
  }
  document.querySelectorAll('[data-progress]').forEach(function (cont) { pintarAvance(cont, true); });

  // ---------- Avisos (toast) ----------
  function toast(msg, esError) {
    var wrap = document.getElementById('toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'toast-wrap';
      document.body.appendChild(wrap);
    }
    var t = document.createElement('div');
    t.className = 'toast' + (esError ? ' error' : '');
    t.textContent = msg;
    wrap.appendChild(t);
    setTimeout(function () { t.classList.add('show'); }, 20);
    setTimeout(function () {
      t.classList.remove('show');
      setTimeout(function () { t.remove(); }, 350);
    }, 3600);
  }

  // ---------- Confeti sencillo (solo CSS/JS, sin librerías) ----------
  function lanzarConfeti() {
    var wrap = document.createElement('div');
    wrap.className = 'confeti-wrap';
    var colores = ['#17457e', '#2f9e63', '#f2b01e', '#0d2b52', '#7fb2e8'];
    for (var i = 0; i < 28; i++) {
      var s = document.createElement('span');
      s.style.left = (Math.random() * 100) + '%';
      s.style.background = colores[i % colores.length];
      s.style.animationDelay = (Math.random() * 0.35) + 's';
      s.style.animationDuration = (1.6 + Math.random() * 1.2) + 's';
      if (i % 3 === 0) s.style.borderRadius = '50%';
      wrap.appendChild(s);
    }
    document.body.appendChild(wrap);
    setTimeout(function () { wrap.remove(); }, 3400);
  }
  if (document.querySelector('[data-celebrar]')) {
    setTimeout(lanzarConfeti, 350);
  }

  // ---------- Buscador y filtros de estado en la lista de clientes ----------
  // La define la sección de tarjetas si está en la página; el registro de pago
  // por AJAX la llama tras reemplazar una tarjeta para refrescar conteos.
  var refrescarListaClientes = function () {};
  // Igual que la anterior, pero además limpia el texto del buscador: es la
  // que llaman las operaciones hechas desde la hoja del cliente que lo
  // sacan de los pendientes (pago, «No dio pago», adelanto, condonación),
  // para que al volver a la lista se vean todos los que faltan por
  // registrar sin borrar el nombre a mano (Víctor, 2026-12-03).
  var limpiarBusquedaVentas = function () {};
  (function () {
    // Altura real de la barra superior, para que el buscador fijo no la tape.
    var topbar = document.querySelector('.topbar');
    function fijarAlturaTopbar() {
      if (topbar) document.documentElement.style.setProperty('--topbar-h', topbar.offsetHeight + 'px');
    }
    fijarAlturaTopbar();
    window.addEventListener('resize', fijarAlturaTopbar);

    var lista = document.getElementById('lista-clientes');
    if (!lista) return;
    var inputBuscar = document.getElementById('buscar-cliente');
    var chipsRow = document.getElementById('chips-filtro');
    var sinResultados = document.getElementById('sin-resultados');
    var filtroActivo = 'todos';
    function normalizar(t) {
      return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    }
    // Desde 2026-12-03, «Todos» ya no muestra la lista completa: muestra
    // solo a los clientes SIN registro hoy (los pendientes), para que la
    // lista se vaya acortando conforme avanza la ruta y no estorbe. En
    // cuanto se registra un pago, una marca «No dio pago», un adelanto o
    // una condonación, el cliente sale de «Todos» y se consulta solo en
    // su apartado (Pagaron, No pagaron, Adelantos o Condonaciones); al
    // quitar el registro del día, vuelve a «Todos». El predicado se lee
    // de los mismos data-* con que se pintan las tarjetas: sin pago ni
    // marca hoy (data-status «sin-registrar»), sin condonación de hoy
    // (data-cond) y sin cobertura de adelanto (data-adelanto). El conteo
    // del chip «Todos» usa el mismo predicado, igual que el servidor.
    // Desde 2026-12-30 (Víctor): los NUEVOS (data-nuevo «1»: alta de hoy
    // o desembolso de hoy) quedan FUERA de «Todos» siempre, aunque estén
    // sin registrar; se consultan solo en su apartado «Nuevos».
    function esPendiente(card) {
      return card.getAttribute('data-status') === 'sin-registrar'
        && card.getAttribute('data-cond') !== '1'
        && card.getAttribute('data-adelanto') !== '1'
        && card.getAttribute('data-nuevo') !== '1';
    }
    function aplicarFiltro() {
      // Halo difuminado del apartado activo (pedido de Víctor, 2026-12-03):
      // con «Pagaron», «No pagaron», «Condonaciones» o «Adelantos» activo,
      // las tarjetas llevan un resplandor tenue y difuminado del color de
      // la categoría (la clase va en el contenedor y las reglas están en
      // style.css: #lista-clientes.glow-*). En los demás filtros no hay
      // halo. Como aplicarFiltro se corre al cargar, al cambiar de chip,
      // tras cada registro por AJAX y tras cada refresco en vivo, el
      // efecto se mantiene solo sin recargar.
      lista.classList.remove('glow-pagado', 'glow-nopago', 'glow-cond', 'glow-adelanto');
      var glowClase = { pagado: 'glow-pagado', nopago: 'glow-nopago', condonaciones: 'glow-cond', adelantos: 'glow-adelanto' }[filtroActivo];
      if (glowClase) lista.classList.add(glowClase);
      var q = normalizar(inputBuscar ? inputBuscar.value : '');
      var visibles = 0;
      lista.querySelectorAll('.client-card').forEach(function (card) {
        var okEstado = filtroActivo === 'todos'
          ? esPendiente(card)
          : (filtroActivo === 'criticos'
            ? Number(card.getAttribute('data-faltas') || 0) >= 2
            : filtroActivo === 'nuevos'
              ? card.getAttribute('data-nuevo') === '1'
              : filtroActivo === 'condonaciones'
                ? card.getAttribute('data-cond') === '1'
                : filtroActivo === 'adelantos'
                  ? card.getAttribute('data-adelanto') === '1'
                  : card.getAttribute('data-status') === filtroActivo);
        var okTexto = !q || normalizar(card.getAttribute('data-name')).indexOf(q) !== -1;
        // Al buscar por nombre, la búsqueda manda sobre el apartado
        // activo (Víctor, 2026-12-20): si la clienta ya pagó y está en
        // «Pagaron», aparece aunque el apartado activo sea «Todos», sin
        // tener que cambiar de apartado para encontrarla.
        var show = q ? okTexto : (okEstado && okTexto);
        card.style.display = show ? '' : 'none';
        if (show) visibles++;
      });
      if (sinResultados) {
        sinResultados.hidden = visibles > 0;
        if (visibles === 0) {
          // Con «Todos» vacío porque ya se registró a todos, el mensaje
          // es de cierre del día, no de «sin coincidencias».
          sinResultados.textContent = (filtroActivo === 'todos' && !q && lista.querySelector('.client-card'))
            ? 'Ya no quedan clientes por registrar hoy 🎉'
            : 'Ningún cliente coincide con el filtro.';
        }
      }
    }
    function contarChips() {
      if (!chipsRow) return;
      var conteos = { todos: 0, pagado: 0, nopago: 0, 'sin-registrar': 0, criticos: 0, nuevos: 0, condonaciones: 0, adelantos: 0 };
      lista.querySelectorAll('.client-card').forEach(function (card) {
        if (esPendiente(card)) conteos.todos++;
        var st = card.getAttribute('data-status');
        if (Object.prototype.hasOwnProperty.call(conteos, st)) conteos[st]++;
        if (Number(card.getAttribute('data-faltas') || 0) >= 2) conteos.criticos++;
        if (card.getAttribute('data-nuevo') === '1') conteos.nuevos++;
        if (card.getAttribute('data-cond') === '1') conteos.condonaciones++;
        if (card.getAttribute('data-adelanto') === '1') conteos.adelantos++;
      });
      chipsRow.querySelectorAll('[data-count]').forEach(function (el) {
        var k = el.getAttribute('data-count');
        if (k in conteos) el.textContent = conteos[k];
      });
    }
    // ---------- Ordenar las tarjetas (Víctor, 2026-12-28) ----------
    // Fila «Ordenar por» justo debajo de los chips de Ventas, con tres
    // criterios: más pagos restantes, menos pagos restantes y hora en
    // que se registró el pago del día (el más reciente primero; quien
    // no ha pagado queda al final). El orden se reaplica tras cada
    // refresco para que sobreviva a la actualización en vivo, y tocar
    // el criterio activo lo quita (vuelve el orden normal).
    var ordenRow = document.getElementById('orden-row');
    var ordenActivo = '';
    function aplicarOrden() {
      var cards = Array.prototype.slice.call(lista.querySelectorAll('.client-card'));
      cards.forEach(function (card, i) {
        if (card.getAttribute('data-idx0') === null) card.setAttribute('data-idx0', i);
      });
      if (!ordenActivo) {
        cards.sort(function (a, b) { return Number(a.getAttribute('data-idx0')) - Number(b.getAttribute('data-idx0')); });
      } else if (ordenActivo === 'mas-restan') {
        cards.sort(function (a, b) { return (Number(b.getAttribute('data-restan')) || 0) - (Number(a.getAttribute('data-restan')) || 0) || Number(a.getAttribute('data-idx0')) - Number(b.getAttribute('data-idx0')); });
      } else if (ordenActivo === 'menos-restan') {
        cards.sort(function (a, b) { return (Number(a.getAttribute('data-restan')) || 0) - (Number(b.getAttribute('data-restan')) || 0) || Number(a.getAttribute('data-idx0')) - Number(b.getAttribute('data-idx0')); });
      } else if (ordenActivo === 'hora-pago') {
        cards.sort(function (a, b) {
          var ha = a.getAttribute('data-pagohora') || '';
          var hb = b.getAttribute('data-pagohora') || '';
          if (ha !== hb) return ha < hb ? 1 : -1;
          return Number(a.getAttribute('data-idx0')) - Number(b.getAttribute('data-idx0'));
        });
      }
      // Pagados con adelanto hasta abajo DEL TODO (Víctor, 2026-12-31):
      // quien hoy está cubierto SOLO por la marca de adelanto
      // (data-adelanto «1» y sin pago de dinero hoy, data-pagohora
      // vacío) va DESPUÉS de todo lo demás de la lista, INCLUIDAS las
      // tarjetas de «Venta saldada» que liquidaron hoy, para que en
      // «Pagaron» quede al final absoluto y no se confunda con los que
      // sí pagaron normal (su tarjeta y su sello ya van en naranja,
      // ver style.css). El reparto es en TRES grupos estables (el sort
      // de JS conserva el orden dentro de cada grupo, así cada quien
      // mantiene el orden que traía por el criterio activo o por la
      // ruta): 0 = todos los demás, 1 = venta saldada de hoy, 2 =
      // cubierto solo por adelanto. La saldada se detecta por su PROPIO
      // sello (.cc-status.saldada) y manda sobre la marca de adelanto:
      // una tarjeta que liquidó hoy con pagos es grupo 1 aunque traiga
      // data-adelanto «1» y su data-pagohora venga vacío, así NUNCA
      // cae en el grupo de los de adelanto. Como aplicarOrden corre al
      // cargar, tras cada registro por AJAX y tras cada actualización
      // en vivo, el acomodo se mantiene solo. Es solo presentación y
      // orden: no toca dinero, saldos ni atraso.
      function grupoFinalTarjeta(card) {
        if (card.querySelector('.cc-status.saldada')) return 1;
        if (card.getAttribute('data-adelanto') === '1' && !card.getAttribute('data-pagohora')) return 2;
        return 0;
      }
      cards.sort(function (a, b) { return grupoFinalTarjeta(a) - grupoFinalTarjeta(b); });
      cards.forEach(function (card) { lista.appendChild(card); });
    }
    if (ordenRow) ordenRow.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-orden]');
      if (!btn) return;
      var nuevo = btn.getAttribute('data-orden');
      ordenActivo = (ordenActivo === nuevo) ? '' : nuevo;
      ordenRow.querySelectorAll('.ochip').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-orden') === ordenActivo); });
      aplicarOrden();
    });
    refrescarListaClientes = function () { contarChips(); aplicarFiltro(); aplicarOrden(); };
    limpiarBusquedaVentas = function () {
      if (inputBuscar) inputBuscar.value = '';
      contarChips();
      aplicarFiltro();
    };
    if (inputBuscar) inputBuscar.addEventListener('input', aplicarFiltro);
    if (chipsRow) chipsRow.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-filter]');
      if (!btn) return;
      filtroActivo = btn.getAttribute('data-filter');
      chipsRow.querySelectorAll('.fchip').forEach(function (b) { b.classList.toggle('active', b === btn); });
      aplicarFiltro();
    });
    // Las operaciones que terminan recargando la página («No dio pago» en
    // línea y la condonación) dejan una marca en sessionStorage antes de
    // salir: si viene esa marca, el buscador nace limpio aunque el
    // navegador restaure en el campo el texto que traía al recargar.
    try {
      if (sessionStorage.getItem('rvLimpiarBusqueda')) {
        sessionStorage.removeItem('rvLimpiarBusqueda');
        if (inputBuscar) inputBuscar.value = '';
      }
    } catch (e) {}
    contarChips();
    aplicarFiltro();
    aplicarOrden();
  })();

  // ---------- Ubicación (GPS) para los pagos ----------
  // La ubicación SOLO se pide cuando hace falta de verdad: al abrir la
  // vista «Nuevo pago» o al enviar un pago (ver pintarGpsEstado y el
  // envío de .pay-form). NUNCA al cargar una página: antes se pedía al
  // abrir cualquier apartado y el navegador le preguntaba al usuario en
  // cada navegación (a Antonio, coordinador, le pasaba en todas).
  // Al coordinador NO se le pide ubicación en NINGUNA pantalla, ni
  // siquiera al registrar un pago (desde 2026-12-07 sí puede registrar
  // pagos, pero los suyos quedan sin GPS): para su rol la ubicación
  // está bloqueada por completo.
  var geoCache = null; // última posición conocida del celular: { lat, lng, t }
  var rolActual = document.body ? document.body.getAttribute('data-rol') : null;
  var geoBloqueada = rolActual === 'coordinador' || !navigator.geolocation;
  function geoYaPreguntado() {
    try { return sessionStorage.getItem('cfGeoPreguntado') === '1'; } catch (e) { return false; }
  }
  function geoMarcarPreguntado() {
    try { sessionStorage.setItem('cfGeoPreguntado', '1'); } catch (e) {}
  }
  function geoPedirAhora() {
    navigator.geolocation.getCurrentPosition(function (pos) {
      geoCache = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy || null, t: Date.now() };
    }, function () {}, { enableHighAccuracy: true, timeout: 6000, maximumAge: 60000 });
  }
  function pedirUbicacion() {
    if (geoBloqueada) return;
    // Si el navegador ya resolvió el permiso, se respeta su estado:
    // concedido = la posición se lee en silencio, sin preguntar; negado
    // = no se vuelve a preguntar nunca. Sin resolver ('prompt'), se
    // pregunta como máximo una vez por sesión, y solo desde el flujo de
    // pago que llama a esta función.
    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'geolocation' }).then(function (st) {
        if (st.state === 'granted') { geoPedirAhora(); return; }
        if (st.state === 'denied') { geoMarcarPreguntado(); return; }
        if (geoYaPreguntado()) return;
        geoMarcarPreguntado();
        geoPedirAhora();
      }).catch(function () {
        if (geoYaPreguntado()) return;
        geoMarcarPreguntado();
        geoPedirAhora();
      });
      return;
    }
    // Sin Permissions API (Safari antiguo): una sola pregunta por sesión.
    if (geoYaPreguntado()) return;
    geoMarcarPreguntado();
    geoPedirAhora();
  }

  // ---------- Resumen de carteras: abrir/cerrar sin perder el lugar ----------
  // Al abrir o cerrar una caja desde el «Resumen de carteras», Víctor
  // trabaja todas las carteras en una sola pasada y la tarjeta que está
  // atendiendo suele quedar hasta abajo: la recarga normal lo regresaba
  // hasta arriba y perdía su lugar (Víctor, 2026-12-07). Ahora, en el
  // PANEL, el envío se hace en segundo plano y solo se re-pinta la
  // tarjeta de esa cartera (y los totales globales), sin recargar la
  // página ni mover el scroll; el aviso de la acción llega como toast.
  // En el DETALLE de una cartera, y como respaldo si el envío en
  // segundo plano falla, se guarda la posición del scroll y se restaura
  // al volver, para quedar exactamente donde estaba.
  (function () {
    var RE_RESUMEN = /^\/resumen-carteras(\/\d+)?$/;
    var CLAVE = 'scrollCajaResumen';
    function guardarPos() {
      try {
        sessionStorage.setItem(CLAVE, JSON.stringify({ path: location.pathname, y: window.scrollY || 0 }));
      } catch (e) {}
    }
    function restaurarPos() {
      var datos = null;
      try { datos = JSON.parse(sessionStorage.getItem(CLAVE) || 'null'); } catch (e) {}
      if (!datos || datos.path !== location.pathname) return;
      try { sessionStorage.removeItem(CLAVE); } catch (e) {}
      if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
      var y = Number(datos.y) || 0;
      var aplicar = function () { window.scrollTo(0, y); };
      aplicar();
      requestAnimationFrame(aplicar);
      window.addEventListener('load', aplicar);
      setTimeout(aplicar, 350);
    }
    if (RE_RESUMEN.test(location.pathname)) restaurarPos();

    document.addEventListener('submit', function (e) {
      var form = e.target;
      if (e.defaultPrevented || !form || !form.action) return;
      var m = String(form.action).match(/\/cartera\/(\d+)\/(abrir-caja|cerrar-dia)(?:[?#]|$)/);
      if (!m) return;
      var volver = form.querySelector('input[name="volver"]');
      if (!volver || !RE_RESUMEN.test(volver.value || '')) return;
      guardarPos(); // respaldo: si toca recargar, la posición se restaura al cargar
      if (volver.value !== '/resumen-carteras' || !window.fetch || !window.DOMParser) return;
      var tarjeta = form.closest('.rc-card');
      if (!tarjeta) return;
      e.preventDefault();
      var id = m[1];
      var botones = form.querySelectorAll('button');
      botones.forEach(function (b) { b.disabled = true; });
      // El cuerpo va urlencoded, como el envío normal del formulario y
      // como ya hace el registro de pagos: con FormData (multipart) el
      // servidor no lee los campos y rechaza la petición.
      var datosCaja = new URLSearchParams(new FormData(form));
      fetch(form.action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: datosCaja.toString(),
        credentials: 'same-origin',
      })
        .then(function (r) { return r.text(); })
        .then(function (html) {
          var doc = new DOMParser().parseFromString(html, 'text/html');
          var nueva = doc.querySelector('.rc-card[data-cartera-id="' + id + '"]');
          if (!nueva) throw new Error('sin tarjeta');
          var flash = doc.querySelector('.flash');
          var totalesNuevos = doc.querySelector('#rc-totales');
          var totalesAqui = document.querySelector('#rc-totales');
          tarjeta.replaceWith(document.importNode(nueva, true));
          if (totalesNuevos && totalesAqui) totalesAqui.replaceWith(document.importNode(totalesNuevos, true));
          try { sessionStorage.removeItem(CLAVE); } catch (e2) {}
          if (flash) toast(flash.textContent.trim(), flash.classList.contains('error'));
        })
        .catch(function () {
          // Respaldo: envío normal; la posición guardada se restaura al cargar.
          HTMLFormElement.prototype.submit.call(form);
        });
    });
  })();

  // ---------- Hoja de opciones del cliente (al tocar su tarjeta) ----------
  var sheetEl = document.getElementById('client-sheet');
  var sheetOverlay = document.getElementById('sheet-overlay');
  function cerrarHojaCliente() {
    if (!sheetEl) return;
    salirVistaPago();
    sheetEl.hidden = true;
    if (sheetOverlay) sheetOverlay.hidden = true;
    document.body.classList.remove('sheet-open');
  }
  function abrirHojaCliente(card) {
    if (!sheetEl) return;
    var data = card.querySelector('.sheet-data');
    if (!data) return;
    var titulo = document.getElementById('sheet-title');
    var sub = document.getElementById('sheet-sub');
    var body = document.getElementById('sheet-body');
    var nombre = card.querySelector('.cc-name');
    if (titulo) titulo.textContent = nombre ? nombre.textContent : 'Cliente';
    if (sub) sub.textContent = card.getAttribute('data-resumen') || '';
    body.innerHTML = '';
    var clon = data.cloneNode(true);
    clon.hidden = false;
    body.appendChild(clon);
    // La hoja siempre abre en la vista de opciones, con su encabezado normal.
    sheetEl.classList.remove('pago-mode');
    sheetEl.removeAttribute('data-titulo-opciones');
    sheetEl.removeAttribute('data-sub-opciones');
    var back0 = document.getElementById('sheet-back');
    var save0 = document.getElementById('sheet-save');
    var close0 = document.getElementById('sheet-close');
    if (back0) back0.hidden = true;
    if (save0) save0.hidden = true;
    if (close0) close0.hidden = false;
    sheetEl.hidden = false;
    if (sheetOverlay) sheetOverlay.hidden = false;
    document.body.classList.add('sheet-open');
  }
  if (sheetEl) {
    document.addEventListener('click', function (e) {
      if (!e.target.closest) return;
      var card = e.target.closest('.client-card');
      if (!card) return;
      if (e.target.closest('a, button, input, select, textarea, form, details, label, summary')) return;
      abrirHojaCliente(card);
    });
    var btnCerrarHoja = document.getElementById('sheet-close');
    var btnCancelarHoja = document.getElementById('sheet-cancel');
    if (btnCerrarHoja) btnCerrarHoja.addEventListener('click', cerrarHojaCliente);
    if (btnCancelarHoja) btnCancelarHoja.addEventListener('click', cerrarHojaCliente);
    if (sheetOverlay) sheetOverlay.addEventListener('click', cerrarHojaCliente);
  }

  // ---------- Vista «Nuevo pago» dentro de la hoja del cliente ----------
  // La hoja abre en la vista de opciones; «Registrar pago» la convierte en
  // una pantalla completa y limpia (como la app de referencia que mostró
  // Víctor): resumen del crédito, tipo de pago, pago total, adelantar
  // cuotas con botones − / +, valor, fecha, descripción y estado del GPS.
  // El formulario es el mismo de siempre (mismas clases y campos), así que
  // el registro en vivo, el GPS y el modo sin conexión no cambian.
  function hojaPagoForm() {
    var body = document.getElementById('sheet-body');
    return body ? body.querySelector('.pay-form') : null;
  }
  function pintarGpsEstado(form) {
    if (!form) return;
    var el = form.querySelector('.gps-estado');
    if (!el) return;
    if (geoBloqueada && rolActual === 'coordinador') {
      el.textContent = 'Tu rol no registra ubicación: el pago se guarda sin GPS.';
      return;
    }
    if (geoCache) {
      el.textContent = '✅ Ubicación GPS lista' + (geoCache.acc ? ' (±' + Math.round(geoCache.acc) + ' m de precisión)' : '');
    } else {
      el.textContent = 'Buscando ubicación… se guardará con el pago si el celular la comparte.';
      pedirUbicacion();
      // La posición puede llegar en milisegundos (permiso ya concedido):
      // se repinta pronto y otra vez a los 2.6 s por si el GPS tardó.
      setTimeout(function () { if (geoCache) pintarGpsEstado(form); }, 700);
      setTimeout(function () { if (geoCache) pintarGpsEstado(form); }, 2600);
    }
  }
  function sincronizarStepper(form, n) {
    var cuota = Number(form.getAttribute('data-cuota-cents')) || 0;
    var saldo = Number(form.getAttribute('data-saldo-cents')) || 0;
    if (!cuota) return;
    var maxN = Math.max(1, Math.ceil(saldo / cuota));
    n = Math.min(maxN, Math.max(1, n || 1));
    var monto = Math.min(n * cuota, saldo);
    var inp = form.querySelector('.pago-monto');
    if (inp) inp.value = (monto / 100).toFixed(2);
    var nEl = form.querySelector('[data-step-n]');
    if (nEl) nEl.textContent = n;
    var uEl = form.querySelector('.step-u');
    if (uEl) uEl.textContent = n === 1 ? 'CUOTA' : 'CUOTAS';
    var tEl = form.querySelector('[data-step-total]');
    if (tEl) tEl.textContent = n + ' × ' + fmtCents(cuota) + ' = ' + fmtCents(monto);
    var tg = form.querySelector('.pago-total-toggle');
    if (tg) tg.checked = monto >= saldo;
    form.setAttribute('data-n-cuotas', n);
  }
  // La hoja tiene varias vistas: opciones (la inicial), pago y condonar
  // (pantallas completas con encabezado azul), y los paneles «Más
  // opciones» e «Información de la venta». vistaHoja dice cuál se ve.
  var vistaHoja = 'opciones';
  function mostrarVistaHoja(nombre) {
    var body = document.getElementById('sheet-body');
    if (!body) return;
    var vistas = body.querySelectorAll('.sheet-view');
    for (var i = 0; i < vistas.length; i++) {
      vistas[i].hidden = !vistas[i].classList.contains('sheet-view-' + nombre);
    }
    vistaHoja = nombre;
  }
  function encabezadoHojaNormal() {
    if (!sheetEl) return;
    sheetEl.classList.remove('pago-mode');
    var titulo = document.getElementById('sheet-title');
    var sub = document.getElementById('sheet-sub');
    if (titulo && sheetEl.getAttribute('data-titulo-opciones')) titulo.textContent = sheetEl.getAttribute('data-titulo-opciones');
    if (sub && sheetEl.getAttribute('data-titulo-opciones')) sub.textContent = sheetEl.getAttribute('data-sub-opciones') || '';
    var back = document.getElementById('sheet-back');
    var save = document.getElementById('sheet-save');
    var close = document.getElementById('sheet-close');
    if (back) back.hidden = true;
    if (save) save.hidden = true;
    if (close) close.hidden = false;
  }
  function encabezadoHojaPantalla(tituloTxt) {
    if (!sheetEl) return;
    var titulo = document.getElementById('sheet-title');
    var sub = document.getElementById('sheet-sub');
    if (titulo && !sheetEl.getAttribute('data-titulo-opciones')) {
      sheetEl.setAttribute('data-titulo-opciones', titulo.textContent || '');
      sheetEl.setAttribute('data-sub-opciones', sub ? sub.textContent || '' : '');
    }
    sheetEl.classList.add('pago-mode');
    sheetEl.scrollTop = 0;
    if (titulo) titulo.textContent = tituloTxt;
    if (sub) sub.textContent = sheetEl.getAttribute('data-titulo-opciones') || '';
    var back = document.getElementById('sheet-back');
    var save = document.getElementById('sheet-save');
    var close = document.getElementById('sheet-close');
    if (back) back.hidden = false;
    if (save) save.hidden = false;
    if (close) close.hidden = true;
  }
  function entrarVistaPago() {
    var form = hojaPagoForm();
    if (!form || !sheetEl) return;
    mostrarVistaHoja('pago');
    encabezadoHojaPantalla('Nuevo pago');
    sincronizarStepper(form, Number(form.getAttribute('data-n-cuotas')) || 1);
    pintarGpsEstado(form);
  }
  function salirVistaPago() {
    if (!sheetEl) return;
    mostrarVistaHoja('opciones');
    encabezadoHojaNormal();
  }
  function entrarVistaMas() {
    if (!sheetEl) return;
    mostrarVistaHoja('mas');
    encabezadoHojaNormal();
    sheetEl.scrollTop = 0;
  }
  function entrarVistaInfo() {
    if (!sheetEl) return;
    mostrarVistaHoja('info');
    encabezadoHojaNormal();
    sheetEl.scrollTop = 0;
  }
  function hojaAdelantoForm() {
    var body = document.getElementById('sheet-body');
    return body ? body.querySelector('.adelanto-form') : null;
  }
  function entrarVistaAdelanto() {
    var form = hojaAdelantoForm();
    if (!form || !sheetEl) return;
    mostrarVistaHoja('adelanto');
    encabezadoHojaPantalla('Nuevo adelanto');
  }
  function hojaCondonarForm() {
    var body = document.getElementById('sheet-body');
    return body ? body.querySelector('.condonar-form') : null;
  }
  function entrarVistaCondonar() {
    var form = hojaCondonarForm();
    if (!form || !sheetEl) return;
    mostrarVistaHoja('condonar');
    encabezadoHojaPantalla('Condonar deuda');
  }
  function hojaEditarVentaForm() {
    var body = document.getElementById('sheet-body');
    return body ? body.querySelector('.venta-editar-form') : null;
  }
  function entrarVistaEditarVenta() {
    var form = hojaEditarVentaForm();
    if (!form || !sheetEl) return;
    mostrarVistaHoja('editarventa');
    encabezadoHojaPantalla('Editar venta');
    actualizarResumenEditarVenta(form);
  }
  // «Editar pago» (Víctor, 2026-12-16): UN SOLO menú — el mismo de
  // «Registrar pago» — precargado con el pago de hoy; lo capturado ahí
  // REEMPLAZA el pago (la ruta /pago/:id/editar ajusta el saldo por la
  // diferencia), nunca se suma un segundo monto. Cada pago editable
  // trae su propia vista (normalmente es uno: el registro único del
  // día), así que la vista se muestra por su data-editar-vista en vez
  // de por la clase genérica de mostrarVistaHoja.
  var hojaEditarPagoActual = null;
  function hojaEditarPagoForm(id) {
    var body = document.getElementById('sheet-body');
    return body ? body.querySelector('.editarpago-form[data-editar-form="' + id + '"]') : null;
  }
  function pintarStepperEditarPago(form) {
    // El monto del pago puede no ser un número exacto de cuotas (un
    // pago parcial): el stepper se pinta SIN tocar el valor; solo si
    // el monto ya es cuotas exactas se sincroniza como en el menú de
    // pago normal. Si el asesor mueve el stepper o escribe a mano, los
    // manejadores de siempre toman el control.
    var cuota = Number(form.getAttribute('data-cuota-cents')) || 0;
    var saldo = Number(form.getAttribute('data-saldo-cents')) || 0;
    var inp = form.querySelector('.pago-monto');
    var monto = inp ? Math.round((parseFloat(inp.value || '0') || 0) * 100) : 0;
    if (!cuota) return;
    var maxN = Math.max(1, Math.ceil(saldo / cuota));
    var n = Math.min(maxN, Math.max(1, Math.round(monto / cuota)));
    if (monto === Math.min(n * cuota, saldo)) { sincronizarStepper(form, n); return; }
    form.setAttribute('data-n-cuotas', n);
    var nEl = form.querySelector('[data-step-n]');
    if (nEl) nEl.textContent = n;
    var uEl = form.querySelector('.step-u');
    if (uEl) uEl.textContent = n === 1 ? 'CUOTA' : 'CUOTAS';
    var tEl = form.querySelector('[data-step-total]');
    if (tEl) tEl.textContent = 'Valor escrito a mano: ' + fmtCents(monto);
    var tg = form.querySelector('.pago-total-toggle');
    if (tg) tg.checked = monto >= saldo;
  }
  function entrarVistaEditarPago(id) {
    var form = hojaEditarPagoForm(id);
    if (!form || !sheetEl) return;
    var body = document.getElementById('sheet-body');
    var vistas = body.querySelectorAll('.sheet-view');
    for (var i = 0; i < vistas.length; i++) vistas[i].hidden = true;
    var vista = form.closest('.sheet-view');
    if (vista) vista.hidden = false;
    vistaHoja = 'editarpago';
    hojaEditarPagoActual = form;
    encabezadoHojaPantalla('Editar pago');
    pintarStepperEditarPago(form);
  }
  // Resumen en vivo del formulario «Editar venta»: la misma cuenta de
  // la Nueva Venta (total = monto × factor, pago = total ÷ nº de
  // pagos), con el factor del crédito cuando conserva su tipo y trae
  // tasa preferencial, y el saldo que resultaría tras la edición
  // (total nuevo menos lo ya pagado y condonado, que se conserva).
  function evSumarDias(ymd, n) {
    var p = String(ymd || '').split('-').map(Number);
    if (p.length !== 3 || !p[0]) return null;
    var dt = new Date(Date.UTC(p[0], p[1] - 1, p[2], 12, 0, 0));
    dt.setUTCDate(dt.getUTCDate() + n);
    return dt;
  }
  function evFmtCorta(dt) {
    if (!dt) return '—';
    var d = String(dt.getUTCDate()).padStart(2, '0');
    var m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    return d + '/' + m + '/' + dt.getUTCFullYear();
  }
  function actualizarResumenEditarVenta(form) {
    if (!form) return;
    var montoInp = form.querySelector('.ev-monto');
    var monto = montoInp ? parseFloat(montoInp.value) : 0;
    // El servidor guarda el monto cerrado al peso entero: el resumen
    // muestra esa misma cifra para que lo visto sea lo que se guarda.
    var netoCents = (monto && monto > 0) ? Math.round(monto) * 100 : 0;
    var tipoSel = form.querySelector('.ev-tipo');
    var tipoKey = tipoSel ? tipoSel.value : (form.getAttribute('data-tipo-actual') || 'semanal');
    var tc = TIPOS_CF[tipoKey] || TIPOS_CF.semanal;
    var factor = tc.factor;
    var tasaTxt = tc.tasaTxt;
    var pref = parseFloat(form.getAttribute('data-factor-pref'));
    if (tipoKey === form.getAttribute('data-tipo-actual') && pref > 0) {
      factor = pref;
      tasaTxt = String(Math.round((pref - 1) * 1000) / 10).replace(/\.0$/, '') + '%';
    }
    var totalCents = Math.round(netoCents * factor);
    var cuotaCents = Math.round(totalCents / tc.pagos);
    var pagado = Number(form.getAttribute('data-pagado-cents')) || 0;
    var condonado = Number(form.getAttribute('data-condonado-cents')) || 0;
    var saldoNuevo = totalCents - pagado - condonado;
    function poner(cls, txt) { var el = form.querySelector(cls); if (el) el.textContent = txt; }
    poner('.ev-neto', fmtCents(netoCents));
    poner('.ev-interes', fmtCents(totalCents - netoCents));
    poner('.ev-interes-label', 'Interés (' + tasaTxt + ')');
    poner('.ev-total', fmtCents(totalCents));
    poner('.ev-cuotas', tc.pagos + ' pagos de ' + fmtCents(cuotaCents));
    poner('.ev-saldo', fmtCents(saldoNuevo));
    // Primera cuota: el siguiente día de pago según el tipo y el/los
    // día(s) elegidos, a partir de la fecha de desembolso del formulario.
    var fechaInp = form.querySelector('.ev-fecha');
    var dias = [];
    if (tipoKey === 'diario') dias = [1, 2, 3, 4, 5];
    else {
      var d1El = form.querySelector('[name="dia_pago"]');
      var d1 = d1El ? parseInt(d1El.value, 10) : NaN;
      if (d1 >= 1 && d1 <= 5) dias.push(d1);
      if (tipoKey === '2x15') {
        var d2El = form.querySelector('[name="dia_pago2"]');
        var d2 = d2El ? parseInt(d2El.value, 10) : NaN;
        if (d2 >= 1 && d2 <= 5) dias.push(d2);
      }
    }
    var primera = null;
    if (fechaInp && fechaInp.value && dias.length) {
      for (var i = 1; i <= 7 && !primera; i++) {
        var cand = evSumarDias(fechaInp.value, i);
        if (cand && dias.indexOf(cand.getUTCDay()) >= 0) primera = cand;
      }
    }
    if (!primera && fechaInp && fechaInp.value) primera = evSumarDias(fechaInp.value, 7);
    poner('.ev-primera', evFmtCorta(primera));
    var dia1Card = form.querySelector('.ev-dia1-card');
    var dia2Card = form.querySelector('.ev-dia2-card');
    if (dia1Card) dia1Card.hidden = (tipoKey === 'diario');
    if (dia2Card) dia2Card.hidden = (tipoKey !== '2x15');
    var dia1Label = form.querySelector('.ev-dia1-label');
    if (dia1Label) dia1Label.textContent = tipoKey === '2x15' ? 'Primer día de pago' : 'Día de pago del cliente';
  }
  // Atajos de la condonación: 1 pago, 2 pagos o todo el saldo cargan el
  // monto; escribir el valor a mano quita la marca de los atajos.
  function pintarAtajoCondonar(form, cual) {
    var botones = form.querySelectorAll('.cond-atajo');
    botones.forEach(function (b) { b.classList.toggle('activo', b.getAttribute('data-cond') === cual); });
  }
  function aplicarAtajoCondonar(form, cual) {
    var cuota = Number(form.getAttribute('data-cuota-cents')) || 0;
    var saldo = Number(form.getAttribute('data-saldo-cents')) || 0;
    var monto = cual === '1' ? Math.min(cuota, saldo)
      : cual === '2' ? Math.min(2 * cuota, saldo)
      : saldo;
    var inp = form.querySelector('.condonar-monto');
    if (inp) inp.value = (monto / 100).toFixed(2);
    pintarAtajoCondonar(form, cual);
  }
  var btnBackHoja = document.getElementById('sheet-back');
  if (btnBackHoja) btnBackHoja.addEventListener('click', function () {
    // Desde «Condonar deuda» y «Editar venta» se vuelve a «Más
    // opciones»; desde «Nuevo pago», a las opciones del cliente.
    if (vistaHoja === 'condonar' || vistaHoja === 'editarventa') entrarVistaMas();
    else salirVistaPago();
  });
  var btnSaveHoja = document.getElementById('sheet-save');
  if (btnSaveHoja) btnSaveHoja.addEventListener('click', function () {
    if (vistaHoja === 'condonar') {
      var formC = hojaCondonarForm();
      if (!formC) return;
      var btnC = formC.querySelector('.condonar-guardar');
      if (btnC) btnC.click();
      return;
    }
    if (vistaHoja === 'editarventa') {
      var formV = hojaEditarVentaForm();
      if (!formV) return;
      var btnV = formV.querySelector('.venta-editar-guardar');
      if (btnV) btnV.click();
      return;
    }
    if (vistaHoja === 'editarpago') {
      var formEP = hojaEditarPagoActual;
      if (!formEP) return;
      var btnEP = formEP.querySelector('.pago-guardar');
      if (btnEP) btnEP.click();
      return;
    }
    if (vistaHoja === 'adelanto') {
      var formA2 = hojaAdelantoForm();
      if (!formA2) return;
      var btnA = formA2.querySelector('.adelanto-guardar');
      if (btnA) btnA.click();
      return;
    }
    var form = hojaPagoForm();
    if (!form) return;
    var btn = form.querySelector('.pago-guardar');
    if (btn) btn.click();
  });
  document.addEventListener('click', function (e) {
    if (!e.target.closest) return;
    if (e.target.closest('.abrir-pago')) { entrarVistaPago(); return; }
    if (e.target.closest('.abrir-adelanto')) { entrarVistaAdelanto(); return; }
    if (e.target.closest('.abrir-mas')) { entrarVistaMas(); return; }
    if (e.target.closest('.abrir-info')) { entrarVistaInfo(); return; }
    if (e.target.closest('.abrir-condonar')) { entrarVistaCondonar(); return; }
    if (e.target.closest('.abrir-editar-venta')) { entrarVistaEditarVenta(); return; }
    var emBtn = e.target.closest('.abrir-editar-mov');
    if (emBtn) {
      var formEm = document.querySelector('.editar-mov-form[data-editar-mov="' + emBtn.getAttribute('data-editar-mov') + '"]');
      if (formEm) formEm.hidden = !formEm.hidden;
      return;
    }
    var edBtn = e.target.closest('.abrir-editar-pago');
    if (edBtn) { entrarVistaEditarPago(edBtn.getAttribute('data-editar-pago')); return; }
    if (e.target.closest('.volver-opciones')) { salirVistaPago(); return; }
    if (e.target.closest('.volver-mas')) { entrarVistaMas(); return; }
    var atajo = e.target.closest('.cond-atajo');
    if (atajo) {
      var formA = atajo.closest('.condonar-form');
      if (formA) aplicarAtajoCondonar(formA, atajo.getAttribute('data-cond'));
      return;
    }
    var step = e.target.closest('.step-btn');
    if (step) {
      var form = step.closest('.pay-form, .editarpago-form');
      if (form) sincronizarStepper(form, (Number(form.getAttribute('data-n-cuotas')) || 1) + Number(step.getAttribute('data-step')));
    }
  });
  document.addEventListener('input', function (e) {
    var inp = e.target;
    if (!inp.classList || !inp.classList.contains('condonar-monto')) return;
    var form = inp.closest('.condonar-form');
    if (form) pintarAtajoCondonar(form, '');
  });
  // Resumen en vivo de «Editar venta»: se recalcula al escribir el
  // monto o cambiar la fecha, el tipo o los días de pago del formulario.
  document.addEventListener('input', function (e) {
    var inp = e.target;
    if (!inp.classList || !inp.closest) return;
    if (!(inp.classList.contains('ev-monto') || inp.classList.contains('ev-fecha'))) return;
    var formV = inp.closest('.venta-editar-form');
    if (formV) actualizarResumenEditarVenta(formV);
  });
  document.addEventListener('change', function (e) {
    var inp = e.target;
    if (!inp.classList || !inp.closest) return;
    if (!(inp.classList.contains('ev-tipo') || inp.classList.contains('ev-dia-pago') || inp.classList.contains('ev-dia-pago2') || inp.classList.contains('ev-fecha'))) return;
    var formV = inp.closest('.venta-editar-form');
    if (formV) actualizarResumenEditarVenta(formV);
  });
  document.addEventListener('change', function (e) {
    var tg = e.target;
    if (!tg.classList || !tg.classList.contains('pago-total-toggle')) return;
    var form = tg.closest('.pay-form, .editarpago-form');
    if (!form) return;
    if (tg.checked) {
      var cuota = Number(form.getAttribute('data-cuota-cents')) || 0;
      var saldo = Number(form.getAttribute('data-saldo-cents')) || 0;
      sincronizarStepper(form, cuota ? Math.max(1, Math.ceil(saldo / cuota)) : 1);
    } else {
      sincronizarStepper(form, 1);
    }
  });
  document.addEventListener('input', function (e) {
    var inp = e.target;
    if (!inp.classList || !inp.classList.contains('pago-monto')) return;
    var form = inp.closest('.pay-form, .editarpago-form');
    if (!form) return;
    var cuota = Number(form.getAttribute('data-cuota-cents')) || 0;
    var saldo = Number(form.getAttribute('data-saldo-cents')) || 0;
    var cents = Math.round(parseFloat(inp.value || '0') * 100) || 0;
    var n = cuota ? Math.min(Math.max(1, Math.ceil(saldo / cuota)), Math.max(1, Math.round(cents / cuota))) : 1;
    form.setAttribute('data-n-cuotas', n);
    var nEl = form.querySelector('[data-step-n]');
    if (nEl) nEl.textContent = n;
    var uEl = form.querySelector('.step-u');
    if (uEl) uEl.textContent = n === 1 ? 'CUOTA' : 'CUOTAS';
    var tEl = form.querySelector('[data-step-total]');
    if (tEl) tEl.textContent = 'Valor escrito a mano: ' + fmtCents(cents);
    var tg2 = form.querySelector('.pago-total-toggle');
    if (tg2) tg2.checked = cents >= saldo && cents > 0;
  });

  // ---------- Formulario de nuevo movimiento (pantalla completa) ----------
  var movAdd = document.getElementById('mov-add');
  var movOverlay = document.getElementById('mov-overlay');
  if (movAdd && movOverlay) {
    movAdd.addEventListener('click', function () { movOverlay.hidden = false; document.body.classList.add('sheet-open'); });
    var movCancel = document.getElementById('mov-cancel');
    if (movCancel) movCancel.addEventListener('click', function () { movOverlay.hidden = true; document.body.classList.remove('sheet-open'); });
  }

  // ---------- Alta de persona sin crédito en «Clientes» (botón «+») ----------
  var personaAdd = document.getElementById('persona-add');
  var personaOverlay = document.getElementById('persona-overlay');
  if (personaAdd && personaOverlay) {
    personaAdd.addEventListener('click', function () { personaOverlay.hidden = false; document.body.classList.add('sheet-open'); });
    var personaCancel = document.getElementById('persona-cancel');
    if (personaCancel) personaCancel.addEventListener('click', function () { personaOverlay.hidden = true; document.body.classList.remove('sheet-open'); });
  }

  // ---------- Guardar la ubicación del cliente (formulario de Editar) ----------
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.classList || !form.classList.contains('ubicacion-form')) return;
    if (form.dataset.listo === '1') return; // segundo paso: ya trae coordenadas
    e.preventDefault();
    if (!navigator.geolocation) { alert('Este celular no puede compartir ubicación.'); return; }
    var btn = form.querySelector('button[type="submit"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Obteniendo ubicación…'; }
    navigator.geolocation.getCurrentPosition(function (pos) {
      form.querySelector('.ubi-lat').value = pos.coords.latitude;
      form.querySelector('.ubi-lng').value = pos.coords.longitude;
      form.dataset.listo = '1';
      form.submit();
    }, function () {
      if (btn) { btn.disabled = false; btn.textContent = 'Guardar mi ubicación actual como la del cliente'; }
      alert('No se pudo obtener tu ubicación. Revisa que el GPS esté activado y acepta el permiso.');
    }, { enableHighAccuracy: true, timeout: 10000 });
  });

  // ---------- Registrar pago sin recargar la página ----------
  function actualizarTotales(st) {
    var mapa = { recaudado: st.recaudado, esperado: st.esperado, desembolsado: st.desembolsado, saldo: st.saldoPorRecaudar };
    Object.keys(mapa).forEach(function (k) {
      var el = document.querySelector('[data-stat="' + k + '"]');
      if (el) animarDinero(el, Number(el.dataset.currentCents || 0), mapa[k], 700);
    });
    // La barra de avance vive solo en el menú lateral (drawer): al registrar
    // un pago se actualiza ahí sin recargar.
    var cont = document.querySelector('.drawer-avance[data-progress]');
    if (cont) {
      var pctAntes = Number(cont.dataset.pctActual || 0);
      cont.setAttribute('data-recaudado-cents', String(st.recaudado));
      cont.setAttribute('data-esperado-cents', String(st.esperado));
      cont.setAttribute('data-cerrado', st.cerrado ? '1' : '0');
      var pctDespues = pintarAvance(cont, true);
      if (pctAntes < 100 && pctDespues >= 100) lanzarConfeti();
    }
    // Mora por saldo: si un cliente marcado «No dio pago» registra pago, su
    // marca se quita y el indicador baja al momento, sin recargar.
    var moraCard = document.querySelector('[data-mora-card]');
    if (moraCard && typeof st.moraSaldoCents === 'number') {
      var hayMora = st.moraSaldoCents > 0;
      var mp = moraCard.querySelector('[data-mora-pct]');
      if (mp) mp.textContent = (hayMora ? Number(st.pctMoraSaldo).toFixed(1) : '0') + '%';
      var md = moraCard.querySelector('[data-mora-detalle]');
      if (md) md.textContent = hayMora
        ? (fmtCents(st.moraSaldoCents) + ' en mora · ' + st.moraClientes + (st.moraClientes === 1 ? ' cliente' : ' clientes'))
        : 'Sin mora';
      moraCard.classList.toggle('mora-on', hayMora);
    }
    // Total recaudado del día en el encabezado de Ventas: un solo monto
    // (efectivo + transferencia sumados). El desglose por forma de pago
    // ya no va en ese encabezado; vive en el Corte y en el Resumen, y
    // las bandas del menú lateral se refrescan abajo con dineroMapa.
    var fR = document.querySelector('[data-forma="recaudado"]');
    if (fR && typeof st.recaudado === 'number') fR.textContent = fmtCents(st.recaudado);
    // Desglose del encabezado de Ventas, junto al total: efectivo y
    // transferencia del día (Víctor, 2026-12-08).
    var fEf = document.querySelector('[data-forma="efectivo"]');
    if (fEf && typeof st.recaudadoEfectivo === 'number') fEf.textContent = fmtCents(st.recaudadoEfectivo);
    var fTr = document.querySelector('[data-forma="transferencia"]');
    if (fTr && typeof st.recaudadoTransferencia === 'number') fTr.textContent = fmtCents(st.recaudadoTransferencia);
    // «Pagos hoy: X de Y» del recuadro de Ventas (vino degradado, opción 5
    // elegida por Víctor el 2026-12-28): los mismos conteos vivos del
    // Corte (clientes que ya pagaron de los que hoy les toca).
    var fPg = document.querySelector('[data-forma="pagaron"]');
    if (fPg && typeof st.pagaronClientes === 'number') fPg.textContent = String(st.pagaronClientes);
    var fEs = document.querySelector('[data-forma="esperados"]');
    if (fEs && typeof st.esperadosHoy === 'number') fEs.textContent = String(st.esperadosHoy);
    // Bloque «DINERO DEL DÍA» del menú lateral: las bandas de colores se
    // refrescan en vivo con el pago (recaudado, efectivo, transferencia,
    // desembolsado, movimientos manuales y saldo de caja).
    var dineroMapa = {
      recaudado: st.recaudado,
      efectivo: st.recaudadoEfectivo,
      transferencia: st.recaudadoTransferencia,
      desembolsado: st.desembolsado,
      ingman: st.ingMan,
      egrman: st.egrMan,
      saldo: st.saldoCaja
    };
    Object.keys(dineroMapa).forEach(function (k) {
      var v = dineroMapa[k];
      if (typeof v !== 'number') return;
      var el = document.querySelector('[data-dinero="' + k + '"]');
      if (el) animarDinero(el, Number(el.dataset.currentCents || 0), v, 700);
    });
    // La banda del total cambia de color si el saldo de caja queda negativo.
    var bandaTotal = document.querySelector('.dband.total');
    if (bandaTotal && typeof st.saldoCaja === 'number') bandaTotal.classList.toggle('neg', st.saldoCaja < 0);
    // Lista del sub-apartado «MOVIMIENTOS»: el servidor manda el HTML ya
    // renderizado de los movimientos manuales del día y se re-pinta tal
    // cual, sin recargar (las bandas de Ingresos/Egresos ya se animaron
    // arriba con ingman/egrman).
    if (typeof st.movimientosHtml === 'string') {
      document.querySelectorAll('[data-mov-lista]').forEach(function (el) { el.innerHTML = st.movimientosHtml; });
    }
  }

  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.classList || !form.classList.contains('pay-form')) return;
    e.preventDefault();
    var yAntes = window.scrollY || document.documentElement.scrollTop || 0;
    var card = form.closest('.client-card');
    if (!card && form.getAttribute('data-cliente')) {
      card = document.querySelector('.client-card[data-client-id="' + form.getAttribute('data-cliente') + '"]');
    }
    var submitter = e.submitter;
    if (!submitter) {
      // Envío con Enter: si hay cantidad escrita se registra esa; si no, cuota completa.
      var montoInput = form.querySelector('input[name="monto"]');
      submitter = form.querySelector('button[value="monto"]')
        || form.querySelector('button[value="cuota"]');
    }
    var latInput = form.querySelector('.pago-lat');
    var lngInput = form.querySelector('.pago-lng');
    if (latInput && lngInput) {
      if (geoCache) { latInput.value = geoCache.lat; lngInput.value = geoCache.lng; }
      if (!geoCache || Date.now() - geoCache.t > 5 * 60 * 1000) pedirUbicacion();
    }
    var datos = new URLSearchParams(new FormData(form));
    if (submitter && submitter.name) datos.set(submitter.name, submitter.value);
    datos.set('ajax', '1');
    var botones = form.querySelectorAll('button');
    botones.forEach(function (b) { b.disabled = true; });
    fetch(form.action, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: datos.toString(),
    })
      .then(function (r) {
        return r.json()
          .then(function (j) { j.__status = r.status; return j; })
          .catch(function () { return { ok: false, __status: r.status, __ilegible: true }; });
      })
      .then(function (data) {
        if (!data.ok && (data.__ilegible || (data.__status && data.__status >= 500))) {
          // El servidor respondió con una pantalla de error (p. ej. el
          // 502 mientras el servicio se reinicia tras un despliegue) o
          // con algo que no es su respuesta normal: para el asesor es
          // lo mismo que quedarse sin conexión, así que el pago se
          // guarda en el celular y se envía solo al volver el servicio.
          // El reg_id protege de duplicados si el registro sí alcanzó
          // a aplicarse antes de que la respuesta se perdiera.
          guardarPagoOffline(form, datos, card);
          botones.forEach(function (b) { b.disabled = false; });
          return;
        }
        if (!data.ok) {
          toast(data.error || 'No se pudo registrar el pago.', true);
          botones.forEach(function (b) { b.disabled = false; });
          return;
        }
        if (card && data.cardHtml) {
          var tmp = document.createElement('div');
          tmp.innerHTML = data.cardHtml;
          var nueva = tmp.firstElementChild;
          nueva.classList.add('flash-once');
          card.replaceWith(nueva);
          limpiarBusquedaVentas();
          cerrarHojaCliente();
        }
        window.scrollTo(0, yAntes);
        if (data.stats) actualizarTotales(data.stats);
        toast('✔ ' + (data.msg || '¡Pago registrado!'));
        mostrarAnimacion('pago');
        intentarSync(); // Por si quedaron registros guardados sin conexión.
      })
      .catch(function () {
        // Sin conexión (o el servidor no respondió): el pago se guarda en el
        // celular y se envía solo cuando vuelva el internet.
        guardarPagoOffline(form, datos, card);
        botones.forEach(function (b) { b.disabled = false; });
      });
  });

  // ---------- Registrar adelanto sin recargar la página ----------
  // El adelanto es solo una marca de control (sin dinero): cubre al
  // cliente el mismo día de la caja abierta (hoy no paga). No lleva
  // monto ni forma de pago. El envío en vivo y el modo sin conexión
  // funcionan igual que con los pagos.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.classList || !form.classList.contains('adelanto-form')) return;
    e.preventDefault();
    var yAntes = window.scrollY || document.documentElement.scrollTop || 0;
    var card = form.closest('.client-card');
    if (!card && form.getAttribute('data-cliente')) {
      card = document.querySelector('.client-card[data-client-id="' + form.getAttribute('data-cliente') + '"]');
    }
    var datos = new URLSearchParams(new FormData(form));
    datos.set('ajax', '1');
    var botones = form.querySelectorAll('button');
    botones.forEach(function (b) { b.disabled = true; });
    fetch(form.action, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: datos.toString(),
    })
      .then(function (r) {
        return r.json()
          .then(function (j) { j.__status = r.status; return j; })
          .catch(function () { return { ok: false, __status: r.status, __ilegible: true }; });
      })
      .then(function (data) {
        if (!data.ok && (data.__ilegible || (data.__status && data.__status >= 500))) {
          // Igual que en el pago: una pantalla de error del servidor
          // (reinicio tras un despliegue) cuenta como falta de conexión
          // y la marca se guarda en el celular.
          guardarAdelantoOffline(form, datos, card);
          botones.forEach(function (b) { b.disabled = false; });
          return;
        }
        if (!data.ok) {
          toast(data.error || 'No se pudo registrar el adelanto.', true);
          botones.forEach(function (b) { b.disabled = false; });
          return;
        }
        if (card && data.cardHtml) {
          var tmp = document.createElement('div');
          tmp.innerHTML = data.cardHtml;
          var nueva = tmp.firstElementChild;
          nueva.classList.add('flash-once');
          card.replaceWith(nueva);
          limpiarBusquedaVentas();
          cerrarHojaCliente();
        }
        window.scrollTo(0, yAntes);
        if (data.stats) actualizarTotales(data.stats);
        toast('✔ ' + (data.msg || '¡Adelanto registrado!'));
        mostrarAnimacion('pago');
        intentarSync();
      })
      .catch(function () {
        guardarAdelantoOffline(form, datos, card);
        botones.forEach(function (b) { b.disabled = false; });
      });
  });

  // ---------- Animación de confirmación al registrar ----------
  // Palomita verde cuando se registra un pago, equis roja cuando se marca
  // «No dio pago» y reloj ámbar cuando el registro quedó guardado en el
  // celular por falta de conexión. Se dibuja sola y se desvanece.
  function mostrarAnimacion(tipo) {
    var viejo = document.querySelector('.anim-overlay');
    if (viejo) viejo.remove();
    var ov = document.createElement('div');
    ov.className = 'anim-overlay ' + tipo;
    var base = '<circle class="anim-fondo" cx="26" cy="26" r="24"/><circle class="anim-circ" cx="26" cy="26" r="24"/>';
    var marca = tipo === 'pago'
      ? '<path class="anim-marca" d="M14.5 27.5l7.5 7.5L37.5 19"/>'
      : tipo === 'nopago'
        ? '<path class="anim-marca m1" d="M17 17l18 18"/><path class="anim-marca m2" d="M35 17L17 35"/>'
        : '<path class="anim-marca" d="M26 15v11l8 5"/>';
    ov.innerHTML = '<svg class="anim-svg" viewBox="0 0 52 52" aria-hidden="true">' + base + marca + '</svg>';
    document.body.appendChild(ov);
    setTimeout(function () { ov.classList.add('saliendo'); }, 1050);
    setTimeout(function () { ov.remove(); }, 1400);
  }

  // ---------- Modo sin conexión ----------
  // Sin internet, los pagos y las marcas «No dio pago» se guardan en una cola
  // en el celular (localStorage) y se envían solos al volver la conexión.
  // Cada registro lleva un id único: si el envío se repite, el servidor lo
  // reconoce y no lo aplica dos veces. Los registros que el servidor rechaza
  // (por ejemplo, porque el día ya se cerró) quedan avisados en la barra
  // inferior hasta que el asesor los ve; nunca se pierden en silencio.
  var COLA_KEY = 'rvColaOffline';
  var RECH_KEY = 'rvRechazadosOffline';
  function leerCola() { try { return JSON.parse(localStorage.getItem(COLA_KEY) || '[]'); } catch (e) { return []; } }
  function guardarCola(cola) { try { localStorage.setItem(COLA_KEY, JSON.stringify(cola)); } catch (e) {} pintarPillOffline(); }
  function leerRechazados() { try { return JSON.parse(localStorage.getItem(RECH_KEY) || '[]'); } catch (e) { return []; } }
  function guardarRechazados(rech) { try { localStorage.setItem(RECH_KEY, JSON.stringify(rech)); } catch (e) {} pintarPillOffline(); }
  function nuevoOpId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'op-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  }
  function encolar(op) {
    // Si la operación nació de un formulario con identificador de
    // captura (reg_id del pago en línea), ese identificador ES su
    // opId: si el envío en línea sí llegó al servidor pero la respuesta
    // se perdió y el pago terminó también en esta cola, al sincronizar
    // el servidor lo reconoce como el mismo registro y no lo aplica
    // dos veces (registro único y anti-duplicados, 2026-12-03).
    op.opId = (op.regId && /^[A-Za-z0-9-]{8,64}$/.test(op.regId)) ? op.regId : nuevoOpId();
    op.ts = Date.now();
    var cola = leerCola();
    cola.push(op);
    guardarCola(cola);
  }
  function nombreDeTarjeta(card) {
    var el = card ? card.querySelector('.cc-name') : null;
    return el ? el.textContent.trim() : '';
  }
  // Pinta en la tarjeta el estado «guardado en el celular» mientras el
  // registro viaja al servidor; los totales se corrigen al sincronizar.
  function marcarTarjetaLocal(card, texto, status) {
    if (!card) return;
    var bar = card.querySelector('.cc-status');
    if (!bar) {
      bar = document.createElement('div');
      var tap = card.querySelector('.cc-tap');
      if (tap && tap.parentNode) tap.parentNode.insertBefore(bar, tap.nextSibling);
      else card.appendChild(bar);
    }
    bar.className = 'cc-status pendiente';
    bar.textContent = texto;
    if (status) card.setAttribute('data-status', status);
  }
  function guardarPagoOffline(form, datos, card) {
    encolar({
      tipo: 'pago',
      regId: (datos.get('reg_id') || '').trim() || null,
      clientId: Number(form.getAttribute('data-cliente') || (card && card.getAttribute('data-client-id')) || 0),
      clientName: nombreDeTarjeta(card),
      modo: datos.get('modo') === 'monto' ? 'monto' : 'cuota',
      montoCents: Math.round(parseFloat(datos.get('monto') || '0') * 100) || null,
      metodo: datos.get('metodo') === 'transferencia' ? 'transferencia' : 'efectivo',
      descripcion: (datos.get('descripcion') || '').trim().slice(0, 200) || null,
      lat: parseFloat(datos.get('lat')) || null,
      lng: parseFloat(datos.get('lng')) || null,
    });
    marcarTarjetaLocal(card, '⏳ Pago guardado en el celular · se enviará al volver el internet', 'pagado');
    cerrarHojaCliente();
    limpiarBusquedaVentas();
    mostrarAnimacion('guardado');
    toast('📴 Sin conexión: el pago quedó guardado en tu celular y se enviará solo al volver el internet.');
  }
  // El adelanto guardado sin conexión viaja en la misma cola, con las
  // mismas reglas (id único; si al sincronizar la caja ya cerró, el
  // servidor lo rechaza con el aviso de siempre). Es solo la marca de
  // control: no lleva monto ni forma de pago. Mientras no se sincroniza,
  // la tarjeta aún no muestra la cobertura de hoy: solo se avisa con el
  // toast y la barra de pendientes; al enviarse, la marca entra con el
  // día de la caja y el cliente queda cubierto ese día.
  function guardarAdelantoOffline(form, datos, card) {
    encolar({
      tipo: 'adelanto',
      clientId: Number(form.getAttribute('data-cliente') || (card && card.getAttribute('data-client-id')) || 0),
      clientName: nombreDeTarjeta(card),
      descripcion: (datos.get('descripcion') || '').trim().slice(0, 200) || null,
    });
    cerrarHojaCliente();
    limpiarBusquedaVentas();
    mostrarAnimacion('guardado');
    toast('📴 Sin conexión: el adelanto quedó guardado en tu celular y se enviará solo al volver el internet.');
  }

  // Barra inferior: avisa si no hay conexión, cuántos registros faltan por
  // enviar y si alguno no se pudo aplicar al sincronizar.
  var pillOffline = null;
  function pintarPillOffline() {
    var n = leerCola().length;
    var rech = leerRechazados().length;
    if (navigator.onLine && !n && !rech) {
      if (pillOffline) { pillOffline.remove(); pillOffline = null; }
      return;
    }
    if (!pillOffline) {
      pillOffline = document.createElement('button');
      pillOffline.type = 'button';
      pillOffline.className = 'offline-pill';
      pillOffline.addEventListener('click', alTocarPillOffline);
      document.body.appendChild(pillOffline);
    }
    var txt = '';
    if (!navigator.onLine) txt = '📴 Sin conexión';
    else if (n) txt = '⏳ Enviando registros…';
    if (n && navigator.onLine === false) txt += ' · ' + n + (n === 1 ? ' registro guardado' : ' registros guardados');
    if (n && navigator.onLine) txt = '⏳ ' + n + (n === 1 ? ' registro por enviar' : ' registros por enviar');
    if (rech) txt += (txt ? ' · ' : '') + '⚠ ' + rech + (rech === 1 ? ' no aplicado' : ' no aplicados') + ' (toca para ver)';
    pillOffline.textContent = txt || '📴 Sin conexión';
  }
  function alTocarPillOffline() {
    var rech = leerRechazados();
    if (rech.length) {
      var lineas = rech.map(function (r) { return '• ' + (r.nombre || 'Cliente') + ': ' + r.error; }).join('\n');
      window.alert('Estos registros guardados sin conexión no se pudieron aplicar:\n\n' + lineas + '\n\nAvísale a Víctor para registrarlos a mano.');
      guardarRechazados([]);
      return;
    }
    intentarSync();
  }

  var sincronizando = false;
  function intentarSync() {
    if (sincronizando || !navigator.onLine) { pintarPillOffline(); return; }
    var cola = leerCola();
    if (!cola.length) { pintarPillOffline(); return; }
    var tokenInput = document.querySelector('input[name="_csrf"]');
    if (!tokenInput) return; // Sin sesión en la página (p. ej. login): se intenta en la siguiente.
    sincronizando = true;
    fetch('/sync-offline', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ _csrf: tokenInput.value, ops: cola }),
    })
      .then(function (r) { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
      .then(function (data) {
        var porId = {};
        (data.resultados || []).forEach(function (x) { porId[x.opId] = x; });
        var quedan = [];
        var aplicados = 0;
        var rech = leerRechazados();
        cola.forEach(function (op) {
          var r = porId[op.opId];
          if (!r) { quedan.push(op); return; }
          if (r.status === 'aplicado' || r.status === 'duplicado') aplicados++;
          else rech.push({ nombre: op.clientName || 'Cliente', error: r.error || 'No se pudo aplicar.' });
        });
        guardarRechazados(rech);
        guardarCola(quedan);
        sincronizando = false;
        if (aplicados) {
          try { sessionStorage.setItem('rvSyncMsg', '✔ Se enviaron ' + aplicados + (aplicados === 1 ? ' registro' : ' registros') + ' que tenías guardados sin conexión.'); } catch (e) {}
          window.location.reload();
          return;
        }
        pintarPillOffline();
        if (rech.length) toast('⚠ Algunos registros no se pudieron aplicar. Toca la barra de abajo para ver el detalle.', true);
      })
      .catch(function () { sincronizando = false; pintarPillOffline(); });
  }
  window.addEventListener('online', function () { pintarPillOffline(); intentarSync(); });
  window.addEventListener('offline', pintarPillOffline);
  try {
    var msgSync = sessionStorage.getItem('rvSyncMsg');
    if (msgSync) { sessionStorage.removeItem('rvSyncMsg'); setTimeout(function () { toast(msgSync); }, 400); }
  } catch (e) {}
  pintarPillOffline();
  setTimeout(intentarSync, 1200);

  // Entrada con movimiento: las tarjetas de la lista de clientes y el
  // historial del estado de cuenta aparecen subiendo, una tras otra.
  document.querySelectorAll('#lista-clientes .client-card, .timeline .tl-item').forEach(function (el, i) {
    el.classList.add('entra');
    el.style.animationDelay = Math.min(i * 45, 500) + 'ms';
  });

  // Botón superior de la vista actual, resaltado en blanco.
  document.querySelectorAll('.topnav .nav-pill[href]').forEach(function (a) {
    if (a.getAttribute('href') === window.location.pathname) a.classList.add('activa');
  });

  // Las marcas «No dio pago» y «Quitar marca» también se guardan sin conexión.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.action) return;
    var m = String(form.action).match(/\/cliente\/(\d+)\/(nopago|quitar-nopago)$/);
    if (!m) return;
    var datos = new FormData(form);
    if (m[2] === 'nopago' && datos.get('reason') === 'nuevo_desembolso') return; // Un desembolso nunca se guarda sin conexión.
    e.preventDefault();
    var clientId = Number(m[1]);
    var tipo = m[2] === 'nopago' ? 'sin_pago' : 'quitar_marca';
    var card = document.querySelector('.client-card[data-client-id="' + clientId + '"]');
    function guardar() {
      encolar({ tipo: tipo, clientId: clientId, clientName: nombreDeTarjeta(card) });
      if (tipo === 'sin_pago') marcarTarjetaLocal(card, '⏳ «No dio pago» guardado · se enviará al volver el internet', 'nopago');
      else marcarTarjetaLocal(card, '⏳ Marca quitada en el celular · se enviará al volver el internet', 'sin-registrar');
      cerrarHojaCliente();
      // Solo «No dio pago» saca al cliente de los pendientes y limpia el
      // buscador; «Quitar marca» lo regresa a la lista, así que en ese
      // caso la búsqueda se conserva y solo se refresca la lista.
      if (tipo === 'sin_pago') limpiarBusquedaVentas();
      else refrescarListaClientes();
      mostrarAnimacion('guardado');
      toast('📴 Sin conexión: quedó guardado en tu celular y se enviará solo al volver el internet.');
    }
    if (!navigator.onLine) { guardar(); return; }
    // En línea: la marca se guarda por AJAX y la tarjeta se actualiza en
    // su lugar, SIN recargar la página (Víctor, 2026-12-06: la recarga
    // devolvía al asesor hasta arriba de la lista y perdía su lugar).
    var yAntes = window.scrollY || document.documentElement.scrollTop || 0;
    var datosEnvio = new URLSearchParams(datos);
    datosEnvio.set('ajax', '1');
    fetch(form.action, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: datosEnvio.toString(),
    })
      .then(function (r) { return r.json().catch(function () { return null; }); })
      .then(function (data) {
        if (!data) { guardar(); return; }
        if (!data.ok) { toast(data.error || 'No se pudo guardar la marca.', true); return; }
        if (card && data.cardHtml) {
          var tmp = document.createElement('div');
          tmp.innerHTML = data.cardHtml;
          var nueva = tmp.firstElementChild;
          nueva.classList.add('flash-once');
          card.replaceWith(nueva);
        }
        // «No dio pago» saca al cliente de los pendientes y limpia el
        // buscador; «Quitar marca» lo regresa a la lista conservando la
        // búsqueda, igual que en el guardado sin conexión.
        if (tipo === 'sin_pago') limpiarBusquedaVentas();
        else refrescarListaClientes();
        cerrarHojaCliente();
        if (data.stats) actualizarTotales(data.stats);
        window.scrollTo(0, yAntes);
        mostrarAnimacion(tipo === 'sin_pago' ? 'nopago' : 'pago');
        toast('✔ ' + (data.msg || 'Listo'));
      })
      .catch(guardar);
  });

  // ---------- Quitar pago / adelanto / condonación y condonar, sin recargar ----------
  // Estos formularios viven en la hoja del cliente en Ventas y antes
  // hacían un envío normal: la página se recargaba y el asesor volvía
  // hasta arriba de la lista (Víctor, 2026-12-06). Ahora se envían por
  // AJAX y la tarjeta se actualiza en su lugar, igual que el registro
  // de pago. Fuera de la hoja (por ejemplo, «Cancelar condonación» en
  // el estado de cuenta) el envío sigue normal, como siempre.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.action || !form.closest) return;
    var esCondonar = form.classList && form.classList.contains('condonar-form');
    var esQuitar = /\/pago\/\d+\/eliminar$|\/adelanto\/\d+\/quitar$|\/condonacion\/\d+\/cancelar$/.test(String(form.action));
    var esEditarPago = form.classList && (form.classList.contains('editar-pago-form') || form.classList.contains('editarpago-form'));
    var esEditarVenta = form.classList && form.classList.contains('venta-editar-form');
    if (!esCondonar && !esQuitar && !esEditarPago && !esEditarVenta) return;
    if (!form.closest('#client-sheet')) return;
    e.preventDefault();
    var yAntes = window.scrollY || document.documentElement.scrollTop || 0;
    var datos = new URLSearchParams(new FormData(form));
    datos.set('ajax', '1');
    var botones = form.querySelectorAll('button');
    botones.forEach(function (b) { b.disabled = true; });
    fetch(form.action, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: datos.toString(),
    })
      .then(function (r) { return r.json().catch(function () { return null; }); })
      .then(function (data) {
        if (!data) { form.submit(); return; }
        if (!data.ok) {
          toast(data.error || 'No se pudo completar la acción.', true);
          botones.forEach(function (b) { b.disabled = false; });
          return;
        }
        if (data.cardHtml) {
          var tmp = document.createElement('div');
          tmp.innerHTML = data.cardHtml;
          var nueva = tmp.firstElementChild;
          var card = document.querySelector('.client-card[data-client-id="' + nueva.getAttribute('data-client-id') + '"]');
          if (card) {
            nueva.classList.add('flash-once');
            card.replaceWith(nueva);
          }
        }
        // Al condonar, el cliente sale de los pendientes y se limpia el
        // buscador; al quitar un registro, el cliente vuelve a la lista
        // y la búsqueda se conserva.
        if (esCondonar) limpiarBusquedaVentas();
        else refrescarListaClientes();
        cerrarHojaCliente();
        if (data.stats) actualizarTotales(data.stats);
        window.scrollTo(0, yAntes);
        mostrarAnimacion('pago');
        toast('✔ ' + (data.msg || 'Listo'));
      })
      .catch(function () { form.submit(); });
  });

  // Aviso antes de cerrar el día con registros aún guardados en el celular:
  // al cerrar, esos registros ya no se podrían aplicar.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.action || !/\/cerrar-dia$/.test(String(form.action))) return;
    var n = leerCola().length;
    if (!n) return;
    if (!window.confirm('Tienes ' + n + (n === 1 ? ' registro guardado' : ' registros guardados') + ' sin enviar en este celular. Si cierras el día, ' + (n === 1 ? 'ese registro ya no se podrá' : 'esos registros ya no se podrán') + ' aplicar. ¿Cerrar de todos modos?')) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  // ---------- App instalable (PWA) ----------
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function () {});
    });
  }
  var deferredInstall = null;
  var btnInstalar = document.getElementById('btn-instalar');
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferredInstall = e;
    if (btnInstalar) btnInstalar.hidden = false;
  });
  if (btnInstalar) btnInstalar.addEventListener('click', function () {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    deferredInstall.userChoice.then(function () {
      deferredInstall = null;
      btnInstalar.hidden = true;
    });
  });
  window.addEventListener('appinstalled', function () {
    deferredInstall = null;
    if (btnInstalar) btnInstalar.hidden = true;
  });

  // ---------- Menú lateral (se abre al tocar el logo de Crecimiento Futuro) ----------
  var drawer = document.getElementById('drawer');
  var drawerOverlay = document.getElementById('drawer-overlay');
  var btnMenu = document.getElementById('btn-menu');
  // Bloqueo del fondo con el menú abierto: la página de atrás queda
  // congelada exactamente donde estaba. El body se fija con el scroll
  // guardado (en iOS, overflow:hidden no detiene el desplazamiento) y
  // todo touchmove fuera del menú se cancela, para que un desliz de
  // lado no mueva la página ni sus barras horizontales.
  var menuAbierto = false;
  var scrollAntesDelMenu = 0;
  // En PC (pantalla ancha) el menú lateral está fijo y siempre abierto, como
  // pidió Víctor: no se abre ni se cierra con toques, nunca bloquea el fondo
  // y no lleva la clase .open (así la actualización en vivo no lo confunde
  // con un menú abierto encima de la lista).
  var esPC = window.matchMedia('(min-width: 1024px)');
  function toqueFueraDelMenu(e) {
    if (drawer && !drawer.contains(e.target)) e.preventDefault();
  }
  function abrirMenu(abrir) {
    if (!drawer) return;
    if (esPC.matches) {
      drawer.setAttribute('aria-hidden', 'false');
      if (drawerOverlay) drawerOverlay.hidden = true;
      return;
    }
    if (abrir === menuAbierto) return;
    menuAbierto = abrir;
    drawer.classList.toggle('open', abrir);
    drawer.setAttribute('aria-hidden', abrir ? 'false' : 'true');
    if (drawerOverlay) drawerOverlay.hidden = !abrir;
    if (abrir) {
      scrollAntesDelMenu = window.scrollY || document.documentElement.scrollTop || 0;
      document.body.classList.add('drawer-open');
      document.body.style.top = '-' + scrollAntesDelMenu + 'px';
      document.addEventListener('touchmove', toqueFueraDelMenu, { passive: false });
    } else {
      document.removeEventListener('touchmove', toqueFueraDelMenu);
      document.body.classList.remove('drawer-open');
      document.body.style.top = '';
      window.scrollTo(0, scrollAntesDelMenu);
    }
  }
  if (drawer && esPC.matches) drawer.setAttribute('aria-hidden', 'false');
  if (esPC.addEventListener) esPC.addEventListener('change', function () {
    // Al pasar de celular a PC con el menú abierto, se suelta el bloqueo del
    // fondo y el menú queda fijo por CSS, sin la clase .open.
    if (esPC.matches && menuAbierto) {
      menuAbierto = false;
      drawer.classList.remove('open');
      drawer.setAttribute('aria-hidden', 'false');
      if (drawerOverlay) drawerOverlay.hidden = true;
      document.removeEventListener('touchmove', toqueFueraDelMenu);
      document.body.classList.remove('drawer-open');
      document.body.style.top = '';
    }
  });
  if (btnMenu) btnMenu.addEventListener('click', function () { abrirMenu(true); });
  var btnCerrarMenu = document.getElementById('drawer-close');
  if (btnCerrarMenu) btnCerrarMenu.addEventListener('click', function () { abrirMenu(false); });
  if (drawerOverlay) drawerOverlay.addEventListener('click', function () { abrirMenu(false); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') abrirMenu(false); });
  var selDrawerCartera = document.getElementById('drawer-cartera');
  if (selDrawerCartera) selDrawerCartera.addEventListener('change', function () {
    if (selDrawerCartera.value) window.location.href = '/cartera/' + selDrawerCartera.value;
  });

  // ---------- Actualización en vivo de la vista de la cartera ----------
  // Cada ~20 s, SOLO con la página visible (app en primer plano), se
  // consulta el sello del estado de la cartera: si OTRA persona registró
  // algo (el asesor agregando pagos mientras la cuenta maestra mira la
  // cartera, o al revés), la lista de tarjetas, los conteos y los
  // totales se repintan SIN recargar la página. Se respeta lo que el
  // usuario está haciendo: con la hoja de un cliente abierta, una
  // pantalla completa abierta (Nuevo pago, Nuevo adelanto, Nueva Venta,
  // Editar…) o el menú lateral abierto NO se reemplaza nada en ese
  // ciclo (el sello viejo se conserva y el cambio se aplica en un ciclo
  // posterior, ya con todo cerrado); el filtro activo, el texto del
  // buscador y la posición de scroll se conservan. Si la consulta falla
  // (sin conexión), se ignora en silencio y se reintenta al siguiente
  // ciclo. Si el día cambia de estado (se cierra la caja o el día, o se
  // reabre), se recarga la página para que adopte el modo completo del
  // nuevo estado (avisos, formularios, solo lectura).
  (function () {
    var listaViva = document.getElementById('lista-clientes');
    if (!listaViva) return;
    var mRuta = window.location.pathname.match(/^\/cartera\/(\d+)$/);
    if (!mRuta) return;
    var urlEstado = '/cartera/' + mRuta[1] + '/estado';
    var selloVivo = listaViva.getAttribute('data-sello') || null;
    var diaVivo = listaViva.getAttribute('data-day') || '';
    var cerradoVivo = listaViva.getAttribute('data-cerrado') === '1';
    var cajaViva = listaViva.getAttribute('data-caja') === '1';
    var consultando = false;
    function algoAbierto() {
      if (sheetEl && !sheetEl.hidden) return true;
      if (drawer && drawer.classList.contains('open')) return true;
      if (document.querySelector('.mov-overlay:not([hidden])')) return true;
      return false;
    }
    function actualizarDrawerVivo(d) {
      if (!d) return;
      var mapa = { clientes: d.clientes, pagaron: d.pagaron, nopagos: d.noDieronPago, sinregistrar: d.sinRegistrar };
      Object.keys(mapa).forEach(function (k) {
        var el = document.querySelector('[data-drow="' + k + '"]');
        if (el) el.textContent = mapa[k];
      });
      var esp = document.querySelector('[data-drow="esperado"]');
      if (esp) esp.textContent = fmtCents(d.esperado);
      var moraB = document.querySelector('[data-drow="mora"]');
      if (moraB) {
        moraB.textContent = d.moraPct + ' ›';
        var enlace = moraB.closest ? moraB.closest('a.drow-link') : null;
        if (enlace) enlace.classList.toggle('mora', !!d.moraHay);
      }
    }
    function aplicarVivo(data) {
      var y = window.scrollY || document.documentElement.scrollTop || 0;
      listaViva.innerHTML = data.cardsHtml;
      if (typeof data.formasHtml === 'string') {
        var fp = document.getElementById('forma-panel');
        if (fp) {
          var ab = fp.getAttribute('data-abierto') || '';
          fp.innerHTML = data.formasHtml;
          fp.querySelectorAll('[data-lista-forma]').forEach(function (l) { l.hidden = l.getAttribute('data-lista-forma') !== ab; });
          fp.hidden = !ab;
        }
      }
      var tit = document.getElementById('clientes-titulo');
      if (tit) tit.textContent = 'Clientes (' + data.totalClientes + ')';
      // Reaplica el filtro activo y el texto del buscador, y recuenta
      // los chips desde las tarjetas nuevas (la misma función de la
      // página: el conteo del refresco es el de una recarga normal).
      refrescarListaClientes();
      if (data.stats) actualizarTotales(data.stats);
      actualizarDrawerVivo(data.drawer);
      window.scrollTo(0, y);
      selloVivo = data.sello;
    }
    var btnVivo = document.getElementById('btn-actualizar-vivo');
    var ultimaVivo = 0;
    function finManual() {
      if (btnVivo) { btnVivo.disabled = false; btnVivo.textContent = '↻ Actualizar'; }
    }
    function consultarVivo(manual) {
      if (consultando) return;
      if (document.hidden && !manual) return;
      consultando = true;
      ultimaVivo = Date.now();
      if (manual && btnVivo) { btnVivo.disabled = true; btnVivo.textContent = 'Actualizando…'; }
      var url = urlEstado + (selloVivo ? '?sello=' + encodeURIComponent(selloVivo) : '');
      fetch(url, { headers: { 'Accept': 'application/json' }, cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
        .then(function (data) {
          consultando = false;
          if (!data || !data.ok) { if (manual) { finManual(); toast('No se pudo actualizar. Revisa tu conexión.', true); } return; }
          if (!data.cambiado) { selloVivo = data.sello; if (manual) { finManual(); toast('✔ Ya está actualizado'); } return; }
          if (data.dayKey !== diaVivo || !!data.cerrado !== cerradoVivo || !!data.cajaAbierta !== cajaViva) {
            window.location.reload();
            return;
          }
          if (algoAbierto()) { if (manual) { finManual(); toast('Tienes una hoja abierta: se actualiza al cerrarla.'); } return; } // Se aplica en un ciclo posterior.
          if (leerCola().length) { if (manual) { finManual(); toast('Tienes registros por enviar: se actualiza al sincronizar.'); } return; } // Registros locales por enviar: su sincronización ya recarga.
          aplicarVivo(data);
          if (manual) { finManual(); toast('✔ Lista actualizada'); }
        })
        .catch(function () { consultando = false; if (manual) { finManual(); toast('No se pudo actualizar. Revisa tu conexión.', true); } });
    }
    // Tiempo real más rápido (Víctor, 2026-12-06): la lista se revisa
    // cada 5 segundos (antes cada 20), al volver a la app o a la
    // ventana se revisa de inmediato (sin esperar al siguiente ciclo),
    // y el botón «↻ Actualizar» de la cartera fuerza la revisión al
    // momento — sirve igual para la cuenta maestra y los asesores.
    setInterval(function () { consultarVivo(false); }, 5000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) consultarVivo(false); });
    window.addEventListener('focus', function () { consultarVivo(false); });
    if (btnVivo) btnVivo.addEventListener('click', function () { consultarVivo(true); });

    // El refresh es el gesto de scrollear (Víctor, 2026-12-06): sin
    // botón. Estando hasta arriba de la lista de Ventas, jalar la
    // lista hacia abajo y soltar actualiza al momento (pull-to-
    // refresh, como en las demás apps); y con solo regresar hasta
    // arriba también se revisa si hay cambios.
    window.addEventListener('scroll', function () {
      if (window.scrollY === 0 && Date.now() - ultimaVivo > 5000) consultarVivo(false);
    }, { passive: true });
    document.body.classList.add('con-lista-viva');
    var ptrInd = document.createElement('div');
    ptrInd.id = 'ptr-indicador';
    ptrInd.textContent = '↓ Jala para actualizar';
    ptrInd.hidden = true;
    document.body.appendChild(ptrInd);
    var ptrY = null, ptrListo = false;
    document.addEventListener('touchstart', function (e) {
      if (window.scrollY > 0 || algoAbierto() || !e.touches.length) { ptrY = null; return; }
      ptrY = e.touches[0].clientY; ptrListo = false;
    }, { passive: true });
    document.addEventListener('touchmove', function (e) {
      if (ptrY == null || !e.touches.length) return;
      var dy = e.touches[0].clientY - ptrY;
      if (dy > 10 && window.scrollY <= 0) {
        ptrListo = dy > 70;
        ptrInd.hidden = false;
        ptrInd.textContent = ptrListo ? '↻ Suelta para actualizar' : '↓ Jala para actualizar';
        ptrInd.classList.toggle('listo', ptrListo);
      } else {
        ptrInd.hidden = true;
      }
    }, { passive: true });
    document.addEventListener('touchend', function () {
      if (ptrY != null && ptrListo) consultarVivo(true);
      ptrY = null; ptrListo = false; ptrInd.hidden = true;
    });
  })();

  // ---------- Selector flotante de cartera (página de Ventas) ----------
  // Su enlace ya NO vive aquí: va en un script en línea de la propia
  // página de la cartera (ver src/app.js). Las páginas se sirven
  // red-primero (siempre frescas), pero este archivo viaja en el caché
  // del service worker y una versión vieja dejaba el botón sin enlace en
  // el iPhone (los toques solo hacían zoom). El script en línea se enlaza
  // antes que este archivo y con stopImmediatePropagation, así que el
  // selector abre siempre, con cualquier app.js en caché.

  // ---------- Foto del cliente: reducir la imagen antes de subirla ----------
  // La foto viaja como data URI (JPEG de máximo 480px) en un campo oculto,
  // para no subir el archivo original completo desde el celular.
  document.querySelectorAll('.foto-form').forEach(function (form) {
    var input = form.querySelector('.foto-input');
    var dataField = form.querySelector('.foto-data');
    var preview = form.querySelector('.foto-preview');
    var btn = form.querySelector('.foto-guardar');
    if (!input || !dataField) return;
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file) return;
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var max = 480;
        var escala = Math.min(1, max / Math.max(img.width, img.height));
        var canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * escala));
        canvas.height = Math.max(1, Math.round(img.height * escala));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        var data = canvas.toDataURL('image/jpeg', 0.82);
        dataField.value = data;
        if (preview) { preview.src = data; preview.hidden = false; }
        if (btn) btn.disabled = false;
      };
      img.onerror = function () { URL.revokeObjectURL(url); };
      img.src = url;
    });
  });
})();

// ---------- Notificaciones push ----------
// Botón «Activar notificaciones» del menú lateral: pide el permiso, suscribe
// el celular en el servidor y el servidor manda un aviso de prueba. Si el
// permiso ya estaba dado, la suscripción se refresca sola en cada visita
// porque el endpoint del celular puede cambiar con el tiempo.
(function () {
  var btn = document.getElementById('btn-notificaciones');
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return;
  function tokenCsrf() {
    var t = document.querySelector('input[name="_csrf"]');
    return t ? t.value : '';
  }
  function claveABytes(base64) {
    var relleno = '='.repeat((4 - (base64.length % 4)) % 4);
    var b64 = (base64 + relleno).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(b64);
    var arr = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
    return arr;
  }
  async function suscribir() {
    var reg = await navigator.serviceWorker.ready;
    var sub = await reg.pushManager.getSubscription();
    if (!sub) {
      var r = await fetch('/push/clave');
      var datos = await r.json();
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: claveABytes(datos.key) });
    }
    var resp = await fetch('/push/suscribir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ _csrf: tokenCsrf(), subscription: sub.toJSON() }),
    });
    var datos = {};
    try { datos = await resp.json(); } catch (e) { /* sin respuesta usable */ }
    return datos;
  }
  function pintar() {
    if (!btn) return;
    btn.hidden = false;
    btn.textContent = Notification.permission === 'granted' ? '🔔 Notificaciones activadas ✔' : '🔔 Activar notificaciones';
  }
  pintar();
  if (Notification.permission === 'granted') suscribir().catch(function () {});
  if (btn) btn.addEventListener('click', async function () {
    try {
      if (Notification.permission === 'denied') {
        toast('Las notificaciones están bloqueadas. Actívalas en los ajustes del teléfono para Crecimiento Futuro.', true);
        return;
      }
      var permiso = await Notification.requestPermission();
      if (permiso !== 'granted') { toast('Sin tu permiso no puedo enviarte avisos.', true); return; }
      var resSus = await suscribir();
      pintar();
      toast(resSus && resSus.yaActiva ? '✔ Las notificaciones ya están activas.' : '✔ Notificaciones activadas. Te debe llegar un aviso de prueba.');
    } catch (e) {
      toast('No se pudieron activar las notificaciones en este celular.', true);
    }
  });
})();

// ---------- Lista «Clientes» (directorio): buscador, chips y toque ----------
// Filtra los renglones por nombre al escribir y por estado con los chips
// (Todos / Activos / Terminados, donde «Terminados» incluye los condonados).
// Tocar un renglón abre el estado de cuenta, salvo que el toque sea sobre
// un enlace o botón del propio renglón (WhatsApp, ubicación, Editar).
(function () {
  var lista = document.getElementById('lista-directorio');
  if (!lista) return;
  var input = document.getElementById('buscar-directorio');
  var chipsRow = document.getElementById('chips-directorio');
  var sinRes = document.getElementById('dir-sin-resultados');
  var filtro = 'todos';
  function normalizar(t) {
    return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }
  function aplicar() {
    var q = normalizar(input ? input.value : '');
    var visibles = 0;
    lista.querySelectorAll('[data-dir-row]').forEach(function (row) {
      var est = row.getAttribute('data-estado');
      var okEstado = filtro === 'todos'
        || (filtro === 'activos' ? est === 'activo' : (est === 'terminado' || est === 'condonado'));
      var okTexto = !q || normalizar(row.getAttribute('data-name')).indexOf(q) !== -1;
      var show = okEstado && okTexto;
      row.style.display = show ? '' : 'none';
      if (show) visibles++;
    });
    if (sinRes) sinRes.hidden = visibles > 0;
  }
  if (input) input.addEventListener('input', aplicar);
  if (chipsRow) chipsRow.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-filter]');
    if (!btn) return;
    filtro = btn.getAttribute('data-filter');
    chipsRow.querySelectorAll('.fchip').forEach(function (b) { b.classList.toggle('active', b === btn); });
    aplicar();
  });
  lista.addEventListener('click', function (e) {
    if (e.target.closest('a, button')) return;
    var row = e.target.closest('[data-dir-row]');
    if (row && row.getAttribute('data-href')) window.location.href = row.getAttribute('data-href');
  });
  aplicar();
})();

// ---------- Pagos por forma: tocar Efectivo/Transferencia en el
// recuadro de Ventas despliega los pagos del día de esa forma ----------
document.addEventListener('click', function (ev) {
  var pill = ev.target && ev.target.closest ? ev.target.closest('[data-ver-forma]') : null;
  if (!pill) return;
  var panel = document.getElementById('forma-panel');
  if (!panel) return;
  var forma = pill.getAttribute('data-ver-forma');
  var abierto = panel.getAttribute('data-abierto') || '';
  var cierra = abierto === forma;
  document.querySelectorAll('[data-ver-forma]').forEach(function (p) { p.classList.toggle('activa', p === pill && !cierra); });
  if (cierra) { panel.hidden = true; panel.setAttribute('data-abierto', ''); return; }
  panel.setAttribute('data-abierto', forma);
  panel.querySelectorAll('[data-lista-forma]').forEach(function (l) { l.hidden = l.getAttribute('data-lista-forma') !== forma; });
  panel.hidden = false;
});
