'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const crypto = require('node:crypto');
const { createPluginRegistry } = require('../src/main/plugins/registry');
const schema = require('../src/shared/schema');

const KEY = Buffer.from('0123456789abcdef', 'utf8');
const DEVICE_ID = 'tuya34-dev';

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function aesEncrypt(key, data, pad) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  if (pad === false) cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function aesDecrypt(key, data, pad) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  if (pad === false) decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function xor(a, b) {
  const out = Buffer.alloc(16);
  for (let index = 0; index < 16; index += 1) out[index] = a[index] ^ b[index];
  return out;
}

function pack(seq, command, payload, key) {
  const header = Buffer.alloc(16);
  header.writeUInt32BE(0x000055aa, 0);
  header.writeUInt32BE(seq >>> 0, 4);
  header.writeUInt32BE(command, 8);
  header.writeUInt32BE(payload.length + 32 + 4, 12);
  const body = Buffer.concat([header, payload]);
  const footer = Buffer.alloc(4);
  footer.writeUInt32BE(0x0000aa55, 0);
  return Buffer.concat([body, hmac(key, body), footer]);
}

/** A fake 3.4 device: full handshake, HMAC check, DP_QUERY and CONTROL. */
function fakeTuya34(t, options) {
  const opts = options || {};
  const state = { last: null, handshakes: 0 };
  const remoteNonce = Buffer.from('fedcba9876543210', 'utf8');
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let stage = 'start';
    let localNonce = null;
    let sessionKey = null;

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 16) return;
        const total = 16 + buffer.readUInt32BE(12);
        if (buffer.length < total) return;
        const frame = buffer.subarray(0, total);
        buffer = buffer.subarray(total);
        const signed = frame.subarray(0, total - 36);
        const tag = frame.subarray(total - 36, total - 4);
        const key = stage === 'ready' ? sessionKey : KEY;
        if (!hmac(key, signed).equals(tag)) {
          socket.destroy();
          return;
        }
        const command = frame.readUInt32BE(8);
        const ciphertext = frame.subarray(16, total - 36);
        let plain;
        try {
          // Handshake payloads are aligned binary values with no PKCS#7 padding.
          plain = aesDecrypt(key, ciphertext, stage === 'ready');
        } catch {
          socket.destroy();
          return;
        }
        if (stage === 'start' && command === 3) {
          state.handshakes += 1;
          localNonce = Buffer.from(plain);
          const proof = hmac(KEY, localNonce);
          const reply = aesEncrypt(KEY, Buffer.concat([remoteNonce, proof]), false);
          const retcode = Buffer.alloc(4);
          socket.write(pack(2, 4, Buffer.concat([retcode, reply]), KEY));
          continue;
        }
        if (stage === 'start' && command === 5) {
          if (!plain.equals(hmac(KEY, remoteNonce))) {
            socket.destroy();
            return;
          }
          sessionKey = aesEncrypt(KEY, xor(localNonce, remoteNonce), false);
          stage = 'ready';
          continue;
        }
        if (stage !== 'ready') {
          socket.destroy();
          return;
        }
        let json = null;
        let text = plain.toString('utf8').replace(/\0+$/, '');
        if (text.startsWith('3.4')) text = text.slice(15).replace(/^\0+/, '');
        try {
          json = JSON.parse(text);
        } catch {
          socket.destroy();
          return;
        }
        state.last = json;
        const retcode = Buffer.alloc(4);
        if (command === 10) {
          const body = JSON.stringify({ dps: { 1: opts.power !== false, 3: 55 }, devId: DEVICE_ID });
          const payload = Buffer.concat([Buffer.from('3.4'), Buffer.alloc(12), Buffer.from(body)]);
          socket.write(pack(3, 8, Buffer.concat([retcode, aesEncrypt(sessionKey, payload)]), sessionKey));
          continue;
        }
        socket.write(pack(4, 8, Buffer.concat([retcode, aesEncrypt(sessionKey, Buffer.from('{}'))]), sessionKey));
      }
    });
    socket.on('error', () => {});
  });
  return { server, state };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function context(password) {
  return {
    http: require('../src/main/http'),
    secrets: { get: () => JSON.stringify({ username: DEVICE_ID, password }), set: () => ({ id: 'cred_tuya34' }) },
    settings: schema.DEFAULT_SETTINGS,
    mqtt: { getValue: () => null, connect: () => ({ ok: false }), publish: () => false, status: () => null },
    log: () => {},
  };
}

function device(port) {
  return {
    id: 'dev_tuya34',
    name: 'Tuya 3.4 bulb',
    type: 'light',
    host: '127.0.0.1',
    port,
    pluginId: 'tuya',
    credentialId: 'cred_tuya34',
    capabilities: { tuyaDeviceId: DEVICE_ID },
  };
}

test('Tuya 3.4 frame codec round-trips with HMAC and session header', () => {
  const { packFrame34, parseFrame34 } = require('../src/main/plugins/tuya')._codec34;
  const key = crypto.randomBytes(16);
  const payload = aesEncrypt(key, Buffer.from('{"hello":"world"}'));
  // Device frames carry a 4-byte return code before the ciphertext.
  const frame = packFrame34(7, 7, Buffer.concat([Buffer.alloc(4), payload]), key);
  const parsed = parseFrame34(frame, key);
  assert.equal(parsed.command, 7);
  assert.deepEqual(parsed.json, { hello: 'world' });
  // A flipped byte must fail the HMAC rather than decrypt to nonsense.
  const tampered = Buffer.from(frame);
  tampered[20] ^= 0xff;
  assert.equal(parseFrame34(tampered, key).error, 'bad hmac');
});

test('a Tuya 3.4 device is identified, read and controlled', async (t) => {
  const fake = fakeTuya34(t);
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const registry = createPluginRegistry({});
  const probe = await registry.probe(device(port), context(KEY.toString('utf8')));
  assert.equal(probe.ok, true);
  assert.equal(probe.info.protocol, '3.4');
  assert.equal(fake.state.handshakes, 1);

  const status = await registry.status(device(port), context(KEY.toString('utf8')));
  assert.equal(status.ok, true);
  assert.equal(status.state.power, 'on');
  assert.equal(status.state.brightness, 55);

  const off = await registry.command(device(port), context(KEY.toString('utf8')), 'power-off');
  assert.equal(off.ok, true);
  assert.equal(off.protocol, '3.4');
  assert.deepEqual(fake.state.last.dps, { 1: false });
});

test('a wrong 3.4 local key fails the handshake and is not retried blindly', async (t) => {
  const fake = fakeTuya34(t);
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const registry = createPluginRegistry({});
  const probe = await registry.probe(device(port), context('abcdefghijklmnop'));
  assert.equal(probe.ok, false);
  assert.match(probe.error, /local key/i);
});

test('3.4 status tolerates a device that reports power off', async (t) => {
  const fake = fakeTuya34(t, { power: false });
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const registry = createPluginRegistry({});
  const status = await registry.status(device(port), context(KEY.toString('utf8')));
  assert.equal(status.ok, true);
  assert.equal(status.state.power, 'off');
  assert.equal(status.detail.protocol, '3.4');
});
