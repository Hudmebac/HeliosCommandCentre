'use strict';
/**
 * Append-only audit trail. Credentials, tokens and passwords are redacted
 * before they ever reach the file.
 */
const fs = require('node:fs');
const path = require('node:path');

const SECRET_KEYS = /(pass(word)?|secret|token|apikey|api_key|clientkey|client_key|authorization|cookie|pin|credential)/i;

function redact(value, depth) {
  const level = depth || 0;
  if (level > 4) return '[deep]';
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, level + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEYS.test(key) ? '[redacted]' : redact(item, level + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) return `${value.slice(0, 2000)}…`;
  return value;
}

function createAuditLog(options) {
  const opts = options || {};
  const file = opts.file;
  if (!file) throw new Error('createAuditLog requires a file');
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : 5 * 1024 * 1024;

  function rotateIfNeeded() {
    try {
      const stat = fs.statSync(file);
      if (stat.size > maxBytes) fs.renameSync(file, `${file}.1`);
    } catch {
      /* no file yet */
    }
  }

  function append(entry) {
    const record = {
      ts: new Date().toISOString(),
      actor: entry.actor || 'operator',
      role: entry.role || 'owner',
      action: String(entry.action || 'unknown'),
      target: entry.target === undefined ? '' : String(entry.target),
      result: entry.result || 'ok',
      detail: entry.detail === undefined ? '' : redact(entry.detail),
    };
    rotateIfNeeded();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  function readAll() {
    try {
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return { ts: '', action: 'unparsable-entry', result: 'error' };
          }
        });
    } catch {
      return [];
    }
  }

  function tail(limit) {
    const count = Number.isFinite(limit) ? limit : 200;
    return readAll().slice(-count).reverse();
  }

  function search(term, limit) {
    const needle = String(term || '').toLowerCase();
    const rows = readAll().filter((row) => !needle || JSON.stringify(row).toLowerCase().includes(needle));
    return rows.slice(-(limit || 200)).reverse();
  }

  return { append, readAll, tail, search, file, redact };
}

module.exports = { createAuditLog, redact };
