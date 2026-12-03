'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { addressKey, findDuplicate } = require('../src/shared/device-address');

test('address keys prefer a base URL and normalise case and trailing slashes', () => {
  assert.equal(addressKey({ baseUrl: 'HTTP://192.168.1.5:8123/' }), 'url:http://192.168.1.5:8123');
  assert.equal(addressKey({ host: 'NAS.Local', port: 5001 }), 'host:nas.local:5001');
  assert.equal(addressKey({ host: 'nas.local' }), 'host:nas.local:0');
  assert.equal(addressKey({}), '');
});

test('duplicates are found by URL or host:port and ignore the edited device', () => {
  const devices = [
    { id: 'a', name: 'Hallway Echo', host: '192.168.0.44', port: 0, baseUrl: '' },
    { id: 'b', name: 'Home Assistant', baseUrl: 'http://192.168.0.10:8123', host: '', port: 0 },
  ];
  assert.equal(findDuplicate(devices, { host: '192.168.0.44', port: 0 }).id, 'a');
  assert.equal(findDuplicate(devices, { baseUrl: 'http://192.168.0.10:8123/' }).id, 'b');
  assert.equal(findDuplicate(devices, { host: '192.168.0.45', port: 0 }), null);
  assert.equal(findDuplicate(devices, { host: '192.168.0.44', port: 0 }, 'a'), null);
  assert.equal(findDuplicate(devices, {}), null);
});
