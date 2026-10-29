'use strict';

/**
 * Lector de HTML liviano y tolerante (sin dependencias).
 * No pretende ser un parser completo del estándar: construye un árbol suficiente
 * para detectar enlaces, formularios, scripts y texto visible.
 */

const VOID = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title']);
const IMPLIED_CLOSE = new Set(['p', 'li', 'option', 'dt', 'dd', 'tr', 'td', 'th']);
const SKIP_TEXT = new Set(['script', 'style', 'template', 'noscript']);

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ',
  uuml: 'ü', iquest: '¿', iexcl: '¡', copy: '©', reg: '®', ndash: '–', mdash: '—', hellip: '…',
};

function decode(s) {
  if (!s || s.indexOf('&') === -1) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, e) ? ENTITIES[e] : match;
  });
}

function makeElement(tag, attrs, parent) {
  return { type: 'element', tag, attrs, children: [], parent };
}

const WS = /\s/;

/** Lee `<tag a="b" c>` desde la posición `lt`; respeta comillas dentro de los atributos. */
function scanStartTag(s, lt) {
  const n = s.length;
  let i = lt + 1;
  let j = i;
  while (j < n && !/[\s/>]/.test(s[j])) j += 1;
  const name = s.slice(i, j).toLowerCase();
  const attrs = Object.create(null);
  i = j;

  while (i < n) {
    while (i < n && WS.test(s[i])) i += 1;
    if (i >= n) break;
    if (s[i] === '>') return { name, attrs, selfClosing: false, end: i + 1 };
    if (s[i] === '/') {
      if (s[i + 1] === '>') return { name, attrs, selfClosing: true, end: i + 2 };
      i += 1;
      continue;
    }
    let k = i;
    while (k < n && !/[\s=>/]/.test(s[k])) k += 1;
    const attrName = s.slice(i, k).toLowerCase();
    i = k;
    while (i < n && WS.test(s[i])) i += 1;
    let value = '';
    if (s[i] === '=') {
      i += 1;
      while (i < n && WS.test(s[i])) i += 1;
      if (s[i] === '"' || s[i] === "'") {
        const quote = s[i];
        const close = s.indexOf(quote, i + 1);
        value = s.slice(i + 1, close === -1 ? n : close);
        i = close === -1 ? n : close + 1;
      } else {
        let k2 = i;
        while (k2 < n && !/[\s>]/.test(s[k2])) k2 += 1;
        value = s.slice(i, k2);
        i = k2;
      }
    }
    if (attrName && !(attrName in attrs)) attrs[attrName] = decode(value);
  }
  return { name, attrs, selfClosing: false, end: n };
}

function parse(html) {
  const lower = html.toLowerCase();
  const root = makeElement('#root', Object.create(null), null);
  const n = html.length;
  let cur = root;
  let i = 0;

  const pushText = (t) => {
    if (t) cur.children.push({ type: 'text', text: decode(t), parent: cur });
  };
  const closeTag = (name) => {
    for (let node = cur; node && node !== root; node = node.parent) {
      if (node.tag === name) {
        cur = node.parent;
        return;
      }
    }
  };

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) pushText(html.slice(i, lt));

    const c = html[lt + 1];
    if (html.startsWith('<!--', lt)) {
      const e = html.indexOf('-->', lt + 4);
      i = e === -1 ? n : e + 3;
      continue;
    }
    if (c === '!' || c === '?') {
      const e = html.indexOf('>', lt);
      i = e === -1 ? n : e + 1;
      continue;
    }
    if (c === '/') {
      const e = html.indexOf('>', lt);
      const m = /^<\/([a-z][a-z0-9:-]*)/i.exec(html.slice(lt, lt + 64));
      if (m) closeTag(m[1].toLowerCase());
      i = e === -1 ? n : e + 1;
      continue;
    }
    if (!c || !/[a-z]/i.test(c)) {
      pushText('<');
      i = lt + 1;
      continue;
    }

    const tag = scanStartTag(html, lt);
    if (IMPLIED_CLOSE.has(tag.name) && cur.tag === tag.name && cur.parent) cur = cur.parent;
    const node = makeElement(tag.name, tag.attrs, cur);
    cur.children.push(node);

    if (RAW_TEXT.has(tag.name) && !tag.selfClosing) {
      const close = lower.indexOf(`</${tag.name}`, tag.end);
      const contentEnd = close === -1 ? n : close;
      node.raw = html.slice(tag.end, contentEnd);
      if (tag.name === 'title' || tag.name === 'textarea') {
        node.children.push({ type: 'text', text: decode(node.raw), parent: node });
      }
      const gt = html.indexOf('>', contentEnd);
      i = gt === -1 ? n : gt + 1;
      continue;
    }
    if (!VOID.has(tag.name) && !tag.selfClosing) cur = node;
    i = tag.end;
  }
  return root;
}

/** Recorrido en profundidad sin recursión. Si `fn` devuelve false, no entra en los hijos. */
function walk(root, fn) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (node.type !== 'element') continue;
    if (fn(node) === false) continue;
    for (let k = node.children.length - 1; k >= 0; k -= 1) stack.push(node.children[k]);
  }
}

function findAll(root, predicate) {
  const out = [];
  walk(root, (node) => {
    if (predicate(node)) out.push(node);
  });
  return out;
}

function byTag(root, ...tags) {
  const set = new Set(tags);
  return findAll(root, (node) => set.has(node.tag));
}

/** Texto visible de un nodo (sin scripts ni estilos), con espacios colapsados. */
function text(node) {
  const parts = [];
  const stack = [node];
  while (stack.length) {
    const cur = stack.pop();
    if (cur.type === 'text') {
      parts.push(cur.text);
    } else if (!SKIP_TEXT.has(cur.tag) || cur === node) {
      for (let k = cur.children.length - 1; k >= 0; k -= 1) stack.push(cur.children[k]);
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function closest(node, tag) {
  for (let cur = node.parent; cur; cur = cur.parent) if (cur.tag === tag) return cur;
  return null;
}

module.exports = { parse, walk, findAll, byTag, text, closest, decode };
