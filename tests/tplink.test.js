'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { createPluginRegistry } = require('../src/main/plugins/registry');
const schema = require('../src/shared/schema');

const EMAIL = 'owner@example.test';
const PASSWORD = 'correct horse battery';

function sha1(value) {
  return crypto.createHash('sha1').update(value).digest();
}

function sha256(...parts) {
  const hash = crypto.createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function seqBytes(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value >>> 0, 0);
  return bytes;
}

/** Independent implementation of the KLAP cipher, mirroring the device side. */
function cipher(localSeed, remoteSeed, authHash) {
  const combined = Buffer.concat([localSeed, remoteSeed, authHash]);
  const key = sha256(Buffer.from('lsk'), combined).subarray(0, 16);
  const ivHash = sha256(Buffer.from('iv'), combined);
  const ivBase = ivHash.subarray(0, 12);
  const sig = sha256(Buffer.from('ldk'), combined).subarray(0, 28);
  let seq = ivHash.readInt32BE(12);

  function ivFor(value) {
    const iv = Buffer.alloc(16);
    ivBase.copy(iv, 0);
    iv.writeUInt32BE(value >>> 0, 12);
    return iv;
  }

  return {
    encrypt(text) {
      seq = (seq + 1) | 0;
      const encryptor = crypto.createCipheriv('aes-128-cbc', key, ivFor(seq));
      const ciphertext = Buffer.concat([encryptor.update(Buffer.from(text, 'utf8')), encryptor.final()]);
      const signature = sha256(sig, seqBytes(seq), ciphertext);
      return { seq, payload: Buffer.concat([signature, ciphertext]) };
    },
    decrypt(value, buffer) {
      const decryptor = crypto.createDecipheriv('aes-128-cbc', key, ivFor(value));
      return Buffer.concat([decryptor.update(buffer.subarray(32)), decryptor.final()]).toString('utf8');
    },
    signature() {
      return sig;
    },
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function fakeTapo(t) {
  const authHash = sha256(sha1(EMAIL), sha1(PASSWORD));
  const sessions = new Map();
  const state = { deviceOn: false, brightness: 40, calls: [] };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://device');
    const body = await readBody(req);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html', server: 'TP-Link' });
      res.end('<html><body>Tapo device</body></html>');
      return;
    }

    if (url.pathname === '/app/handshake1' && req.method === 'POST') {
      const localSeed = body;
      const remoteSeed = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
      const session = { localSeed, remoteSeed, cipher: cipher(localSeed, remoteSeed, authHash) };
      const cookie = `TP_SESSIONID=${crypto.randomBytes(6).toString('hex')}`;
      sessions.set(cookie, session);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'set-cookie': `${cookie}; Path=/` });
      res.end(Buffer.concat([remoteSeed, sha256(localSeed, remoteSeed, authHash)]));
      return;
    }

    const cookie = String(req.headers.cookie || '').split(';')[0];

    if (url.pathname === '/app/handshake2' && req.method === 'POST') {
      const session = sessions.get(cookie);
      if (!session) {
        res.writeHead(403);
        res.end();
        return;
      }
      const expected = sha256(session.remoteSeed, session.localSeed, authHash);
      if (!body.equals(expected)) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(200);
      res.end();
      return;
    }

    if (url.pathname === '/app/request' && req.method === 'POST') {
      const session = sessions.get(cookie);
      if (!session) {
        res.writeHead(403);
        res.end();
        return;
      }
      const seq = Number(url.searchParams.get('seq'));
      const signature = body.subarray(0, 32);
      const ciphertext = body.subarray(32);
      if (!signature.equals(sha256(session.cipher.signature(), seqBytes(seq), ciphertext))) {
        res.writeHead(403);
        res.end();
        return;
      }
      let request;
      try {
        request = JSON.parse(session.cipher.decrypt(seq, body));
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      state.calls.push(request);
      if (request.method === 'set_device_info') state.deviceOn = request.params.device_on === true;
      if (request.method === 'set_brightness') state.brightness = Number(request.params.brightness);
      const result =
        request.method === 'get_device_info'
          ? {
              device_on: state.deviceOn,
              brightness: state.brightness,
              model: 'P110',
              nickname: 'Test plug',
              fw_ver: '1.2.3',
              device_id: 'tapo-test-id',
            }
          : {};
      const reply = session.cipher.encrypt(JSON.stringify({ error_code: 0, result }));
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(reply.payload);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { port: server.address().port, state };
}

function context(username, password) {
  const credential = JSON.stringify({ username, password });
  return {
    http: require('../src/main/http'),
    secrets: { get: (id) => (id === 'cred_tapo' ? credential : null), set: () => ({ id: 'cred_tapo' }) },
    settings: schema.DEFAULT_SETTINGS,
    mqtt: { getValue: () => null, connect: () => ({ ok: false }), publish: () => false, status: () => null },
    log: () => {},
  };
}

function tapoDevice(port) {
  return schema.sanitiseDevice({
    id: 'dev_tapo',
    name: 'Tapo plug',
    type: 'tapo_plug',
    host: '127.0.0.1',
    // Port 9 is closed: the Kasa TCP attempt fails immediately, so the KLAP
    // path is exercised without waiting for a timeout.
    port: 9,
    baseUrl: `http://127.0.0.1:${port}`,
    pluginId: 'tplink',
    credentialId: 'cred_tapo',
  });
}

test('KLAP auth hash matches sha256(sha1(email) + sha1(password))', () => {
  const plugin = require('../src/main/plugins/tplink');
  const [tapo] = plugin._klap.authHashes(EMAIL, PASSWORD);
  assert.equal(tapo.toString('hex'), sha256(sha1(EMAIL), sha1(PASSWORD)).toString('hex'));
  for (const id of ['tapo_light', 'tapo_plug']) {
    const type = schema.DEVICE_TYPES.find((entry) => entry.id === id);
    assert.equal(type.plugin, 'tplink');
    assert.equal(type.defaultPort, 80);
  }
  assert.match(plugin.credentialHint, /TP-Link account email/i);
});

test('a Tapo device is probed through the KLAP handshake', async (t) => {
  const fake = await fakeTapo(t);
  const registry = createPluginRegistry({});
  const result = await registry.probe(tapoDevice(fake.port), context(EMAIL, PASSWORD));
  assert.equal(result.ok, true);
  assert.equal(result.supported, true);
  assert.equal(result.info.transport, 'tapo-klap');
  assert.equal(result.info.model, 'P110');
  assert.equal(result.info.friendlyName, 'Test plug');
  assert.ok(result.capabilities.some((entry) => entry.id === 'power-on'));
});

test('Tapo status and power commands reach the device', async (t) => {
  const fake = await fakeTapo(t);
  const registry = createPluginRegistry({});
  const ctx = context(EMAIL, PASSWORD);
  const off = await registry.status(tapoDevice(fake.port), ctx);
  assert.equal(off.ok, true);
  assert.equal(off.state.power, 'off');

  const noCredential = await registry.status(tapoDevice(fake.port), context('', ''));
  assert.equal(noCredential.ok, false);
  assert.equal(noCredential.needsSetup, true);
  assert.match(noCredential.error, /account email and password/i);

  const on = await registry.command(tapoDevice(fake.port), ctx, 'power-on', {});
  assert.equal(on.ok, true);
  assert.equal(on.transport, 'tapo-klap');
  assert.equal(fake.state.deviceOn, true);

  const after = await registry.status(tapoDevice(fake.port), ctx);
  assert.equal(after.state.power, 'on');

  const bright = await registry.command(tapoDevice(fake.port), ctx, 'set-brightness', { level: 75 });
  assert.equal(bright.ok, true);
  assert.equal(fake.state.brightness, 75);
});

test('a wrong TP-Link password is rejected, not guessed', async (t) => {
  const fake = await fakeTapo(t);
  const registry = createPluginRegistry({});
  const result = await registry.probe(tapoDevice(fake.port), context(EMAIL, 'wrong password'));
  assert.equal(result.ok, true);
  assert.equal(result.needsSetup, true);
  assert.match(result.error, /email or password/i);
  assert.equal(fake.state.calls.length, 0);
});
