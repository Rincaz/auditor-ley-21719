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
const path = require('node:path');
const { spawn } = require('node:child_process');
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

/* ---------- Instalación y mantenimiento automático del navegador ---------- */

const PROJECT_ROOT = path.resolve(__dirname, '..');
const isWindows = process.platform === 'win32';
let state = 'idle'; // idle | installing | ready | unavailable
let setupPromise = null;

/**
 * Ejecuta un comando fijo (nunca con datos de usuarios) y resuelve con su código de salida.
 * En Windows npm/npx son .cmd y requieren shell; los argumentos son constantes de este archivo.
 */
function run(command, args, timeoutMs = 10 * 60 * 1000) {
  return new Promise((resolve) => {
    let output = '';
    // En Windows se pasa una sola cadena (constantes de este archivo) para evitar el aviso DEP0190
    const child = isWindows
      ? spawn([command, ...args].join(' '), { cwd: PROJECT_ROOT, shell: true, windowsHide: true, env: process.env })
      : spawn(command, args, { cwd: PROJECT_ROOT, windowsHide: true, env: process.env });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => { output = (output + d).slice(-2000); });
    child.stderr.on('data', (d) => { output = (output + d).slice(-2000); });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, output: err.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

async function launchOk() {
  const pw = loadPlaywright();
  if (!pw) return false;
  try {
    await getBrowser(pw);
    return true;
  } catch (err) {
    return /Executable doesn't exist|browserType\.launch/i.test(String(err.message)) ? 'missing-binary' : false;
  }
}

/**
 * Deja listo el navegador de la auditoría de JavaScript. Equivale a ejecutar:
 *   npm install playwright   y   npx playwright install chromium
 * pero solo lo que falte. Nunca lanza error: si no se logra, la auditoría sigue con el HTML inicial.
 */
function ensureBrowser() {
  if (config.renderMode === 'off') { state = 'unavailable'; return Promise.resolve(state); }
  if (setupPromise) return setupPromise;
  setupPromise = (async () => {
    state = 'installing';
    if (!loadPlaywright() && config.renderAutoInstall) {
      log.info('render_installing', { step: 'npm install playwright' });
      const r = await run('npm', ['install', 'playwright', '--no-audit', '--no-fund', '--loglevel=error']);
      if (r.code !== 0) log.error('render_install_failed', { step: 'npm', output: r.output.slice(-400) });
    }
    let launched = await launchOk();
    if (launched === 'missing-binary' && config.renderAutoInstall) {
      log.info('render_installing', { step: 'npx playwright install chromium' });
      const r = await run('npx', ['playwright', 'install', 'chromium']);
      if (r.code !== 0) log.error('render_install_failed', { step: 'chromium', output: r.output.slice(-400) });
      launched = await launchOk();
    }
    state = launched === true ? 'ready' : 'unavailable';
    log.info('render_setup', { state });
    return state;
  })().finally(() => { setupPromise = null; });
  return setupPromise;
}

/**
 * Mantiene la auditoría de JavaScript siempre activa: prepara el navegador al arrancar y, si Chromium se
 * cierra o falla, lo vuelve a abrir en la siguiente comprobación.
 */
function keepAlive(everyMs = 60 * 1000) {
  ensureBrowser();
  const timer = setInterval(() => {
    if (config.renderMode === 'off' || setupPromise) return;
    if (state === 'ready' && browserPromise) return;
    ensureBrowser();
  }, everyMs);
  timer.unref();
  return timer;
}

const renderState = () => state;

async function closeBrowser() {
  if (!browserPromise) return;
  const browser = await browserPromise.catch(() => null);
  browserPromise = null;
  if (browser) await browser.close().catch(() => {});
}

module.exports = { renderPage, available, closeBrowser, assertRequestAllowed, ensureBrowser, keepAlive, renderState };
