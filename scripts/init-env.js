'use strict';
// Crea .env con una DATA_KEY nueva si no existe. Nunca sobrescribe un .env existente
// (cambiar la clave dejaría ilegibles los datos ya cifrados).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const file = path.resolve(__dirname, '..', '.env');
if (fs.existsSync(file)) {
  console.log('Ya existe .env: no se modificó.');
  process.exit(0);
}
const example = fs.readFileSync(path.resolve(__dirname, '..', '.env.example'), 'utf8');
const content = example.replace(/^DATA_KEY=.*$/m, `DATA_KEY=${crypto.randomBytes(32).toString('hex')}`);
fs.writeFileSync(file, content, { mode: 0o600 });
console.log('Se creó .env con una DATA_KEY nueva. Complétalo con los datos del responsable (OPERATOR_*) y respáldalo.');
