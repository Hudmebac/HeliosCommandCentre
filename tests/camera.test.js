'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const camera = require('../src/main/plugins/camera');
const schema = require('../src/shared/schema');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const PASSWORD = 'hunter2';
const USERKEY = crypto.createHash('md5').update(PASSWORD).digest('hex');

function context(credential) {
  return {
    http: require('../src/main/http'),
    secrets: { get: () => credential || null, set: () => ({ id: 'cred_x' }) },
    settings: schema.DEFAULT_SETTINGS,
    log: () => {},
  };
}

/* A GoAhead-style camera: /snapshot.jpg does not exist, and the CGI snapshot
   route rejects requests unless the login page's cookies are present. */
function cameraServer(options) {
  const opts = options || {};
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, cookie: req.headers.cookie || '' });
    if (req.method === 'POST' && req.url === '/onvif/device_service') {
      res.writeHead(200, { 'content-type': 'application/soap+xml' });
      res.end(
        '<?xml version="1.0"?><Envelope><Body><GetDeviceInformationResponse><Manufacturer>NVT</Manufacturer><Model>JA-A1A</Model><FirmwareVersion>05.02.31.72</FirmwareVersion></GetDeviceInformationResponse></Body></Envelope>'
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
        if (body.includes('GetStreamUri')) {
          res.writeHead(200, { 'content-type': 'application/soap+xml' });
          res.end(
            `<?xml version="1.0"?><Envelope><Body><GetStreamUriResponse><MediaUri><Uri>rtsp://127.0.0.1:${server.address().port}/live/ch00_0</Uri></MediaUri></GetStreamUriResponse></Body></Envelope>`
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/soap+xml' });
        res.end(
          `<?xml version="1.0"?><Envelope><Body><GetSnapshotUriResponse><MediaUri><Uri>http://127.0.0.1:${server.address().port}/cgi-bin/net_jpeg.cgi?ch=1</Uri></MediaUri></GetSnapshotUriResponse></Body></Envelope>`
        );
      });
      return;
    }
    if (req.url === '/snapshot.jpg') {
      res.writeHead(404, { 'content-type': 'image/jpeg' });
      res.end('not found');
      return;
    }
    if (req.url === '/cgi-bin/snapshot.cgi') {
      const cookie = req.headers.cookie || '';
      if (cookie.includes('userid=admin') && cookie.includes(`userkey=${USERKEY}`)) {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(JPEG);
      } else {
        res.writeHead(500, { 'content-type': 'text/html' });
        res.end('Access Error: Internal Server Error');
      }
      return;
    }
    if (req.url === '/cgi-bin/net_jpeg.cgi?ch=1') {
      if (opts.failSnapshot) {
        res.writeHead(500, { 'content-type': 'text/html' });
        res.end('Access Error: Internal Server Error');
        return;
      }
      const cookie = req.headers.cookie || '';
      if (cookie.includes('userid=admin') && cookie.includes(`userkey=${USERKEY}`)) {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(JPEG);
      } else {
        res.writeHead(500, { 'content-type': 'text/html' });
        res.end('Access Error: Internal Server Error');
      }
      return;
    }
    if (req.url === '/custom.jpg') {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(JPEG);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return { server, requests };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function device(port, extra) {
  return Object.assign(
    {
      id: 'dev_cam',
      name: 'IPCamera.Home',
      type: 'camera',
      host: '127.0.0.1',
      port,
      pluginId: 'camera',
      capabilities: { onvif: false },
    },
    extra || {}
  );
}

test('camera snapshot falls back to the cookie-authenticated CGI route', async (t) => {
  const fake = cameraServer();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const credential = JSON.stringify({ username: 'admin', password: PASSWORD });
  const result = await camera.command(device(port, { credentialId: 'cred_cam' }), context(credential), 'snapshot');
  assert.equal(result.ok, true);
  assert.equal(result.url, `http://127.0.0.1:${port}/cgi-bin/snapshot.cgi`);
  assert.equal(result.dataUrl, `data:image/jpeg;base64,${JPEG.toString('base64')}`);
  const cgi = fake.requests.find((entry) => entry.url === '/cgi-bin/snapshot.cgi');
  assert.ok(cgi, 'the CGI route was tried');
  assert.match(cgi.cookie, /userid=admin/);
  assert.match(cgi.cookie, new RegExp(`userkey=${USERKEY}`));
});

test('camera snapshot explains missing credentials when every path is rejected', async (t) => {
  const fake = cameraServer();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const result = await camera.command(device(port), context(null), 'snapshot');
  assert.equal(result.ok, false);
  assert.match(result.error, /\/snapshot\.jpg: HTTP 404/);
  assert.match(result.error, /\/cgi-bin\/snapshot\.cgi: HTTP 500/);
  assert.match(result.error, /username and password|snapshot URL override/i);
});

test('camera discovers the ONVIF snapshot URI and sends the Jooan login cookies', async (t) => {
  const fake = cameraServer();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const credential = JSON.stringify({ username: 'admin', password: PASSWORD });
  const result = await camera.command(
    device(port, { credentialId: 'cred_cam', capabilities: { onvifPort: port } }),
    context(credential),
    'snapshot'
  );
  assert.equal(result.ok, true);
  assert.match(result.url, /\/cgi-bin\/net_jpeg\.cgi\?ch=1$/);
  assert.match(result.message, /ONVIF/);
  const snapshot = fake.requests.find((entry) => entry.url === '/cgi-bin/net_jpeg.cgi?ch=1');
  assert.ok(snapshot, 'the ONVIF-provided snapshot route was used');
  assert.match(snapshot.cookie, /policy=1/);
  assert.match(snapshot.cookie, /url=127\.0\.0\.1/);
  assert.match(snapshot.cookie, /userid=admin/);
  assert.match(snapshot.cookie, new RegExp(`userkey=${USERKEY}`));
  assert.match(snapshot.cookie, /loginflag_127\.0\.0\.1:\d+=1/);
});

test('camera falls back to an ONVIF RTSP frame when the HTTP snapshot route is broken', async (t) => {
  const fake = cameraServer({ failSnapshot: true });
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const credential = JSON.stringify({ username: 'admin', password: PASSWORD });
  const ctx = context(credential);
  let captured = null;
  ctx.captureRtspFrame = async (url, options) => {
    captured = { url, options };
    return { ok: true, dataUrl: `data:image/jpeg;base64,${JPEG.toString('base64')}` };
  };
  const result = await camera.command(
    device(port, { credentialId: 'cred_cam', capabilities: { onvifPort: port } }),
    ctx,
    'snapshot'
  );
  assert.equal(result.ok, true);
  assert.match(result.message, /RTSP/);
  assert.ok(captured, 'the RTSP fallback was called');
  assert.equal(captured.url, `rtsp://127.0.0.1:${port}/live/ch00_0`);
  assert.equal(captured.options.username, 'admin');
  assert.equal(captured.options.password, PASSWORD);
  assert.ok(fake.requests.some((entry) => entry.url === '/cgi-bin/net_jpeg.cgi?ch=1'));
  assert.ok(!fake.requests.some((entry) => entry.url === '/snapshot.jpg'), 'generic HTTP fallbacks are skipped after RTSP succeeds');
});

test('camera snapshot flags a Cam720 account email as the wrong local username', async (t) => {
  const fake = cameraServer();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const credential = JSON.stringify({ username: 'craig@example.com', password: PASSWORD });
  const result = await camera.command(device(port, { credentialId: 'cred_cam' }), context(credential), 'snapshot');
  assert.equal(result.ok, false);
  assert.match(result.error, /email address|not the camera local login/i);
});

test('camera probe reads the Jooan model from ONVIF port 8899', async (t) => {
  const fake = cameraServer();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const result = await camera.probe(device(port, { capabilities: { onvifPort: port } }), context(null));
  assert.equal(result.info.model, 'JA-A1A');
  assert.equal(result.info.manufacturer, 'NVT');
});

test('an explicit snapshot URL is used verbatim and not replaced by fallbacks', async (t) => {
  const fake = cameraServer();
  const port = await listen(fake.server);
  t.after(() => fake.server.close());
  const target = `http://127.0.0.1:${port}/custom.jpg`;
  const result = await camera.command(device(port, { capabilities: { snapshotUrl: target } }), context(null), 'snapshot');
  assert.equal(result.ok, true);
  assert.equal(result.url, target);
  assert.deepEqual(fake.requests.map((entry) => entry.url), ['/custom.jpg']);
});
