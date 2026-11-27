/* Cuentas: ventana de inicio de sesión, registro y verificación por SMS (segundo factor).
 * Expone window.Auth para que app.js sepa quién está usando la página.
 * Los tokens viven en sessionStorage (solo esta pestaña) y se envían en la cabecera Authorization:
 * no hay cookies, así que no hay riesgo de CSRF. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const USER_KEY = 'user-token';
  const ADMIN_KEY = 'admin-token'; // la misma clave que usa /admin: iniciar sesión aquí también abre el panel
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  const store = {
    get(k) { try { return sessionStorage.getItem(k); } catch (e) { return memory[k] || null; } },
    set(k, v) { memory[k] = v; try { sessionStorage.setItem(k, v); } catch (e) { /* queda en memoria */ } },
    del(k) { delete memory[k]; try { sessionStorage.removeItem(k); } catch (e) { /* sin almacenamiento */ } },
  };
  const memory = {};

  const state = { role: null, name: '', ready: false };
  const listeners = [];

  const token = () => (state.role === 'admin' ? store.get(ADMIN_KEY) : state.role === 'user' ? store.get(USER_KEY) : null);

  function emit() { listeners.forEach((fn) => { try { fn(state); } catch (e) { console.error(e); } }); }

  async function post(path, body) {
    let res;
    try {
      res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token() ? { Authorization: `Bearer ${token()}` } : {}) },
        body: JSON.stringify(body || {}),
      });
    } catch (e) {
      throw new Error('No hay conexión con el servicio. Revisa tu internet e inténtalo nuevamente.');
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* sin JSON */ }
    if (!res.ok) throw new Error((data && data.error) || 'No pudimos completar la solicitud. Inténtalo nuevamente.');
    return data;
  }

  function setSession(data) {
    // Un solo rol activo por pestaña.
    store.del(USER_KEY);
    store.del(ADMIN_KEY);
    store.set(data.role === 'admin' ? ADMIN_KEY : USER_KEY, data.token);
    state.role = data.role;
    state.name = data.role === 'admin' ? 'Administrador' : (data.user && data.user.name) || '';
    emit();
  }

  function clearSession() {
    store.del(USER_KEY);
    store.del(ADMIN_KEY);
    state.role = null;
    state.name = '';
    emit();
  }

  async function restore() {
    const candidate = store.get(ADMIN_KEY) ? ['admin', store.get(ADMIN_KEY)] : store.get(USER_KEY) ? ['user', store.get(USER_KEY)] : null;
    if (candidate) {
      try {
        const res = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${candidate[1]}` } });
        if (res.ok) {
          const me = await res.json();
          state.role = me.role;
          state.name = me.name || '';
        } else {
          store.del(USER_KEY);
          store.del(ADMIN_KEY);
        }
      } catch (e) { /* sin conexión: se queda como visitante */ }
    }
    state.ready = true;
    emit();
  }

  async function logout() {
    try { await post('/api/auth/logout'); } catch (e) { /* la sesión vence sola */ }
    clearSession();
  }

  /* ---------------- ventana ---------------- */

  const dialog = $('auth-dialog');
  const views = { login: $('login-form'), register: $('register-form'), code: $('code-form') };
  const tabs = { login: $('tab-login'), register: $('tab-register') };
  let challenge = null; // { challengeId, phoneHint }
  let resendTimer = null;

  function setError(id, message) {
    const node = $(id);
    node.textContent = message || '';
    node.hidden = !message;
  }

  function show(view) {
    Object.entries(views).forEach(([k, form]) => { form.hidden = k !== view; });
    const isCode = view === 'code';
    $('auth-tabs').hidden = isCode;
    Object.entries(tabs).forEach(([k, t]) => t.setAttribute('aria-selected', String(k === view)));
    $('auth-title').textContent = isCode ? 'Verifica tu celular' : view === 'register' ? 'Crea tu cuenta' : 'Inicia sesión';
    ['login-error', 'register-error', 'code-error'].forEach((id) => setError(id, ''));
    const first = views[view].querySelector('input:not([type=checkbox])');
    if (first) setTimeout(() => first.focus(), 30);
  }

  function open(view = 'login') {
    if (!dialog.open) dialog.showModal();
    show(view);
  }

  function close() {
    if (dialog.open) dialog.close();
  }

  function startCountdown(seconds = 60) {
    const btn = $('code-resend');
    clearInterval(resendTimer);
    let left = seconds;
    btn.disabled = true;
    const tick = () => {
      btn.textContent = left > 0 ? `Reenviar código (${left} s)` : 'Reenviar código';
      if (left <= 0) { btn.disabled = false; clearInterval(resendTimer); }
      left -= 1;
    };
    tick();
    resendTimer = setInterval(tick, 1000);
  }

  function goToCode(data) {
    challenge = data;
    $('code-help').textContent = `Enviamos un código de 6 dígitos por SMS al ${data.phoneHint}. Vence en 5 minutos.`;
    $('code-input').value = '';
    show('code');
    startCountdown(60);
  }

  async function submit(form, errorId, button, work) {
    setError(errorId, '');
    button.disabled = true;
    try {
      await work();
    } catch (err) {
      setError(errorId, err.message);
    } finally {
      button.disabled = false;
    }
  }

  $('login-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const identifier = $('login-id').value.trim();
    const password = $('login-password').value;
    if (!identifier || !password) return setError('login-error', 'Escribe tu correo y contraseña.');
    return submit(views.login, 'login-error', $('login-submit'), async () => {
      const data = await post('/api/auth/login', { identifier, password });
      $('login-password').value = '';
      if (data.token) { setSession(data); close(); } else goToCode(data); // administrador: entra directo; usuario: pide el código SMS
    });
  });

  $('register-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const body = {
      name: $('reg-name').value.replace(/\s+/g, ' ').trim(),
      email: $('reg-email').value.trim(),
      phone: $('reg-phone').value.trim(),
      password: $('reg-password').value,
      consent: $('reg-consent').checked,
    };
    if (body.name.length < 2) return setError('register-error', 'Escribe tu nombre (mínimo 2 caracteres).');
    if (!EMAIL.test(body.email)) return setError('register-error', 'Escribe un correo electrónico válido.');
    if (!body.phone) return setError('register-error', 'Escribe tu celular, por ejemplo +56 9 1234 5678.');
    if (body.password.length < 10 || !/[a-zA-Z]/.test(body.password) || !/\d/.test(body.password)) {
      return setError('register-error', 'La contraseña debe tener al menos 10 caracteres, con letras y números.');
    }
    if (!body.consent) return setError('register-error', 'Debes aceptar el tratamiento de tus datos para crear la cuenta.');
    return submit(views.register, 'register-error', $('register-submit'), async () => {
      goToCode(await post('/api/auth/register', body));
      $('reg-password').value = '';
    });
  });

  $('code-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const code = $('code-input').value.replace(/\D/g, '');
    if (code.length !== 6) return setError('code-error', 'Escribe los 6 dígitos del código.');
    return submit(views.code, 'code-error', $('code-submit'), async () => {
      setSession(await post('/api/auth/verify', { challengeId: challenge.challengeId, code }));
      challenge = null;
      close();
    });
  });

  $('code-resend').addEventListener('click', async () => {
    setError('code-error', '');
    try {
      await post('/api/auth/resend', { challengeId: challenge.challengeId });
      startCountdown(60);
    } catch (err) {
      setError('code-error', err.message);
    }
  });

  $('code-back').addEventListener('click', () => { challenge = null; clearInterval(resendTimer); show('login'); });
  tabs.login.addEventListener('click', () => show('login'));
  tabs.register.addEventListener('click', () => show('register'));
  $('auth-close').addEventListener('click', close);
  // Clic en el fondo oscuro cierra la ventana.
  dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  dialog.addEventListener('close', () => clearInterval(resendTimer));

  window.Auth = {
    state,
    token,
    open,
    close,
    logout,
    onChange(fn) { listeners.push(fn); if (state.ready) fn(state); },
  };

  restore();
})();
