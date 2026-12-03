# Plugin SDK

A plugin teaches Helios how to talk to one family of devices. The core never
gains device-specific code; everything is a manifest plus three functions.

## Manifest

```js
module.exports = {
  id: 'mydevice',                    // lowercase slug, 2–32 chars
  name: 'My Device',
  version: '1.0.0',
  description: 'What it really does, in one or two sentences.',
  deviceTypes: ['generic'],          // values from schema.DEVICE_TYPES
  permissions: ['network.local'],    // declarative, shown in the UI
  capabilities: [
    { id: 'check', label: 'Health check', destructive: false },
    {
      id: 'power-off',
      label: 'Power off',
      destructive: true,
      confirm: 'Power this device off now?',
    },
    {
      id: 'launch',
      label: 'Launch app',
      destructive: false,
      args: [{ key: 'pkg', label: 'Package', type: 'text', required: true }],
    },
  ],
  limitations: ['Root-required features unavailable', 'Firmware flashing unsupported'],

  async probe(device, ctx) { /* → {ok, reachable, supported, info, error} */ },
  async status(device, ctx) { /* → {ok, reachable, state, metrics, alerts} */ },
  async command(device, ctx, commandId, args) { /* → {ok, message, error} */ },
};
```

The registry validates the manifest at load time. Missing `probe`/`status`, a bad
id, or a non-array capability list makes the plugin fail to load with a visible
registry error — never a crash.

## Device record

Plugins receive the sanitised store record:

```js
{
  id, name, type, pluginId,
  host, port, secure, baseUrl,
  credentialId, room, tags, notes, enabled,
  capabilities: { /* per-device hints you define */ },
  manufacturer, model, firmware
}
```

Use `baseUrl` when present, otherwise build from host/port. `src/main/plugins/util.js`
provides `deviceUrl`, `authFor`, `headersFor` and `summariseResponse`.

## Context (`ctx`)

| Member | Use |
| --- | --- |
| `ctx.http` | `request`, `getJson`, `snapshot`, `parseAuthHeader` (main process only) |
| `ctx.secrets.get(credentialId)` | decrypted credential string or `null` |
| `ctx.settings` | current Helios settings |
| `ctx.mqtt` | shared connections: `connect`, `publish`, `status`, `getValue` |
| `ctx.log(message)` | main-process log |
| `ctx.saveDeviceSecret(device, label, value)` | encrypt a pairing key and attach it to the device |
| `ctx.patchDevice(id, patch)` | update device metadata (e.g. learned model name) |

Credential format is your choice: `util.authFor` understands either a raw token
or JSON `{username, password}`. Never log a credential.

## Return contracts

**probe** — explain what is possible and what is not:

```js
return {
  ok: true,
  reachable: true,
  supported: true,
  info: { model: 'X100', firmware: '2.4.1' },
  capabilities,                 // include for the UI
  limitations: ['PTZ unsupported'],
};
```

**status** — what the poller stores:

```js
return {
  ok: true,
  reachable: true,
  latencyMs: 12,
  state: { power: 'on', volume: 14 },      // shown in widgets
  metrics: { volume: 14 },                 // numeric, graphed over time
  alerts: [{ severity: 'warning', message: '…' }],
  detail: { /* optional */ },
};
```

**command** — one capability at a time. Return `{ok:false, error}` with a specific
reason instead of throwing. Never fake success.

## Destructive capabilities

Mark them in the manifest. The IPC layer will then:
1. refuse the call without a token,
2. return `{needsConfirmation, prompt}` to the renderer,
3. require `confirm:create` for the exact `deviceId:commandId`,
4. consume the token (120 s TTL, single use) on the retry.

The plugin itself does not need to implement confirmation logic.

## Timeouts and failures

The registry wraps every call: 15 s for `status`, 20 s for `probe`, 25 s for
`command`. Anything thrown, timed out or `undefined` becomes
`{ok:false, error}` — one bad adapter cannot hang the console.

## Building a plugin without code (no plugin needed)

Before writing a plugin, check whether the generic widgets already cover it:
`graph`, `gauge`, `label`, `indicator`, `switch`, `button`, `json-feed`,
`mqtt-feed`, `websocket-feed` and `embed` read arbitrary HTTP JSON, MQTT and
WebSocket sources with dot-path mapping, entirely from Widget Studio.

## User plugins

Built-in plugins live in `src/main/plugins/` and ship with the app. User plugins
go in `data/plugins/*.js`.

- Disabled by default (`settings.allowUserPlugins = false`).
- Enabling is owner-only, audited, and preceded by a modal warning.
- Each file's SHA-256 is recorded in the registry diagnostics.
- Blocked files are listed with their hash and reason, not silently ignored.

**A user plugin is JavaScript with main-process privileges.** Treat it as code you
would run from a terminal. Helios can tell you which hash it loaded; it cannot
sandbox Node.

## Example: a minimal HTTP switch

```js
'use strict';
const util = require('./util');

module.exports = {
  id: 'simpleswitch',
  name: 'Simple HTTP switch',
  version: '1.0.0',
  description: 'Toggles a device that exposes /on and /off.',
  deviceTypes: ['plug'],
  permissions: ['network.local'],
  capabilities: [
    { id: 'on', label: 'Turn on', destructive: false },
    { id: 'off', label: 'Turn off', destructive: false },
  ],
  limitations: ['No authentication', 'No state feedback'],
  async probe(device, ctx) {
    const r = await ctx.http.request(util.deviceUrl(device, '/'), { timeoutMs: 4000 });
    return { ok: r.ok, reachable: r.status > 0, supported: r.status > 0, error: r.error || null };
  },
  async status(device, ctx) {
    const p = await this.probe(device, ctx);
    return { ok: p.ok, reachable: p.reachable, state: {}, metrics: {}, alerts: [] };
  },
  async command(device, ctx, commandId) {
    if (!['on', 'off'].includes(commandId)) return { ok: false, error: `unsupported: ${commandId}` };
    const r = await ctx.http.request(util.deviceUrl(device, `/${commandId}`), { method: 'POST' });
    return r.ok ? { ok: true, message: `Turned ${commandId}` } : { ok: false, error: r.error || `HTTP ${r.status}` };
  },
};
```

Drop it in `data/plugins/`, enable user plugins in **Plugins**, then add a device
with plugin `simpleswitch`.

## Testing a plugin

The repository's own tests are the template:

```js
const { createPluginRegistry } = require('../src/main/plugins/registry');
const registry = createPluginRegistry({});
const result = await registry.probe(device, ctx);      // ctx built by the test
assert.equal(result.ok, true);
```

See `tests/plugins.test.js` for a live local HTTP server, manifest validation,
timeout containment, and the user-plugin hash gate.
