'use strict';

// Pruebas sin dependencias externas: `node test/run.js`
process.env.AUDIT_ALLOW_PRIVATE = '1'; // solo para los sitios de prueba locales
process.env.RENDER_JS = 'auto'; // las pruebas heredadas miden el modo por demanda; el modo permanente tiene sus propias pruebas
process.env.SMS_PROVIDER = 'memory'; // los SMS quedan en memoria, nunca salen a Internet
process.env.RENDER_AUTOINSTALL = '0';
process.env.AUDIT_VISITOR_DAILY = '100000'; // los topes diarios se prueban con servidores propios
process.env.AUDIT_USER_DAILY = '100000';
process.env.AUDIT_COOLDOWN_HOURS = '0'; // la espera se prueba con instancias propias del registro
process.env.DATA_DIR = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'auditor-data-'));
process.env.DATA_KEY = require('node:crypto').randomBytes(32).toString('hex'); // los datos se cifran también en las pruebas
process.env.OPERATOR_NAME = 'Admi Demo SpA';
process.env.OPERATOR_RUT = '76.123.456-7';
process.env.OPERATOR_EMAIL = 'privacidad@admi.cl';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { parse, byTag, text } = require('../src/html');
const { runAudit, present, contactFor } = require('../src/audit');
const { Registry } = require('../src/registry');
const render = require('../src/render');
const { runChecks, summarize, extractSignals, detectTrackers, detectConsentManager, norm } = require('../src/analyzer');
const { isBlockedIp } = require('../src/net');
const Report = require('../public/report');

/* ------------------------- sitios de prueba ------------------------- */

const PRIVACY_FULL = `
<html><body><h1>Política de Privacidad</h1>
<p>El responsable del tratamiento de los datos es Tienda Ejemplo SpA, RUT 76.123.456-7, domicilio en Santiago.
Puede escribirnos a privacidad@ejemplo.cl o usar nuestro formulario de contacto.</p>
<p>Finalidad: utilizamos sus datos para gestionar pedidos y responder consultas. Base legal: su consentimiento y la ejecución de un contrato.</p>
<p>Plazo de conservación: conservaremos sus datos mientras sea necesario y los eliminaremos al terminar la relación.</p>
<p>Compartimos datos con terceros proveedores de pago y de envío, algunos fuera de Chile (transferencia internacional).</p>
<p>Usted tiene derecho de acceso, rectificación, supresión, oposición, portabilidad y bloqueo del tratamiento de sus datos.
También puede presentar un reclamo ante la Agencia de Protección de Datos Personales.</p>
<p>Aplicamos medidas de seguridad técnicas y organizativas, cifrado y confidencialidad. Usamos cookies analíticas.</p>
<p>${'Texto adicional de la política. '.repeat(20)}</p></body></html>`;

const GOOD_HOME = `<!doctype html><html lang="es"><head><title>Tienda Ejemplo</title>
<script type="text/plain" data-cookieconsent="statistics" src="https://www.googletagmanager.com/gtag/js?id=G-XXXX"></script>
</head><body>
<div id="cookie-banner"><p>Usamos cookies para mejorar tu experiencia.</p><button>Aceptar todas las cookies</button><button>Rechazar</button></div>
<h1>Bienvenido a Tienda Ejemplo</h1><p>${'Vendemos productos de calidad. '.repeat(15)}</p>
<form action="/contacto" method="post"><input type="text" name="nombre"><input type="email" name="email">
<label><input type="checkbox" name="acepto"> Acepto la <a href="/privacidad">política de privacidad</a></label><button>Enviar</button></form>
<footer>Tienda Ejemplo SpA · RUT 76.123.456-7 · <a href="/privacidad">Política de privacidad</a> · <a href="/cookies">Política de cookies</a></footer>
</body></html>`;

const BAD_HOME = `<!doctype html><html><head><title>Sitio</title>
<script async src="https://www.googletagmanager.com/gtag/js?id=G-1234"></script>
<script>window.fbq && fbq('init','123'); !function(){var s='connect.facebook.net'}();</script></head>
<body><h1>Hola</h1><p>${'Contenido sin información legal. '.repeat(15)}</p>
<form action="/suscribir"><input type="email" name="correo" placeholder="Tu correo">
<label><input type="checkbox" name="newsletter" checked> Quiero recibir ofertas</label><button>Suscribirme</button></form>
</body></html>`;

function startSite(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

const html = (res, body, headers = {}) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
  res.end(body);
};

let good;
let bad;
let spa;
let badHits = 0;
const HOUR = 3600 * 1000;
const tmpRegistry = (cooldownMs = 5 * HOUR) =>
  new Registry(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reg-')), 'registry.json'), { cooldownMs, retentionMs: 1e12 });
const outDir = process.env.REPORT_OUT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'auditor-'));

test.before(async () => {
  good = await startSite((req, res) => {
    if (req.url === '/privacidad') return html(res, PRIVACY_FULL);
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/' }); return res.end(); }
    return html(res, GOOD_HOME);
  });
  bad = await startSite((req, res) => { badHits += 1; html(res, BAD_HOME, { 'Set-Cookie': 'sid=abc; Path=/' }); });
  spa = await startSite((req, res) => html(res, '<html><body><div id="root"></div><script src="/app.js"></script></body></html>'));
});
test.after(() => { good.server.close(); bad.server.close(); spa.server.close(); });

/* ------------------------- lector HTML ------------------------- */

test('lector HTML: atributos, entidades, scripts y HTML mal cerrado', () => {
  const root = parse('<p>Uno<p>Dos &amp; &aacute;<a href=/x title="a>b">Enlace</a><script>if(a<b){}</script><input checked name=n>');
  assert.equal(byTag(root, 'p').length, 2);
  assert.equal(byTag(root, 'a')[0].attrs.href, '/x');
  assert.equal(byTag(root, 'a')[0].attrs.title, 'a>b');
  assert.match(text(root), /Dos & á Enlace/);
  assert.ok(!text(root).includes('if(a<b)'), 'el script no debe contar como texto visible');
  assert.ok('checked' in byTag(root, 'input')[0].attrs);
});

/* ------------------------- auditoría ------------------------- */

test('sitio con buenas prácticas obtiene un puntaje alto y se lee la política', async () => {
  const r = await runAudit(good.url);
  const byId = Object.fromEntries(r.categories.flatMap((c) => c.items).map((i) => [i.id, i]));
  assert.equal(byId.policy_link.status, 'ok');
  assert.equal(byId.rights_listed.status, 'ok');
  assert.equal(byId.responsible.status, 'ok');
  assert.equal(byId.identity_visible.status, 'ok');
  assert.equal(byId.forms_checkbox.status, 'ok');
  assert.equal(byId.forms_prechecked.status, 'ok');
  assert.equal(byId.cmp_present.status, 'ok');
  assert.equal(byId.trackers_before.status, 'ok', 'tracker bloqueado con data-cookieconsent');
  assert.equal(byId.reject_easy.status, 'ok');
  assert.equal(byId.https.status, 'fail', 'el sitio local usa http');
  assert.ok(r.score >= 70 && r.score <= 100, `puntaje bueno esperado, fue ${r.score}`);
});

test('sitio sin información legal obtiene un puntaje bajo y se detectan sus fallas', async () => {
  const r = await runAudit(bad.url);
  const byId = Object.fromEntries(r.categories.flatMap((c) => c.items).map((i) => [i.id, i]));
  assert.equal(byId.policy_link.status, 'fail');
  assert.equal(byId.rights_listed.status, 'fail');
  assert.equal(byId.forms_prechecked.status, 'fail');
  assert.equal(byId.forms_checkbox.status, 'fail');
  assert.equal(byId.cmp_present.status, 'fail');
  assert.equal(byId.trackers_before.status, 'fail');
  assert.equal(byId.cookie_flags.status, 'fail');
  assert.ok(r.score < 25, `puntaje bajo esperado, fue ${r.score}`);
  assert.ok(r.score >= 0 && r.score <= 100);
});

test('el puntaje del sitio bueno supera claramente al del sitio malo', async () => {
  const [g, b] = await Promise.all([runAudit(good.url), runAudit(bad.url)]);
  assert.ok(g.score - b.score >= 40, `${g.score} vs ${b.score}`);
});

test('sitio que carga con JavaScript genera una advertencia', async () => {
  const r = await runAudit(spa.url);
  assert.ok(r.notes.some((n) => /JavaScript/.test(n)));
});

test('sigue redirecciones y entrega la URL final', async () => {
  const r = await runAudit(`${good.url}/redirect`);
  assert.equal(new URL(r.url).pathname, '/');
});

test('los textos no contienen instrucciones de cómo solucionar', async () => {
  const r = await runAudit(bad.url);
  const forbidden = /\b(debe|debería|deberías|deberá|agregue|agrega|añade|añada|recomend|solucion|implemente|implementa|configure|configura|corrija)/i;
  r.categories.flatMap((c) => c.items).forEach((i) => {
    assert.ok(!forbidden.test(i.title), `título con instrucción: ${i.title}`);
    assert.ok(!forbidden.test(i.detail), `detalle con instrucción: ${i.detail}`);
  });
});

/* ------------------------- reglas puras ------------------------- */

function ctxFor(html, overrides = {}) {
  const signals = extractSignals(html, 'https://sitio.cl/');
  return {
    isHttps: true, headers: {}, setCookies: [], signals,
    trackers: detectTrackers(signals), cmp: detectConsentManager(signals),
    policy: { links: [], fetched: [] }, httpRedirect: 'unknown', ...overrides,
  };
}

test('seguridad: HTTPS, HSTS y cabeceras suman puntos; cookies sin marcas fallan', () => {
  const headers = {
    'strict-transport-security': 'max-age=31536000',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
  const checks = runChecks(ctxFor('<html><body>hola</body></html>', {
    headers, httpRedirect: 'ok', setCookies: ['a=1; Secure; HttpOnly', 'b=2'],
  }));
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(by.https.status, 'ok');
  assert.equal(by.hsts.status, 'ok');
  assert.equal(by.browser_headers.status, 'ok');
  assert.equal(by.http_redirect.status, 'ok');
  assert.equal(by.cookie_flags.credit, 0.5);
  assert.equal(by.mixed_content.status, 'ok');
});

test('contenido mixto y política ilegible se tratan correctamente', () => {
  const checks = runChecks(ctxFor('<html><body><img src="http://x.cl/a.png"></body></html>', {
    policy: { links: [{ text: 'Privacidad', href: 'https://sitio.cl/p' }], fetched: [{ href: 'https://sitio.cl/p', ok: true, text: 'corto' }] },
  }));
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(by.mixed_content.status, 'fail');
  assert.equal(by.purposes.status, 'na', 'política ilegible no debe penalizar');
});

test('derechos parciales y puntaje sin puntos aplicables excluidos', () => {
  const policy = 'Política. Puede ejercer su derecho de acceso y de rectificación sobre sus datos personales escribiendo a datos@sitio.cl. ' + 'x '.repeat(300);
  const checks = runChecks(ctxFor('<html><body>hola</body></html>', {
    policy: { links: [{ text: 'Privacidad', href: 'https://sitio.cl/p' }], fetched: [{ href: 'https://sitio.cl/p', ok: true, text: policy }] },
  }));
  const rights = checks.find((c) => c.id === 'rights_listed');
  assert.equal(rights.status, 'partial');
  assert.match(rights.detail, /2 de 6/);
  const s = summarize(checks);
  assert.ok(s.score > 0 && s.score < 100);
  assert.ok(s.coverage <= 100);
});

test('normalización de texto y bloqueo de IPs privadas', () => {
  assert.equal(norm('Política DE Privacidad'), 'politica de privacidad');
  ['127.0.0.1', '10.1.2.3', '192.168.0.5', '172.20.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1', '100.64.0.1'].forEach((ip) =>
    assert.ok(isBlockedIp(ip), `${ip} debe estar bloqueada`));
  ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'].forEach((ip) => assert.ok(!isBlockedIp(ip), `${ip} debe estar permitida`));
});

/* ------------------------- API HTTP ------------------------- */

function startServer(env) {
  return new Promise((resolve, reject) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
      env: { ...process.env, AUDIT_ALLOW_PRIVATE: '0', ...env, PORT: String(port), HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => { child.kill(); reject(new Error('el servidor no inició')); }, 8000);
    let logs = '';
    child.stderr.on('data', (d) => { logs += d; });
    child.stdout.on('data', (d) => {
      logs += d;
      if (String(d).includes('server_started')) { clearTimeout(timer); resolve({ child, base: `http://127.0.0.1:${port}`, logs: () => logs }); }
    });
    child.on('error', reject);
  });
}

const REQUESTER = { name: 'Test Persona', email: 'test@example.com', consent: true };
const rawPost = (base, body, headers = {}) => fetch(`${base}/api/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const post = (base, body) => rawPost(base, { ...REQUESTER, ...body });

test('API en modo seguro: bloquea redes internas y valida entradas', async () => {
  const { child, base } = await startServer({ AUDIT_RATE_PER_MIN: '1000' });
  try {
    assert.equal((await fetch(`${base}/api/health`)).status, 200);

    for (const url of [good.url, 'http://localhost', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://10.0.0.1']) {
      const res = await post(base, { url });
      assert.equal(res.status, 400, `debe bloquear ${url}`);
    }
    for (const url of ['', '   ', 'javascript:alert(1)', 'ftp://ejemplo.cl', 'https://usuario:clave@ejemplo.cl', 'ejemplo.cl:8080', 'sinpunto', 12345, null]) {
      const res = await post(base, { url });
      assert.equal(res.status, 400, `debe rechazar ${JSON.stringify(url)}`);
      assert.ok((await res.json()).error, 'debe incluir mensaje en español');
    }
    assert.equal((await fetch(`${base}/api/audit`)).status, 405);
    assert.equal((await fetch(`${base}/..%2f..%2fpackage.json`)).status, 404);
    assert.equal((await fetch(`${base}/%2e%2e/package.json`)).status, 404);

    const index = await fetch(base);
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(await index.text(), /Auditar/);
  } finally { child.kill(); }
});

test('API completa: audita un sitio y limita las solicitudes repetidas', async () => {
  const { child, base } = await startServer({ AUDIT_ALLOW_PRIVATE: '1', AUDIT_RATE_PER_MIN: '3' });
  try {
    const ok = await post(base, { url: good.url });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(typeof data.score, 'number');
    assert.equal(data.categories.length, 5);
    assert.ok(data.law.effectiveDate.includes('2026'));

    assert.equal((await post(base, { url: bad.url })).status, 200);
    assert.equal((await post(base, { url: bad.url })).status, 200);
    assert.equal((await post(base, { url: bad.url })).status, 429);

    const closed = await startSite((req, res) => res.end());
    const port = closed.server.address().port;
    closed.server.close();
    await new Promise((r) => setTimeout(r, 50));
    // otra instancia para no chocar con el límite de uso
    const second = await startServer({ AUDIT_ALLOW_PRIVATE: '1' });
    try {
      const res = await post(second.base, { url: `http://127.0.0.1:${port}` });
      assert.equal(res.status, 422);
      assert.match((await res.json()).error, /rechaz/i);
    } finally { second.child.kill(); }
  } finally { child.kill(); }
});

