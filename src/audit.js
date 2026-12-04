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
  extractSignals, detectTrackers, detectConsentManager, findPolicyLinks, mergeSignals, mergeTrackers, isPolicyText,
  runChecks, summarize, norm,
} = require('./analyzer');
const { discoverPages, sameSite, keyOf } = require('./crawl');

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

/**
 * Lee las políticas. Si una página abre pero su texto no aparece en el HTML (se arma con JavaScript),
 * se intenta de nuevo con el navegador real (máximo 2 veces por revisión).
 */
async function loadPolicies(links, budget = { renders: 2 }) {
  const fetched = [];
  for (const link of links) {
    try {
      const url = new URL(link.href);
      const { res } = await fetchWithCert(url, { timeoutMs: 10000 });
      if (res.status >= 400) {
        fetched.push({ href: link.href, ok: false, text: '', reason: `HTTP ${res.status}` });
        continue;
      }
      assertHtml(res);
      let body = text(parse(decodeBody(res)));
      if (!isPolicyText(body) && budget.renders > 0 && (config.renderMode === 'always' || body.length < 300)) {
        budget.renders -= 1;
        const page = await render.renderPage(res.url);
        if (page && page.status < 400) {
          const t = text(parse(page.html));
          if (t.length > body.length) body = t;
        }
      }
      fetched.push({ href: link.href, ok: true, text: body, reason: null });
    } catch (err) {
      fetched.push({ href: link.href, ok: false, text: '', reason: toAuditError(err).code });
    }
  }
  return fetched;
}

// Rutas habituales de la política cuando el sitio no la enlaza (o no se vio el enlace).
const POLICY_PROBES = [
  '/politica-de-privacidad', '/politica-privacidad', '/privacidad', '/politicas-de-privacidad',
  '/aviso-de-privacidad', '/proteccion-de-datos', '/privacy-policy', '/privacy', '/politica-de-cookies',
];

/** Busca una política en rutas conocidas. Solo vale si el texto trata de datos personales y no es la misma página de siempre. */
async function probePolicies(base, hints, seenTexts) {
  const urls = [...new Set([...hints, ...POLICY_PROBES.map((p) => new URL(p, base).href)])].slice(0, 12);
  const found = [];
  for (let i = 0; i < urls.length && found.length < 2; i += 3) {
    const batch = await Promise.all(urls.slice(i, i + 3).map(async (href) => {
      try {
        const { res } = await fetchWithCert(new URL(href), { timeoutMs: 6000 });
        if (res.status >= 400 || !isHtmlResponse(res)) return null;
        const body = text(parse(decodeBody(res)));
        if (!isPolicyText(body) || seenTexts.has(norm(body).slice(0, 1500))) return null;
        return { href, text: body };
      } catch {
        return null;
      }
    }));
    batch.filter(Boolean).forEach((f) => { if (found.length < 2 && !found.some((x) => norm(x.text).slice(0, 300) === norm(f.text).slice(0, 300))) found.push(f); });
  }
  return found;
}

/** Lee un texto del sitio (sitemap, robots) o devuelve null. Nunca falla la revisión. */
async function fetchText(url) {
  try {
    const { res } = await fetchWithCert(url, { timeoutMs: 6000, maxBytes: 1536 * 1024 });
    if (res.status >= 400) return null;
    return res.body.toString('utf8');
  } catch {
    return null;
  }
}

/** Carga otra página del sitio (HTML y, si corresponde, con el navegador real). Devuelve null si no sirve. */
async function loadExtraPage(candidate, home, state) {
  try {
    const { res } = await fetchWithCert(candidate.url, { timeoutMs: 10000 });
    if (res.status >= 400 || !isHtmlResponse(res) || !sameSite(res.url, home)) return null;
    let html = decodeBody(res);
    let signals = extractSignals(html, res.url.href);
    let live = null;
    let rendered = false;
    let { headers } = res;
    let setCookies = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : [];
    if ((config.renderMode === 'always' || signals.spa) && state.renders < config.crawl.render) {
      state.renders += 1;
      const page = await render.renderPage(res.url);
      if (page && page.status < 400 && sameSite(page.url, home)) {
        html = page.html;
        signals = extractSignals(html, page.url.href);
        live = { cookies: page.cookies, requests: page.requests, banner: page.banner };
        headers = page.headers;
        setCookies = page.setCookies;
        rendered = true;
      }
    }
    return { path: candidate.path, url: res.url, status: res.status, signals, live, headers, setCookies, rendered, truncated: res.truncated };
  } catch {
    return null;
  }
}

/** Revisa varias páginas a la vez (sin pasar de `concurrency`) y se detiene al agotar el tiempo del rastreo. */
async function loadExtraPages(picks, home, deadline) {
  const state = { renders: 0 };
  const out = new Array(picks.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < picks.length && Date.now() < deadline) {
      const i = next;
      next += 1;
      out[i] = await loadExtraPage(picks[i], home, state);
    }
  };
  await Promise.all(Array.from({ length: config.crawl.concurrency }, worker));
  return out;
}

