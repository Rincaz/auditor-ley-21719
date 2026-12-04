'use strict';

const Report = require('../public/report.js');
const { sendMail, MailError } = require('./mailer');

require('./env').loadEnv();

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const log = require('./logger');
const { AuditError } = require('./errors');
const crypto = require('node:crypto');
const { runAudit, getRegistry, latestResult } = require('./audit');
const { validateRequester } = require('./requester');
const { Consultations } = require('./consultas');
const render = require('./render');
const admin = require('./admin');
const { normalizeInput } = require('./net');
const { Registry } = require('./registry');
const { Users } = require('./users');
const { Accounts, lockResult, basicResult, tierOf, normalizePhone } = require('./accounts');
const { ContactRequests, STATUSES } = require('./contacts');

const sessions = new admin.Sessions();
const loginThrottle = new admin.LoginThrottle();

let users = null;
function getUsers() {
  if (!users) users = new Users(path.join(config.dataDir, 'users.json'));
  return users;
}
const accounts = new Accounts({ getUsers, adminSessions: sessions, throttle: loginThrottle });

let consultations = null;
function getConsultations() {
  if (!consultations) {
    consultations = new Consultations(path.join(config.dataDir, 'consultas.json'), {
      retentionMs: config.retentionDays * 24 * 3600 * 1000,
    });
  }
  return consultations;
}

let contacts = null;
function getContacts() {
  if (!contacts) {
    contacts = new ContactRequests(path.join(config.dataDir, 'contactos.json'), { retentionMs: config.retentionDays * 24 * 3600 * 1000 });
  }
  return contacts;
}

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Valores que se insertan en la política de privacidad (todo se escapa antes de insertarlo). */
function policyVars() {
  const { operator, contact } = config;
  const identity = [
    operator.name && `Razón social: ${operator.name}`,
    operator.rut && `RUT: ${operator.rut}`,
    operator.address && `Domicilio: ${operator.address}`,
  ].filter(Boolean);
  const channels = [
    operator.email && `por correo a ${operator.email}`,
    `mediante el formulario de contacto de ${contact.name} (${contact.url})`,
  ].filter(Boolean);
  return {
    OPERATOR_IDENTITY: identity.length ? identity.join(' · ') : `Responsable: ${contact.name}`,
    RIGHTS_CHANNEL: channels.join(' o '),
    CONTACT_NAME: contact.name,
    CONTACT_URL: contact.url,
    COOLDOWN_HOURS: String(config.cooldownHours),
    RETENTION_MONTHS: String(Math.round(config.retentionDays / 30)),
    POLICY_DATE: config.policyDate,
  };
}

function fillTemplate(source) {
  const vars = policyVars();
  return source.replace(/\{\{([A-Z_]+)\}\}/g, (m, key) => (key in vars ? escapeHtml(vars[key]) : m));
}

const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

/* ---------------- límites de uso (en memoria) ---------------- */

const hits = new Map(); // ip -> timestamps
const dailyHits = new Map(); // "u:<id>" | "v:<ip>" -> marcas de tiempo de las últimas 24 horas (solo en memoria)
const DAY_MS = 24 * 3600 * 1000;
let running = 0;

/** Cuenta una revisión en el tope diario. Devuelve false (sin contar) si ya se alcanzó el máximo. */
function takeDaily(key, max, now = Date.now()) {
  const recent = (dailyHits.get(key) || []).filter((t) => now - t < DAY_MS);
  if (recent.length >= max) { dailyHits.set(key, recent); return false; }
  recent.push(now);
  dailyHits.set(key, recent);
  return true;
}

function clientIp(req) {
  if (config.trustProxy) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > config.ratePerMinute;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) {
    if (!list.some((t) => now - t < 60000)) hits.delete(ip);
  }
  for (const [key, list] of dailyHits) {
    if (!list.some((t) => now - t < DAY_MS)) dailyHits.delete(key);
  }
}, 60000).unref();