/* ------------------------- informe PDF ------------------------- */

test('el informe PDF es válido, conserva tildes y pagina correctamente', async () => {
  const data = await runAudit(bad.url);
  data.url = 'https://www.ejemplo-de-un-dominio-muy-largo.cl/ruta/con/muchos/segmentos/para-probar-el-corte-de-lineas-en-el-informe';
  const bytes = Report.buildPdf(data);
  const file = path.join(outDir, Report.fileName(data));
  fs.writeFileSync(file, bytes);

  assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), '%PDF-');
  const check = spawnSync('qpdf', ['--check', file], { encoding: 'utf8' });
  if (check.error) console.log('qpdf no disponible, se omite la validación estructural');
  else assert.equal(check.status, 0, check.stdout + check.stderr);

  const txt = spawnSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' });
  if (!txt.error) {
    const out = txt.stdout;
    assert.match(out, /Informe de revisión/);
    assert.match(out, /Ley N° 21\.719/);
    assert.match(out, /Información clara para las personas/);
    assert.match(out, /Seguridad de los datos/);
    assert.match(out, /NO CUMPLE/);
    assert.match(out, new RegExp(`${data.score}%`));
    assert.match(out, /Página 1 de \d+/);
    assert.match(out, /Alcance de esta revisión/);
  }
  console.log(`# PDF de prueba: ${file}`);
});

test('wrap del PDF no desborda y respeta palabras largas', () => {
  const lines = Report.wrap('palabra '.repeat(40) + 'x'.repeat(200), 200, 10, false);
  lines.forEach((l) => assert.ok(Report.measure(l, 10, false) <= 200 + 1, `línea demasiado ancha: ${l.length}`));
});

/* ------------------------- registro y espera mínima ------------------------- */

test('registro: cuenta revisiones, impone espera de 5 horas, persiste y purga', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reg-')), 'registry.json');
  const opts = { cooldownMs: 5 * HOUR, retentionMs: 30 * 24 * HOUR };
  const reg = new Registry(file, opts);

  assert.equal(Registry.keyFor(new URL('https://www.Ejemplo.cl/ruta?x=1')), 'ejemplo.cl');
  assert.equal(Registry.keyFor(new URL('http://127.0.0.1:8080/')), '127.0.0.1:8080');
  assert.equal(reg.cooldown('ejemplo.cl'), null);

  const t0 = new Date('2026-10-24T10:00:00Z');
  reg.record('ejemplo.cl', { score: 40 }, t0);
  assert.ok(reg.cooldown('ejemplo.cl', t0.getTime() + 4.9 * HOUR), 'a las 4,9 h aún debe estar en espera');
  assert.equal(reg.cooldown('ejemplo.cl', t0.getTime() + 5 * HOUR + 1), null, 'pasadas 5 h ya se puede repetir');

  reg.record('ejemplo.cl', { score: 60 }, new Date(t0.getTime() + 6 * HOUR));
  assert.equal(reg.get('ejemplo.cl').count, 2);
  assert.deepEqual(reg.get('ejemplo.cl').history.map((h) => h.score), [40, 60]);

  await reg.persist();
  assert.equal(fs.statSync(file).mode & 0o077, 0, 'el archivo no debe ser legible por otros usuarios');
  assert.equal(new Registry(file, opts).get('ejemplo.cl').count, 2, 'debe cargar el historial al reiniciar');

  assert.ok(reg.begin('x'));
  assert.ok(!reg.begin('x'), 'no debe permitir dos análisis simultáneos del mismo sitio');
  reg.end('x');

  assert.equal(reg.purge(t0.getTime() + 40 * 24 * HOUR), 1, 'debe eliminar sitios fuera del plazo de conservación');
  assert.equal(reg.get('ejemplo.cl'), null);
});

test('auditoría: repetir antes de 5 horas devuelve el último resultado sin visitar el sitio ni sumar', async () => {
  const reg = tmpRegistry();
  const before = badHits;
  const first = await runAudit(bad.url, { registry: reg });
  assert.equal(first.registry.count, 1);
  assert.equal(first.cooldown.cached, false);
  assert.equal(badHits > before, true);

  const hitsAfterFirst = badHits;
  const second = await runAudit(`${bad.url.toUpperCase().replace('HTTP', 'http')}/otra-ruta`, { registry: reg });
  assert.equal(badHits, hitsAfterFirst, 'no debe volver a visitar el sitio');
  assert.equal(second.cooldown.cached, true);
  assert.equal(second.registry.count, 1, 'una consulta repetida no suma una revisión');
  assert.equal(second.score, first.score);
  const wait = Date.parse(second.cooldown.nextAllowedAt) - Date.parse(first.registry.lastAt);
  assert.equal(wait, 5 * HOUR);
  assert.equal(second.cooldown.hours, 5);
});

test('auditoría: pasada la espera se vuelve a revisar y el contador sube', async () => {
  const reg = tmpRegistry(40);
  await runAudit(bad.url, { registry: reg });
  await new Promise((r) => setTimeout(r, 80));
  const again = await runAudit(bad.url, { registry: reg });
  assert.equal(again.cooldown.cached, false);
  assert.equal(again.registry.count, 2);
});

test('auditoría: dos solicitudes simultáneas del mismo sitio no se duplican', async () => {
  const slow = await startSite((req, res) => setTimeout(() => html(res, BAD_HOME), 200));
  try {
    const reg = tmpRegistry();
    const results = await Promise.allSettled([runAudit(slow.url, { registry: reg }), runAudit(slow.url, { registry: reg })]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const rejected = results.find((r) => r.status === 'rejected');
    assert.equal(rejected.reason.code, 'IN_PROGRESS');
    assert.equal(reg.get(`127.0.0.1:${slow.server.address().port}`).count, 1);
  } finally { slow.server.close(); }
});

/* ------------------------- contacto de asesoría ------------------------- */

test('contacto admi.cl: aparece cuando hay hallazgos y no cuando todo cumple', async () => {
  const r = await runAudit(bad.url, { registry: tmpRegistry() });
  assert.equal(r.contact.name, 'admi.cl');
  assert.equal(r.contact.url, 'https://admi.cl');
  assert.match(r.contact.message, /admi\.cl/);

  const reg = tmpRegistry();
  const clean = present({ counts: { ok: 5, partial: 0, fail: 0, na: 1 } }, { count: 1, firstAt: 'a', lastAt: new Date().toISOString() }, false, reg);
  assert.equal(clean.contact, null);
  const partialOnly = present({ counts: { ok: 5, partial: 1, fail: 0, na: 0 } }, { count: 1, firstAt: 'a', lastAt: new Date().toISOString() }, false, reg);
  assert.equal(partialOnly.contact.name, contactFor().name, 'un cumplimiento parcial también debe mostrar contacto');
});

test('el PDF incluye el contacto, el historial y el aviso de revisión anterior', async () => {
  const reg = tmpRegistry();
  await runAudit(bad.url, { registry: reg });
  const cached = await runAudit(bad.url, { registry: reg });
  const file = path.join(outDir, 'informe-contacto.pdf');
  fs.writeFileSync(file, Report.buildPdf(cached));
  const txt = spawnSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' });
  if (!txt.error) {
    assert.match(txt.stdout, /¿Necesitas ayuda para cumplir la ley\?/);
    assert.match(txt.stdout, /admi\.cl/);
    assert.match(txt.stdout, /analizada 1 vez/);
    assert.match(txt.stdout, /revisión anterior/);
  }
});

/* ------------------------- más sitios analizables ------------------------- */

const opensslOk = spawnSync('openssl', ['version']).status === 0;
test('sitio con certificado inválido se audita y se reporta como hallazgo', { skip: !opensslOk && 'openssl no disponible' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-'));
  const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/k.pem`, '-out', `${dir}/c.pem`, '-days', '1', '-subj', '/CN=autofirmado.test'], { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);
  const server = require('node:https').createServer({ key: fs.readFileSync(`${dir}/k.pem`), cert: fs.readFileSync(`${dir}/c.pem`) }, (req, res) => html(res, GOOD_HOME));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await runAudit(`https://127.0.0.1:${server.address().port}`, { registry: tmpRegistry() });
    const https = r.categories.flatMap((c) => c.items).find((i) => i.id === 'https');
    assert.equal(https.status, 'fail');
    assert.match(https.detail, /certificado/);
    assert.equal(typeof r.score, 'number');
  } finally { server.close(); }
});

const renderSkip = !render.available() && 'Playwright no instalado (opcional)';

test('sitio hecho con JavaScript se revisa con un navegador real', { skip: renderSkip }, async () => {
  const js = await startSite((req, res) => {
    if (req.url === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      return res.end(`document.body.innerHTML = '<h1>App</h1><p>${'Contenido cargado con JS. '.repeat(20)}</p><a href="/privacidad">Política de privacidad</a>';`);
    }
    if (req.url === '/privacidad') return html(res, PRIVACY_FULL);
    return html(res, '<html><body><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  try {
    const r = await runAudit(js.url, { registry: tmpRegistry() });
    const by = Object.fromEntries(r.categories.flatMap((c) => c.items).map((i) => [i.id, i]));
    assert.equal(r.rendered, true);
    assert.equal(by.policy_link.status, 'ok', 'debe encontrar el enlace creado por JavaScript');
    assert.equal(by.rights_listed.status, 'ok');
    assert.ok(r.notes.some((n) => /navegador real/.test(n)));
  } finally { js.server.close(); await render.closeBrowser(); }
});

test('sitio que bloquea clientes simples se revisa con un navegador real', { skip: renderSkip }, async () => {
  const guarded = await startSite((req, res) => {
    if (!req.headers['sec-fetch-mode']) { res.writeHead(403); return res.end('bloqueado'); }
    return req.url === '/privacidad' ? html(res, PRIVACY_FULL) : html(res, GOOD_HOME);
  });
  try {
    const r = await runAudit(guarded.url, { registry: tmpRegistry() });
    assert.equal(r.rendered, true);
    assert.ok(r.notes.some((n) => /bloquea/.test(n)));
    assert.equal(typeof r.score, 'number');
  } finally { guarded.server.close(); await render.closeBrowser(); }
});

test('el navegador no puede llegar a redes internas', async () => {
  process.env.AUDIT_ALLOW_PRIVATE = '0';
  try {
    for (const bad of ['http://127.0.0.1/', 'http://localhost/', 'http://169.254.169.254/latest/', 'http://10.0.0.1:81/', 'http://[::1]/', 'file:///etc/passwd']) {
      await assert.rejects(() => render.assertRequestAllowed(bad, new Map()), undefined, `debe bloquear ${bad}`);
    }
    await render.assertRequestAllowed('data:text/plain,hola', new Map());
  } finally { process.env.AUDIT_ALLOW_PRIVATE = '1'; }
});

/* ------------------------- la propia página cumple lo que audita ------------------------- */

test('autoauditoría: el sitio cumple los criterios que revisa y respeta la privacidad', async () => {
  const { child, base, logs } = await startServer({ AUDIT_ALLOW_PRIVATE: '1', OPERATOR_NAME: '<b>Evil</b> SpA' });
  try {
    // La política escapa los valores configurados (sin inyección de HTML)
    const policy = await (await fetch(`${base}/privacidad`)).text();
    assert.ok(policy.includes('&lt;b&gt;Evil&lt;/b&gt; SpA'));
    assert.ok(!policy.includes('<b>Evil'));
  } finally { child.kill(); }

  const own = await startServer({ AUDIT_ALLOW_PRIVATE: '1' });
  try {
    const home = await fetch(own.base);
    assert.ok(home.headers.get('strict-transport-security'));
    assert.equal(home.headers.get('set-cookie'), null, 'el sitio no debe usar cookies');

    const r = await runAudit(own.base, { registry: tmpRegistry() });
    const by = Object.fromEntries(r.categories.flatMap((c) => c.items).map((i) => [i.id, i]));
    const mustPass = ['policy_link', 'responsible', 'purposes', 'legal_basis', 'retention', 'recipients', 'identity_visible',
      'rights_listed', 'rights_channel', 'complaint', 'security_text', 'browser_headers',
      // el formulario ahora pide nombre y correo: debe informar, pedir casilla expresa y no traerla marcada
      'forms_inform', 'forms_checkbox', 'forms_prechecked'];
    mustPass.forEach((id) => assert.equal(by[id].status, 'ok', `${id}: ${by[id].detail}`));
    ['trackers_before', 'cookie_flags'].forEach((id) => assert.equal(by[id].status, 'na', id));
    assert.equal(by.cmp_present.status, 'ok', 'el sitio tiene aviso de cookies y lo detecta');
    assert.ok(r.score >= 85, `la propia página debe puntuar alto (sin HTTPS local), fue ${r.score}`);
    console.log(`# Autoauditoría local: ${r.score}% (el punto de HTTPS solo puede cumplirse al publicarla con certificado)`);

    // No se registra la IP de quien consulta
    await post(own.base, { url: 'http://localhost' });
    const lines = own.logs().split('\n').filter((l) => l.includes('audit_rejected'));
    assert.ok(lines.length > 0);
    lines.forEach((l) => assert.ok(!/127\.0\.0\.1|::1|::ffff/.test(l), 'el log no debe incluir direcciones IP'));
  } finally { own.child.kill(); }
});

/* ------------------------- nombre y correo de quien consulta ------------------------- */

const { validateRequester } = require('../src/requester');
const { Consultations } = require('../src/consultas');

const waitFor = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > end) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
};
const readConsultas = (dir = process.env.DATA_DIR) => {
  try {
    const file = path.join(dir, 'consultas.json');
    const { text } = require('../src/secure').open(file, require('../src/secure').loadKey(), 'consultas.json');
    return JSON.parse(text).records;
  } catch { return []; }
};

