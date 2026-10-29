'use strict';

const fs = require('node:fs');
const path = require('node:path');
const log = require('./logger');
const secure = require('./secure');

const HISTORY_LIMIT = 50;

/**
 * Registro persistente de los sitios analizados.
 * Guarda solo datos del sitio (dirección, fechas, puntajes y último resultado); nunca datos de quien consulta.
 * Se escribe en un archivo JSON de forma atómica (archivo temporal + rename).
 */
class Registry {
  constructor(file, { cooldownMs, retentionMs, key = secure.loadKey() }) {
    this.file = file;
    this.key = key;
    this.label = path.basename(file);
    this.cooldownMs = cooldownMs;
    this.retentionMs = retentionMs;
    this.sites = new Map();
    this.inflight = new Set();
    this.queue = Promise.resolve();
    this.load();
  }

  /** Clave por sitio: sin "www." ni mayúsculas; el puerto solo si no es el estándar. */
  static keyFor(url) {
    const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    const port = url.port && url.port !== '80' && url.port !== '443' ? `:${url.port}` : '';
    return `${host}${port}`;
  }

  load() {
    try {
      const { text, migrated } = secure.open(this.file, this.key, this.label);
      const raw = JSON.parse(text);
      Object.entries(raw.sites || {}).forEach(([key, rec]) => this.sites.set(key, rec));
      if (migrated) this.persist(); // estaba en texto plano: se reescribe cifrado
    } catch (err) {
      if (err.code !== 'ENOENT') {
        log.error('registry_load_failed', { message: err.message });
        throw err; // no seguir ni sobrescribir un archivo que no se pudo leer
      }
    }
    this.purge();
  }

  /** Copia de todos los sitios registrados (para el panel de administración). */
  list() {
    return [...this.sites.values()];
  }

  get(key) {
    return this.sites.get(key) || null;
  }

  /** Si el sitio se analizó hace menos del tiempo mínimo, devuelve su registro y cuándo podrá repetirse. */
  cooldown(key, now = Date.now()) {
    const rec = this.get(key);
    if (!rec) return null;
    const next = Date.parse(rec.lastAt) + this.cooldownMs;
    return next > now ? { record: rec, nextAllowedAt: new Date(next).toISOString() } : null;
  }

  /** Reserva el sitio mientras se analiza, para que dos solicitudes simultáneas no lo analicen dos veces. */
  begin(key) {
    if (this.inflight.has(key)) return false;
    this.inflight.add(key);
    return true;
  }

  end(key) {
    this.inflight.delete(key);
  }

  record(key, result, now = new Date()) {
    const prev = this.get(key);
    const at = now.toISOString();
    const rec = {
      host: key,
      count: (prev ? prev.count : 0) + 1,
      firstAt: prev ? prev.firstAt : at,
      lastAt: at,
      history: [...(prev ? prev.history : []), { at, score: result.score }].slice(-HISTORY_LIMIT),
      lastResult: result,
    };
    this.sites.set(key, rec);
    this.persist();
    return rec;
  }

  /** Elimina sitios sin actividad dentro del plazo de conservación. Devuelve cuántos eliminó. */
  purge(now = Date.now()) {
    let removed = 0;
    for (const [key, rec] of this.sites) {
      if (now - Date.parse(rec.lastAt) > this.retentionMs) {
        this.sites.delete(key);
        removed += 1;
      }
    }
    if (removed) this.persist();
    return removed;
  }

  persist() {
    this.queue = this.queue.then(() => this.write()).catch((err) => log.error('registry_write_failed', { message: err.message }));
    return this.queue;
  }

  async write() {
    const tmp = `${this.file}.tmp`;
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    await fs.promises.writeFile(tmp, secure.seal(JSON.stringify({ version: 1, sites: Object.fromEntries(this.sites) }), this.key, this.label), { mode: 0o600 });
    await fs.promises.rename(tmp, this.file);
  }
}

module.exports = { Registry };
