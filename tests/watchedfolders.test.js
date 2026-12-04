'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWatched, searchFolders, escapeHtml, publishHtml } = require('../src/main/watched');

const HTML = [
  '<html><body>',
  '<div class="content-cell mdl-cell mdl-cell--6-col">',
  '<a href="https://www.youtube.com/watch?v=abc123DEF45">Watched Making a redstone door</a><br>',
  'Mumbo Jumbo<br>4 Dec 2026, 19:31:59 GMT<br></div>',
  '</body></html>',
].join('\n');

function tempFolder(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-folders-'));
  for (const [name, contents] of Object.entries(files || {})) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, 'utf8');
  }
  return root;
}

test('watched folders: the export is found a few folders deep and narrowed by a search', () => {
  const root = tempFolder({
    'Takeout/YouTube and YouTube Music/history/watch-history.html': HTML,
    'pictures': '',
    'archive/notes.txt': 'not an export',
  });
  const found = searchFolders({ root });
  assert.equal(found.ok, true);
  assert.equal(found.count, 1, 'the picture folder does not hold an export');
  assert.match(found.folders[0].path.replace(/\\/g, '/'), /Takeout$/);

  const narrowed = searchFolders({ root, query: 'takeout' });
  assert.equal(narrowed.count, 1);

  const missed = searchFolders({ root, query: 'wedding' });
  assert.equal(missed.count, 0);
});

test('watched folders: with no root the search covers the export folder and its drive', () => {
  const root = tempFolder({ 'Takeout/history/watch-history.html': HTML });
  const found = searchFolders({ around: root });
  assert.equal(found.count, 1);
  assert.ok(found.roots.includes(root), 'the folder being managed is searched');
  assert.ok(found.roots.length >= 1);
});

test('watched folders: a publish writes both files, day by day, and reads them back', () => {
  const source = tempFolder({ 'Takeout/history/watch-history.html': HTML });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-publish-'));
  const result = createWatched({}).publish({ source, dir: out });

  assert.equal(result.ok, true);
  assert.equal(result.verified, true, 'the files were read back');
  assert.equal(result.count, 1);
  assert.ok(fs.existsSync(path.join(out, 'watched-list.json')));
  assert.ok(fs.existsSync(path.join(out, 'watched-list.html')));

  const list = JSON.parse(fs.readFileSync(path.join(out, 'watched-list.json'), 'utf8'));
  assert.equal(list.count, 1);
  assert.equal(list.entries[0].title, 'Making a redstone door');
  assert.equal(list.entries[0].channel, 'Mumbo Jumbo');
  assert.equal(list.entries[0].day, '2026-12-04');

  const page = fs.readFileSync(path.join(out, 'watched-list.html'), 'utf8');
  assert.match(page, /Helios watch list/);
  assert.match(page, /Making a redstone door/);

  assert.ok(fs.existsSync(path.join(source, 'Takeout', 'history', 'watch-history.html')), 'the export folder is untouched');
  assert.equal(fs.readdirSync(path.join(source, 'Takeout', 'history')).length, 1, 'nothing is written beside the export');
});

test('watched folders: a publish with no export, no folder or a bad answer is explained', () => {
  const empty = tempFolder({});
  const emptyRead = createWatched({}).publish({ source: empty, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'helios-out-')) });
  assert.equal(emptyRead.ok, false);
  assert.match(emptyRead.error, /no extracted watch export|not found|No watch export/i);

  /* Publishing into a folder that does not exist yet creates it. */
  const missing = path.join(os.tmpdir(), `helios-missing-out-${Date.now()}`);
  const created = createWatched({}).publish({ source: tempFolder({ 'watch-history.html': HTML }), dir: missing });
  assert.equal(created.ok, true);
  assert.equal(created.verified, true);
  assert.ok(fs.existsSync(path.join(missing, 'watched-list.json')));
  fs.rmSync(missing, { recursive: true, force: true });
});

test('watched folders: a page escapes titles so the export cannot inject markup', () => {
  assert.equal(escapeHtml('<b>"x" & y</b>'), '&lt;b&gt;&quot;x&quot; &amp; y&lt;/b&gt;');
  const page = publishHtml({
    count: 1,
    generatedAt: '2026-12-04T20:00:00.000Z',
    source: 'C:\\Takeout\\watch-history.html',
    days: [{ date: '2026-12-04', count: 1 }],
    entries: [{ title: '<script>alert(1)</script>', channel: '', when: '', day: '2026-12-04' }],
  });
  assert.ok(!page.includes('<script>alert(1)</script>'), 'the title is escaped');
  assert.match(page, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});
