'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const schema = require('../src/shared/schema');

test('default state is valid and ships seven starter dashboards', () => {
  const state = schema.defaultState();
  assert.deepEqual(schema.validateState(state), []);
  assert.equal(state.dashboards.length, 7);
  assert.equal(state.ui.activeDashboardId, 'main');
  assert.ok(state.settings.confirmDestructive);
  assert.deepEqual(state.settings.netScan.names, {});
  assert.equal(state.settings.alexaAccount.state, 'disconnected');
});

test('widgets are sanitised onto the grid and clamped', () => {
  const widget = schema.sanitiseWidget({ kind: 'gauge', x: -5, y: -2, w: 99, h: 1, title: 'T' });
  assert.equal(widget.kind, 'gauge');
  assert.equal(widget.x, 0);
  assert.equal(widget.y, 0);
  assert.equal(widget.w, 12);
  assert.ok(widget.h >= schema.MIN_WIDGET_H);
  assert.equal(widget.config.max, 100);
});

test('unknown widget kinds fall back safely', () => {
  const widget = schema.sanitiseWidget({ kind: 'from-the-future' });
  assert.equal(widget.kind, 'label');
  assert.equal(schema.validateState({
    version: 1, settings: {}, ui: {}, devices: [], widgetTemplates: [],
    dashboards: [{ id: 'd', name: 'D', widgets: [widget] }],
  }).length, 0);
});

test('sanitiseDashboard packs overlapping widgets downwards', () => {
  const dashboard = schema.sanitiseDashboard({
    name: 'Overlap',
    widgets: [
      { kind: 'status', x: 0, y: 0, w: 4, h: 3 },
      { kind: 'status', x: 0, y: 0, w: 4, h: 3 },
      { kind: 'status', x: 0, y: 1, w: 4, h: 3 },
    ],
  });
  const [first, second, third] = dashboard.widgets;
  assert.equal(first.y, 0);
  assert.notEqual(second.y, first.y);
  assert.ok(third.y >= first.y + first.h || third.x !== first.x);
});

test('adding two widgets through the add flow gives distinct grid slots', () => {
  const dashboard = schema.sanitiseDashboard({ name: 'Add', widgets: [] });
  for (const title of ['Front door', 'Back camera']) {
    const widget = schema.sanitiseWidget({ kind: 'camera', title, w: 4, h: 4 });
    const slot = schema.firstFreeSlot(dashboard.widgets, widget.w, widget.h);
    widget.x = slot.x;
    widget.y = slot.y;
    dashboard.widgets.push(widget);
  }
  const [front, back] = dashboard.widgets;
  assert.deepEqual([front.x, front.y], [0, 0]);
  assert.deepEqual([back.x, back.y], [4, 0]);
});

test('widgets move between dashboards and keep their identity and settings', () => {
  const source = schema.sanitiseDashboard({
    id: 'main',
    widgets: [
      { id: 'front', kind: 'camera', title: 'Front Door', deviceId: 'dev_front', x: 0, y: 0, w: 4, h: 5, config: { mode: 'mjpeg' } },
      { id: 'back', kind: 'camera', title: 'Back Door', deviceId: 'dev_back', x: 4, y: 0, w: 4, h: 5 },
    ],
  });
  const target = schema.sanitiseDashboard({
    id: 'security',
    widgets: [{ id: 'alarm', kind: 'status', title: 'Alarm', x: 0, y: 0, w: 12, h: 2 }],
  });

  const moved = schema.moveWidgetBetweenDashboards(source, target, 'front');
  assert.equal(moved.id, 'front');
  assert.equal(moved.title, 'Front Door');
  assert.equal(moved.deviceId, 'dev_front');
  assert.equal(moved.config.mode, 'mjpeg');
  assert.deepEqual([moved.x, moved.y, moved.w, moved.h], [0, 2, 4, 5]);
  assert.deepEqual(source.widgets.map((widget) => widget.id), ['back']);
  assert.deepEqual(target.widgets.map((widget) => widget.id), ['alarm', 'front']);
  assert.throws(() => schema.moveWidgetBetweenDashboards(source, target, 'missing'), /widget not found/);
  assert.throws(() => schema.moveWidgetBetweenDashboards(source, source, 'back'), /different dashboard/);
});

test('migrateState upgrades untouched legacy theme tokens', () => {
  const migrated = schema.migrateState({
    settings: { theme: 'dark' },
    themeTokens: {
      bg: '#070b12',
      bgElevated: '#0d1420',
      panel: '#111a28',
      panelAlt: '#16202f',
      border: '#22314a',
      text: '#e7eefb',
      textMuted: '#93a4bf',
      accent: '#5ad1ff',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
      radius: 12,
    },
  });
  assert.equal(migrated.themeTokens.bg, '#0f1115');
  assert.equal(migrated.themeTokens.accent, '#e8b35b');
  assert.equal(migrated.themeTokens.radius, 10);
  assert.equal(migrated.settings.themePresetVersion, 2);
});

test('theme migration keeps a customised accent while replacing old surfaces', () => {
  const migrated = schema.migrateState({
    settings: { theme: 'light' },
    themeTokens: { bg: '#eef2f8', panel: '#ffffff', accent: '#ff5500', radius: 14 },
  });
  assert.equal(migrated.themeTokens.bg, '#f3f1eb');
  assert.equal(migrated.themeTokens.panel, '#fefdfb');
  assert.equal(migrated.themeTokens.accent, '#ff5500');
  assert.equal(migrated.themeTokens.radius, 14);
  assert.equal(migrated.settings.themePresetVersion, 2);
});

