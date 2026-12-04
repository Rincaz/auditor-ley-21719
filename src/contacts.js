'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadKey, open, seal } = require('./secure');

const STATUSES = ['pending', 'contacted', 'closed'];
const DAY = 24 * 3600 * 1000;

/**
 * Solicitudes de contacto: personas que, al terminar una revisión, pidieron que les ayuden a cumplir la ley.
 * Se guardan cifradas como el resto de data/ y las ve solo el administrador.
 */
class ContactRequests {
  constructor(file, { retentionMs = 0, key = loadKey() } = {}) {
    this.file = file;
    this.retentionMs = Number(retentionMs) || 0;
    this.key = key;
    this.records = [];
    this.queue = Promise.resolve();
    this.load();
  }

  load() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.file)) return;
    const { text, migrated } = open(this.file, this.key, path.basename(this.file));
    const parsed = JSON.parse(text || '{}');
    this.records = Array.isArray(parsed.records) ? parsed.records : [];
    if (migrated) this.persistSync();
  }

  persistSync() {
    const wrapped = seal(JSON.stringify({ version: 1, records: this.records }, null, 2), this.key, path.basename(this.file));
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, wrapped, { mode: 0o600, flag: 'w' });
    try { fs.chmodSync(this.file, 0o600); } catch { /* en Windows no aplica */ }
  }

  async persist() {
    this.queue = this.queue.then(() => this.persistSync());
    await this.queue;
  }

  /**
   * Agrega una solicitud. Si la misma persona ya pidió contacto por el mismo sitio en las últimas 24 horas
   * y sigue pendiente, no se duplica: devuelve { record, duplicate: true }.
   */
  add(entry, now = new Date()) {
    const email = String(entry.email || '').trim().toLowerCase();
    const site = String(entry.site || entry.host || '');
    const recent = this.records.find((r) => r.email === email && r.site === site && r.status === 'pending' && now - Date.parse(r.at) < DAY);
    if (recent) return { record: recent, duplicate: true };
    const record = {
      id: crypto.randomUUID(),
      name: String(entry.name || '').trim(),
      email,
      phone: entry.phone || null,
      company: entry.company || null, // { rut, name } si la cuenta tiene empresa
      host: String(entry.host || ''),
      site,
      score: Number.isFinite(entry.score) ? entry.score : null,
      message: entry.message ? String(entry.message).slice(0, 500) : '',
      source: entry.source === 'user' ? 'user' : 'visitor',
      status: 'pending',
      at: now.toISOString(),
      handledAt: null,
    };
    this.records.push(record);
    return { record, duplicate: false };
  }

  /** Más recientes primero, con las pendientes arriba. */
  all() {
    const rank = { pending: 0, contacted: 1, closed: 2 };
    return [...this.records].sort((a, b) => (rank[a.status] - rank[b.status]) || b.at.localeCompare(a.at));
  }

  setStatus(id, status, now = new Date()) {
    if (!STATUSES.includes(status)) return null;
    const rec = this.records.find((r) => r.id === id);
    if (!rec) return null;
    rec.status = status;
    rec.handledAt = status === 'pending' ? null : now.toISOString();
    return rec;
  }

  pendingCount() {
    return this.records.filter((r) => r.status === 'pending').length;
  }

  find(email) {
    const target = String(email || '').trim().toLowerCase();
    return this.records.filter((r) => r.email === target);
  }

  deleteByEmail(email) {
    const target = String(email || '').trim().toLowerCase();
    const before = this.records.length;
    this.records = this.records.filter((r) => r.email !== target);
    return before - this.records.length;
  }

  purge(now = Date.now()) {
    if (!(this.retentionMs > 0)) return 0;
    const before = this.records.length;
    this.records = this.records.filter((r) => now - Date.parse(r.at) < this.retentionMs);
    return before - this.records.length;
  }
}

module.exports = { ContactRequests, STATUSES };
