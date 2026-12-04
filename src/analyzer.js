'use strict';

const { parse, walk, byTag, text, closest } = require('./html');

/* ------------------------------------------------------------------ */
/* Utilidades                                                          */
/* ------------------------------------------------------------------ */

const norm = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

const CATEGORIES = {
  info: 'Información clara para las personas',
  rights: 'Derechos de las personas',
  consent: 'Permiso de las personas',
  cookies: 'Cookies y seguimiento',
  security: 'Seguridad de los datos',
};

/* ------------------------------------------------------------------ */
/* Patrones                                                            */
/* ------------------------------------------------------------------ */

const TRACKERS = [
  { name: 'Google Analytics', re: /google-analytics\.com|googletagmanager\.com\/gtag|\bgtag\s*\(|\bga\s*\(\s*['"]create['"]|_gaq/i },
  { name: 'Google Tag Manager', re: /googletagmanager\.com\/gtm\.js|GTM-[A-Z0-9]{4,}/ },
  { name: 'Meta Pixel (Facebook)', re: /connect\.facebook\.net|\bfbq\s*\(|facebook\.com\/tr\b/i },
  { name: 'Hotjar', re: /static\.hotjar\.com|hotjar\.com|_hjSettings/i },
  { name: 'Microsoft Clarity', re: /clarity\.ms/i },
  { name: 'TikTok Pixel', re: /analytics\.tiktok\.com|\bttq\./i },
  { name: 'LinkedIn Insight', re: /snap\.licdn\.com|_linkedin_partner_id/i },
  { name: 'Google Ads / DoubleClick', re: /googleadservices\.com|doubleclick\.net|googlesyndication\.com/i },
  { name: 'Pinterest Tag', re: /s\.pinimg\.com\/ct|\bpintrk\s*\(|ct\.pinterest\.com/i },
  { name: 'X (Twitter) Pixel', re: /static\.ads-twitter\.com|analytics\.twitter\.com|\btwq\s*\(/i },
  { name: 'Snapchat Pixel', re: /sc-static\.net\/scevent|\bsnaptr\s*\(/i },
  { name: 'HubSpot', re: /js\.hs-scripts\.com|js\.hs-analytics\.net|\b_hsq\b/i },
  { name: 'Mixpanel', re: /cdn\.mxpnl\.com|api-js\.mixpanel\.com|\bmixpanel\.init\s*\(/i },
  { name: 'Segment', re: /cdn\.segment\.(com|io)|\banalytics\.load\s*\(/i },
  { name: 'Amplitude', re: /cdn\.amplitude\.com|\bamplitude\.getInstance\s*\(/i },
  { name: 'Criteo', re: /static\.criteo\.net|dynamic\.criteo\.com|\bcriteo_q\b/i },
  { name: 'Taboola / Outbrain', re: /cdn\.taboola\.com|widgets\.outbrain\.com/i },
];

// Cookies que dejan estas herramientas: si aparecen sin que nadie haya aceptado nada, el seguimiento ya está activo.
const TRACKER_COOKIES = [
  { name: 'Google Analytics', re: /^(_ga|_gid|_gat|_gcl_)/ },
  { name: 'Meta Pixel (Facebook)', re: /^(_fbp|_fbc)$/ },
  { name: 'Hotjar', re: /^_hj/ },
  { name: 'Microsoft Clarity', re: /^(_clck|_clsk)$/ },
  { name: 'TikTok Pixel', re: /^_ttp$/ },
  { name: 'LinkedIn Insight', re: /^(li_sugr|bcookie|lidc)$/ },
  { name: 'Google Ads / DoubleClick', re: /^(IDE|test_cookie|_gcl_aw)$/ },
  { name: 'Pinterest Tag', re: /^(_pin_unauth|_pinterest_ct_ua)$/ },
  { name: 'HubSpot', re: /^(hubspotutk|__hstc|__hssc|__hssrc)$/ },
  { name: 'X (Twitter) Pixel', re: /^personalization_id$/ },
  { name: 'Mixpanel', re: /^mp_.*_mixpanel$/ },
  { name: 'Segment', re: /^ajs_(user|anonymous)_id$/ },
];

const CMP_VENDORS = /cookiebot|onetrust|optanon|osano|cookieyes|cookie-law-info|complianz|cmplz|termly|iubenda|usercentrics|quantcast|trustarc|didomi|klaro|cookieconsent|cookie-notice|borlabs|axeptio|cookiefirst|consentmanager/i;
const BANNER_TEXT = /(aceptar|acepto|aceptas)( todas| todo| todos)?( las| mis)? cookies|aceptar todo(s)?\b|usamos cookies|utilizamos cookies|empleamos cookies|(este|nuestro) (sitio|portal|sitio web) (web )?(usa|utiliza|emplea) cookies|(usa|utiliza|emplea) cookies (propias|de terceros|para)|cookies (propias|de terceros)|configurar( las| mis)? cookies|configuracion de cookies|gestionar( las| mis)? cookies|personalizar( las| mis)? cookies|preferencias de cookies|aviso de cookies|rechazar (todas|todo|las cookies|cookies)|we use cookies|accept (all )?cookies|\bcookies\b.{0,80}\b(aceptar|rechazar|accept|reject)\b|\b(aceptar|rechazar|accept|reject)\b.{0,80}\bcookies\b/;
// Se evalúa por elemento (separados por salto de línea) y exige relación con cookies: una casilla `consent` no es un banner.
const BANNER_ATTRS = /(cookie|gdpr|rgpd)[-_ ]?(banner|notice|bar|popup|modal|law|consent|alert|dialog|wall|message|settings)|cookie-?law|cc-window|cc-banner|cky-|cmplz|ot-sdk|consent[-_](banner|notice|popup|modal|bar)/i;
const REJECT_TEXT = /rechazar|denegar|no acepto|solo (las )?(cookies )?(necesarias|esenciales|tecnicas)|reject|decline|deny|only necessary|necessary only/;

const PRIVACY_LINK = /privacidad|privacy|datos personales|proteccion de datos|tratamiento de datos|politica de datos/;
const CONSENT_LABEL = /acepto|autorizo|consiento|he leido|estoy de acuerdo|politica de privacidad|privacidad|terminos|datos personales|tratamiento de (mis )?datos|consent|agree|privacy|gdpr/;
const MARKETING_LABEL = /newsletter|boletin|promocion|ofertas|novedades|marketing|publicidad|suscri/;
const PERSONAL_FIELD = /e-?mail|correo|telefono|fono|phone|celular|\brut\b|\bdni\b|nombre|apellido|first.?name|last.?name|full.?name|your.?name|(^|\W)name(\W|$)|direccion|address/;

const COOKIE_LINK = /cookie/;
const TERMS_LINK = /terminos|condiciones (de uso|generales)|aviso legal|informacion legal/;
// Un texto solo cuenta como política si de verdad habla de datos personales (evita páginas vacías o "404" con código 200).
const POLICY_RELEVANT = /datos personales|privacidad|privacy|proteccion de datos|tratamiento de datos|politica de cookies|cookies/;
const EXTERNAL_FORMS = [
  { name: 'Typeform', re: /typeform\.com/i }, { name: 'HubSpot Forms', re: /hsforms\.(com|net)|share\.hsforms/i },
  { name: 'Jotform', re: /jotform\.com/i }, { name: 'Google Forms', re: /docs\.google\.com\/forms|forms\.gle/i },
  { name: 'Tally', re: /tally\.so/i }, { name: 'Mailchimp', re: /list-manage\.com|mailchimp\.com/i },
  { name: 'Calendly', re: /calendly\.com/i }, { name: 'Formspree', re: /formspree\.io/i },
  { name: 'Zoho Forms', re: /zohopublic|zfrmz\.com/i }, { name: 'Wufoo / SurveyMonkey', re: /wufoo\.com|surveymonkey\.com/i },
];
const LOGIN_HINT = /iniciar sesion|ingresar|ingresa|acceder|log ?in|sign ?in|recuperar|olvid|restablec|reset|forgot/;
const SIGNUP_HINT = /registr|crear cuenta|nueva cuenta|sign ?up|unete|suscri/;

const BLOCKING_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'module']);

const RIGHTS = [
  { key: 'acceso', label: 'acceso', re: /derecho (de |al? )?acceso|acceder a (sus|tus|los|mis) datos|solicitar acceso|acceso a (sus|tus|los) datos/ },
  { key: 'rectificacion', label: 'rectificación', re: /rectific|corregir (sus|tus|los) datos|correccion de (sus|tus|los) datos/ },
  { key: 'supresion', label: 'supresión (borrado)', re: /supresion|suprimir|eliminar (sus|tus|los|mis) datos|derecho (de |al? )?(eliminacion|cancelacion)|cancelacion/ },
  { key: 'oposicion', label: 'oposición', re: /oposicion|oponerse|oponer/ },
  { key: 'portabilidad', label: 'portabilidad', re: /portabilidad|portar (sus|tus|los) datos/ },
  { key: 'bloqueo', label: 'bloqueo del tratamiento', re: /bloqueo|bloquear (el )?tratamiento|restriccion del tratamiento/ },
];

const POLICY_PATTERNS = {
  responsible: /responsable (del |de los |de )?(tratamiento|datos)|razon social|controlador|quien (trata|es responsable)|titular del sitio|\brut\b/,
  responsibleContact: /@|domicilio|direccion|telefono|formulario de contacto/,
  purposes: /finalidad|fines (de|del)|para (los )?siguientes fines|utilizamos (sus|tus|los) datos para|usamos (sus|tus|los) datos|con el (objeto|proposito) de|tratamos (sus|tus|los) datos para|utilizaremos (sus|tus|los) datos/,
  legalBasis: /consentimiento|base (legal|juridica)|interes legitimo|ejecucion (de un )?contrato|obligacion legal|licitud/,
  retention: /plazo(s)? de conservacion|conservaremos|conservamos|durante el tiempo|periodo de conservacion|tiempo de retencion|mientras (sea necesario|dure)|retencion|eliminaremos|se eliminan|seran eliminados/,
  recipients: /terceros|destinatarios|encargados? (del )?tratamiento|proveedores|compartimos|cedemos|comunicamos (sus|tus|los) datos/,
  transfers: /transferencia(s)? internacional|fuera de chile|otros paises|extranjero|transferir (sus|tus|los) datos/,
  agency: /agencia de proteccion de datos|derecho a (presentar )?(una )?(reclamo|reclamacion)|reclamar ante|autoridad de control/,
  security: /medidas de seguridad|seguridad de (sus|tus|los) datos|cifrado|encriptacion|confidencialidad|medidas (tecnicas|organizativas)/,
};

const RUT = /\b\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]\b/;
const COMPANY = /\b[A-ZÁÉÍÓÚÑ][\wÁÉÍÓÚÑáéíóúñ&.-]*(?: [\wÁÉÍÓÚÑáéíóúñ&.-]+){0,4} (?:SpA|S\.A\.|Ltda\.?|EIRL|E\.I\.R\.L\.)/;
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

/* ------------------------------------------------------------------ */
/* Extracción de señales de la página                                  */
/* ------------------------------------------------------------------ */

function resolveHref(href, base) {
  try {
    return new URL(href, base).href;
  } catch {
    return '';
  }
}

function isPersonalInput(input) {
  const type = (input.attrs.type || 'text').toLowerCase();
  if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'search', 'image', 'reset', 'file'].includes(type)) return false;
  if (type === 'email' || type === 'tel') return true;
  const hint = norm([input.attrs.name, input.attrs.id, input.attrs.placeholder, input.attrs.autocomplete, input.attrs['aria-label']].join(' '));
  return PERSONAL_FIELD.test(hint);
}

function extractSignals(html, baseUrl) {
  const root = parse(html);
  const bodyText = text(root);
  const bodyNorm = norm(bodyText);
  const isHttps = new URL(baseUrl).protocol === 'https:';

  const scripts = byTag(root, 'script').map((s) => ({
    src: s.attrs.src || '',
    type: (s.attrs.type || '').toLowerCase().split(';')[0].trim(),
    attrs: s.attrs,
    inline: (s.raw || '').slice(0, 20000),
  }));

  const links = byTag(root, 'a')
    .filter((a) => a.attrs.href)
    .map((a) => {
      const label = text(a) || a.attrs.title || a.attrs['aria-label'] || '';
      return {
        href: a.attrs.href.startsWith('mailto:') ? a.attrs.href : resolveHref(a.attrs.href, baseUrl),
        text: label,
        textNorm: norm(label),
        hrefNorm: norm(a.attrs.href),
      };
    });

  const labelsByFor = new Map();
  byTag(root, 'label').forEach((l) => {
    if (l.attrs.for) labelsByFor.set(l.attrs.for, `${labelsByFor.get(l.attrs.for) || ''} ${text(l)}`);
  });
  const checkboxLabel = (cb) => {
    let t = cb.attrs.id ? labelsByFor.get(cb.attrs.id) || '' : '';
    const wrap = closest(cb, 'label');
    if (wrap) t += ` ${text(wrap)}`;
    if (!t.trim() && cb.parent) t = text(cb.parent).slice(0, 300);
    return norm(`${t} ${cb.attrs['aria-label'] || ''} ${cb.attrs.name || ''}`);
  };

  const isButton = (f) => (f.tag === 'button') || (f.tag === 'input' && ['submit', 'button', 'image'].includes((f.attrs.type || '').toLowerCase()));

  /** Evalúa un formulario (o un grupo de campos sin <form>) que pide datos personales. */
  const analyzeForm = (container, fields, action) => {
    const types = fields.map((f) => (f.attrs.type || (f.tag === 'input' ? 'text' : f.tag)).toLowerCase());
    const passwords = types.filter((t) => t === 'password').length;
    const visible = fields.filter((f, i) => !['hidden', 'submit', 'button', 'checkbox', 'image'].includes(types[i])).length;
    const around = norm(`${action} ${text(container).slice(0, 600)}`);
    const isRecovery = visible <= 1 && LOGIN_HINT.test(around) && !SIGNUP_HINT.test(around);
    // Iniciar sesión o recuperar la clave no requiere una casilla de consentimiento: se reconoce para no marcarlo como falla.
    const kind = (passwords === 1 && visible <= 2 && !SIGNUP_HINT.test(around)) || isRecovery ? 'login' : 'data';

    const boxes = fields.filter((f) => f.tag === 'input' && (f.attrs.type || '').toLowerCase() === 'checkbox');
    const labelled = boxes.map((cb) => ({ cb, label: checkboxLabel(cb) }));
    const consentBoxes = labelled.filter((b) => CONSENT_LABEL.test(b.label));
    const prechecked = labelled.filter(
      (b) => 'checked' in b.cb.attrs && (CONSENT_LABEL.test(b.label) || MARKETING_LABEL.test(b.label)),
    );

    const near = norm(text(container));
    const parentText = container.parent && container.parent.tag !== '#root' ? norm(text(container.parent)) : '';
    const informs =
      PRIVACY_LINK.test(near) ||
      byTag(container, 'a').some((a) => PRIVACY_LINK.test(norm(`${text(a)} ${a.attrs.href || ''}`))) ||
      (parentText.length < 1500 && PRIVACY_LINK.test(parentText));

    return { kind, hasConsentBox: consentBoxes.length > 0, hasPrecheckedBox: prechecked.length > 0, informs };
  };

  const forms = [];
  byTag(root, 'form').forEach((form) => {
    const action = norm(form.attrs.action || '');
    if (form.attrs.role === 'search' || /search|buscar/.test(action)) return;
    const fields = byTag(form, 'input', 'textarea', 'select');
    if (!fields.some(isPersonalInput)) return;
    forms.push(analyzeForm(form, fields, action));
  });

  // Campos de datos personales fuera de un <form> (comunes en páginas armadas con JavaScript): se agrupan por su contenedor.
  const groups = new Map();
  byTag(root, 'input', 'textarea', 'select')
    .filter((f) => !closest(f, 'form') && isPersonalInput(f))
    .forEach((input) => {
      let box = input.parent;
      for (let depth = 0; box && box.tag !== '#root' && depth < 6; depth += 1) {
        if (byTag(box, 'button', 'input').some(isButton)) break;
        box = box.parent;
      }
      if (!box || box.tag === '#root' || ['html', 'body'].includes(box.tag) || box.attrs.role === 'search' || closest(input, 'nav')) return;
      if (!groups.has(box)) groups.set(box, []);
    });
  groups.forEach((_, box) => {
    const fields = byTag(box, 'input', 'textarea', 'select');
    if (fields.length > 14 || fields.some((f) => closest(f, 'form'))) return;
    forms.push({ ...analyzeForm(box, fields, ''), orphan: true });
  });

  // Formularios incrustados de otras empresas (Typeform, HubSpot, Google Forms…): no se puede ver su contenido.
  const externalForms = [];
  byTag(root, 'iframe').forEach((f) => {
    const src = f.attrs.src || f.attrs['data-src'] || '';
    const hit = EXTERNAL_FORMS.find((x) => x.re.test(src));
    if (hit && !externalForms.includes(hit.name)) externalForms.push(hit.name);
  });

  // Contenido mixto (recursos http dentro de una página https)
  let mixedContent = 0;
  const idClassParts = [];
  const mediaSrc = [];
  walk(root, (node) => {
    const { tag, attrs } = node;
    if (attrs.id || attrs.class) idClassParts.push(`${attrs.id || ''} ${attrs.class || ''}`);
    if (isHttps) {
      const ref =
        (['script', 'img', 'iframe', 'source', 'video', 'audio', 'embed'].includes(tag) && attrs.src) ||
        (tag === 'link' && /stylesheet/i.test(attrs.rel || '') && attrs.href) ||
        (tag === 'form' && attrs.action) ||
        '';
      if (/^http:\/\//i.test(ref)) mixedContent += 1;
    }
    if ((tag === 'img' || tag === 'iframe') && attrs.src) mediaSrc.push(attrs.src);
  });

  const emails = new Set();
  links.forEach((l) => {
    if (l.href.startsWith('mailto:')) emails.add(l.href.slice(7).split('?')[0]);
  });

  return {
    bodyText,
    bodyNorm,
    textLength: bodyText.length,
    scripts,
    links,
    forms,
    mixedContent,
    mediaSrc,
    idClass: idClassParts.join('\n').slice(0, 50000),
    mailtos: [...emails],
    externalForms,
    title: text(byTag(root, 'title')[0] || { children: [] }).slice(0, 120),
    spa: bodyText.length < 300 && scripts.length > 0,
  };
}

/** `live` (opcional): lo que se observó con el navegador real: { requests, cookies }. */
function detectTrackers(signals, live = {}) {
  const found = new Map();
  const blocked = (s) =>
    !BLOCKING_TYPES.has(s.type) ||
    Object.keys(s.attrs).some((a) => /^data-(cookieconsent|category|cookiecategory|consent|cookie-)/.test(a)) ||
    /optanon-category|cmplz|cookieyes|cli-/.test(s.attrs.class || '');

  const note = (name, isBlocked) => {
    const prev = found.get(name);
    // Si alguna carga queda sin bloquear, el seguimiento se considera "activo desde el inicio".
    found.set(name, prev === undefined ? isBlocked : prev && isBlocked);
  };

  signals.scripts.forEach((s) => {
    const corpus = `${s.src} ${s.inline}`;
    TRACKERS.forEach((t) => {
      if (t.re.test(corpus)) note(t.name, blocked(s));
    });
  });
  signals.mediaSrc.forEach((src) => {
    TRACKERS.forEach((t) => {
      if (t.re.test(src)) note(t.name, false);
    });
  });
  // Sin que nadie haya aceptado nada, lo que el navegador pidió o guardó ya está activo.
  (live.requests || []).forEach((url) => {
    TRACKERS.forEach((t) => { if (t.re.test(url)) note(t.name, false); });
  });
  (live.cookies || []).forEach((c) => {
    TRACKER_COOKIES.forEach((t) => { if (t.re.test(c.name)) note(t.name, false); });
  });
  return [...found.entries()].map(([name, isBlocked]) => ({ name, blocked: isBlocked }));
}

/** `live` (opcional): { banner: { found, text } } leído de la página ya cargada con el navegador real. */
function detectConsentManager(signals, live = {}) {
  const scriptCorpus = signals.scripts.map((s) => `${s.src} ${s.inline.slice(0, 3000)}`).join(' ');
  const vendor = CMP_VENDORS.test(scriptCorpus) || CMP_VENDORS.test(signals.idClass);
  const liveBanner = Boolean(live.banner && live.banner.found);
  const staticBanner = BANNER_TEXT.test(signals.bodyNorm) || BANNER_ATTRS.test(signals.idClass) || liveBanner;
  return { present: vendor || staticBanner, staticBanner, liveText: liveBanner ? norm(live.banner.text || '') : '' };
}

/**
 * Enlaces a documentos legales: primero la política de privacidad, luego la de cookies y los términos.
 * Se leen hasta `limit` para no quedarse con una sola página (muchos sitios separan privacidad, cookies y términos).
 */
function findPolicyLinks(signals, limit = 4) {
  const scored = [];
  const seen = new Set();
  signals.links.forEach((l) => {
    if (!/^https?:/i.test(l.href)) return;
    let score = 0;
    if (PRIVACY_LINK.test(l.textNorm)) score = 4;
    else if (PRIVACY_LINK.test(l.hrefNorm)) score = 3;
    else if (COOKIE_LINK.test(l.textNorm) || COOKIE_LINK.test(l.hrefNorm)) score = 2;
    else if (TERMS_LINK.test(l.textNorm) || TERMS_LINK.test(l.hrefNorm)) score = 1;
    if (!score) return;
    const key = l.href.split('#')[0];
    if (seen.has(key)) return;
    seen.add(key);
    scored.push({ ...l, score });
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** ¿El texto de una página realmente trata de datos personales o cookies? */
const isPolicyText = (t) => t.length >= 400 && POLICY_RELEVANT.test(norm(t));

/**
 * Junta las señales de varias páginas del sitio en una sola vista.
 * pages: [{ path, signals }]. Cada formulario queda marcado con la página donde está.
 */
function mergeSignals(pages) {
  const forms = [];
  const links = [];
  const scripts = [];
  const seenLinks = new Set();
  const seenScripts = new Set();
  const mails = new Set();
  const external = new Map();
  const mixedPages = [];
  let mixed = 0;
  const texts = [];
  const idClass = [];

  pages.forEach(({ path, signals }) => {
    signals.forms.forEach((f) => forms.push({ ...f, page: path }));
    signals.links.forEach((l) => {
      const key = `${l.href}|${l.textNorm}`;
      if (!seenLinks.has(key)) { seenLinks.add(key); links.push(l); }
    });
    signals.scripts.forEach((sc) => {
      const key = `${sc.src}|${sc.inline.slice(0, 200)}`;
      if (!seenScripts.has(key)) { seenScripts.add(key); scripts.push(sc); }
    });
    signals.mailtos.forEach((m) => mails.add(m));
    (signals.externalForms || []).forEach((n) => { if (!external.has(n)) external.set(n, []); external.get(n).push(path); });
    if (signals.mixedContent) { mixed += signals.mixedContent; mixedPages.push(path); }
    texts.push(signals.bodyText);
    idClass.push(signals.idClass);
  });

  const bodyText = texts.join('\n').slice(0, 400000);
  const home = pages[0].signals;
  return {
    ...home,
    bodyText,
    bodyNorm: norm(bodyText),
    textLength: bodyText.length,
    scripts,
    links,
    forms,
    mixedContent: mixed,
    mixedPages,
    idClass: idClass.join('\n').slice(0, 80000),
    mailtos: [...mails],
    externalForms: [...external.entries()].map(([name, on]) => ({ name, pages: on })),
    spa: home.spa,
  };
}

/** Une los seguimientos detectados página por página; recuerda en qué páginas aparece cada uno. */
function mergeTrackers(perPage) {
  const found = new Map();
  perPage.forEach(({ path, trackers }) => {
    trackers.forEach((t) => {
      const prev = found.get(t.name) || { name: t.name, blocked: true, pages: [] };
      prev.blocked = prev.blocked && t.blocked;
      if (!prev.pages.includes(path)) prev.pages.push(path);
      found.set(t.name, prev);
    });
  });
  return [...found.values()];
}

/* ------------------------------------------------------------------ */
/* Evaluación                                                          */
/* ------------------------------------------------------------------ */

function makeCheck(id, category, principle, weight, title, credit, detail, evidence = []) {
  let status = 'na';
  if (credit !== null) status = credit >= 0.999 ? 'ok' : credit <= 0.001 ? 'fail' : 'partial';
  const where = [...new Set(evidence.filter(Boolean))].slice(0, 8);
  return { id, category, principle, weight, title, credit, status, detail, evidence: where };
}

// Páginas (sin repetir) de una lista de elementos marcados con `page` o `pages`.
const pagesOf = (items) => [...new Set(items.flatMap((x) => (x.pages ? x.pages : [x.page])).filter(Boolean))];

const yesNo = (credit, okMsg, failMsg, partialMsg) => (credit >= 0.999 ? okMsg : credit <= 0.001 ? failMsg : partialMsg || failMsg);
const list = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`);

/**
 * ctx = {
 *   isHttps, headers, setCookies, signals, trackers, cmp, live? ({cookies, requests, banner} del navegador real),
 *   policy: { links:[{text,href}], fetched:[{href,ok,text,reason}] },
 *   httpRedirect: 'ok' | 'fail' | 'unknown'
 * }
 */
function runChecks(ctx) {
  const checks = [];
  const add = (...args) => checks.push(makeCheck(...args));
  const { signals, policy } = ctx;

  const T = 'Transparencia e información';
  const C = 'Consentimiento';
  const R = 'Derechos del titular';
  const S = 'Seguridad';
  const L = 'Licitud y lealtad';

  /* ---------- Información clara ---------- */
  const hasPolicyLink = policy.links.length > 0;
  const readable = policy.fetched.filter((p) => p.ok && isPolicyText(p.text));
  const policyOpened = policy.fetched.some((p) => p.ok);
  const policyText = readable.map((p) => p.text).join(' ');
  const policyNorm = norm(policyText);
  const policyUnreadable = hasPolicyLink && readable.length === 0; // existe, pero no pudimos leerla

  let linkCredit = 0;
  let linkDetail = 'No encontramos un enlace a una política de privacidad o de protección de datos en el sitio ni una página con ese contenido.';
  if (hasPolicyLink && policy.unlinked) {
    // La política existe, pero nadie llega a ella desde el sitio: no es "fácil de encontrar".
    linkCredit = 0.5;
    linkDetail = 'Existe una política de privacidad, pero el sitio no tiene un enlace visible que lleve a ella.';
  } else if (hasPolicyLink) {
    linkCredit = policyOpened ? 1 : 0.5;
    linkDetail = policyOpened
      ? `Encontramos el enlace «${policy.links[0].text || 'política de privacidad'}» y la página abre correctamente.`
      : 'Encontramos un enlace a la política, pero la página no se pudo abrir.';
  }
  add('policy_link', 'info', T, 12, 'Hay una política de privacidad fácil de encontrar', linkCredit, linkDetail, policy.links.slice(0, 2).map((l) => l.href));

  const NA_POLICY = 'No pudimos leer el contenido de la política (puede cargarse con JavaScript), así que este punto no se evaluó.';
  const NO_POLICY = 'Como no hay política de privacidad disponible, esta información no se entrega a las personas.';
  const policyCheck = (id, cat, principle, weight, title, evaluate) => {
    if (policyUnreadable) return add(id, cat, principle, weight, title, null, NA_POLICY);
    if (!readable.length) return add(id, cat, principle, weight, title, 0, NO_POLICY);
    const { credit, ok, fail, partial } = evaluate();
    return add(id, cat, principle, weight, title, credit, yesNo(credit, ok, fail, partial));
  };

  policyCheck('responsible', 'info', T, 8, 'Se dice quién es el responsable de los datos', () => {
    const named = POLICY_PATTERNS.responsible.test(policyNorm);
    const contact = POLICY_PATTERNS.responsibleContact.test(policyNorm) || EMAIL.test(policyText);
    return {
      credit: (named ? 0.5 : 0) + (contact ? 0.5 : 0),
      ok: 'La política indica quién maneja los datos y cómo contactarlo.',
      fail: 'La política no deja claro quién es el responsable de los datos ni cómo contactarlo.',
      partial: named
        ? 'La política menciona al responsable, pero no vimos un dato de contacto.'
        : 'Vimos un dato de contacto, pero la política no dice claramente quién es el responsable.',
    };
  });

  policyCheck('purposes', 'info', T, 8, 'Se explica para qué se usan los datos', () => {
    const credit = POLICY_PATTERNS.purposes.test(policyNorm) ? 1 : 0;
    return { credit, ok: 'La política explica para qué se usan los datos personales.', fail: 'La política no explica con claridad para qué se usan los datos personales.' };
  });

  policyCheck('legal_basis', 'info', L, 5, 'Se explica con qué permiso o motivo legal se usan los datos', () => {
    const credit = POLICY_PATTERNS.legalBasis.test(policyNorm) ? 1 : 0;
    return { credit, ok: 'La política indica en qué se apoya para usar los datos (consentimiento, contrato u otro motivo).', fail: 'La política no indica en qué permiso o motivo legal se apoya para usar los datos.' };
  });

  policyCheck('retention', 'info', T, 5, 'Se informa por cuánto tiempo se guardan los datos', () => {
    const credit = POLICY_PATTERNS.retention.test(policyNorm) ? 1 : 0;
    return { credit, ok: 'La política informa por cuánto tiempo se conservan los datos.', fail: 'La política no informa por cuánto tiempo se guardan los datos.' };
  });

  policyCheck('recipients', 'info', T, 5, 'Se informa si los datos se comparten con otras empresas o salen del país', () => {
    const third = POLICY_PATTERNS.recipients.test(policyNorm);
    const transfer = POLICY_PATTERNS.transfers.test(policyNorm);
    return {
      credit: (third ? 0.6 : 0) + (transfer ? 0.4 : 0),
      ok: 'La política informa con quién se comparten los datos y si se envían fuera de Chile.',
      fail: 'La política no informa si los datos se comparten con terceros ni si salen de Chile.',
      partial: third
        ? 'La política habla de terceros, pero no dice si los datos salen de Chile.'
        : 'La política habla de envío al extranjero, pero no dice con quién se comparten los datos.',
    };
  });

  const identityText = `${signals.bodyText} ${policyText}`;
  const hasIdentity = RUT.test(identityText) || COMPANY.test(identityText) || /raz[oó]n social/i.test(identityText);
  add('identity_visible', 'info', T, 4, 'Se identifica a la empresa o persona dueña del sitio', hasIdentity ? 1 : 0,
    hasIdentity ? 'Vimos datos de identificación del dueño del sitio (RUT, razón social o similar).' : 'No vimos RUT, razón social ni datos similares que identifiquen al dueño del sitio.');

  /* ---------- Derechos ---------- */
  if (policyUnreadable) {
    add('rights_listed', 'rights', R, 10, 'Se explican los derechos de las personas sobre sus datos', null, NA_POLICY);
    add('rights_channel', 'rights', R, 6, 'Hay una forma concreta de pedir esos derechos', null, NA_POLICY);
    add('complaint', 'rights', R, 3, 'Se informa que se puede reclamar ante la Agencia de Protección de Datos', null, NA_POLICY);
  } else if (!readable.length) {
    add('rights_listed', 'rights', R, 10, 'Se explican los derechos de las personas sobre sus datos', 0, NO_POLICY);
    const hasContact = signals.mailtos.length > 0 || signals.links.some((l) => /contacto|contact/.test(l.textNorm));
    add('rights_channel', 'rights', R, 6, 'Hay una forma concreta de pedir esos derechos', hasContact ? 0.25 : 0,
      hasContact ? 'Hay datos de contacto en el sitio, pero no se indica que sirvan para pedir derechos sobre los datos.' : 'No vimos ninguna forma de contacto para pedir derechos sobre los datos.');
    add('complaint', 'rights', R, 3, 'Se informa que se puede reclamar ante la Agencia de Protección de Datos', 0, NO_POLICY);
  } else {
    const present = RIGHTS.filter((r) => r.re.test(policyNorm));
    const missing = RIGHTS.filter((r) => !r.re.test(policyNorm));
    const credit = present.length / RIGHTS.length;
    add('rights_listed', 'rights', R, 10, 'Se explican los derechos de las personas sobre sus datos', credit,
      yesNo(credit, 'La política explica los seis derechos: acceso, rectificación, supresión, oposición, portabilidad y bloqueo.',
        'La política no menciona ninguno de los derechos de las personas sobre sus datos.',
        `La política menciona ${present.length} de 6 derechos. No aparecen: ${list(missing.map((m) => m.label))}.`));

    const hasEmailOrForm = EMAIL.test(policyText) || /formulario/.test(policyNorm);
    const rightsMentioned = present.length > 0;
    const generalContact = signals.mailtos.length > 0 || signals.links.some((l) => /contacto|contact/.test(l.textNorm));
    const channelCredit = hasEmailOrForm && rightsMentioned ? 1 : generalContact ? 0.5 : 0;
    add('rights_channel', 'rights', R, 6, 'Hay una forma concreta de pedir esos derechos', channelCredit,
      yesNo(channelCredit, 'La política da un correo o formulario para ejercer los derechos.',
        'No vimos ninguna forma de contacto para pedir derechos sobre los datos.',
        'Hay un contacto general en el sitio, pero no se indica que sirva para pedir derechos sobre los datos.'));

    const complaintCredit = POLICY_PATTERNS.agency.test(policyNorm) ? 1 : 0;
    add('complaint', 'rights', R, 3, 'Se informa que se puede reclamar ante la Agencia de Protección de Datos', complaintCredit,
      yesNo(complaintCredit, 'La política informa que se puede reclamar ante la autoridad de protección de datos.', 'La política no menciona la posibilidad de reclamar ante la Agencia de Protección de Datos.'));
  }

  /* ---------- Permiso (formularios) ---------- */
  const allForms = signals.forms;
  // Iniciar sesión o recuperar la clave no necesita casilla de consentimiento.
  const forms = allForms.filter((f) => f.kind !== 'login');
  const externals = signals.externalForms || [];
  const extNote = externals.length
    ? ` Además hay formularios de otras empresas incrustados (${list(externals.map((e) => e.name))}) cuyo contenido no se puede revisar desde aquí.`
    : '';
  const NO_FORMS = allForms.length
    ? 'Solo encontramos formularios para iniciar sesión o recuperar la clave, que no requieren una casilla de aceptación.'
    : `No encontramos formularios que pidan datos personales en las páginas revisadas, por lo que no aplica.${extNote}`;
  if (!forms.length) {
    add('forms_inform', 'consent', C, 6, 'Los formularios avisan cómo se usarán los datos', null, NO_FORMS, pagesOf(externals));
    add('forms_checkbox', 'consent', C, 6, 'Los formularios piden aceptación expresa (casilla)', null, NO_FORMS, pagesOf(externals));
    add('forms_prechecked', 'consent', C, 3, 'Ninguna casilla de aceptación viene marcada de antemano', null, NO_FORMS, pagesOf(externals));
  } else {
    const n = forms.length;
    const informed = forms.filter((f) => f.informs).length;
    const boxed = forms.filter((f) => f.hasConsentBox).length;
    const pre = forms.filter((f) => f.hasPrecheckedBox).length;
    const one = n === 1;
    add('forms_inform', 'consent', C, 6, 'Los formularios avisan cómo se usarán los datos', informed / n,
      yesNo(informed / n,
        one ? 'El formulario que pide datos personales incluye un aviso o enlace a la política de privacidad.' : `Los ${n} formularios que piden datos personales incluyen un aviso o enlace a la política de privacidad.`,
        one ? 'El formulario que pide datos personales no avisa cómo se usarán esos datos.' : `Ninguno de los ${n} formularios que piden datos personales avisa cómo se usarán esos datos.`,
        `${informed} de ${n} formularios que piden datos personales avisan cómo se usarán esos datos.`) + extNote,
      pagesOf(forms.filter((f) => !f.informs)));
    add('forms_checkbox', 'consent', C, 6, 'Los formularios piden aceptación expresa (casilla)', boxed / n,
      yesNo(boxed / n,
        one ? 'El formulario incluye una casilla para aceptar el uso de los datos.' : `Los ${n} formularios incluyen una casilla para aceptar el uso de los datos.`,
        one ? 'El formulario no pide aceptación mediante una casilla.' : `Ninguno de los ${n} formularios pide aceptación mediante una casilla.`,
        `${boxed} de ${n} formularios piden aceptación mediante una casilla.`),
      pagesOf(forms.filter((f) => !f.hasConsentBox)));
    add('forms_prechecked', 'consent', C, 3, 'Ninguna casilla de aceptación viene marcada de antemano', pre === 0 ? 1 : 0,
      pre === 0
        ? 'Ninguna casilla de aceptación aparece ya marcada.'
        : `${pre === 1 ? '1 formulario trae' : `${pre} formularios traen`} casillas de aceptación o de publicidad ya marcadas.`,
      pagesOf(forms.filter((f) => f.hasPrecheckedBox)));
  }

  /* ---------- Cookies y seguimiento ---------- */
  const { trackers, cmp } = ctx;
  const live = ctx.live || {};
  const hasCookies = ctx.setCookies.length > 0 || (live.cookies || []).length > 0;
  const trackerNames = trackers.map((t) => t.name);
  const NO_TRACK = 'No detectamos herramientas de seguimiento en la página, por lo que no aplica.';

  // Con varias páginas se mira que el aviso esté donde de verdad hay seguimiento (no solo en la portada).
  const trackerPages = (ctx.pageInfo || []).filter((p) => p.trackers.length);
  if (!trackers.length && !cmp.present) {
    add('cmp_present', 'cookies', L, 8, 'Hay un aviso o panel para elegir sobre las cookies', null, NO_TRACK);
  } else if (!trackers.length) {
    add('cmp_present', 'cookies', L, 8, 'Hay un aviso o panel para elegir sobre las cookies', 1, 'Detectamos un aviso o panel de cookies.');
  } else if (cmp.present && trackerPages.length > 1 && trackerPages.some((p) => !p.cmp)) {
    const without = trackerPages.filter((p) => !p.cmp);
    const withBanner = trackerPages.length - without.length;
    add('cmp_present', 'cookies', L, 8, 'Hay un aviso o panel para elegir sobre las cookies', withBanner ? Math.max(0.5, withBanner / trackerPages.length) : 0.5,
      `Hay aviso de cookies, pero no lo vimos en ${without.length} de las ${trackerPages.length} páginas que usan herramientas de seguimiento (${list(trackerNames)}).`,
      without.map((p) => p.path));
  } else {
    add('cmp_present', 'cookies', L, 8, 'Hay un aviso o panel para elegir sobre las cookies', cmp.present ? 1 : 0,
      cmp.present
        ? `Detectamos un aviso o panel de cookies. Herramientas de seguimiento encontradas: ${list(trackerNames)}.`
        : `Encontramos herramientas de seguimiento (${list(trackerNames)}) pero ningún aviso o panel para elegir sobre las cookies.`,
      cmp.present ? [] : pagesOf(trackers));
  }

  if (!trackers.length) {
    add('trackers_before', 'cookies', L, 8, 'Las herramientas de seguimiento esperan el permiso antes de activarse', null, NO_TRACK);
  } else {
    const active = trackers.filter((t) => !t.blocked);
    let credit = 1;
    let detail = 'Las herramientas de seguimiento parecen quedar en espera hasta recibir el permiso.';
    if (active.length) {
      const names = list(active.map((t) => t.name));
      const verb = active.length === 1 ? 'se carga' : 'se cargan';
      credit = cmp.present ? 0.5 : 0;
      detail = cmp.present
        ? `${names} ${verb} directamente en la página; no pudimos confirmar que esperen el permiso de la persona.`
        : `${names} ${verb} apenas se abre la página, sin pedir permiso antes.`;
    }
    add('trackers_before', 'cookies', L, 8, 'Las herramientas de seguimiento esperan el permiso antes de activarse', credit, detail, pagesOf(active));
  }

  if (!cmp.present) {
    add('reject_easy', 'cookies', L, 4, 'Se pueden rechazar las cookies de forma clara', null, 'No detectamos un aviso de cookies, por lo que no aplica.');
  } else if (REJECT_TEXT.test(`${signals.bodyNorm} ${cmp.liveText || ''}`)) {
    add('reject_easy', 'cookies', L, 4, 'Se pueden rechazar las cookies de forma clara', 1, 'El aviso de cookies ofrece una opción para rechazarlas o aceptar solo las necesarias.');
  } else if (cmp.staticBanner) {
    add('reject_easy', 'cookies', L, 4, 'Se pueden rechazar las cookies de forma clara', 0, 'El aviso de cookies no muestra una opción clara para rechazarlas.');
  } else {
    add('reject_easy', 'cookies', L, 4, 'Se pueden rechazar las cookies de forma clara', null, 'El aviso de cookies se muestra con JavaScript, por lo que no pudimos comprobar sus botones.');
  }

  if (!trackers.length && !cmp.present && !hasCookies) {
    add('cookie_policy', 'cookies', T, 4, 'Existe información específica sobre las cookies', null, 'No detectamos cookies ni seguimiento, por lo que no aplica.');
  } else {
    const cookieLink = signals.links.some((l) => /cookie/.test(l.textNorm) || /cookie/.test(l.hrefNorm));
    const inPolicy = /cookies/.test(policyNorm);
    const credit = cookieLink ? 1 : inPolicy ? 0.5 : 0;
    add('cookie_policy', 'cookies', T, 4, 'Existe información específica sobre las cookies', credit,
      yesNo(credit, 'Encontramos un enlace a información sobre cookies.', 'No encontramos información sobre las cookies que usa el sitio.',
        'La política de privacidad menciona las cookies, pero no hay una página o enlace específico sobre ellas.'));
  }

  /* ---------- Seguridad ---------- */
  let httpsDetail = 'El sitio funciona sin conexión cifrada: los datos que se escriben pueden ser vistos por terceros en el camino.';
  if (ctx.isHttps) httpsDetail = 'El sitio usa una conexión cifrada con certificado válido.';
  if (ctx.isHttps && ctx.tlsInvalid) httpsDetail = 'El certificado de seguridad del sitio no es válido o está vencido: los navegadores muestran una advertencia a quienes entran.';
  add('https', 'security', S, 10, 'La conexión del sitio es segura (HTTPS)', ctx.isHttps && !ctx.tlsInvalid ? 1 : 0, httpsDetail);

  const redirectMap = {
    ok: [1, 'Quien entra por la versión sin cifrar es llevado automáticamente a la versión segura.'],
    fail: [0, 'La versión sin cifrar del sitio sigue abierta y no lleva automáticamente a la versión segura.'],
    unknown: [null, 'No pudimos comprobar qué pasa al entrar por la versión sin cifrar.'],
  };
  // Sin HTTPS estos dos puntos no tienen sentido y ya quedan reflejados en el punto anterior.
  const NO_HTTPS = 'No aplica porque el sitio no usa HTTPS (ya se indica en el punto anterior).';
  const [rCredit, rDetail] = redirectMap[ctx.httpRedirect] || redirectMap.unknown;
  add('http_redirect', 'security', S, 4, 'Quien entra por la versión insegura es llevado a la segura',
    ctx.isHttps ? rCredit : null, ctx.isHttps ? rDetail : NO_HTTPS);

  const h = ctx.headers || {};
  const hsts = /max-age=\d+/i.test(h['strict-transport-security'] || '');
  add('hsts', 'security', S, 4, 'El navegador recuerda usar siempre la versión segura', ctx.isHttps ? (hsts ? 1 : 0) : null,
    ctx.isHttps
      ? (hsts ? 'El sitio le indica al navegador que use siempre la versión segura.' : 'El sitio no le indica al navegador que use siempre la versión segura.')
      : NO_HTTPS);

  const csp = h['content-security-policy'] || '';
  const hp = [
    { ok: !!csp, w: 2, label: 'política de contenido permitido' },
    { ok: /nosniff/i.test(h['x-content-type-options'] || ''), w: 1, label: 'bloqueo de archivos disfrazados' },
    { ok: !!h['x-frame-options'] || /frame-ancestors/i.test(csp), w: 1, label: 'protección contra páginas incrustadas' },
    { ok: !!h['referrer-policy'], w: 1, label: 'control de la información de origen al navegar' },
  ];
  const hpCredit = hp.reduce((a, x) => a + (x.ok ? x.w : 0), 0) / 5;
  add('browser_headers', 'security', S, 5, 'El sitio activa protecciones básicas del navegador', hpCredit,
    yesNo(hpCredit, 'El sitio activa las cuatro protecciones básicas del navegador que revisamos.',
      'El sitio no activa ninguna de las protecciones básicas del navegador que revisamos.',
      `El sitio activa ${hp.filter((x) => x.ok).length} de 4 protecciones básicas. Faltan: ${list(hp.filter((x) => !x.ok).map((x) => x.label))}.`));

  // Las que entrega el servidor se juzgan por sus marcas. Las que crea JavaScript no pueden ser HttpOnly, así que no se les exige.
  const flagCookies = ctx.setCookies.length
    ? ctx.setCookies
    : (live.cookies || []).filter((c) => c.httpOnly).map((c) => `${c.name}=1; HttpOnly${c.secure ? '; Secure' : ''}`);
  if (!flagCookies.length) {
    add('cookie_flags', 'security', S, 3, 'Las cookies del sitio viajan con protección', null, 'El sitio no entrega cookies al abrir la página principal, por lo que no aplica.');
  } else {
    const protectedCookies = flagCookies.filter((c) => (!ctx.isHttps || /;\s*secure/i.test(c)) && /;\s*httponly/i.test(c)).length;
    const credit = protectedCookies / flagCookies.length;
    const total = flagCookies.length;
    add('cookie_flags', 'security', S, 3, 'Las cookies del sitio viajan con protección', credit,
      yesNo(credit,
        total === 1 ? 'La cookie del sitio incluye las marcas de protección.' : `Las ${total} cookies del sitio incluyen las marcas de protección.`,
        total === 1 ? 'La cookie del sitio no incluye las marcas de protección.' : `Ninguna de las ${total} cookies del sitio incluye las marcas de protección.`,
        `${protectedCookies} de ${total} cookies del sitio incluyen las marcas de protección.`));
  }

  if (!ctx.isHttps) {
    add('mixed_content', 'security', S, 3, 'Todo el contenido se carga de forma segura', null, 'No aplica porque el sitio no usa HTTPS.');
  } else {
    add('mixed_content', 'security', S, 3, 'Todo el contenido se carga de forma segura', signals.mixedContent === 0 ? 1 : 0,
      signals.mixedContent === 0
        ? 'Todo el contenido de la página se carga por conexión cifrada.'
        : `${signals.mixedContent === 1 ? '1 elemento del sitio se carga' : `${signals.mixedContent} elementos del sitio se cargan`} sin cifrar.`,
      signals.mixedPages || []);
  }

  if (policyUnreadable) {
    add('security_text', 'security', S, 3, 'La política menciona medidas para proteger los datos', null, NA_POLICY);
  } else if (!readable.length) {
    add('security_text', 'security', S, 3, 'La política menciona medidas para proteger los datos', 0, NO_POLICY);
  } else {
    const credit = POLICY_PATTERNS.security.test(policyNorm) ? 1 : 0;
    add('security_text', 'security', S, 3, 'La política menciona medidas para proteger los datos', credit,
      yesNo(credit, 'La política menciona medidas para proteger la seguridad y confidencialidad de los datos.', 'La política no menciona medidas para proteger la seguridad y confidencialidad de los datos.'));
  }

  return checks;
}

/* ------------------------------------------------------------------ */
/* Puntaje                                                             */
/* ------------------------------------------------------------------ */

function scoreOf(checks) {
  const applicable = checks.filter((c) => c.credit !== null);
  const total = applicable.reduce((a, c) => a + c.weight, 0);
  if (!total) return null;
  const got = applicable.reduce((a, c) => a + c.weight * c.credit, 0);
  return Math.round((100 * got) / total);
}

function levelOf(score) {
  if (score === null) return { key: 'unknown', label: 'No se pudo calcular' };
  if (score >= 95) return { key: 'very-high', label: 'Cumplimiento muy alto' };
  if (score >= 80) return { key: 'high', label: 'Cumplimiento alto' };
  if (score >= 60) return { key: 'medium', label: 'Cumplimiento medio' };
  if (score >= 40) return { key: 'low', label: 'Cumplimiento bajo' };
  return { key: 'very-low', label: 'Cumplimiento muy bajo' };
}

function summarize(checks) {
  const score = scoreOf(checks);
  const allWeight = checks.reduce((a, c) => a + c.weight, 0);
  const reviewedWeight = checks.filter((c) => c.credit !== null).reduce((a, c) => a + c.weight, 0);

  const categories = Object.entries(CATEGORIES).map(([key, name]) => {
    const items = checks.filter((c) => c.category === key);
    return { key, name, score: scoreOf(items), items };
  });
  const counts = { ok: 0, partial: 0, fail: 0, na: 0 };
  checks.forEach((c) => { counts[c.status] += 1; });

  return {
    score,
    level: levelOf(score),
    coverage: allWeight ? Math.round((100 * reviewedWeight) / allWeight) : 0,
    categories,
    counts,
  };
}

module.exports = {
  extractSignals, detectTrackers, detectConsentManager, findPolicyLinks, mergeSignals, mergeTrackers, isPolicyText,
  runChecks, summarize, scoreOf, levelOf, norm, CATEGORIES,
};
