'use strict';
/**
 * TV timeline.
 *
 * The HDMI picture cannot be captured, but the television does say whether its
 * display is on and which window is in front. A sample every half minute is
 * reduced to a transition and appended to a JSONL log, so the Watched page can
 * say which videos were played while the set was on the Sky input. Only
 * transitions are written: a quiet evening costs two lines.
 *
 * A long silence in the log (the app was closed, or the TV dropped off ADB) is
 * reported as an "unknown" span rather than stretching the last state across
 * it, so the timeline never invents screen time.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const androidtv = require('./plugins/androidtv');
const { PASSTHROUGH_PACKAGE, parseResumed } = require('./skyinput');

const SAMPLE_MS = 30000;
const MAX_GAP_MS = 120000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_SPANS = 500;
const KEEP_LINES = 2000;
const DAY_MS = 86400000;

function parseDisplayPower(text) {
  const body = String(text || '');
  const display = /Display Power:\s*state=(\w+)/i.exec(body);
  if (display) return display[1].toUpperCase();
  const wake = /mWakefulness=(\w+)/i.exec(body);
  return wake ? wake[1].toUpperCase() : '';
}

/* "off" beats everything: a dark panel is not watching, whatever is behind it. */
function classify(values) {
  const display = String((values && values.display) || '').toUpperCase();
  const top = values && values.top;
  if (display === 'OFF') return 'off';
  if (display === 'ON') {
    if (!top) return 'unknown';
    return top.package === PASSTHROUGH_PACKAGE ? 'sky' : 'tv';
  }
  return 'unknown';
}

function defaultRunAdb(adbPath, serial) {
  return new Promise((resolve) => {
    execFile(
      adbPath,
      ['-s', serial, 'shell', 'dumpsys activity activities; dumpsys power'],
      { timeout: 9000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: error ? String(error.message).split('\n')[0] : '',
        });
      }
    );
  });
}

function localDay(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function midnightAfter(ms) {
  const date = new Date(ms);
  date.setHours(24, 0, 0, 0);
  return date.getTime();
}

function readRecords(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((record) => record && typeof record.at === 'string' && typeof record.kind === 'string');
  } catch {
    return [];
  }
}

/* Every record covers the time until the next sample. A gap longer than
   MAX_GAP_MS is split: the known state only holds for the sampling interval,
   the rest is unknown. */
function buildSpans(records, nowMs, maxGapMs) {
  const spans = [];
  const gap = maxGapMs || MAX_GAP_MS;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const from = Date.parse(record.at);
    if (!Number.isFinite(from)) continue;
    const next = records[index + 1];
    const nextAt = next ? Date.parse(next.at) : nowMs;
    const until = Number.isFinite(nextAt) ? nextAt : nowMs;
    if (until <= from) continue;
    const covered = Math.min(until, from + gap);
    spans.push({ kind: record.kind, from: record.at, to: new Date(covered).toISOString(), gap: false });
    if (until > covered) {
      spans.push({ kind: 'unknown', from: new Date(covered).toISOString(), to: new Date(until).toISOString(), gap: true });
    }
  }
  return spans;
}

function clipSpans(spans, sinceMs) {
  return spans
    .filter((span) => Date.parse(span.to) > sinceMs)
    .map((span) => {
      const from = Date.parse(span.from);
      return from >= sinceMs ? span : Object.assign({}, span, { from: new Date(sinceMs).toISOString() });
    })
    .slice(-MAX_SPANS);
}

function totalsOf(spans) {
  const totals = { skyMs: 0, tvMs: 0, offMs: 0, unknownMs: 0 };
  for (const span of spans) {
    const ms = Math.max(0, Date.parse(span.to) - Date.parse(span.from));
    if (span.kind === 'sky') totals.skyMs += ms;
    else if (span.kind === 'tv') totals.tvMs += ms;
    else if (span.kind === 'off') totals.offMs += ms;
    else totals.unknownMs += ms;
  }
  return totals;
}

/* Split spans at local midnight, so a session that crosses midnight counts a
   little on each day instead of all of it on the start date. */
function byDay(spans) {
  const days = new Map();
  const bump = (day, kind, ms) => {
    if (!days.has(day)) days.set(day, { date: day, skyMs: 0, tvMs: 0, offMs: 0, unknownMs: 0 });
    const entry = days.get(day);
    if (kind === 'sky') entry.skyMs += ms;
    else if (kind === 'tv') entry.tvMs += ms;
    else if (kind === 'off') entry.offMs += ms;
    else entry.unknownMs += ms;
  };
  for (const span of spans) {
    let cursor = Date.parse(span.from);
    const to = Date.parse(span.to);
    while (cursor < to) {
      const edge = Math.min(to, midnightAfter(cursor));
      bump(localDay(cursor), span.kind, edge - cursor);
      cursor = edge;
    }
  }
  return [...days.values()].sort((a, b) => b.date.localeCompare(a.date));
}

