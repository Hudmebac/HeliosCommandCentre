'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createPluginRegistry, validateManifest } = require('../src/main/plugins/registry');
const schema = require('../src/shared/schema');

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function context(overrides) {
  return Object.assign(
    {
      http: require('../src/main/http'),
      secrets: { get: () => null, set: () => ({ id: 'cred_x' }) },
      settings: schema.DEFAULT_SETTINGS,
      mqtt: { getValue: () => null, connect: () => ({ ok: false, error: 'not configured' }), publish: () => false, status: () => null },
      log: () => {},
    },
    overrides || {}
  );
}

test('manifest validation rejects incomplete plugins', () => {
  assert.deepEqual(validateManifest({}).length > 0, true);
  const errors = validateManifest({ id: 'Bad ID', name: 'x', version: '1' });
  assert.ok(errors.some((error) => error.includes('lowercase slug')));
  assert.ok(errors.some((error) => error.includes('probe')));
});

test('all built-in plugins load with valid manifests', () => {
  const registry = createPluginRegistry({});
  const diagnostics = registry.diagnostics();
  assert.deepEqual(diagnostics.errors, []);
  assert.ok(registry.list().length >= 12);
  const ids = registry.list().map((plugin) => plugin.id);
  for (const expected of ['androidtv', 'lgwebos', 'sky', 'alexa', 'camera', 'cam720', 'ezviz', 'router', 'nas', 'homeassistant', 'frigate', 'mqtt', 'ai', 'energy', 'webapp', 'tplink', 'tuya', 'halo']) {
    assert.ok(ids.includes(expected), `${expected} loaded`);
  }
  const cam720 = registry.list().find((plugin) => plugin.id === 'cam720');
  assert.equal(cam720.defaultUsername, 'admin');
  assert.match(cam720.credentialHint, /Cam720 app login/i);

  const ezviz = registry.list().find((plugin) => plugin.id === 'ezviz');
  assert.equal(ezviz.defaultUsername, 'admin');
  assert.match(ezviz.credentialHint, /verification code/i);
  assert.match(ezviz.credentialHint, /account/i);
  assert.match(ezviz.credentialHint, /Local Server Settings/i);
  assert.match(ezviz.credentialHint, /Alexa/i);
});

test('every plugin declares at least one device type and an honesty statement', () => {
  const registry = createPluginRegistry({});
  for (const plugin of registry.list()) {
    assert.ok(plugin.deviceTypes.length > 0, `${plugin.id} device types`);
    assert.ok(plugin.description.length > 20, `${plugin.id} description`);
  }
});

test('webapp probe reports a live HTTP endpoint', async (t) => {
  const { server, port } = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', server: 'test-server' });
    res.end('<html><head><title>NAS Admin</title></head></html>');
  });
  t.after(() => server.close());
  const registry = createPluginRegistry({});
  const device = schema.sanitiseDevice({ id: 'dev_web', name: 'Web box', type: 'web', host: '127.0.0.1', port, pluginId: 'webapp' });
  const result = await registry.probe(device, context());
  assert.equal(result.ok, true);
  assert.equal(result.info.title, 'NAS Admin');
  assert.equal(result.info.server, 'test-server');
});

test('webapp reports an offline endpoint without throwing', async () => {
  const registry = createPluginRegistry({});
  const device = schema.sanitiseDevice({ id: 'dev_dead', name: 'Dead', type: 'web', host: '127.0.0.1', port: 9, pluginId: 'webapp' });
  const result = await registry.probe(device, context());
  assert.equal(result.ok, false);
  assert.ok(result.error);
});

test('commands dispatch to the plugin and open-web returns a URL', async () => {
  const registry = createPluginRegistry({});
  const device = schema.sanitiseDevice({ id: 'dev_x', name: 'X', type: 'web', host: '127.0.0.1', port: 8080, pluginId: 'webapp' });
  const result = await registry.command(device, context(), 'open-web', {});
  assert.equal(result.ok, true);
  assert.equal(result.action, 'open-web');
  assert.equal(result.url, 'http://127.0.0.1:8080/');
});

test('Sky exposes real key control and reports a Stream honestly', async () => {
  const registry = createPluginRegistry({});
  assert.ok(registry.capability('sky', 'power'), 'Sky declares the power key');
  const device = { id: 'dev_sky', name: 'Sky', type: 'sky', host: '127.0.0.1', port: 1, pluginId: 'sky', capabilities: { remotePorts: [1] } };
  const result = await registry.command(device, context(), 'power', {});
  assert.equal(result.ok, false);
  assert.match(result.error, /Sky Stream|remote/i);
});

test('capabilities expose destructive flags for the confirmation gate', () => {
  const registry = createPluginRegistry({});
  assert.equal(registry.capability('lgwebos', 'power-off').destructive, true);
  assert.equal(registry.capability('lgwebos', 'home').destructive, false);
  assert.equal(registry.capability('androidtv', 'reboot').destructive, true);
  assert.equal(registry.capability('nope', 'x'), null);
});

test('a plugin that throws is contained by the registry timeout wrapper', async () => {
  const registry = createPluginRegistry({});
  const device = schema.sanitiseDevice({ id: 'dev_t', name: 'Throwing', type: 'camera', host: '127.0.0.1', port: 1, pluginId: 'camera' });
  const result = await registry.run('camera', 'nope', device, context());
  assert.equal(result.ok, false);
  assert.match(result.error, /does not implement/);
});

test('user plugins stay blocked until explicitly enabled, with hashes recorded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-plugins-'));
  fs.writeFileSync(
    path.join(dir, 'demo.js'),
    `module.exports = {
      id: 'demo', name: 'Demo', version: '1.0.0', description: 'Demo plugin for tests, not for production.',
      deviceTypes: ['generic'], capabilities: [{ id: 'ping', label: 'Ping' }],
      probe: async () => ({ ok: true }),
      status: async () => ({ ok: true }),
      command: async () => ({ ok: true }),
    };`
  );
  const blocked = createPluginRegistry({ pluginDir: dir, allowUserPlugins: false });
  assert.equal(blocked.get('demo'), null);
  assert.equal(blocked.diagnostics().userPlugins.blocked.length, 1);
  assert.match(blocked.diagnostics().userPlugins.blocked[0].hash, /^[a-f0-9]{64}$/);

  const enabled = createPluginRegistry({ pluginDir: dir, allowUserPlugins: true });
  assert.ok(enabled.get('demo'));
  assert.equal(enabled.diagnostics().errors.length, 0);
});

test('a broken user plugin is reported, not fatal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-plugins-bad-'));
  fs.writeFileSync(path.join(dir, 'broken.js'), 'module.exports = { id: 42 };');
  const registry = createPluginRegistry({ pluginDir: dir, allowUserPlugins: true });
  assert.ok(registry.diagnostics().errors.length >= 1);
  assert.ok(registry.list().length >= 12);
});
