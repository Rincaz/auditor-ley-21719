'use strict';

/**
 * Renderizado opcional con un navegador real (Playwright) para sitios que construyen su contenido con JavaScript
 * o que bloquean clientes simples. Es opcional: si Playwright no está instalado, devuelve null y la auditoría
 * continúa con el HTML inicial.
 *
 * Seguridad: cada petición que hace el navegador se valida (puertos, nombres internos y, tras resolver el DNS,
 * que la IP no sea privada). Aun así conviene ejecutar el servicio en un contenedor sin acceso a redes internas.
 */

const dns = require('node:dns');
const net = require('node:net');
const config = require('./config');
const log = require('./logger');
const { assertAllowedUrl, isBlockedIp } = require('./net');

const MAX_ACTIVE = 2;
let active = 0;
let browserPromise = null;

function loadPlaywright() {
  for (const name of ['playwright', 'playwright-core']) {
    try {
      return require(name);
    } catch {
      /* no instalado */
    }
  }
  return null;
}

function available() {
  return config.renderMode !== 'off' && loadPlaywright() !== null;
}

async function getBrowser(pw) {
  if (!browserPromise) {
    browserPromise = pw.chromium
      .launch({ args: config.renderNoSandbox ? ['--no-sandbox'] : [] })
      .then((browser) => {
        browser.on('disconnected', () => { browserPromise = null; });
        return browser;
      })
      .catch((err) => {
        browserPromise = null;
        throw err;
      });
  }
  return browserPromise;
}

async function assertRequestAllowed(rawUrl, cache) {
  const u = new URL(rawUrl);
  if (['data:', 'blob:', 'about:'].includes(u.protocol)) return;
  assertAllowedUrl(u);
  if (config.allowPrivate()) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return; // ya validada en assertAllowedUrl
  if (!cache.has(host)) {
    cache.set(host, dns.promises.lookup(host, { all: true }).then((list) => list.every((a) => !isBlockedIp(a.address))));
  }
  if (!(await cache.get(host))) throw new Error('BLOCKED_ADDRESS');
}

/** Devuelve { html, url, status, headers, setCookies } o null si no se pudo renderizar. */
async function renderPage(startUrl, { timeoutMs = 20000 } = {}) {
  if (config.renderMode === 'off') return null;
  const pw = loadPlaywright();
  if (!pw || active >= MAX_ACTIVE) return null;

  active += 1;
  let context = null;
  try {
    const browser = await getBrowser(pw);
    context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (compatible; AuditorLey21719/1.0)',
      locale: 'es-CL',
      ignoreHTTPSErrors: true, // el certificado ya se evalúa por separado
      acceptDownloads: false,
      serviceWorkers: 'block',
    });
    const dnsCache = new Map();
    await context.route('**/*', async (route) => {
      const req = route.request();
      try {
        await assertRequestAllowed(req.url(), dnsCache);
      } catch {
        return route.abort('blockedbyclient');
      }
      if (['image', 'media', 'font'].includes(req.resourceType())) return route.abort();
      return route.continue();
    });

    const page = await context.newPage();
    const response = await page.goto(startUrl.href, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    const headers = response ? await response.allHeaders() : {};
    const setCookie = headers['set-cookie'] ? String(headers['set-cookie']).split('\n') : [];
    return {
      html: await page.content(),
      url: new URL(page.url()),
      status: response ? response.status() : 0,
      headers,
      setCookies: setCookie,
    };
  } catch (err) {
    log.warn('render_failed', { message: String(err.message).split('\n')[0] });
    return null;
  } finally {
    if (context) await context.close().catch(() => {});
    active -= 1;
  }
}

async function closeBrowser() {
  if (!browserPromise) return;
  const browser = await browserPromise.catch(() => null);
  browserPromise = null;
  if (browser) await browser.close().catch(() => {});
}

module.exports = { renderPage, available, closeBrowser, assertRequestAllowed };
