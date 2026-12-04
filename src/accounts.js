'use strict';

const crypto = require('node:crypto');
const admin = require('./admin');
const log = require('./logger');
const sms = require('./sms');
const { Challenges } = require('./mfa');
const { AuditError } = require('./errors');
const { validateCompany } = require('./company');

/**
 * Cuentas de usuarios con segundo factor por SMS.
 *
 *  Registro : datos + contraseña -> código SMS -> teléfono verificado -> sesión.
 *  Ingreso  : correo + contraseña -> código SMS -> sesión. (El administrador de /admin entra por el
 *             mismo formulario con su usuario y contraseña, sin SMS.)
 *
 * Las sesiones de usuario están separadas de las de administrador: un token de usuario nunca abre el panel.
 */
const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_NAME_CHARS = /[\u0000-\u001f\u007f<>]/;
const DUMMY_HASH = admin.hashPassword(crypto.randomBytes(12).toString('hex')); // iguala el tiempo si el usuario no existe

// Tope de SMS para que el registro no sirva para molestar a terceros ni para gastar crédito.
const SMS_PER_HOUR = { ip: 6, phone: 4 };
const HOUR = 3600 * 1000;

const bearer = (req) => String(req.headers.authorization || '').replace(/^Bearer /, '');
const publicUser = (u) => ({ name: u.name, email: u.email, phoneHint: maskPhone(u.phone), hasCompany: Boolean(u.company) });

function fail(status, message, code) {
  throw new AuditError(code || 'AUTH', message, status);
}

/** Acepta +56 9 1234 5678, 912345678, 9 1234 5678, +1 555…: devuelve E.164 o null. Sin prefijo se asume Chile. */
function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  let digits = raw.replace(/[\s().-]/g, '');
  if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
  if (!digits.startsWith('+')) {
    if (/^9\d{8}$/.test(digits)) digits = `+56${digits}`;
    else if (/^569\d{8}$/.test(digits)) digits = `+${digits}`;
    else return null;
  }
  if (!/^\+[1-9]\d{7,14}$/.test(digits)) return null;
  // Para Chile se exige celular (+56 9 y 8 dígitos): el SMS no llega a teléfonos fijos.
  if (digits.startsWith('+56') && !/^\+569\d{8}$/.test(digits)) return null;
  return digits;
}

function maskPhone(phone) {
  const p = String(phone || '');
  return p.length > 6 ? `${p.slice(0, 3)} ••• ••• ${p.slice(-2)}` : '•••';
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) {
    fail(400, 'La contraseña debe tener entre 10 y 128 caracteres.', 'BAD_PASSWORD');
  }
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password)) {
    fail(400, 'La contraseña debe incluir letras y números.', 'BAD_PASSWORD');
  }
}

function validateRegistration(body) {
  const data = body && typeof body === 'object' ? body : {};
  const name = typeof data.name === 'string' ? data.name.replace(/\s+/g, ' ').trim() : '';
  if (name.length < 2 || name.length > 100 || FORBIDDEN_NAME_CHARS.test(name)) fail(400, 'Escribe tu nombre (entre 2 y 100 caracteres).', 'BAD_NAME');
  const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
  if (email.length > 254 || !EMAIL.test(email)) fail(400, 'Escribe un correo electrónico válido.', 'BAD_EMAIL');
  const phone = normalizePhone(data.phone);
  if (!phone) fail(400, 'Escribe un celular válido, por ejemplo +56 9 1234 5678.', 'BAD_PHONE');
  validatePassword(data.password);
  if (data.consent !== true) fail(400, 'Para crear la cuenta debes aceptar el tratamiento de tus datos según la política de privacidad.', 'NO_CONSENT');
  return { name, email, phone, password: data.password };
}

class Accounts {
  /**
   * @param {object} deps
   * @param {() => import('./users').Users} deps.getUsers
   * @param {object} deps.adminSessions  sesiones del panel (admin.Sessions)
   * @param {object} deps.throttle       bloqueo por intentos fallidos (admin.LoginThrottle)
   */
  constructor({ getUsers, adminSessions, throttle }) {
    this.getUsers = getUsers;
    this.adminSessions = adminSessions;
    this.throttle = throttle;
    this.userSessions = new admin.Sessions(5000);
    this.challenges = new Challenges();
    this.smsHits = new Map(); // "ip:1.2.3.4" | "phone:+56…" -> marcas de tiempo
  }

  /** ¿Se puede enviar otro SMS para esta IP y este teléfono en la última hora? Registra el envío si sí. */
  smsAllowed(ip, phone, now = Date.now()) {
    const keys = [[`ip:${ip}`, SMS_PER_HOUR.ip], [`phone:${phone}`, SMS_PER_HOUR.phone]];
    const recent = keys.map(([k, max]) => [k, max, (this.smsHits.get(k) || []).filter((t) => now - t < HOUR)]);
    if (recent.some(([, max, list]) => list.length >= max)) return false;
    recent.forEach(([k, , list]) => { list.push(now); this.smsHits.set(k, list); });
    return true;
  }

