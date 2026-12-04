'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadKey, open, seal } = require('./secure');

/**
 * Cuentas de usuarios normales. Se guardan cifradas (AES-256-GCM) igual que el resto de data/.
 * Nunca se guarda la contraseña, solo su hash scrypt.
 */
class Users {
  constructor(file, { key = loadKey() } = {}) {
    this.file = file;
    this.key = key;
    this.users = [];
    this.queue = Promise.resolve();
    this.load();
  }

  load() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.file)) return;
    const { text, migrated } = open(this.file, this.key, path.basename(this.file));
    const parsed = JSON.parse(text || '{}');
    this.users = Array.isArray(parsed.users) ? parsed.users : [];
    if (migrated) this.persistSync();
  }

  persistSync() {
    const wrapped = seal(JSON.stringify({ version: 1, users: this.users }, null, 2), this.key, path.basename(this.file));
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, wrapped, { mode: 0o600, flag: 'w' });
    try { fs.chmodSync(this.file, 0o600); } catch { /* en Windows no aplica */ }
  }

  /** Escrituras en cola: dos registros simultáneos no se pisan el archivo. */
  async persist() {
    this.queue = this.queue.then(() => this.persistSync());
    await this.queue;
  }

  findByEmail(email) {
    const target = String(email || '').trim().toLowerCase();
    return this.users.find((u) => u.email === target) || null;
  }

  findByPhone(phone) {
    return this.users.find((u) => u.phone === phone) || null;
  }

  findById(id) {
    return this.users.find((u) => u.id === id) || null;
  }

  add({ name, email, phone, passHash }, now = new Date()) {
    const user = {
      id: crypto.randomUUID(),
      name,
      email: String(email).trim().toLowerCase(),
      phone,
      passHash,
      phoneVerified: false,
      createdAt: now.toISOString(),
      lastLoginAt: null,
    };
    this.users.push(user);
    return user;
  }

  setPassword(id, passHash) {
    const user = this.findById(id);
    if (!user) return false;
    user.passHash = passHash;
    user.passChangedAt = new Date().toISOString();
    return true;
  }

  /** Datos de la empresa de la cuenta (RUT, nombre y contacto). */
  setCompany(id, company) {
    const user = this.findById(id);
    if (!user) return false;
    user.company = { ...company, updatedAt: new Date().toISOString() };
    return true;
  }

  remove(id) {
    const before = this.users.length;
    this.users = this.users.filter((u) => u.id !== id);
    return before - this.users.length;
  }

  /** Cuentas que nunca verificaron su teléfono y pasaron el plazo: se eliminan (minimización de datos). */
  purgeUnverified(maxAgeMs = 24 * 3600 * 1000, now = Date.now()) {
    const before = this.users.length;
    this.users = this.users.filter((u) => u.phoneVerified || now - Date.parse(u.createdAt) < maxAgeMs);
    return before - this.users.length;
  }

  /** Cuentas sin ingresar por más del plazo de retención. */
  purgeInactive(retentionMs, now = Date.now()) {
    if (!(retentionMs > 0)) return 0;
    const before = this.users.length;
    this.users = this.users.filter((u) => now - Date.parse(u.lastLoginAt || u.createdAt) < retentionMs);
    return before - this.users.length;
  }

  /** Derecho de supresión: borra la cuenta de una persona a partir de su correo. */
  deleteByEmail(email) {
    const user = this.findByEmail(email);
    return user ? this.remove(user.id) : 0;
  }
}

module.exports = { Users };
