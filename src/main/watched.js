'use strict';
/**
 * YouTube watch-history reader.
 *
 * Google Takeout exports the account's watch history as
 * "Takeout/YouTube and YouTube Music/history/watch-history.html" (or .json).
 * This module walks a folder the owner picked, finds the newest export a few
 * folders deep, and reads titles, channels and times back out of it for the
 * Watched page. It is read-only: nothing in the export folder is written,
 * moved or renamed, and a missing export is reported with the folder it
 * looked in rather than a failure.
 */
const fs = require('node:fs');
const path = require('node:path');

const FILE_PATTERN = /^watch-history.*\.(html|json)$/i;
const MAX_FILE_BYTES = 150 * 1024 * 1024;
const MAX_DEPTH = 6;
const MAX_ENTRIES = 20000;
const RECENT_LIMIT = 400;
const DAYS_LIMIT = 60;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const MONTHS = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8,
  september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function decodeEntities(text) {
  return String(text || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code) => {
    const key = String(code).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ENTITIES, key)) return ENTITIES[key];
    if (key[0] === '#') {
      const point = key[1] === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      if (Number.isFinite(point) && point > 0 && point < 0x110000) return String.fromCodePoint(point);
    }
    return whole;
  });
}

function stripTags(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function videoIdFrom(url) {
  const match = /[?&]v=([A-Za-z0-9_-]{6,})/.exec(String(url || ''));
  return match ? match[1] : '';
}

function toIso(year, month, day, hour, minute, second, zone) {
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return '';
  let h = Number.isFinite(hour) ? hour : 0;
  if (/^bst$/i.test(zone || '')) h -= 1;
  const stamp = Date.UTC(year, month, day, h, minute || 0, second || 0);
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 2000 || date.getUTCFullYear() > 2100) return '';
  return date.toISOString();
}

/* Takeout prints "4 Dec 2026, 19:31:59 GMT" in newer exports and
   "Dec 4, 2026, 7:31:59 PM GMT" in older ones. */
function parseWhenText(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  let match = /^(\d{1,2}) ([A-Za-z]{3,9}) (\d{4}),? (\d{1,2}):(\d{2}):(\d{2})(?:\s*([AP]M))?(?:\s*([A-Z]{2,4}))?$/i.exec(clean);
  let year;
  let month;
  let day;
  let hour;
  let minute;
  let second;
  let meridiem = '';
  let zone = '';
  if (match) {
    day = Number(match[1]);
    month = MONTHS[String(match[2]).toLowerCase()];
    year = Number(match[3]);
    hour = Number(match[4]);
    minute = Number(match[5]);
    second = Number(match[6]);
    meridiem = match[7] || '';
    zone = match[8] || '';
  } else {
    match = /^([A-Za-z]{3,9}) (\d{1,2}), (\d{4}),? (\d{1,2}):(\d{2}):(\d{2})(?:\s*([AP]M))?(?:\s*([A-Z]{2,4}))?$/i.exec(clean);
    if (!match) {
      const parsed = Date.parse(clean);
      return Number.isNaN(parsed) ? '' : new Date(parsed).toISOString();
    }
    month = MONTHS[String(match[1]).toLowerCase()];
    day = Number(match[2]);
    year = Number(match[3]);
    hour = Number(match[4]);
    minute = Number(match[5]);
    second = Number(match[6]);
    meridiem = match[7] || '';
    zone = match[8] || '';
  }
  if (month === undefined) return '';
  if (/^pm$/i.test(meridiem) && hour < 12) hour += 12;
  if (/^am$/i.test(meridiem) && hour === 12) hour = 0;
  return toIso(year, month, day, hour, minute, second, zone);
}

function makeEntry(values) {
  const title = String(values.title || '').trim();
  if (!title) return null;
  const url = String(values.url || '');
  return {
    title,
    channel: String(values.channel || '').trim(),
    url,
    videoId: videoIdFrom(url),
    at: values.at || '',
    text: String(values.text || '').trim(),
    removed: /removed|private video|deleted video/i.test(title),
  };
}

