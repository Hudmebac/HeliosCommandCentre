'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../src/main/store');

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-store-'));
  return createStore({ statePath: path.join(dir, 'state.json'), backupDir: path.join(dir, 'backups'), keep: 20 });
}

test('store creates default state on first load', () => {
  const store = tempStore();
  const state = store.get();
  assert.equal(state.version, 1);
  assert.ok(fs.existsSync(store.statePath));
});

test('update persists and takes a rollback point', () => {
  const store = tempStore();
  store.update((state) => {
    state.settings.theme = 'light';
  }, { reason: 'test-update' });
  assert.equal(store.get().settings.theme, 'light');
  const backups = store.listBackups();
  assert.ok(backups.length >= 1);
  assert.ok(backups[0].reason.includes('test'));
});

test('a throwing mutator leaves state untouched', () => {
  const store = tempStore();
  const before = store.get();
  assert.throws(() =>
    store.update((state) => {
      state.settings.theme = 'destructive-change';
      throw new Error('no');
    }, { reason: 'bad-update' })
  );
  assert.equal(store.get().settings.theme, before.settings.theme);
});

test('invalid state is refused and rolled back', () => {
  const store = tempStore();
  const before = store.get();
  assert.throws(() =>
    store.update((state) => {
      state.devices.push({ id: 'x', name: 'A', type: 'web' });
      state.devices.push({ id: 'x', name: 'B', type: 'web' });
    }, { reason: 'invalid-update' })
  );
  assert.equal(store.get().devices.length, before.devices.length);
});

test('restore returns to the snapshot and rolls back the restore itself', () => {
  const store = tempStore();
  store.update((state) => {
    state.settings.theme = 'light';
  }, { reason: 'to-light' });
  store.update((state) => {
    state.settings.theme = 'dark';
  }, { reason: 'to-dark' });
  // The snapshot for "to-dark" was taken immediately before the change, so it
  // holds the light state.
  const snapshot = store.listBackups().find((entry) => entry.reason.includes('to-dark'));
  assert.ok(snapshot, 'to-dark snapshot exists');
  store.restore(snapshot.id);
  assert.equal(store.get().settings.theme, 'light');
  assert.ok(store.listBackups().some((entry) => entry.reason.includes('pre restore') || entry.reason.includes('pre-restore')));
});

test('export bundle round-trips and import replaces state', () => {
  const store = tempStore();
  store.update((state) => {
    state.devices.push({ id: 'dev_a', name: 'Lamp', type: 'light', host: '10.0.0.2' });
  }, { reason: 'add-device' });
  const bundle = store.exportBundle();
  assert.equal(bundle.kind, 'helios-command-centre-export');
  store.update((state) => {
    state.devices = [];
  }, { reason: 'clear-devices' });
  store.importBundle(bundle, { mode: 'replace' });
  assert.equal(store.get().devices.length, 1);
  assert.equal(store.get().devices[0].name, 'Lamp');
});

test('merge import renames colliding dashboards and keeps devices', () => {
  const store = tempStore();
  store.update((state) => {
    state.devices.push({ id: 'dev_keep', name: 'Keep', type: 'web', host: '10.0.0.3' });
  }, { reason: 'seed' });
  const bundle = store.exportBundle();
  store.importBundle(bundle, { mode: 'merge' });
  const state = store.get();
  const ids = state.dashboards.map((dashboard) => dashboard.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(state.devices.length, 1);
  assert.ok(state.dashboards.some((dashboard) => dashboard.name.includes('imported')));
});

test('import rejects foreign bundles', () => {
  const store = tempStore();
  assert.throws(() => store.importBundle({ kind: 'something-else' }, { mode: 'replace' }), /not a Helios export bundle/);
});

test('a corrupt state file is preserved and recovered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-corrupt-'));
  const statePath = path.join(dir, 'state.json');
  fs.writeFileSync(statePath, '{ this is not json');
  const store = createStore({ statePath, backupDir: path.join(dir, 'backups') });
  const state = store.get();
  assert.equal(state.version, 1);
  assert.ok(fs.readdirSync(dir).some((name) => name.includes('corrupt')));
});
