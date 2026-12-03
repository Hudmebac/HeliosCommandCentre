'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitiseGroups,
  buildGroup,
  removeGroup,
  findGroup,
  groupMembers,
  groupState,
} = require('../src/main/alexa-groups');

const devices = [
  {
    id: 'a1',
    endpointId: 'a1',
    entityId: 'e1',
    name: 'Landing 1',
    supportsPower: true,
    supportsBrightness: true,
    supportsColor: true,
    supportsColorTemperature: true,
    power: 'ON',
    brightness: 60,
    color: { hue: 240, saturation: 1, brightness: 0.6 },
    colorTemperature: 3000,
  },
  {
    id: 'a2',
    endpointId: 'a2',
    entityId: 'e2',
    name: 'Landing 2',
    supportsPower: true,
    supportsBrightness: true,
    supportsColor: false,
    power: 'ON',
    brightness: 40,
    color: null,
  },
  {
    id: 'a3',
    endpointId: 'a3',
    entityId: 'e3',
    name: 'Dining 1',
    supportsPower: true,
    supportsBrightness: false,
    supportsColor: false,
    power: 'OFF',
    brightness: null,
    color: null,
  },
];

test('group records are sanitised without losing valid entries', () => {
  const groups = sanitiseGroups([
    { id: 'g1', name: 'Landing', deviceIds: ['a1', 'a2'] },
    { id: 'g1', name: 'Duplicate id', deviceIds: ['a3'] },
    { id: 'g2', name: 'landing', deviceIds: ['a3'] },
    { id: '', name: 'No id', deviceIds: ['a1'] },
    { id: 'g3', name: '', deviceIds: ['a1'] },
    { id: 'g4', name: 'No devices', deviceIds: [] },
    null,
  ]);
  assert.deepEqual(groups.map((group) => group.id), ['g1']);
  assert.deepEqual(groups[0].deviceIds, ['a1', 'a2']);
});

test('linking devices validates members and canonicalises endpoint IDs', () => {
  const { group, groups } = buildGroup([], { name: 'Landing', deviceIds: ['a1', 'a2'] }, devices);
  assert.equal(group.name, 'Landing');
  assert.deepEqual(group.deviceIds, ['a1', 'a2']);
  assert.equal(groups.length, 1);

  assert.throws(() => buildGroup([], { name: 'Solo', deviceIds: ['a1'] }, devices), /at least two/);
  assert.throws(() => buildGroup(groups, { name: 'landing', deviceIds: ['a1', 'a2'] }, devices), /already exists/);
  assert.throws(
    () => buildGroup([], { name: 'Missing', deviceIds: ['a1', 'ghost'] }, devices),
    /not in the current Alexa sync/
  );
});

test('editing a group keeps its id and creation time', () => {
  const first = buildGroup([], { name: 'Landing', deviceIds: ['a1', 'a2'] }, devices);
  const created = first.group.createdAt;
  const second = buildGroup(first.groups, { id: first.group.id, name: 'Landing lights', deviceIds: ['a1', 'a2'] }, devices);
  assert.equal(second.groups.length, 1);
  assert.equal(second.group.id, first.group.id);
  assert.equal(second.group.createdAt, created);
  assert.equal(second.group.name, 'Landing lights');
});

test('groups can be found by id or spoken name and removed by id', () => {
  const groups = [{ id: 'g1', name: 'Dining Room', deviceIds: ['a1', 'a2'] }];
  assert.equal(findGroup(groups, 'g1').name, 'Dining Room');
  assert.equal(findGroup(groups, 'dining room').id, 'g1');
  assert.equal(findGroup(groups, 'missing'), null);
  assert.deepEqual(removeGroup(groups, 'g1'), []);
});

test('group membership resolves through any endpoint alias', () => {
  const group = { id: 'g1', name: 'Landing', deviceIds: ['e2', 'a1'] };
  assert.deepEqual(groupMembers(group, devices).map((device) => device.id), ['a1', 'a2']);
});

test('group state aggregates power, average brightness and colour support', () => {
  const group = { id: 'g1', name: 'Landing', deviceIds: ['a1', 'a2'] };
  const state = groupState(group, devices);
  assert.equal(state.power, 'ON');
  assert.equal(state.brightness, 50);
  assert.deepEqual(state.color, { hue: 240, saturation: 1, brightness: 0.6 });
  assert.equal(state.colorTemperature, 3000);
  assert.equal(state.supportsPower, true);
  assert.equal(state.supportsBrightness, true);
  assert.equal(state.supportsColor, true);
  assert.equal(state.supportsColorTemperature, true);
  assert.equal(state.missing, 0);

  devices[1].power = 'OFF';
  assert.equal(groupState(group, devices).power, 'MIXED');
  devices[1].power = 'ON';

  const partial = groupState({ id: 'g2', name: 'Dining', deviceIds: ['a3', 'gone'] }, devices);
  assert.equal(partial.power, 'OFF');
  assert.equal(partial.brightness, null);
  assert.equal(partial.supportsBrightness, false);
  assert.equal(partial.missing, 1);
});
