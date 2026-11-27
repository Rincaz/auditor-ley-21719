'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadKey, open, seal } = require('./secure');

class Consultations {
  constructor(file, { retentionMs = 30 * 24 * 60 * 60 * 1000, key = loadKey() } = {}) {
    this.file = file;
    this.retentionMs = Number(retentionMs) || 0;
    this.key = key;
    this.records = [];
    this.queue = Promise.resolve();
    this.load();
  }

  load() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.file)) {
      this.records = [];
      return;
    }

    const { text, migrated } = open(this.file, this.key, path.basename(this.file));
    const parsed = JSON.parse(text || '{}');
    this.records = Array.isArray(parsed.records) ? parsed.records : [];
    if (migrated) this.persistSync();
  }

  persistSync() {
    const payload = JSON.stringify({ records: this.records }, null, 2);
    const wrapped = seal(payload, this.key, path.basename(this.file));
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, wrapped, { mode: 0o600, flag: 'w' });
    try { fs.chmodSync(this.file, 0o600); } catch {}
  }

  async persist() {
    this.queue = this.queue.then(() => {
      this.persistSync();
    });
    await this.queue;
  }

  add(entry, at = new Date()) {
    const name = String(entry && entry.name ? entry.name : '').trim();
    const email = String(entry && entry.email ? entry.email : '').trim().toLowerCase();
    const host = String(entry && entry.host ? entry.host : '').trim();
    const site = entry && entry.site ? String(entry.site) : host.replace(/^www\./i, '');
    if (!name || !email || !host) return null;

    const rec = {
      name,
      email,
      host,
      site,
      at: new Date(at).toISOString(),
    };
    this.records.push(rec);
    try { this.persistSync(); } catch {}
    return rec;
  }

  all() {
    return [...this.records];
  }

  find(email) {
    const target = String(email || '').trim().toLowerCase();
    return this.records.filter((r) => String(r.email || '').toLowerCase() === target);
  }

  deleteByEmail(email) {
    const target = String(email || '').trim().toLowerCase();
    const before = this.records.length;
    this.records = this.records.filter((r) => String(r.email || '').toLowerCase() !== target);
    try { this.persistSync(); } catch {}
    return before - this.records.length;
  }

  purge(now = Date.now()) {
    const before = this.records.length;
    this.records = this.records.filter((record) => {
      const at = Date.parse(record.at || 0);
      return !Number.isFinite(at) || this.retentionMs <= 0 || now - at < this.retentionMs;
    });
    return before - this.records.length;
  }
}

module.exports = { Consultations };
