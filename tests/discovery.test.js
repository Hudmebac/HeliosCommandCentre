'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { classify, parsePortList, ALWAYS_PORTS, guessGateway, parseDescription, parseHostList, fetchDescription } = require('../src/main/discovery');
const { vendorFor } = require('../src/shared/oui');
const netprobe = require('../src/main/netprobe');

test('LG webOS evidence wins for a television', () => {
  const result = classify({
    hostname: 'LivingRoomTV',
    ports: [{ port: 3000, open: true }, { port: 3001, open: true }],
    http: { ok: true, title: 'LG webOS TV', server: 'WebOS' },
    ssdp: [{ st: 'urn:schemas-upnp-org:device:MediaRenderer:1', usn: 'uuid:lg-webos', server: 'WebOS/1.0' }],
    mdns: [],
  });
  assert.equal(result.type, 'tv_lg');
  assert.equal(result.plugin, 'lgwebos');
  assert.ok(result.confidence > 0.6);
  assert.equal(result.verified, false);
});

test('Android TV is detected from the remote service and port 5555', () => {
  const result = classify({
    hostname: 'android-abc',
    ports: [{ port: 5555, open: true }, { port: 8009, open: true }],
    mdns: [{ service: '_androidtvremote2._tcp.local' }],
    http: null,
  });
  assert.equal(result.type, 'androidtv');
  assert.equal(result.plugin, 'androidtv');
});

test('Home Assistant on 8123 is recognised', () => {
  const result = classify({ ports: [{ port: 8123, open: true }], mdns: [], ssdp: [] });
  assert.equal(result.type, 'home_automation');
  assert.equal(result.plugin, 'homeassistant');
});

test('cameras and NVRs are classified with camera evidence', () => {
  const camera = classify({ ports: [{ port: 554, open: true }], http: { ok: true, title: 'Hikvision IP Camera' }, mdns: [], ssdp: [] });
  assert.equal(camera.type, 'camera');
  const frigate = classify({ ports: [{ port: 5000, open: true }], http: { ok: true, title: 'Frigate' }, mdns: [], ssdp: [] });
  assert.equal(frigate.type, 'frigate');
});

test('NAS and network gear are separated', () => {
  const nas = classify({ ports: [{ port: 5001, open: true }], http: { ok: true, title: 'Synology DiskStation' }, mdns: [], ssdp: [] });
  assert.equal(nas.type, 'nas');
  const router = classify({ gateway: true, hostname: 'router', ports: [{ port: 80, open: true }], http: { ok: true, title: 'OpenWrt' }, mdns: [], ssdp: [] });
  assert.equal(router.type, 'network');
  assert.equal(router.plugin, 'router');
});

test('unknown reachable hosts are labelled low-confidence web', () => {
  const unknown = classify({ ports: [{ port: 80, open: true }], http: { ok: true, title: 'Welcome' }, mdns: [], ssdp: [] });
  assert.equal(unknown.type, 'web');
  assert.ok(unknown.confidence < 0.5);
  assert.deepEqual(classify({}), {
    type: 'generic', plugin: 'webapp', confidence: 0.15, verified: false,
    evidence: ['reachable host with no recognised fingerprint'], alternatives: [],
  });
});

test('Sky is reported as monitoring only', () => {
  const sky = classify({ http: { ok: true, title: 'Sky Glass' }, ports: [{ port: 80, open: true }], mdns: [], ssdp: [] });
  assert.equal(sky.type, 'sky');
  assert.equal(sky.plugin, 'sky');
});

test('Sky Stream and Sky Glass are recognised from their RICS port alone', () => {
  const puck = classify({ ports: [{ port: 8091, open: true }], mdns: [], ssdp: [] });
  assert.equal(puck.type, 'sky');
  assert.equal(puck.plugin, 'sky');
  assert.ok(ALWAYS_PORTS.includes(8091), 'a configured port list can never hide the RICS service');
});

test('port list parsing drops junk and out-of-range values', () => {
  assert.deepEqual(parsePortList('80, 443,abc,0,70000, 22'), [80, 443, 22]);
  assert.deepEqual(parsePortList(''), []);
});

test('CIDR expansion is capped and skips network/broadcast', () => {
  const hosts = netprobe.expandCidr('192.168.1.0/24', 254);
  assert.equal(hosts.length, 254);
  assert.equal(hosts[0], '192.168.1.1');
  assert.equal(hosts[hosts.length - 1], '192.168.1.254');
  assert.ok(netprobe.expandCidr('10.0.0.0/8', 100).length <= 100);
});

test('gateway guessing uses the first usable address', () => {
  assert.equal(guessGateway('192.168.1.37', '255.255.255.0'), '192.168.1.1');
  assert.equal(guessGateway('10.5.5.5', '255.255.0.0'), '10.5.0.1');
});

