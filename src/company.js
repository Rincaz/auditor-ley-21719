'use strict';

const { AuditError } = require('./errors');

const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u001f\u007f<>]/;

/** Dígito verificador del RUT chileno (módulo 11). */
function rutDv(body) {
  let sum = 0;
  let factor = 2;
  for (let i = body.length - 1; i >= 0; i -= 1) {
    sum += Number(body[i]) * factor;
    factor = factor === 7 ? 2 : factor + 1;
  }
  const dv = 11 - (sum % 11);
  return dv === 11 ? '0' : dv === 10 ? 'K' : String(dv);
}

/** Acepta 76.123.456-7, 76123456-7 o 761234567. Devuelve "76.123.456-7" o null si no es un RUT válido. */
function normalizeRut(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/[.\s-]/g, '').toUpperCase();
  if (!/^\d{7,8}[\dK]$/.test(clean)) return null;
  const body = clean.slice(0, -1);
  const dv = clean.slice(-1);
  if (rutDv(body) !== dv) return null;
  return `${body.replace(/\B(?=(\d{3})+$)/g, '.')}-${dv}`;
}

const fail = (message, code = 'BAD_COMPANY') => {
  throw new AuditError(code, message, 400);
};

/**
 * Datos de la empresa de una cuenta: RUT, nombre y contacto. `normalizePhone` viene de accounts.js.
 * Se aceptan teléfonos fijos chilenos además de celulares, porque es el contacto de la empresa.
 */
function validateCompany(body, { normalizePhone }) {
  const data = body && typeof body === 'object' ? body : {};
  const text = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

  if (data.consent !== true) fail('Debes aceptar el tratamiento de los datos de tu empresa para guardarlos.', 'NO_CONSENT');

  const rut = normalizeRut(data.rut);
  if (!rut) fail('Escribe un RUT de empresa válido, por ejemplo 76.123.456-7.', 'BAD_RUT');

  const name = text(data.name);
  if (name.length < 2 || name.length > 120 || FORBIDDEN.test(name)) fail('Escribe el nombre de la empresa (entre 2 y 120 caracteres).', 'BAD_COMPANY_NAME');

  const contactName = text(data.contactName);
  if (contactName.length < 2 || contactName.length > 100 || FORBIDDEN.test(contactName)) fail('Escribe el nombre de la persona de contacto.', 'BAD_CONTACT_NAME');

  const contactEmail = text(data.contactEmail).toLowerCase();
  if (contactEmail.length > 254 || !EMAIL.test(contactEmail)) fail('Escribe un correo de contacto válido.', 'BAD_CONTACT_EMAIL');

  const rawPhone = text(data.contactPhone).replace(/[\s().-]/g, '');
  let contactPhone = normalizePhone(text(data.contactPhone));
  if (!contactPhone && /^(\+?56)?[2-9]\d{8}$/.test(rawPhone)) contactPhone = `+56${rawPhone.replace(/^\+?56/, '')}`; // fijo chileno
  if (!contactPhone) fail('Escribe un teléfono de contacto válido, por ejemplo +56 9 1234 5678.', 'BAD_CONTACT_PHONE');

  return { rut, name, contactName, contactEmail, contactPhone };
}

module.exports = { normalizeRut, validateCompany, rutDv };