test('validación de quien consulta: solo nombre y correo, con consentimiento expreso', () => {
  assert.deepEqual(validateRequester({ name: '  Ana   Pérez ', email: ' ANA@Correo.CL ', consent: true }), { name: 'Ana Pérez', email: 'ana@correo.cl' });
  const bad = [
    [{ email: 'a@b.cl', consent: true }, /nombre/],
    [{ name: 'A', email: 'a@b.cl', consent: true }, /nombre/],
    [{ name: 'x'.repeat(101), email: 'a@b.cl', consent: true }, /nombre/],
    [{ name: '<script>', email: 'a@b.cl', consent: true }, /nombre/],
    [{ name: 'Ana', email: 'sin-arroba', consent: true }, /correo/],
    [{ name: 'Ana', email: 'a@b', consent: true }, /correo/],
    [{ name: 'Ana', email: `${'a'.repeat(250)}@b.cl`, consent: true }, /correo/],
    [{ name: 'Ana', email: 'a@b.cl' }, /aceptar/],
    [{ name: 'Ana', email: 'a@b.cl', consent: 'true' }, /aceptar/],
    [{ name: 'Ana', email: 'a@b.cl', consent: 1 }, /aceptar/],
    [null, /nombre/],
  ];
  bad.forEach(([input, re]) => assert.throws(() => validateRequester(input), (e) => e.status === 400 && re.test(e.message), JSON.stringify(input)));
});

test('consultas: guarda con permisos restringidos, exporta, suprime y purga por plazo', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cons-')), 'consultas.json');
  const c = new Consultations(file, { retentionMs: 30 * 24 * HOUR });
  const t0 = new Date('2026-10-24T10:00:00Z');
  c.add({ name: 'Ana', email: 'ana@correo.cl', host: 'a.cl' }, t0);
  c.add({ name: 'Ana', email: 'ana@correo.cl', host: 'b.cl' }, t0);
  c.add({ name: 'Luis', email: 'luis@correo.cl', host: 'c.cl' }, new Date(t0.getTime() + 20 * 24 * HOUR));
  await c.persist();
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.equal(new Consultations(file, { retentionMs: 1e12 }).find('ANA@correo.cl').length, 2);

  assert.equal(c.purge(t0.getTime() + 35 * 24 * HOUR), 2, 'las consultas de Ana superan el plazo');
  assert.equal(c.find('luis@correo.cl').length, 1);
  assert.equal(c.deleteByEmail('LUIS@correo.cl'), 1);
  await c.persist();
  assert.deepEqual(new Consultations(file, { retentionMs: 1e12 }).records, []);
});

