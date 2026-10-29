(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const KEY = 'admin-token';
  let token = null;
  let data = null;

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

  const LI = 'bg-card border border-line rounded-[14px] px-5 py-3 text-muted';
  const STRONG = 'mr-1.5 text-[28px] leading-[1.1] text-brand';

  function renderTotals() {
    const t = data.totals;
    $('totals').replaceChildren(
      el('li', { class: LI }, el('strong', { class: STRONG }, String(t.sites)), t.sites === 1 ? ' sitio' : ' sitios'),
      el('li', { class: LI }, el('strong', { class: STRONG }, String(t.audits)), t.audits === 1 ? ' revisión' : ' revisiones'),
      el('li', { class: LI }, el('strong', { class: STRONG }, String(t.queries)), t.queries === 1 ? ' consulta' : ' consultas'),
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
      const detail = el('tr', { hidden: '' });
      const btn = el('button', { type: 'button', class: 'px-3 py-1 rounded-full border-[1.5px] border-line bg-transparent text-accent text-sm font-semibold cursor-pointer hover:bg-na-bg focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-accent focus-visible:outline-offset-2', 'aria-expanded': 'false' }, 'Ver quién');
      btn.addEventListener('click', () => {
        const open = detail.hidden;
        detail.hidden = !open;
        btn.setAttribute('aria-expanded', String(open));
        btn.textContent = open ? 'Ocultar' : 'Ver quién';
      });
      rows.append(el('tr', {},
        el('td', { class: 'font-bold text-brand break-all' }, s.host),
        el('td', { class: 'text-right whitespace-nowrap' }, String(s.count)),
        el('td', { class: 'text-right whitespace-nowrap' }, s.score === null ? '—' : `${s.score}%`),
        el('td', {}, fmt(s.lastAt)),
        el('td', { class: 'text-right whitespace-nowrap' }, String(s.requesters.length)),
        el('td', {}, btn),
      ));
      const list = s.requesters.length
        ? el('ul', { class: 'list-none m-0 p-0 grid gap-1.5' }, s.requesters.map((r) => el('li', {}, el('strong', {}, r.name), ' · ', el('a', { class: 'text-accent underline', href: `mailto:${r.email}` }, r.email), ` · ${fmt(r.at)}`)))
        : el('p', { class: 'text-muted' }, 'Sin consultas registradas con nombre y correo.');
      detail.append(el('td', { colspan: '6', class: '!bg-bg' }, list));
      rows.append(detail);
    });
    $('empty').hidden = sites.length > 0;
  }

  async function load() {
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
    $('rows').replaceChildren();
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
