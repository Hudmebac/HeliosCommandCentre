'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { analyse, baseFor, titleOf, jsonKeysOf } = require('../src/main/reverse');

function startServer(routes) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const route = routes[req.url];
      if (!route) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('no');
        return;
      }
      res.writeHead(route.status || 200, route.headers || { 'content-type': route.json ? 'application/json' : 'text/html' });
      res.end(route.body !== undefined ? route.body : JSON.stringify(route.json || {}));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('reverse engineering derives read-only controls from answering endpoints', async () => {
  const { server, port } = await startServer({
    '/': { body: '<html><title>Living Room Bridge</title></html>' },
    '/api/status': { json: { power: 'on', volume: 12 } },
    '/api': { status: 401, headers: { 'content-type': 'text/plain', 'www-authenticate': 'Basic realm="x"' }, body: 'auth' },
  });
  try {
    const analysis = await analyse({ host: '127.0.0.1', port, paths: ['/', '/api', '/api/status'], timeoutMs: 2000 });
    assert.equal(analysis.base, 'http://127.0.0.1:' + port);
    assert.equal(analysis.reachable, true);
    assert.deepEqual(analysis.commands.map((entry) => entry.path), ['/', '/api/status']);
    assert.ok(analysis.commands.every((entry) => entry.method === 'GET'));
    assert.equal(analysis.evidence.find((entry) => entry.path === '/').title, 'Living Room Bridge');
    assert.equal(analysis.evidence.find((entry) => entry.path === '/api').auth, 'basic');
    assert.deepEqual(analysis.evidence.find((entry) => entry.path === '/api/status').jsonKeys.slice(0, 2), ['power', 'volume']);
    assert.equal(analysis.commands.find((entry) => entry.path === '/api/status').label.startsWith('GET /api/status'), true);
  } finally {
    server.close();
  }
});

test('reverse engineering reports silence without throwing', async () => {
  const analysis = await analyse({ host: '127.0.0.1', port: 1, paths: ['/'], timeoutMs: 800 });
  assert.equal(analysis.reachable, false);
  assert.equal(analysis.commands.length, 0);
  assert.ok(analysis.limitations.length > 0);
});

test('baseFor builds a base URL and rejects an empty host', () => {
  assert.equal(baseFor({ host: '192.168.0.5', port: 8008 }), 'http://192.168.0.5:8008');
  assert.equal(baseFor({ baseUrl: 'http://box.local:80/' }), 'http://box.local:80');
  assert.throws(() => baseFor({}), /host or base URL/);
});

test('title and JSON key extraction tolerate junk', () => {
  assert.equal(titleOf('<TITLE>  Hi  </TITLE>'), 'Hi');
  assert.equal(titleOf('not html'), '');
  assert.deepEqual(jsonKeysOf([1, 2]), []);
  assert.deepEqual(jsonKeysOf({ a: 1, b: 2 }), ['a', 'b']);
});

test('webapp plugin runs stored GET controls and refuses anything else', async () => {
  const webapp = require('../src/main/plugins/webapp');
  const device = {
    id: 'd1',
    host: '127.0.0.1',
    port: 9,
    capabilities: {
      httpCommands: [
        { id: 'http:0', label: 'Get status', method: 'GET', path: '/status' },
        { id: 'http:1', method: 'POST', path: '/off' },
      ],
    },
  };
  const ctx = {
    http: { request: async () => ({ ok: true, status: 200, headers: {}, body: '{}', contentType: 'application/json' }) },
    secrets: { get: () => null },
    settings: {},
  };
  const ok = await webapp.command(device, ctx, 'http:0');
  assert.equal(ok.ok, true);
  assert.match(ok.message, /GET \/status/);
  const refused = await webapp.command(device, ctx, 'http:1');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /GET/);
});

test('a host that only returns 404 is reachable but not readable', async () => {
  const { server, port } = await startServer({
    '/': { status: 404, headers: { 'content-type': 'application/atom+xml', server: 'Linux/3.0.13 UDAP/1.0 29LN470U-ZB/04.28.17' }, body: '<?xml version="1.0"?><envelope><ROAPError>404</ROAPError></envelope>' },
  });
  try {
    const analysis = await analyse({ host: '127.0.0.1', port, paths: ['/'], timeoutMs: 1500 });
    assert.equal(analysis.reachable, true);
    assert.equal(analysis.readable, false);
    assert.equal(analysis.answered, 1);
    assert.equal(analysis.commands.length, 0);
    assert.equal(analysis.family, 'lg-netcast');
    assert.match(analysis.guidance, /LG NetCast/);
  } finally {
    server.close();
  }
});
