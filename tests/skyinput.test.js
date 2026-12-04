'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSkyInput, parseResumed, PASSTHROUGH_PACKAGE } = require('../src/main/skyinput');

const ON_INPUT = `  mResumedActivity: ActivityRecord{6b41b24 u0 com.amazon.tv.inputpreference.service/com.amazon.tv.inputpreference.player.PassthroughPlayerActivity t2833}`;
const ON_LAUNCHER = `  mResumedActivity: ActivityRecord{11aa22bb u0 com.amazon.tv.launcher/.ui.HomeActivity t2810}`;

function reader(options) {
  return createSkyInput(
    Object.assign(
      {
        adb: async () => ({ ok: true, stdout: ON_INPUT, stderr: '', error: '' }),
        reach: async () => ({ open: true, ms: 12 }),
        diagnostics: async () => ({ available: true, path: 'adb' }),
      },
      options || {}
    )
  );
}

test('sky input: the resumed window is read from dumpsys', () => {
  const top = parseResumed(ON_INPUT);
  assert.equal(top.package, PASSTHROUGH_PACKAGE);
  assert.equal(top.activity, 'com.amazon.tv.inputpreference.player.PassthroughPlayerActivity');
  assert.equal(parseResumed(ON_LAUNCHER).package, 'com.amazon.tv.launcher');
  assert.equal(parseResumed(''), null);
});

test('sky input: the HDMI pass-through in front means the set is on the Sky input', async () => {
  const now = await reader().read({ serial: '192.168.0.103:5555', skyHost: '192.168.0.36' });
  assert.equal(now.ok, true);
  assert.equal(now.onSkyInput, true);
  assert.equal(now.top.package, PASSTHROUGH_PACKAGE);
  assert.equal(now.sky.online, true);
  assert.equal(now.skyHost, '192.168.0.36');
  assert.match(now.hint, /HDMI input/);
});

test('sky input: anything else in front is not the Sky input, and an offline puck is said plainly', async () => {
  const now = await reader({
    adb: async () => ({ ok: true, stdout: ON_LAUNCHER, stderr: '', error: '' }),
    reach: async () => ({ open: false, ms: 900 }),
  }).read({ serial: '192.168.0.103:5555' });
  assert.equal(now.ok, true);
  assert.equal(now.onSkyInput, false);
  assert.equal(now.sky.online, false);
  assert.equal(now.skyHost, '192.168.0.36', 'the known puck is the fallback host');
});

test('sky input: no device, no adb and an offline TV are reported instead of guessed', async () => {
  const noDevice = await reader().read({});
  assert.equal(noDevice.ok, false);
  assert.match(noDevice.error, /No Android TV device/);

  const noAdb = await reader({ diagnostics: async () => ({ available: false, path: '' }) }).read({
    serial: '192.168.0.103:5555',
  });
  assert.equal(noAdb.ok, false);
  assert.match(noAdb.error, /adb client/);

  const offline = await reader({ adb: async () => ({ ok: false, stdout: '', stderr: 'device offline', error: 'device offline' }) }).read({
    serial: '192.168.0.103:5555',
  });
  assert.equal(offline.ok, false);
  assert.match(offline.error, /device offline/);
});

test('sky input: a burst of tile refreshes shares one ADB read', async () => {
  let calls = 0;
  const readerInstance = reader({
    adb: async () => {
      calls += 1;
      return { ok: true, stdout: ON_INPUT, stderr: '', error: '' };
    },
  });
  const [first, second] = await Promise.all([
    readerInstance.read({ serial: '192.168.0.103:5555' }),
    readerInstance.read({ serial: '192.168.0.103:5555' }),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(calls, 1, 'the cache answers the second call');
});
