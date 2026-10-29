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
  // Las clases de Tailwind van completas y literales para que el compilador las detecte.
  const STATUS = {
    ok: { icon: '✓', tag: 'Cumple', count: 'Cumple', chip: 'bg-ok-bg text-ok' },
    partial: { icon: '!', tag: 'Parcial', count: 'Parcial', chip: 'bg-partial-bg text-partial' },
    fail: { icon: '✕', tag: 'No cumple', count: 'No cumple', chip: 'bg-fail-bg text-fail' },
    na: { icon: '–', tag: 'No evaluado', count: 'No evaluado', chip: 'bg-na-bg text-na' },
  };
  // Color del resultado según el nivel de cumplimiento.
  const LEVEL_TONE = {
    'very-high': { stroke: 'stroke-ok', text: 'text-ok' },
    high: { stroke: 'stroke-ok', text: 'text-ok' },
    medium: { stroke: 'stroke-partial', text: 'text-partial' },
    low: { stroke: 'stroke-fail', text: 'text-fail' },
    'very-low': { stroke: 'stroke-fail', text: 'text-fail' },
  };
  const NEUTRAL_TONE = { stroke: 'stroke-na', text: 'text-ink' };
  const GAUGE_FILL = 'fill-none stroke-[12] [stroke-linecap:round] [stroke-dasharray:377] [stroke-dashoffset:377] transition-[stroke-dashoffset,stroke] duration-[1100ms] ease-[cubic-bezier(.2,.7,.2,1)] motion-reduce:transition-none';
  const LEVEL_TEXT = 'mb-3 text-lg font-bold';
  const LOADING_STEPS = [
    'Abriendo la página…',
    'Buscando la política de privacidad…',
    'Revisando formularios y cookies…',
    'Comprobando la seguridad del sitio…',
    'Calculando el porcentaje…',
  ];

  // Si ya hay una sesión de administrador abierta en esta pestaña, el acceso lleva directo al panel.
  try {
    if (sessionStorage.getItem('admin-token')) $('admin-link').textContent = 'Panel de administración';
  } catch (e) { /* sin almacenamiento: queda "Iniciar sesión" */ }

  let lastResult = null;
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
        headers: { 'Content-Type': 'application/json' },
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
    if (score === null) return 'bg-na';
    if (score >= 80) return 'bg-ok';
    if (score >= 60) return 'bg-partial';
    return 'bg-fail';
  }

  function renderCategories(data) {
    const root = $('categories');
    root.replaceChildren();
    data.categories.forEach((cat, index) => {
      const head = el(
        'div',
        { class: 'flex items-center gap-3.5 px-[18px] py-3.5 border-b border-line bg-na-bg' },
        el('h4', { class: 'm-0 flex-1 text-[17px] font-bold text-brand' }, cat.name),
        el('div', { class: 'hidden sm:block w-[120px] h-2 rounded-full bg-line overflow-hidden', 'aria-hidden': 'true' }, (() => {
          const bar = el('span', { class: `block h-full w-0 transition-[width] duration-[900ms] ease-out ${barClass(cat.score)}` });
          // Se llena después de pintar la tarjeta, con retraso escalonado por categoría.
          requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.width = `${cat.score === null ? 0 : cat.score}%`; }));
          return bar;
        })()),
        el('span', { class: 'min-w-[54px] text-right font-extrabold tabular-nums' }, cat.score === null ? '—' : `${cat.score}%`),
      );
      const items = cat.items.map((item) => {
        const st = STATUS[item.status];
        return el(
          'div',
          { class: 'grid grid-cols-[34px_1fr] gap-3.5 px-[18px] py-4 border-b border-line last:border-b-0', 'data-status': item.status },
          el('div', { class: `w-[30px] h-[30px] rounded-full grid place-items-center font-extrabold text-base leading-none ${st.chip}`, 'aria-hidden': 'true' }, st.icon),
          el('div', {}, el('h5', { class: 'mb-0.5 text-base font-bold' }, item.title, el('span', { class: `inline-block ml-2 px-2 py-px rounded-full text-[11px] tracking-[.04em] align-[2px] ${st.chip}` }, st.tag)), el('p', { class: 'm-0 text-[15px] text-muted' }, item.detail)),
        );
      });
      const block = el('section', { class: 'category animate-fade-up mb-[18px] bg-card border border-line rounded-[14px] overflow-hidden', 'data-issues': String(cat.items.filter((i) => i.status === 'fail' || i.status === 'partial').length) }, head, ...items);
      block.style.animationDelay = `${Math.min(index, 6) * 90}ms`;
      root.append(block);
    });
  }

  function applyFilter() {
    const only = $('only-issues').checked;
    document.querySelectorAll('#categories [data-status]').forEach((i) => {
      i.hidden = only && (i.dataset.status === 'ok' || i.dataset.status === 'na');
    });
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
      const actions = el('p', {}, el('a', { class: 'inline-block px-[18px] py-2.5 rounded-[10px] font-bold bg-accent text-accent-ink', href: data.contact.url, target: '_blank', rel: 'noopener noreferrer' }, `Contactar a ${data.contact.name}`));
      if (data.contact.email) actions.append(el('a', { class: 'ml-3 font-semibold text-accent', href: `mailto:${data.contact.email}` }, data.contact.email));
      contact.append(el('h4', {}, '¿Necesitas ayuda para cumplir la ley?'), el('p', {}, data.contact.message), actions);
      contact.hidden = false;
    } else {
      contact.hidden = true;
    }
  }

  function renderResult(data) {
    lastResult = data;
    const tone = LEVEL_TONE[data.level.key] || NEUTRAL_TONE;
    $('result-title').textContent = data.host;
    $('level').textContent = data.level.label;
    $('level').className = `${LEVEL_TEXT} ${tone.text}`;
    $('date').textContent = `Revisado el ${fmt(data.generatedAt)}`;
    $('gauge').setAttribute('aria-label', `Cumplimiento: ${data.score === null ? 'sin datos' : `${data.score} por ciento`}`);

    renderRegistry(data);

    const counts = $('counts');
    counts.replaceChildren();
    ['ok', 'partial', 'fail', 'na'].forEach((key) => {
      if (key === 'na' && data.counts.na === 0) return;
      counts.append(el('li', { class: `px-3 py-1 rounded-full text-sm font-bold ${STATUS[key].chip}` }, `${STATUS[key].count}: ${data.counts[key]}`));
    });

    const notes = $('notes');
    notes.replaceChildren(...data.notes.map((n) => el('p', {}, n)));
    notes.hidden = data.notes.length === 0;

    renderCategories(data);
    $('only-issues').checked = false;
    applyFilter();

    result.hidden = false;
    intro.hidden = true;

    const fill = $('gauge-fill');
    fill.setAttribute('class', `${GAUGE_FILL} ${tone.stroke}`);
    fill.style.strokeDashoffset = String(CIRCUMFERENCE);
    animateNumber($('gauge-number'), data.score);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      fill.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - (data.score || 0) / 100));
    }));
    result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function downloadReport() {
    if (!lastResult || !window.Report) return;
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

    // Validación en el mismo orden en que se muestran los campos.
    const problems = [
      [!value, input, 'Escribe la dirección de la página que quieres revisar.'],
      [name.length < 2, nameInput, 'Escribe tu nombre (mínimo 2 caracteres).'],
      [!EMAIL.test(email), emailInput, 'Escribe un correo electrónico válido.'],
      [!consentInput.checked, consentInput, 'Para continuar debes aceptar el uso de tu nombre y correo según la política de privacidad.'],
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
      const data = await audit({ url: value, name, email, consent: true });
      setLoading(false);
      renderResult(data);
    } catch (err) {
      setLoading(false);
      showError(err.message);
      intro.hidden = false;
    }
  });

  $('download').addEventListener('click', downloadReport);
  $('only-issues').addEventListener('change', applyFilter);
  $('again').addEventListener('click', () => {
    result.hidden = true;
    intro.hidden = false;
    input.value = '';
    window.scrollTo({ top: 0, behavior: 'smooth' });
    input.focus();
  });
})();
