'use strict';

const path = require('node:path');
const config = require('./config');
const log = require('./logger');
const { AuditError } = require('./errors');
const { normalizeInput, fetchPage, request, toAuditError, CERT_CODES } = require('./net');
const { parse, text } = require('./html');
const { Registry } = require('./registry');
const render = require('./render');
const {
  extractSignals, detectTrackers, detectConsentManager, findPolicyLinks, runChecks, summarize,
} = require('./analyzer');

const LAW = { name: 'Ley N° 21.719', effectiveDate: '1 de diciembre de 2026' };
const HOUR = 3600 * 1000;

let defaultRegistry = null;
function getRegistry() {
  if (!defaultRegistry) {
    defaultRegistry = new Registry(path.join(config.dataDir, 'registry.json'), {
      cooldownMs: config.cooldownHours * HOUR,
      retentionMs: config.retentionDays * 24 * HOUR,
    });
  }
  return defaultRegistry;
}

function isHtmlResponse(res) {
  const type = String(res.headers['content-type'] || '').toLowerCase();
  return !type || /text\/html|application\/xhtml|text\/plain/.test(type);
}

function assertHtml(res) {
  if (!isHtmlResponse(res)) throw new AuditError('NOT_HTML', 'Esa dirección no es una página web (es otro tipo de archivo).');
}

function decodeBody(res) {
  const charset = /charset=([\w-]+)/i.exec(res.headers['content-type'] || '');
  try {
    return new TextDecoder(charset ? charset[1] : 'utf-8').decode(res.body);
  } catch {
    return res.body.toString('utf8');
  }
}

/**
 * Descarga una página. Si el certificado es inválido, reintenta sin validarlo solo para poder leer el sitio y
 * reportar el problema como hallazgo (así también se pueden auditar sitios con certificado vencido).
 */
async function fetchWithCert(url, opts) {
  try {
    return { res: await fetchPage(url, opts), tlsInvalid: false };
  } catch (err) {
    if (!CERT_CODES.has(err.code)) throw err;
    return { res: await fetchPage(url, { ...opts, insecure: true }), tlsInvalid: true };
  }
}

