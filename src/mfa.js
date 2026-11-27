'use strict';

const crypto = require('node:crypto');

/**
 * Desafíos de verificación por código de 6 dígitos (segundo factor).
 *  - El código dura 5 minutos, admite 5 intentos y 5 envíos por desafío.
 *  - Solo se guarda el hash del código; se compara en tiempo constante.
 *  - Viven en memoria: si el servidor se reinicia, la persona pide un código nuevo.
 */
const TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_SENDS = 5;
const RESEND_AFTER_MS = 60 * 1000;
const MAX_CHALLENGES = 5000;

const hashCode = (code, salt) => crypto.createHash('sha256').update(`${salt}:${code}`).digest();

class Challenges {
  constructor() {
    this.map = new Map();
  }

  /** Crea un desafío y devuelve { id, code }. El código debe enviarse por SMS y no guardarse en otro lado. */
  create({ userId, purpose }, now = Date.now()) {
    this.sweep(now);
    if (this.map.size >= MAX_CHALLENGES) throw new Error('Demasiadas verificaciones en curso.');
    const id = crypto.randomBytes(24).toString('base64url');
    const entry = { userId, purpose, salt: crypto.randomBytes(8).toString('hex'), codeHash: null, expiresAt: 0, attempts: 0, sends: 0, lastSent: 0 };
    this.map.set(id, entry);
    return { id, code: this.issue(entry, now) };
  }

  issue(entry, now) {
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    entry.codeHash = hashCode(code, entry.salt);
    entry.expiresAt = now + TTL_MS;
    entry.attempts = 0;
    entry.sends += 1;
    entry.lastSent = now;
    return code;
  }

  /** Nuevo código para el mismo desafío. Devuelve { code, userId } o { error, wait? }. */
  resend(id, now = Date.now()) {
    const entry = this.map.get(id);
    if (!entry) return { error: 'expired' };
    if (entry.sends >= MAX_SENDS) return { error: 'too_many' };
    const wait = entry.lastSent + RESEND_AFTER_MS - now;
    if (wait > 0) return { error: 'wait', wait: Math.ceil(wait / 1000) };
    return { code: this.issue(entry, now), userId: entry.userId, purpose: entry.purpose };
  }

  /** Comprueba el código. Éxito: { userId, purpose } y el desafío se consume (un solo uso). */
  verify(id, code, now = Date.now()) {
    const entry = this.map.get(id);
    if (!entry || now > entry.expiresAt) {
      this.map.delete(id);
      return { error: 'expired' };
    }
    entry.attempts += 1;
    const given = hashCode(String(code || '').replace(/\s+/g, ''), entry.salt);
    const ok = crypto.timingSafeEqual(given, entry.codeHash);
    if (!ok) {
      if (entry.attempts >= MAX_ATTEMPTS) {
        this.map.delete(id);
        return { error: 'locked' };
      }
      return { error: 'wrong', left: MAX_ATTEMPTS - entry.attempts };
    }
    this.map.delete(id);
    return { userId: entry.userId, purpose: entry.purpose };
  }

  get(id) {
    return this.map.get(id) || null;
  }

  sweep(now = Date.now()) {
    for (const [id, e] of this.map) if (now > e.expiresAt + TTL_MS) this.map.delete(id);
  }
}

module.exports = { Challenges, TTL_MS, MAX_ATTEMPTS };