function createTvTimeline(options) {
  const opts = options || {};
  const file = opts.file || '';
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const runAdb = typeof opts.adb === 'function' ? opts.adb : (adbPath, serial) => defaultRunAdb(adbPath, serial);
  const diagnostics = typeof opts.diagnostics === 'function' ? opts.diagnostics : () => androidtv.diagnostics();
  let timer = null;
  let sampling = false;
  let last = null;
  let stopped = false;

  function lastRecord() {
    if (last) return last;
    const records = readRecords(file);
    last = records.length ? records[records.length - 1] : null;
    return last;
  }

  function rotate() {
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-KEEP_LINES);
      fs.writeFileSync(file, lines.length ? `${lines.join('\n')}\n` : '', 'utf8');
    } catch {
      /* a log that cannot be trimmed is still better than no log */
    }
  }

  function append(record) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (fs.statSync(file).size > MAX_BYTES) rotate();
      } catch {
        /* first write */
      }
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
      last = record;
      log(`tvtimeline: ${record.kind} at ${record.at}`);
    } catch (error) {
      log(`tvtimeline: could not write the log: ${error.message}`);
    }
  }

  async function sample(serial) {
    const target = String(serial || '').trim();
    if (!target) return { ok: false, kind: 'unknown', error: 'no Android TV device is configured' };
    const client = await diagnostics();
    if (!client || !client.available) {
      return { ok: false, kind: 'unknown', error: 'the adb client is not installed on this PC' };
    }
    const answer = await runAdb(client.path, target);
    if (!answer || !answer.ok) {
      const detail = String((answer && (answer.error || answer.stderr)) || '').split('\n')[0];
      return { ok: false, kind: 'unknown', error: `the TV did not answer over ADB${detail ? `: ${detail}` : ''}` };
    }
    const top = parseResumed(answer.stdout);
    const display = parseDisplayPower(answer.stdout);
    const kind = classify({ display, top });
    const previous = lastRecord();
    if (!previous || previous.kind !== kind) {
      append({
        at: new Date().toISOString(),
        kind,
        display,
        package: top ? top.package : '',
        activity: top ? top.activity : '',
      });
    }
    return { ok: true, kind, display, top };
  }

  function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  }

  function start(getSerial) {
    if (timer) return stop;
    stopped = false;
    const tick = async () => {
      if (stopped || sampling) return;
      sampling = true;
      try {
        const serial = typeof getSerial === 'function' ? getSerial() : '';
        const result = await sample(serial);
        if (!result.ok) log(`tvtimeline: ${result.error}`);
      } catch (error) {
        log(`tvtimeline: ${error.message}`);
      } finally {
        sampling = false;
      }
    };
    tick();
    timer = setInterval(tick, SAMPLE_MS);
    if (timer.unref) timer.unref();
    return stop;
  }

  function read(request) {
    const nowMs = request && request.now ? Date.parse(request.now) : Date.now();
    const sinceMs = request && request.since ? Date.parse(request.since) : nowMs - 14 * DAY_MS;
    const base = {
      ok: false,
      file,
      missing: false,
      error: '',
      hint: '',
      intervalSec: Math.round(SAMPLE_MS / 1000),
      spans: [],
      current: null,
      totals: { skyMs: 0, tvMs: 0, offMs: 0, unknownMs: 0 },
      today: { date: localDay(nowMs), skyMs: 0, tvMs: 0, offMs: 0, unknownMs: 0 },
      byDay: [],
    };
    if (!file) return Object.assign(base, { error: 'No timeline log is configured.' });
    const records = readRecords(file);
    if (!records.length) {
      return Object.assign(base, {
        ok: true,
        missing: true,
        error: '',
        hint: 'Helios starts logging the moment it runs: leave it open while the TV is used and the spans appear here.',
      });
    }
    const spans = clipSpans(buildSpans(records, nowMs, MAX_GAP_MS), Number.isFinite(sinceMs) ? sinceMs : nowMs - 14 * DAY_MS);
    const days = byDay(spans);
    const currentRecord = records[records.length - 1];
    const now = Date.parse(currentRecord.at);
    const day = localDay(nowMs);
    return Object.assign(base, {
      ok: true,
      spans,
      current: { at: currentRecord.at, kind: currentRecord.kind, olderThanSec: Math.round((nowMs - now) / 1000) },
      totals: totalsOf(spans),
      today: days.find((entry) => entry.date === day) || base.today,
      byDay: days,
    });
  }

  return { sample, start, stop, read, file, SAMPLE_MS, MAX_GAP_MS };
}

module.exports = {
  createTvTimeline,
  buildSpans,
  totalsOf,
  byDay,
  classify,
  parseDisplayPower,
  readRecords,
  localDay,
  SAMPLE_MS,
  MAX_GAP_MS,
};
