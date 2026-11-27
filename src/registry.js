'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadKey, open, seal } = require('./secure');

class Registry {
  constructor(file, { cooldownMs = 5 * 60 * 60 * 1000, retentionMs = 730 * 24 * 60 * 60 * 1000, key = loadKey() } = {}) {
    this.file = file;
    this.cooldownMs = Number(cooldownMs) || 0;
    this.retentionMs = Number(retentionMs) || 0;
    this.key = key;
    this.inflight = new Set();
    this.data = new Map();
    this.queue = Promise.resolve();
    this.load();
  }

  static keyFor(url) {
    const u = url instanceof URL ? url : new URL(String(url));
    const host = (u.hostname || '').replace(/^www\./i, '');
    const port = u.port && !((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443'))
      ? `:${u.port}`
      : '';
    return `${host}${port}` || 'localhost';
  }

  load() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.file)) {
      this.data = new Map();
      return;
    }

    const { text, migrated } = open(this.file, this.key, path.basename(this.file));
    const parsed = JSON.parse(text || '{}');
    const records = Array.isArray(parsed.records) ? parsed.records : [];
    this.data = new Map(records.map((entry) => [entry.key, entry]));
    if (migrated) this.persistSync();
  }

  persistSync() {
    const payload = JSON.stringify({ records: [...this.data.values()] }, null, 2);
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

  list() {
    return [...this.data.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  }

  get(key) {
    const item = this.data.get(key);
    return item ? { ...item, history: [...(item.history || [])] } : null;
  }

  begin(key) {
    if (this.inflight.has(key)) return false;
    this.inflight.add(key);
    return true;
  }

  end(key) {
    this.inflight.delete(key);
  }

  cooldown(key, now = Date.now()) {
    const item = this.data.get(key);
    if (!item || !item.lastAt) return null;
    const lastAt = Date.parse(item.lastAt);
    const remaining = this.cooldownMs - (now - lastAt);
    if (remaining > 0) {
      return { record: { ...item, history: [...(item.history || [])] }, waitMs: remaining };
    }
    return null;
  }

  record(key, result, at = new Date()) {
    const stamp = new Date(at).toISOString();
    const item = this.data.get(key) || {
      key,
      host: String(key),
      count: 0,
      firstAt: stamp,
      lastAt: stamp,
      history: [],
      lastResult: null,
    };

    item.count += 1;
    item.firstAt = item.firstAt || stamp;
    item.lastAt = stamp;
    item.history.push({ score: Number(result && result.score) || 0, at: stamp });
    item.lastResult = { ...(result || {}), generatedAt: stamp };
    this.data.set(key, item);
    try { this.persistSync(); } catch {}
    return item;
  }

  purge(now = Date.now()) {
    const before = this.data.size;
    for (const [key, value] of [...this.data.entries()]) {
      if (!value.lastAt) {
        this.data.delete(key);
        continue;
      }
      const age = now - Date.parse(value.lastAt);
      if (this.retentionMs > 0 && age > this.retentionMs) {
        this.data.delete(key);
      }
    }
    return before - this.data.size;
  }
}

module.exports = { Registry };