/** Carga la página principal. Si la persona no escribió http/https, prueba https y luego http. */
async function loadHome(input) {
  const { url, hadScheme } = normalizeInput(input);
  try {
    return await fetchWithCert(url);
  } catch (err) {
    const noTls = ['EPROTO', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ECONNREFUSED', 'ECONNRESET', 'AUDIT_TIMEOUT', 'ETIMEDOUT'];
    if (hadScheme || url.protocol !== 'https:' || !noTls.includes(err.code)) throw toAuditError(err);
    const plain = new URL(url.href);
    plain.protocol = 'http:';
    try {
      return await fetchWithCert(plain);
    } catch (second) {
      throw toAuditError(second);
    }
  }
}

async function loadPolicies(links) {
  const fetched = [];
  for (const link of links) {
    try {
      const { res } = await fetchWithCert(new URL(link.href), { timeoutMs: 10000 });
      if (res.status >= 400) {
        fetched.push({ href: link.href, ok: false, text: '', reason: `HTTP ${res.status}` });
        continue;
      }
      assertHtml(res);
      fetched.push({ href: link.href, ok: true, text: text(parse(decodeBody(res))), reason: null });
    } catch (err) {
      fetched.push({ href: link.href, ok: false, text: '', reason: toAuditError(err).code });
    }
  }
  return fetched;
}

/** ¿La versión http:// del sitio redirige a https://? */
async function probeHttpRedirect(finalUrl) {
  if (finalUrl.protocol !== 'https:' || (finalUrl.port && finalUrl.port !== '443')) return 'unknown';
  try {
    const res = await request(new URL(`http://${finalUrl.hostname}/`), { method: 'GET', timeoutMs: 6000, maxBytes: 4096 });
    const location = String(res.headers.location || '');
    if (res.status >= 300 && res.status < 400 && /^https:\/\//i.test(location)) return 'ok';
    return 'fail';
  } catch {
    return 'unknown';
  }
}

async function analyze(input) {
  const started = Date.now();
  const { res: home, tlsInvalid } = await loadHome(input);

  let finalUrl = home.url;
  let headers = home.headers;
  let setCookies = Array.isArray(home.headers['set-cookie']) ? home.headers['set-cookie'] : [];
  let html = null;
  let rendered = false;
  let renderReason = null;
  let live = null; // lo que se observó con el navegador real: cookies guardadas, pedidos y aviso visible

  if (home.status >= 400) {
    // Muchos sitios bloquean clientes simples: se intenta con un navegador real antes de rendirse.
    const blocked = [401, 403, 429].includes(home.status);
    const page = blocked ? await render.renderPage(finalUrl) : null;
    if (!page || page.status >= 400) {
      throw new AuditError(
        'HTTP_ERROR',
        blocked
          ? 'El sitio bloqueó la revisión automática, por lo que no pudimos auditarlo.'
          : `La página respondió con un error (${home.status}) y no pudimos revisarla.`,
      );
    }
    ({ html, headers, setCookies, url: finalUrl } = page);
    live = { cookies: page.cookies, requests: page.requests, banner: page.banner };
    rendered = true;
    renderReason = 'blocked';
  } else {
    assertHtml(home);
    html = decodeBody(home);
  }

  let signals = extractSignals(html, finalUrl.href);
  // 'always': toda página se revisa también con el JavaScript ya ejecutado; 'auto': solo si parece una SPA.
  const looksSpa = signals.spa;
  if (!rendered && (config.renderMode === 'always' || looksSpa)) {
    const page = await render.renderPage(finalUrl);
    if (page && page.status < 400) {
      html = page.html;
      signals = extractSignals(html, finalUrl.href);
      live = { cookies: page.cookies, requests: page.requests, banner: page.banner };
      rendered = true;
      renderReason = looksSpa ? 'spa' : 'always';
    }
  }

  const trackers = detectTrackers(signals, live || {});
  const cmp = detectConsentManager(signals, live || {});
  const policyLinks = findPolicyLinks(signals);
  const [fetched, httpRedirect] = await Promise.all([loadPolicies(policyLinks), probeHttpRedirect(finalUrl)]);

  const checks = runChecks({
    isHttps: finalUrl.protocol === 'https:',
    tlsInvalid,
    headers,
    setCookies,
    signals,
    trackers,
    cmp,
    live: live || undefined,
    policy: { links: policyLinks, fetched },
    httpRedirect,
  });
  const summary = summarize(checks);

  const notes = [];
  if (rendered) {
    notes.push(
      {
        blocked: 'El sitio bloquea las revisiones automáticas simples, por lo que lo revisamos con un navegador real.',
        spa: 'Esta página carga su contenido con JavaScript, por lo que la revisamos con un navegador real.',
        always: 'Revisamos la página con un navegador real, incluido el contenido que se carga con JavaScript.',
      }[renderReason],
    );
  } else if (signals.spa) { // sin navegador disponible: el resultado puede quedar incompleto
    notes.push('Esta página carga gran parte de su contenido con JavaScript. La revisión lee el contenido inicial del sitio, por lo que algunos resultados podrían estar incompletos.');
  }
  if (home.truncated) notes.push('La página es muy extensa: se revisó solo la primera parte.');
  if (summary.coverage < 100) {
    notes.push(`No todos los puntos se pudieron evaluar en este sitio. El porcentaje se calculó sobre el ${summary.coverage}% de los criterios aplicables.`);
  }

  log.info('audit_done', { host: finalUrl.hostname, score: summary.score, rendered, ms: Date.now() - started });

  return {
    input: String(input).trim(),
    url: finalUrl.href,
    host: finalUrl.hostname,
    generatedAt: new Date().toISOString(),
    law: LAW,
    ...summary,
    policyUrl: fetched.find((p) => p.ok)?.href || null,
    rendered,
    notes,
  };
}

function contactFor() {
  const c = config.contact;
  return {
    name: c.name,
    url: c.url,
    email: c.email || null,
    message: `Detectamos puntos que no cumplen, o que cumplen solo en parte, con la ${LAW.name}. Para recibir asesoría, comunícate con ${c.name}.`,
  };
}

/** Agrega al resultado el historial del sitio, la información de espera y el contacto de asesoría. */
function present(result, record, cached, registry) {
  const issues = result.counts.fail + result.counts.partial;
  return {
    ...result,
    registry: { count: record.count, firstAt: record.firstAt, lastAt: record.lastAt },
    cooldown: {
      cached,
      hours: registry.cooldownMs / HOUR,
      nextAllowedAt: new Date(Date.parse(record.lastAt) + registry.cooldownMs).toISOString(),
    },
    contact: issues > 0 ? contactFor() : null,
  };
}

/**
 * Audita un sitio respetando la espera mínima: si se analizó hace menos de `cooldownHours`,
 * entrega el último resultado (sin volver a visitar el sitio ni sumar una nueva revisión).
 */
async function runAudit(input, { registry = getRegistry() } = {}) {
  const { url } = normalizeInput(input);
  const key = Registry.keyFor(url);

  const wait = registry.cooldown(key);
  if (wait) return present(wait.record.lastResult, wait.record, true, registry);

  if (!registry.begin(key)) {
    throw new AuditError('IN_PROGRESS', 'Esta página se está revisando en este momento. Inténtalo de nuevo en unos segundos.', 409);
  }
  try {
    const result = await analyze(input);
    const record = registry.record(key, result);
    return present(result, record, false, registry);
  } finally {
    registry.end(key);
  }
}

/** Último resultado guardado de un sitio, o null si no hay (no visita el sitio ni suma revisiones). */
function latestResult(input, { registry = getRegistry() } = {}) {
  const { url } = normalizeInput(input);
  const record = registry.get(Registry.keyFor(url));
  return record && record.lastResult ? present(record.lastResult, record, true, registry) : null;
}

module.exports = { runAudit, getRegistry, latestResult, contactFor, present, LAW };
