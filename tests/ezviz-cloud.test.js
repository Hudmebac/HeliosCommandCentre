'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const { createPluginRegistry } = require('../src/main/plugins/registry');
const cloud = require('../src/main/plugins/ezviz-cloud');
const schema = require('../src/shared/schema');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function md5(value) {
  return crypto.createHash('md5').update(value).digest('hex');
}

function context(overrides) {
  return Object.assign(
    {
      http: require('../src/main/http'),
      secrets: { get: () => JSON.stringify({ username: 'owner@example.com', password: 'secret' }), set: () => ({ id: 'cred_x' }) },
      settings: schema.DEFAULT_SETTINGS,
      mqtt: { getValue: () => null, connect: () => ({ ok: false }), publish: () => false, status: () => null },
      log: () => {},
    },
    overrides || {}
  );
}

test('EZVIZ cloud logs in, finds the account camera, reports status and sends PTZ', async (t) => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const seen = { login: null, pagelistSession: '', ptz: null };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/v3/users/login/v5') {
        seen.login = new URLSearchParams(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ meta: { code: 200 }, loginSession: { sessionId: 'session-1', rfSessionId: 'refresh-1' }, loginArea: { apiDomain: 'apiieu.ezvizlife.com' }, loginUser: { username: 'Owner' } }));
        return;
      }
      if (req.url.startsWith('/v3/userdevices/v1/resources/pagelist')) {
        seen.pagelistSession = String(req.headers.sessionid || '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          meta: { code: 200 },
          deviceInfos: [{ deviceSerial: 'ABC123', deviceName: 'Drive camera', deviceCategory: 'CAMERA', deviceType: 'CS-C3N', version: '5.7.0' }],
          CONNECTION: [{ deviceSerial: 'ABC123', status: 1, localIp: '192.168.0.50', localRtspPort: 554 }],
          SWITCH: [{ deviceSerial: 'ABC123', privacy: false, sleep: false }],
        }));
        return;
      }
      if (req.url === '/v3/devices/ABC123/ptzControl' && req.method === 'PUT') {
        seen.ptz = new URLSearchParams(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ meta: { code: 200, msg: 'ok' } }));
        return;
      }
      if (req.url === '/v3/devconfig/v1/ABC123/1/capture' && req.method === 'PUT') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ meta: { code: 200 }, data: { picUrl: `http://127.0.0.1:${port}/capture.jpg` } }));
        return;
      }
      if (req.url === '/capture.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(jpeg);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ meta: { code: 404 } }));
    });
  });
  const port = await listen(server);
  t.after(() => server.close());
  cloud._resetSessions();

  const registry = createPluginRegistry({});
  const device = {
    id: 'dev_ezviz_cloud', name: 'Drive camera', type: 'camera', host: '', port: 0, pluginId: 'ezviz',
    credentialId: 'cred_x',
    capabilities: { ezvizCloud: true, ezvizApiBase: `http://127.0.0.1:${port}`, ezvizSerial: 'ABC123' },
  };

  const probe = await registry.probe(device, context());
  assert.equal(probe.ok, true);
  assert.equal(probe.info.transport, 'ezviz-cloud');
  assert.equal(probe.info.model, 'CS-C3N');
  assert.equal(seen.login.get('account'), 'owner@example.com');
  assert.equal(seen.login.get('password'), md5('secret'));
  assert.equal(seen.login.get('featureCode'), md5('owner@example.com'));
  assert.equal(seen.pagelistSession, 'session-1');

  const status = await registry.status(device, context());
  assert.equal(status.ok, true);
  assert.equal(status.state.online, true);
  assert.equal(status.state.localIp, '192.168.0.50');

  const ptz = await registry.command(device, context(), 'ptz-left');
  assert.equal(ptz.ok, true);
  assert.equal(seen.ptz.get('command'), 'LEFT');
  assert.equal(seen.ptz.get('action'), 'START');
  assert.equal(seen.ptz.get('serial'), 'ABC123');

  const shot = await registry.command(device, context(), 'snapshot');
  assert.equal(shot.ok, true);
  assert.equal(shot.dataUrl, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
});

test('EZVIZ cloud selects the only camera when no serial is stored', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/v3/users/login/v5') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ meta: { code: 200 }, loginSession: { sessionId: 's' }, loginArea: { apiDomain: 'apiieu.ezvizlife.com' } }));
      return;
    }
    if (req.url.startsWith('/v3/userdevices/v1/resources/pagelist')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ meta: { code: 200 }, deviceInfos: [{ deviceSerial: 'ONLY1', deviceName: 'Front door', deviceCategory: 'CAMERA' }], CONNECTION: [{ deviceSerial: 'ONLY1', status: 1 }] }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  const port = await listen(server);
  t.after(() => server.close());
  cloud._resetSessions();

  const registry = createPluginRegistry({});
  const device = {
    id: 'dev_ezviz_one', name: 'Front door', type: 'camera', host: '', port: 0, pluginId: 'ezviz',
    credentialId: 'cred_x', capabilities: { ezvizCloud: true, ezvizApiBase: `http://127.0.0.1:${port}` },
  };
  const probe = await registry.probe(device, context());
  assert.equal(probe.ok, true);
  assert.equal(probe.info.serial, 'ONLY1');
});

test('EZVIZ cloud reports MFA instead of pretending the password is wrong', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ meta: { code: 6002 } }));
  });
  const port = await listen(server);
  t.after(() => server.close());
  cloud._resetSessions();

  const device = { capabilities: { ezvizApiBase: `http://127.0.0.1:${port}`, ezvizCloud: true } };
  const result = await cloud.login(device, context(), { username: 'owner@example.com', password: 'secret' });
  assert.equal(result.ok, false);
  assert.equal(result.mfa, true);
  assert.match(result.error, /verification code/i);
});
