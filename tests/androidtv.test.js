'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');

process.env.ADB_PATH = path.join(os.tmpdir(), 'helios-adb-does-not-exist');

const androidtv = require('../src/main/plugins/androidtv');

function listen() {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.end());
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('a reachable Fire TV is online even when ADB is missing', async (t) => {
  const { server, port } = await listen();
  t.after(() => server.close());
  const result = await androidtv.status(
    {
      id: 'dev_fire',
      name: 'Fire TV',
      type: 'streaming',
      host: '127.0.0.1',
      port: 7000,
      capabilities: { adbPort: 5555, airplayPort: 7000 },
    },
    { http: {}, secrets: { get: () => null } }
  );
  assert.equal(result.ok, false);
  assert.equal(result.reachable, false, 'airplay 7000 is not the ADB port');

  const direct = await androidtv.status(
    {
      id: 'dev_fire_direct',
      name: 'Fire TV',
      type: 'streaming',
      host: '127.0.0.1',
      port,
    },
    { http: {}, secrets: { get: () => null } }
  );
  assert.equal(direct.ok, false);
  assert.equal(direct.reachable, true);
  assert.equal(direct.needsSetup, true);
  assert.match(direct.setupHint, /online|reachable/i);
});

test('an AirPlay port alone is treated as presence for a Fire TV', async (t) => {
  const { server, port } = await listen();
  t.after(() => server.close());
  const result = await androidtv.status(
    {
      id: 'dev_airplay',
      name: 'Fire TV',
      type: 'streaming',
      host: '127.0.0.1',
      port: 5555,
      capabilities: { adbPort: 5555, airplayPort: port },
    },
    { http: {}, secrets: { get: () => null } }
  );
  assert.equal(result.reachable, true);
  assert.equal(result.needsSetup, true);
});
