'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { diagnose, hostOf, portCandidates } = require('../src/main/connectivity');

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('connectivity finds an open HTTP port and reads its identity', async () => {
  const { server, port } = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', server: 'TestBridge/1.0' });
    res.end('<html><title>Bridge UI</title></html>');
  });
  try {
    const report = await diagnose({ id: 'd1', host: '127.0.0.1', port }, { ports: [port, 1] });
    assert.equal(report.summary.reachable, true);
    assert.ok(report.summary.openPorts.includes(port));
    assert.ok(report.summary.webPorts.includes(port));
    const entry = report.ports.find((item) => item.port === port);
    assert.equal(entry.open, true);
    assert.equal(entry.http.title, 'Bridge UI');
    assert.equal(entry.http.server, 'TestBridge/1.0');
    const closed = report.ports.find((item) => item.port === 1);
    assert.equal(closed.open, false);
    assert.equal(closed.http, null);
    assert.ok(report.hints.length > 0);
  } finally {
    server.close();
  }
});

test('connectivity reads a UPnP description when the device advertises one', async () => {
  const { server, port } = await startServer((req, res) => {
    if (req.url === '/desc.xml') {
      res.writeHead(200, { 'content-type': 'text/xml' });
      res.end('<root><device><friendlyName>Living Room TV</friendlyName><manufacturer>Acme</manufacturer><modelName>X1</modelName></device></root>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><title>Box</title></html>');
  });
  try {
    const report = await diagnose(
      { id: 'd2', host: '127.0.0.1', port, capabilities: { descriptionUrl: 'http://127.0.0.1:' + port + '/desc.xml' } },
      { ports: [port] }
    );
    assert.equal(report.upnp.friendlyName, 'Living Room TV');
    assert.equal(report.upnp.manufacturer, 'Acme');
    assert.ok(report.hints.some((line) => line.includes('Living Room TV')));
  } finally {
    server.close();
  }
});

test('connectivity identifies an LG NetCast set through its UDAP endpoint', async () => {
  const { server, port } = await startServer((req, res) => {
    if (req.url.startsWith('/udap/api/data')) {
      res.writeHead(200, { 'content-type': 'application/atom+xml' });
      res.end(
        '<envelope><device><modelName>29LN470U-ZB_89</modelName>' +
          '<friendlyName>[TV][LG]29LN470U-ZB</friendlyName><tvEvent>NC4.0 SU1</tvEvent></device></envelope>'
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/atom+xml', server: 'Linux/3.0.13 UDAP/1.0 29LN470U-ZB/04.28.17' });
    res.end('');
  });
  try {
    const report = await diagnose({ id: 'd4', host: '127.0.0.1', port }, { ports: [port] });
    const entry = report.ports.find((item) => item.port === port);
    assert.equal(entry.lg.model, '29LN470U-ZB_89');
    assert.equal(entry.http.status, 404);
    assert.match(entry.http.note, /404 on \//);
    assert.equal(report.summary.netcast, true);
    assert.equal(report.summary.model, '29LN470U-ZB_89');
    assert.ok(report.hints.some((line) => line.includes('LG NetCast identity')));
    assert.ok(Array.isArray(report.endpoints) && report.endpoints.length > 0);
    assert.ok(report.endpoints.some((entry) => entry.target === 'volume_info' && entry.readable));
  } finally {
    server.close();
  }
});

test('port candidates keep the declared port first and cap the list', () => {
  const list = portCandidates({ port: 8008 }, [5555, 8008, 80]);
  assert.equal(list[0], 8008);
  assert.ok(list.length <= 8);
  assert.equal(hostOf({ baseUrl: 'http://192.168.0.9:8080/' }), '192.168.0.9');  assert.equal(hostOf({ host: 'box.local' }), 'box.local');
});

test('connectivity refuses a device without an address', async () => {
  await assert.rejects(() => diagnose({ id: 'd3' }), /host or base URL/);
});
