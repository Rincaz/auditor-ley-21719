'use strict';

const { AuditError } = require('./errors');

const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_NAME_CHARS = /[\u0000-\u001f\u007f<>]/;

/**
 * Valida los datos de quien solicita la revisión: solo nombre y correo, con consentimiento expreso.
 * (Se piden los mínimos necesarios: nunca RUT ni dirección.)
 */
function validateRequester(body) {
  const fail = (message) => {
    throw new AuditError('BAD_REQUESTER', message, 400);
  };
  const data = body && typeof body === 'object' ? body : {};

  const name = typeof data.name === 'string' ? data.name.replace(/\s+/g, ' ').trim() : '';
  if (name.length < 2 || name.length > 100 || FORBIDDEN_NAME_CHARS.test(name)) {
    fail('Escribe tu nombre (entre 2 y 100 caracteres).');
  }

  const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
  if (email.length > 254 || !EMAIL.test(email)) fail('Escribe un correo electrónico válido.');

  if (data.consent !== true) {
    fail('Para continuar debes aceptar el uso de tu nombre y correo según la política de privacidad.');
  }
  return { name, email };
}

module.exports = { validateRequester };
