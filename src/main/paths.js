'use strict';
/** Filesystem layout for a portable, local-first install. */
const path = require('node:path');
const fs = require('node:fs');

const APP_ROOT = path.resolve(__dirname, '..', '..');

function resolveDataDir(env) {
  const override = (env || process.env).HELIOS_DATA_DIR;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(APP_ROOT, 'data');
}

const DATA_DIR = resolveDataDir();
const LOG_DIR = path.join(DATA_DIR, 'logs');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PLUGIN_DIR = path.join(DATA_DIR, 'plugins');
const STATE_PATH = path.join(DATA_DIR, 'state.json');
const SECRETS_PATH = path.join(DATA_DIR, 'secrets.json');
const AUDIT_PATH = path.join(DATA_DIR, 'audit.log.jsonl');
const EXPORT_DIR = path.join(DATA_DIR, 'exports');

function ensureDirs() {
  for (const dir of [DATA_DIR, LOG_DIR, BACKUP_DIR, PLUGIN_DIR, EXPORT_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return DATA_DIR;
}

module.exports = {
  APP_ROOT,
  DATA_DIR,
  LOG_DIR,
  BACKUP_DIR,
  PLUGIN_DIR,
  STATE_PATH,
  SECRETS_PATH,
  AUDIT_PATH,
  EXPORT_DIR,
  ensureDirs,
  resolveDataDir,
};
