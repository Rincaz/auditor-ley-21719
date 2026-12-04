/* Aviso de cookies y almacenamiento. Sin dependencias; respeta la CSP estricta (sin estilos en línea). */
(function () {
  'use strict';
  var KEY = 'consent-v1';
  var banner = null;

  function read() {
    try {
      var saved = JSON.parse(localStorage.getItem(KEY) || 'null');
      return saved && (saved.choice === 'all' || saved.choice === 'essential') ? saved.choice : null;
    } catch (e) { return null; }
  }
  function write(choice) {
    try { localStorage.setItem(KEY, JSON.stringify({ v: 1, choice: choice, at: new Date().toISOString() })); } catch (e) { /* sin almacenamiento: se vuelve a preguntar */ }
  }

  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    if (text) node.textContent = text;
    return node;
  }

  function hide() { if (banner) banner.hidden = true; }

  function choose(choice) {
    write(choice);
    hide();
    document.dispatchEvent(new CustomEvent('consent-change', { detail: { choice: choice } }));
  }

  function build() {
    banner = el('section', { id: 'cookie-banner', class: 'cookie-bar', role: 'region', 'aria-label': 'Aviso de cookies', hidden: '' });
    var copy = el('div', { class: 'cookie-bar-copy' });
    copy.append(
      el('h2', { class: 'cookie-bar-title' }, 'Tu privacidad'),
      el('p', {}, 'Usamos solo el almacenamiento esencial de tu navegador para mantener tu sesión. No usamos cookies de publicidad ni de seguimiento. Si más adelante añadimos cookies opcionales, te lo preguntaremos antes. '),
    );
    var link = el('a', { href: '/privacidad' }, 'Más información');
    copy.lastChild.append(link, document.createTextNode('.'));
    var actions = el('div', { class: 'cookie-bar-actions' });
    var accept = el('button', { type: 'button', id: 'cookie-accept', class: 'btn-primary' }, 'Aceptar');
    var essential = el('button', { type: 'button', id: 'cookie-essential', class: 'btn-ghost' }, 'Solo esenciales');
    accept.addEventListener('click', function () { choose('all'); });
    essential.addEventListener('click', function () { choose('essential'); });
    actions.append(accept, essential);
    banner.append(copy, actions);
    document.body.append(banner);
    return accept;
  }

  function open() {
    var first = banner ? banner.querySelector('button') : build();
    banner.hidden = false;
    first.focus();
  }

  window.Consent = {
    choice: read,
    // Hoy el sitio no usa cookies opcionales; cualquier función opcional futura debe preguntar aquí antes de activarse.
    allowsOptional: function () { return read() === 'all'; },
    open: open,
  };

  function init() {
    document.querySelectorAll('[data-consent-open]').forEach(function (b) { b.addEventListener('click', open); });
    if (read() === null) { build(); banner.hidden = false; }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
