'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');

const { createPluginRegistry } = require('../src/main/plugins/registry');
const { classify } = require('../src/main/discovery');
const schema = require('../src/shared/schema');
const tplink = require('../src/main/plugins/tplink');
const tuya = require('../src/main/plugins/tuya');
const sky = require('../src/main/plugins/sky');

function context(overrides) {
  return Object.assign(
    {
      http: require('../src/main/http'),
      secrets: { get: () => null, set: () => ({ id: 'cred_x' }) },
      settings: schema.DEFAULT_SETTINGS,
      mqtt: { getValue: () => null, connect: () => ({ ok: false }), publish: () => false, status: () => null },
      log: () => {},
    },
    overrides || {}
  );
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* A minimal Kasa peer: same framing, same codec, so the adapter's real socket
   path is exercised instead of being mocked out. */
function kasaServer(reply) {
  const state = { last: null };
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < length + 4) return;
        const payload = tplink._codec.decode(buffer.slice(4, 4 + length));
        buffer = buffer.slice(4 + length);
        state.last = payload;
        socket.write(tplink._codec.encode(reply(payload)));
      }
    });
    socket.on('error', () => {});
  });
  return { server, state };
}

test('TP-Link Kasa codec round-trips a payload', () => {
  const payload = { system: { get_sysinfo: {} }, note: 'lamp' };
  const encoded = tplink._codec.encode(payload);
  assert.ok(encoded.length > 4);
  assert.notEqual(encoded[4], '{'.charCodeAt(0));
  assert.deepEqual(tplink._codec.decode(encoded.slice(4)), payload);
});

test('TP-Link probe reads real identity over the socket protocol', async (t) => {
  const { server } = kasaServer(() => ({
    system: { get_sysinfo: { alias: 'Desk lamp', model: 'HS100(UK)', relay_state: 1, sw_ver: '1.2.6', mac: 'AABBCCDDEEFF', is_dimmable: 0 } },
  }));
  const port = await listen(server);
  t.after(() => server.close());
  const registry = createPluginRegistry({});
  const device = { id: 'dev_kasa', name: 'Desk lamp', type: 'plug', host: '127.0.0.1', port, pluginId: 'tplink' };
  const result = await registry.probe(device, context());
  assert.equal(result.ok, true);
  assert.equal(result.info.model, 'HS100(UK)');
  assert.equal(result.info.friendlyName, 'Desk lamp');
  assert.equal(result.info.relayState, 'on');
});

test('TP-Link power-off sends set_relay_state 0', async (t) => {
  const { server, state } = kasaServer((payload) =>
    payload.system && payload.system.set_relay_state
      ? { system: { set_relay_state: { err_code: 0 } } }
      : { system: { get_sysinfo: { model: 'HS100', relay_state: 1 } } }
  );
  const port = await listen(server);
  t.after(() => server.close());
  const registry = createPluginRegistry({});
  const device = { id: 'dev_kasa2', name: 'Desk lamp', type: 'plug', host: '127.0.0.1', port, pluginId: 'tplink' };
  const result = await registry.command(device, context(), 'power-off');
  assert.equal(result.ok, true);
  assert.equal(state.last.system.set_relay_state.state, 0);
});

function tuyaServer(reply) {
  const state = { last: null };
  const key = '0123456789abcdef';
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 20) return;
      const length = buffer.readUInt32BE(12);
      if (buffer.length < 16 + length) return;
      const frame = tuya._codec.parseFrame(buffer, key);
      buffer = Buffer.alloc(0);
      if (!frame) return;
      state.last = frame.json;
      socket.write(tuya._codec.buildFrame(2, 8, reply(frame), key));
    });
    socket.on('error', () => {});
  });
  return { server, state, key };
}

test('Tuya probe identifies an unconfigured device on port 6668', async (t) => {
  const server = net.createServer((socket) => socket.on('error', () => {}));
  const port = await listen(server);
  t.after(() => server.close());
  const registry = createPluginRegistry({});
  const device = { id: 'dev_tuya0', name: 'Bulb', type: 'light', host: '127.0.0.1', port, pluginId: 'tuya' };
  const result = await registry.probe(device, context());
  assert.equal(result.ok, true);
  assert.equal(result.needsSetup, true);
  assert.equal(result.info.manufacturer, 'Tuya');
});

