'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSecretStore } = require('../src/main/secrets');

/** Stand-in for Electron safeStorage — reversible, but not plaintext on disk. */
function fakeSafeStorage(available) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value) => Buffer.from(`enc:${Buffer.from(value, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (buffer) => Buffer.from(String(buffer).replace(/^enc:/, ''), 'base64').toString('utf8'),
  };
}

function storeWith(safeStorage) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-secrets-'));
  return { store: createSecretStore({ file: path.join(dir, 'secrets.json'), safeStorage }), dir };
}

test('secrets are encrypted at rest and never stored as plaintext', () => {
  const { store, dir } = storeWith(fakeSafeStorage(true));
  const meta = store.set('Router', 'hunter2', { scope: 'device:router' });
  assert.ok(meta.id.startsWith('cred_'));
  const raw = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8');
  assert.ok(!raw.includes('hunter2'), 'plaintext must never appear in the vault file');
  assert.equal(store.get(meta.id), 'hunter2');
});

test('setting an existing id replaces the value', () => {
  const { store } = storeWith(fakeSafeStorage(true));
  const meta = store.set('TV', 'old');
  store.set('TV', 'new', { id: meta.id });
  assert.equal(store.get(meta.id), 'new');
  assert.equal(store.list().length, 1);
});

test('storing is refused when OS encryption is unavailable', () => {
  const { store } = storeWith(fakeSafeStorage(false));
  assert.equal(store.available(), false);
  assert.throws(() => store.set('x', 'y'), /will not store the secret in plaintext/);
  assert.deepEqual(store.list(), []);
});

test('values are not exposed by list or diagnose', () => {
  const { store } = storeWith(fakeSafeStorage(true));
  store.set('Camera', 'super-secret');
  const listing = store.list();
  assert.equal(listing[0].label, 'Camera');
  assert.equal(Object.prototype.hasOwnProperty.call(listing[0], 'value'), false);
  assert.ok(!JSON.stringify(store.diagnose()).includes('super-secret'));
});

test('remove deletes the entry', () => {
  const { store } = storeWith(fakeSafeStorage(true));
  const meta = store.set('A', 'b');
  assert.equal(store.remove(meta.id), true);
  assert.equal(store.get(meta.id), null);
  assert.equal(store.remove(meta.id), false);
});