test('API: exige nombre, correo y consentimiento, y los registra sin filtrarlos a los logs', async () => {
  const srv = await startServer({ AUDIT_ALLOW_PRIVATE: '1', AUDIT_RATE_PER_MIN: '1000', ADMIN_TOKEN: 'token-secreto-de-prueba' });
  try {
    const before = readConsultas().length;
    for (const body of [
      { url: bad.url },
      { url: bad.url, name: 'Ana', email: 'ana@correo.cl' },
      { url: bad.url, name: 'Ana', email: 'ana@correo.cl', consent: false },
      { url: bad.url, name: 'Ana', email: 'no-es-correo', consent: true },
      { url: bad.url, name: '', email: 'ana@correo.cl', consent: true },
    ]) {
      const res = await rawPost(srv.base, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.ok((await res.json()).error);
    }
    assert.equal(readConsultas().length, before, 'una solicitud inválida no debe registrar nada');

    const ok = await rawPost(srv.base, { url: bad.url, name: 'Ana Pérez', email: 'Ana.Prueba@Correo.cl', consent: true });
    assert.equal(ok.status, 200);
    const stored = await waitFor(() => readConsultas().find((r) => r.email === 'ana.prueba@correo.cl'));
    assert.ok(stored, 'debe registrar la consulta');
    assert.equal(stored.name, 'Ana Pérez');
    assert.deepEqual(Object.keys(stored).sort(), ['at', 'email', 'host', 'name', 'site'], 'solo se guardan esos campos');

    // Derechos de acceso y supresión mediante el endpoint protegido
    const admin = (route, email, token = 'token-secreto-de-prueba') =>
      fetch(`${srv.base}/api/admin/consultas/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ email }) });
    assert.equal((await admin('export', 'ana.prueba@correo.cl', 'otro')).status, 401);
    const exported = await (await admin('export', 'ANA.prueba@correo.cl')).json();
    assert.equal(exported.records.length, 1);
    assert.equal((await (await admin('delete', 'ana.prueba@correo.cl')).json()).removed, 1);
    assert.equal((await (await admin('export', 'ana.prueba@correo.cl')).json()).records.length, 0);
    await waitFor(() => !readConsultas().some((r) => r.email === 'ana.prueba@correo.cl'));
    assert.ok(!readConsultas().some((r) => r.email === 'ana.prueba@correo.cl'), 'debe quedar eliminado también del disco');

    const logs = srv.logs();
    assert.ok(!/Ana|correo\.cl|token-secreto/.test(logs), 'los logs no deben contener nombre, correo ni token');
  } finally { srv.child.kill(); }

  // Sin ADMIN_TOKEN el endpoint no existe
  const open = await startServer({});
  try {
    const res = await fetch(`${open.base}/api/admin/consultas/export`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 404);
  } finally { open.child.kill(); }
});

/* ------------------------- prueba de extremo a extremo con Playwright ------------------------- */

let playwright = null;
try { playwright = require('playwright'); } catch { /* opcional */ }

test('E2E (Playwright): formulario con nombre y correo, validaciones, consentimiento y privacidad', { skip: !playwright && 'Playwright no instalado' }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-data-')); // carpeta propia: sin historial previo
  const srv = await startServer({ AUDIT_ALLOW_PRIVATE: '1', AUDIT_COOLDOWN_HOURS: '5', AUDIT_RATE_PER_MIN: '1000', DATA_DIR: dataDir, SMS_PROVIDER: 'console' });
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    await context.addInitScript(() => localStorage.setItem('consent-v1', JSON.stringify({ v: 1, choice: 'essential' })));
    const page = await context.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const posts = [];
    page.on('request', (r) => { if (r.url().endsWith('/api/audit')) posts.push(JSON.parse(r.postData())); });

    await page.goto(srv.base);
    assert.equal(await page.isVisible('#loading'), false, 'el indicador de carga no debe verse al abrir la página');
    assert.equal(await page.isVisible('#result'), false);
    assert.equal(await page.isVisible('#contact'), false);

    // Solo se piden URL, nombre, correo y consentimiento (nada de RUT ni dirección)
    const fields = await page.$$eval('#audit-form input', (els) => els.map((e) => `${e.name}:${e.type}`).sort());
    assert.deepEqual(fields, ['consent:checkbox', 'email:email', 'name:text', 'url:text']);
    assert.equal(await page.locator('#audit-form input[name*="rut" i], #audit-form input[name*="direccion" i], #audit-form input[name*="address" i]').count(), 0, 'el formulario de la revisión no pide RUT ni dirección');
    assert.equal(await page.isChecked('#consent'), false, 'la casilla no debe venir marcada');

    const message = async () => (await page.textContent('#form-error')).trim();
    await page.click('#submit');
    assert.match(await message(), /dirección de la página/);

    await page.fill('#url', bad.url);
    await page.click('#submit');
    assert.match(await message(), /nombre/);
    assert.equal(await page.getAttribute('#name', 'aria-invalid'), 'true');

    await page.fill('#name', 'Ana Pérez');
    await page.fill('#email', 'correo-malo');
    await page.click('#submit');
    assert.match(await message(), /correo/);

    await page.fill('#email', 'ana.e2e@correo.cl');
    await page.click('#submit');
    assert.match(await message(), /aceptar/);
    assert.equal(posts.length, 0, 'no debe enviar nada al servidor sin completar y aceptar');

    await page.check('#consent');
    await page.click('#submit');
    await page.waitForSelector('#result:not([hidden])', { timeout: 20000 });
    assert.deepEqual(posts[0], { url: bad.url, name: 'Ana Pérez', email: 'ana.e2e@correo.cl', consent: true });
    assert.match(await page.textContent('#history'), /analizada 1 vez/);
    assert.equal(await page.isVisible('#contact'), true, 'con hallazgos debe mostrar el contacto de admi.cl');
    assert.equal(await page.getAttribute('#contact a.btn-link', 'href'), 'https://admi.cl');

    // Segunda consulta del mismo sitio: aviso de espera de 5 horas
    await page.click('#again');
    await page.fill('#url', bad.url);
    await page.click('#submit');
    await page.waitForSelector('#cooldown:not([hidden])');
    assert.match(await page.textContent('#cooldown'), /cada 5 horas/);

    // Sin cookies ni almacenamiento en el navegador
    assert.deepEqual(await context.cookies(), []);
    assert.deepEqual(await page.evaluate(() => [Object.keys(localStorage), sessionStorage.length]), [['consent-v1'], 0], 'solo se guarda la elección del aviso de cookies');

    // Se guardó la consulta con nombre y correo
    assert.ok(await waitFor(() => readConsultas(dataDir).some((r) => r.email === 'ana.e2e@correo.cl' && r.name === 'Ana Pérez')));
    assert.equal(readConsultas(dataDir).length, 2, 'cada consulta con resultado queda registrada (incluida la repetida)');

    // Sin cuenta: PDF como skeleton deshabilitado y detalle bloqueado (el servidor ni siquiera lo envía)
    assert.equal(await page.isDisabled('#download'), true);
    assert.equal(await page.locator('#download.skeleton-btn').count(), 1);
    assert.equal(await page.isVisible('#detail-lock'), true);
    assert.ok(await page.locator('#categories .skeleton').count() > 0, 'el detalle se ve como skeleton');
    assert.equal(await page.locator('#categories .item.fail, #categories .item.ok').count(), 0, 'no hay criterios reales visibles');
    const anon = await (await post(srv.base, { url: bad.url })).json();
    assert.equal(anon.locked, true);
    assert.ok(anon.categories.every((c) => c.locked && c.items === undefined), 'la API no entrega el detalle a visitantes');

    // Registro con verificación por SMS desde la interfaz
    assert.equal(await page.isVisible('#email-report'), false, 'el envío por correo no se ofrece a visitantes');
    // Sugerencia al pasar el mouse sobre el botón bloqueado
    await page.hover('#download-wrap');
    assert.equal(await page.getAttribute('#download-wrap', 'data-tip'), 'Crea una cuenta para descargarlo');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('download-wrap'), '::after').opacity === '1');
    await page.click('#download-wrap');
    await page.waitForSelector('#auth-dialog[open]');
    await page.fill('#reg-name', 'Ana Pérez');
    await page.fill('#reg-email', 'ana.e2e@correo.cl');
    await page.fill('#reg-phone', '+56 9 8765 4321');
    await page.fill('#reg-password', 'clave-muy-segura-2026');
    await page.check('#reg-consent');
    await page.click('#register-submit');
    await page.waitForSelector('#code-form:not([hidden])', { timeout: 8000 }).catch(async () => {
      throw new Error(`el registro no avanzó al código: «${await page.textContent('#register-error')}» campos=${JSON.stringify(await page.$$eval('#register-form input', (els) => els.map((e) => [e.id, e.type === 'password' ? '***' : e.value])))}`);
    });
    const smsCode = () => { const all = [...srv.logs().matchAll(/Código de verificación: (\d{6})/g)]; return all.length ? all[all.length - 1][1] : null; };
    assert.ok(await waitFor(() => smsCode()), 'el SMS de desarrollo debe llegar a la consola del servidor');
    await page.fill('#code-input', '000000');
    await page.click('#code-submit');
    await page.waitForSelector('#code-error:not([hidden])');
    assert.match(await page.textContent('#code-error'), /incorrecto/i);
    await page.fill('#code-input', smsCode());
    await page.click('#code-submit');
    await page.waitForSelector('#auth-dialog:not([open])', { state: 'attached' });

    // Cuenta básica: ve qué criterios se cumplen, pero sin explicaciones ni informe hasta completar los datos de la empresa
    await page.waitForSelector('#basic-note:not([hidden])');
    assert.equal(await page.isDisabled('#download'), true);
    assert.equal(await page.getAttribute('#download-wrap', 'data-tip'), 'Completa los datos de tu empresa para descargarlo');
    assert.equal(await page.isVisible('#detail-lock'), false);
    assert.ok(await page.locator('#categories .item').count() > 0, 'se ven los criterios');
    assert.equal(await page.locator('#categories .item p').count(), 0, 'pero no sus explicaciones');
    assert.equal(await page.isVisible('#email-report'), false);
    assert.equal(await page.isVisible('#help-offer'), true, 'al terminar la revisión se ofrece que lo contacten');
    await page.click('#basic-company');
    await page.waitForSelector('#company-dialog[open]');
    await page.fill('#co-rut', '76.086.428-4');
    await page.fill('#co-name', 'Ana Pérez SpA');
    await page.fill('#co-contact-email', 'contacto@anaperez.cl');
    await page.fill('#co-contact-phone', '+56 9 8765 4321');
    await page.click('#company-submit');
    assert.match(await page.textContent('#company-error'), /consentimiento|aceptar|tratamiento/i, 'pide aceptar el tratamiento de los datos');
    await page.check('#co-consent');
    await page.click('#company-submit');
    await page.waitForFunction(() => !document.getElementById('company-error').hidden);
    assert.match(await page.textContent('#company-error'), /RUT/, 'un RUT con dígito verificador incorrecto se rechaza');
    await page.fill('#co-rut', '76.086.428-5');
    await page.click('#company-submit');
    await page.waitForSelector('#company-dialog:not([open])', { state: 'attached' });
    await page.waitForSelector('#download:not([disabled])');
    assert.equal(await page.isVisible('#basic-note'), false);
    assert.equal(await page.isVisible('#detail-lock'), false);
    assert.ok(await page.locator('#categories .item p').count() > 0, 'con la empresa completa se ven las explicaciones');
    assert.equal(await page.locator('#categories .skeleton').count(), 0);
    assert.match(await page.textContent('#user-name'), /Ana Pérez/);

    // Descarga del informe PDF desde la interfaz
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
    const file = path.join(outDir, 'e2e-informe.pdf');
    await download.saveAs(file);
    assert.equal(fs.readFileSync(file).subarray(0, 5).toString(), '%PDF-');
    const txt = spawnSync('pdftotext', [file, '-'], { encoding: 'utf8' });
    if (!txt.error) assert.ok(!/ana\.e2e|Ana Pérez/.test(txt.stdout), 'el informe no debe incluir los datos personales de quien consulta');

    // Enviar por correo (sin SMTP configurado): visible solo con sesión y avisa que no se envió
    assert.equal(await page.isVisible('#email-report'), true);
    await page.click('#email-report');
    await page.waitForFunction(() => /configurado/.test(document.getElementById('email-status').textContent));
    assert.match(await page.textContent('#email-status'), /no tiene el correo configurado/, 'sin SMTP el aviso es honesto: no se envió nada');

    // La política describe los datos que ahora se piden
    await page.goto(`${srv.base}/privacidad`);
    const policy = await page.textContent('main');
    assert.match(policy, /nombre y tu correo/i);
    assert.match(policy, /no solicitamos RUT ni dirección/i);
    assert.match(policy, /consentimiento/i);

    // Móvil: sin desborde horizontal
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(srv.base);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no debe haber scroll horizontal en móvil');
    await page.screenshot({ path: path.join(outDir, 'e2e-movil.png') });
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.screenshot({ path: path.join(outDir, 'e2e-escritorio.png') });

    // El 400 del código erróneo enviado a propósito es esperado
    const unexpected = errors.filter((e) => !/status of 400/.test(e));
    assert.deepEqual(unexpected, [], 'no debe haber errores de consola (la CSP estricta no bloquea nada)');
  } finally { await browser.close(); srv.child.kill(); }
});

test('cifrado en reposo: data/ no contiene texto legible, migra datos antiguos y rechaza claves incorrectas', async () => {
  const secure = require('../src/secure');
  const key = require('node:crypto').randomBytes(32);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditor-enc-'));
  const file = path.join(dir, 'consultas.json');

  // Archivo antiguo en texto plano: se lee y se reescribe cifrado.
  fs.writeFileSync(file, JSON.stringify({ version: 1, records: [{ at: new Date().toISOString(), host: 'a.cl', name: 'Ana Pérez', email: 'ana@correo.cl' }] }));
  const c = new Consultations(file, { retentionMs: 1e12, key });
  await c.persist();
  const disk = fs.readFileSync(file, 'utf8');
  assert.ok(!disk.includes('ana@correo.cl') && !disk.includes('Ana'), 'no debe haber datos legibles en disco');
  assert.equal(JSON.parse(disk).enc, 'AUD1');
  assert.equal(c.find('ana@correo.cl').length, 1);

  // Se vuelve a leer con la misma clave.
  c.add({ name: 'Luis', email: 'luis@correo.cl', host: 'b.cl' });
  await c.persist();
  assert.equal(new Consultations(file, { retentionMs: 1e12, key }).records.length, 2);

  // Clave incorrecta, falta de clave o archivo alterado: error y el archivo no se toca.
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => new Consultations(file, { retentionMs: 1e12, key: require('node:crypto').randomBytes(32) }), /DATA_KEY/);
  assert.throws(() => new Consultations(file, { retentionMs: 1e12, key: null }), /falta DATA_KEY/);
  const tampered = JSON.parse(before); tampered.data = Buffer.from('x'.repeat(40)).toString('base64');
  fs.writeFileSync(file, JSON.stringify(tampered));
  assert.throws(() => new Consultations(file, { retentionMs: 1e12, key }), /descifrar/);

  // Un archivo no puede pasarse por otro (el nombre va autenticado).
  fs.writeFileSync(path.join(dir, 'registry.json'), before);
  assert.throws(() => new Registry(path.join(dir, 'registry.json'), { cooldownMs: 0, retentionMs: 1e12, key }), /descifrar/);

  // Validación de la clave.
  assert.throws(() => secure.loadKey('corta'), /32 bytes/);
  assert.equal(secure.loadKey(key.toString('hex')).equals(key), true);
});

test('.env: se lee sin pisar variables existentes, con comillas y comentarios', () => {
  const { parseEnv, loadEnv } = require('../src/env');
  assert.deepEqual(parseEnv('# nota\nA=1\nB="hola mundo"\nexport C=x # comentario\n\nD=\n'), { A: '1', B: 'hola mundo', C: 'x', D: '' });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'env-')), '.env');
  fs.writeFileSync(file, 'ENV_TEST_A=desde-archivo\nENV_TEST_B=nuevo\n');
  process.env.ENV_TEST_A = 'del-entorno';
  assert.equal(loadEnv(file), true);
  assert.equal(process.env.ENV_TEST_A, 'del-entorno');
  assert.equal(process.env.ENV_TEST_B, 'nuevo');
  assert.equal(loadEnv(path.join(os.tmpdir(), 'no-existe.env')), false);
});

test('administrador: contraseñas con hash, sesiones y bloqueo por intentos fallidos', () => {
  const a = require('../src/admin');
  const hash = a.hashPassword('clave-muy-larga-123');
  assert.ok(hash.startsWith('scrypt$') && !hash.includes('clave-muy-larga'));
  assert.notEqual(hash, a.hashPassword('clave-muy-larga-123'), 'cada hash lleva su propia sal');
  assert.equal(a.verifyPassword('clave-muy-larga-123', hash), true);
  assert.equal(a.verifyPassword('otra', hash), false);
  assert.equal(a.verifyPassword('x', 'basura'), false);

  const s = new a.Sessions();
  const t0 = Date.now();
  const { token } = s.create(t0);
  assert.equal(s.valid(token, t0 + 1000), true);
  assert.equal(s.valid('falso', t0), false);
  assert.equal(s.valid(token, t0 + 1000 + a.IDLE_MS + 1), false, 'vence por inactividad');
  const second = s.create(t0).token;
  s.destroy(second);
  assert.equal(s.valid(second, t0), false);

  const th = new a.LoginThrottle();
  for (let i = 0; i < 5; i += 1) th.fail('1.2.3.4', t0);
  assert.ok(th.blockedFor('1.2.3.4', t0 + 1000) > 0);
  assert.equal(th.blockedFor('5.6.7.8', t0), 0);
  assert.equal(th.blockedFor('1.2.3.4', t0 + 16 * 60 * 1000), 0, 'el bloqueo termina');
});

test('administrador: inicio de sesión, listado de sitios con quién los auditó y sin sesión no se ve nada', async () => {
  const { hashPassword } = require('../src/admin');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-data-'));
  const env = { AUDIT_ALLOW_PRIVATE: '1', AUDIT_COOLDOWN_HOURS: '5', AUDIT_RATE_PER_MIN: '1000', DATA_DIR: dir, ADMIN_USER: 'jefe', ADMIN_PASSWORD_HASH: hashPassword('contraseña-segura-1') };
  const srv = await startServer(env);
  const open = await startServer({ AUDIT_ALLOW_PRIVATE: '1', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'admin-off-')), ADMIN_USER: '', ADMIN_PASSWORD_HASH: '', ADMIN_TOKEN: '' });
  try {
    const json = (route, body, headers = {}) => fetch(`${srv.base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

    // Sin configurar, el panel no existe
    assert.equal((await fetch(`${open.base}/api/admin/sites`)).status, 404);
    assert.equal((await fetch(`${open.base}/api/admin/login`, { method: 'POST', body: '{}' })).status, 404);

    // Sin sesión no se ve nada
    assert.equal((await fetch(`${srv.base}/api/admin/sites`)).status, 401);
    assert.equal((await fetch(`${srv.base}/api/admin/sites`, { headers: { Authorization: 'Bearer inventado' } })).status, 401);

    // Dos personas auditan el mismo sitio (la segunda ve el resultado en caché)
    await rawPost(srv.base, { url: bad.url, name: 'Ana Pérez', email: 'ana@correo.cl', consent: true });
    await rawPost(srv.base, { url: bad.url, name: 'Luis Soto', email: 'luis@correo.cl', consent: true });

    const wrong = await json('/api/admin/login', { user: 'jefe', password: 'incorrecta' });
    assert.equal(wrong.status, 401);
    assert.equal((await json('/api/admin/login', { user: 'otro', password: 'contraseña-segura-1' })).status, 401);

    const login = await json('/api/admin/login', { user: 'jefe', password: 'contraseña-segura-1' });
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const auth = { Authorization: `Bearer ${token}` };

    const report = await (await fetch(`${srv.base}/api/admin/sites`, { headers: auth })).json();
    assert.equal(report.totals.sites, 1);
    const site = report.sites[0];
    assert.equal(site.count, 1, 'una sola revisión real');
    assert.equal(site.requesters.length, 2, 'dos personas consultaron el sitio');
    assert.deepEqual(site.requesters.map((r) => r.email).sort(), ['ana@correo.cl', 'luis@correo.cl']);
    assert.ok(typeof site.score === 'number');

    // El token de sesión también sirve para los derechos de acceso y supresión
    const exp = await json('/api/admin/consultas/export', { email: 'ana@correo.cl' }, auth);
    assert.equal((await exp.json()).records.length, 1);

    // Cerrar sesión invalida el token
    assert.equal((await json('/api/admin/logout', {}, auth)).status, 200);
    assert.equal((await fetch(`${srv.base}/api/admin/sites`, { headers: auth })).status, 401);

    // La página existe, no se indexa y no deja ver datos sin iniciar sesión
    const page = await fetch(`${srv.base}/admin`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('x-robots-tag') || '', /noindex/);
    assert.ok(!(await page.text()).includes('ana@correo.cl'));

    // Bloqueo tras 5 intentos fallidos (el éxito anterior reinició el contador)
    for (let i = 0; i < 5; i += 1) await json('/api/admin/login', { user: 'jefe', password: `mal${i}` });
    assert.equal((await json('/api/admin/login', { user: 'jefe', password: 'contraseña-segura-1' })).status, 429);

    const logs = srv.logs();
    assert.ok(!/contraseña-segura|incorrecta|Ana|correo\.cl|scrypt\$/.test(logs), 'los logs no deben contener contraseñas, hashes ni datos personales');
  } finally { srv.child.kill(); open.child.kill(); }
});

test('administración (Playwright): botón en la portada y texto legible sobre su fondo en modo claro y oscuro', { skip: !playwright && 'Playwright no instalado' }, async () => {
  const { hashPassword } = require('../src/admin');
  const srv = await startServer({
    AUDIT_ALLOW_PRIVATE: '1', AUDIT_COOLDOWN_HOURS: '5', AUDIT_RATE_PER_MIN: '1000', RENDER_JS: 'off',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'admin-ui-')), ADMIN_USER: 'jefe', ADMIN_PASSWORD_HASH: hashPassword('contraseña-segura-1'),
  });
  const browser = await playwright.chromium.launch();

  // Razón de contraste WCAG entre el color del texto y el fondo que realmente queda detrás.
  const contrastReport = (page) => page.evaluate(() => {
    const parse = (c) => (c.match(/[\d.]+/g) || []).map(Number);
    const lum = ([r, g, b]) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const backgrounds = (el) => {
      for (let n = el; n; n = n.parentElement) {
        const cs = getComputedStyle(n);
        if (cs.backgroundImage.includes('gradient')) return (cs.backgroundImage.match(/rgba?\([^)]*\)/g) || []).map(parse);
        const c = parse(cs.backgroundColor);
        if (c.length && (c.length === 3 || c[3] === 1)) return [c];
      }
      return [[255, 255, 255]];
    };
    const out = [];
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
    document.querySelectorAll('h1, h2, p, label span, label, a, button, th, td, li, input').forEach((el) => {
      if (!visible(el) || !(el.textContent || el.placeholder || el.value || '').trim()) return;
      if (el.tagName === 'INPUT' && el.type === 'checkbox') return;
      const fg = parse(getComputedStyle(el).color);
      const bgs = el.tagName === 'INPUT' ? [parse(getComputedStyle(el).backgroundColor)] : backgrounds(el);
      const worst = Math.min(...bgs.map((bg) => ratio(fg.slice(0, 3), bg.slice(0, 3))));
      // Cada elemento se evalúa con su propio texto; los contenedores sin texto propio se omiten.
      const own = [...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim()) || el.tagName === 'INPUT';
      if (own) out.push({ text: (el.textContent || el.placeholder || '').trim().slice(0, 30), ratio: worst });
    });
    return out;
  });

  try {
    for (const scheme of ['light', 'dark']) {
      const ctx = await browser.newContext({ colorScheme: scheme, viewport: { width: 1100, height: 800 } });
      await ctx.addInitScript(() => localStorage.setItem('consent-v1', JSON.stringify({ v: 1, choice: 'essential' })));
      const page = await ctx.newPage();

      // Portada: el botón abre la ventana de acceso y el administrador entra por el mismo formulario
      await page.goto(srv.base);
      assert.equal((await page.textContent('#auth-open')).trim(), 'Iniciar sesión');
      assert.equal(await page.isVisible('#admin-link'), false, 'sin sesión no se ofrece el panel');
      await rawPost(srv.base, { url: srv.base, name: 'Ana Pérez', email: 'ana@correo.cl', consent: true }).catch(() => {});
      await page.click('#auth-open');
      await page.waitForSelector('#auth-dialog[open]');
      let dialogLow = (await contrastReport(page)).filter((r) => r.ratio < 4.5);
      assert.deepEqual(dialogLow, [], `contraste insuficiente en la ventana de acceso (${scheme})`);
      await page.fill('#login-id', 'jefe');
      await page.fill('#login-password', 'contraseña-segura-1');
      await page.click('#login-submit');
      await page.waitForSelector('#admin-link:not([hidden])');
      assert.equal((await page.textContent('#admin-link')).trim(), 'Panel de administración');
      assert.equal(await page.getAttribute('#admin-link', 'href'), '/admin');

      // El panel reutiliza la sesión; se cierra para probar también la pantalla de acceso
      await page.click('#admin-link');
      await page.waitForURL(/\/admin$/);
      await page.waitForSelector('#panel-view:not([hidden])');
      await page.click('#logout');
      await page.waitForSelector('#login-view:not([hidden])');
      let low = (await contrastReport(page)).filter((r) => r.ratio < 4.5);
      assert.deepEqual(low, [], `contraste insuficiente en /admin (${scheme}, acceso)`);

      // Panel con datos
      await page.fill('#user', 'jefe');
      await page.fill('#password', 'contraseña-segura-1');
      await page.click('#login-submit');
      await page.waitForSelector('#panel-view:not([hidden])');
      await page.waitForSelector('#rows tr');
      await page.click('#rows button');
      low = (await contrastReport(page)).filter((r) => r.ratio < 4.5);
      assert.deepEqual(low, [], `contraste insuficiente en /admin (${scheme}, panel)`);

      // De vuelta en la portada el acceso lleva al panel
      await page.goto(srv.base);
      await page.waitForSelector('#admin-link:not([hidden])');
      assert.equal((await page.textContent('#admin-link')).trim(), 'Panel de administración');
      await page.close();
    }
  } finally { await browser.close(); srv.child.kill(); }
});

