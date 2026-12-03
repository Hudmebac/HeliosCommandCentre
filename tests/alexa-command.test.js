'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCommand, interpretCommand, resolveTarget, nameAliases, speechPhrases } = require('../src/main/alexa-command');

function light(id, name, overrides) {
  return Object.assign(
    {
      id,
      endpointId: id,
      entityId: `entity-${id}`,
      name,
      supportsPower: true,
      supportsBrightness: true,
      supportsColor: true,
      supportsColorTemperature: true,
      power: 'OFF',
      brightness: 50,
      color: null,
    },
    overrides || {}
  );
}

const devices = [
  light('a1', 'Landing 1'),
  light('a2', 'Landing 2'),
  light('d1', 'Dining 1'),
  light('d2', 'Dining 2'),
  light('d3', 'Dining 3'),
  light('d4', 'Dining 4'),
  light('z1', 'Zac Light'),
  light('p1', 'Hall Plug', { supportsBrightness: false, supportsColor: false }),
];

const groups = [
  { id: 'g-landing', name: 'Landing', deviceIds: ['a1', 'a2'] },
  { id: 'g-dining', name: 'Dining Room', deviceIds: ['d1', 'd2', 'd3', 'd4'] },
];

test('power phrases resolve a group and every member', () => {
  const off = interpretCommand('Landing off', groups, devices);
  assert.equal(off.ok, true);
  assert.equal(off.action, 'turnOff');
  assert.equal(off.targetType, 'group');
  assert.equal(off.targetName, 'Landing');
  assert.deepEqual(off.devices.map((device) => device.id), ['a1', 'a2']);

  const on = interpretCommand('turn on the landing', groups, devices);
  assert.equal(on.action, 'turnOn');
  assert.equal(on.targetType, 'group');

  const dining = interpretCommand('Dining Room on', groups, devices);
  assert.equal(dining.targetName, 'Dining Room');
  assert.equal(dining.devices.length, 4);
});

test('colour phrases resolve the group and the requested colour', () => {
  const blue = interpretCommand('set Landing Blue', groups, devices);
  assert.equal(blue.ok, true);
  assert.equal(blue.action, 'setColor');
  assert.equal(blue.value, '#0040ff');
  assert.equal(blue.valueLabel, 'blue');
  assert.deepEqual(blue.devices.map((device) => device.id), ['a1', 'a2']);

  const warm = interpretCommand('make the landing warm white', groups, devices);
  assert.equal(warm.value, '#ffdcb8');

  const device = interpretCommand('turn Dining 3 red', groups, devices);
  assert.equal(device.targetType, 'device');
  assert.equal(device.targetName, 'Dining 3');
  assert.equal(device.value, '#ff0000');
});

test('dim white and brilliant white use the native white temperature', () => {
  const dim = interpretCommand('set Landing dim white', groups, devices);
  assert.equal(dim.ok, true);
  assert.equal(dim.action, 'setColorTemperature');
  assert.deepEqual(dim.value, { kelvin: 2700, brightness: 30, label: 'dim white' });
  assert.equal(dim.targetType, 'group');

  const brilliant = interpretCommand('make Dining 3 brilliant white', groups, devices);
  assert.equal(brilliant.action, 'setColorTemperature');
  assert.deepEqual(brilliant.value, { kelvin: 6500, brightness: 100, label: 'brilliant white' });
  assert.equal(brilliant.targetType, 'device');

  const phrases = speechPhrases(groups, devices).map((phrase) => phrase.toLowerCase());
  assert.ok(phrases.includes('set landing dim white'));
  assert.ok(phrases.includes('landing brilliant white'));
});

