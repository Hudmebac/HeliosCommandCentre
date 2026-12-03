'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../src/main/store');
const { createRecoveryService } = require('../src/main/recovery');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-recovery-'));
  const store = createStore({ statePath: path.join(dir, 'state.json'), backupDir: path.join(dir, 'backups') });
  const service = createRecoveryService({ store, dataDir: dir, exportDir: path.join(dir, 'exports') });
  return { dir, store, service };
}

test('resetLayout repacks overlapping widgets', () => {
  const { store, service } = setup();
  store.update((state) => {
    state.dashboards[0].widgets = [
      { id: 'w1', kind: 'status', x: 0, y: 0, w: 4, h: 3, config: {} },
      { id: 'w2', kind: 'status', x: 0, y: 0, w: 4, h: 3, config: {} },
    ];
  }, { reason: 'seed-overlap' });
  service.resetLayout();
  const widgets = store.get().dashboards[0].widgets;
  assert.equal(widgets[0].y, 0);
  assert.ok(widgets[1].y >= 3, 'second widget moved below the first');
});

test('resetConfig restores defaults but keeps devices', () => {
  const { store, service } = setup();
  store.update((state) => {
    state.devices.push({ id: 'dev_keep', name: 'Lamp', type: 'light', host: '10.0.0.5' });
    state.settings.theme = 'light';
    state.settings.ai.model = 'custom';
    state.dashboards.push({ id: 'extra', name: 'Extra', widgets: [] });
  }, { reason: 'customise' });
  const result = service.resetConfig();
  const state = store.get();
  assert.equal(result.devicesKept, 1);
  assert.equal(state.devices.length, 1);
  assert.equal(state.settings.theme, 'dark');
  assert.equal(state.settings.ai.model, 'qwen3.5:4b');
  assert.equal(state.dashboards.length, 7);
});

test('resetConfig is reversible through the snapshot it creates', () => {
  const { store, service } = setup();
  store.update((state) => {
    state.settings.theme = 'light';
  }, { reason: 'light' });
  service.resetConfig();
  assert.equal(store.get().settings.theme, 'dark');
  const snapshot = store.listBackups().find((entry) => entry.reason.includes('pre-reset-config'));
  assert.ok(snapshot, 'a pre-reset snapshot exists');
  store.restore(snapshot.id);
  assert.equal(store.get().settings.theme, 'light');
});

test('exportBundle writes a validated JSON file', () => {
  const { service, dir } = setup();
  const result = service.exportBundle();
  assert.ok(fs.existsSync(result.file));
  const bundle = JSON.parse(fs.readFileSync(result.file, 'utf8'));
  assert.equal(bundle.kind, 'helios-command-centre-export');
  assert.ok(result.file.startsWith(dir));
});

test('importFile rejects invalid JSON with a clear error', () => {
  const { service, dir } = setup();
  const file = path.join(dir, 'bad.json');
  fs.writeFileSync(file, 'nope');
  assert.throws(() => service.importFile(file), /not valid JSON/);
});

test('diagnostics reports real checks without claiming success', async () => {
  const { service } = setup();
  const report = await service.diagnostics({
    secrets: { encryptionAvailable: true, backend: 'Windows DPAPI' },
    pluginErrors: [],
    pluginCount: 12,
    ai: { reachable: false, detail: 'offline' },
  });
  assert.ok(report.checks.length >= 6);
  assert.ok(report.checks.some((check) => check.name === 'Data folder writable' && check.ok));
  assert.ok(report.checks.some((check) => check.name === 'Local AI reachable' && check.severity === 'warning'));
  assert.equal(report.ok, true);
  const broken = await service.diagnostics({ pluginErrors: ['bad plugin'], pluginCount: 1 });
  assert.equal(broken.ok, false);
});
