'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createWatched,
  findExport,
  parseWatchHistoryHtml,
  parseWatchHistoryJson,
  parseWhenText,
  localDay,
} = require('../src/main/watched');

const HTML = `<!doctype html><html><body>
<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">
  Watched <a href="https://www.youtube.com/watch?v=abc123DEF45">Making a redstone door</a><br>
  <a href="https://www.youtube.com/channel/UC123">Mumbo Jumbo</a><br>
  4 Dec 2026, 19:31:59 GMT<br>
</div>
<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">
  Watched <a href="https://www.youtube.com/watch?v=zzz999">Watched a video that has been removed</a><br>
  3 Dec 2026, 08:05:00 GMT<br>
</div>
<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">
  Searched for <a href="https://www.youtube.com/results?search_query=minecraft">minecraft</a><br>
  2 Dec 2026, 08:00:00 GMT<br>
</div>
</body></html>`;

const JSON_HISTORY = JSON.stringify([
  {
    header: 'YouTube',
    title: 'Watched A Short About Space',
    titleUrl: 'https://www.youtube.com/watch?v=space001',
    subtitles: [{ name: 'Kurzgesagt', url: 'https://www.youtube.com/channel/UCsXVk37bltHxD1rDPwtNM8Q' }],
    time: '2026-12-04T21:10:00.000Z',
    products: ['YouTube'],
  },
  {
    header: 'YouTube',
    title: 'Searched for minecraft',
    time: '2026-12-04T21:00:00.000Z',
    products: ['YouTube'],
  },
  {
    header: 'YouTube',
    title: 'Watched A Video On YouTube',
    titleUrl: 'https://www.youtube.com/watch?v=plain222',
    time: '2026-12-03T07:00:00.000Z',
    products: ['YouTube'],
  },
]);

function folder(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-watched-'));
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, 'utf8');
  }
  return root;
}

test('watched: the HTML export keeps watched videos and drops other activity', () => {
  const entries = parseWatchHistoryHtml(HTML);
  assert.equal(entries.length, 2, 'the search is not a watch');
  assert.equal(entries[0].title, 'Making a redstone door');
  assert.equal(entries[0].channel, 'Mumbo Jumbo');
  assert.equal(entries[0].videoId, 'abc123DEF45');
  assert.equal(entries[0].at, '2026-12-04T19:31:59.000Z');
  assert.equal(entries[1].removed, true);
  assert.equal(entries[1].channel, '');
});

test('watched: the JSON export strips the Watched prefix, keeps the channel and skips searches', () => {
  const entries = parseWatchHistoryJson(JSON_HISTORY);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].title, 'A Short About Space');
  assert.equal(entries[0].channel, 'Kurzgesagt');
  assert.equal(entries[0].at, '2026-12-04T21:10:00.000Z');
  assert.equal(entries[1].title, 'A Video');
  assert.equal(entries[1].channel, '');
});

test('watched: both Takeout date layouts are read as UTC', () => {
  assert.equal(parseWhenText('4 Dec 2026, 19:31:59 GMT'), '2026-12-04T19:31:59.000Z');
  assert.equal(parseWhenText('Dec 4, 2026, 7:31:59 PM GMT'), '2026-12-04T19:31:59.000Z');
  assert.equal(parseWhenText('1 Jan 2027, 07:05:09 BST'), '2027-01-01T06:05:09.000Z');
  assert.equal(parseWhenText('nonsense'), '');
});

test('watched: the export is found a few folders deep and the newest wins', () => {
  const root = folder({
    'Takeout/YouTube and YouTube Music/history/watch-history.html': HTML,
    'old/watch-history.json': '[]',
    'notes.txt': 'not an export',
  });
  const anHourAgo = Math.floor(Date.now() / 1000) - 3600;
  fs.utimesSync(path.join(root, 'old', 'watch-history.json'), anHourAgo, anHourAgo);
  const found = findExport(root);
  assert.ok(found);
  assert.match(found.file.replace(/\\/g, '/'), /Takeout\/YouTube and YouTube Music\/history\/watch-history\.html$/);
  assert.equal(found.format, 'html');
});

test('watched: a read reports titles, days and totals from the export', () => {
  const root = folder({ 'Takeout/YouTube and YouTube Music/history/watch-history.html': HTML });
  const report = createWatched({}).read({ dir: root });

  assert.equal(report.ok, true);
  assert.equal(report.count, 2);
  assert.equal(report.days.reduce((sum, day) => sum + day.count, 0), 2, 'every entry lands in exactly one day');
  assert.equal(report.entries[0].title, 'Making a redstone door');
  assert.equal(report.lastAt, '2026-12-04T19:31:59.000Z');
  assert.equal(report.format, 'html');
  assert.ok(report.updatedAt);
  assert.equal(localDay('2026-12-04T12:00:00.000Z').length, 10);
});

test('watched: an empty folder and an unextracted Takeout zip are explained, not crashed', () => {
  const empty = folder({});
  const emptyReport = createWatched({}).read({ dir: empty });
  assert.equal(emptyReport.ok, false);
  assert.equal(emptyReport.empty, true);
  assert.match(emptyReport.error, /no extracted watch export/);
  assert.match(emptyReport.hint, /empty/i);

  fs.writeFileSync(path.join(empty, 'takeout-20261204.zip'), 'not a real zip');
  const zipReport = createWatched({}).read({ dir: empty });
  assert.equal(zipReport.ok, false);
  assert.equal(zipReport.empty, false);
  assert.deepEqual(zipReport.archives, ['takeout-20261204.zip']);
  assert.match(zipReport.hint, /Extract All/);
});

test('watched: no folder, a missing folder and an empty export are explained, not crashed', () => {
  const unset = createWatched({}).read({});
  assert.equal(unset.ok, false);
  assert.equal(unset.missing, true);
  assert.match(unset.hint, /Takeout/);

  const absent = createWatched({}).read({ dir: path.join(os.tmpdir(), 'helios-watched-not-there') });
  assert.equal(absent.ok, false);
  assert.equal(absent.missing, true);
  assert.match(absent.error, /does not exist/);

  const empty = createWatched({}).read({ dir: folder({ 'watch-history.json': '[]' }) });
  assert.equal(empty.ok, true);
  assert.equal(empty.count, 0);
  assert.match(empty.error, /no watch entries/i);
});
