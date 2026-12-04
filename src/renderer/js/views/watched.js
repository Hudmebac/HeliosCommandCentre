/* Watched: what the YouTube account has actually played.
   Google Takeout exports the watch history as watch-history.html (or .json);
   this page reads that export from a folder the owner picks and shows titles,
   times and a daily count. It never writes to the export folder and never asks
   YouTube for anything. */
import { h, timeAgo, formatNumber } from '../util.js';
import { App } from '../state.js';
import { api } from '../api.js';
import { toast, field, textInput } from '../ui.js';

const REFRESH_MS = 60000;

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

export function render(host) {
  let stopped = false;
  let timer = null;
  let pending = 0;

  const folder = textInput((App.state.ui && App.state.ui.watchedDir) || '', {
    placeholder: 'C:\\Users\\you\\Downloads\\Takeout',
    'aria-label': 'YouTube export folder',
  });
  const status = h('div', { class: 'hint' }, 'Reading the YouTube export…');
  const readButton = h('button', { class: 'primary' }, 'Read export');
  const bodyHost = h('div', { class: 'stack' });

  async function saveFolder() {
    const text = folder.value.trim();
    try {
      App.state.ui = await api.ui.update({ watchedDir: text });
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function load() {
    const ticket = ++pending;
    readButton.disabled = true;
    status.textContent = 'Reading the YouTube export…';
    try {
      const [report, timeline, health] = await Promise.all([
        api.watched.history(folder.value.trim() || undefined),
        api.tv.timeline().catch(() => null),
        api.watched.health().catch(() => null),
      ]);
      if (stopped || ticket !== pending) return;
      draw(report, timeline, health);
      status.textContent = report.ok
        ? `${formatNumber(report.count, 0)} videos from ${report.file.split(/[\\/]/).pop()}${report.updatedAt ? ` · exported ${timeAgo(report.updatedAt)}` : ''}`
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
      if (!stopped) readButton.disabled = false;
    }
  }

  function draw(report, timeline, healthReport) {
    const spans = (timeline && timeline.spans) || [];
    if (!report || !report.ok || !report.count) {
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
            report && report.file ? h('div', { class: 'hint mono' }, report.file) : null
          )
        )
      );
      return;
    }

    const days = (report.days || []).filter((day) => day.date !== 'unknown');
    const recent = days.slice(0, 21).reverse();
    const peak = Math.max(1, ...recent.map((day) => day.count));
    const top = report.channels && report.channels[0];
    const chart =
      recent.length &&
      h(
        'div',
        { class: 'watched-days' },
        ...recent.map((day) =>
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

    const rows = (report.entries || []).slice(0, 60).map((entry) => {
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
          span
            ? h(
                'span',
                { class: `badge ${where === 'sky' ? 'online' : where === 'tv' ? 'unknown' : 'offline'}` },
                where === 'sky' ? 'Sky' : where === 'tv' ? 'Fire TV' : KIND_LABEL[where] || '—'
              )
            : h('span', { class: 'hint' }, 'not logged')
        )
      );
    });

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
              h('span', { class: `badge ${healthBadge}` }, health.level === 'ok' ? 'recording' : health.level === 'warn' ? 'check' : 'unknown'),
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
      chart
        ? h(
            'div',
            { class: 'panel' },
            h(
              'div',
              { class: 'panel-head' },
              h('h2', null, 'Videos per day'),
              h('span', { class: 'hint' }, `Last ${recent.length} day${recent.length === 1 ? '' : 's'} with activity · peak ${peak}`)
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
          h('h2', null, `Recent videos · ${report.count}`),
          h('span', { class: 'hint' }, 'Newest first, straight from the export')
        ),
        h(
          'div',
          { class: 'panel-body', style: { padding: '0' } },
          h(
            'table',
            { class: 'table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, 'When'),
                h('th', null, 'Video'),
                h('th', null, 'Channel'),
                h('th', null, 'Where')
              )
            ),
            h('tbody', null, ...rows)
          )
        )
      ),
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
                h(
                  'div',
                  { class: 'kv' },
                  h('span', null, channel.name),
                  h('span', null, String(channel.count))
                )
              )
            )
          )
        : null,
      h(
        'div',
        { class: 'hint' },
        'Titles come from the export, which never signs in to YouTube; the Where column and the TV use panel come from the Fire TV itself, so a video is marked Sky only when the set was on that input at that minute. The picture itself is never captured.'
      )
    );
  }

  readButton.addEventListener('click', () => load());
  folder.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    saveFolder().then(() => load());
  });
  folder.addEventListener('blur', () => {
    const saved = ((App.state.ui && App.state.ui.watchedDir) || '').trim();
    if (folder.value.trim() === saved) return;
    saveFolder().then(() => load());
  });

  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        null,
        h('h1', { class: 'page-title' }, 'Watched'),
        h('div', { class: 'page-sub' }, 'YouTube watch history from a Google Takeout export — titles, channels, times and a daily count')
      )
    ),
    h(
      'div',
      { class: 'panel' },
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'Export folder'),
        h('span', { class: 'hint' }, 'Read-only')
      ),
      h(
        'div',
        { class: 'panel-body stack' },
        h(
          'div',
          { class: 'field-grid' },
          field(
            'Folder holding watch-history.html or .json',
            folder,
            'Google Takeout › YouTube and YouTube Music › history. The search looks a few folders deep, so the extracted Takeout folder itself works.'
          )
        ),
        h(
          'div',
          { style: { display: 'flex', gap: '10px', 'align-items': 'center', 'flex-wrap': 'wrap' } },
          readButton,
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
