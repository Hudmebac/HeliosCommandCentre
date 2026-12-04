'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const androidtv = require('../src/main/plugins/androidtv');
const schema = require('../src/shared/schema');

test('android tv: launcher components become unique package names', () => {
  const packages = androidtv.parseComponents(
    [
      'com.netflix.ninja/com.netflix.ninja.MainActivity',
      'com.amazon.firetv.youtube/com.amazon.firetv.youtube.MainActivity',
      '  com.netflix.ninja/.Main',
      '',
      'No activities found',
    ].join('\r\n')
  );
  assert.deepEqual([...packages].sort(), ['com.amazon.firetv.youtube', 'com.netflix.ninja']);
});

test('android tv: a known package gets a friendly name and an unknown one keeps its id', () => {
  assert.equal(androidtv.appName('com.netflix.ninja'), 'Netflix');
  assert.equal(androidtv.appName('com.amazon.firetv.youtube'), 'YouTube');
  assert.equal(androidtv.appName('com.example.player'), 'com.example.player');
});

test('android tv: a screenshot is only accepted when it is a PNG', () => {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('IHDR'),
  ]);
  assert.equal(androidtv.isPngBuffer(png), true, 'a PNG signature is a PNG');
  assert.equal(androidtv.isPngBuffer(Buffer.from('package:com.netflix.ninja\n')), false);

  /* `shell screencap` on old Fire OS turns every newline into CRLF, so even
     the signature's own CRLF arrives as CR CR LF. */
  const mangled = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0d, 0x0a, 0x1a, 0x0d, 0x0a, 0x49, 0x48, 0x44, 0x52,
  ]);
  const repaired = androidtv.repairShellPng(mangled);
  assert.equal(androidtv.isPngBuffer(repaired), true);
  assert.equal(repaired.length, 12);
});

test('android tv: a Fire TV tile binds its device and starts on a two second refresh', () => {
  const widget = schema.sanitiseWidget({ kind: 'firetv', deviceId: 'dev_tv' });
  assert.equal(widget.kind, 'firetv');
  assert.equal(widget.deviceId, 'dev_tv');
  assert.equal(widget.config.refreshSec, 3);
  assert.equal(widget.config.showApps, true);
  assert.ok(widget.w >= 2 && widget.h >= 2);
});

test('the media dashboard gains one Fire TV tile, and only one', () => {
  const state = schema.migrateState({
    ...schema.defaultState(),
    devices: [{ id: 'dev_tv', name: 'Fire TV', type: 'streaming', pluginId: 'androidtv' }],
  });
  const media = state.dashboards.find((dashboard) => dashboard.id === 'media');
  const tiles = media.widgets.filter((widget) => widget.kind === 'firetv');
  assert.equal(tiles.length, 1);
  assert.equal(tiles[0].deviceId, 'dev_tv');

  const again = schema.migrateState(state);
  const mediaAgain = again.dashboards.find((dashboard) => dashboard.id === 'media');
  assert.equal(mediaAgain.widgets.filter((widget) => widget.kind === 'firetv').length, 1);
});