/* ---------------- utilidades HTTP ---------------- */

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req, limit = 2048) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new AuditError('BODY_TOO_LARGE', 'La solicitud es demasiado grande.', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new AuditError('BAD_JSON', 'La solicitud no es válida.', 400));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    return res.end();
  }
  if (pathname === '/') pathname = '/index.html';
  if (pathname === '/privacidad') pathname = '/privacidad.html';
  if (pathname === '/admin') pathname = '/admin.html';
  const file = path.join(PUBLIC_DIR, path.normalize(pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    return res.end();
  }
  return fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('No encontrado');
    }
    const body = path.basename(file) === 'privacidad.html' ? fillTemplate(data.toString('utf8')) : data;
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      ...(path.basename(file) === 'admin.html' ? { 'X-Robots-Tag': 'noindex, nofollow' } : {}),
    });
    return res.end(req.method === 'HEAD' ? undefined : body);
  });
}

/** Ajusta un resultado completo al nivel de acceso de quien lo pide. */
function shapeFor(tier, full) {
  if (tier === 'locked') return lockResult(full);
  if (tier === 'basic') return basicResult(full);
  return { ...full, tier: 'full' };
}

async function handleAudit(req, res) {
  const ip = clientIp(req);
  if (rateLimited(ip)) {
    return sendJson(res, 429, { error: 'Hiciste muchas revisiones seguidas. Espera un minuto e inténtalo de nuevo.' });
  }
  if (running >= config.maxConcurrent) {
    return sendJson(res, 503, { error: 'Hay muchas revisiones en curso. Inténtalo de nuevo en unos segundos.' });
  }

  running += 1;
  try {
    const body = await readJsonBody(req);
    const auth = accounts.authFor(req);
    // Con cuenta verificada los datos de contacto salen de la cuenta (el consentimiento se dio al registrarse).
    const requester = validateRequester(auth && auth.user ? { name: auth.user.name, email: auth.user.email, consent: true } : body); // antes de cualquier trabajo pesado
    // Tope diario: sin cuenta es más bajo; los administradores no tienen tope.
    if (!auth || auth.role === 'user') {
      const max = auth ? config.limits.userDaily : config.limits.visitorDaily;
      if (!takeDaily(auth ? `u:${auth.user.id}` : `v:${ip}`, max)) {
        return sendJson(res, 429, {
          error: auth
            ? `Llegaste al máximo de ${max} revisiones por día. Vuelve a intentarlo mañana.`
            : `Llegaste al máximo de ${max} revisiones diarias sin cuenta. Crea una cuenta para hacer más o vuelve mañana.`,
          code: 'DAILY_LIMIT',
        });
      }
    }
    const result = await runAudit(body.url);
    // 'site' es la clave del registro: permite al administrador unir sitios y consultas aunque haya redirecciones.
    const site = Registry.keyFor(normalizeInput(body.url).url);
    const consultations = getConsultations();
    consultations.add({ ...requester, host: result.host, site });
    await consultations.persist();
    // Visitante: solo el puntaje. Cuenta sin datos de empresa: criterios sin explicaciones. Con empresa (o administrador): todo.
    return sendJson(res, 200, shapeFor(tierOf(auth), result));
  } catch (err) {
    if (err instanceof AuditError) {
      // Por privacidad no se registra la IP de quien consulta.
      log.warn('audit_rejected', { code: err.code });
      return sendJson(res, err.status, { error: err.message, code: err.code });
    }
    log.error('audit_crashed', { message: err.message, stack: err.stack });
    return sendJson(res, 500, { error: 'Ocurrió un problema inesperado al hacer la revisión. Inténtalo nuevamente.' });
  } finally {
    running -= 1;
  }
}

/** Último resultado completo de un sitio ya auditado: lo piden los usuarios registrados tras iniciar sesión. */
async function handleReport(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
  if (!accounts.authFor(req)) return sendJson(res, 401, { error: 'Inicia sesión para ver el detalle del informe.' });
  if (rateLimited(`report:${clientIp(req)}`)) return sendJson(res, 429, { error: 'Demasiadas solicitudes.' });
  try {
    const body = await readJsonBody(req);
    const full = latestResult(body.url);
    return full ? sendJson(res, 200, shapeFor(tierOf(accounts.authFor(req)), full)) : sendJson(res, 404, { error: 'Ese sitio no tiene una revisión reciente. Vuelve a auditarlo.' });
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.message });
  }
}