test('migrateState separates a Fire TV AirPlay port from its ADB port', () => {
  const migrated = schema.migrateState({
    devices: [
      {
        id: 'dev_fire',
        name: 'Fire TV',
        type: 'generic',
        pluginId: 'androidtv',
        host: '192.168.0.103',
        port: 7000,
      },
    ],
    settings: {},
  });
  const fire = migrated.devices.find((device) => device.id === 'dev_fire');
  assert.equal(fire.type, 'streaming');
  assert.equal(fire.port, 5555);
  assert.equal(fire.capabilities.adbPort, 5555);
  assert.equal(fire.capabilities.airplayPort, 7000);
});

test('migrateState repairs missing settings and keeps user data', () => {
  const migrated = schema.migrateState({
    devices: [
      { id: 'dev_1', name: 'TV', type: 'tv_lg', host: '192.168.1.5' },
      { id: 'dev_l530', name: 'L530.Home - TAPO Light', type: 'web', pluginId: 'webapp', host: '192.168.0.193', port: 80, manufacturer: 'SHIP 2.0' },
    ],
    dashboards: [{ id: 'custom', name: 'Mine', widgets: [{ kind: 'clock' }] }],
    settings: { theme: 'light', netScan: { names: { '192.168.0.193': 'Hall lamp' } }, ai: { model: 'x' } },
  });
  assert.equal(migrated.version, schema.SCHEMA_VERSION);
  assert.equal(migrated.dashboards.length, 1);
  assert.equal(migrated.dashboards[0].name, 'Mine');
  assert.equal(migrated.devices[0].name, 'TV');
  assert.equal(migrated.settings.theme, 'light');
  assert.equal(migrated.settings.ai.model, 'x');
  assert.ok(migrated.settings.ai.baseUrl.length > 0);
  assert.equal(migrated.settings.netScan.names['192.168.0.193'], 'Hall lamp');
  const tapo = migrated.devices.find((device) => device.id === 'dev_l530');
  assert.equal(tapo.type, 'tapo_light');
  assert.equal(tapo.pluginId, 'tplink');
  assert.equal(tapo.baseUrl, 'http://192.168.0.193');
  assert.deepEqual(schema.validateState(migrated), []);
});

test('migrateState moves legacy camera snapshots to the 0.5s default once', () => {
  const migrated = schema.migrateState({
    settings: {},
    dashboards: [{ id: 'd', name: 'D', widgets: [{ kind: 'camera', config: { mode: 'snapshot', refreshSec: 5 } }] }],
  });
  assert.equal(migrated.dashboards[0].widgets[0].config.refreshSec, 0.5);
  assert.equal(migrated.settings.cameraRefreshMigratedHalf, true);

  migrated.dashboards[0].widgets[0].config.refreshSec = 1;
  const second = schema.migrateState(migrated);
  assert.equal(second.dashboards[0].widgets[0].config.refreshSec, 1);
  assert.equal(schema.sanitiseWidget({ kind: 'camera', config: { refreshSec: 0.1 } }).config.refreshSec, 0.5);
});

test('migrateState recovers from a corrupt payload', () => {
  const state = schema.migrateState('not an object');
  assert.deepEqual(schema.validateState(state), []);
});

test('validateState rejects duplicate ids and bad telemetry interval', () => {
  const state = schema.defaultState();
  state.devices = [
    { id: 'dup', name: 'A', type: 'web' },
    { id: 'dup', name: 'B', type: 'web' },
  ];
  state.settings.telemetryIntervalMs = 10;
  const errors = schema.validateState(state);
  assert.ok(errors.some((error) => error.includes('duplicate device id')));
  assert.ok(errors.some((error) => error.includes('telemetryIntervalMs')));
});

test('readPath, asNumber and asBoolean behave for widget mapping', () => {
  const payload = { data: { sensors: [{ value: '21.5' }] }, on: 'ON' };
  assert.equal(schema.readPath(payload, 'data.sensors.0.value'), '21.5');
  assert.equal(schema.readPath(payload, 'missing.path'), undefined);
  assert.equal(schema.readPath(payload, ''), payload);
  assert.equal(schema.asNumber('21.5'), 21.5);
  assert.equal(schema.asNumber('abc'), null);
  assert.equal(schema.asBoolean('on'), true);
  assert.equal(schema.asBoolean('OFF'), false);
  assert.equal(schema.asBoolean('maybe'), null);
});

test('tile size presets cover named, square and orientation sizes', () => {
  const ids = schema.TILE_SIZE_PRESETS.map((preset) => preset.id);
  for (const id of ['small', 'medium', 'large', '2x2', '3x3', '4x4', '5x5', '6x6', '7x7', 'landscape', 'portrait']) {
    assert.ok(ids.includes(id), `${id} preset exists`);
  }
  for (const preset of schema.TILE_SIZE_PRESETS) {
    assert.ok(preset.w >= schema.MIN_WIDGET_W && preset.w <= schema.GRID_COLUMNS);
    assert.ok(preset.h >= schema.MIN_WIDGET_H && preset.h <= 30);
  }
});

test('every widget kind has fields with unique keys and sane sizes', () => {
  for (const kind of schema.WIDGET_KINDS) {
    assert.ok(kind.label, `${kind.id} has a label`);
    assert.ok(kind.defaultSize && kind.defaultSize[0] >= 2, `${kind.id} default size`);
    const keys = kind.fields.map((field) => field.key);
    assert.equal(new Set(keys).size, keys.length, `${kind.id} duplicate field keys`);
  }
  assert.ok(schema.WIDGET_KINDS.length >= 18);

  // The Helios Control embed was removed: no kind and no saved view points at it.
  assert.equal(schema.WIDGET_KINDS.some((kind) => kind.id === 'helioscontrol'), false);
  assert.equal('heliosControlUrl' in schema.defaultState().ui, false);
});