function parseWatchHistoryHtml(text) {
  const entries = [];
  const cells = String(text || '').matchAll(/<div class="content-cell[^"]*">([\s\S]*?)<\/div>/gi);
  for (const cell of cells) {
    if (entries.length >= MAX_ENTRIES) break;
    const parts = String(cell[1] || '').split(/<br\s*\/?>/i);
    /* The same export carries searches, ads and app activity; only a cell that
       starts with "Watched" is a watched video. */
    if (!/^watched\b/i.test(stripTags(parts[0]))) continue;
    const anchors = [...String(parts[0] || '').matchAll(/<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
    const url = anchors.length ? decodeEntities(anchors[0][1]) : '';
    const title = anchors.length ? stripTags(anchors[0][2]) : stripTags(parts[0]).replace(/^Watched\s+/i, '');
    /* A cell without a channel goes straight to the date, so a line holding a
       time is a date, not a channel name. */
    const looksLikeWhen = (text) => /\b\d{1,2}:\d{2}:\d{2}\b/.test(text);
    const channel = parts[1] && !looksLikeWhen(stripTags(parts[1])) ? stripTags(parts[1]) : '';
    let when = '';
    for (const part of parts.slice(1)) {
      const candidate = stripTags(part);
      if (!candidate || /^Products:/i.test(candidate)) continue;
      if (looksLikeWhen(candidate)) {
        when = candidate;
        break;
      }
    }
    const entry = makeEntry({ title, channel, url, at: parseWhenText(when), text: when });
    if (entry) entries.push(entry);
  }
  return entries;
}

function parseWatchHistoryJson(text) {
  let data;
  try {
    data = JSON.parse(String(text || ''));
  } catch {
    return [];
  }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
  const entries = [];
  for (const item of list) {
    if (entries.length >= MAX_ENTRIES) break;
    if (!item || typeof item !== 'object') continue;
    const raw = String(item.title || '');
    /* The JSON export also carries searches, ads and app activity; only a
       watch is a watch. */
    if (!/^Watched\s+/i.test(raw)) continue;
    const title = raw.replace(/^Watched\s+/i, '').replace(/\s+on YouTube$/i, '');
    const channel = Array.isArray(item.subtitles) && item.subtitles[0] ? item.subtitles[0].name : '';
    const at = item.time ? new Date(item.time) : null;
    const entry = makeEntry({
      title,
      channel,
      url: item.titleUrl || '',
      at: at && !Number.isNaN(at.getTime()) ? at.toISOString() : '',
      text: item.time || '',
    });
    if (entry) entries.push(entry);
  }
  return entries;
}

function localDay(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function summarise(entries, now) {
  const sorted = entries
    .slice()
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const byDay = new Map();
  const byChannel = new Map();
  for (const entry of sorted) {
    const day = localDay(entry.at) || 'unknown';
    byDay.set(day, (byDay.get(day) || 0) + 1);
    if (entry.channel) byChannel.set(entry.channel, (byChannel.get(entry.channel) || 0) + 1);
  }
  const days = [...byDay.entries()]
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => (a.date === 'unknown' ? 1 : b.date === 'unknown' ? -1 : b.date.localeCompare(a.date)))
    .slice(0, DAYS_LIMIT);
  const channels = [...byChannel.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 8);
  const todayKey = localDay(now || new Date().toISOString());
  const today = days.find((day) => day.date === todayKey);
  return {
    count: sorted.length,
    entries: sorted.slice(0, RECENT_LIMIT),
    days,
    channels,
    todayCount: today ? today.count : 0,
    firstAt: sorted.length ? sorted[sorted.length - 1].at : '',
    lastAt: sorted.length ? sorted[0].at : '',
  };
}

function findExport(folder) {
  const found = [];
  const walk = (dir, level) => {
    if (level > MAX_DEPTH || found.length > 40) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length > 40) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.')) walk(full, level + 1);
        continue;
      }
      if (!FILE_PATTERN.test(entry.name)) continue;
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        found.push({ file: full, mtime: stat.mtimeMs, format: /\.json$/i.test(entry.name) ? 'json' : 'html' });
      } catch {
        /* a file that vanished mid-walk is simply not a candidate */
      }
    }
  };
  walk(folder, 0);
  /* Newest wins. One Takeout archive can hold both files written in the same
     second, so the HTML export (the one that carries channels and times) is
     preferred on a tie, then the path decides. */
  found.sort(
    (a, b) =>
      b.mtime - a.mtime ||
      (a.format === b.format ? 0 : a.format === 'html' ? -1 : 1) ||
      a.file.localeCompare(b.file)
  );
  return found[0] || null;
}