const uniqueByName = (list, keyFn) => {
  const seen = new Set();
  return list.filter((x) => { const k = keyFn(x); if (seen.has(k)) return false; seen.add(k); return true; });
};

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

  // ---- Otras páginas del sitio (landings, contacto, formularios…) ----
  const homePage = { path: '/', url: finalUrl, status: home.status, signals, live, headers, setCookies, rendered, truncated: home.truncated };
  const pages = [homePage];
  const seenTexts = new Set([norm(signals.bodyText).slice(0, 1500)]);
  const seenKeys = new Set([keyOf(finalUrl)]);
  let discovered = 0;
  let fromSitemap = 0;
  let legalHints = [];
  const crawlLimit = config.crawl.pages;
  if (crawlLimit > 1) {
    const deadline = started + config.crawl.budgetMs;
    const found = await discoverPages({ homeUrl: finalUrl, links: signals.links, fetchText, limit: crawlLimit });
    ({ discovered, fromSitemap } = found);
    legalHints = found.legal;
    const policyKeys = new Set(findPolicyLinks(signals).map((l) => { try { return keyOf(new URL(l.href)); } catch { return ''; } }));
    const picks = found.pages.filter((c) => !policyKeys.has(keyOf(c.url)));
    const loaded = await loadExtraPages(picks, finalUrl, deadline);
    loaded.filter(Boolean).forEach((pg) => {
      const textKey = norm(pg.signals.bodyText).slice(0, 1500);
      const urlKey = keyOf(pg.url);
      // Muchos sitios entregan la misma página (o su portada) para direcciones que no existen: no se cuentan dos veces.
      if (seenTexts.has(textKey) || seenKeys.has(urlKey)) return;
      seenTexts.add(textKey);
      seenKeys.add(urlKey);
      pages.push(pg);
    });
  }

  const merged = mergeSignals(pages.map((p) => ({ path: p.path, signals: p.signals })));
  const perPageTrackers = pages.map((p) => ({ path: p.path, trackers: detectTrackers(p.signals, p.live || {}) }));
  const trackers = mergeTrackers(perPageTrackers);
  const cmpPer = pages.map((p) => detectConsentManager(p.signals, p.live || {}));
  const cmp = {
    present: cmpPer.some((c) => c.present),
    staticBanner: cmpPer.some((c) => c.staticBanner),
    liveText: cmpPer.map((c) => c.liveText).filter(Boolean).join(' '),
  };
  const pageInfo = pages.map((p, i) => ({ path: p.path, trackers: perPageTrackers[i].trackers.map((t) => t.name), cmp: cmpPer[i].present }));

  // Cookies y observaciones del navegador de todas las páginas, sin repetir.
  const allSetCookies = uniqueByName(pages.flatMap((p) => p.setCookies || []), (c) => String(c).split('=')[0]);
  const anyLive = pages.some((p) => p.live);
  const mergedLive = anyLive
    ? {
        cookies: uniqueByName(pages.flatMap((p) => (p.live ? p.live.cookies : [])), (c) => `${c.name}|${c.domain}`),
        requests: uniqueByName(pages.flatMap((p) => (p.live ? p.live.requests : [])), (u) => u).slice(0, 800),
        banner: { found: pages.some((p) => p.live && p.live.banner && p.live.banner.found), text: pages.map((p) => (p.live && p.live.banner ? p.live.banner.text : '')).filter(Boolean).join(' ') },
      }
    : null;

  // ---- Política de privacidad ----
  let policyLinks = findPolicyLinks(merged);
  let fetched = await loadPolicies(policyLinks);
  let unlinked = false;
  if (!policyLinks.length) {
    const probed = await probePolicies(finalUrl, legalHints, seenTexts);
    if (probed.length) {
      unlinked = true;
      policyLinks = probed.map((f) => ({ href: f.href, text: '', textNorm: '', hrefNorm: '', score: 0 }));
      fetched = probed.map((f) => ({ href: f.href, ok: true, text: f.text, reason: null }));
    }
  }
  const httpRedirect = await probeHttpRedirect(finalUrl);

  const checks = runChecks({
    isHttps: finalUrl.protocol === 'https:',
    tlsInvalid,
    headers,
    setCookies: allSetCookies,
    signals: merged,
    trackers,
    cmp,
    live: mergedLive || undefined,
    pageInfo,
    policy: { links: policyLinks, fetched, unlinked },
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
  if (crawlLimit > 1) {
    if (pages.length > 1) {
      notes.push(`Se revisaron ${pages.length} páginas del sitio (la portada y ${pages.length - 1} más), no solo la principal.`);
      if (discovered > pages.length - 1) {
        notes.push(`El sitio tiene más páginas de las que se revisaron (encontramos al menos ${discovered + 1}). Se eligieron las más probables de pedir datos o usar seguimiento; el máximo por revisión es ${crawlLimit}.`);
      }
    } else {
      notes.push('No encontramos otras páginas internas para revisar; el resultado corresponde a la portada.');
    }
  }
  if (summary.coverage < 100) {
    notes.push(`No todos los puntos se pudieron evaluar en este sitio. El porcentaje se calculó sobre el ${summary.coverage}% de los criterios aplicables.`);
  }

  log.info('audit_done', { host: finalUrl.hostname, score: summary.score, rendered, pages: pages.length, ms: Date.now() - started });

  return {
    input: String(input).trim(),
    url: finalUrl.href,
    host: finalUrl.hostname,
    generatedAt: new Date().toISOString(),
    law: LAW,
    ...summary,
    policyUrl: fetched.find((p) => p.ok)?.href || null,
    rendered,
    crawl: { analyzed: pages.length, discovered: discovered + 1, limit: crawlLimit, sitemap: fromSitemap > 0 },
    pages: pages.map((p, i) => ({
      path: p.path,
      url: p.url.href,
      rendered: p.rendered,
      forms: p.signals.forms.filter((f) => f.kind !== 'login').length,
      trackers: perPageTrackers[i].trackers.map((t) => t.name),
      banner: cmpPer[i].present,
    })),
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
