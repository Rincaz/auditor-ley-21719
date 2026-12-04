'use strict';

const crypto = require('node:crypto');

/**
 * Acceso de administrador sin dependencias y sin cookies.
 *  - La contraseña nunca se guarda: solo su hash scrypt (ADMIN_PASSWORD_HASH).
 *  - Tras iniciar sesión se entrega un token aleatorio que el navegador envía en la cabecera
 *    Authorization (sessionStorage); al no usar cookies no hay riesgo de CSRF.
 *  - Intentos fallidos limitados por IP; el tiempo de respuesta no revela si el usuario existe.
 */
const SCRYPT = { N: 16384, r: 8, p: 1 };
const IDLE_MS = 30 * 60 * 1000;
const ABSOLUTE_MS = 8 * 3600 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const MAX_SESSIONS = 20;

function hashPassword(password, salt = crypto.randomBytes(16)) {
  const key = crypto.scryptSync(password, salt, 64, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !hash) return false;
  try {
    const expected = Buffer.from(hash, 'base64');
    const key = crypto.scryptSync(password, Buffer.from(salt, 'base64'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
    return crypto.timingSafeEqual(key, expected);
  } catch (err) {
    return false;
  }
}

const sha = (value) => crypto.createHash('sha256').update(String(value)).digest();

function configured() {
  return Boolean(process.env.ADMIN_USER && process.env.ADMIN_PASSWORD_HASH);
}

/** Comprueba usuario y contraseña haciendo siempre el mismo trabajo, exista o no el usuario. */
function checkCredentials(user, password) {
  const userOk = crypto.timingSafeEqual(sha(user), sha(process.env.ADMIN_USER || ''));
  const passOk = verifyPassword(String(password), process.env.ADMIN_PASSWORD_HASH);
  return userOk && passOk;
}

class Sessions {
  constructor(max = MAX_SESSIONS) {
    this.max = max;
    this.map = new Map(); // sha256(token) -> { created, seen, meta }
  }

  /** `meta` guarda datos de la sesión (por ejemplo el id del usuario). */
  create(now = Date.now(), meta = null) {
    this.sweep(now);
    if (this.map.size >= this.max) {
      const oldest = [...this.map.entries()].sort((a, b) => a[1].seen - b[1].seen)[0];
      this.map.delete(oldest[0]);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    this.map.set(sha(token).toString('hex'), { created: now, seen: now, meta });
    return { token, expiresAt: new Date(now + IDLE_MS).toISOString() };
  }

  valid(token, now = Date.now()) {
    return this.get(token, now) !== null;
  }

  /** Devuelve `meta` (o {} si no hay) cuando la sesión es válida y la renueva; si no, null. */
  get(token, now = Date.now()) {
    if (!token) return null;
    const id = sha(token).toString('hex');
    const s = this.map.get(id);
    if (!s) return null;
    if (now - s.seen > IDLE_MS || now - s.created > ABSOLUTE_MS) {
      this.map.delete(id);
      return null;
    }
    s.seen = now; // la sesión se renueva mientras se usa
    return s.meta || {};
  }

  destroy(token) {
    if (token) this.map.delete(sha(token).toString('hex'));
  }

  /** Cierra todas las sesiones cuyo `meta[key]` valga `value` (por ejemplo, las de un usuario al cambiar su contraseña). */
  destroyWhere(key, value) {
    let n = 0;
    for (const [id, s] of this.map) {
      if (s.meta && s.meta[key] === value) { this.map.delete(id); n += 1; }
    }
    return n;
  }

  sweep(now = Date.now()) {
    for (const [id, s] of this.map) {
      if (now - s.seen > IDLE_MS || now - s.created > ABSOLUTE_MS) this.map.delete(id);
    }
  }
}

class LoginThrottle {
  constructor() {
    this.map = new Map(); // ip -> { fails, first, lockUntil }
  }

  /** Segundos que faltan para poder reintentar, o 0 si puede intentar. */
  blockedFor(ip, now = Date.now()) {
    const e = this.map.get(ip);
    if (!e) return 0;
    if (e.lockUntil > now) return Math.ceil((e.lockUntil - now) / 1000);
    if (now - e.first > LOCK_MS) this.map.delete(ip);
    return 0;
  }

  fail(ip, now = Date.now()) {
    let e = this.map.get(ip);
    if (!e || now - e.first > LOCK_MS) e = { fails: 0, first: now, lockUntil: 0 };
    e.fails += 1;
    if (e.fails >= MAX_FAILS) e.lockUntil = now + LOCK_MS;
    this.map.set(ip, e);
  }

  success(ip) {
    this.map.delete(ip);
  }
}

module.exports = { hashPassword, verifyPassword, checkCredentials, configured, Sessions, LoginThrottle, IDLE_MS };