/* ------------------------- cuentas, segundo factor y auditoría JS permanente ------------------------- */

test('teléfonos: se normalizan a E.164 y solo se aceptan celulares chilenos con +56 9', () => {
  const { normalizePhone, maskPhone } = require('../src/accounts');
  assert.equal(normalizePhone('+56 9 1234 5678'), '+56912345678');
  assert.equal(normalizePhone('9 8765 4321'), '+56987654321');
  assert.equal(normalizePhone('56987654321'), '+56987654321');
  assert.equal(normalizePhone('0056 9 8765 4321'), '+56987654321');
  assert.equal(normalizePhone('+1 (415) 555-2671'), '+14155552671');
  for (const bad of ['', 'abc', '12345', '+56 2 2345 6789', '+56 9 123', '812345678', null, 5, '+0123456789']) assert.equal(normalizePhone(bad), null, String(bad));
  assert.ok(!maskPhone('+56987654321').includes('8765'), 'el teléfono se muestra enmascarado');
});

test('códigos MFA: vencen, limitan intentos, se usan una vez y se pueden reenviar con espera', () => {
  const { Challenges, TTL_MS, MAX_ATTEMPTS } = require('../src/mfa');
  const t0 = 1_000_000;
  const c = new Challenges();

  let ch = c.create({ userId: 'u1', purpose: 'login' }, t0);
  assert.match(ch.code, /^\d{6}$/);
  assert.deepEqual(c.verify(ch.id, ch.code, t0 + 1000), { userId: 'u1', purpose: 'login' });
  assert.equal(c.verify(ch.id, ch.code, t0 + 2000).error, 'expired', 'un código solo sirve una vez');

  ch = c.create({ userId: 'u1', purpose: 'login' }, t0);
  assert.equal(c.verify(ch.id, ch.code, t0 + TTL_MS + 1).error, 'expired');

  ch = c.create({ userId: 'u1', purpose: 'register' }, t0);
  const wrong = ch.code === '000000' ? '111111' : '000000';
  for (let i = 1; i < MAX_ATTEMPTS; i += 1) assert.equal(c.verify(ch.id, wrong, t0 + i).error, 'wrong');
  assert.equal(c.verify(ch.id, wrong, t0 + 10).error, 'locked');
  assert.equal(c.verify(ch.id, ch.code, t0 + 11).error, 'expired', 'tras el bloqueo ni el código correcto sirve');

  ch = c.create({ userId: 'u2', purpose: 'login' }, t0);
  assert.equal(c.resend(ch.id, t0 + 5000).error, 'wait');
  const again = c.resend(ch.id, t0 + 61000);
  assert.match(again.code, /^\d{6}$/);
  assert.equal(c.verify(ch.id, again.code, t0 + 62000).userId, 'u2');
});

test('API de cuentas: registro con SMS, ingreso con segundo factor, detalle solo para registrados y aislamiento admin/usuario', async () => {
  const { hashPassword } = require('../src/admin');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-'));
  const srv = await startServer({
    AUDIT_ALLOW_PRIVATE: '1', AUDIT_COOLDOWN_HOURS: '5', AUDIT_RATE_PER_MIN: '1000', RENDER_JS: 'off', SMS_PROVIDER: 'console',
    DATA_DIR: dataDir, ADMIN_USER: 'jefe', ADMIN_PASSWORD_HASH: hashPassword('contraseña-segura-1'),
  });
  const api = async (route, body, token) => {
    const res = await fetch(`${srv.base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const lastCode = () => { const all = [...srv.logs().matchAll(/Código de verificación: (\d{6})/g)]; return all.length ? all[all.length - 1][1] : null; };
  const ana = { name: 'Ana Pérez', email: 'Ana.API@correo.cl', phone: '+56 9 1111 2222', password: 'clave-muy-segura-2026', consent: true };

  try {
    // Validaciones del registro
    assert.equal((await api('/api/auth/register', { ...ana, phone: '12345' })).status, 400);
    assert.equal((await api('/api/auth/register', { ...ana, phone: '+56 2 2345 6789' })).status, 400, 'teléfono fijo');
    assert.equal((await api('/api/auth/register', { ...ana, password: 'corta1' })).status, 400);
    assert.equal((await api('/api/auth/register', { ...ana, password: 'sololetrasperolargas' })).status, 400);
    assert.equal((await api('/api/auth/register', { ...ana, consent: false })).status, 400);
    assert.equal(lastCode(), null, 'una solicitud inválida no envía SMS');

    // Registro: no hay sesión hasta verificar el teléfono
    const reg = await api('/api/auth/register', ana);
    assert.equal(reg.status, 200);
    assert.equal(reg.body.token, undefined);
    assert.ok(reg.body.challengeId && reg.body.phoneHint && !reg.body.phoneHint.includes('1111'));
    const code1 = await (async () => { await waitFor(() => lastCode()); return lastCode(); })();
    const bad = code1 === '000000' ? '111111' : '000000';
    assert.equal((await api('/api/auth/verify', { challengeId: reg.body.challengeId, code: bad })).status, 400);
    assert.equal((await api('/api/auth/resend', { challengeId: reg.body.challengeId })).status, 429, 'el reenvío exige esperar');
    const ver = await api('/api/auth/verify', { challengeId: reg.body.challengeId, code: code1 });
    assert.equal(ver.status, 200);
    assert.equal(ver.body.role, 'user');
    const userToken = ver.body.token;
    assert.equal((await api('/api/auth/verify', { challengeId: reg.body.challengeId, code: code1 })).status, 400, 'el desafío se consume');

    const me = await fetch(`${srv.base}/api/auth/me`, { headers: { Authorization: `Bearer ${userToken}` } });
    assert.equal((await me.json()).email, 'ana.api@correo.cl');
    assert.equal((await fetch(`${srv.base}/api/auth/me`)).status, 401);

    // Cuenta duplicada
    assert.equal((await api('/api/auth/register', ana)).status, 409);

    // Detalle: visitantes sin él, registrados con él
    const site = { url: bad_site_url() };
    const anon = await api('/api/audit', { ...site, name: 'Visita', email: 'v@correo.cl', consent: true });
    assert.equal(anon.body.locked, true);
    assert.ok(typeof anon.body.score === 'number', 'el porcentaje sí es público');
    assert.ok(anon.body.categories.every((c) => c.items === undefined && c.locked));
    assert.equal((await api('/api/audit/report', site)).status, 401, 'el detalle exige sesión');

    const full = await api('/api/audit', site, userToken); // sin nombre ni correo: salen de la cuenta
    assert.equal(full.status, 200);
    assert.ok(full.body.locked === undefined && full.body.categories.every((c) => Array.isArray(c.items) && c.items.length > 0));
    const again = await api('/api/audit/report', site, userToken);
    assert.equal(again.status, 200);
    assert.equal(again.body.score, anon.body.score);
    assert.ok(again.body.categories[0].items.length > 0);

    // El token de usuario nunca abre el panel de administración
    const adminCall = await fetch(`${srv.base}/api/admin/sites`, { headers: { Authorization: `Bearer ${userToken}` } });
    assert.equal(adminCall.status, 401);

    // Ingreso de usuario: contraseña + SMS
    assert.equal((await api('/api/auth/login', { identifier: 'ana.api@correo.cl', password: 'incorrecta-123456' })).status, 401);
    assert.equal((await api('/api/auth/login', { identifier: 'nadie@correo.cl', password: 'incorrecta-123456' })).status, 401);
    const login = await api('/api/auth/login', { identifier: 'ANA.api@correo.cl', password: ana.password });
    assert.equal(login.status, 200);
    assert.equal(login.body.token, undefined, 'la contraseña sola no basta');
    assert.equal(login.body.purpose, 'login');
    const code2 = lastCode();
    assert.equal((await api('/api/auth/verify', { challengeId: login.body.challengeId, code: code2 })).body.role, 'user');

    // Administrador: mismo formulario, sin SMS, y su token sí abre el panel
    const adm = await api('/api/auth/login', { identifier: 'jefe', password: 'contraseña-segura-1' });
    assert.equal(adm.body.role, 'admin');
    const sites = await fetch(`${srv.base}/api/admin/sites`, { headers: { Authorization: `Bearer ${adm.body.token}` } });
    assert.equal(sites.status, 200);

    // Cerrar sesión invalida el token
    await api('/api/auth/logout', {}, userToken);
    assert.equal((await fetch(`${srv.base}/api/auth/me`, { headers: { Authorization: `Bearer ${userToken}` } })).status, 401);

    // Supresión: borrar por correo elimina también la cuenta
    const del = await api('/api/admin/consultas/delete', { email: 'ana.api@correo.cl' }, adm.body.token);
    assert.equal(del.body.accountRemoved, 1);
    assert.equal((await api('/api/auth/login', { identifier: 'ana.api@correo.cl', password: ana.password })).status, 401);

    // Datos en reposo cifrados y sin datos personales en los logs
    const raw = fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8');
    assert.ok(raw.includes('"enc"') && !/ana\.api|1111|Pérez/i.test(raw), 'users.json debe estar cifrado');
    assert.ok(!/ana\.api|1111 2222|56911112222|clave-muy-segura|Pérez/i.test(srv.logs()), 'los logs no deben incluir correo, teléfono ni contraseña');
  } finally { srv.child.kill(); }

  function bad_site_url() { return bad.url; }
});

test('API de cuentas: límite de SMS por teléfono y bloqueo tras fallar el código', async () => {
  const srv = await startServer({ AUDIT_ALLOW_PRIVATE: '1', AUDIT_RATE_PER_MIN: '1000', RENDER_JS: 'off', SMS_PROVIDER: 'console', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'sms-limit-')) });
  const api = async (route, body) => {
    const res = await fetch(`${srv.base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  try {
    const base = { name: 'Luis Soto', phone: '+56 9 3333 4444', password: 'clave-muy-segura-2026', consent: true };
    let challenge = null;
    for (let i = 0; i < 4; i += 1) {
      const r = await api('/api/auth/register', { ...base, email: `luis${i}@correo.cl` });
      assert.equal(r.status, 200, `envío ${i + 1}`);
      challenge = r.body;
    }
    assert.equal((await api('/api/auth/register', { ...base, email: 'luis9@correo.cl' })).status, 429, 'el mismo teléfono no puede recibir SMS sin límite');

    const bad = '000000';
    let last = null;
    for (let i = 0; i < 6; i += 1) last = await api('/api/auth/verify', { challengeId: challenge.challengeId, code: bad });
    assert.ok([400, 429].includes(last.status));
    assert.equal((await api('/api/auth/verify', { challengeId: challenge.challengeId, code: bad })).status, 400, 'el desafío bloqueado ya no existe');
  } finally { srv.child.kill(); }
});

test('auditoría de JavaScript permanente: modo "always" revisa toda página con el navegador real', { skip: !playwright && 'Playwright no instalado' }, async () => {
  const config = require('../src/config');
  const previous = config.renderMode;
  config.renderMode = 'always';
  try {
    const result = await runAudit(good.url, { registry: new Registry(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'always-')), 'registry.json'), { cooldownMs: 0, retentionMs: 1e12 }) });
    assert.equal(result.rendered, true, 'una página normal también se renderiza');
    assert.ok(result.notes.some((n) => /navegador real/.test(n)));
    assert.equal(typeof result.score, 'number');

    config.renderMode = 'auto';
    const plain = await runAudit(good.url, { registry: new Registry(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'auto-')), 'registry.json'), { cooldownMs: 0, retentionMs: 1e12 }) });
    assert.equal(plain.rendered, false, 'en modo auto una página normal no necesita navegador');
  } finally {
    config.renderMode = previous;
    await render.closeBrowser();
  }
});

test('auditoría de JavaScript permanente: el navegador queda listo solo y se recupera si se cierra', { skip: !playwright && 'Playwright no instalado' }, async () => {
  const config = require('../src/config');
  const previous = config.renderMode;
  config.renderMode = 'always';
  try {
    assert.equal(await render.ensureBrowser(), 'ready');
    assert.equal(render.renderState(), 'ready');
    await render.closeBrowser(); // simula que Chromium se cerró
    assert.equal(await render.ensureBrowser(), 'ready', 'vuelve a abrirlo');
    const page = await render.renderPage(new URL(good.url));
    assert.ok(page && page.status === 200 && /<html/i.test(page.html));

    config.renderMode = 'off';
    assert.equal(await render.ensureBrowser(), 'unavailable', 'en modo off no se prepara nada');
  } finally {
    config.renderMode = previous;
    await render.closeBrowser();
  }
});

const COMPANY = { rut: '76.086.428-5', name: 'Empresa Demo SpA', contactName: 'Ana Pérez', contactEmail: 'contacto@empresa.cl', contactPhone: '+56 9 3333 4444', consent: true };

