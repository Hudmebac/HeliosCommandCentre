'use strict';
/**
 * Plugin registry.
 *
 * A plugin is a plain object with a manifest, probe/status/command functions and
 * an explicit capability list. The registry validates every manifest, contains
 * every failure and applies a timeout, so one bad device adapter cannot hang the
 * command centre.
 *
 * User plugins are JavaScript and therefore run with main-process privileges.
 * They are disabled by default and loading them is an owner-level, audited
 * action; the SHA-256 of each loaded file is recorded.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const BUILTIN_IDS = [
  'webapp', 'androidtv', 'lgwebos', 'lgtvnetcast', 'sky', 'camera', 'cam720', 'ezviz', 'router', 'nas',
  'homeassistant', 'frigate', 'mqtt', 'ai', 'energy', 'alexa', 'tplink', 'tuya', 'halo',
];

function validateManifest(plugin) {
  const errors = [];
  if (!plugin || typeof plugin !== 'object') return ['plugin is not an object'];
  if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(String(plugin.id || ''))) errors.push('id must be a lowercase slug');
  if (!plugin.name) errors.push('name is required');
  if (!plugin.version) errors.push('version is required');
  if (typeof plugin.probe !== 'function') errors.push('probe(device, ctx) is required');
  if (typeof plugin.status !== 'function') errors.push('status(device, ctx) is required');
  if (plugin.command !== undefined && typeof plugin.command !== 'function') errors.push('command must be a function');
  if (!Array.isArray(plugin.deviceTypes)) errors.push('deviceTypes must be an array');
  if (!Array.isArray(plugin.capabilities)) errors.push('capabilities must be an array');
  for (const capability of plugin.capabilities || []) {
    if (!capability || !capability.id) errors.push('capability missing id');
  }
  return errors;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, timedOut: true, error: `${label} timed out after ${ms}ms` }), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createPluginRegistry(options) {
  const opts = options || {};
  const plugins = new Map();
  const errors = [];
  const userPluginHashes = {};
  const pluginDir = opts.pluginDir;

  for (const id of BUILTIN_IDS) {
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      const plugin = require(`./${id}`);
      const manifestErrors = validateManifest(plugin);
      if (manifestErrors.length) {
        errors.push(`${id}: ${manifestErrors.join(', ')}`);
        continue;
      }
      plugins.set(plugin.id, Object.assign({ builtin: true }, plugin));
    } catch (error) {
      errors.push(`${id}: ${error.message}`);
    }
  }

  function loadUserPlugins(allow) {
    if (!pluginDir || !fs.existsSync(pluginDir)) return { loaded: [], blocked: [] };
    const loaded = [];
    const blocked = [];
    for (const name of fs.readdirSync(pluginDir).filter((file) => file.endsWith('.js'))) {
      const file = path.join(pluginDir, name);
      const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      if (!allow) {
        blocked.push({ file: name, hash, reason: 'user plugins are disabled in settings' });
        continue;
      }
      try {
        // eslint-disable-next-line global-require, import/no-dynamic-require
        delete require.cache[require.resolve(file)];
        // eslint-disable-next-line global-require, import/no-dynamic-require
        const plugin = require(file);
        const manifestErrors = validateManifest(plugin);
        if (manifestErrors.length) throw new Error(manifestErrors.join(', '));
        plugins.set(plugin.id, Object.assign({ builtin: false, file, hash }, plugin));
        userPluginHashes[plugin.id] = hash;
        loaded.push({ id: plugin.id, file: name, hash });
      } catch (error) {
        errors.push(`${name}: ${error.message}`);
      }
    }
    return { loaded, blocked };
  }

  const userPluginState = loadUserPlugins(opts.allowUserPlugins === true);

  function list() {
    return [...plugins.values()]
      .map((plugin) => ({
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        description: plugin.description || '',
        deviceTypes: plugin.deviceTypes || [],
        capabilities: plugin.capabilities || [],
        permissions: plugin.permissions || [],
        limitations: plugin.limitations || [],
        credentialHint: plugin.credentialHint || '',
        defaultUsername: plugin.defaultUsername || '',
        builtin: plugin.builtin !== false,
        hash: plugin.hash || null,
        pairing: plugin.pairing === true || typeof plugin.pair === 'function',
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function get(id) {
    return plugins.get(id) || null;
  }

  async function run(pluginId, method, device, ctx, extra) {
    const plugin = get(pluginId);
    const label = `${pluginId}.${method}`;
    if (!plugin) return { ok: false, error: `unknown plugin: ${pluginId}` };
    if (typeof plugin[method] !== 'function') return { ok: false, error: `${pluginId} does not implement ${method}` };
    const timeoutMs = method === 'status' ? 15000 : 20000;
    try {
      const result = await withTimeout(
        Promise.resolve().then(() => plugin[method](device, ctx, extra)),
        timeoutMs,
        label
      );
      return result === undefined ? { ok: false, error: `${label} returned nothing` } : result;
    } catch (error) {
      return { ok: false, error: `${label}: ${error.message}` };
    }
  }

  function probe(device, ctx) {
    return run(device.pluginId, 'probe', device, ctx);
  }

  function status(device, ctx) {
    return run(device.pluginId, 'status', device, ctx);
  }

  function pair(device, ctx, code) {
    return run(device.pluginId, 'pair', device, ctx, { code: code || '' });
  }

  function apps(device, ctx) {
    return run(device.pluginId, 'apps', device, ctx);
  }

  function screen(device, ctx) {
    return run(device.pluginId, 'screen', device, ctx);
  }

  async function command(device, ctx, commandId, args) {
    const plugin = get(device.pluginId);
    if (!plugin || typeof plugin.command !== 'function') return { ok: false, error: 'plugin has no commands' };
    try {
      const result = await withTimeout(
        Promise.resolve().then(() => plugin.command(device, ctx, commandId, args || {})),
        25000,
        `${device.pluginId}.${commandId}`
      );
      return result === undefined ? { ok: false, error: 'command returned nothing' } : result;
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  function capability(pluginId, commandId) {
    const plugin = get(pluginId);
    if (!plugin) return null;
    return (plugin.capabilities || []).find((entry) => entry.id === commandId) || null;
  }

  function diagnostics() {
    return {
      loaded: plugins.size,
      builtin: [...plugins.values()].filter((plugin) => plugin.builtin !== false).length,
      errors: errors.slice(),
      userPlugins: userPluginState,
      hashes: Object.assign({}, userPluginHashes),
      directory: pluginDir || '',
    };
  }

  return {
    list,
    get,
    run,
    probe,
    status,
    pair,
    apps,
    screen,
    command,
    capability,
    diagnostics,
    validateManifest,
    loadUserPlugins,
    ids: () => [...plugins.keys()],
  };
}

module.exports = { createPluginRegistry, validateManifest, withTimeout, BUILTIN_IDS };
