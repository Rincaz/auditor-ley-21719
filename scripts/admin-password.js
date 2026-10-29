'use strict';
// Define el usuario y la contraseña de administrador en .env (guarda solo el hash de la contraseña).
// Uso: node scripts/admin-password.js [usuario]
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { hashPassword } = require('../src/admin');

const envFile = path.resolve(__dirname, '..', '.env');

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer);
    });
  });
}

function setVar(text, key, value) {
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(text)) return text.replace(re, () => line);
  return `${text.replace(/\s*$/, '\n')}${line}\n`;
}

(async () => {
  const user = (process.argv[2] || (await ask('Usuario administrador: '))).trim();
  if (!/^[A-Za-z0-9._@-]{3,64}$/.test(user)) throw new Error('El usuario debe tener entre 3 y 64 caracteres (letras, números, . _ @ -).');
  const pass = await ask('Contraseña (mínimo 12 caracteres): ', { hidden: true });
  if (pass.length < 12) throw new Error('La contraseña debe tener al menos 12 caracteres.');
  const again = await ask('Repite la contraseña: ', { hidden: true });
  if (pass !== again) throw new Error('Las contraseñas no coinciden.');

  let text = '';
  try { text = fs.readFileSync(envFile, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  text = setVar(setVar(text, 'ADMIN_USER', user), 'ADMIN_PASSWORD_HASH', hashPassword(pass));
  fs.writeFileSync(envFile, text, { mode: 0o600 });
  console.log(`Listo: se guardó el usuario "${user}" y el hash de la contraseña en .env. Reinicia el servidor y entra en /admin.`);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
