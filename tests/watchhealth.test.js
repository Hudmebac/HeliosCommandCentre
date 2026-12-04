'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate, skyTime } = require('../src/main/watchhealth');

const NOW = new Date(2026, 11, 4, 18, 0, 0);
const NOW_MS = NOW.getTime();
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 3600000;
const MIN = 60000;

function watched(overrides) {
  return Object.assign(
    {
      ok: true,
      count: 12,
      lastAt: iso(NOW_MS - HOUR),
      days: [{ date: '2026-12-04', count: 2 }, { date: '2026-12-03', count: 10 }],
      error: '',
    },
    overrides || {}
  );
}

function tv(skyMs, options) {
  if (skyMs === 0) return { ok: true, spans: [], hint: 'not yet' };
  return {
    ok: true,
    spans: [{ kind: 'sky', from: iso(NOW_MS - skyMs), to: iso(NOW_MS), gap: false }],
    ...(options || {}),
  };
}

test('watch health: without a TV log there is nothing to compare, and it says so', () => {
  const none = evaluate({ report: watched(), timeline: { ok: true, spans: [], hint: 'Leave Helios open.' }, now: NOW.toISOString() });
  assert.equal(none.level, 'unknown');
  assert.match(none.detail, /Leave Helios open/);

  const broken = evaluate({ report: watched(), timeline: { ok: false, error: 'adb missing' }, now: NOW.toISOString() });
  assert.equal(broken.level, 'unknown');
  assert.match(broken.detail, /adb missing/);
});

test('watch health: a little Sky time is not enough evidence either way', () => {
  const result = evaluate({ report: watched(), timeline: tv(2 * MIN), now: NOW.toISOString() });
  assert.equal(result.level, 'unknown');
  assert.match(result.detail, /Not enough|not enough/);
});

test('watch health: Sky input used with no videos recorded at all is a warning', () => {
  const result = evaluate({
    report: watched({ count: 0, lastAt: '', days: [] }),
    timeline: tv(3 * HOUR),
    now: NOW.toISOString(),
  });
  assert.equal(result.level, 'warn');
  assert.match(result.headline, /no videos recorded/i);
  assert.match(result.detail, /signed out|history paused/i);
  assert.equal(result.evidence.skyWeekText, '3 h 00 m');
});

test('watch health: an export that cannot be read is a warning, not a pass', () => {
  const result = evaluate({
    report: { ok: false, count: 0, days: [], lastAt: '', error: 'No folder is set for the YouTube export.' },
    timeline: tv(2 * HOUR),
    now: NOW.toISOString(),
  });
  assert.equal(result.level, 'warn');
  assert.match(result.headline, /could not be read/i);
});

test('watch health: a week without a new video while the Sky input is in use is a warning', () => {
  const result = evaluate({
    report: watched({ lastAt: iso(NOW_MS - 10 * 24 * HOUR), days: [{ date: '2026-11-20', count: 4 }] }),
    timeline: tv(4 * HOUR),
    now: NOW.toISOString(),
  });
  assert.equal(result.level, 'warn');
  assert.match(result.headline, /over a week/i);
  assert.match(result.detail, /4 h 00 m/);
});

test('watch health: Sky input today with nothing recorded today points at both explanations', () => {
  const result = evaluate({
    report: watched({
      lastAt: iso(NOW_MS - 26 * HOUR),
      days: [{ date: '2026-12-04', count: 0 }, { date: '2026-12-03', count: 6 }],
    }),
    timeline: tv(45 * MIN),
    now: NOW.toISOString(),
  });
  assert.equal(result.level, 'warn');
  assert.match(result.headline, /nothing recorded today/i);
  assert.match(result.detail, /Sky channel or a film/i);
});

test('watch health: a recent video with matching Sky time passes', () => {
  const result = evaluate({ report: watched(), timeline: tv(3 * HOUR), now: NOW.toISOString() });
  assert.equal(result.level, 'ok');
  assert.match(result.headline, /being recorded/i);
  assert.equal(result.evidence.videosWeek, 12);
});

test('watch health: Sky time is measured for the week and for today, across midnight', () => {
  const midnight = new Date(NOW_MS);
  midnight.setHours(0, 0, 0, 0);
  const stats = skyTime(
    [{ kind: 'sky', from: iso(midnight.getTime() - HOUR), to: iso(midnight.getTime() + HOUR), gap: false }],
    NOW_MS,
    NOW_MS - 7 * 24 * HOUR
  );
  assert.equal(stats.week, 2 * HOUR);
  assert.equal(stats.today, HOUR, 'only the part after midnight counts as today');
  assert.equal(skyTime([{ kind: 'unknown', from: iso(NOW_MS - HOUR), to: iso(NOW_MS) }], NOW_MS, 0).week, 0);
});
