'use strict';
/**
 * Role-based access control with an optional local PIN.
 *
 * Roles are ordered viewer < operator < owner. The PIN is stored as a scrypt
 * hash and is never written anywhere else. Without a PIN the local operator is
 * the owner; with a PIN the app starts locked until it is entered.
 */
const crypto = require('node:crypto');

const ROLES = ['viewer', 'operator', 'owner'];

const PERMISSIONS = {
  'app.read': ['viewer', 'operator', 'owner'],
  'dashboard.write': ['operator', 'owner'],
  'device.control': ['operator', 'owner'],
  'device.destructive': ['operator', 'owner'],
  'device.configure': ['operator', 'owner'],
  'credentials.write': ['owner'],
  'plugin.install': ['owner'],
  'config.write': ['operator', 'owner'],
  'config.reset': ['owner'],
  'backup.restore': ['owner'],
  'audit.read': ['operator', 'owner'],
  'ai.use': ['viewer', 'operator', 'owner'],
};

const DESTRUCTIVE_PERMISSIONS = new Set([
  'device.destructive', 'config.reset', 'backup.restore', 'credentials.write', 'plugin.install',
]);

function rank(role) {
  return ROLES.indexOf(role);
}

function can(role, permission) {
  const allowed = PERMISSIONS[permission];
  if (!allowed) return false;
  return allowed.includes(role);
}

function hashPin(pin, salt) {
  const useSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), useSalt, 64).toString('hex');
  return { salt: useSalt, hash };
}

function verifyPin(pin, salt, hash) {
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(String(pin), salt, 64).toString('hex');
  const a = Buffer.from(candidate, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createAuth(options) {
  const opts = options || {};
  const readSecurity = opts.readSecurity || (() => ({ pinSalt: '', pinHash: '', requirePinForDestructive: false }));
  const writeSecurity = opts.writeSecurity || (() => {});
  let unlocked = true;

  function security() {
    return Object.assign({ pinSalt: '', pinHash: '', requirePinForDestructive: false }, readSecurity() || {});
  }

  function hasPin() {
    const config = security();
    return Boolean(config.pinSalt && config.pinHash);
  }

  function role() {
    if (!hasPin()) return 'owner';
    return unlocked ? 'owner' : 'viewer';
  }

  function lock() {
    unlocked = false;
  }

  function unlock(pin) {
    const config = security();
    if (!hasPin()) {
      unlocked = true;
      return { ok: true, role: 'owner' };
    }
    if (verifyPin(pin, config.pinSalt, config.pinHash)) {
      unlocked = true;
      return { ok: true, role: 'owner' };
    }
    return { ok: false, role: 'viewer', error: 'Incorrect PIN' };
  }

  function setPin(pin) {
    if (pin !== null && pin !== undefined && pin !== '') {
      if (String(pin).length < 4) throw new Error('PIN must be at least 4 characters');
      const { salt, hash } = hashPin(String(pin));
      writeSecurity({ pinSalt: salt, pinHash: hash, requirePinForDestructive: true });
      unlocked = true;
      return { pinSet: true };
    }
    writeSecurity({ pinSalt: '', pinHash: '', requirePinForDestructive: false });
    unlocked = true;
    return { pinSet: false };
  }

  function require(permission) {
    const current = role();
    if (!can(current, permission)) {
      const error = new Error(`Permission denied: ${permission} requires a higher role (current: ${current})`);
      error.code = 'EPERMISSION';
      error.permission = permission;
      error.role = current;
      throw error;
    }
    return current;
  }

  return {
    ROLES,
    PERMISSIONS,
    role,
    hasPin,
    lock,
    unlock,
    setPin,
    require,
    can: (permission) => can(role(), permission),
    snapshot: () => ({
      role: role(),
      hasPin: hasPin(),
      locked: hasPin() && !unlocked,
      permissions: Object.fromEntries(Object.keys(PERMISSIONS).map((key) => [key, can(role(), key)])),
      destructive: Object.fromEntries([...DESTRUCTIVE_PERMISSIONS].map((key) => [key, can(role(), key)])),
    }),
  };
}

module.exports = { createAuth, can, hashPin, verifyPin, ROLES, PERMISSIONS, DESTRUCTIVE_PERMISSIONS, rank };
