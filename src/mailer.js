'use strict';

const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const log = require('./logger');

/**
 * Envío de correo sin dependencias (cliente SMTP mínimo). Proveedores (MAIL_PROVIDER):
 *  - smtp   : producción. Gmail: SMTP_USER=tucuenta@gmail.com y SMTP_PASS=<contraseña de aplicación>.
 *             Valores por defecto: smtp.gmail.com, puerto 465 (TLS directo). Con 587 usa STARTTLS.
 *  - console: desarrollo. Avisa en el log que el correo se "envió", sin guardar destinatario ni contenido.
 *  - memory : pruebas automáticas. Deja los mensajes en `outbox`.
 * Sin MAIL_PROVIDER: smtp si hay SMTP_USER y SMTP_PASS; si no, console.
 */
const outbox = [];

function providerName() {
  const wanted = String(process.env.MAIL_PROVIDER || '').toLowerCase();
  if (['smtp', 'console', 'memory'].includes(wanted)) return wanted;
  return process.env.SMTP_USER && process.env.SMTP_PASS ? 'smtp' : 'console';
}

class MailError extends Error {}

const EMAIL = /^[^\s@<>",;:]+@[^\s@<>",;:]+\.[^\s@<>",;:]+$/;
const clean = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim();

/** Arma el mensaje MIME (texto + adjuntos en base64). Rechaza saltos de línea en cabeceras. */
function buildMessage({ from, to, subject, text, attachments = [] }) {
  const fromAddress = (clean(from).match(/<([^>]+)>/) || [null, clean(from)])[1];
  if (!EMAIL.test(to) || !EMAIL.test(fromAddress)) throw new MailError('Dirección de correo no válida.');
  const boundary = `=_${crypto.randomBytes(12).toString('hex')}`;
  const b64 = (buf) => Buffer.from(buf).toString('base64').replace(/(.{76})/g, '$1\r\n');
  const lines = [
    `From: ${clean(from)}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(clean(subject)).toString('base64')}?=`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@${fromAddress.split('@')[1]}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(Buffer.from(String(text), 'utf8')),
  ];
  for (const a of attachments) {
    lines.push(
      `--${boundary}`,
      `Content-Type: ${a.type}; name="${clean(a.filename).replace(/"/g, '')}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${clean(a.filename).replace(/"/g, '')}"`,
      '',
      b64(a.content),
    );
  }
  lines.push(`--${boundary}--`, '');
  return lines.join('\r\n');
}

/** Cliente SMTP: lee respuestas (de una o varias líneas) y envía comandos en orden. */
class Smtp {
  constructor(socket) {
    this.buffer = '';
    this.waiters = [];
    this.attach(socket);
  }

  attach(socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (d) => { this.buffer += d; this.flush(); });
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => this.fail(new MailError('El servidor de correo cerró la conexión.')));
  }

  fail(err) {
    this.error = err;
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  flush() {
    // Una respuesta termina en la línea "NNN texto" (sin guion tras el código).
    const m = this.buffer.match(/^(?:\d{3}-.*\r?\n)*\d{3} .*\r?\n/);
    if (!m || !this.waiters.length) return;
    this.buffer = this.buffer.slice(m[0].length);
    this.waiters.shift().resolve({ code: Number(m[0].slice(0, 3)), text: m[0] });
    this.flush();
  }

  reply() {
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }); this.flush(); });
  }

  async expect(ok, what) {
    const r = await this.reply();
    if (!ok.includes(r.code)) throw new MailError(`SMTP rechazó ${what} (${r.code}).`);
    return r;
  }

  async command(line, ok, what) {
    this.socket.write(`${line}\r\n`);
    return this.expect(ok, what);
  }
}

function connect({ host, port, security, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => reject(new MailError(`No se pudo conectar al servidor de correo: ${e.message}`));
    const socket = security === 'tls'
      ? tls.connect({ host, port, servername: host }, () => resolve(socket))
      : net.connect({ host, port }, () => resolve(socket));
    socket.setTimeout(timeoutMs, () => { socket.destroy(); reject(new MailError('El servidor de correo no respondió a tiempo.')); });
    socket.once('error', onErr);
  });
}

async function sendSmtp(message, settings = {}) {
  const host = settings.host || process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(settings.port || process.env.SMTP_PORT || 465);
  const user = settings.user || process.env.SMTP_USER;
  // Google muestra la contraseña de aplicación en grupos separados por espacios: se ignoran
  const pass = String(settings.pass || process.env.SMTP_PASS || '').replace(/\s+/g, '');
  // 'none' (sin cifrado) solo se acepta hacia localhost, para pruebas.
  let security = settings.security || process.env.SMTP_SECURITY || (port === 465 ? 'tls' : 'starttls');
  if (security === 'none' && !['127.0.0.1', 'localhost'].includes(host)) security = 'starttls';
  if (!user || !pass) throw new MailError('Falta configurar SMTP_USER y SMTP_PASS.');

  const socket = await connect({ host, port, security, timeoutMs: 20000 });
  const smtp = new Smtp(socket);
  try {
    await smtp.expect([220], 'la conexión');
    await smtp.command('EHLO auditor.local', [250], 'EHLO');
    if (security === 'starttls') {
      await smtp.command('STARTTLS', [220], 'STARTTLS');
      socket.removeAllListeners('data');
      socket.removeAllListeners('close');
      const secured = tls.connect({ socket, servername: host });
      await new Promise((res, rej) => { secured.once('secureConnect', res); secured.once('error', rej); });
      smtp.attach(secured);
      await smtp.command('EHLO auditor.local', [250], 'EHLO');
    }
    const auth = Buffer.from(`\0${user}\0${pass}`).toString('base64');
    await smtp.command(`AUTH PLAIN ${auth}`, [235], 'la autenticación (revisa SMTP_USER y SMTP_PASS)');
    await smtp.command(`MAIL FROM:<${message.from}>`, [250], 'el remitente');
    await smtp.command(`RCPT TO:<${message.to}>`, [250, 251], 'el destinatario');
    await smtp.command('DATA', [354], 'DATA');
    // Dot-stuffing: una línea que empieza con "." se duplica para no cortar el mensaje.
    smtp.socket.write(`${message.body.replace(/^\./gm, '..')}\r\n.\r\n`);
    await smtp.expect([250], 'el mensaje');
    smtp.socket.write('QUIT\r\n');
  } finally {
    smtp.socket.destroy();
  }
}

/**
 * @param {{to:string, subject:string, text:string, attachments?:Array<{filename:string,type:string,content:Buffer}>}} mail
 */
async function sendMail(mail, settings = {}) {
  const from = settings.from || process.env.SMTP_FROM || process.env.SMTP_USER || 'auditor@localhost.local';
  const provider = providerName();
  if (provider === 'memory') {
    outbox.push({ ...mail, from });
    return { simulated: false };
  }
  if (provider === 'console') {
    // Nunca se registran destinatario ni contenido.
    log.warn('mail_simulated', { note: 'Correo simulado: faltan SMTP_USER y SMTP_PASS en .env (o MAIL_PROVIDER=console). No se envió nada.' });
    return { simulated: true };
  }
  const fromAddress = (from.match(/<([^>]+)>/) || [null, from])[1];
  const body = buildMessage({ from, to: mail.to, subject: mail.subject, text: mail.text, attachments: mail.attachments });
  await sendSmtp({ from: fromAddress, to: mail.to, body }, settings);
  return { simulated: false };
}

module.exports = { sendMail, sendSmtp, buildMessage, providerName, outbox, MailError, EMAIL };
