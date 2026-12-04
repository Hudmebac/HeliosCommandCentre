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
const os = require('node:os');
const path = require('node:path');

const FILE_PATTERN = /^watch-history.*\.(html|json)$/i;
const MAX_FILE_BYTES = 150 * 1024 * 1024;
const MAX_DEPTH = 6;
const MAX_ENTRIES = 20000;
const DAYS_LIMIT = 60;
const SEARCH_DEPTH = 4;
const SEARCH_MS = 6000;
const SEARCH_LIMIT = 50;
const SKIP_DIRS = /^(\.|\$recycle|system volume|appdata$|node_modules$|windows$|program files|programdata|onedrivetemp)/i;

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
    const title = stripTags(anchors.length ? anchors[0][2] : parts[0]).replace(/^Watched\s+/i, '');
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
    entries: sorted,
    days,
    channels,
    todayCount: today ? today.count : 0,
    firstAt: sorted.length ? sorted[sorted.length - 1].at : '',
    lastAt: sorted.length ? sorted[0].at : '',
  };
}

/* Is there a watch export in this folder or a few below it? */
function hasExport(dir, depth) {
  if (depth > 3) return false;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile() && FILE_PATTERN.test(entry.name)) return true;
    if (entry.isDirectory() && !/^\./.test(entry.name) && hasExport(path.join(dir, entry.name), depth + 1)) return true;
  }
  return false;
}

/* Search folders for a watch export instead of typing a path: the owner's home
   folder is walked a few levels deep, folders that hold watch-history.html or
   .json are listed, and a typed query narrows the list. Bounded in time so a
   huge or cloud-synced folder cannot hang the call. */
function searchFolders(request) {
  const opts = request || {};
  const home = os.homedir();
  const around = String(opts.around || '').trim();
  const explicit = String(opts.root || '').trim();
  const query = String(opts.query || '').trim().toLowerCase();
  const limit = Math.min(100, Math.max(5, Number(opts.limit) || SEARCH_LIMIT));
  const deadline = Date.now() + SEARCH_MS;
  const folders = [];
  const archives = [];
  let scanned = 0;
  let stopped = false;

  /* Where to look: the folder being searched, otherwise the export folder the
     owner has set, its drive (F:\ when the export is F:\Watched List) and the
     home folder. A search of the home folder alone misses a folder on another
     drive, which is exactly where the export usually is. */
  const roots = [];
  const addRoot = (value) => {
    const text = String(value || '').trim();
    if (!text) return;
    let resolved;
    try {
      resolved = path.resolve(text);
    } catch {
      return;
    }
    if (!fs.existsSync(resolved) || roots.includes(resolved)) return;
    roots.push(resolved);
  };
  if (explicit) {
    addRoot(explicit);
  } else {
    addRoot(around);
    if (around) addRoot(path.parse(path.resolve(around)).root);
    addRoot(home);
  }
  if (!roots.length) addRoot(home);

  const match = (dir, name) =>
    !query || name.toLowerCase().includes(query) || dir.toLowerCase().includes(query);

  const walk = (dir, depth) => {
    if (depth > SEARCH_DEPTH || folders.length >= limit || stopped) return;
    if (Date.now() > deadline) {
      stopped = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (folders.length >= limit || stopped) return;
      const full = path.join(dir, entry.name);
      if (entry.isFile()) {
        /* A Takeout archive that was never extracted is worth saying out loud. */
        if (/\.zip$/i.test(entry.name) && (archives.length < 20)) archives.push({ path: full, name: entry.name });
        continue;
      }
      if (!entry.isDirectory() || SKIP_DIRS.test(entry.name)) continue;
      scanned += 1;
      if (!hasExport(full, 0)) {
        walk(full, depth + 1);
        continue;
      }
      if (!match(full, entry.name)) continue;
      let modifiedAt = null;
      try {
        modifiedAt = fs.statSync(full).mtime.toISOString();
      } catch {
        /* a folder that cannot be stat'ed is still a result */
      }
      folders.push({ path: full, name: entry.name, parent: path.basename(dir) || dir, modifiedAt });
    }
  };

  for (const root of roots) {
    if (stopped) break;
    walk(root, 0);
  }
  return {
    ok: true,
    root: roots[0] || home,
    roots,
    query,
    folders,
    archives,
    count: folders.length,
    scanned,
    truncated: folders.length >= limit || stopped,
  };
}