test('brightness phrases accept the common wordings', () => {
  const explicit = interpretCommand('set Landing brightness to 40', groups, devices);
  assert.equal(explicit.action, 'setBrightness');
  assert.equal(explicit.value, 40);
  assert.equal(explicit.targetType, 'group');

  assert.equal(interpretCommand('dim Dining Room to 25', groups, devices).value, 25);
  assert.equal(interpretCommand('landing 70 percent', groups, devices).value, 70);
  assert.equal(interpretCommand('Dining 2 brightness 15', groups, devices).value, 15);
  assert.match(parseCommand('set Landing brightness to 0').error, /between 1 and 100/);
});

test('an exact device name wins over its group, and group aliases work', () => {
  const device = interpretCommand('Landing 2 off', groups, devices);
  assert.equal(device.targetType, 'device');
  assert.equal(device.targetName, 'Landing 2');

  const group = interpretCommand('landing on', groups, devices);
  assert.equal(group.targetType, 'group');

  assert.deepEqual(nameAliases('Dining Room').sort(), ['dining', 'dining room']);
  assert.equal(interpretCommand('dining off', groups, devices).targetType, 'group');
});

test('all-device phrases only target devices with the needed capability', () => {
  const off = interpretCommand('all off', groups, devices);
  assert.equal(off.targetType, 'all');
  assert.equal(off.devices.length, devices.length);

  const colour = interpretCommand('set all blue', groups, devices);
  assert.equal(colour.action, 'setColor');
  assert.equal(colour.devices.some((device) => device.id === 'p1'), false);

  const brightness = interpretCommand('dim everything to 10', groups, devices);
  assert.equal(brightness.devices.some((device) => device.id === 'p1'), false);
});

test('unknown names and unsupported capabilities fail with a clear message', () => {
  assert.match(interpretCommand('Garage off', groups, devices).error, /No Alexa device or group/);
  assert.match(interpretCommand('set Hall Plug blue', groups, devices).error, /colour control/);
  assert.match(interpretCommand('blah blah', groups, devices).error, /did not understand/);

  const plugGroup = [{ id: 'g-plugs', name: 'Plugs', deviceIds: ['p1'] }];
  assert.match(interpretCommand('set Plugs blue', plugGroup, devices).error, /colour control/);
});

test('the named entity wins by phrase boundaries rather than partial words', () => {
  const only = resolveTarget('landing', groups, devices);
  assert.equal(only.id, 'g-landing');
  assert.equal(resolveTarget('landing 1', groups, devices).id, 'a1');
  assert.equal(resolveTarget('dining room', groups, devices).id, 'g-dining');
  assert.equal(resolveTarget('the landing lights', groups, devices).id, 'g-landing');
  assert.equal(resolveTarget('garage', groups, devices), null);
});

test('wake-word prefixes and politeness are ignored', () => {
  assert.equal(parseCommand('Hey Helios, landing off please').action, 'turnOff');
  assert.equal(parseCommand('Please set Dining Room blue').value, '#0040ff');
});

test('the local speech grammar covers groups, devices and all-device shortcuts', () => {
  const phrases = speechPhrases(groups, devices);
  const lower = phrases.map((phrase) => phrase.toLowerCase());
  assert.ok(lower.includes('landing off'));
  assert.ok(lower.includes('turn off landing'));
  assert.ok(lower.includes('set landing blue'));
  assert.ok(lower.includes('dim dining room to 25'));
  assert.ok(lower.includes('turn off dining 2'));
  assert.ok(lower.includes('all off'));
  assert.ok(phrases.length > 100 && phrases.length <= 2400);
  assert.ok(phrases.every((phrase) => typeof phrase === 'string' && phrase.trim()));
});

test('every generated speech phrase is understood by the parser', () => {
  const phrases = speechPhrases(groups, devices);
  for (const phrase of phrases) {
    const parsed = parseCommand(phrase);
    assert.equal(parsed.ok, true, `phrase was not understood: ${phrase}`);
    const interpreted = interpretCommand(phrase, groups, devices);
    assert.equal(interpreted.ok, true, `phrase did not resolve: ${phrase}`);
  }
});