/** Envía el informe en PDF al correo de la cuenta (nunca a otra dirección). */
const emailSends = new Map(); // userId -> marcas de tiempo de los envíos de la última hora
async function handleEmailReport(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
  const auth = accounts.authFor(req);
  if (!auth) return sendJson(res, 401, { error: 'Inicia sesión para recibir el informe por correo.' });
  if (auth.role !== 'user') return sendJson(res, 403, { error: 'Esta función es para cuentas de usuario con correo registrado.' });
  if (tierOf(auth) !== 'full') return sendJson(res, 403, { error: 'Completa los datos de tu empresa para recibir el informe por correo.', code: 'NEEDS_COMPANY' });
  const now = Date.now();
  const recent = (emailSends.get(auth.user.id) || []).filter((t) => now - t < 3600000);
  if (recent.length && now - recent[recent.length - 1] < 30000) return sendJson(res, 429, { error: 'Espera unos segundos antes de pedir otro envío.' });
  if (recent.length >= 5) return sendJson(res, 429, { error: 'Llegaste al máximo de 5 envíos por hora. Inténtalo más tarde.' });
  try {
    const body = await readJsonBody(req);
    const full = latestResult(body.url);
    if (!full) return sendJson(res, 404, { error: 'Ese sitio no tiene una revisión reciente. Vuelve a auditarlo.' });
    const pdf = Buffer.from(Report.buildPdf(full));
    emailSends.set(auth.user.id, [...recent, now]);
    const sent = await sendMail({
      to: auth.user.email,
      subject: `Informe Ley 21.719: ${full.host}`,
      text: `Hola ${auth.user.name},\n\nAdjuntamos el informe de cumplimiento de la Ley 21.719 de ${full.host}${full.score == null ? '' : ` (${full.score}%)`}.\n\nEs una revisión automática de referencia y no reemplaza una asesoría legal.\n`,
      attachments: [{ filename: Report.fileName(full), type: 'application/pdf', content: pdf }],
    });
    if (sent.simulated) {
      emailSends.set(auth.user.id, recent);
      return sendJson(res, 200, { ok: true, simulated: true });
    }
    log.info('report_emailed', { host: full.host });
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    if (err instanceof MailError) {
      emailSends.set(auth.user.id, recent); // un fallo no gasta el cupo
      log.error('report_email_failed', { message: err.message });
      return sendJson(res, 502, { error: 'No pudimos enviar el correo en este momento. Inténtalo más tarde o descarga el PDF.' });
    }
    return sendJson(res, err.status || 400, { error: err.message });
  }
}

/** «Quiero que me contacten»: el usuario o visitante pide ayuda para cumplir; la solicitud llega al panel del administrador. */
async function handleContact(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
  if (rateLimited(`contact:${clientIp(req)}`)) return sendJson(res, 429, { error: 'Demasiadas solicitudes. Espera un minuto.' });
  const auth = accounts.authFor(req);
  if (auth && auth.role === 'admin') return sendJson(res, 403, { error: 'Los administradores no necesitan pedir contacto.' });
  try {
    const body = await readJsonBody(req, 4096);
    if (body.contactConsent !== true) {
      return sendJson(res, 400, { error: 'Para que te contactemos debes aceptar que usemos tus datos de contacto con ese fin.' });
    }
    const full = latestResult(body.url);
    if (!full) return sendJson(res, 404, { error: 'Ese sitio no tiene una revisión reciente. Vuelve a auditarlo.' });

    let who;
    if (auth) {
      const co = auth.user.company;
      who = {
        source: 'user',
        name: (co && co.contactName) || auth.user.name,
        email: (co && co.contactEmail) || auth.user.email,
        phone: (co && co.contactPhone) || auth.user.phone,
        company: co ? { rut: co.rut, name: co.name } : null,
      };
    } else {
      const requester = validateRequester(body); // nombre, correo y consentimiento de la consulta
      const phone = typeof body.phone === 'string' && body.phone.trim() ? normalizePhone(body.phone.trim()) : null;
      if (body.phone && String(body.phone).trim() && !phone) return sendJson(res, 400, { error: 'Escribe un celular válido, por ejemplo +56 9 1234 5678, o déjalo en blanco.' });
      who = { source: 'visitor', ...requester, phone, company: null };
    }
    // eslint-disable-next-line no-control-regex
    const message = typeof body.message === 'string' ? body.message.replace(/[\u0000-\u001f\u007f<>]/g, ' ').trim().slice(0, 500) : '';
    const store = getContacts();
    const { duplicate } = store.add({ ...who, message, host: full.host, site: Registry.keyFor(normalizeInput(body.url).url), score: full.score });
    await store.persist();
    log.info('contact_requested', { source: who.source, duplicate });
    return sendJson(res, 200, { ok: true, duplicate });
  } catch (err) {
    if (err instanceof AuditError) return sendJson(res, err.status, { error: err.message, code: err.code });
    log.error('contact_failed', { message: err.message });
    return sendJson(res, err.status || 400, { error: err.message || 'No pudimos registrar tu solicitud.' });
  }
}