  /**
   * Quién hace la solicitud: { role: 'admin' } con sesión de /admin o ADMIN_TOKEN,
   * { role: 'user', user } con sesión de usuario, o null (visitante sin cuenta).
   */
  authFor(req) {
    const token = bearer(req);
    if (!token) return null;
    if (this.adminSessions.valid(token)) return { role: 'admin' };
    const envToken = process.env.ADMIN_TOKEN;
    if (envToken) {
      const a = Buffer.from(token);
      const b = Buffer.from(envToken);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return { role: 'admin' };
    }
    const meta = this.userSessions.get(token);
    if (!meta) return null;
    const user = this.getUsers().findById(meta.userId);
    return user && user.phoneVerified ? { role: 'user', user } : null;
  }

  async startChallenge(user, purpose, ip) {
    if (!this.smsAllowed(ip, user.phone)) fail(429, 'Pediste demasiados códigos. Espera un rato antes de intentarlo de nuevo.', 'SMS_LIMIT');
    const { id, code } = this.challenges.create({ userId: user.id, purpose });
    try {
      await sms.sendCode(user.phone, code);
    } catch (err) {
      this.challenges.map.delete(id);
      log.error('sms_failed', { message: err.message });
      fail(502, 'No pudimos enviar el SMS. Revisa el número e inténtalo más tarde.', 'SMS_FAILED');
    }
    return { challengeId: id, purpose, phoneHint: maskPhone(user.phone) };
  }

  sessionFor(user) {
    return { ...this.userSessions.create(Date.now(), { userId: user.id }), role: 'user', user: { name: user.name, email: user.email, hasCompany: Boolean(user.company) } };
  }

  async register(body, ip) {
    const data = validateRegistration(body);
    const users = this.getUsers();
    const byEmail = users.findByEmail(data.email);
    const byPhone = users.findByPhone(data.phone);
    if ((byEmail && byEmail.phoneVerified) || (byPhone && byPhone.phoneVerified && byPhone !== byEmail)) {
      fail(409, 'Ya existe una cuenta con ese correo o celular. Inicia sesión.', 'EXISTS');
    }
    // Cuenta a medio crear (sin teléfono verificado): se reemplaza con los datos nuevos.
    const stale = [byEmail, byPhone].filter(Boolean);
    stale.forEach((u) => users.remove(u.id));
    const user = users.add({ name: data.name, email: data.email, phone: data.phone, passHash: admin.hashPassword(data.password) });
    try {
      const challenge = await this.startChallenge(user, 'register', ip);
      await users.persist();
      return challenge;
    } catch (err) {
      users.remove(user.id);
      throw err;
    }
  }

  async login(body, ip) {
    const identifier = String((body && body.identifier) || '').trim();
    const password = String((body && body.password) || '');
    if (!identifier || !password) fail(400, 'Escribe tu correo y contraseña.', 'BAD_LOGIN');

    // 1) Administrador: mismo formulario, sin SMS.
    if (admin.configured() && admin.checkCredentials(identifier, password)) {
      this.throttle.success(ip);
      log.info('admin_login_ok');
      return { ...this.adminSessions.create(), role: 'admin' };
    }

    // 2) Usuario: la contraseña se verifica siempre (con un hash falso si no existe) para igualar tiempos.
    const user = this.getUsers().findByEmail(identifier);
    const passOk = admin.verifyPassword(password, user ? user.passHash : DUMMY_HASH);
    if (!user || !passOk) {
      this.throttle.fail(ip);
      log.warn('login_failed');
      fail(401, 'Correo o contraseña incorrectos.', 'BAD_CREDENTIALS');
    }
    this.throttle.success(ip);
    // Teléfono sin verificar: se retoma la verificación del registro.
    return this.startChallenge(user, user.phoneVerified ? 'login' : 'register', ip);
  }