function createWatched(options) {
  const opts = options || {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  function read(request) {
    const folder = String((request && request.dir) || '').trim();
    const base = {
      ok: false,
      folder,
      file: '',
      format: '',
      updatedAt: null,
      missing: false,
      error: '',
      hint: '',
      count: 0,
      entries: [],
      days: [],
      channels: [],
      todayCount: 0,
      firstAt: '',
      lastAt: '',
    };
    if (!folder) {
      return Object.assign(base, {
        missing: true,
        error: 'No folder is set for the YouTube export.',
        hint:
          'Google Takeout › YouTube and YouTube Music › history › watch-history.html (or .json). Extract the archive, then point this at the folder — the search looks a few folders deep, so the Takeout folder itself works.',
      });
    }
    const found = findExport(folder);
    if (!found) {
      const missing = !fs.existsSync(folder);
      log(`watched: no watch-history export in ${folder}`);
      return Object.assign(base, {
        missing,
        error: missing ? `${folder} does not exist.` : `No watch-history export in ${folder}.`,
        hint:
          'Google Takeout › YouTube and YouTube Music › history › watch-history.html (or .json). Extract the archive, then point this at the folder — the search looks a few folders deep.',
      });
    }
    let stat;
    try {
      stat = fs.statSync(found.file);
    } catch (error) {
      return Object.assign(base, { error: `Could not read the export: ${error.message}` });
    }
    if (stat.size > MAX_FILE_BYTES) {
      return Object.assign(base, {
        file: found.file,
        format: found.format,
        error: `The export is ${Math.round(stat.size / 1024 / 1024)} MB, larger than the ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB this page reads.`,
        hint: 'Trim the export in Takeout (a shorter date range) and read the folder again.',
      });
    }
    let text;
    try {
      text = fs.readFileSync(found.file, 'utf8');
    } catch (error) {
      return Object.assign(base, {
        file: found.file,
        format: found.format,
        error: `Could not read ${path.basename(found.file)}: ${error.message}`,
      });
    }
    const entries = found.format === 'json' ? parseWatchHistoryJson(text) : parseWatchHistoryHtml(text);
    const summary = summarise(entries);
    if (!summary.count) {
      return Object.assign(base, {
        ok: true,
        file: found.file,
        format: found.format,
        updatedAt: stat.mtime.toISOString(),
        error: 'The export was read but holds no watch entries.',
        hint: 'A watch-history export lists "Watched <title>". Check this is the YouTube history file, not the search or comment history.',
      });
    }
    log(`watched: ${summary.count} watch entries from ${found.file}`);
    return Object.assign(base, summary, {
      ok: true,
      file: found.file,
      format: found.format,
      updatedAt: stat.mtime.toISOString(),
    });
  }

  return { read, FILE_PATTERN, MAX_ENTRIES };
}

module.exports = {
  createWatched,
  findExport,
  parseWatchHistoryHtml,
  parseWatchHistoryJson,
  parseWhenText,
  summarise,
  localDay,
  stripTags,
  FILE_PATTERN,
};