test('Tuya status and control use the stored local key', async (t) => {
  for (const id of ['tuya_light', 'tuya_plug']) {
    const entry = schema.DEVICE_TYPES.find((type) => type.id === id);
    assert.equal(entry.plugin, 'tuya');
    assert.equal(entry.defaultPort, 6668);
  }
  assert.ok(tuya.capabilities.some((cap) => cap.id === 'set-brightness'));
  const { server, state, key } = tuyaServer((frame) =>
    frame.command === tuya._codec.CMD.DP_QUERY
      ? { devId: 'tuya-dev', dps: { 1: true, 3: 42 } }
      : { devId: 'tuya-dev' }
  );
  const port = await listen(server);
  t.after(() => server.close());
  const registry = createPluginRegistry({});
  const device = {
    id: 'dev_tuya1', name: 'Hallway bulb', type: 'light', host: '127.0.0.1', port,
    pluginId: 'tuya', credentialId: 'cred_tuya', capabilities: { tuyaDeviceId: 'tuya-dev' },
  };
  const ctx = context({
    secrets: { get: () => JSON.stringify({ username: 'tuya-dev', password: key }), set: () => ({ id: 'cred_tuya' }) },
  });
  const status = await registry.status(device, ctx);
  assert.equal(status.ok, true);
  assert.equal(status.state.power, 'on');
  assert.equal(status.state.brightness, 42);

  const command = await registry.command(device, ctx, 'power-off');
  assert.equal(command.ok, true);
  assert.deepEqual(state.last.dpId, [1]);
  assert.equal(state.last.value, false);

  const brightness = await registry.command(device, ctx, 'set-brightness', { level: 77 });
  assert.equal(brightness.ok, true);
  assert.deepEqual(state.last.dpId, [3]);
  assert.equal(state.last.value, 77);
});

test('Sky REST identity and power state come from the box itself', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/as/system/information') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        manufacturer: 'Sky',
        hardwareModel: 'ES240',
        modelNumber: 'Q112.000.21.00L',
        serialNumber: '0627086857',
        ASVersion: 'Q112.000.21.00',
        powerStatus: 'STANDBY',
        deviceType: 'GATEWAYSTB',
        uhdCapable: true,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await listen(server);
  t.after(() => server.close());
  const registry = createPluginRegistry({});
  const device = {
    id: 'dev_sky', name: 'Sky Q', type: 'sky', host: '127.0.0.1', port,
    pluginId: 'sky', capabilities: { infoPort: port, remotePorts: [1] },
  };
  const result = await registry.probe(device, context());
  assert.equal(result.ok, true);
  assert.equal(result.info.model, 'ES240');
  assert.equal(result.info.powerState, 'standby');
  const status = await registry.status(device, context());
  assert.equal(status.state.power, 'standby');
});

test('Sky Stream is identified on its 8091 RICS port without claiming control', async (t) => {
  const server = net.createServer((socket) => socket.on('error', () => {}));
  const port = await listen(server);
  t.after(() => server.close());
  const registry = createPluginRegistry({});
  const device = {
    id: 'dev_stream', name: 'Sky Stream', type: 'sky', host: '127.0.0.1', port: 1,
    pluginId: 'sky', capabilities: { infoPort: 1, remotePorts: [1], ricsPort: port },
  };
  const result = await registry.probe(device, context());
  assert.equal(result.ok, true);
  assert.equal(result.info.ricsPort, port);
  assert.equal(result.info.transport, 'sky-rics');
  assert.equal(result.supported, false);
  assert.ok(result.limitations.some((line) => /8091|mutual TLS/i.test(line)));
});

test('Sky remote handshake writes the documented key packet twice', async (t) => {
  const packets = [];
  const server = net.createServer((socket) => {
    socket.write(Buffer.alloc(12, 9));
    let stage = 0;
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 0 && buffer.length >= 12) {
        buffer = buffer.slice(12);
        stage = 1;
        socket.write(Buffer.from([0x77]));
      }
      if (stage === 1 && buffer.length >= 1) {
        buffer = buffer.slice(1);
        stage = 2;
      }
      if (stage === 2 && buffer.length >= 16) {
        packets.push(Buffer.from(buffer.slice(0, 16)));
        buffer = buffer.slice(16);
      }
    });
    socket.on('error', () => {});
  });
  const port = await listen(server);
  t.after(() => server.close());
  const result = await sky._codec.sendKey({ host: '127.0.0.1' }, 1, port, 3000);
  assert.equal(result.ok, true);
  await wait(300);
  assert.equal(packets.length, 1);
  assert.deepEqual([...packets[0].slice(0, 8)], [4, 1, 0, 0, 0, 0, 224, 1]);
  assert.equal(packets[0][9], 0, 'second copy clears the length byte');
});