/* -------- administración: inicio de sesión, panel de sitios y derechos de acceso/supresión -------- */

const bearer = (req) => String(req.headers.authorization || '').replace(/^Bearer /, '');

/** Autorizado con una sesión iniciada en /admin o con el ADMIN_TOKEN de automatización. */
function adminAuthorized(req) {
  const given = bearer(req);
  if (sessions.valid(given)) return true;
  const token = process.env.ADMIN_TOKEN;
  if (!token) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Sitios auditados con su contador y quién los consultó. */
function siteReport() {
  const records = getConsultations().all();
  const bySite = new Map();
  for (const r of records) {
    // Registros antiguos no tienen 'site': se deduce del dominio final sin "www.".
    const key = r.site || String(r.host || '').replace(/^www\./, '');
    if (!bySite.has(key)) bySite.set(key, []);
    bySite.get(key).push({ name: r.name, email: r.email, at: r.at });
  }
  const sites = getRegistry().list().map((rec) => ({
    host: rec.host,
    count: rec.count,
    firstAt: rec.firstAt,
    lastAt: rec.lastAt,
    score: rec.lastResult ? rec.lastResult.score : null,
    level: rec.lastResult && rec.lastResult.level ? rec.lastResult.level.label : null,
    requesters: (bySite.get(rec.host) || []).sort((a, b) => b.at.localeCompare(a.at)),
  }));
  sites.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  return { generatedAt: new Date().toISOString(), totals: { sites: sites.length, audits: sites.reduce((n, x) => n + x.count, 0), queries: records.length }, sites };
}

async function handleLogin(req, res) {
  const ip = clientIp(req);
  const wait = loginThrottle.blockedFor(ip);
  if (wait) return sendJson(res, 429, { error: `Demasiados intentos fallidos. Inténtalo de nuevo en ${Math.ceil(wait / 60)} minuto(s).` });
  const body = await readJsonBody(req);
  const ok = admin.checkCredentials(String(body.user || ''), String(body.password || ''));
  if (!ok) {
    loginThrottle.fail(ip);
    log.warn('admin_login_failed'); // sin IP ni usuario, por privacidad
    return sendJson(res, 401, { error: 'Usuario o contraseña incorrectos.' });
  }
  loginThrottle.success(ip);
  log.info('admin_login_ok');
  return sendJson(res, 200, sessions.create());
}

async function handleAdmin(req, res, pathname) {
  const hasLogin = admin.configured();
  if (!hasLogin && !process.env.ADMIN_TOKEN) return sendJson(res, 404, { error: 'No encontrado.' });
  if (rateLimited(`admin:${clientIp(req)}`)) return sendJson(res, 429, { error: 'Demasiadas solicitudes.' });
  try {
    if (pathname === '/api/admin/login') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
      if (!hasLogin) return sendJson(res, 404, { error: 'No encontrado.' });
      return await handleLogin(req, res);
    }
    if (!adminAuthorized(req)) return sendJson(res, 401, { error: 'No autorizado.' });
    if (pathname === '/api/admin/logout' && req.method === 'POST') {
      sessions.destroy(bearer(req));
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/admin/sites' && req.method === 'GET') return sendJson(res, 200, siteReport());
    if (pathname === '/api/admin/contacts' && req.method === 'GET') {
      return sendJson(res, 200, { pending: getContacts().pendingCount(), contacts: getContacts().all() });
    }
    if (pathname === '/api/admin/contacts/status' && req.method === 'POST') {
      const { id, status } = await readJsonBody(req);
      if (!STATUSES.includes(status)) return sendJson(res, 400, { error: 'Estado no válido.' });
      const rec = getContacts().setStatus(String(id || ''), status);
      if (!rec) return sendJson(res, 404, { error: 'No encontramos esa solicitud.' });
      await getContacts().persist();
      return sendJson(res, 200, { ok: true, contact: rec });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
    const { email } = await readJsonBody(req);
    if (typeof email !== 'string' || !email.includes('@')) return sendJson(res, 400, { error: 'Indica un correo válido.' });
    if (pathname === '/api/admin/consultas/export') {
      const acct = getUsers().findByEmail(email);
      return sendJson(res, 200, {
        email,
        records: getConsultations().find(email),
        contactRequests: getContacts().find(email),
        account: acct ? { name: acct.name, email: acct.email, phone: acct.phone, company: acct.company || null, createdAt: acct.createdAt } : null,
      });
    }
    if (pathname === '/api/admin/consultas/delete') {
      const consultations = getConsultations();
      const removed = consultations.deleteByEmail(email);
      await consultations.persist();
      const accountRemoved = getUsers().deleteByEmail(email); // derecho de supresión: también la cuenta (con su empresa)
      if (accountRemoved) await getUsers().persist();
      const contactsRemoved = getContacts().deleteByEmail(email); // y sus solicitudes de contacto
      if (contactsRemoved) await getContacts().persist();
      return sendJson(res, 200, { email, removed, accountRemoved, contactsRemoved });
    }
    return sendJson(res, 404, { error: 'No encontrado.' });
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.message });
  }
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');

  if (pathname.startsWith('/api/admin/')) return handleAdmin(req, res, pathname);
  if (pathname.startsWith('/api/auth/')) {
    return accounts.handle(req, res, pathname, { sendJson, readJsonBody, clientIp, rateLimited });
  }
  if (pathname === '/api/audit/report') return handleReport(req, res);
  if (pathname === '/api/audit/email') return handleEmailReport(req, res);
  if (pathname === '/api/audit/contact') return handleContact(req, res);
  if (pathname === '/api/audit') {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { error: 'Método no permitido.' });
    }
    return handleAudit(req, res);
  }
  if (pathname === '/api/health') return sendJson(res, 200, { ok: true, render: { mode: config.renderMode, state: render.renderState() } });
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);

  res.setHeader('Allow', 'GET, HEAD, POST');
  return sendJson(res, 405, { error: 'Método no permitido.' });
});

