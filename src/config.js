'use strict';

require('./env').loadEnv(); // .env antes de leer cualquier variable

const path = require('node:path');

const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};
// Número >= 0 (permite 0, útil para desactivar la espera en pruebas).
const num = (v, d) => {
  if (v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
};

module.exports = {
  port: int(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',
  timeoutMs: int(process.env.AUDIT_TIMEOUT_MS, 12000),
  maxBytes: int(process.env.AUDIT_MAX_BYTES, 2 * 1024 * 1024),
  maxRedirects: 5,
  maxConcurrent: int(process.env.AUDIT_MAX_CONCURRENT, 5),
  ratePerMinute: int(process.env.AUDIT_RATE_PER_MIN, 8),
  // Solo activar detrás de un proxy/balanceador de confianza (usa X-Forwarded-For).
  trustProxy: process.env.TRUST_PROXY === '1',
  // Se lee en cada llamada para poder cambiarlo en pruebas. NUNCA activar en producción.
  allowPrivate: () => process.env.AUDIT_ALLOW_PRIVATE === '1',

  // Revisiones por día: sin cuenta (por IP, solo en memoria) y con cuenta (por usuario). Los administradores no tienen tope.
  limits: {
    visitorDaily: int(process.env.AUDIT_VISITOR_DAILY, 5),
    userDaily: int(process.env.AUDIT_USER_DAILY, 15),
  },

  // Rastreo del sitio: además de la portada se revisan otras páginas (landings, contacto, formularios, tienda…).
  //   crawlPages: máximo de páginas por revisión (1 = solo la portada, tope 30).
  //   crawlRender: cuántas de ellas se cargan con el navegador real (las demás se leen como HTML).
  //   crawlBudgetMs: tiempo máximo del rastreo; al agotarse se entrega lo revisado hasta ese momento.
  crawl: {
    pages: Math.min(int(process.env.AUDIT_CRAWL_PAGES, 12), 30),
    render: Math.min(int(process.env.AUDIT_CRAWL_RENDER, 5), 30),
    budgetMs: int(process.env.AUDIT_CRAWL_BUDGET_MS, 40000),
    concurrency: 3,
  },

  // Registro de análisis
  dataDir: process.env.DATA_DIR || path.resolve(__dirname, '..', 'data'),
  cooldownHours: num(process.env.AUDIT_COOLDOWN_HOURS, 5),
  retentionDays: int(process.env.REGISTRY_RETENTION_DAYS, 730),

  // Auditoría de JavaScript con navegador real (Playwright):
  //   'always' (por defecto): toda revisión carga la página en Chromium y analiza el DOM ya ejecutado.
  //   'auto'  : solo cuando el sitio se arma con JavaScript o bloquea clientes simples.
  //   'off'   : nunca.
  renderMode: ['off', 'auto'].includes(process.env.RENDER_JS) ? process.env.RENDER_JS : 'always',
  renderNoSandbox: process.env.RENDER_NO_SANDBOX === '1',
  // Al arrancar, instala Playwright y Chromium si faltan (RENDER_AUTOINSTALL=0 lo desactiva).
  renderAutoInstall: process.env.RENDER_AUTOINSTALL !== '0',

  // Contacto para asesoría cuando se detectan hallazgos
  contact: {
    name: process.env.CONTACT_NAME || 'admi.cl',
    url: process.env.CONTACT_URL || 'https://admi.cl',
    email: process.env.CONTACT_EMAIL || '',
  },

  // Identidad del responsable de esta herramienta (se muestra en la política de privacidad)
  operator: {
    name: process.env.OPERATOR_NAME || '',
    rut: process.env.OPERATOR_RUT || '',
    address: process.env.OPERATOR_ADDRESS || '',
    email: process.env.OPERATOR_EMAIL || process.env.CONTACT_EMAIL || '',
  },
  policyDate: process.env.POLICY_DATE || '24 de octubre de 2026',
};
