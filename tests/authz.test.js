'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAuth, can, hashPin, verifyPin } = require('../src/main/authz');

function makeAuth(initial) {
  let security = Object.assign({ pinSalt: '', pinHash: '', requirePinForDestructive: false }, initial || {});
  return createAuth({
    readSecurity: () => security,
    writeSecurity: (next) => {
      security = Object.assign({}, security, next);
    },
    get: () => security,
  });
}

test('permission matrix is ordered by role', () => {
  assert.equal(can('owner', 'config.reset'), true);
  assert.equal(can('operator', 'config.reset'), false);
  assert.equal(can('operator', 'device.control'), true);
  assert.equal(can('viewer', 'device.control'), false);
  assert.equal(can('viewer', 'app.read'), true);
  assert.equal(can('viewer', 'unknown.permission'), false);
});

test('without a PIN the local session is owner', () => {
  const auth = makeAuth();
  assert.equal(auth.role(), 'owner');
  assert.equal(auth.hasPin(), false);
  assert.doesNotThrow(() => auth.require('credentials.write'));
});

test('PIN hashing uses a salt and verifies with timing-safe compare', () => {
  const { salt, hash } = hashPin('4821');
  assert.notEqual(salt, '');
  assert.equal(verifyPin('4821', salt, hash), true);
  assert.equal(verifyPin('0000', salt, hash), false);
  const second = hashPin('4821');
  assert.notEqual(second.hash, hash, 'a different salt must produce a different hash');
});

test('a PIN locks the session and gates owner permissions', () => {
  const auth = makeAuth();
  auth.setPin('4821');
  assert.equal(auth.role(), 'owner');
  auth.lock();
  assert.equal(auth.role(), 'viewer');
  assert.throws(() => auth.require('backup.restore'), /Permission denied/);
  const failed = auth.unlock('9999');
  assert.equal(failed.ok, false);
  const unlocked = auth.unlock('4821');
  assert.equal(unlocked.ok, true);
  assert.equal(auth.snapshot().locked, false);
  assert.doesNotThrow(() => auth.require('backup.restore'));
});

test('clearing the PIN unlocks the app', () => {
  const auth = makeAuth();
  auth.setPin('1234');
  auth.lock();
  auth.setPin('');
  assert.equal(auth.hasPin(), false);
  assert.equal(auth.role(), 'owner');
});

test('short PINs are rejected', () => {
  const auth = makeAuth();
  assert.throws(() => auth.setPin('12'), /at least 4/);
});