test('informe por correo: solo a la cuenta registrada, con PDF adjunto, límite de envíos y fallo controlado', async () => {
  const { hashPassword } = require('../src/admin');
  const { buildMessage } = require('../src/mailer');

  // Cabeceras: saltos de línea inyectados no crean cabeceras nuevas
  const msg = buildMessage({ from: 'Auditor <a@correo.cl>', to: 'b@correo.cl', subject: 'Hola\r\nBcc: x@mal.cl', text: 'x', attachments: [] });
  assert.ok(!/^Bcc:/m.test(msg), 'no se puede inyectar una cabecera');
  assert.throws(() => buildMessage({ from: 'a@correo.cl', to: 'b@correo.cl\r\nBcc: x@mal.cl', subject: 's', text: 'x' }));

  // SMTP falso en memoria (sin cifrado, solo hacia localhost)
  const received = [];
  const smtp = require('node:net').createServer((sock) => {
    const session = { cmds: [], data: '' };
    let inData = false;
    let buf = '';
    sock.on('error', () => {}); // el cliente cierra el socket justo tras QUIT
    sock.write('220 fake ESMTP\r\n');
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') { inData = false; received.push(session); sock.write('250 ok\r\n'); } else session.data += `${line}\r\n`;
        } else {
          session.cmds.push(line);
          if (/^EHLO/.test(line)) sock.write('250-fake\r\n250 AUTH PLAIN\r\n');
          else if (/^AUTH PLAIN/.test(line)) sock.write('235 ok\r\n');
          else if (/^DATA/.test(line)) { inData = true; sock.write('354 go\r\n'); }
          else if (/^QUIT/.test(line)) sock.end('221 bye\r\n');
          else sock.write('250 ok\r\n');
        }
      }
    });
  });
  await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-'));
  const srv = await startServer({
    AUDIT_ALLOW_PRIVATE: '1', AUDIT_COOLDOWN_HOURS: '5', AUDIT_RATE_PER_MIN: '1000', RENDER_JS: 'off', SMS_PROVIDER: 'console',
    MAIL_PROVIDER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_SECURITY: 'none',
    SMTP_USER: 'auditor@correo.cl', SMTP_PASS: 'clave de aplicacion', SMTP_FROM: 'Auditor <auditor@correo.cl>',
    DATA_DIR: dataDir, ADMIN_USER: 'jefe', ADMIN_PASSWORD_HASH: hashPassword('contraseña-segura-1'),
  });
  const api = async (route, body, token) => {
    const res = await fetch(`${srv.base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const lastCode = () => { const all = [...srv.logs().matchAll(/Código de verificación: (\d{6})/g)]; return all.length ? all[all.length - 1][1] : null; };

  try {
    const site = { url: bad.url };
    assert.equal((await api('/api/audit/email', site)).status, 401, 'sin sesión no se envía nada');

    const reg = await api('/api/auth/register', { name: 'Ana Pérez', email: 'ana.mail@correo.cl', phone: '+56 9 3333 4444', password: 'clave-muy-segura-2026', consent: true });
    await waitFor(() => lastCode());
    const token = (await api('/api/auth/verify', { challengeId: reg.body.challengeId, code: lastCode() })).body.token;

    const blocked = await api('/api/audit/email', site, token);
    assert.equal(blocked.status, 403, 'sin datos de empresa la cuenta no recibe el informe por correo');
    assert.equal(blocked.body.code, 'NEEDS_COMPANY');
    assert.equal((await api('/api/auth/company', COMPANY, token)).status, 200);

    assert.equal((await api('/api/audit/email', site, token)).status, 404, 'primero hay que auditar el sitio');
    assert.equal((await api('/api/audit', site, token)).status, 200);

    const adminLogin = await api('/api/auth/login', { identifier: 'jefe', password: 'contraseña-segura-1' });
    assert.equal((await api('/api/audit/email', site, adminLogin.body.token)).status, 403, 'el administrador no tiene correo de cuenta');

    // El destinatario es siempre el correo de la cuenta, aunque el cliente mande otro
    const sent = await api('/api/audit/email', { ...site, to: 'otro@mal.cl', email: 'otro@mal.cl' }, token);
    assert.equal(sent.status, 200);
    assert.equal(received.length, 1);
    const mail = received[0];
    assert.ok(mail.cmds.some((c) => c === 'RCPT TO:<ana.mail@correo.cl>'));
    assert.ok(!mail.cmds.some((c) => /mal\.cl/.test(c)));
    assert.ok(mail.cmds.includes('MAIL FROM:<auditor@correo.cl>'));
    assert.ok(mail.cmds.includes(`AUTH PLAIN ${Buffer.from('\0auditor@correo.cl\0clavedeaplicacion').toString('base64')}`), 'los espacios de la contraseña de aplicación se ignoran');
    assert.ok(!/otro@mal\.cl/.test(mail.data));
    const b64 = mail.data.split(/filename="[^"]+"\r\n\r\n/)[1].split('\r\n--')[0].replace(/\r\n/g, '');
    assert.equal(Buffer.from(b64, 'base64').subarray(0, 5).toString(), '%PDF-', 'el adjunto es un PDF');
    assert.ok(!/ana\.mail@correo\.cl|clave-de-aplicacion/.test(srv.logs()), 'los logs no guardan correo ni clave');

    // Espera entre envíos
    assert.equal((await api('/api/audit/email', site, token)).status, 429);

  } finally { srv.child.kill(); smtp.close(); }
});

test('informe por correo: si el servidor de correo no responde, el usuario recibe un error claro y se conserva el cupo', async () => {
  const closed = await new Promise((r) => { const s = require('node:net').createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const srv = await startServer({
    AUDIT_ALLOW_PRIVATE: '1', AUDIT_RATE_PER_MIN: '1000', RENDER_JS: 'off', SMS_PROVIDER: 'console',
    MAIL_PROVIDER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(closed), SMTP_SECURITY: 'none', SMTP_USER: 'a@correo.cl', SMTP_PASS: 'x',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'mail-fail-')),
  });
  const api = async (route, body, token) => {
    const res = await fetch(`${srv.base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const lastCode = () => { const all = [...srv.logs().matchAll(/Código de verificación: (\d{6})/g)]; return all.length ? all[all.length - 1][1] : null; };
  try {
    const reg = await api('/api/auth/register', { name: 'Eva Ruiz', email: 'eva.mail@correo.cl', phone: '+56 9 5555 6666', password: 'clave-muy-segura-2026', consent: true });
    await waitFor(() => lastCode());
    const token = (await api('/api/auth/verify', { challengeId: reg.body.challengeId, code: lastCode() })).body.token;
    assert.equal((await api('/api/auth/company', COMPANY, token)).status, 200);
    await api('/api/audit', { url: bad.url }, token);
    const first = await api('/api/audit/email', { url: bad.url }, token);
    assert.equal(first.status, 502);
    assert.match(first.body.error, /No pudimos enviar el correo/);
    assert.ok(!/ECONNREFUSED|127\.0\.0\.1/.test(JSON.stringify(first.body)), 'no se filtran detalles técnicos');
    assert.equal((await api('/api/audit/email', { url: bad.url }, token)).status, 502, 'un fallo no activa la espera entre envíos');
  } finally { srv.child.kill(); }
});

test('aviso de cookies (Playwright): aparece la primera vez, recuerda la elección y se puede cambiar desde el pie', { skip: !playwright && 'Playwright no instalado' }, async () => {
  const srv = await startServer({ AUDIT_ALLOW_PRIVATE: '1', RENDER_JS: 'off', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'consent-')) });
  const browser = await playwright.chromium.launch();
  try {
    const errors = [];
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    const page = await context.newPage();
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

    await page.goto(srv.base);
    await page.waitForSelector('#cookie-banner:not([hidden])');
    assert.equal(await page.getAttribute('#cookie-banner', 'role'), 'region');
    const a = await page.locator('#cookie-accept').boundingBox();
    const b = await page.locator('#cookie-essential').boundingBox();
    assert.ok(Math.abs(a.height - b.height) < 2, 'las dos opciones tienen el mismo peso visual');
    assert.equal(await page.evaluate(() => document.cookie), '', 'el sitio no crea cookies');

    await page.click('#cookie-accept');
    assert.equal(await page.isVisible('#cookie-banner'), false);
    assert.equal(await page.evaluate(() => window.Consent.choice()), 'all');
    await page.reload();
    await page.waitForLoadState('load');
    assert.equal(await page.locator('#cookie-banner').count(), 0, 'no vuelve a aparecer tras elegir');

    // Cambiar la elección desde el pie de página
    await page.click('[data-consent-open]');
    await page.waitForSelector('#cookie-banner:not([hidden])');
    await page.click('#cookie-essential');
    assert.equal(await page.evaluate(() => window.Consent.choice()), 'essential');
    assert.equal(await page.evaluate(() => window.Consent.allowsOptional()), false);

    // Disponible también en la política y en el panel; sin desborde horizontal en móvil
    for (const route of ['/privacidad', '/admin']) {
      const p2 = await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage();
      await p2.goto(`${srv.base}${route}`);
      await p2.waitForSelector('#cookie-banner:not([hidden])');
      assert.ok(await p2.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `sin scroll horizontal en ${route}`);
      assert.equal(await p2.locator('[data-consent-open]').count(), 1);
    }
    const policy = await (await fetch(`${srv.base}/privacidad`)).text();
    assert.match(policy, /Cookies y almacenamiento del navegador/);
    assert.match(policy, /número de celular/);
    assert.deepEqual(errors, [], 'sin errores de consola (CSP estricta)');
  } finally { await browser.close(); srv.child.kill(); }
});

/* ------------------------- gráfico, cookies, recuperación de contraseña, niveles, empresa y contacto ------------------------- */

const { normalizeRut, rutDv } = require('../src/company');

