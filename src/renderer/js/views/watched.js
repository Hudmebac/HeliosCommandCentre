/* Watched: what the YouTube account has actually played.
   One setting: the watch-history file from Google Takeout (or the folder that
   holds it). Everything else on the page is the history itself — day by day,
   searchable. The file is only ever read. "Save a copy…" writes a JSON list
   and a browser-readable page into any folder chosen at that moment. */
import { h, timeAgo, formatNumber } from '../util.js';
import { App } from '../state.js';
import { api } from '../api.js';
import { toast, field, textInput } from '../ui.js';

export async function chooseHistoryFile() {
  let picked = null;
  try {
    picked = await api.watched.pickFile();
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  if (!picked || !picked.ok) return;
  try {
    App.state.ui = await api.ui.update({ watchedDir: picked.path });
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  document.querySelector('[data-nav="watched"]')?.click();
  toast(`Watch history: ${picked.path.split(/[\\/]/).pop()}`, 'ok');
}

const REFRESH_MS = 60000;
const PAGE = 120;

function tile(label, text, note) {
  return h(
    'div',
    { class: 'stat' },
    h('div', { class: 'stat-label' }, label),
    h('div', { class: 'stat-value' }, text),
    note ? h('div', { class: 'stat-note' }, note) : null
  );
}

function duration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return '<1 min';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${String(minutes % 60).padStart(2, '0')} m`;
}

function clock(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

const KIND_LABEL = { sky: 'Sky input', tv: 'Fire TV', off: 'TV off', unknown: 'no data' };

/* Which span was running at this instant, so a video can be placed on the TV
   rather than merely counted. */
function spanAt(spans, iso) {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    const span = spans[index];
    if (Date.parse(span.from) <= at && at < Date.parse(span.to)) return span;
  }
  return null;
}

function whenText(entry) {
  if (!entry || !entry.at) return (entry && entry.text) || 'unknown time';
  const date = new Date(entry.at);
  if (Number.isNaN(date.getTime())) return entry.text || '';
  return date.toLocaleString('en-GB', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/* The local day an entry belongs to, so the list and the history agree. */
function dayKey(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return 'unknown';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dayLabel(key) {
  if (key === 'unknown') return 'No date in the export';
  const [year, month, day] = key.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  const text = date.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
  const today = new Date();
  const startOf = (value) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const offset = Math.round((startOf(today) - startOf(date)) / 86400000);
  if (offset === 0) return `Today · ${text}`;
  if (offset === 1) return `Yesterday · ${text}`;
  return text;
}

export function render(host) {
  let stopped = false;
  let timer = null;
  let pending = 0;
  let query = '';
  let visible = PAGE;
  let lastReport = null;
  let spans = [];

  const location = textInput((App.state.ui && App.state.ui.watchedDir) || '', {
    placeholder: 'watch-history.html — or the folder that holds it',
    'aria-label': 'Watch history file or folder',
  });
  const browseButton = h('button', { class: 'primary' }, 'Choose file…');
  const folderButton = h('button', { class: 'ghost' }, 'Choose folder…');
  const reloadButton = h('button', { class: 'ghost' }, 'Reload');
  const saveCopyButton = h('button', { class: 'ghost', disabled: true }, 'Save a copy…');
  const status = h('div', { class: 'hint' }, 'No watch history file chosen yet.');
  const bodyHost = h('div', { class: 'stack' });

  const search = textInput('', {
    type: 'search',
    placeholder: 'Search titles and channels…',
    'aria-label': 'Search the watch list',
  });
  const listNote = h('span', { class: 'hint' });
  const listHost = h('div', { class: 'stack' });
  const moreButton = h('button', { class: 'ghost small' }, 'Show more');
  const searchPanel = h(
    'div',
    { class: 'panel' },
    h(
      'div',
      { class: 'panel-head' },
      h('h2', null, 'Watch list'),
      listNote
    ),
    h(
      'div',
      { class: 'panel-body stack' },
      h(
        'div',
        { class: 'watched-search' },
        search,
        moreButton
      ),
      listHost
    )
  );

  async function saveLocation() {
    try {
      App.state.ui = await api.ui.update({ watchedDir: location.value.trim() });
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function load() {
    const ticket = ++pending;
    reloadButton.disabled = true;
    if (!location.value.trim()) status.textContent = 'No watch history file chosen yet.';
    else status.textContent = 'Reading the watch history…';
    try {
      const [report, timeline, health] = await Promise.all([
        api.watched.history(location.value.trim() || undefined),
        api.tv.timeline().catch(() => null),
        api.watched.health().catch(() => null),
      ]);
      if (stopped || ticket !== pending) return;
      draw(report, timeline, health);
      status.textContent = report.ok
        ? `${formatNumber(report.count, 0)} videos · ${report.file.split(/[\\/]/).pop()}${report.updatedAt ? ` · file updated ${timeAgo(report.updatedAt)}` : ''}`
        : report.error;
    } catch (error) {
      if (stopped || ticket !== pending) return;
      status.textContent = error.message;
      bodyHost.replaceChildren(
        h(
          'div',
          { class: 'panel' },
          h(
            'div',
            { class: 'panel-body stack' },
            h('strong', null, 'The YouTube export could not be read'),
            h('div', { class: 'widget-error' }, error.message)
          )
        )
      );
    } finally {
      if (!stopped) reloadButton.disabled = false;
    }
  }

  function row(entry) {
    const span = spanAt(spans, entry.at);
    const where = span && !span.gap ? span.kind : 'unknown';
    return h(
      'tr',
      null,
      h('td', { class: 'mono' }, whenText(entry)),
      h(
        'td',
        null,
        entry.url
          ? h(
              'button',
              {
                class: 'watch-link',
                title: 'Open on YouTube',
                onclick: () => {
                  api.openExternal(entry.url).catch((error) => toast(error.message, 'error'));
                },
              },
              entry.title
            )
          : h('span', null, entry.title),
        entry.removed ? h('div', { class: 'hint' }, 'no longer available') : null
      ),
      h('td', null, entry.channel || '—'),
      h(
        'td',
        null,
        span && where !== 'off'
          ? h(
              'button',
              {
                class: `badge link ${where === 'sky' ? 'online' : 'unknown'}`,
                title: where === 'sky' ? 'Open the Sky input on its dashboard' : 'Open the TV on its dashboard',
                onclick: () =>
                  document.dispatchEvent(new CustomEvent('helios:open-device', { detail: { kind: where } })),
              },
              where === 'sky' ? 'Sky' : 'Fire TV',
              h('span', { 'aria-hidden': 'true' }, ' ↗')
            )
          : span
            ? h('span', { class: `badge ${where === 'off' ? 'offline' : 'unknown'}` }, KIND_LABEL[where] || '—')
            : h('span', { class: 'hint' }, 'not logged')
      )
    );
  }

  /* Draw the whole list, newest first, grouped by day; the search and the
     Show more button only change how much of it is shown. */
  function drawList() {
    const report = lastReport;
    if (!report || !report.ok || !report.count) return;
    const all = report.entries || [];
    const needle = query.trim().toLowerCase();
    const filtered = needle
      ? all.filter(
          (entry) =>
            String(entry.title || '').toLowerCase().includes(needle) ||
            String(entry.channel || '').toLowerCase().includes(needle)
        )
      : all;
    const shown = filtered.slice(0, visible);
    listNote.textContent = `${formatNumber(shown.length, 0)} of ${formatNumber(filtered.length, 0)}${
      filtered.length === all.length ? '' : ` · ${formatNumber(all.length, 0)} in the export`
    }`;
    const groups = new Map();
    for (const entry of shown) {
      const key = dayKey(entry.at);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }
    const body = [];
    for (const [key, entries] of groups) {
      body.push(
        h(
          'tr',
          { class: 'watched-day-row' },
          h('th', { colspan: '4' }, `${dayLabel(key)} · ${entries.length} video${entries.length === 1 ? '' : 's'}`)
        )
      );
      for (const entry of entries) body.push(row(entry));
    }
    listHost.replaceChildren(
      ...(shown.length
        ? [
            h(
              'table',
              { class: 'table' },
              h(
                'thead',
                null,
                h('tr', null, h('th', null, 'When'), h('th', null, 'Video'), h('th', null, 'Channel'), h('th', null, 'Where'))
              ),
              h('tbody', null, ...body)
            ),
          ]
        : [
            h(
              'div',
              { class: 'hint' },
              needle ? 'Nothing in the export matches that search.' : 'The export has no watch entries.'
            ),
          ])
    );
    moreButton.hidden = filtered.length <= visible;
  }

  function draw(report, timeline, healthReport) {
    lastReport = report;
    spans = (timeline && timeline.spans) || [];
    saveCopyButton.disabled = !report || !report.ok || !report.count;
    if (!report || !report.ok || !report.count) {
      const downloadButton = h('button', { class: 'primary' }, 'Open Google Takeout');
      downloadButton.addEventListener('click', () => {
        api.openExternal('https://takeout.google.com/').catch((error) => toast(error.message, 'error'));
      });
      bodyHost.replaceChildren(
        h(
          'div',
          { class: 'panel' },
          h(
            'div',
            { class: 'panel-body stack' },
            h('div', { class: 'section-title' }, 'No watch history yet'),
            h('div', { class: 'hint' }, (report && report.error) || 'The export has no watch entries.'),
            report && report.hint ? h('div', { class: 'hint' }, report.hint) : null,
            report && report.file ? h('div', { class: 'hint mono' }, report.file) : null,
            h(
              'div',
              { class: 'hint' },
              'Helios cannot create this file: Google only hands the watch history over as a Takeout download. Nothing on this PC can write it into a folder, so an empty folder is expected until you download one.'
            ),
            h(
              'div',
              { style: { display: 'flex', gap: '10px', 'align-items': 'center', 'flex-wrap': 'wrap' } },
              downloadButton
            )
          )
        )
      );
      return;
    }

    visible = PAGE;
    query = search.value || '';
    saveCopyButton.disabled = false;
    drawList();

    const days = (report.days || []).filter((day) => day.date !== 'unknown');
    const peak = Math.max(1, ...days.map((day) => day.count));
    const top = report.channels && report.channels[0];
    const chart =
      days.length &&
      h(
        'div',
        { class: 'watched-days' },
        ...days.slice().reverse().map((day) =>
          h(
            'div',
            { class: 'watched-day', title: `${day.date} · ${day.count} video${day.count === 1 ? '' : 's'}` },
            h(
              'div',
              { class: 'watched-bar-wrap' },
              h('div', {
                class: 'watched-bar',
                style: { height: `${Math.max(3, Math.round((day.count / peak) * 100))}%` },
              })
            ),
            h('div', { class: 'watched-day-count' }, String(day.count)),
            h('div', { class: 'watched-day-label' }, day.date.slice(5))
          )
        )
      );

    const health = healthReport && healthReport.headline ? healthReport : null;
    const healthBadge = health && health.level === 'ok' ? 'online' : health && health.level === 'warn' ? 'unknown' : 'offline';
    const banner = health
      ? h(
          'div',
          { class: `panel watched-health ${health.level || 'unknown'}` },
          h(
            'div',
            { class: 'panel-body stack', style: { gap: '4px' } },
            h(
              'div',
              { class: 'watched-health-head' },
              h(
                'span',
                { class: `badge ${healthBadge}` },
                health.level === 'ok' ? 'recording' : health.level === 'warn' ? 'check' : 'unknown'
              ),
              h('strong', null, health.headline)
            ),
            h('div', { class: 'hint' }, health.detail)
          )
        )
      : null;

    bodyHost.replaceChildren(
      ...(banner ? [banner] : []),
      h(
        'div',
        { class: 'stats' },
        tile('Videos', formatNumber(report.count, 0), `${days.length} day${days.length === 1 ? '' : 's'} with a watch`),
        tile('Today', formatNumber(report.todayCount, 0), 'since midnight, local time'),
        tile(
          'On Sky today',
          duration(timeline && timeline.today ? timeline.today.skyMs : 0),
          timeline && timeline.today && timeline.today.tvMs ? `Fire TV ${duration(timeline.today.tvMs)}` : 'from the TV log'
        ),
        tile(
          'Last watched',
          report.lastAt ? timeAgo(report.lastAt) : '—',
          report.lastAt ? whenText({ at: report.lastAt }) : 'no dated watch'
        ),
        tile('Top channel', top ? top.name : '—', top ? `${top.count} videos` : 'no channel names in the export')
      ),
      searchPanel,
      chart
        ? h(
            'div',
            { class: 'panel' },
            h(
              'div',
              { class: 'panel-head' },
              h('h2', null, 'History · videos per day'),
              h(
                'span',
                { class: 'hint' },
                `Every day with activity · ${days.length} day${days.length === 1 ? '' : 's'} · peak ${peak}`
              )
            ),
            h('div', { class: 'panel-body stack' }, chart)
          )
        : null,
      h(
        'div',
        { class: 'panel' },
        h(
          'div',
          { class: 'panel-head' },
          h('h2', null, 'TV use'),
          h('span', { class: 'hint' }, 'Sky input, Fire TV and off spans · sampled every 30 s')
        ),
        h(
          'div',
          { class: 'panel-body stack' },
          !timeline
            ? h('div', { class: 'hint' }, 'The TV timeline could not be read.')
            : timeline.ok === false
              ? h('div', { class: 'hint' }, timeline.error || 'The TV timeline could not be read.')
              : timeline.missing
                ? h('div', { class: 'hint' }, timeline.hint || 'Helios has not logged the TV yet.')
                : h(
                    'div',
                    { class: 'stack', style: { gap: '3px' } },
                    ...spans.slice(-30).reverse().map((span) =>
                      h(
                        'div',
                        { class: 'kv' },
                        h(
                          'span',
                          { class: 'mono' },
                          `${span.from.slice(5, 10)} ${clock(span.from)} → ${clock(span.to)}`
                        ),
                        h(
                          'span',
                          null,
                          `${KIND_LABEL[span.kind] || span.kind} · ${duration(Date.parse(span.to) - Date.parse(span.from))}`
                        )
                      )
                    )
                  ),
          timeline && timeline.current
            ? h(
                'div',
                { class: 'hint' },
                `Now: ${KIND_LABEL[timeline.current.kind] || timeline.current.kind}` +
                  (timeline.current.olderThanSec > 90 ? ' · the last sample is older than one interval' : '')
              )
            : null
        )
      ),
      report.channels && report.channels.length > 1
        ? h(
            'div',
            { class: 'panel' },
            h(
              'div',
              { class: 'panel-head' },
              h('h2', null, 'Channels'),
              h('span', { class: 'hint' }, 'By videos watched')
            ),
            h(
              'div',
              { class: 'panel-body stack' },
              ...report.channels.map((channel) =>
                h('div', { class: 'kv' }, h('span', null, channel.name), h('span', null, String(channel.count)))
              )
            )
          )
        : null,
      h(
        'div',
        { class: 'hint' },
        'Titles come from the export, which never signs in to YouTube; the Where column and the TV use panel come from the Fire TV itself, so a video is marked Sky only when the set was on that input at that minute. A Sky or Fire TV badge opens that device on its dashboard. The picture itself is never captured.'
      )
    );
  }

  search.addEventListener('input', () => {
    query = search.value;
    visible = PAGE;
    drawList();
  });
  moreButton.addEventListener('click', () => {
    visible += PAGE;
    drawList();
  });
  async function applyPicked(picked) {
    if (!picked || !picked.ok) return;
    location.value = picked.path || picked.dir || '';
    await saveLocation();
    load();
  }

  browseButton.addEventListener('click', async () => {
    try {
      await applyPicked(await api.watched.pickFile());
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  folderButton.addEventListener('click', async () => {
    try {
      await applyPicked(await api.watched.choose());
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  reloadButton.addEventListener('click', () => load());
  saveCopyButton.addEventListener('click', async () => {
    try {
      const picked = await api.watched.choose();
      if (!picked || !picked.ok) return;
      saveCopyButton.disabled = true;
      const result = await api.watched.publish({ dir: picked.dir, source: location.value.trim() });
      if (!result.ok) {
        toast(result.error || 'The copy could not be written', 'error');
        return;
      }
      toast(`Saved ${formatNumber(result.count, 0)} videos to ${result.dir}`, 'ok');
      status.textContent = `Copy saved to ${result.dir} · watched-list.json and watched-list.html`;
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      saveCopyButton.disabled = !(lastReport && lastReport.ok);
    }
  });
  location.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    saveLocation().then(() => load());
  });
  location.addEventListener('blur', () => {
    const saved = ((App.state.ui && App.state.ui.watchedDir) || '').trim();
    if (location.value.trim() === saved) return;
    saveLocation().then(() => load());
  });

  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        null,
        h('h1', { class: 'page-title' }, 'Watched'),
        h(
          'div',
          { class: 'page-sub' },
          'When it played, what it played and which channel — read from your Google Takeout watch history'
        )
      )
    ),
    h(
      'div',
      { class: 'panel' },
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'Watch history file'),
        h('span', { class: 'hint' }, 'Read-only')
      ),
      h(
        'div',
        { class: 'panel-body stack' },
        h(
          'div',
          { class: 'field-grid' },
          field(
            'Google Takeout watch history',
            location,
            'In Takeout tick YouTube and YouTube Music, export, then extract the archive. Choose watch-history.html (or .json) here — or choose the folder that holds it.'
          )
        ),
        h(
          'div',
          { style: { display: 'flex', gap: '10px', 'align-items': 'center', 'flex-wrap': 'wrap' } },
          browseButton,
          folderButton,
          reloadButton,
          saveCopyButton,
          status
        )
      )
    ),
    bodyHost
  );

  load();
  timer = setInterval(() => {
    if (!stopped) load();
  }, REFRESH_MS);
  return () => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  };
}
