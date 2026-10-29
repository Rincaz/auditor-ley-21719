'use strict';

const fs = require('node:fs');
const path = require('node:path');
const log = require('./logger');
const secure = require('./secure');

/**
 * Registro de consultas: quién (nombre y correo) pidió revisar qué sitio y cuándo.
 * Son datos personales: se guardan con permisos restringidos, se eliminan al vencer el plazo de
 * conservación y pueden exportarse o suprimirse por correo (derechos de acceso y supresión).
 */
class Consultations {
  constructor(file, { retentionMs, key = secure.loadKey() }) {
    this.file = file;
    this.key = key;
    this.label = path.basename(file);
    this.retentionMs = retentionMs;
    this.records = [];
    this.queue = Promise.resolve();
    this.load();
  }

  load() {
    try {
      const { text, migrated } = secure.open(this.file, this.key, this.label);
      const raw = JSON.parse(text);
      this.records = Array.isArray(raw.records) ? raw.records : [];
      if (migrated) this.persist(); // estaba en texto plano: se reescribe cifrado
    } catch (err) {
      if (err.code !== 'ENOENT') {
        log.error('consultas_load_failed', { message: err.message });
        throw err; // no seguir ni sobrescribir un archivo que no se pudo leer
      }
    }
    this.purge();
  }

  add({ name, email, host, site }, now = new Date()) {
    this.records.push({ at: now.toISOString(), host, site, name, email });
    this.persist();
  }

  all() {
    return this.records.slice();
  }

  find(email) {
    const key = String(email).trim().toLowerCase();
    return this.records.filter((r) => r.email === key);
  }

  deleteByEmail(email) {
    const key = String(email).trim().toLowerCase();
    const before = this.records.length;
    this.records = this.records.filter((r) => r.email !== key);
    const removed = before - this.records.length;
    if (removed) this.persist();
    return removed;
  }

  purge(now = Date.now()) {
    const before = this.records.length;
    this.records = this.records.filter((r) => now - Date.parse(r.at) <= this.retentionMs);
    const removed = before - this.records.length;
    if (removed) this.persist();
    return removed;
  }

  persist() {
    this.queue = this.queue.then(() => this.write()).catch((err) => log.error('consultas_write_failed', { message: err.message }));
    return this.queue;
  }

  async write() {
    const tmp = `${this.file}.tmp`;
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    await fs.promises.writeFile(tmp, secure.seal(JSON.stringify({ version: 1, records: this.records }), this.key, this.label), { mode: 0o600 });
    await fs.promises.rename(tmp, this.file);
  }
}

module.exports = { Consultations };
