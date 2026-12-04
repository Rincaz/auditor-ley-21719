(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const form = $('audit-form');
  const input = $('url');
  const nameInput = $('name');
  const emailInput = $('email');
  const consentInput = $('consent');
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const submit = $('submit');
  const formError = $('form-error');
  const loading = $('loading');
  const loadingText = $('loading-text');
  const result = $('result');
  const intro = $('intro');

  const CIRCUMFERENCE = 377; // 2 * PI * r (r = 60)
  const STATUS = {
    ok: { icon: '✓', tag: 'Cumple', count: 'Cumple' },
    partial: { icon: '!', tag: 'Parcial', count: 'Parcial' },
    fail: { icon: '✕', tag: 'No cumple', count: 'No cumple' },
    na: { icon: '–', tag: 'No evaluado', count: 'No evaluado' },
  };
  const LOADING_STEPS = [
    'Abriendo la página…',
    'Buscando la política de privacidad…',
    'Revisando formularios y cookies…',
    'Comprobando la seguridad del sitio…',
    'Calculando el porcentaje…',
  ];

  const auth = window.Auth;
  const isMember = () => auth.state.role !== null; // usuario registrado o administrador

  const tierOfResult = (r) => (r ? (r.tier || (r.locked ? 'locked' : 'full')) : 'locked');
  let lastRequester = null; // nombre y correo con los que un visitante pidió la revisión
  let lastResult = null;
  let lastUrl = '';
  let loadingTimer = null;

  /* Crea elementos sin usar innerHTML: todo texto se inserta como texto plano. */
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    Object.entries(props || {}).forEach(([k, v]) => {
      if (k === 'class') node.className = v;
      else if (v !== null && v !== undefined) node.setAttribute(k, v);
    });
    children.flat().forEach((c) => node.append(c));
    return node;
  }

  function showError(message) {
    formError.textContent = message;
    formError.hidden = !message;
  }

  function setLoading(on) {
    [submit, input, nameInput, emailInput, consentInput].forEach((c) => { c.disabled = on; });
    loading.hidden = !on;
    clearInterval(loadingTimer);
    if (on) {
      let step = 0;
      loadingText.textContent = LOADING_STEPS[0];
      loadingTimer = setInterval(() => {
        step = Math.min(step + 1, LOADING_STEPS.length - 1);
        loadingText.textContent = LOADING_STEPS[step];
      }, 2500);
    }
  }

  async function audit(payload) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 70000);
    try {
      const res = await fetch('/api/audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(auth.token() ? { Authorization: `Bearer ${auth.token()}` } : {}) },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      let data = null;
      try {
        data = await res.json();
      } catch (e) {
        /* respuesta sin JSON */
      }
      if (!res.ok) throw new Error((data && data.error) || 'No pudimos completar la revisión. Inténtalo nuevamente.');
      return data;
    } catch (err) {
      if (err.name === 'AbortError') throw new Error('La revisión tardó demasiado. Inténtalo nuevamente.');
      if (err instanceof TypeError) throw new Error('No hay conexión con el servicio de revisión. Revisa tu internet e inténtalo nuevamente.');
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  function animateNumber(node, target) {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || target === null) {
      node.textContent = target === null ? '—' : String(target);
      return;
    }
    const start = performance.now();
    const duration = 1100;
    const tick = (now) => {
      const t = Math.min((now - start) / duration, 1);
      node.textContent = String(Math.round(target * (1 - Math.pow(1 - t, 3))));
      if (t < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  function barClass(score) {
    if (score === null) return '';
    if (score >= 80) return 'c-good';
    if (score >= 60) return 'c-mid';
    return 'c-bad';
  }

  /* Visitantes sin cuenta: el servidor no envía el detalle; se muestra una estructura de carga (skeleton). */
  function renderLockedCategories(data) {
    const root = $('categories');
    root.replaceChildren();
    data.categories.forEach((cat) => {
      const rows = Array.from({ length: Math.min(cat.itemCount || 3, 4) }, () => el(
        'div',
        { class: 'item skeleton-item', 'aria-hidden': 'true' },
        el('div', { class: 'skeleton skeleton-icon' }),
        el('div', {}, el('div', { class: 'skeleton skeleton-line w-60' }), el('div', { class: 'skeleton skeleton-line w-90' })),
      ));
      root.append(el(
        'section',
        { class: 'category is-locked', 'data-issues': '1' },
        el('div', { class: 'category-head' }, el('h4', {}, cat.name), el('span', { class: 'skeleton skeleton-score', 'aria-hidden': 'true' })),
        ...rows,
      ));
    });
  }

  // Muestra la ruta de una dirección (/contacto) en vez de la dirección completa.
  function shortWhere(w) {
    try { const u = new URL(w); return `${u.pathname}${u.search}` || '/'; } catch { return String(w); }
  }

  /* Páginas del sitio que se revisaron y qué se vio en cada una. Solo las cuentas completas reciben este detalle. */
  function renderPages(data) {
    const box = $('pages-review');
    box.replaceChildren();
    const pages = data.pages || [];
    if (!pages.length || data.locked) { box.hidden = true; return; }
    const rows = pages.map((p) => el(
      'tr',
      {},
      el('td', {}, p.path),
      el('td', {}, String(p.forms)),
      el('td', {}, p.trackers.length ? p.trackers.join(', ') : '—'),
      el('td', {}, p.banner ? 'Sí' : 'No'),
    ));
    box.append(
      el('summary', {}, `Páginas revisadas (${pages.length})`),
      el(
        'table',
        { class: 'pages-table' },
        el('thead', {}, el('tr', {}, ...['Página', 'Formularios', 'Seguimiento', 'Aviso de cookies'].map((h) => el('th', { scope: 'col' }, h)))),
        el('tbody', {}, ...rows),
      ),
    );
    box.hidden = false;
  }

  function renderCategories(data) {
    if (data.locked) return renderLockedCategories(data);
    const root = $('categories');
    root.replaceChildren();
    data.categories.forEach((cat) => {
      const head = el(
        'div',
        { class: 'category-head' },
        el('h4', {}, cat.name),
        el('div', { class: 'category-bar', 'aria-hidden': 'true' }, (() => {
          const bar = el('span', { class: barClass(cat.score) });
          bar.style.width = `${cat.score === null ? 0 : cat.score}%`;
          return bar;
        })()),
        el('span', { class: 'category-score' }, cat.score === null ? '—' : `${cat.score}%`),
      );
      const items = cat.items.map((item) => {
        const st = STATUS[item.status];
        return el(
          'div',
          { class: `item ${item.status}` },
          el('div', { class: 'icon', 'aria-hidden': 'true' }, st.icon),
          el(
            'div',
            {},
            el('h5', {}, item.title, el('span', { class: 'tag' }, st.tag)),
            item.detailLocked ? [] : el('p', {}, item.detail),
            !item.detailLocked && item.evidence && item.evidence.length ? el('p', { class: 'evidence' }, `Dónde: ${item.evidence.map(shortWhere).join(', ')}`) : [],
          ),
        );
      });
      const block = el('section', { class: 'category', 'data-issues': String(cat.items.filter((i) => i.status === 'fail' || i.status === 'partial').length) }, head, ...items);
      root.append(block);
    });
  }

  function applyFilter() {
    const only = $('only-issues').checked && !(lastResult && lastResult.locked);
    $('categories').classList.toggle('only-issues', only);
    let visible = 0;
    document.querySelectorAll('#categories .category').forEach((c) => {
      const hide = only && c.dataset.issues === '0';
      c.hidden = hide;
      if (!hide) visible += 1;
    });
    $('empty-issues').hidden = !(only && visible === 0);
  }

  const fmt = (iso) => new Date(iso).toLocaleString('es-CL', { dateStyle: 'long', timeStyle: 'short', hour12: false });

  /* Historial del sitio, aviso de espera mínima y contacto de asesoría. */
  function renderRegistry(data) {
    const n = data.registry ? data.registry.count : 0;
    $('history').textContent = n ? `Esta página ha sido analizada ${n} ${n === 1 ? 'vez' : 'veces'} con esta herramienta.` : '';

    const cooldown = $('cooldown');
    cooldown.replaceChildren();
    const waiting = Boolean(data.cooldown && data.cooldown.cached);
    if (waiting) {
      cooldown.append(
        el('p', {}, `Esta página fue analizada recientemente (${fmt(data.generatedAt)}). Para no sobrecargar sitios ajenos, solo se puede volver a analizar cada ${data.cooldown.hours} horas, por eso te mostramos el último resultado.`),
        el('p', {}, `Podrás hacer una nueva revisión a partir del ${fmt(data.cooldown.nextAllowedAt)}.`),
      );
    }
    cooldown.hidden = !waiting;

    const contact = $('contact');
    contact.replaceChildren();
    if (data.contact && /^https?:\/\//i.test(data.contact.url)) {
      const actions = el('p', {}, el('a', { class: 'btn-link', href: data.contact.url, target: '_blank', rel: 'noopener noreferrer' }, `Contactar a ${data.contact.name}`));
      if (data.contact.email) actions.append(el('a', { class: 'mail', href: `mailto:${data.contact.email}` }, data.contact.email));
      contact.append(el('h4', {}, '¿Necesitas ayuda para cumplir la ley?'), el('p', {}, data.contact.message), actions);
      contact.hidden = false;
    } else {
      contact.hidden = true;
    }
  }

  function renderResult(data, { keepScroll = false } = {}) {
    lastResult = data;
    $('email-status').hidden = true;
    result.className = `lvl-${data.level.key}`;
    $('result-title').textContent = data.host;
    $('level').textContent = data.level.label;
    $('date').textContent = `Revisado el ${fmt(data.generatedAt)}`;
    $('gauge').setAttribute('aria-label', `Cumplimiento: ${data.score === null ? 'sin datos' : `${data.score} por ciento`}`);

    renderRegistry(data);
    renderHelpOffer(data);

    const counts = $('counts');
    counts.replaceChildren();
    ['ok', 'partial', 'fail', 'na'].forEach((key) => {
      if (key === 'na' && data.counts.na === 0) return;
      counts.append(el('li', { class: key }, `${STATUS[key].count}: ${data.counts[key]}`));
    });

    const notes = $('notes');
    notes.replaceChildren(...data.notes.map((n) => el('p', {}, n)));
    notes.hidden = data.notes.length === 0;
    renderPages(data);

    renderCategories(data);
    $('only-issues').checked = false;
    applyFilter();
    applyAccess();

    result.hidden = false;
    intro.hidden = true;

    const fill = $('gauge-fill');
    fill.style.strokeDashoffset = String(CIRCUMFERENCE);
    animateNumber($('gauge-number'), data.score);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      fill.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - (data.score || 0) / 100));
    }));
    if (!keepScroll) result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* Bloqueos según la sesión y el nivel: visitante (solo porcentaje), cuenta básica (sin explicaciones ni informe) y completo. */
  function applyAccess() {
    const tier = !isMember() ? 'locked' : tierOfResult(lastResult);
    const locked = tier === 'locked';
    const basic = tier === 'basic';
    const blocked = locked || basic;
    const download = $('download');
    download.disabled = blocked;
    download.classList.toggle('skeleton-btn', blocked);
    // Enviar por correo: solo cuentas de usuario con los datos de empresa completos
    $('email-report').hidden = tier !== 'full' || auth.state.role !== 'user';
    const wrap = $('download-wrap');
    wrap.classList.toggle('is-locked', blocked);
    if (locked) wrap.setAttribute('data-tip', 'Crea una cuenta para descargarlo');
    else if (basic) wrap.setAttribute('data-tip', 'Completa los datos de tu empresa para descargarlo');
    else wrap.removeAttribute('data-tip');
    $('detail-lock').hidden = !locked;
    $('basic-note').hidden = !basic;
    $('only-issues').disabled = locked;
    $('categories').classList.toggle('is-locked-wrap', locked);
  }

  /* ¿Quieres que te contactemos? Se ofrece al terminar la revisión cuando hay puntos por corregir. */
  function renderHelpOffer(data) {
    const offer = $('help-offer');
    const show = Boolean(data.contact) && auth.state.role !== 'admin';
    offer.hidden = !show;
    $('offer-form').hidden = false;
    $('offer-done').hidden = true;
    $('offer-consent').checked = false;
    $('offer-phone').value = '';
    $('offer-error').hidden = true;
    // Con cuenta se usan los datos registrados; el visitante puede dejar un celular.
    $('offer-phone-wrap').hidden = auth.state.role === 'user';
  }

  async function sendContactRequest() {
    const err = $('offer-error');
    err.hidden = true;
    if (!$('offer-consent').checked) {
      err.textContent = 'Marca la casilla para que podamos usar tus datos de contacto.';
      err.hidden = false;
      return;
    }
    const isUser = auth.state.role === 'user';
    const body = { url: lastUrl, contactConsent: true };
    if (!isUser) Object.assign(body, { ...(lastRequester || {}), consent: true, phone: $('offer-phone').value.trim() });
    $('offer-yes').disabled = true;
    try {
      const res = await fetch('/api/audit/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(auth.token() ? { Authorization: `Bearer ${auth.token()}` } : {}) },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'No pudimos registrar tu solicitud. Inténtalo nuevamente.');
      $('offer-form').hidden = true;
      $('offer-done').textContent = data.duplicate
        ? 'Ya teníamos tu solicitud para este sitio. Te contactaremos pronto.'
        : 'Listo: recibimos tu solicitud. Te contactaremos pronto para ayudarte.';
      $('offer-done').hidden = false;
    } catch (e) {
      err.textContent = e instanceof TypeError ? 'No hay conexión con el servicio. Inténtalo nuevamente.' : e.message;
      err.hidden = false;
    } finally {
      $('offer-yes').disabled = false;
    }
  }

  /* Tras iniciar o cerrar sesión: ajusta la cabecera, el formulario y, si hay resultado, lo desbloquea o lo bloquea. */
  async function onAuthChange() {
    const role = auth.state.role;
    $('auth-open').hidden = role !== null;
    $('company-open').hidden = role !== 'user';
    $('auth-logout').hidden = role === null;
    $('admin-link').hidden = role !== 'admin';
    $('user-name').hidden = role !== 'user';
    $('user-name').textContent = role === 'user' ? auth.state.name : '';
    // Con cuenta de usuario, nombre, correo y consentimiento salen de la cuenta.
    const fromAccount = role === 'user';
    document.querySelector('.audit-form .fields').hidden = fromAccount;
    document.querySelector('.audit-form .consent').hidden = fromAccount;
    $('session-note').hidden = !fromAccount;
    $('session-note').textContent = fromAccount ? `Sesión iniciada como ${auth.state.name}. Tus datos de contacto se toman de tu cuenta.` : '';

    if (lastResult && !result.hidden) {
      if (isMember() && (lastResult.locked || (tierOfResult(lastResult) === 'basic' && auth.state.hasCompany))) {
        try {
          const res = await fetch('/api/audit/report', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token()}` },
            body: JSON.stringify({ url: lastUrl }),
          });
          if (res.ok) { renderResult(await res.json(), { keepScroll: true }); return; }
        } catch (e) { /* queda bloqueado: vuelve a auditar para ver el detalle */ }
        showError('Ya iniciaste sesión. Vuelve a auditar la página para ver el detalle.');
      } else if (!isMember() && !lastResult.locked) {
        // Cerró sesión: el detalle ya cargado deja de mostrarse.
        lastResult = { ...lastResult, tier: 'locked', locked: true, categories: lastResult.categories.map((c) => ({ key: c.key, name: c.name, locked: true, itemCount: c.items ? c.items.length : 3 })) };
        renderCategories(lastResult);
      }
    }
    applyAccess();
  }

  $('auth-open').addEventListener('click', () => auth.open('login'));
  $('auth-logout').addEventListener('click', () => auth.logout());
  // El botón deshabilitado no recibe clics: el contenedor abre el registro mientras esté bloqueado
  $('download-wrap').addEventListener('click', () => { if ($('download-wrap').classList.contains('is-locked') && !isMember()) auth.open('register'); });
  $('download-wrap').addEventListener('click', () => { if (isMember() && tierOfResult(lastResult) === 'basic') auth.openCompany(); });
  $('company-open').addEventListener('click', () => auth.openCompany());
  $('basic-company').addEventListener('click', () => auth.openCompany());
  $('offer-yes').addEventListener('click', sendContactRequest);
  $('offer-no').addEventListener('click', () => { $('help-offer').hidden = true; });
  $('lock-register').addEventListener('click', () => auth.open('register'));
  $('lock-login').addEventListener('click', () => auth.open('login'));

  async function emailReport() {
    if (!lastResult || lastResult.locked || tierOfResult(lastResult) !== 'full' || auth.state.role !== 'user') return;
    const btn = $('email-report');
    const status = $('email-status');
    const say = (msg, isError) => { status.textContent = msg; status.hidden = !msg; status.classList.toggle('is-error', Boolean(isError)); };
    btn.disabled = true;
    say('Enviando el informe a tu correo…');
    try {
      const res = await fetch('/api/audit/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token()}` },
        body: JSON.stringify({ url: lastUrl }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.simulated) say('El servidor aún no tiene el correo configurado, por eso no se envió nada. Descarga el PDF mientras tanto.', true);
      else say(res.ok ? 'Listo: te enviamos el informe en PDF a tu correo registrado.' : (data.error || 'No pudimos enviar el correo.'), !res.ok);
    } catch (err) {
      say('No pudimos conectar con el servidor. Inténtalo nuevamente.', true);
    } finally {
      btn.disabled = false;
    }
  }

  function downloadReport() {
    if (!lastResult || lastResult.locked || tierOfResult(lastResult) !== 'full' || !isMember() || !window.Report) return;
    try {
      const bytes = window.Report.buildPdf(lastResult);
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      const link = el('a', { href: url, download: window.Report.fileName(lastResult) });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) {
      console.error('No se pudo generar el informe', err);
      showError('No pudimos generar el informe PDF. Inténtalo nuevamente.');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = input.value.trim();
    const name = nameInput.value.replace(/\s+/g, ' ').trim();
    const email = emailInput.value.trim();
    showError('');
    [input, nameInput, emailInput, consentInput].forEach((c) => c.removeAttribute('aria-invalid'));

    // Validación en el mismo orden en que se muestran los campos. Con cuenta de usuario el servidor usa los datos de la cuenta.
    const fromAccount = auth.state.role === 'user';
    const problems = [
      [!value, input, 'Escribe la dirección de la página que quieres revisar.'],
      [!fromAccount && name.length < 2, nameInput, 'Escribe tu nombre (mínimo 2 caracteres).'],
      [!fromAccount && !EMAIL.test(email), emailInput, 'Escribe un correo electrónico válido.'],
      [!fromAccount && !consentInput.checked, consentInput, 'Para continuar debes aceptar el uso de tu nombre y correo según la política de privacidad.'],
    ];
    const first = problems.find(([invalid]) => invalid);
    if (first) {
      first[1].setAttribute('aria-invalid', 'true');
      showError(first[2]);
      first[1].focus();
      return;
    }

    result.hidden = true;
    setLoading(true);
    try {
      lastUrl = value;
      lastRequester = fromAccount ? null : { name, email };
      const data = await audit(fromAccount ? { url: value } : { url: value, name, email, consent: true });
      setLoading(false);
      renderResult(data);
    } catch (err) {
      setLoading(false);
      showError(err.message);
      intro.hidden = false;
    }
  });

  auth.onChange(onAuthChange);
  $('download').addEventListener('click', downloadReport);
  $('email-report').addEventListener('click', emailReport);
  $('only-issues').addEventListener('change', applyFilter);
  $('again').addEventListener('click', () => {
    result.hidden = true;
    intro.hidden = false;
    input.value = '';
    window.scrollTo({ top: 0, behavior: 'smooth' });
    input.focus();
  });
})();
