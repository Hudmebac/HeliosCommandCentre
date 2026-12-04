/* Wi-Fi: the Home Wifi log as a dashboard.
   log-wifi.sh records link state, throughput per stream and latency into
   wifi-history.csv; this view reads that file through the main process. It never
   runs the speed test itself and never rewrites the log. */
import { h, timeAgo, formatNumber } from '../util.js';
import { App } from '../state.js';
import { api } from '../api.js';
import { toast, field, textInput } from '../ui.js';
import { timeChart } from '../charts.js';

const REFRESH_MS = 30000;

function figure(value, digits) {
  return value === null || value === undefined ? '—' : formatNumber(value, digits);
}

function delta(latest, previous, unit) {
  if (latest === null || latest === undefined || previous === null || previous === undefined) return '';
  const amount = latest - previous;
  if (!amount) return 'no change';
  return `${amount > 0 ? '+' : '−'}${formatNumber(Math.abs(amount), 1)} ${unit}`;
}

function tile(label, text, note) {
  return h(
    'div',
    { class: 'stat' },
    h('div', { class: 'stat-label' }, label),
    h('div', { class: 'stat-value' }, text),
    note ? h('div', { class: 'stat-note' }, note) : null
  );
}

export function render(host) {
  let stopped = false;
  let timer = null;
  let pending = 0;

  const folder = textInput((App.state.ui && App.state.ui.wifiDir) || '', {
    placeholder: 'F:\\Home Wifi',
    'aria-label': 'Wi-Fi log folder',
  });
  const status = h('div', { class: 'hint' }, 'Reading the Wi-Fi log…');
  const readButton = h('button', { class: 'primary' }, 'Read again');
  const bodyHost = h('div', { class: 'stack' });

  async function saveFolder() {
    const text = folder.value.trim();
    try {
      App.state.ui = await api.ui.update({ wifiDir: text });
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function load() {
    const ticket = ++pending;
    readButton.disabled = true;
    status.textContent = 'Reading the Wi-Fi log…';
    try {
      const history = await api.wifi.history(folder.value.trim() || undefined);
      if (stopped || ticket !== pending) return;
      draw(history);
      status.textContent = history.ok
        ? `${history.rows.length} run${history.rows.length === 1 ? '' : 's'} in ${history.folder}${history.updatedAt ? ` · written ${timeAgo(history.updatedAt)}` : ''}`
        : history.error;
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
            h('strong', null, 'The Wi-Fi log could not be read'),
            h('div', { class: 'widget-error' }, error.message)
          )
        )
      );
    } finally {
      if (!stopped) readButton.disabled = false;
    }
  }

  function draw(history) {
    if (!history || !history.ok || !history.latest) {
      bodyHost.replaceChildren(
        h(
          'div',
          { class: 'panel' },
          h(
            'div',
            { class: 'panel-body stack' },
            h('div', { class: 'section-title' }, 'No Wi-Fi runs yet'),
            h('div', { class: 'hint' }, (history && history.error) || 'The log has no rows.'),
            history && history.hint ? h('div', { class: 'hint' }, history.hint) : null,
            history && history.file ? h('div', { class: 'hint mono' }, history.file) : null,
            h(
              'div',
              { class: 'hint' },
              'Each run appends one row — link state, 1/4/8-stream throughput and latency — and nothing is overwritten.'
            )
          )
        )
      );
      return;
    }

    const latest = history.latest;
    const previous = history.previous;
    const averages = history.averages || {};
    const runs = (history.series || []).filter((row) => row && row.at);
    const bestT4 = history.best && history.best.t4;
    const bestT4Value = bestT4 ? bestT4.value : null;

    const throughputChart = timeChart(runs, {
      series: [
        { key: 't8', label: '8 streams', color: '#e8b35b' },
        { key: 't4', label: '4 streams', color: '#4f9cff' },
        { key: 't1', label: '1 stream', color: '#7f8ea3' },
      ],
      unit: 'Mbps',
      label: 'Throughput per run',
    });
    const latencyChart = timeChart(runs, {
      series: [
        { key: 'pingNetMs', label: 'Internet', color: '#e8b35b' },
        { key: 'pingHubMs', label: 'Hub', color: '#4f9cff' },
      ],
      unit: 'ms',
      label: 'Latency per run',
    });
    const phyChart = timeChart(runs, {
      series: [{ key: 'phyMbps', label: 'PHY rate', color: '#4f9cff' }],
      unit: 'Mbps',
      label: 'PHY rate per run',
    });
    const signalChart = timeChart(runs, {
      series: [{ key: 'signal', label: 'Signal', color: '#7fd8a5', scale: 100 }],
      unit: '%',
      label: 'Signal per run',
    });
    const newestAt = runs.length ? runs[runs.length - 1].at : '';

    const stats = h(
      'div',
      { class: 'stats' },
      tile(
        'Link',
        latest.channel === null ? latest.band || '—' : `ch ${latest.channel}`,
        [latest.ssid, latest.phase || latest.time].filter(Boolean).join(' · ')
      ),
      tile(
        'PHY rate',
        latest.phyMbps === null ? '—' : `${formatNumber(latest.phyMbps, 0)} Mbps`,
        latest.rssiDbm === null ? 'RSSI unknown' : `RSSI ${latest.rssiDbm} dBm`
      ),
      tile(
        'Signal',
        latest.signal === null ? '—' : `${Math.round(latest.signal * 100)} %`,
        'reported by the driver'
      ),
      tile('1 stream', figure(latest.t1, 1), delta(latest.t1, previous && previous.t1, 'Mbps')),
      tile('4 streams', figure(latest.t4, 1), delta(latest.t4, previous && previous.t4, 'Mbps')),
      tile('8 streams', figure(latest.t8, 1), delta(latest.t8, previous && previous.t8, 'Mbps')),
      tile(
        'Hub latency',
        latest.pingHubMs === null ? '—' : `${formatNumber(latest.pingHubMs, 0)} ms`,
        `internet ${latest.pingNetMs === null ? '—' : `${formatNumber(latest.pingNetMs, 0)} ms`}`
      ),
      tile(
        'Runs',
        String(history.rows.length),
        history.updatedAt ? `log written ${timeAgo(history.updatedAt)}` : 'in the log'
      )
    );

    const trendNote = bestT4
      ? `average ${figure(averages.t4, 1)} Mbps · best ${formatNumber(bestT4.value, 1)} Mbps${bestT4.phase ? ` (${bestT4.phase})` : ''}`
      : `average ${figure(averages.t4, 1)} Mbps`;

    const rows = history.rows
      .slice()
      .reverse()
      .slice(0, 40)
      .map((row) =>
        h(
          'tr',
          null,
          h(
            'td',
            { class: 'mono' },
            h('div', null, `${row.date} ${row.time}`),
            h('div', { class: 'hint' }, row.phase || 'Logger')
          ),
          h(
            'td',
            null,
            [row.band, row.channel === null ? '' : `ch ${row.channel}`].filter(Boolean).join(' · ') || '—'
          ),
          h('td', { class: 'mono' }, row.phyMbps === null ? '—' : formatNumber(row.phyMbps, 0)),
          h('td', { class: 'mono' }, row.rssiDbm === null ? '—' : `${row.rssiDbm} dBm`),
          h('td', { class: 'mono' }, figure(row.t1, 1)),
          h(
            'td',
            {
              class: 'mono',
              title:
                row.t4 === null || !bestT4Value
                  ? 'no 4-stream figure'
                  : `${figure(row.t4, 1)} Mbps · ${Math.round((row.t4 / bestT4Value) * 100)}% of the best run`,
            },
            figure(row.t4, 1),
            row.t4 !== null && bestT4Value
              ? h('div', {
                  class: 'wifi-bar',
                  style: { width: `${Math.max(2, Math.min(100, Math.round((row.t4 / bestT4Value) * 100)))}%` },
                })
              : null
          ),
          h('td', { class: 'mono' }, figure(row.t8, 1)),
          h('td', { class: 'mono' }, row.pingHubMs === null ? '—' : formatNumber(row.pingHubMs, 0)),
          h('td', { class: 'mono' }, row.pingNetMs === null ? '—' : formatNumber(row.pingNetMs, 0))
        )
      );

    bodyHost.replaceChildren(
      stats,
      h(
        'div',
        { class: 'panel' },
        h(
          'div',
          { class: 'panel-head' },
          h('h2', null, 'Throughput per run'),
          h(
            'span',
            { class: 'hint' },
            `1, 4 and 8 streams · last ${runs.length} run${runs.length === 1 ? '' : 's'} · dated on the axis`
          )
        ),
        h(
          'div',
          { class: 'panel-body stack' },
          throughputChart,
          h(
            'div',
            { class: 'hint' },
            `${trendNote}${
              newestAt
                ? ` · newest point ${new Date(newestAt).toLocaleString('en-GB', {
                    day: '2-digit',
                    month: 'short',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}`
                : ''
            }`
          )
        )
      ),
      h(
        'div',
        { class: 'panel' },
        h(
          'div',
          { class: 'panel-head' },
          h('h2', null, 'Latency per run'),
          h('span', { class: 'hint' }, 'Ping to the hub and to the internet · milliseconds')
        ),
        h(
          'div',
          { class: 'panel-body stack' },
          latencyChart,
          h(
            'div',
            { class: 'hint' },
            latest.pingHubMs === null
              ? 'No latency recorded in the latest run.'
              : `Latest hub ${formatNumber(latest.pingHubMs, 0)} ms · internet ${
                  latest.pingNetMs === null ? '—' : `${formatNumber(latest.pingNetMs, 0)} ms`
                }`
          )
        )
      ),
      h(
        'div',
        { class: 'panel' },
        h(
          'div',
          { class: 'panel-head' },
          h('h2', null, 'Link quality per run'),
          h('span', { class: 'hint' }, 'PHY rate in Mbps and reported signal in %')
        ),
        h('div', { class: 'panel-body wifi-chart-grid' }, phyChart, signalChart)
      ),
      h(
        'div',
        { class: 'panel' },
        h(
          'div',
          { class: 'panel-head' },
          h('h2', null, `Runs · ${history.rows.length}`),
          h('span', { class: 'hint' }, 'Newest first · the bar is each 4-stream result against the best run')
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
                h('th', null, 'Run'),
                h('th', null, 'Link'),
                h('th', null, 'PHY'),
                h('th', null, 'RSSI'),
                h('th', null, '1 stream'),
                h('th', null, '4 streams'),
                h('th', null, '8 streams'),
                h('th', null, 'Hub ms'),
                h('th', null, 'Net ms')
              )
            ),
            h('tbody', null, ...rows)
          )
        )
      ),
      h(
        'div',
        { class: 'hint' },
        'Throughput comes from the UK mirror the logger downloads from. Every stream opens its own connection, so the columns stay comparable from run to run.'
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
    const saved = ((App.state.ui && App.state.ui.wifiDir) || '').trim();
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
        h('h1', { class: 'page-title' }, 'Wi-Fi'),
        h('div', { class: 'page-sub' }, 'Home WiFi log — link state, throughput per stream and latency recorded by log-wifi.sh')
      )
    ),
    h(
      'div',
      { class: 'panel' },
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'Log folder'),
        h('span', { class: 'hint' }, 'Read-only')
      ),
      h(
        'div',
        { class: 'panel-body stack' },
        h(
          'div',
          { class: 'field-grid' },
          field('Folder holding wifi-history.csv', folder, 'The scripts write into this folder; Helios only reads the CSV.')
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
