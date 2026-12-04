'use strict';
/**
 * Is the watch history still being recorded?
 *
 * Two independent records are compared: the export (what the account says was
 * watched) and the TV timeline (when the set was actually on the Sky input).
 * When the set spends real time on that input and the export gains nothing,
 * either nobody watched YouTube — a Sky channel or a film on the puck is
 * perfectly possible — or the history stopped being recorded (signed out,
 * another profile, history paused). Both are worth a glance, so the wording
 * says which it is and how much Sky time is at stake.
 *
 * Nothing here is a verdict about the child: it is a check that the monitoring
 * itself has not gone quiet.
 */
const STALE_DAYS = 7;
const MIN_SKY_MS = 5 * 60 * 1000;
const TODAY_SKY_MS = 20 * 60 * 1000;
const DAY_MS = 86400000;

function pad(value) {
  return String(value).padStart(2, '0');
}

function localDay(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function minutes(ms) {
  const total = Math.round((ms || 0) / 60000);
  if (total < 1) return 'under a minute';
  if (total < 60) return `${total} min`;
  return `${Math.floor(total / 60)} h ${pad(total % 60)} m`;
}

function spanMs(span) {
  const from = Date.parse(span && span.from);
  const to = Date.parse(span && span.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0;
  return to - from;
}

/* Sky time inside the window, split at local midnight only where it matters
   here: the last seven days and today. */
function skyTime(spans, nowMs, sinceMs) {
  let week = 0;
  let today = 0;
  const dayStart = new Date(nowMs);
  dayStart.setHours(0, 0, 0, 0);
  for (const span of Array.isArray(spans) ? spans : []) {
    if (!span || span.kind !== 'sky' || span.gap) continue;
    const from = Date.parse(span.from);
    const to = Date.parse(span.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue;
    const until = Math.min(to, nowMs);
    const weekOverlap = until - Math.max(from, sinceMs);
    if (weekOverlap > 0) week += weekOverlap;
    /* Today is measured directly, so a span that began yesterday still counts
       the part after midnight. */
    const todayOverlap = until - Math.max(from, dayStart.getTime());
    if (todayOverlap > 0) today += todayOverlap;
  }
  return { week, today };
}

function evaluate(input) {
  const opts = input || {};
  const report = opts.report || {};
  const timeline = opts.timeline || {};
  const nowMs = opts.now ? Date.parse(opts.now) : Date.now();
  const sinceMs = nowMs - STALE_DAYS * DAY_MS;
  const spans = Array.isArray(timeline.spans) ? timeline.spans : [];
  const sky = skyTime(spans, nowMs, sinceMs);
  const days = Array.isArray(report.days) ? report.days : [];
  const videosWeek = days
    .filter((day) => day && day.date !== 'unknown' && Date.parse(`${day.date}T23:59:59`) >= sinceMs)
    .reduce((sum, day) => sum + (Number(day.count) || 0), 0);
  const todayKey = localDay(nowMs);
  const todayEntry = days.find((day) => day && day.date === todayKey);
  const videosToday = todayEntry ? Number(todayEntry.count) || 0 : 0;
  const lastAt = Date.parse(report.lastAt || '');
  const evidence = {
    skyWeekMs: sky.week,
    skyTodayMs: sky.today,
    videosWeek,
    videosToday,
    lastAt: report.lastAt || '',
    spans: spans.length,
  };
  const base = { level: 'unknown', headline: '', detail: '', evidence: Object.assign({ skyWeekText: minutes(sky.week), skyTodayText: minutes(sky.today) }, evidence) };

  if (!timeline || timeline.ok === false) {
    return Object.assign(base, {
      headline: 'No TV log to compare against',
      detail: (timeline && timeline.error) || 'The TV timeline could not be read, so there is nothing to weigh the export against.',
    });
  }
  if (!spans.length) {
    return Object.assign(base, {
      headline: 'No TV log yet',
      detail: (timeline && timeline.hint) || 'Leave Helios open while the TV is used and this check starts working.',
    });
  }
  if (sky.week < MIN_SKY_MS) {
    return Object.assign(base, {
      headline: 'Nothing to compare',
      detail: `The set has been logged on the Sky input for ${minutes(sky.week)} in the last ${STALE_DAYS} days — not enough to tell whether the history is recording.`,
    });
  }

  /* The export cannot be healthy if it never arrived. */
  if (report.ok === false) {
    return Object.assign(base, {
      level: 'warn',
      headline: 'The export could not be read',
      detail: report.error || 'Point the page at the extracted Takeout folder so the Sky time can be compared with what was watched.',
    });
  }

  if (!report.count) {
    return Object.assign(base, {
      level: 'warn',
      headline: 'Sky input used, but no videos recorded at all',
      detail: `The set was on the Sky input for ${minutes(sky.week)} in the last ${STALE_DAYS} days, and the export holds no watched videos. History is probably not being recorded: signed out, a different profile, or history paused.`,
    });
  }

  if (!Number.isFinite(lastAt) || lastAt < sinceMs) {
    return Object.assign(base, {
      level: 'warn',
      headline: 'The export has not gained a video in over a week',
      detail: `Since ${report.lastAt ? new Date(lastAt).toLocaleDateString('en-GB') : 'the export was made'} there are no new videos, while the set logged ${minutes(sky.week)} on the Sky input in the last ${STALE_DAYS} days. Check the puck is signed in to the same account, or export again.`,
    });
  }

  if (!videosToday && sky.today >= TODAY_SKY_MS && videosWeek > 0) {
    return Object.assign(base, {
      level: 'warn',
      headline: 'On the Sky input today, but nothing recorded today',
      detail: `The set has been on the Sky input for ${minutes(sky.today)} today and the export shows no videos since midnight. That can be a Sky channel or a film — but if he was on YouTube, the history has stopped recording.`,
    });
  }

  const newest = Number.isFinite(lastAt) ? minutes(nowMs - lastAt) : 'an unknown time';
  return Object.assign(base, {
    level: 'ok',
    headline: 'History is being recorded',
    detail: `Newest video ${newest === 'under a minute' ? 'under a minute' : `${newest} ago`}, ${videosWeek} in the last ${STALE_DAYS} days, against ${minutes(sky.week)} of Sky input. The export and the TV agree.`,
  });
}

module.exports = { evaluate, skyTime, localDay, minutes, STALE_DAYS, MIN_SKY_MS, TODAY_SKY_MS };
