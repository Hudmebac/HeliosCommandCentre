#!/usr/bin/env node
'use strict';
/**
 * Install diagnostics without launching the UI.
 *   node scripts/diagnose.js
 * Exits non-zero when a check that should pass does not.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const checks = [];
const add = (name, severity, detail) => checks.push({ name, severity, detail: String(detail === undefined ? '' : detail) });

function versionAtLeast(current, minimum) {
  const [a, b] = String(current).split('.').map(Number);
  const [c, d] = String(minimum).split('.').map(Number);
  return a > c || (a === c && b >= d);
}

function adbCheck() {
  return new Promise((resolve) => {
    execFile(process.env.ADB_PATH || 'adb', ['version'], { timeout: 4000, windowsHide: true }, (error, stdout) => {
      if (error) resolve({ available: false, detail: 'adb not on PATH (Android TV control unavailable, everything else works)' });
      else resolve({ available: true, detail: String(stdout).split('\n')[0].trim() });
    });
  });
}

function aiCheck() {
  return new Promise((resolve) => {
    const request = http.request(
      { host: '127.0.0.1', port: 11434, path: '/api/tags', method: 'GET', timeout: 2500 },
      (response) => {
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            resolve({ reachable: true, models: (parsed.models || []).length });
          } catch {
            resolve({ reachable: false, detail: 'endpoint answered but not with JSON' });
          }
        });
      }
    );
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', () => resolve({ reachable: false, detail: 'Ollama not running (AI features report offline)' }));
    request.end();
  });
}

async function main() {
  add('Node runtime', versionAtLeast(process.versions.node, '20.0') ? 'ok' : 'error', `v${process.versions.node} (need >= 20)`);

  const electronBinary = path.join(ROOT, 'node_modules', 'electron', 'dist', electronPath());
  add('Electron binary', fs.existsSync(electronBinary) ? 'ok' : 'error', fs.existsSync(electronBinary) ? electronBinary : 'run: npm install && node node_modules/electron/install.js');

  const dataDir = process.env.HELIOS_DATA_DIR || path.join(ROOT, 'data');
  let writable = false;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, '.diag'), 'ok');
    fs.unlinkSync(path.join(dataDir, '.diag'));
    writable = true;
  } catch {
    writable = false;
  }
  add('Data folder writable', writable ? 'ok' : 'error', dataDir);

  const schema = require('../src/shared/schema');
  const { createStore } = require('../src/main/store');
  const store = createStore({ statePath: path.join(dataDir, 'state.json'), backupDir: path.join(dataDir, 'backups') });
  const state = store.get();
  const errors = schema.validateState(state);
  add('State file valid', errors.length ? 'error' : 'ok', errors.join('; ') || `${state.dashboards.length} dashboards, ${state.devices.length} devices`);
  add('Rollback points', store.listBackups().length ? 'ok' : 'warning', `${store.listBackups().length} snapshot(s)`);

  const { createPluginRegistry } = require('../src/main/plugins/registry');
  const registry = createPluginRegistry({ pluginDir: path.join(dataDir, 'plugins'), allowUserPlugins: Boolean(state.settings.allowUserPlugins) });
  const diagnostics = registry.diagnostics();
  add('Plugins', diagnostics.errors.length ? 'error' : 'ok', `${registry.list().length} loaded${diagnostics.errors.length ? ` · ${diagnostics.errors.join('; ')}` : ''}`);

  const adb = await adbCheck();
  add('ADB client', adb.available ? 'ok' : 'warning', adb.detail);

  const ai = await aiCheck();
  add('Local AI (Ollama)', ai.reachable ? 'ok' : 'warning', ai.reachable ? `${ai.models} model(s)` : ai.detail);

  let free = 'unknown';
  try {
    const stat = fs.statfsSync(dataDir);
    free = `${(Number(stat.bavail) * Number(stat.bsize) / 1024 ** 3).toFixed(1)} GB free`;
  } catch {
    free = 'unavailable';
  }
  add('Disk', 'info', free);
  add('Platform', 'info', `${os.type()} ${os.release()} (${os.arch()})`);

  const width = Math.max(...checks.map((check) => check.name.length));
  for (const check of checks) {
    const mark = check.severity === 'ok' ? '✓' : check.severity === 'warning' ? '!' : check.severity === 'error' ? '✕' : '·';
    process.stdout.write(`${mark} ${check.name.padEnd(width)}  ${check.detail}\n`);
  }
  const failed = checks.filter((check) => check.severity === 'error').length;
  process.stdout.write(`\n${checks.length - failed}/${checks.length} checks healthy.\n`);
  process.exit(failed ? 1 : 0);
}

function electronPath() {
  if (process.platform === 'win32') return 'electron.exe';
  if (process.platform === 'darwin') return path.join('Electron.app', 'Contents', 'MacOS', 'Electron');
  return 'electron';
}

main().catch((error) => {
  process.stderr.write(`diagnose failed: ${error.stack || error.message}\n`);
  process.exit(1);
});
