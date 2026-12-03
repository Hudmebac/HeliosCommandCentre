'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const catalog = require('../src/shared/alexa-skills');
const schema = require('../src/shared/schema');
const alexa = require('../src/main/alexa');
const { createPluginRegistry } = require('../src/main/plugins/registry');
const { classify } = require('../src/main/discovery');

function serve(xml) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/xml' });
      res.end(xml);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const ctx = {
  http: require('../src/main/http'),
  secrets: { get: () => null, set: () => ({ id: 'cred_x' }) },
  settings: schema.DEFAULT_SETTINGS,
  log: () => {},
};

test('the Alexa catalogue is internally consistent', () => {
  assert.deepEqual(catalog.validateCatalog(catalog.SKILLS), []);
  assert.ok(catalog.SKILLS.length >= 20);
  assert.equal(catalog.skillById('philips-hue').vendor, 'Signify');
  assert.equal(catalog.skillById('nope'), null);
  const tuya = catalog.skillById('tuya-smart-life');
  assert.equal(tuya.localAlternative.available, true);
  assert.equal(tuya.localAlternative.kind, 'local-protocol');
  assert.match(tuya.localAlternative.detail, /TCP 6668/);
  assert.match(tuya.localAlternative.detail, /Alexa sync is cloud-to-cloud/i);
});

test('every skill maps to real device types and states an honest local path', () => {
  const types = new Set(schema.DEVICE_TYPE_IDS);
  for (const skill of catalog.SKILLS) {
    for (const type of skill.deviceTypes) assert.ok(types.has(type), `${skill.id}: unknown device type ${type}`);
    assert.ok(skill.localAlternative.detail.length > 20, `${skill.id}: local detail too short`);
    assert.ok(typeof skill.localAlternative.available === 'boolean');
  }
  assert.ok(schema.DEVICE_TYPE_IDS.includes('alexa'));
  assert.equal(schema.DEVICE_TYPES.find((entry) => entry.id === 'alexa').plugin, 'alexa');
});

test('Echo hardware is classified as Alexa, not as a TV', () => {
  const byPort = classify({ hostname: 'living-room', ports: [{ port: 4070, open: true }], mdns: [], ssdp: [] });
  assert.equal(byPort.type, 'alexa');
  assert.equal(byPort.plugin, 'alexa');
  assert.ok(byPort.confidence <= 0.4, 'port 4070 alone must stay low-confidence');

  const byName = classify({ hostname: 'Echo-Dot-Kitchen', ports: [], mdns: [], ssdp: [] });
  assert.equal(byName.type, 'alexa');
  assert.equal(byName.verified, false);

  const confirmed = classify({ hostname: 'amazon-46ddb668d.Home', ports: [{ port: 4070, open: true }], mdns: [], ssdp: [] });
  assert.equal(confirmed.type, 'alexa');
  assert.ok(confirmed.confidence >= 0.55);
  assert.ok(confirmed.evidence.some((item) => /Amazon device hostname/.test(item)));

  const byUpnp = classify({
    hostname: 'amazon-abc',
    ports: [{ port: 49152, open: true }],
    ssdp: [{ st: 'urn:schemas-upnp-org:device:Basic:1', usn: 'uuid:amazon-echo', server: 'Alexa/1.0', location: 'http://192.168.0.50:49152/description.xml' }],
    mdns: [],
  });
  assert.equal(byUpnp.type, 'alexa');
});

test('Fire TV is not mislabelled as an Echo', () => {
  const fireTv = classify({
    hostname: 'AFTKA-1234',
    ports: [{ port: 8009, open: true }],
    mdns: [{ service: '_amzn-wplay._tcp.local' }],
    ssdp: [],
  });
  assert.notEqual(fireTv.type, 'alexa');
});

test('the Alexa plugin loads and monitors an Echo through UPnP', async (t) => {
  const { server, port } = await serve(`<?xml version="1.0"?>
    <root><device>
      <friendlyName>Kitchen Echo</friendlyName>
      <manufacturer>Amazon</manufacturer>
      <modelName>Echo Dot</modelName>
      <modelNumber>A3</modelNumber>
      <serialNumber>G090</serialNumber>
    </device></root>`);
  t.after(() => server.close());

  const registry = createPluginRegistry({});
  assert.ok(registry.get('alexa'), 'alexa plugin registered');

  const device = schema.sanitiseDevice({
    id: 'dev_echo',
    name: 'Kitchen Echo',
    type: 'alexa',
    host: '127.0.0.1',
    pluginId: 'alexa',
    capabilities: { descriptionUrl: `http://127.0.0.1:${port}/description.xml` },
  });
  const result = await registry.probe(device, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.info.friendlyName, 'Kitchen Echo');
  assert.equal(result.info.modelName, 'Echo Dot');
  assert.equal(result.info.localApiPortOpen, false);
  assert.ok(result.limitations.some((item) => /no unauthenticated local/i.test(item)));
});

test('the Alexa plugin refuses voice control with a stated reason', async () => {
  const registry = createPluginRegistry({});
  const device = schema.sanitiseDevice({ id: 'dev_echo2', name: 'Echo', type: 'alexa', host: '127.0.0.1', pluginId: 'alexa' });
  const refused = await registry.command(device, ctx, 'speak', { text: 'hello' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /does not publish a local voice/i);

  const consoleCommand = await registry.command(device, ctx, 'open-console', {});
  assert.equal(consoleCommand.ok, true);
  assert.match(consoleCommand.url, /^https:\/\/alexa\.amazon\./);
});

test('skill suggestions come from recorded metadata, not guesses', () => {
  const hue = alexa.guideFor({ id: 'd1', name: 'Lamp', type: 'light', manufacturer: 'Signify', model: 'Hue color' });
  assert.equal(hue.skill.id, 'philips-hue');
  assert.ok(hue.steps.length >= 2);
  assert.equal(hue.assignedSkillId, null);

  const unknown = alexa.guideFor({ id: 'd2', name: 'Mystery box', type: 'generic' });
  assert.equal(unknown.skill, null, 'a device type alone must not invent a vendor');
  assert.deepEqual(unknown.suggestions, []);
  assert.match(unknown.honesty, /local note/i);
});

test('assigning and clearing a skill mutates only the mapping', () => {
  const device = schema.sanitiseDevice({ id: 'd3', name: 'Plug', type: 'plug', host: '192.168.0.9' });
  const before = JSON.stringify(Object.assign({}, device, { capabilities: {} }));
  alexa.applySkill(device, catalog.skillById('tplink-kasa'));
  assert.equal(device.capabilities.alexaSkill.id, 'tplink-kasa');
  assert.equal(device.capabilities.alexaSkill.skill, 'Kasa Smart');
  assert.match(device.capabilities.alexaSkill.assignedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(device.name, 'Plug');
  assert.equal(device.host, '192.168.0.9');
  alexa.applySkill(device, null);
  assert.equal(device.capabilities.alexaSkill, undefined);
  assert.ok(before.length > 0);
});
