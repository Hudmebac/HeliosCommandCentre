'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { request, getJson, snapshot, digestHeader, basicHeader } = require('../src/main/http');

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('digest auth matches the RFC 2617 example vector', () => {
  const header = digestHeader(
    'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"',
    'GET',
    '/dir/index.html',
    'Mufasa',
    'Circle Of Life',
    '00000001',
    '0a4f113b'
  );
  assert.match(header, /^Digest /);
  assert.match(header, /response="6629fae49393a05397450978507c4ef1"/);
  assert.match(header, /qop=auth/);
  assert.match(header, /opaque="5ccc069c403ebaf9f0171e9517f40e41"/);
});

test('basic header encodes credentials', () => {
  assert.equal(basicHeader('a', 'b'), `Basic ${Buffer.from('a:b').toString('base64')}`);
});

test('POST bodies are sent with Content-Length for embedded camera servers', async (t) => {
  const { server, port } = await serve((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ contentLength: req.headers['content-length'] || '', transferEncoding: req.headers['transfer-encoding'] || '', body }));
    });
  });
  t.after(() => server.close());
  const response = await request(`http://127.0.0.1:${port}/onvif/device_service`, {
    method: 'POST',
    headers: { 'content-type': 'application/soap+xml' },
    body: '<Envelope/>',
  });
  assert.equal(response.ok, true);
  assert.equal(response.json.contentLength, '11');
  assert.equal(response.json.transferEncoding, '');
  assert.equal(response.json.body, '<Envelope/>');
});

test('JSON GET returns parsed body and latency', async (t) => {
  const { server, port } = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, value: 42 }));
  });
  t.after(() => server.close());
  const response = await getJson(`http://127.0.0.1:${port}/status`);
  assert.equal(response.ok, true);
  assert.equal(response.json.value, 42);
  assert.ok(response.ms >= 0);
});

test('basic auth is sent and enforced', async (t) => {
  const { server, port } = await serve((req, res) => {
    if (req.headers.authorization !== basicHeader('user', 'pass')) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' });
      res.end('no');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"authenticated":true}');
  });
  t.after(() => server.close());
  const denied = await getJson(`http://127.0.0.1:${port}/`);
  assert.equal(denied.ok, false);
  const allowed = await getJson(`http://127.0.0.1:${port}/`, { auth: { type: 'basic', username: 'user', password: 'pass' } });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.json.authenticated, true);
});

test('digest auth retries the challenge', async (t) => {
  let attempts = 0;
  const { server, port } = await serve((req, res) => {
    attempts += 1;
    if (!req.headers.authorization) {
      res.writeHead(401, { 'www-authenticate': 'Digest realm="cam", qop="auth", nonce="abc123"' });
      res.end();
      return;
    }
    assert.match(req.headers.authorization, /^Digest username="admin"/);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":1}');
  });
  t.after(() => server.close());
  const response = await getJson(`http://127.0.0.1:${port}/api`, {
    auth: { type: 'digest', username: 'admin', password: 'pw' },
  });
  assert.equal(response.ok, true);
  assert.equal(attempts, 2);
});

test('redirects are followed a bounded number of times', async (t) => {
  const { server, port } = await serve((req, res) => {
    if (req.url === '/a') {
      res.writeHead(302, { location: '/b' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('landed');
  });
  t.after(() => server.close());
  const response = await request(`http://127.0.0.1:${port}/a`);
  assert.equal(response.body, 'landed');
  assert.equal(response.status, 200);
});

test('snapshot rejects non-image responses', async (t) => {
  const { server, port } = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html></html>');
  });
  t.after(() => server.close());
  const result = await snapshot(`http://127.0.0.1:${port}/`);
  assert.equal(result.ok, false);
  assert.match(result.error, /not an image/);
});

test('snapshot wraps a JPEG in a data URL', async (t) => {
  const { server, port } = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  });
  t.after(() => server.close());
  const result = await snapshot(`http://127.0.0.1:${port}/snapshot.jpg`);
  assert.equal(result.ok, true);
  assert.ok(result.dataUrl.startsWith('data:image/jpeg;base64,'));
});

test('invalid and unsupported URLs return an error instead of throwing', async () => {
  assert.equal((await request('not a url')).ok, false);
  assert.equal((await request('file:///etc/passwd')).ok, false);
});