test('EZVIZ identifies the camera and returns an ISAPI snapshot', async (t) => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/ISAPI/System/deviceInfo')) {
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end('<DeviceInfo><manufacturer>EZVIZ</manufacturer><model>CS-C3N</model><serialNumber>ABC123</serialNumber><firmwareVersion>5.7.0</firmwareVersion></DeviceInfo>');
      return;
    }
    if (req.url.includes('/picture')) {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(jpeg);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><head><title>EZVIZ</title></head></html>');
  });
  const port = await listen(server);
  t.after(() => server.close());
  const registry = createPluginRegistry({});
  const device = { id: 'dev_cam', name: 'Drive camera', type: 'camera', host: '127.0.0.1', port, pluginId: 'ezviz' };
  const probe = await registry.probe(device, context());
  assert.equal(probe.ok, true);
  assert.equal(probe.info.model, 'CS-C3N');
  assert.equal(probe.info.isapi, true);

  const snapshot = await registry.command(device, context(), 'snapshot');
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.dataUrl, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
});

test('EZVIZ rejects account credentials with the verification-code path', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'text/html', 'www-authenticate': 'Digest realm="IPCamera"', server: 'webs' });
    res.end('Unauthorized');
  });
  const port = await listen(server);
  t.after(() => server.close());
  const registry = createPluginRegistry({});
  const device = { id: 'dev_ezviz', name: 'EZVIZ camera', type: 'camera', host: '127.0.0.1', port, pluginId: 'ezviz', credentialId: 'cred_x', capabilities: { ezvizCloud: false } };

  const anonymous = await registry.probe(device, context());
  assert.equal(anonymous.ok, false);
  assert.match(anonymous.error, /verification code/i);
  assert.match(anonymous.error, /admin/);

  const account = await registry.probe(
    device,
    context({ secrets: { get: () => JSON.stringify({ username: 'user@example.com', password: 'account-password' }), set: () => ({ id: 'cred_x' }) } })
  );
  assert.equal(account.ok, false);
  assert.match(account.error, /account email/i);
  assert.match(account.error, /verification code/i);
});

test('Halo is identified and control is refused with a reason', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><head><title>Ideal Halo</title></head><body>Halo Smart Interface</body></html>');
  });
  const port = await listen(server);
  t.after(() => server.close());
  const registry = createPluginRegistry({});
  const device = { id: 'dev_halo', name: 'Halo', type: 'heating', host: '127.0.0.1', port, pluginId: 'halo' };
  const probe = await registry.probe(device, context());
  assert.equal(probe.ok, true);
  assert.equal(probe.supported, false);
  const command = await registry.command(device, context(), 'set-temperature', {});
  assert.equal(command.ok, false);
  assert.match(command.error, /Halo app/i);
});

test('discovery classifies the smart-home protocols by port and fingerprint', () => {
  assert.equal(classify({ ports: [{ port: 9999, open: true }] }).plugin, 'tplink');
  assert.equal(classify({ ports: [{ port: 6668, open: true }] }).plugin, 'tuya');
  assert.equal(classify({ ports: [{ port: 9006, open: true }] }).plugin, 'sky');
  assert.equal(
    classify({ ports: [{ port: 80, open: true }], http: { ok: true, title: 'EZVIZ Studio' } }).plugin,
    'ezviz'
  );
  const halo = classify({ ports: [{ port: 80, open: true }], http: { ok: true, title: 'Ideal Halo' } });
  assert.equal(halo.plugin, 'halo');
  assert.equal(halo.type, 'heating');
  // A plain web page must not be promoted to a smart-home adapter.
  assert.equal(classify({ ports: [{ port: 80, open: true }], http: { ok: true, title: 'Welcome' } }).plugin, 'webapp');
  const tapo = classify({ hostname: 'L530.Home', ports: [{ port: 80, open: true }], http: { ok: true, server: 'SHIP 2.0' }, mdns: [], ssdp: [] });
  assert.equal(tapo.type, 'tapo_light');
  assert.equal(tapo.plugin, 'tplink');
});