server.requestTimeout = 30000;
server.headersTimeout = 10000;

if (require.main === module) {
  // Sin clave los datos personales quedarían en texto plano: se exige DATA_KEY salvo opt-out explícito.
  if (!process.env.DATA_KEY && process.env.ALLOW_PLAINTEXT_DATA !== '1') {
    log.error('data_key_missing', { hint: 'Define DATA_KEY (genera una con: node scripts/genkey.js) o ALLOW_PLAINTEXT_DATA=1 solo para desarrollo.' });
    process.exit(1);
  }
  server.listen(config.port, config.host, () => log.info('server_started', { port: config.port, host: config.host }));
  if (!config.operator.name || !config.operator.rut) {
    log.warn('operator_identity_missing', { hint: 'Define OPERATOR_NAME y OPERATOR_RUT: la política de privacidad debe identificar al responsable.' });
  }
  log.info('mail_provider', { provider: require('./mailer').providerName() });
  log.info('render_mode', { mode: config.renderMode, available: render.available() });
  render.keepAlive(); // instala Playwright/Chromium si faltan y mantiene el navegador activo

  // Retención: elimina del registro los sitios sin actividad dentro del plazo definido.
  const registry = getRegistry();
  const consultas = getConsultations();
  setInterval(() => {
    const removed = registry.purge();
    const removedConsultas = consultas.purge();
    const removedContacts = getContacts().purge();
    if (removedContacts) getContacts().persist().catch((e) => log.error('contacts_persist_failed', { message: e.message }));
    const removedUsers = getUsers().purgeUnverified() + getUsers().purgeInactive(config.retentionDays * 24 * 3600 * 1000);
    if (removedUsers) getUsers().persist().catch((e) => log.error('users_persist_failed', { message: e.message }));
    if (removed || removedConsultas || removedUsers) log.info('retention_purge', { sites: removed, consultas: removedConsultas, users: removedUsers });
  }, 6 * 3600 * 1000).unref();

  const shutdown = (signal) => {
    log.info('server_stopping', { signal });
    render.closeBrowser().finally(() => Promise.all([registry.queue, consultas.queue, getUsers().queue, getContacts().queue]).finally(() => server.close(() => process.exit(0))));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => log.error('unhandled_rejection', { reason: String(reason) }));
}

module.exports = { server };
