'use strict';
/**
 * LG webOS television plugin.
 *
 * Uses the documented second-screen (SSAP) WebSocket protocol on port 3000.
 * The first connection triggers an on-screen pairing prompt; the TV returns a
 * client-key that Helios stores encrypted and reuses. No root, no firmware.
 *
 * Capability check: if this runtime has no WebSocket client the plugin says so
 * instead of pretending to work.
 */
const util = require('./util');

const capabilities = [
  { id: 'power-off', label: 'Power off', destructive: true, confirm: 'Turn this television off now?' },
  { id: 'home', label: 'Home', destructive: false },
  { id: 'volume-up', label: 'Volume up', destructive: false },
  { id: 'volume-down', label: 'Volume down', destructive: false },
  { id: 'mute-toggle', label: 'Mute / unmute', destructive: false },
  { id: 'play', label: 'Play', destructive: false },
  { id: 'pause', label: 'Pause', destructive: false },
  { id: 'stop', label: 'Stop', destructive: false },
  { id: 'launch-app', label: 'Launch app', destructive: false, args: [{ key: 'appId', label: 'App id', type: 'text', required: true }] },
];

const MANIFEST = {
  manifestVersion: 1,
  appVersion: '1.0',
  signed: {
    created: '20240101',
    appId: 'com.helios.commandcentre',
    vendorId: 'com.helios',
    localizedAppNames: { '': { '': 'Helios' } },
    localizedVendorNames: { '': { '': 'Helios' } },
    permissions: [
      'CONTROL_POWER', 'CONTROL_AUDIO', 'CONTROL_INPUT_MEDIA_PLAYBACK',
      'CONTROL_INPUT_TV', 'READ_INSTALLED_APPS', 'CONTROL_INPUT_JOYSTICK',
    ],
    serial: 'helios-0001',
  },
};

function wsUrl(device) {
  const host = device.host;
  return `ws://${host}:${device.port || 3000}`;
}

function exchange(device, ctx, messages, timeoutMs) {
  return new Promise((resolve) => {
    if (typeof WebSocket === 'undefined') {
      resolve({ ok: false, error: 'This runtime has no WebSocket client; LG control is unavailable.', unsupported: true });
      return;
    }
    const clientKey = device.credentialId && ctx.secrets ? ctx.secrets.get(device.credentialId) : '';
    const socket = new WebSocket(wsUrl(device));
    const received = [];
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      resolve(Object.assign({ ok: true, messages: received }, payload || {}));
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'LG television did not answer in time' }), timeoutMs || 9000);

    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({
          id: 'helios_register',
          type: 'register',
          payload: Object.assign(
            { forcePairing: false, pairingType: 'PROMPT', manifest: MANIFEST },
            clientKey ? { 'client-key': clientKey } : {}
          ),
        })
      );
    });
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      received.push(message);
      if (message.type === 'registered' && message.payload && message.payload['client-key']) {
        if (!clientKey && ctx.saveDeviceSecret) {
          ctx.saveDeviceSecret(device, 'LG webOS pairing key', message.payload['client-key']);
        }
        if (!messages.length) {
          finish({ ok: true, paired: true, clientKey: message.payload['client-key'] });
          return;
        }
        for (const request of messages) socket.send(JSON.stringify(request));
      } else if (message.type === 'error') {
        finish({ ok: false, error: message.error || 'LG rejected the request', paired: false });
      } else if (message.id && /^helios_/.test(message.id) === false && message.type === 'response') {
        finish({ ok: true });
      }
    });
    socket.addEventListener('error', () => finish({ ok: false, error: 'LG WebSocket error (port 3000 unreachable?)' }));
  });
}

async function probe(device, ctx) {
  const response = await exchange(device, ctx, [], 8000);
  if (response.unsupported) return { ok: false, reachable: false, supported: false, error: response.error, capabilities };
  if (!response.ok) {
    return {
      ok: false,
      reachable: false,
      supported: true,
      error: response.error,
      capabilities,
      limitations: ['Pairing must be accepted on the television'],
    };
  }
  return {
    ok: true,
    reachable: true,
    supported: true,
    info: { model: 'LG webOS television', firmware: 'webOS', connection: response.paired ? 'paired' : 'existing key' },
    capabilities,
    limitations: ['Firmware replacement unsupported', 'Root not available on retail webOS'],
  };
}

async function status(device, ctx) {
  const response = await exchange(
    device,
    ctx,
    [
      { id: 'helios_vol', type: 'request', uri: 'ssap://audio/getVolume' },
      { id: 'helios_app', type: 'request', uri: 'ssap://com.webos.applicationManager/getForegroundAppInfo' },
    ],
    9000
  );
  if (!response.ok) {
    return {
      ok: false,
      reachable: false,
      error: response.error,
      alerts: [{ severity: 'warning', message: response.error }],
    };
  }
  const volume = response.messages.find((message) => message.id === 'helios_vol');
  const app = response.messages.find((message) => message.id === 'helios_app');
  const vol = volume && volume.payload ? volume.payload : {};
  const foreground = app && app.payload ? app.payload : {};
  return {
    ok: true,
    reachable: true,
    state: {
      power: 'on',
      volume: typeof vol.volume === 'number' ? vol.volume : null,
      muted: Boolean(vol.muted),
      currentApp: foreground.appId || '',
      playing: Boolean(foreground.appId),
    },
    metrics: { volume: typeof vol.volume === 'number' ? vol.volume : 0 },
    alerts: [],
  };
}

const URI_MAP = {
  'power-off': ['ssap://system/turnOff', undefined],
  home: ['ssap://system.launcher/launch', { id: 'com.webos.app.home' }],
  'volume-up': ['ssap://audio/volumeUp', undefined],
  'volume-down': ['ssap://audio/volumeDown', undefined],
  play: ['ssap://media.controls/play', undefined],
  pause: ['ssap://media.controls/pause', undefined],
  stop: ['ssap://media.controls/stop', undefined],
};

async function command(device, ctx, commandId, args) {
  if (commandId === 'mute-toggle') {
    const current = await status(device, ctx);
    const muted = Boolean(current.state && current.state.muted);
    const response = await exchange(
      device,
      ctx,
      [{ id: 'helios_mute', type: 'request', uri: 'ssap://audio/setMute', payload: { mute: !muted } }],
      8000
    );
    return { ok: response.ok, message: response.ok ? `${muted ? 'Unmuted' : 'Muted'}` : response.error };
  }
  if (commandId === 'launch-app') {
    const appId = args && args.appId;
    if (!appId) return { ok: false, error: 'app id required' };
    const response = await exchange(
      device,
      ctx,
      [{ id: 'helios_launch', type: 'request', uri: 'ssap://system.launcher/launch', payload: { id: String(appId) } }],
      8000
    );
    return { ok: response.ok, message: response.ok ? `Launched ${appId}` : response.error, error: response.ok ? null : response.error };
  }
  const entry = URI_MAP[commandId];
  if (!entry) return { ok: false, error: `unsupported command: ${commandId}` };
  const [uri, payload] = entry;
  const response = await exchange(device, ctx, [{ id: 'helios_cmd', type: 'request', uri, payload }], 8000);
  return { ok: response.ok, message: response.ok ? `${commandId} sent` : response.error, error: response.ok ? null : response.error };
}

module.exports = {
  id: 'lgwebos',
  name: 'LG webOS',
  version: '1.0.0',
  description: 'LG televisions over the local SSAP WebSocket protocol, with on-screen pairing.',
  deviceTypes: ['tv_lg'],
  capabilities,
  permissions: ['network.local', 'websocket.local'],
  probe,
  status,
  command,
};
