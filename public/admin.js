(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const KEY = 'admin-token';
  let token = null;
  let data = null;
  let contacts = [];

  // La sesión vive solo en esta pestaña (sessionStorage); si no está disponible, queda en memoria.
  const store = {
    get() { try { return sessionStorage.getItem(KEY); } catch (e) { return token; } },
    set(v) { token = v; try { sessionStorage.setItem(KEY, v); } catch (e) { /* sin almacenamiento */ } },
    clear() { token = null; try { sessionStorage.removeItem(KEY); } catch (e) { /* sin almacenamiento */ } },
  };

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    Object.entries(props || {}).forEach(([k, v]) => {
      if (k === 'class') node.className = v;
      else if (v !== null && v !== undefined) node.setAttribute(k, v);
    });
    children.flat().forEach((c) => node.append(c));
    return node;
  }

  const fmt = (iso) => new Date(iso).toLocaleString('es-CL', { dateStyle: 'medium', timeStyle: 'short', hour12: false });

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    let body = null;
    try { body = await res.json(); } catch (e) { /* sin JSON */ }
    if (res.status === 401 && token) { logout(false); throw new Error('Tu sesión venció. Vuelve a entrar.'); }
    if (!res.ok) throw new Error((body && body.error) || 'No se pudo completar la solicitud.');
    return body;
  }

  function show(loggedIn) {
    $('login-view').hidden = loggedIn;
    $('panel-view').hidden = !loggedIn;
    $('logout').hidden = !loggedIn;
  }

  function setError(id, message) {
    const node = $(id);
    node.textContent = message || '';
    node.hidden = !message;
  }

  function renderTotals() {
    const t = data.totals;
    $('totals').replaceChildren(
      el('li', {}, el('strong', {}, String(t.sites)), t.sites === 1 ? ' sitio' : ' sitios'),
      el('li', {}, el('strong', {}, String(t.audits)), t.audits === 1 ? ' revisión' : ' revisiones'),
      el('li', {}, el('strong', {}, String(t.queries)), t.queries === 1 ? ' consulta' : ' consultas'),
    );
  }

  function renderRows() {
    const q = $('filter').value.trim().toLowerCase();
    const rows = $('rows');
    rows.replaceChildren();
    const sites = data.sites.filter((s) => !q
      || s.host.toLowerCase().includes(q)
      || s.requesters.some((r) => r.name.toLowerCase().includes(q) || r.email.toLowerCase().includes(q)));
    sites.forEach((s) => {
      const detail = el('tr', { class: 'detail', hidden: '' });
      const btn = el('button', { type: 'button', class: 'btn-ghost small', 'aria-expanded': 'false' }, 'Ver quién');
      btn.addEventListener('click', () => {
        const open = detail.hidden;
        detail.hidden = !open;
        btn.setAttribute('aria-expanded', String(open));
        btn.textContent = open ? 'Ocultar' : 'Ver quién';
      });
      rows.append(el('tr', {},
        el('td', { class: 'host' }, s.host),
        el('td', { class: 'num' }, String(s.count)),
        el('td', { class: 'num' }, s.score === null ? '—' : `${s.score}%`),
        el('td', {}, fmt(s.lastAt)),
        el('td', { class: 'num' }, String(s.requesters.length)),
        el('td', {}, btn),
      ));
      const list = s.requesters.length
        ? el('ul', { class: 'requesters' }, s.requesters.map((r) => el('li', {}, el('strong', {}, r.name), ' · ', el('a', { href: `mailto:${r.email}` }, r.email), ` · ${fmt(r.at)}`)))
        : el('p', { class: 'muted' }, 'Sin consultas registradas con nombre y correo.');
      detail.append(el('td', { colspan: '6' }, list));
      rows.append(detail);
    });
    $('empty').hidden = sites.length > 0;
  }

  const STATUS_LABEL = { pending: 'Pendiente', contacted: 'Contactada', closed: 'Cerrada' };
  const NEXT_ACTIONS = {
    pending: [['contacted', 'Marcar contactada'], ['closed', 'Cerrar']],
    contacted: [['closed', 'Cerrar'], ['pending', 'Volver a pendiente']],
    closed: [['pending', 'Reabrir']],
  };

  async function setContactStatus(id, status) {
    setError('contacts-error', '');
    try {
      await api('/api/admin/contacts/status', { method: 'POST', body: JSON.stringify({ id, status }) });
      await loadContacts();
    } catch (err) {
      setError('contacts-error', err.message);
    }
  }

  function renderContacts() {
    const rows = $('contact-rows');
    rows.replaceChildren();
    contacts.forEach((c) => {
      const phone = c.phone && /^\+?\d{6,16}$/.test(c.phone)
        ? el('a', { class: 'contact-phone', href: `tel:${c.phone}` }, c.phone)
        : el('span', { class: 'muted' }, 'Sin teléfono: escribir al correo');
      const person = el('td', {}, el('strong', {}, c.name), el('br'), el('a', { href: `mailto:${c.email}` }, c.email));
      if (c.message) person.append(el('br'), el('span', { class: 'muted small' }, `«${c.message}»`));
      const actions = el('div', { class: 'contact-actions' }, (NEXT_ACTIONS[c.status] || []).map(([status, label]) => {
        const b = el('button', { type: 'button', class: 'btn-ghost small' }, label);
        b.addEventListener('click', () => setContactStatus(c.id, status));
        return b;
      }));
      rows.append(el('tr', { 'data-status': c.status },
        el('td', {}, fmt(c.at)),
        person,
        el('td', {}, phone),
        el('td', {}, c.company ? el('span', {}, c.company.name, el('br'), el('span', { class: 'muted small' }, c.company.rut)) : el('span', { class: 'muted' }, '—')),
        el('td', {}, c.host, c.score === null ? '' : el('span', { class: 'muted' }, ` · ${c.score}%`)),
        el('td', {}, el('span', { class: `badge ${c.status}` }, STATUS_LABEL[c.status] || c.status)),
        el('td', {}, actions),
      ));
    });
    const pending = contacts.filter((c) => c.status === 'pending').length;
    $('pending-badge').textContent = `${pending} ${pending === 1 ? 'pendiente' : 'pendientes'}`;
    $('pending-badge').hidden = pending === 0;
    $('contacts-empty').hidden = contacts.length > 0;
  }

  async function loadContacts() {
    const res = await api('/api/admin/contacts');
    contacts = res.contacts || [];
    renderContacts();
  }

  async function load() {
    try { await loadContacts(); } catch (err) { setError('contacts-error', err.message); }
    setError('panel-error', '');
    try {
      data = await api('/api/admin/sites');
      renderTotals();
      renderRows();
    } catch (err) {
      setError('panel-error', err.message);
    }
  }

  async function logout(callApi = true) {
    if (callApi && token) { try { await api('/api/admin/logout', { method: 'POST', body: '{}' }); } catch (e) { /* ya cerrada */ } }
    store.clear();
    data = null;
    contacts = [];
    $('rows').replaceChildren();
    $('contact-rows').replaceChildren();
    $('password').value = '';
    show(false);
  }

  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    setError('login-error', '');
    const user = $('user').value.trim();
    const password = $('password').value;
    if (!user || !password) return setError('login-error', 'Escribe tu usuario y contraseña.');
    $('login-submit').disabled = true;
    try {
      const res = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ user, password }) });
      store.set(res.token);
      $('password').value = '';
      show(true);
      await load();
    } catch (err) {
      setError('login-error', err.message);
    } finally {
      $('login-submit').disabled = false;
    }
  });

  $('logout').addEventListener('click', () => logout(true));
  $('refresh').addEventListener('click', load);
  $('filter').addEventListener('input', () => data && renderRows());

  token = store.get();
  if (token) { show(true); load(); } else show(false);
})();
