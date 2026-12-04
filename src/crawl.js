'use strict';

/**
 * Descubrimiento de páginas del mismo sitio (landings, contacto, formularios, tienda…).
 * No descarga nada por sí mismo: recibe los enlaces de la portada y una función para leer texto (sitemap, robots).
 */

const SKIP_EXT = /\.(pdf|jpe?g|png|gif|webp|svg|ico|zip|rar|7z|docx?|xlsx?|pptx?|mp[34]|avi|mov|css|js|json|xml|txt|woff2?|ttf|apk|exe)$/i;
const SKIP_PATH = /\/(wp-admin|wp-login\.php|wp-json|wp-content|logout|cerrar-sesion|salir|feed|cdn-cgi|xmlrpc\.php)(\/|$)/i;

// Páginas donde es más probable que se pidan datos o se active seguimiento. La política se lee aparte, por eso pesa poco.
const PRIORITY = [
  [/contact|cotiz|presupuesto|cita|reserva|agenda|solicit|demo|consulta|formulario|reclamo|soporte|postul|trabaja|empleo|carrera|unete|suscri|newsletter|registr|crear-cuenta|signup|sign-up|checkout|pago|carrito|compra|cuenta/, 10],
  [/landing|promo|oferta|campan|evento|webinar|descarga|ebook|lp-|-lp|gracias|beneficio|cupon|sorteo|concurso/, 8],
  [/nosotros|quienes|about|servicio|producto|tienda|shop|plan|precio|pricing|clientes|catalogo|categoria/, 4],
  [/blog|noticia|articulo/, 2],
  [/privacidad|privacy|cookies|datos-personales|terminos|condiciones|legal/, 1],
];

const LEGAL_PATH = /privacidad|privacy|datos-personales|proteccion-de-datos|politica-de-cookies|politica-cookies/i;
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const bareHost = (h) => String(h).toLowerCase().replace(/^www\./, '');

function sameSite(a, b) {
  return bareHost(a.hostname) === bareHost(b.hostname) && (a.port || '') === (b.port || '');
}

/** Clave para no repetir páginas: sin # ni barra final; la consulta solo cuenta si es corta (p. ej. ?p=12). */
function keyOf(u) {
  const query = u.search && u.search.length <= 16 ? u.search : '';
  return `${bareHost(u.hostname)}${u.pathname.replace(/\/+$/, '') || '/'}${query}`;
}

function scoreOf(u, label, isNav, fromSitemap) {
  const hay = norm(`${decodeURIComponent(u.pathname)} ${label}`);
  let best = 0;
  PRIORITY.forEach(([re, w]) => { if (re.test(hay) && w > best) best = w; });
  const depth = u.pathname.split('/').filter(Boolean).length;
  let score = best + (isNav ? 2 : 0) - Math.min(depth, 5) * 0.4;
  if (!best && fromSitemap) score -= 1; // una página cualquiera del sitemap vale menos que una que enlaza la portada
  return score;
}

function parseLocs(xml) {
  const out = [];
  const re = /<loc>\s*([^<\s][^<]*?)\s*<\/loc>/gi;
  let m = re.exec(xml);
  while (m && out.length < 800) {
    out.push(m[1].replace(/&amp;/g, '&'));
    m = re.exec(xml);
  }
  return out;
}

/** URLs del sitemap (y de un nivel de sitemaps hijos). Si no hay, las busca en robots.txt. */
async function readSitemap(origin, fetchText) {
  let xml = await fetchText(new URL('/sitemap.xml', origin));
  if (!xml) {
    const robots = await fetchText(new URL('/robots.txt', origin));
    const lines = (robots || '').split(/\r?\n/).map((l) => /^\s*sitemap:\s*(\S+)/i.exec(l)).filter(Boolean).map((m) => m[1]);
    for (const line of lines.slice(0, 2)) {
      xml = await fetchText(new URL(line, origin));
      if (xml) break;
    }
  }
  if (!xml) return [];
  let locs = parseLocs(xml);
  if (/<sitemapindex/i.test(xml)) {
    const candidates = locs.filter((l) => !/image|video|news|post|product|attachment/i.test(l)).slice(0, 3);
    locs = [];
    for (const child of candidates) {
      const sub = await fetchText(new URL(child, origin));
      if (sub) locs.push(...parseLocs(sub));
      if (locs.length >= 800) break;
    }
  }
  return locs;
}

/**
 * Elige las páginas a revisar además de la portada.
 * homeUrl: URL final de la portada; links: [{href,text}] de la portada; fetchText: (URL)=>Promise<string|null>.
 * Devuelve [{ url: URL, path, source, score }] ordenadas por importancia, con variedad de secciones.
 */
async function discoverPages({ homeUrl, links, fetchText, limit }) {
  const cand = new Map();
  const legal = new Set();
  const homeKey = keyOf(homeUrl);

  const consider = (href, label, isNav, source) => {
    let u;
    try { u = new URL(href, homeUrl); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || !sameSite(u, homeUrl)) return;
    if (SKIP_EXT.test(u.pathname) || SKIP_PATH.test(u.pathname)) return;
    if ([...u.searchParams.keys()].length > 2) return;
    u.hash = '';
    const key = keyOf(u);
    if (key === homeKey) return;
    if (LEGAL_PATH.test(u.pathname)) legal.add(u.href);
    const score = scoreOf(u, label, isNav, source === 'sitemap');
    const prev = cand.get(key);
    if (!prev || score > prev.score) cand.set(key, { url: u, path: `${u.pathname}${u.search}` || '/', source: prev ? prev.source : source, score });
  };

  links.forEach((l, i) => {
    if (/^(mailto|tel|javascript):/i.test(l.href)) return;
    consider(l.href, l.text, i < 40, 'enlace');
  });

  let fromSitemap = 0;
  if (limit > 1) {
    try {
      const locs = await readSitemap(homeUrl, fetchText);
      locs.forEach((loc) => { consider(loc, '', false, 'sitemap'); });
      fromSitemap = locs.length;
    } catch { /* el sitemap es opcional */ }
  }

  // Variedad: como mucho 2 páginas por sección (/servicios/..., /blog/...) mientras haya otras para elegir.
  const ordered = [...cand.values()].sort((a, b) => b.score - a.score);
  const bySection = new Map();
  const picked = [];
  const rest = [];
  ordered.forEach((c) => {
    const section = c.url.pathname.split('/').filter(Boolean)[0] || '';
    const n = bySection.get(section) || 0;
    if (n < 2 && picked.length < limit - 1) { picked.push(c); bySection.set(section, n + 1); } else rest.push(c);
  });
  while (picked.length < limit - 1 && rest.length) picked.push(rest.shift());

  return { pages: picked, discovered: cand.size, fromSitemap, legal: [...legal].slice(0, 4) };
}

module.exports = { discoverPages, sameSite, keyOf, parseLocs };
