'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

/**
 * Cifrado en reposo de los archivos de data/ con AES-256-GCM (cifrado autenticado:
 * detecta manipulación además de ocultar el contenido).
 *
 * La clave NO se guarda junto a los datos: llega por la variable de entorno DATA_KEY
 * (32 bytes en hex o base64). Cada escritura usa un IV aleatorio nuevo y el nombre del
 * archivo como dato autenticado, así un archivo no puede pasarse por otro.
 */
const MAGIC = 'AUD1';

class DataKeyError extends Error {}

function loadKey(raw = process.env.DATA_KEY) {
  if (!raw) return null;
  const value = raw.trim();
  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  if (key.length !== 32) throw new DataKeyError('DATA_KEY debe tener 32 bytes (64 caracteres hex o base64). Genera una con: node scripts/genkey.js');
  return key;
}

/** Devuelve el contenido a escribir: JSON cifrado si hay clave, JSON plano solo si se permitió. */
function seal(plainText, key, label) {
  if (!key) return plainText;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(label));
  const body = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  return JSON.stringify({ enc: MAGIC, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: body.toString('base64') });
}

/**
 * Lee un archivo. Devuelve { text, migrated }: migrated=true si estaba en texto plano y
 * hay clave (el llamador lo reescribe cifrado). Si no se puede descifrar lanza error:
 * nunca se sobrescribe un archivo con datos que no se pudieron leer.
 */
function open(file, key, label) {
  const raw = fs.readFileSync(file, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${label}: archivo corrupto`);
  }
  if (parsed && parsed.enc === MAGIC) {
    if (!key) throw new DataKeyError(`${label} está cifrado y falta DATA_KEY.`);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'));
      decipher.setAAD(Buffer.from(label));
      decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
      const text = Buffer.concat([decipher.update(Buffer.from(parsed.data, 'base64')), decipher.final()]).toString('utf8');
      return { text, migrated: false };
    } catch (e) {
      throw new DataKeyError(`${label} no se pudo descifrar: DATA_KEY incorrecta o archivo alterado.`);
    }
  }
  return { text: raw, migrated: Boolean(key) };
}

module.exports = { loadKey, seal, open, DataKeyError };