  /**
   * Olvidé mi contraseña: envía un código por SMS al celular registrado. La respuesta es la misma exista o no la cuenta,
   * para que nadie pueda averiguar qué correos están registrados.
   */
  async forgot(body, ip) {
    const email = String((body && body.identifier) || '').trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 254) fail(400, 'Escribe el correo con el que creaste tu cuenta.', 'BAD_EMAIL');
    const user = this.getUsers().findByEmail(email);
    const generic = 'tu celular registrado';
    if (!user || !user.phoneVerified) {
      // Desafío falso: ningún SMS sale y ningún código sirve, pero el comportamiento externo es idéntico.
      if (!this.smsAllowed(ip, `fake:${crypto.randomBytes(4).toString('hex')}`)) fail(429, 'Pediste demasiados códigos. Espera un rato antes de intentarlo de nuevo.', 'SMS_LIMIT');
      const { id } = this.challenges.create({ userId: null, purpose: 'reset' });
      return { challengeId: id, purpose: 'reset', phoneHint: generic };
    }
    const started = await this.startChallenge(user, 'reset', ip);
    return { ...started, phoneHint: generic };
  }

  /** Cambia la contraseña con el código recibido por SMS y cierra todas las sesiones abiertas de esa cuenta. */
  async reset(body) {
    const id = String((body && body.challengeId) || '');
    validatePassword(body && body.password); // antes de gastar un intento del código
    const entry = this.challenges.get(id);
    if (!entry || entry.purpose !== 'reset') fail(400, 'El código venció. Pide uno nuevo.', 'CODE_EXPIRED');
    const result = this.challenges.verify(id, body.code);
    if (result.error === 'expired') fail(400, 'El código venció. Pide uno nuevo.', 'CODE_EXPIRED');
    if (result.error === 'locked') fail(429, 'Demasiados intentos. Pide un código nuevo.', 'CODE_LOCKED');
    if (result.error === 'wrong') fail(400, `Código incorrecto. Te quedan ${result.left} intento(s).`, 'CODE_WRONG');
    const users = this.getUsers();
    if (!result.userId || !users.setPassword(result.userId, admin.hashPassword(body.password))) fail(400, 'El código venció. Pide uno nuevo.', 'CODE_EXPIRED');
    await users.persist();
    this.userSessions.destroyWhere('userId', result.userId);
    log.info('password_reset_ok');
    return { ok: true };
  }

  async verify(body) {
    const id = String((body && body.challengeId) || '');
    const entry = this.challenges.get(id);
    if (entry && entry.purpose === 'reset') fail(400, 'Ese código es para cambiar la contraseña.', 'CODE_PURPOSE');
    const result = this.challenges.verify(id, body && body.code);
    if (result.error === 'expired') fail(400, 'El código venció. Pide uno nuevo.', 'CODE_EXPIRED');
    if (result.error === 'locked') fail(429, 'Demasiados intentos. Pide un código nuevo.', 'CODE_LOCKED');
    if (result.error === 'wrong') fail(400, `Código incorrecto. Te quedan ${result.left} intento(s).`, 'CODE_WRONG');

    const users = this.getUsers();
    const user = users.findById(result.userId);
    if (!user) fail(400, 'La cuenta ya no existe. Regístrate de nuevo.', 'NO_USER');
    if (result.purpose === 'register') user.phoneVerified = true;
    user.lastLoginAt = new Date().toISOString();
    await users.persist();
    log.info('user_login_ok', { purpose: result.purpose });
    return this.sessionFor(user);
  }

  async resend(body, ip) {
    const id = String((body && body.challengeId) || '');
    const entry = this.challenges.get(id);
    if (entry && entry.userId === null) { // desafío falso de «olvidé mi contraseña»: misma respuesta, sin enviar nada
      const next = this.challenges.resend(id);
      if (next.error === 'wait') fail(429, `Espera ${next.wait} segundos para pedir otro código.`, 'CODE_WAIT');
      if (next.error) fail(429, 'Ya pediste el máximo de códigos. Empieza de nuevo.', 'CODE_LIMIT');
      return { ok: true, phoneHint: 'tu celular registrado' };
    }
    const user = entry && this.getUsers().findById(entry.userId);
    if (!user) fail(400, 'La verificación venció. Empieza de nuevo.', 'CODE_EXPIRED');
    if (!this.smsAllowed(ip, user.phone)) fail(429, 'Pediste demasiados códigos. Espera un rato antes de intentarlo de nuevo.', 'SMS_LIMIT');
    const next = this.challenges.resend(id);
    if (next.error === 'wait') fail(429, `Espera ${next.wait} segundos para pedir otro código.`, 'CODE_WAIT');
    if (next.error) fail(429, 'Ya pediste el máximo de códigos. Empieza de nuevo.', 'CODE_LIMIT');
    try {
      await sms.sendCode(user.phone, next.code);
    } catch (err) {
      log.error('sms_failed', { message: err.message });
      fail(502, 'No pudimos enviar el SMS. Inténtalo más tarde.', 'SMS_FAILED');
    }
    return { ok: true, phoneHint: entry.purpose === 'reset' ? 'tu celular registrado' : maskPhone(user.phone) };
  }

  /** Guarda el perfil de empresa de la cuenta que hace la solicitud. */
  saveCompany(req, body) {
    const auth = this.authFor(req);
    if (!auth || auth.role !== 'user') fail(401, 'Inicia sesión con tu cuenta para guardar los datos de tu empresa.', 'AUTH');
    const company = validateCompany(body, { normalizePhone });
    const users = this.getUsers();
    users.setCompany(auth.user.id, company);
    users.persist().catch((err) => log.error('users_persist_failed', { message: err.message }));
    return { ok: true, company: auth.user.company };
  }

  me(req) {
    const auth = this.authFor(req);
    if (!auth) return null;
    return auth.role === 'admin' ? { role: 'admin', name: 'Administrador' } : { role: 'user', ...publicUser(auth.user) };
  }

  logout(req) {
    const token = bearer(req);
    this.userSessions.destroy(token);
    this.adminSessions.destroy(token);
  }

  /**
   * Atiende /api/auth/*. Devuelve false si la ruta no es de este módulo.
   * @param {{sendJson:Function, readJsonBody:Function, clientIp:Function, rateLimited:Function}} http
   */
  async handle(req, res, pathname, http) {
    if (!pathname.startsWith('/api/auth/')) return false;
    const { sendJson, readJsonBody, clientIp, rateLimited } = http;
    const ip = clientIp(req);
    try {
      if (pathname === '/api/auth/me' && req.method === 'GET') {
        const me = this.me(req);
        return sendJson(res, me ? 200 : 401, me || { error: 'Sin sesión.' });
      }
      if (pathname === '/api/auth/company' && req.method === 'GET') {
        const auth = this.authFor(req);
        if (!auth || auth.role !== 'user') return sendJson(res, 401, { error: 'Inicia sesión con tu cuenta.' });
        return sendJson(res, 200, { company: auth.user.company || null });
      }
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
      if (rateLimited(`auth:${ip}`)) return sendJson(res, 429, { error: 'Demasiadas solicitudes. Espera un minuto.' });

      if (pathname === '/api/auth/logout') {
        this.logout(req);
        return sendJson(res, 200, { ok: true });
      }
      const wait = this.throttle.blockedFor(ip);
      if (wait) return sendJson(res, 429, { error: `Demasiados intentos fallidos. Inténtalo de nuevo en ${Math.ceil(wait / 60)} minuto(s).` });

      const body = await readJsonBody(req, 4096);
      if (pathname === '/api/auth/register') return sendJson(res, 200, await this.register(body, ip));
      if (pathname === '/api/auth/login') return sendJson(res, 200, await this.login(body, ip));
      if (pathname === '/api/auth/verify') return sendJson(res, 200, await this.verify(body));
      if (pathname === '/api/auth/resend') return sendJson(res, 200, await this.resend(body, ip));
      if (pathname === '/api/auth/company') return sendJson(res, 200, this.saveCompany(req, body));
      if (pathname === '/api/auth/forgot') return sendJson(res, 200, await this.forgot(body, ip));
      if (pathname === '/api/auth/reset') return sendJson(res, 200, await this.reset(body));
      return sendJson(res, 404, { error: 'No encontrado.' });
    } catch (err) {
      if (err instanceof AuditError) return sendJson(res, err.status, { error: err.message, code: err.code });
      log.error('auth_crashed', { message: err.message });
      return sendJson(res, 500, { error: 'Ocurrió un problema inesperado. Inténtalo nuevamente.' });
    }
  }
}

