'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createTvTimeline,
  buildSpans,
  totalsOf,
  byDay,
  classify,
  parseDisplayPower,
} = require('../src/main/tvtimeline');
const { PASSTHROUGH_PACKAGE } = require('../src/main/skyinput');

const ON_SKY = `  mResumedActivity: ActivityRecord{6b41b24 u0 ${PASSTHROUGH_PACKAGE}/com.amazon.tv.inputpreference.player.PassthroughPlayerActivity t2833}
Display Power: state=ON`;
const ON_LAUNCHER = `  mResumedActivity: ActivityRecord{11aa22bb u0 com.amazon.tv.launcher/.ui.HomeActivity t2810}
Display Power: state=ON`;
const SCREEN_OFF = `  mResumedActivity: ActivityRecord{11aa22bb u0 com.amazon.tv.launcher/.ui.HomeActivity t2810}
Display Power: state=OFF`;

function timeline(options) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'helios-tv-')), 'tv-timeline.jsonl');
  return {
    file,
    instance: createTvTimeline(
      Object.assign(
        {
          file,
          adb: async () => ({ ok: true, stdout: ON_SKY, stderr: '', error: '' }),
          diagnostics: async () => ({ available: true, path: 'adb' }),
        },
        options || {}
      )
    ),
  };
}

test('tv timeline: the display state and the front window decide the kind', () => {
  assert.equal(parseDisplayPower(SCREEN_OFF), 'OFF');
  assert.equal(parseDisplayPower(ON_SKY), 'ON');
  assert.equal(parseDisplayPower('mWakefulness=Awake'), 'AWAKE');
  assert.equal(classify({ display: 'OFF', top: { package: PASSTHROUGH_PACKAGE } }), 'off', 'a dark panel is not watching');
  assert.equal(classify({ display: 'ON', top: { package: PASSTHROUGH_PACKAGE } }), 'sky');
  assert.equal(classify({ display: 'ON', top: { package: 'com.amazon.tv.launcher' } }), 'tv');
  assert.equal(classify({ display: 'ON', top: null }), 'unknown');
  assert.equal(classify({ display: '', top: null }), 'unknown');
});

test('tv timeline: only transitions are written, so a quiet evening costs two lines', async () => {
  const { instance, file } = timeline();
  await instance.sample('192.168.0.103:5555');
  await instance.sample('192.168.0.103:5555');
  let lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 1, 'the second identical sample adds nothing');
  assert.equal(JSON.parse(lines[0]).kind, 'sky');

  const off = timeline({ adb: async () => ({ ok: true, stdout: SCREEN_OFF, stderr: '', error: '' }) });
  await off.instance.sample('192.168.0.103:5555');
  lines = fs.readFileSync(off.file, 'utf8').split('\n').filter(Boolean);
  assert.equal(JSON.parse(lines[0]).kind, 'off');
});

test('tv timeline: a long silence becomes an unknown span instead of invented screen time', () => {
  const records = [
    { at: '2026-12-04T18:00:00.000Z', kind: 'sky' },
    { at: '2026-12-04T20:00:00.000Z', kind: 'off' },
  ];
  const spans = buildSpans(records, Date.parse('2026-12-04T20:01:00.000Z'), 120000);
  assert.deepEqual(
    spans.map((span) => span.kind),
    ['sky', 'unknown', 'off']
  );
  assert.equal(spans[0].to, '2026-12-04T18:02:00.000Z', 'the known state only covers the sampling interval');
  assert.equal(spans[1].from, '2026-12-04T18:02:00.000Z');
  assert.equal(spans[1].to, '2026-12-04T20:00:00.000Z');
  assert.equal(spans[1].gap, true);
});

test('tv timeline: totals and days come from the spans, split at local midnight', () => {
  const spans = [
    { kind: 'sky', from: '2026-12-04T23:30:00.000Z', to: '2026-12-05T00:30:00.000Z', gap: false },
    { kind: 'off', from: '2026-12-05T00:30:00.000Z', to: '2026-12-05T08:00:00.000Z', gap: false },
  ];
  const totals = totalsOf(spans);
  assert.equal(totals.skyMs, 3600000);
  assert.equal(totals.offMs, 27000000);
  const days = byDay(spans);
  assert.ok(days.length >= 1);
  assert.equal(days.reduce((sum, day) => sum + day.skyMs, 0), 3600000, 'no minute is lost at a midnight boundary');
  assert.equal(days.reduce((sum, day) => sum + day.offMs, 0), 27000000);
});

test('tv timeline: a read with no log explains itself and a written log reads back as spans', async () => {
  const { instance, file } = timeline();
  const empty = instance.read();
  assert.equal(empty.ok, true);
  assert.equal(empty.missing, true);
  assert.match(empty.hint, /logging/);

  fs.writeFileSync(
    file,
    `${[
      JSON.stringify({ at: '2026-12-04T18:00:00.000Z', kind: 'sky' }),
      JSON.stringify({ at: '2026-12-04T18:40:00.000Z', kind: 'off' }),
    ].join('\n')}\n`,
    'utf8'
  );
  const report = instance.read({ now: '2026-12-04T18:41:00.000Z', since: '2026-12-01T00:00:00.000Z' });
  assert.equal(report.ok, true);
  assert.equal(report.missing, false);
  assert.equal(report.spans.length >= 3, true);
  assert.equal(report.current.kind, 'off');
  assert.equal(report.totals.skyMs, 120000, 'a 40 minute jump is one sampling interval of known state, not 40 minutes of TV');
  assert.ok(report.totals.unknownMs > 0, 'the rest is reported as unknown');
});

test('tv timeline: a sample without a TV or without adb says why and writes nothing', async () => {
  const { instance, file } = timeline();
  const noDevice = await instance.sample('');
  assert.equal(noDevice.ok, false);
  assert.match(noDevice.error, /no Android TV device/);

  const noAdb = timeline({ diagnostics: async () => ({ available: false, path: '' }) });
  const result = await noAdb.instance.sample('192.168.0.103:5555');
  assert.equal(result.ok, false);
  assert.match(result.error, /adb client/);
  assert.equal(fs.existsSync(file), false, 'nothing is written when nothing was read');
});
