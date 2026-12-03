'use strict';
/**
 * Credential vault.
 *
 * Values are encrypted with Electron's safeStorage, which is DPAPI on Windows.
 * There is deliberately no plaintext fallback: if the OS cannot encrypt, Helios
 * refuses to store the secret and says so.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createSecretStore(options) {
  const opts = options || {};
  const file = opts.file;
  if (!file) throw new Error('createSecretStore requires a file');
  const safeStorage = opts.safeStorage || null;
  let cache = null;

  function load() {
    if (cache) return cache;
    try {
      const text = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(text);
      cache = {
        version: 1,
        entries: parsed && parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
      };
    } catch {
      cache = { version: 1, entries: {} };
    }
    return cache;
  }

  function persist() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 1), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* Windows ignores POSIX modes; ACLs govern access there */
    }
  }

  function available() {
    try {
      return Boolean(safeStorage && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  function diagnose() {
    return {
      encryptionAvailable: available(),
      backend: process.platform === 'win32' ? 'Windows DPAPI (safeStorage)' : 'OS keyring (safeStorage)',
      file,
      entries: Object.keys(load().entries).length,
    };
  }

  /** Store or replace a secret. Returns metadata only, never the value. */
  function set(label, value, meta) {
    if (!available()) {
      const error = new Error(
        'Credential encryption is unavailable on this system, so Helios will not store the secret in plaintext.'
      );
      error.code = 'ENOENCRYPTION';
      throw error;
    }
    const id = (meta && meta.id) || `cred_${crypto.randomBytes(6).toString('hex')}`;
    const plain = Buffer.from(String(value), 'utf8');
    const cipher = safeStorage.encryptString ? safeStorage.encryptString(String(value)) : safeStorage.encrypt(plain);
    const entries = load().entries;
    entries[id] = {
      id,
      label: String(label || 'credential').slice(0, 80),
      scheme: 'os-safe-storage',
      cipher: Buffer.from(cipher).toString('base64'),
      createdAt: (entries[id] && entries[id].createdAt) || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      scope: (meta && meta.scope) || 'device',
    };
    persist();
    return { id, label: entries[id].label, scheme: entries[id].scheme, updatedAt: entries[id].updatedAt };
  }

  function get(id) {
    const entry = load().entries[id];
    if (!entry) return null;
    if (!available()) return null;
    try {
      const buffer = Buffer.from(entry.cipher, 'base64');
      return safeStorage.decryptString ? safeStorage.decryptString(buffer) : safeStorage.decrypt(buffer).toString('utf8');
    } catch {
      return null;
    }
  }

  function remove(id) {
    const entries = load().entries;
    if (!entries[id]) return false;
    delete entries[id];
    persist();
    return true;
  }

  function list() {
    return Object.values(load().entries)
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        scheme: entry.scheme,
        scope: entry.scope,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  return { set, get, remove, list, diagnose, available, file };
}

module.exports = { createSecretStore };
