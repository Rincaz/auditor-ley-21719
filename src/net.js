'use strict';

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const zlib = require('node:zlib');
const config = require('./config');
const { AuditError } = require('./errors');

/* ------------------------------------------------------------------ */
/* Protección SSRF: el servidor jamás debe conectarse a redes internas */
/* ------------------------------------------------------------------ */

const blockList = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([addr, prefix]) => blockList.addSubnet(addr, prefix, 'ipv4'));
[
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
  ['2001:db8::', 32], ['64:ff9b::', 96], ['100::', 64],
].forEach(([addr, prefix]) => blockList.addSubnet(addr, prefix, 'ipv6'));

function isBlockedIp(ip) {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1];
  return blockList.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
}

/**
 * `lookup` personalizado: valida la IP en el momento exacto de conectar.
 * Así se cubre también el "DNS rebinding" (un dominio que resuelve a una IP
 * pública al validar y a una privada al conectar).
 */
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    if (!config.allowPrivate()) {
      const list = Array.isArray(address) ? address.map((a) => a.address) : [address];
      if (list.some(isBlockedIp)) {
        const blocked = new Error('Dirección no permitida');
        blocked.code = 'BLOCKED_ADDRESS';
        return callback(blocked);
      }
    }
    return callback(null, address, family);
  });
}

function assertAllowedUrl(u) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new AuditError('BAD_URL', 'Solo se pueden revisar direcciones web (http o https).', 400);
  }
  if (u.username || u.password) {
    throw new AuditError('BAD_URL', 'La dirección no debe incluir usuario ni contraseña.', 400);
  }
  if (config.allowPrivate()) return;

  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  if (port !== '80' && port !== '443') {
    throw new AuditError('BAD_URL', 'Solo se pueden revisar páginas en los puertos web estándar.', 400);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const internalName = host === 'localhost' || /\.(localhost|local|internal|lan|home)$/.test(host);
  if (internalName || (net.isIP(host) && isBlockedIp(host))) {
    throw new AuditError('BLOCKED', 'Esa dirección no se puede revisar.', 400);
  }
}

/** Convierte lo que escribe la persona en una URL válida. */
function normalizeInput(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new AuditError('BAD_URL', 'Escribe la dirección de la página que quieres revisar.', 400);
  }
  let s = raw.trim();
  if (s.length > 2048) throw new AuditError('BAD_URL', 'La dirección es demasiado larga.', 400);

  const hadScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
  if (!hadScheme) s = `https://${s}`;

  let url;
  try {
    url = new URL(s);
  } catch {
    throw new AuditError('BAD_URL', 'La dirección no parece válida. Ejemplo: www.ejemplo.cl', 400);
  }
  url.hash = '';
  assertAllowedUrl(url);
  const host = url.hostname;
  if (!config.allowPrivate() && !host.includes('.') && !net.isIP(host.replace(/^\[|\]$/g, ''))) {
    throw new AuditError('BAD_URL', 'La dirección no parece válida. Ejemplo: www.ejemplo.cl', 400);
  }
  return { url, hadScheme };
}

/* ------------------------------------------------------------------ */
/* Cliente HTTP mínimo (sin dependencias)                              */
/* ------------------------------------------------------------------ */

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function request(u, { method = 'GET', timeoutMs = config.timeoutMs, maxBytes = config.maxBytes, insecure = false } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method,
        lookup: guardedLookup,
        agent: false,
        // `insecure` solo se usa para poder leer un sitio con certificado inválido y reportarlo como hallazgo.
        rejectUnauthorized: !insecure,
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; AuditorLey21719/1.0)',
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'accept-language': 'es-CL,es;q=0.9',
          'accept-encoding': 'gzip, deflate, br',
        },
      },
      (res) => {
        const { statusCode: status, headers } = res;
        if (method === 'HEAD' || REDIRECTS.has(status)) {
          res.resume();
          return finish(resolve, { status, headers, body: Buffer.alloc(0), truncated: false });
        }

        let stream = res;
        const enc = String(headers['content-encoding'] || '').toLowerCase();
        let decoder = null;
        if (enc === 'gzip' || enc === 'x-gzip') decoder = zlib.createGunzip();
        else if (enc === 'deflate') decoder = zlib.createInflate();
        else if (enc === 'br') decoder = zlib.createBrotliDecompress();
        if (decoder) {
          res.on('error', (e) => decoder.destroy(e));
          res.pipe(decoder);
          stream = decoder;
        }

        const chunks = [];
        let total = 0;
        const result = (truncated) => ({ status, headers, body: Buffer.concat(chunks), truncated });

        stream.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            // El límite se aplica ya descomprimido: protege contra "zip bombs".
            const keep = chunk.length - (total - maxBytes);
            if (keep > 0) chunks.push(chunk.subarray(0, keep));
            finish(resolve, result(true));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        stream.on('end', () => finish(resolve, result(false)));
        stream.on('error', (e) => finish(reject, e));
      },
    );

    timer = setTimeout(() => {
      const e = new Error('timeout');
      e.code = 'AUDIT_TIMEOUT';
      req.destroy(e);
    }, timeoutMs);

    req.on('error', (e) => finish(reject, e));
    req.end();
  });
}

/** GET siguiendo redirecciones a mano, validando cada salto contra la lista de bloqueo. */
async function fetchPage(startUrl, opts = {}) {
  let current = new URL(startUrl);
  const hops = [];
  for (let i = 0; i <= config.maxRedirects; i += 1) {
    assertAllowedUrl(current);
    const res = await request(current, opts);
    if (REDIRECTS.has(res.status) && res.headers.location) {
      hops.push({ url: current.href, status: res.status });
      try {
        current = new URL(res.headers.location, current);
      } catch {
        throw new AuditError('BAD_REDIRECT', 'El sitio redirige a una dirección inválida.');
      }
      current.hash = '';
      continue;
    }
    return { ...res, url: current, hops };
  }
  throw new AuditError('TOO_MANY_REDIRECTS', 'La página redirige demasiadas veces y no pudimos llegar a ella.');
}

const TLS_CODES = new Set([
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER', 'EPROTO',
]);

// Errores de certificado (el sitio habla TLS, pero su certificado no es confiable).
const CERT_CODES = new Set([
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** Traduce errores de red a mensajes entendibles. */
function toAuditError(err) {
  if (err instanceof AuditError) return err;
  const code = err && err.code;
  if (code === 'BLOCKED_ADDRESS') return new AuditError('BLOCKED', 'Esa dirección no se puede revisar.', 400);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new AuditError('NOT_FOUND', 'No encontramos ese sitio. Revisa que la dirección esté bien escrita.');
  }
  if (code === 'ECONNREFUSED') return new AuditError('REFUSED', 'El sitio rechazó la conexión.');
  if (code === 'ECONNRESET' || code === 'EPIPE') return new AuditError('RESET', 'La conexión con el sitio se cortó.');
  if (code === 'AUDIT_TIMEOUT' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return new AuditError('TIMEOUT', 'El sitio tardó demasiado en responder.');
  }
  if (TLS_CODES.has(code)) {
    return new AuditError('TLS', 'El certificado de seguridad del sitio no es válido o está vencido.');
  }
  if (code && String(code).startsWith('Z_')) {
    return new AuditError('BAD_BODY', 'No pudimos leer la respuesta del sitio.');
  }
  return new AuditError('FETCH_FAILED', 'No pudimos acceder al sitio.');
}

module.exports = { normalizeInput, assertAllowedUrl, fetchPage, request, toAuditError, isBlockedIp, TLS_CODES, CERT_CODES };