function escapeHtml(text) {
  return String(text === undefined || text === null ? '' : text).replace(/[&<>"']/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;'
  );
}

function publishHtml(list) {
  const rows = list.entries
    .map(
      (entry) =>
        `<tr><td class="when">${escapeHtml(entry.when)}</td><td>${escapeHtml(entry.title)}</td>` +
        `<td>${escapeHtml(entry.channel)}</td><td>${escapeHtml(entry.day)}</td></tr>`
    )
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Helios watch list</title>
<style>
body { font-family: 'Segoe UI', system-ui, sans-serif; margin: 24px; color: #1c2430; background: #f6f8fb; }
h1 { font-size: 22px; margin: 0 0 4px; }
p.hint { color: #5a6675; margin: 0 0 18px; }
table { border-collapse: collapse; width: 100%; font-size: 13px; background: #fff; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e6ebf2; vertical-align: top; }
th { background: #eef3f9; }
td.when { white-space: nowrap; color: #4a5563; }
</style>
</head>
<body>
<h1>Helios watch list</h1>
<p class="hint">${escapeHtml(list.count)} videos over ${escapeHtml(list.days.length)} days · generated ${escapeHtml(list.generatedAt)} from ${escapeHtml(list.source)}</p>
<table>
<thead><tr><th>When</th><th>Video</th><th>Channel</th><th>Day</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
</body>
</html>
`;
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
    base.empty = false;
    base.archives = [];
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
      let entries = [];
      try {
        entries = fs.readdirSync(folder, { withFileTypes: true });
      } catch {
        /* a folder that cannot be listed is reported below */
      }
      const archives = entries
        .filter((entry) => entry.isFile() && /\.zip$/i.test(entry.name))
        .map((entry) => entry.name);
      const empty = !missing && entries.length === 0;
      log(`watched: no watch-history export in ${folder}`);
      const hint = missing
        ? 'Google Takeout › YouTube and YouTube Music › history › watch-history.html (or .json). Extract the archive, then point this at the folder — the search looks a few folders deep.'
        : archives.length
          ? `There is an archive here (${archives.slice(0, 3).join(', ')}) but it is not extracted. Right-click it › Extract All, then read this folder again — or extract it elsewhere and use Find folder.`
          : empty
            ? 'This folder is empty. Extract the Takeout archive into it, or use Select folder or Find folder to point at the folder the export was extracted to.'
            : 'This folder holds no watch-history.html or .json and no Takeout archive. Use Find folder to search for the extracted export.';
      return Object.assign(base, {
        missing,
        empty,
        archives,
        error: missing
          ? `${folder} does not exist.`
          : `${folder} has no extracted watch export${archives.length ? ' yet' : ''}.`,
        hint,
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

  /* Write the whole list and a readable history page into a folder the owner
     picked. The export folder is only ever read; the two files are read back
     after writing so a publish that failed is reported, not assumed. */
  function publish(request) {
    const opts = request || {};
    const dir = String(opts.dir || '').trim();
    const base = {
      ok: false,
      dir,
      error: '',
      hint: '',
      count: 0,
      days: 0,
      files: {},
      verified: false,
      at: new Date().toISOString(),
    };
    if (!dir) {
      return Object.assign(base, {
        error: 'No publish folder is set.',
        hint: 'Choose a folder, or pick one with the button.',
      });
    }
    let stat = null;
    try {
      stat = fs.statSync(dir);
    } catch {
      stat = null;
    }
    if (!stat) {
      /* Publishing to a folder that does not exist yet is a request to make it. */
      try {
        fs.mkdirSync(dir, { recursive: true });
        stat = fs.statSync(dir);
      } catch (error) {
        return Object.assign(base, { error: `Could not create ${dir}: ${error.message}` });
      }
    }
    if (!stat.isDirectory()) return Object.assign(base, { error: `${dir} is not a folder.` });
    const report = read({ dir: opts.source });
    if (!report.ok) {
      return Object.assign(base, { error: report.error || 'There is no watch export to publish.', hint: report.hint || '' });
    }
    const entries = report.entries.map((entry) => ({
      title: entry.title,
      channel: entry.channel,
      at: entry.at,
      url: entry.url,
      videoId: entry.videoId,
      removed: entry.removed,
      when: entry.at ? new Date(entry.at).toLocaleString('en-GB') : entry.text,
      day: localDay(entry.at) || 'unknown',
    }));
    const list = {
      generatedAt: base.at,
      source: report.file,
      format: report.format,
      count: entries.length,
      days: report.days,
      channels: report.channels,
      entries,
    };
    const jsonFile = path.join(dir, 'watched-list.json');
    const htmlFile = path.join(dir, 'watched-list.html');
    try {
      fs.writeFileSync(jsonFile, JSON.stringify(list, null, 2), 'utf8');
      fs.writeFileSync(htmlFile, publishHtml(list), 'utf8');
    } catch (error) {
      return Object.assign(base, { error: `Could not write into ${dir}: ${error.message}` });
    }
    /* Read both files back: a write that cannot be read back is reported. */
    let verified = false;
    try {
      const written = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
      const page = fs.readFileSync(htmlFile, 'utf8');
      verified =
        written.count === entries.length &&
        entries.length > 0 &&
        page.includes('Helios watch list') &&
        page.includes(escapeHtml(entries[0].title));
    } catch (error) {
      return Object.assign(base, { error: `Wrote the files but could not read them back: ${error.message}` });
    }
    log(`watched: published ${entries.length} entries to ${dir}`);
    return Object.assign(base, {
      ok: verified,
      count: entries.length,
      days: report.days.length,
      files: { json: jsonFile, html: htmlFile },
      verified,
      error: verified ? '' : 'The files were written but did not read back as expected.',
    });
  }

  return { read, publish, searchFolders, FILE_PATTERN, MAX_ENTRIES };
}

module.exports = {
  createWatched,
  findExport,
  hasExport,
  searchFolders,
  publishHtml,
  escapeHtml,
  parseWatchHistoryHtml,
  parseWatchHistoryJson,
  parseWhenText,
  summarise,
  localDay,
  stripTags,
  FILE_PATTERN,
};