/** Servidor de pruebas con cuentas por SMS en consola y un administrador; devuelve ayudantes para llamar a la API. */
async function accountsServer(extraEnv = {}) {
  const { hashPassword } = require('../src/admin');
  const srv = await startServer({
    AUDIT_ALLOW_PRIVATE: '1', AUDIT_COOLDOWN_HOURS: '0', AUDIT_RATE_PER_MIN: '1000', RENDER_JS: 'off', SMS_PROVIDER: 'console',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'tiers-')), ADMIN_USER: 'jefe', ADMIN_PASSWORD_HASH: hashPassword('contraseña-segura-1'),
    ...extraEnv,
  });
  const api = async (route, body, token) => {
    const res = await fetch(`${srv.base}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const codes = () => [...srv.logs().matchAll(/Código de verificación: (\d{6})/g)].map((m) => m[1]);
  const lastCode = () => codes().pop() || null;
  /** Registra y verifica una cuenta; devuelve su token. */
  const signUp = async (user) => {
    const before = codes().length;
    const reg = await api('/api/auth/register', { password: 'clave-muy-segura-2026', consent: true, ...user });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    await waitFor(() => codes().length > before);
    return (await api('/api/auth/verify', { challengeId: reg.body.challengeId, code: lastCode() })).body.token;
  };
  const adminToken = async () => (await api('/api/auth/login', { identifier: 'jefe', password: 'contraseña-segura-1' })).body.token;
  return { srv, api, codes, lastCode, signUp, adminToken };
}

test('RUT: se valida con su dígito verificador y se normaliza', () => {
  assert.equal(rutDv('76086428'), '5');
  assert.equal(normalizeRut('76086428-5'), '76.086.428-5');
  assert.equal(normalizeRut('760864285'), '76.086.428-5');
  assert.equal(normalizeRut('12.345.678-5'), '12.345.678-5');
  assert.equal(normalizeRut('76.086.428-4'), null, 'dígito verificador incorrecto');
  assert.equal(normalizeRut('abc'), null);
  assert.equal(normalizeRut(null), null);
  assert.equal(normalizeRut('1-9'), null, 'demasiado corto');
});

test('cookies: el aviso y el seguimiento se detectan también con lo que observa el navegador', () => {
  const base = extractSignals('<html><body><h1>Hola</h1><p>Nada más que contenido.</p></body></html>', 'https://sitio.cl/');
  // Sin navegador no se ve nada; con el aviso visible leído de la página sí
  assert.equal(detectConsentManager(base).present, false);
  const live = { banner: { found: true, text: 'Usamos cookies para analizar el tráfico. Aceptar todas Rechazar' }, requests: [], cookies: [] };
  const cmp = detectConsentManager(base, live);
  assert.equal(cmp.present, true);
  // Textos de avisos comunes que antes no se reconocían
  ['Aceptar todo', 'Este sitio web utiliza cookies propias y de terceros', 'Rechazar todas', 'Configuración de cookies', 'Aviso de cookies']
    .forEach((t) => assert.equal(detectConsentManager(extractSignals(`<html><body><div><p>${t}</p></div><p>${'contenido '.repeat(40)}</p></body></html>`, 'https://sitio.cl/')).present, true, t));
  assert.equal(detectConsentManager(extractSignals('<html><body><footer><a href="/cookies">Política de cookies</a></footer></body></html>', 'https://sitio.cl/')).present, false, 'un enlace en el pie no es un aviso');

  // Seguimiento activo: pedidos de red y cookies que dejan las herramientas
  const requests = ['https://www.googletagmanager.com/gtag/js?id=G-1', 'https://connect.facebook.net/en_US/fbevents.js'];
  const names = detectTrackers(base, { requests, cookies: [] }).map((t) => t.name);
  assert.ok(names.includes('Google Analytics') && names.includes('Meta Pixel (Facebook)'));
  const fromCookies = detectTrackers(base, { requests: [], cookies: [{ name: '_ga' }, { name: '_fbp' }, { name: 'sesion' }] });
  assert.deepEqual(fromCookies.map((t) => t.name).sort(), ['Google Analytics', 'Meta Pixel (Facebook)']);
  assert.ok(fromCookies.every((t) => t.blocked === false), 'si existen antes del permiso, están activas');

  // Las cookies que ve el navegador cuentan como cookies del sitio
  const ctx = {
    isHttps: true, tlsInvalid: false, headers: {}, setCookies: [], signals: base, trackers: detectTrackers(base, { requests, cookies: [{ name: '_ga' }] }),
    cmp, live: { cookies: [{ name: '_ga', httpOnly: false, secure: true }, { name: 'sid', httpOnly: true, secure: true }], requests, banner: live.banner },
    policy: { links: [], fetched: [] }, httpRedirect: 'ok',
  };
  const by = Object.fromEntries(runChecks(ctx).map((c) => [c.id, c]));
  assert.equal(by.cmp_present.status, 'ok');
  assert.equal(by.reject_easy.status, 'ok', 'el aviso visible ofrece rechazar');
  assert.notEqual(by.trackers_before.status, 'ok', 'hay herramientas activas antes del permiso');
  assert.notEqual(by.cookie_policy.status, 'na', 'hay cookies, así que se evalúa su información');
  assert.equal(by.cookie_flags.credit, 1, 'solo se juzgan las cookies que pudo fijar el servidor (HttpOnly)');
});

test('cookies (navegador real): detecta un aviso que aparece tarde y las cookies creadas por scripts', { skip: renderSkip }, async () => {
  const late = await startSite((req, res) => html(res, `<!doctype html><html lang="es"><head><title>Tarde</title></head><body>
    <h1>Tienda</h1><p>${'Vendemos cosas útiles. '.repeat(20)}</p>
    <script>
      document.cookie = '_ga=GA1.1.123; path=/';
      setTimeout(function () {
        var d = document.createElement('div');
        d.id = 'cmp-box'; d.style.cssText = 'position:fixed;bottom:0;left:0;right:0;background:#fff;padding:20px';
        d.innerHTML = '<p>Usamos cookies para analizar el tráfico.</p><button>Aceptar todas</button><button>Rechazar</button>';
        document.body.appendChild(d);
      }, 700);
    </script></body></html>`));
  const config = require('../src/config');
  const previous = config.renderMode;
  config.renderMode = 'always';
  try {
    const page = await render.renderPage(new URL(late.url));
    assert.ok(page.cookies.some((c) => c.name === '_ga'), 've la cookie que creó el script');
    assert.ok(!('value' in page.cookies[0]), 'nunca se conserva el valor de las cookies');
    assert.equal(page.banner.found, true, 'espera y encuentra el aviso que apareció después de cargar');
    assert.match(page.banner.text, /Rechazar/);
    const r = await runAudit(late.url, { registry: tmpRegistry(0) });
    const by = Object.fromEntries(r.categories.flatMap((c) => c.items).map((i) => [i.id, i]));
    assert.equal(by.cmp_present.status, 'ok', by.cmp_present.detail);
    assert.equal(by.reject_easy.status, 'ok', by.reject_easy.detail);
    assert.notEqual(by.trackers_before.status, 'ok', 'la cookie _ga existe antes de aceptar nada');
  } finally {
    config.renderMode = previous;
    await render.closeBrowser();
    late.server.close();
  }
});

test('recuperar contraseña: código por SMS, misma respuesta exista o no la cuenta, un solo uso y cierra sesiones', async () => {
  const t = await accountsServer();
  try {
    const email = 'laura.rec@correo.cl';
    const token = await t.signUp({ name: 'Laura Rec', email, phone: '+56 9 7000 1111' });
    assert.equal((await t.api('/api/auth/me', undefined, token)).status, 200);
    const sent = t.codes().length;

    // Cuenta inexistente: misma forma de respuesta y ningún SMS
    const ghost = await t.api('/api/auth/forgot', { identifier: 'nadie@correo.cl' });
    assert.equal(ghost.status, 200);
    assert.ok(ghost.body.challengeId);
    assert.equal(ghost.body.phoneHint, 'tu celular registrado');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(t.codes().length, sent, 'no se envía ningún SMS a una cuenta que no existe');
    assert.equal((await t.api('/api/auth/reset', { challengeId: ghost.body.challengeId, code: '123456', password: 'nueva-clave-2026x' })).status, 400);
    assert.equal((await t.api('/api/auth/forgot', { identifier: 'no-es-correo' })).status, 400);

    // Cuenta real
    const real = await t.api('/api/auth/forgot', { identifier: ` ${email.toUpperCase()} ` });
    assert.equal(real.status, 200);
    assert.equal(real.body.phoneHint, ghost.body.phoneHint, 'la respuesta no revela si la cuenta existe ni el celular');
    await waitFor(() => t.codes().length > sent);
    const code = t.lastCode();
    const wrong = code === '000000' ? '111111' : '000000';

    assert.equal((await t.api('/api/auth/reset', { challengeId: real.body.challengeId, code, password: 'corta1' })).status, 400, 'contraseña débil');
    assert.equal((await t.api('/api/auth/reset', { challengeId: real.body.challengeId, code: wrong, password: 'nueva-clave-2026x' })).status, 400, 'código incorrecto');
    // El código de recuperación no sirve para iniciar sesión
    const asLogin = await t.api('/api/auth/verify', { challengeId: real.body.challengeId, code });
    assert.equal(asLogin.status, 400);
    assert.equal(asLogin.body.token, undefined);

    const done = await t.api('/api/auth/reset', { challengeId: real.body.challengeId, code, password: 'nueva-clave-2026x' });
    assert.equal(done.status, 200);
    assert.equal((await t.api('/api/auth/reset', { challengeId: real.body.challengeId, code, password: 'otra-clave-2026xy' })).status, 400, 'el código se usa una sola vez');

    assert.equal((await t.api('/api/auth/me', undefined, token)).status, 401, 'las sesiones abiertas se cierran');
    assert.equal((await t.api('/api/auth/login', { identifier: email, password: 'clave-muy-segura-2026' })).status, 401, 'la contraseña anterior ya no sirve');
    const login = await t.api('/api/auth/login', { identifier: email, password: 'nueva-clave-2026x' });
    assert.equal(login.status, 200);
    assert.equal(login.body.purpose, 'login', 'la contraseña nueva sigue exigiendo el SMS');
    assert.ok(!/nueva-clave|laura\.rec|7000 1111|70001111/i.test(t.srv.logs()), 'los logs no guardan datos personales ni contraseñas');
  } finally { t.srv.child.kill(); }
});

test('niveles de acceso: la cuenta básica no ve explicaciones ni informe hasta completar la empresa', async () => {
  const t = await accountsServer();
  try {
    const site = { url: bad.url };
    const token = await t.signUp({ name: 'Beto Básico', email: 'beto@correo.cl', phone: '+56 9 7000 2222' });

    const basic = await t.api('/api/audit', site, token);
    assert.equal(basic.status, 200);
    assert.equal(basic.body.tier, 'basic');
    const items = basic.body.categories.flatMap((c) => c.items);
    assert.ok(items.length > 10 && items.every((i) => i.detail === '' && i.detailLocked && i.title && i.status), 'criterios y estado, sin explicaciones');
    assert.equal((await t.api('/api/audit/report', site, token)).body.tier, 'basic');
    assert.equal((await t.api('/api/audit/email', site, token)).body.code, 'NEEDS_COMPANY');
    assert.equal((await t.api('/api/auth/me', undefined, token)).body.hasCompany, false);

    // Empresa: validaciones
    const company = { rut: '76.086.428-5', name: 'Beto SpA', contactName: 'Beto Díaz', contactEmail: 'contacto@beto.cl', contactPhone: '+56 2 2345 6789', consent: true };
    assert.equal((await t.api('/api/auth/company', company)).status, 401, 'sin sesión no se guarda');
    assert.equal((await t.api('/api/auth/company', company, await t.adminToken())).status, 401, 'el administrador no tiene empresa');
    assert.equal((await t.api('/api/auth/company', { ...company, rut: '76.086.428-4' }, token)).body.code, 'BAD_RUT');
    assert.equal((await t.api('/api/auth/company', { ...company, name: '<b>' }, token)).status, 400);
    assert.equal((await t.api('/api/auth/company', { ...company, contactEmail: 'x' }, token)).status, 400);
    assert.equal((await t.api('/api/auth/company', { ...company, contactPhone: '123' }, token)).status, 400);
    assert.equal((await t.api('/api/auth/company', { ...company, consent: false }, token)).body.code, 'NO_CONSENT');
    assert.equal((await t.api('/api/auth/company', undefined, token)).status, 200, 'GET devuelve lo guardado');
    assert.equal((await t.api('/api/auth/company', undefined, token)).body.company, null);

    const saved = await t.api('/api/auth/company', { ...company, rut: '760864285' }, token);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.company.rut, '76.086.428-5', 'el RUT queda normalizado');
    assert.equal(saved.body.company.contactPhone, '+56223456789', 'se acepta teléfono fijo de empresa');
    assert.equal((await t.api('/api/auth/company', undefined, token)).body.company.name, 'Beto SpA');
    assert.equal((await t.api('/api/auth/me', undefined, token)).body.hasCompany, true);

    const full = await t.api('/api/audit', site, token);
    assert.equal(full.body.tier, 'full');
    assert.ok(full.body.categories.flatMap((c) => c.items).every((i) => i.detail && !i.detailLocked), 'con empresa se ve todo');
    assert.equal((await t.api('/api/audit/report', site, token)).body.tier, 'full');
    assert.equal((await t.api('/api/audit/email', site, token)).status, 200, 'ya puede pedir el correo (simulado sin SMTP)');

    // Administrador: siempre completo. Visitante: solo el porcentaje
    assert.equal((await t.api('/api/audit', { ...site, name: 'Jefe', email: 'jefe@correo.cl', consent: true }, await t.adminToken())).body.tier, 'full');
    const visitor = await t.api('/api/audit', { ...site, name: 'Visita', email: 'v@correo.cl', consent: true });
    assert.equal(visitor.body.tier, 'locked');

    // Los datos de la empresa se borran junto con la cuenta
    const del = await t.api('/api/admin/consultas/delete', { email: 'beto@correo.cl' }, await t.adminToken());
    assert.equal(del.body.accountRemoved, 1);
    assert.equal((await t.api('/api/auth/me', undefined, token)).status, 401);
  } finally { t.srv.child.kill(); }
});

test('tope diario de revisiones: más bajo sin cuenta, más alto con cuenta y sin tope para el administrador', async () => {
  const t = await accountsServer({ AUDIT_VISITOR_DAILY: '2', AUDIT_USER_DAILY: '3' });
  try {
    const visit = () => t.api('/api/audit', { url: bad.url, name: 'Visita', email: 'v@correo.cl', consent: true });
    assert.equal((await visit()).status, 200);
    assert.equal((await visit()).status, 200);
    const over = await visit();
    assert.equal(over.status, 429);
    assert.equal(over.body.code, 'DAILY_LIMIT');
    assert.match(over.body.error, /Crea una cuenta/);

    const token = await t.signUp({ name: 'Uri Usuario', email: 'uri@correo.cl', phone: '+56 9 7000 3333' });
    for (let i = 0; i < 3; i += 1) assert.equal((await t.api('/api/audit', { url: bad.url }, token)).status, 200);
    assert.equal((await t.api('/api/audit', { url: bad.url }, token)).status, 429, 'la cuenta también tiene tope');

    const admin = await t.adminToken();
    for (let i = 0; i < 5; i += 1) assert.equal((await t.api('/api/audit', { url: bad.url, name: 'Jefe', email: 'jefe@correo.cl', consent: true }, admin)).status, 200);
    // Una solicitud inválida no gasta el cupo
    assert.equal((await t.api('/api/audit', { url: bad.url, name: 'x', email: 'malo', consent: true })).status, 400, 'se valida antes de contar');
    assert.equal((await visit()).status, 429, 'y el visitante sigue con el cupo agotado');
  } finally { t.srv.child.kill(); }
});

test('solicitud de contacto: llega al administrador con teléfono y empresa, se gestiona y se borra con los datos de la persona', async () => {
  const t = await accountsServer();
  try {
    const site = { url: bad.url };
    // Sin revisión previa, sin consentimiento o con datos inválidos no se registra nada
    assert.equal((await t.api('/api/audit/contact', { ...site, name: 'Vera Visita', email: 'vera@correo.cl', consent: true, contactConsent: true })).status, 404);
    await t.api('/api/audit', { ...site, name: 'Vera Visita', email: 'vera@correo.cl', consent: true });
    assert.equal((await t.api('/api/audit/contact', { ...site, name: 'Vera Visita', email: 'vera@correo.cl', consent: true })).status, 400, 'falta aceptar el contacto');
    assert.equal((await t.api('/api/audit/contact', { ...site, name: 'Vera Visita', email: 'vera@correo.cl', consent: true, contactConsent: true, phone: '12' })).status, 400);
    assert.equal((await t.api('/api/audit/contact', { ...site, name: '', email: 'vera@correo.cl', consent: true, contactConsent: true })).status, 400);

    const ok = await t.api('/api/audit/contact', { ...site, name: 'Vera Visita', email: 'Vera@correo.cl', consent: true, contactConsent: true, phone: '+56 9 8111 2222', message: 'Necesito ayuda <b>pronto</b>' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.duplicate, false);
    const again = await t.api('/api/audit/contact', { ...site, name: 'Vera Visita', email: 'vera@correo.cl', consent: true, contactConsent: true });
    assert.equal(again.body.duplicate, true, 'no se duplica la misma solicitud pendiente');

    // Cuenta con empresa: usa el contacto de la empresa
    const token = await t.signUp({ name: 'Uma Usuaria', email: 'uma@correo.cl', phone: '+56 9 7000 4444' });
    await t.api('/api/auth/company', { rut: '76.086.428-5', name: 'Uma SpA', contactName: 'Uma Gerente', contactEmail: 'gerencia@uma.cl', contactPhone: '+56 9 6000 5555', consent: true }, token);
    await t.api('/api/audit', site, token);
    assert.equal((await t.api('/api/audit/contact', { ...site, contactConsent: true }, token)).status, 200);
    assert.equal((await t.api('/api/audit/contact', { ...site, contactConsent: true }, await t.adminToken())).status, 403, 'el administrador no pide contacto');

    // Panel de administración
    assert.equal((await t.api('/api/admin/contacts')).status, 401);
    assert.equal((await t.api('/api/admin/contacts', undefined, token)).status, 401, 'un usuario no ve las solicitudes');
    const admin = await t.adminToken();
    const list = await t.api('/api/admin/contacts', undefined, admin);
    assert.equal(list.status, 200);
    assert.equal(list.body.pending, 2);
    const vera = list.body.contacts.find((c) => c.email === 'vera@correo.cl');
    const uma = list.body.contacts.find((c) => c.email === 'gerencia@uma.cl');
    assert.equal(vera.phone, '+56981112222');
    assert.equal(vera.source, 'visitor');
    assert.ok(!/<b>/.test(vera.message), 'el mensaje se limpia');
    assert.equal(uma.phone, '+56960005555');
    assert.deepEqual(uma.company, { rut: '76.086.428-5', name: 'Uma SpA' });
    assert.equal(uma.name, 'Uma Gerente');
    assert.equal(typeof vera.score, 'number');

    assert.equal((await t.api('/api/admin/contacts/status', { id: vera.id, status: 'raro' }, admin)).status, 400);
    assert.equal((await t.api('/api/admin/contacts/status', { id: 'no-existe', status: 'contacted' }, admin)).status, 404);
    assert.equal((await t.api('/api/admin/contacts/status', { id: vera.id, status: 'contacted' }, token)).status, 401);
    const upd = await t.api('/api/admin/contacts/status', { id: vera.id, status: 'contacted' }, admin);
    assert.equal(upd.body.contact.status, 'contacted');
    assert.ok(upd.body.contact.handledAt);
    const after = await t.api('/api/admin/contacts', undefined, admin);
    assert.equal(after.body.pending, 1);
    assert.equal(after.body.contacts[0].email, 'gerencia@uma.cl', 'las pendientes van primero');

    // Derecho de acceso y de supresión
    const exp = await t.api('/api/admin/consultas/export', { email: 'uma@correo.cl' }, admin);
    assert.equal(exp.body.account.company.name, 'Uma SpA', 'el acceso incluye los datos de la empresa');
    const del = await t.api('/api/admin/consultas/delete', { email: 'vera@correo.cl' }, admin);
    assert.equal(del.body.contactsRemoved, 1);
    assert.equal((await t.api('/api/admin/contacts', undefined, admin)).body.contacts.length, 1);
    assert.ok(!/vera@correo|8111 2222|56981112222/.test(t.srv.logs()), 'los logs no guardan datos de contacto');
  } finally { t.srv.child.kill(); }
});

const acceptedCookies = () => localStorage.setItem('consent-v1', JSON.stringify({ v: 1, choice: 'essential', at: new Date().toISOString() }));

test('interfaz (Playwright): gráfico con lo que cumple en verde y lo que no en rojo, oferta de contacto y panel del administrador', { skip: !playwright && 'Playwright no instalado' }, async () => {
  const t = await accountsServer();
  const browser = await playwright.chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    await ctx.addInitScript(acceptedCookies);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(t.srv.base);
    await page.fill('#url', bad.url);
    await page.fill('#name', 'Vera Visita');
    await page.fill('#email', 'vera.ui@correo.cl');
    await page.check('#consent');
    await page.click('#submit');
    await page.waitForSelector('#result:not([hidden])');

    // Gráfico: lo que cumple (arco) en verde y lo que no (fondo) en rojo, igual que en los puntos de la lista
    const colors = await page.evaluate(() => {
      const paint = (v) => { const i = document.createElement('i'); i.style.color = `var(--${v})`; document.body.append(i); const c = getComputedStyle(i).color; i.remove(); return c; };
      return {
        track: getComputedStyle(document.querySelector('.gauge-track')).stroke,
        fill: getComputedStyle(document.querySelector('.gauge-fill')).stroke,
        ok: paint('ok'), fail: paint('fail'),
      };
    });
    assert.equal(colors.fill, colors.ok, 'el arco de lo que cumple es verde');
    assert.equal(colors.track, colors.fail, 'el resto es rojo');
    assert.equal(await page.locator('.gauge-legend li').count(), 2);

    // Oferta de contacto al terminar la revisión
    assert.equal(await page.isVisible('#help-offer'), true);
    assert.equal(await page.isVisible('#offer-phone'), true, 'el visitante puede dejar un celular');
    await page.click('#offer-yes');
    assert.match(await page.textContent('#offer-error'), /casilla/i, 'exige aceptar que usen sus datos');
    await page.fill('#offer-phone', '+56 9 8111 2222');
    await page.check('#offer-consent');
    await page.click('#offer-yes');
    await page.waitForSelector('#offer-done:not([hidden])');
    assert.match(await page.textContent('#offer-done'), /recibimos tu solicitud/i);
    assert.equal(await page.isVisible('#offer-form'), false);

    // "No, gracias" oculta la oferta
    await page.click('#again');
    await page.fill('#url', bad.url);
    await page.click('#submit');
    await page.waitForSelector('#result:not([hidden])');
    assert.equal(await page.isVisible('#help-offer'), true);
    await page.click('#offer-no');
    assert.equal(await page.isVisible('#help-offer'), false);

    // Panel del administrador: ve a quién llamar
    const admin = await ctx.newPage();
    await admin.goto(`${t.srv.base}/admin`);
    await admin.fill('#user', 'jefe');
    await admin.fill('#password', 'contraseña-segura-1');
    await admin.click('#login-submit');
    await admin.waitForSelector('#contact-rows tr');
    const row = admin.locator('#contact-rows tr').first();
    assert.match(await row.textContent(), /Vera Visita/);
    assert.equal(await row.locator('a[href="tel:+56981112222"]').count(), 1, 'el teléfono es un enlace para llamar');
    assert.equal(await row.locator('a[href="mailto:vera.ui@correo.cl"]').count(), 1);
    assert.match(await admin.textContent('#pending-badge'), /1 pendiente/);
    await row.getByRole('button', { name: 'Marcar contactada' }).click();
    await admin.waitForSelector('#contact-rows tr[data-status="contacted"]');
    assert.equal(await admin.isVisible('#pending-badge'), false);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); t.srv.child.kill(); }
});

test('interfaz (Playwright): recuperar la contraseña con el código por SMS', { skip: !playwright && 'Playwright no instalado' }, async () => {
  const t = await accountsServer();
  const browser = await playwright.chromium.launch();
  try {
    await t.signUp({ name: 'Rita Recupera', email: 'rita.ui@correo.cl', phone: '+56 9 7000 5555' });
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    await ctx.addInitScript(acceptedCookies);
    const page = await ctx.newPage();
    await page.goto(t.srv.base);
    await page.click('#auth-open');
    await page.click('#login-forgot');
    await page.waitForSelector('#forgot-form:not([hidden])');
    await page.click('#forgot-submit');
    assert.match(await page.textContent('#forgot-error'), /correo/i, 'pide el correo');
    await page.fill('#forgot-id', 'rita.ui@correo.cl');
    const before = t.codes().length;
    await page.click('#forgot-submit');
    await page.waitForSelector('#reset-form:not([hidden])');
    assert.ok(await waitFor(() => t.codes().length > before));
    assert.match(await page.textContent('#reset-help'), /Si existe una cuenta/);

    await page.fill('#reset-code', t.lastCode());
    await page.fill('#reset-password', 'corta1');
    await page.click('#reset-submit');
    assert.match(await page.textContent('#reset-error'), /10 caracteres/);
    await page.fill('#reset-password', 'clave-nueva-2026x');
    await page.click('#reset-submit');
    await page.waitForSelector('#login-form:not([hidden])');
    assert.match(await page.textContent('#login-info'), /cambiaste tu contraseña/i);
    assert.equal((await t.api('/api/auth/login', { identifier: 'rita.ui@correo.cl', password: 'clave-nueva-2026x' })).status, 200);
  } finally { await browser.close(); t.srv.child.kill(); }
});

/* ------------------------- precisión: varias páginas ------------------------- */

const byIdOf = (r) => Object.fromEntries(r.categories.flatMap((c) => c.items).map((i) => [i.id, i]));
const FILLER = 'Contenido de la página para que no se confunda con una página vacía. '.repeat(8);

test('rastreo: encuentra fallas en otras páginas (landing y contacto) y dice dónde están', async () => {
  const site = await startSite((req, res) => {
    if (req.url === '/privacidad') return html(res, PRIVACY_FULL);
    if (req.url === '/contacto') {
      return html(res, `<html><body><h1>Contacto</h1><p>${FILLER}</p>
        <form action="/enviar"><input name="nombre"><input type="email" name="email"><button>Enviar</button></form></body></html>`);
    }
    if (req.url === '/promo-verano') {
      return html(res, `<html><head><script async src="https://www.googletagmanager.com/gtag/js?id=G-9999"></script></head>
        <body><h1>Promo verano</h1><p>${FILLER}</p>
        <form action="/promo"><input type="email" name="correo"><label><input type="checkbox" name="newsletter" checked> Quiero recibir ofertas</label><button>Quiero</button></form></body></html>`);
    }
    return html(res, `<html><body><h1>Inicio</h1><p>${FILLER}</p><nav><a href="/contacto">Contacto</a> <a href="/promo-verano">Promo</a> <a href="/privacidad">Política de privacidad</a></nav></body></html>`);
  });
  try {
    const r = await runAudit(site.url, { registry: tmpRegistry(0) });
    const by = byIdOf(r);
    assert.ok(r.crawl.analyzed >= 3, `páginas revisadas: ${r.crawl.analyzed}`);
    assert.ok(r.pages.some((p) => p.path === '/contacto') && r.pages.some((p) => p.path === '/promo-verano'));
    assert.notEqual(by.forms_checkbox.status, 'ok', 'los formularios de las otras páginas sí cuentan');
    assert.ok(by.forms_checkbox.evidence.includes('/contacto'), 'indica en qué página está la falla');
    assert.equal(by.forms_prechecked.status, 'fail');
    assert.ok(by.forms_prechecked.evidence.includes('/promo-verano'));
    assert.equal(by.trackers_before.status, 'fail', 'seguimiento que solo está en la landing');
    assert.ok(by.trackers_before.evidence.includes('/promo-verano'));
    assert.ok(r.notes.some((n) => /Se revisaron \d+ páginas/.test(n)));
  } finally { site.server.close(); }
});

test('rastreo: una página que responde lo mismo para cualquier dirección no se cuenta dos veces', async () => {
  const site = await startSite((req, res) => html(res, `<html><body><h1>Inicio</h1><p>${FILLER}</p><a href="/a">A</a> <a href="/b">B</a> <a href="/contacto">Contacto</a></body></html>`));
  try {
    const r = await runAudit(site.url, { registry: tmpRegistry(0) });
    assert.equal(r.crawl.analyzed, 1, 'todas las rutas devuelven la misma página');
  } finally { site.server.close(); }
});

test('rastreo: usa el sitemap para llegar a landings que la portada no enlaza', async () => {
  let base = '';
  const site = await startSite((req, res) => {
    if (req.url === '/sitemap.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end(`<?xml version="1.0"?><urlset><url><loc>${base}/landing-cotiza</loc></url></urlset>`);
    }
    if (req.url === '/landing-cotiza') {
      return html(res, `<html><body><h1>Cotiza</h1><p>${FILLER}</p><form><input type="email" name="email"><button>Cotizar</button></form></body></html>`);
    }
    return html(res, `<html><body><h1>Inicio</h1><p>${FILLER}</p></body></html>`);
  });
  base = site.url;
  try {
    const r = await runAudit(site.url, { registry: tmpRegistry(0) });
    assert.ok(r.pages.some((p) => p.path === '/landing-cotiza'), 'la landing sale del sitemap');
    assert.equal(r.crawl.sitemap, true);
    assert.equal(byIdOf(r).forms_checkbox.status, 'fail');
  } finally { site.server.close(); }
});

test('políticas: si no hay enlace pero la página existe se reconoce, y una página vacía no cuenta como política', async () => {
  const withPolicy = await startSite((req, res) => {
    if (req.url === '/politica-de-privacidad') return html(res, PRIVACY_FULL);
    return html(res, `<html><body><h1>Hola</h1><p>${FILLER}</p></body></html>`);
  });
  const without = await startSite((req, res) => html(res, `<html><body><h1>Hola</h1><p>${FILLER}</p></body></html>`));
  try {
    const a = byIdOf(await runAudit(withPolicy.url, { registry: tmpRegistry(0) }));
    assert.equal(a.policy_link.status, 'partial', 'existe pero no está enlazada');
    assert.equal(a.rights_listed.status, 'ok', 'igual se lee su contenido');
    const b = byIdOf(await runAudit(without.url, { registry: tmpRegistry(0) }));
    assert.equal(b.policy_link.status, 'fail', 'una página cualquiera con código 200 no es una política');
  } finally { withPolicy.server.close(); without.server.close(); }
});

test('formularios: el inicio de sesión no exige casilla y se detectan campos sin <form>', () => {
  const login = extractSignals('<html><body><form action="/login"><input type="email" name="email"><input type="password" name="clave"><button>Ingresar</button></form></body></html>', 'https://s.cl/');
  assert.equal(login.forms.length, 1);
  assert.equal(login.forms[0].kind, 'login');
  const signup = extractSignals('<html><body><form action="/registro"><input name="nombre"><input type="email" name="email"><input type="password" name="clave"><button>Crear cuenta</button></form></body></html>', 'https://s.cl/');
  assert.equal(signup.forms[0].kind, 'data');
  const orphan = extractSignals('<html><body><div class="suscribete"><input type="email" placeholder="Tu correo"><button>Suscribirme</button></div></body></html>', 'https://s.cl/');
  assert.equal(orphan.forms.length, 1, 'campos sin <form> se agrupan como formulario');
  assert.equal(orphan.forms[0].orphan, true);
  const embedded = extractSignals('<html><body><iframe src="https://form.typeform.com/to/abc"></iframe></body></html>', 'https://s.cl/');
  assert.deepEqual(embedded.externalForms, ['Typeform']);
  assert.deepEqual(detectTrackers(extractSignals('<script src="https://static.ads-twitter.com/uwt.js"></script><script>pintrk("load","1")</script>', 'https://s.cl/')).map((t) => t.name).sort(), ['Pinterest Tag', 'X (Twitter) Pixel']);
});

test('nivel básico y visitante no reciben el detalle de las páginas revisadas', () => {
  const { basicResult, lockResult } = require('../src/accounts');
  const base = { score: 50, pages: [{ path: '/x' }], categories: [{ key: 'info', name: 'I', score: 1, items: [{ id: 'a', category: 'info', title: 't', status: 'ok', detail: 'd', evidence: ['/x'] }] }] };
  assert.equal(basicResult(base).pages, undefined);
  assert.equal(basicResult(base).categories[0].items[0].evidence, undefined);
  assert.equal(lockResult(base).pages, undefined);
});
