'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const cam720 = require('../src/main/plugins/cam720');
const schema = require('../src/shared/schema');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const PASSWORD = 'local-secret';

function context(credential) {
  return {
    http: require('../src/main/http'),
    secrets: { get: () => credential || null, set: () => ({ id: 'cred_x' }) },
    settings: schema.DEFAULT_SETTINGS,
    log: () => {},
  };
}

function cam720Server() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, cookie: req.headers.cookie || '' });
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html', server: 'Jooan Cam720' });
      res.end('<html><head><title>Cam720 device</title></head></html>');
      return;
    }
    if (req.method === 'POST' && req.url === '/onvif/device_service') {
      res.writeHead(200, { 'content-type': 'application/soap+xml' });
      res.end(
        '<?xml version="1.0"?><Envelope><Body><GetDeviceInformationResponse><Manufacturer>NVT</Manufacturer><Model>JA-A1A</Model></GetDeviceInformationResponse></Body></Envelope>'
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/onvif/media_service') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        if (body.includes('GetProfiles')) {
          res.writeHead(200, { 'content-type': 'application/soap+xml' });
          res.end('<?xml version="1.0"?><Envelope><Body><GetProfilesResponse><Profiles token="profile_0"/></GetProfilesResponse></Body></Envelope>');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/soap+xml' });
        res.end(
          `<?xml version="1.0"?><Envelope><Body><GetSnapshotUriResponse><MediaUri><Uri>http://127.0.0.1:${server.address().port}/cgi-bin/net_jpeg.cgi?ch=1</Uri></MediaUri></GetSnapshotUriResponse></Body></Envelope>`
        );
      });
      return;
    }
    if (req.url === '/cgi-bin/net_jpeg.cgi?ch=1') {
      const cookie = req.headers.cookie || '';
      const userkey = require('node:crypto').createHash('md5').update(PASSWORD).digest('hex');
      if (cookie.includes('userid=admin') && cookie.includes(`userkey=${userkey}`)) {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(JPEG);
      } else {
        res.writeHead(500, { 'content-type': 'text/html' });
        res.end('Access Error: Internal Server Error');
      }
      return;
    }
    if (req.url === `/snapshot.jpg?user=admin&pwd=${encodeURIComponent(PASSWORD)}&strm=0`) {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(JPEG);
      return;
    }
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('unauthorised');
  });
  return { server, requests };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function device(port, extra) {
  return Object.assign(
    {
      id: 'dev_cam720',
      name: 'Zac Window',
      type: 'cam720',
      host: '127.0.0.1',
      port,
      pluginId: 'cam720',
      capabilities: { onvif: false, rtspPort: 554 },
    },
    extra || {}
  );
}

test('Cam720 probe identifies a Jooan camera from its local banner', async (t) => {
  const fake = cam720Server();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const result = await cam720.probe(device(port), context(null));
  assert.equal(result.ok, true);
  assert.equal(result.reachable, true);
  assert.equal(result.info.manufacturer, 'Jooan');
  assert.match(result.info.title, /Cam720/i);
});

test('Cam720 snapshot uses the Jooan query login and never returns the password', async (t) => {
  const fake = cam720Server();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const credential = JSON.stringify({ username: 'admin', password: PASSWORD });
  const result = await cam720.command(device(port, { credentialId: 'cred_cam' }), context(credential), 'snapshot');
  assert.equal(result.ok, true);
  assert.equal(result.dataUrl, `data:image/jpeg;base64,${JPEG.toString('base64')}`);
  assert.equal(result.path, '/snapshot.jpg (query login)');
  assert.doesNotMatch(JSON.stringify(result), new RegExp(PASSWORD));
  assert.ok(fake.requests.some((entry) => entry.url.includes('pwd=local-secret')));
});

test('Cam720 uses the ONVIF snapshot URI with the Jooan cookie login', async (t) => {
  const fake = cam720Server();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const credential = JSON.stringify({ username: 'admin', password: PASSWORD });
  const result = await cam720.command(
    device(port, { credentialId: 'cred_cam', capabilities: { onvifPort: port } }),
    context(credential),
    'snapshot'
  );
  assert.equal(result.ok, true);
  assert.equal(result.path, 'ONVIF snapshot URI');
  const snapshot = fake.requests.find((entry) => entry.url === '/cgi-bin/net_jpeg.cgi?ch=1');
  assert.ok(snapshot, 'the ONVIF snapshot URI was used');
  assert.match(snapshot.cookie, /userid=admin/);
  assert.match(snapshot.cookie, /userkey=/);
});

test('Cam720 probe reads the Jooan model from its ONVIF port', async (t) => {
  const fake = cam720Server();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const result = await cam720.probe(device(port, { capabilities: { onvifPort: port } }), context(null));
  assert.equal(result.ok, true);
  assert.equal(result.info.manufacturer, 'NVT');
  assert.equal(result.info.model, 'JA-A1A');
});

test('Cam720 snapshot explains the local credential requirement', async (t) => {
  const fake = cam720Server();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const result = await cam720.command(device(port), context(null), 'snapshot');
  assert.equal(result.ok, false);
  assert.match(result.error, /local username and password/i);
  assert.match(result.error, /Cam720 app login/i);
});

test('Cam720 RTSP URL uses the local credential and common Jooan path', () => {
  const credential = JSON.stringify({ username: 'admin', password: PASSWORD });
  return cam720.command(device(80, { credentialId: 'cred_cam' }), context(credential), 'rtsp-url').then((result) => {
    assert.equal(result.ok, true);
    assert.match(result.message, /^rtsp:\/\/admin:local-secret@127\.0\.0\.1:554\/live\/ch00_0$/);
    assert.match(result.alternatives[0], /ch00_1$/);
  });
});

test('Cam720 is a first-class device type and plugin', () => {
  assert.ok(schema.DEVICE_TYPE_IDS.includes('cam720'));
  assert.equal(cam720.defaultUsername, 'admin');
  assert.match(cam720.credentialHint, /cloud\/P2P/i);
  assert.match(cam720.credentialHint, /Device information/i);
});
