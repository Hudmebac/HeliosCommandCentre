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

test('android tv: the raw frame is found behind the Fire OS wrapper line', () => {
  const width = 320;
  const height = 200;
  const prefix = Buffer.from('Init wrapper sys mutex successful. Pid:1\n', 'latin1');
  const header = Buffer.alloc(16);
  header.writeInt32LE(width, 0);
  header.writeInt32LE(height, 4);
  header.writeInt32LE(2, 8);
  const pixels = Buffer.alloc(width * height * 4, 0);
  const frame = androidtv.parseRawFrame(Buffer.concat([prefix, header, pixels]));

  assert.ok(frame, 'the header is found after the wrapper line');
  assert.equal(frame.width, width);
  assert.equal(frame.height, height);
  assert.equal(frame.format, 2);
  assert.equal(frame.pixels.length, width * height * 4);
  assert.equal(androidtv.parseRawFrame(Buffer.from('not a frame at all, just text')), null);
});

test('android tv: a black frame is reported as blank, a coloured one is not', () => {
  const size = [4, 2];
  const black = androidtv.scaleFrame(
    { width: size[0], height: size[1], format: 2, pixels: Buffer.alloc(size[0] * size[1] * 4, 0) },
    2
  );
  assert.equal(black.width, 2);
  assert.equal(black.height, 1);
  assert.equal(black.darkShare, 1);

  const bright = androidtv.scaleFrame(
    { width: size[0], height: size[1], format: 2, pixels: Buffer.alloc(size[0] * size[1] * 4, 200) },
    2
  );
  assert.equal(bright.darkShare, 0);
});

test('android tv: the frame is written as a real PNG', () => {
  const png = androidtv.encodePng(3, 2, Buffer.alloc(3 * 2 * 3, 90));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  assert.equal(png.readUInt32BE(16), 3, 'IHDR width');
  assert.equal(png.readUInt32BE(20), 2, 'IHDR height');
  assert.equal(png.subarray(-12).toString('latin1').slice(4, 8), 'IEND');
});

test('android tv: a Fire TV tile binds its device and starts on a two second refresh', () => {
  const widget = schema.sanitiseWidget({ kind: 'firetv', deviceId: 'dev_tv' });
  assert.equal(widget.kind, 'firetv');
  assert.equal(widget.deviceId, 'dev_tv');
  assert.equal(widget.config.refreshSec, 2);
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
