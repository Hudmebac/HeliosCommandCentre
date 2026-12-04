'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { saveScreenshot, fileName } = require('../src/main/screenshots');

/* A one pixel PNG, so the file on disk can be compared byte for byte. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function folder() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'helios-shots-'));
}

test('snapshots: a black frame is refused, and nothing is written', () => {
  const dir = folder();
  const saved = saveScreenshot({ ok: true, blank: true, image: 'data:image/png;base64,AAAA' }, {
    folder: dir,
    name: 'Fire TV',
    now: new Date('2026-12-04T09:30:00Z'),
  });
  assert.equal(saved.ok, false);
  assert.equal(saved.blank, true);
  assert.match(saved.error, /HDMI input or DRM/);
  assert.equal(fs.existsSync(dir) && fs.readdirSync(dir).length, 0);
});

test('snapshots: the frame lands in the folder under the device name and time', () => {
  const dir = folder();
  const saved = saveScreenshot(
    { ok: true, image: `data:image/png;base64,${PIXEL.toString('base64')}`, bytes: PIXEL.length, width: 1920, height: 1080 },
    { folder: dir, name: 'Fire TV', now: new Date('2026-12-04T09:30:00Z') }
  );
  assert.equal(saved.ok, true);
  assert.equal(path.basename(saved.file), 'Fire-TV-2026-12-04T09-30-00.png');
  assert.equal(path.dirname(saved.file), dir);
  assert.deepEqual(fs.readFileSync(saved.file), PIXEL, 'the frame bytes are written as they arrived');
  assert.equal(saved.width, 1920);
});

test('snapshots: a device name cannot walk out of the screenshots folder', () => {
  const name = fileName('../../Windows/System32/evil', new Date('2026-12-04T09:30:00Z'));
  assert.equal(name, 'Windows-System32-evil-2026-12-04T09-30-00.png');
  assert.equal(path.basename(name), name);
  assert.equal(fileName('', new Date('2026-12-04T09:30:00Z')), 'device-2026-12-04T09-30-00.png');
});

test('snapshots: a failed capture and an empty image are reported, not written', () => {
  const dir = folder();
  assert.equal(saveScreenshot(null, { folder: dir }).ok, false);
  const empty = saveScreenshot({ ok: true, image: 'data:image/png;base64,' }, { folder: dir, name: 'TV' });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /no image data/);
  assert.equal(saveScreenshot({ ok: true, image: 'data:image/png;base64,AA==' }, {}).ok, false);
});