test('UPnP description parsing ignores namespaces and decodes entities', () => {
  const parsed = parseDescription(
    '<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device>' +
      '<deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>' +
      '<friendlyName>Living Room &amp; Kitchen</friendlyName>' +
      '<manufacturer>LG Electronics</manufacturer><modelName>OLED55</modelName><UDN>uuid:abc</UDN>' +
      '</device></root>'
  );
  assert.equal(parsed.friendlyName, 'Living Room & Kitchen');
  assert.equal(parsed.manufacturer, 'LG Electronics');
  assert.equal(parsed.modelName, 'OLED55');
  assert.equal(parsed.udn, 'uuid:abc');
  assert.equal(parseDescription('<root/>'), null);
});

test('targeted host lists accept ranges and reject junk', () => {
  assert.deepEqual(parseHostList('192.168.0.44, 192.168.0.44'), ['192.168.0.44']);
  assert.deepEqual(parseHostList('192.168.0.10-12'), ['192.168.0.10', '192.168.0.11', '192.168.0.12']);
  assert.deepEqual(parseHostList('not-an-ip, 999.1.1.1, 10.0.0.5'), ['10.0.0.5']);
  assert.deepEqual(parseHostList(''), []);
});

test('MAC OUI lookup returns a vendor only for known prefixes', () => {
  assert.equal(vendorFor('0C:47:C9:11:22:33'), 'Amazon');
  assert.equal(vendorFor('00-11-32-aa-bb-cc'), 'Synology');
  assert.equal(vendorFor('d4:52:ee:7f:10:87'), 'Sky UK');
  assert.equal(vendorFor('c8-96-5a-90-26-40'), 'Sky UK');
  assert.equal(vendorFor('44:19:b6:00:00:01'), 'Hikvision');
  assert.equal(vendorFor('02:00:00:00:00:01'), '');
  assert.equal(vendorFor(''), '');
});

test('UPnP identity and an Amazon MAC raise Echo confidence', () => {
  const echo = classify({
    hostname: 'amazon-1.Home',
    mac: '0C:47:C9:11:22:33',
    ports: [{ port: 4070, open: true }],
    upnp: { friendlyName: 'Kitchen Echo Dot', manufacturer: 'Amazon', modelName: 'Echo Dot' },
    mdns: [],
    ssdp: [],
  });
  assert.equal(echo.type, 'alexa');
  assert.ok(echo.evidence.some((item) => /UPnP|Amazon|Echo/i.test(item)));
  assert.ok(echo.confidence > 0.6);
});

test('a camera vendor prefix classifies an otherwise silent host', () => {
  const camera = classify({ mac: '44:19:B6:00:00:01', ports: [{ port: 80, open: true }], mdns: [], ssdp: [] });
  assert.equal(camera.type, 'camera');
  assert.ok(camera.evidence.some((item) => /Hikvision/.test(item)));
});

test('Fire TV stays out of the Echo class even with an Amazon MAC', () => {
  const fire = classify({
    hostname: 'amazon-firestick.Home',
    mac: '0C:47:C9:AA:BB:CC',
    ports: [{ port: 4070, open: true }],
    upnp: { manufacturer: 'Amazon', modelName: 'AFTKA' },
    mdns: [],
    ssdp: [],
  });
  assert.notEqual(fire.type, 'alexa');
});

test('Fire TV AirPlay identity is classified as a streaming device', () => {
  const result = classify({
    ip: '192.168.0.103',
    hostname: 'Android-10',
    ports: [{ port: 7000, open: true }],
    http: { ok: true, status: 403, server: 'AirTunes/377.40.00' },
    mdns: [
      { service: '_airplay._tcp.local' },
      {
        service: "debbie's 2nd TV._airplay._tcp.local",
        data: { manufacturer: 'Amazon', model: 'AFTBOXE1', srcvers: '377.40.00' },
      },
    ],
    ssdp: [],
  });
  assert.equal(result.type, 'streaming');
  assert.equal(result.plugin, 'androidtv');
  assert.ok(result.evidence.some((line) => /Fire TV|AFT/i.test(line)));
});

test('fetchDescription reads a live description.xml and refuses other schemes', async () => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/xml' });
    response.end('<root><device><friendlyName>Test Speaker</friendlyName><manufacturer>Acme</manufacturer></device></root>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const parsed = await fetchDescription(`http://127.0.0.1:${port}/description.xml`);
    assert.equal(parsed.friendlyName, 'Test Speaker');
    assert.equal(parsed.manufacturer, 'Acme');
    assert.equal(await fetchDescription(`ftp://127.0.0.1:${port}/description.xml`), null);
  } finally {
    server.close();
  }
});

test('an LG UDAP 2.0 interface is classified as LG NetCast', () => {
  const result = classify({
    hostname: '',
    ports: [{ port: 8080, open: true }],
    http: { ok: true, status: 404, title: '', server: 'Linux/3.0.13 UDAP/1.0 29LN470U-ZB/04.28.17' },
    ssdp: [],
    mdns: [],
    vendor: '',
  });
  assert.equal(result.type, 'tv_lg');
  assert.equal(result.plugin, 'lgtvnetcast');
  assert.ok(result.evidence.some((line) => /UDAP/.test(line)));
});