/**
 * Nivel de acceso: 'locked' (visitante), 'basic' (cuenta sin datos de empresa) o 'full' (cuenta con empresa, o administrador).
 * El nivel lo decide siempre el servidor: lo que no corresponde al nivel nunca sale en la respuesta.
 */
function tierOf(auth) {
  if (!auth) return 'locked';
  if (auth.role === 'admin') return 'full';
  return auth.user && auth.user.company ? 'full' : 'basic';
}

/** Cuenta básica: ve qué criterios cumple y cuáles no, pero sin las explicaciones ni el informe. */
function basicResult(result) {
  const { pages, ...rest } = result; // el detalle de qué se vio en cada página es solo para cuentas completas
  return {
    ...rest,
    tier: 'basic',
    categories: result.categories.map((c) => ({
      ...c,
      items: c.items.map((i) => ({ id: i.id, category: i.category, title: i.title, status: i.status, detail: '', detailLocked: true })),
    })),
  };
}

/** Resultado para visitantes sin cuenta: puntaje y resumen, sin el detalle ni los datos para el PDF. */
function lockResult(result) {
  const { categories, pages, ...rest } = result;
  return {
    ...rest,
    tier: 'locked',
    locked: true,
    categories: categories.map((c) => ({ key: c.key, name: c.name, locked: true, itemCount: c.items.length })),
  };
}

module.exports = { Accounts, lockResult, basicResult, tierOf, normalizePhone, maskPhone };
