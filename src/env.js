'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Carga un archivo .env (CLAVE=valor) sin dependencias. Las variables ya definidas en el
 * entorno tienen prioridad, así que en producción se puede seguir usando el panel del hosting.
 */
function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let value = m[2];
    const quoted = value.match(/^(["'])(.*)\1$/);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, ''); // comentario al final de la línea
    out[m[1]] = value;
  }
  return out;
}

function loadEnv(file = path.resolve(__dirname, '..', '.env')) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  for (const [key, value] of Object.entries(parseEnv(text))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return true;
}

module.exports = { loadEnv, parseEnv };
