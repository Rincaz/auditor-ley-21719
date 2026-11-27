'use strict';

const log = require('./logger');

/**
 * Envío de SMS para el segundo factor. Proveedores:
 *  - twilio : producción. Requiere TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN y TWILIO_FROM
 *             (o TWILIO_MESSAGING_SERVICE_SID).
 *  - console: desarrollo. Imprime SOLO el código en la consola del servidor (nunca el teléfono).
 *  - memory : pruebas automáticas. Deja los mensajes en `outbox`.
 * Si no se define SMS_PROVIDER se usa twilio cuando hay credenciales y console si no.
 */
const outbox = [];

function providerName() {
  const wanted = String(process.env.SMS_PROVIDER || '').toLowerCase();
  if (['twilio', 'console', 'memory'].includes(wanted)) return wanted;
  return process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN ? 'twilio' : 'console';
}

async function sendTwilio(to, body) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM;
  const service = process.env.TWILIO_MESSAGING_SERVICE_SID;
  if (!sid || !token || (!from && !service)) throw new Error('Twilio no está configurado (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN y TWILIO_FROM).');

  const form = new URLSearchParams({ To: to, Body: body });
  if (service) form.set('MessagingServiceSid', service);
  else form.set('From', from);

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form,
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch { /* sin cuerpo */ }
    throw new Error(`Twilio respondió ${res.status}${detail ? `: ${detail}` : ''}`);
  }
}

/** Envía el código. Lanza error si el proveedor falla: el llamador no debe dar por enviado el código. */
async function sendCode(phone, code) {
  const body = `Tu código de Auditor Ley 21.719 es ${code}. Vence en 5 minutos. No lo compartas con nadie.`;
  const provider = providerName();
  if (provider === 'memory') {
    outbox.push({ to: phone, body, code });
  } else if (provider === 'console') {
    // Solo desarrollo: sin teléfono en los registros.
    console.log(`\n[SMS de desarrollo] Código de verificación: ${code}\n`);
  } else {
    await sendTwilio(phone, body);
  }
  log.info('sms_sent', { provider });
}

module.exports = { sendCode, providerName, outbox };
