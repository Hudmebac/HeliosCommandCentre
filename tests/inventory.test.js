'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { plan, canCommand, CARD_W, CARD_H } = require('../src/main/inventory');
const rea = require('../src/main/rea');

const plugins = {
  tplink: { capabilities: [{ id: 'power-on' }], command: () => ({ ok: true }) },
  halo: { capabilities: [{ id: 'check' }] },
  camera: { capabilities: [{ id: 'snapshot' }], command: () => ({ ok: true }) },
};

const devices = [
  { id: 'd1', name: 'Desk plug', type: 'plug', pluginId: 'tplink', model: 'HS100', enabled: true },
  { id: 'd2', name: 'Halo', type: 'heating', pluginId: 'halo', enabled: true },
  { id: 'd3', name: 'Drive cam', type: 'camera', pluginId: 'camera', enabled: true },
  { id: 'd4', name: 'Spare', type: 'plug', pluginId: 'tplink', enabled: false },
  { id: 'd5', name: 'Hall bulb', type: 'light', pluginId: 'tplink', enabled: true },
];

test('inventory builds one status card per enabled device with stable ids', () => {
  const built = plan(devices, (id) => plugins[id] || null);
  assert.equal(built.id, 'dash_identified');
  const statuses = built.widgets.filter((widget) => widget.kind === 'status');
  assert.equal(statuses.length, 4);
  assert.deepEqual(statuses.map((widget) => widget.deviceId).sort(), ['d1', 'd2', 'd3', 'd5']);
  const ids = built.widgets.map((widget) => widget.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes('inv_d1_status'));
  assert.ok(ids.includes('inv_d1_controls'));
  assert.match(statuses.find((widget) => widget.deviceId === 'd1').title, /HS100/);
});

test('inventory only adds control cards for adapters that can command', () => {
  const built = plan(devices, (id) => plugins[id] || null);
  const controlIds = built.widgets
    .filter((widget) => widget.kind === 'device-control')
    .map((widget) => widget.deviceId);
  assert.deepEqual(controlIds.sort(), ['d1', 'd5']);
  assert.equal(canCommand(plugins.halo), false);
  assert.equal(
    built.widgets.some((widget) => widget.deviceId === 'd2' && widget.kind === 'device-control'),
    false
  );
});

test('inventory gives cameras a snapshot card instead of a control card', () => {
  const built = plan(devices, (id) => plugins[id] || null);
  const camera = built.widgets.find((widget) => widget.deviceId === 'd3' && widget.kind === 'camera');
  assert.ok(camera);
  assert.equal(camera.config.mode, 'snapshot');
  assert.equal(
    built.widgets.some((widget) => widget.deviceId === 'd3' && widget.kind === 'device-control'),
    false
  );
});

test('inventory cards never overlap and keep a four-per-row grid', () => {
  const built = plan(devices, (id) => plugins[id] || null);
  const rects = built.widgets.map((widget) => ({
    x: widget.x,
    y: widget.y,
    right: widget.x + widget.w,
    bottom: widget.y + widget.h,
  }));
  for (let a = 0; a < rects.length; a += 1) {
    for (let b = a + 1; b < rects.length; b += 1) {
      const first = rects[a];
      const second = rects[b];
      const overlaps =
        first.x < second.right && first.right > second.x && first.y < second.bottom && first.bottom > second.y;
      assert.equal(overlaps, false, 'widgets ' + a + ' and ' + b + ' overlap');
    }
  }
  const statuses = built.widgets.filter((widget) => widget.kind === 'status');
  assert.deepEqual(statuses.map((widget) => widget.x), [0, CARD_W, CARD_W * 2, CARD_W * 3]);
  assert.ok(CARD_H >= 7);
});

test('REA is reported unavailable with a build hint instead of pretending', async () => {
  const previous = process.env.REA_PATH;
  process.env.REA_PATH = 'C:/definitely/not/rea.exe';
  const status = await rea.status({ refresh: true });
  if (previous === undefined) delete process.env.REA_PATH;
  else process.env.REA_PATH = previous;
  assert.equal(status.available, false);
  assert.ok(status.buildHint || status.error);
  assert.ok(Array.isArray(status.kinds));
});

test('REA refuses an unknown analysis kind without spawning anything', async () => {
  const result = await rea.analyse({ kind: 'teleport', path: 'x' });
  assert.equal(result.ok, false);
  assert.match(result.error, /unknown analysis kind/i);
});
