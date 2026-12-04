/* Devices: inventory, filtering, bulk actions, probe, credentials and control. */
import { h, relativeStatus, timeAgo, truncate } from '../util.js';
import { App, setState, telemetryFor, can } from '../state.js';
import { api } from '../api.js';
import { toast, openModal, confirmDialog, field, textInput, numberInput, selectInput, checkbox, emptyState } from '../ui.js';
import { openAlexaGuide } from './alexa.js';

/* Filters survive a reload so a bulk action does not reset the user's view. */
const viewState = { query: '', type: '', status: '', sort: 'name' };
const selection = new Set();

export function render(host, app) {
  const devices = App.state.devices;
  for (const id of [...selection]) {
    if (!devices.some((device) => device.id === id)) selection.delete(id);
  }

  const pageSub = h('div', { class: 'page-sub' });
  const rowsHost = h('tbody');
  const bulkBar = h('div', { class: 'widget-actions' });
  const selectAll = h('input', { type: 'checkbox', 'aria-label': 'Select all visible devices' });

  const search = textInput(viewState.query, { type: 'search', placeholder: 'Name, address, room, tag…', 'aria-label': 'Search devices' });
  const typeFilter = selectInput(
    viewState.type,
    [{ value: '', label: 'All types' }].concat(
      [...new Set(devices.map((device) => device.type))]
        .sort()
        .map((type) => ({ value: type, label: type }))
    ),
    { 'aria-label': 'Filter by type' }
  );
  const statusFilter = selectInput(viewState.status, [
    { value: '', label: 'Any status' },
    { value: 'online', label: 'Online' },
    { value: 'setup', label: 'Online · needs setup' },
    { value: 'offline', label: 'Offline' },
    { value: 'unknown', label: 'Not checked' },
    { value: 'disabled', label: 'Polling off' },
  ], { 'aria-label': 'Filter by status' });
  const sortSelect = selectInput(viewState.sort, [
    { value: 'name', label: 'Name (pinned first)' },
    { value: 'status', label: 'Status' },
    { value: 'room', label: 'Room' },
  ], { 'aria-label': 'Sort devices' });

  search.addEventListener('input', () => {
    viewState.query = search.value;
    paint();
  });
  typeFilter.addEventListener('change', () => {
    viewState.type = typeFilter.value;
    paint();
  });
  statusFilter.addEventListener('change', () => {
    viewState.status = statusFilter.value;
    paint();
  });
  sortSelect.addEventListener('change', () => {
    viewState.sort = sortSelect.value;
    paint();
  });
  selectAll.addEventListener('change', () => {
    for (const device of visibleDevices(devices)) {
      if (selectAll.checked) selection.add(device.id);
      else selection.delete(device.id);
    }
    paint();
  });

  function paint() {
    const visible = visibleDevices(devices);
    rowsHost.replaceChildren(
      ...(visible.length
        ? visible.map((device) => deviceRow(device, app, paint, selectAll))
        : [h('tr', null, h('td', { colspan: 7, class: 'hint', style: { padding: '16px' } }, devices.length ? 'No devices match these filters.' : 'No devices yet.'))])
    );
    pageSub.textContent = `${devices.length} configured · ${visible.length} shown · status polled every ${Math.round((App.state.settings.telemetryIntervalMs || 15000) / 1000)}s`;
    selectAll.checked = visible.length > 0 && visible.every((device) => selection.has(device.id));
    selectAll.indeterminate = !selectAll.checked && visible.some((device) => selection.has(device.id));
    paintBulk(bulkBar, app);
  }

  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h('div', null, h('h1', { class: 'page-title' }, 'Devices'), pageSub),
      h(
        'div',
        { style: { display: 'flex', gap: '8px' } },
        h('button', { class: 'ghost', onclick: () => openReverseEngineer(app) }, 'Reverse-engineer a host'),
        h('button', { class: 'ghost', onclick: () => probeAll(app) }, 'Probe all'),
        h(
          'button',
          {
            class: 'ghost',
            onclick: async () => {
              try {
                const summary = await api.devices.detectAll();
                toast(`Detected a plugin for ${summary.matched} of ${summary.checked} devices`, summary.matched === summary.checked ? 'ok' : 'error');
              } catch (error) {
                toast(error.message, 'error');
              }
              app.reload();
            },
          },
          'Auto-detect all'
        ),
        h('button', { class: 'ghost', onclick: () => openEzvizImport(app) }, 'Import EZVIZ account'),
        h('button', { class: 'ghost', onclick: () => openCam720Setup(app) }, 'Connect Cam720 camera'),
        h('button', { class: 'ghost', onclick: () => openDeviceEditor(null, () => app.reload(), { type: 'tuya_light', pluginId: 'tuya', port: 6668 }) }, 'Add Tuya device'),
        h('button', { class: 'primary', onclick: () => openDeviceEditor(null, () => app.reload()) }, 'Add device')
      )
    ),
    devices.length
      ? h(
          'div',
          { class: 'panel' },
          h(
            'div',
            { class: 'panel-body stack' },
            h('div', { class: 'field-grid' }, field('Search', search), field('Type', typeFilter), field('Status', statusFilter), field('Sort', sortSelect)),
            bulkBar
          )
        )
      : emptyState(
          'No devices yet',
          'Scan the network to find hardware, or add one by host or URL. Every added device gets Probe and Control actions.',
          h(
            'div',
            { style: { display: 'flex', gap: '8px', 'justify-content': 'center', 'flex-wrap': 'wrap' } },
            h(
              'button',
              {
                class: 'primary',
                onclick: () => {
                  App.discovery.autoScan = true;
                  app.openNav('discovery');
                },
              },
              'Scan the network'
            ),
            h('button', { onclick: () => openDeviceEditor(null, () => app.reload()) }, 'Add a device manually')
          )
        ),
    devices.length
      ? h(
          'div',
          { class: 'panel', style: { 'margin-top': '12px' } },
          h(
            'div',
            { class: 'panel-body', style: { padding: '0' } },
            h(
              'table',
              { class: 'table' },
              h(
                'thead',
                null,
                h('tr', null, h('th', { style: { width: '32px' } }, selectAll), h('th', null, 'Device'), h('th', null, 'Type'), h('th', null, 'Address'), h('th', null, 'Status'), h('th', null, 'Last check'), h('th', null, 'Actions'))
              ),
              rowsHost
            )
          )
        )
      : ''
  );

  paint();
}

function statusKey(device) {
  if (device.enabled === false) return 'disabled';
  return relativeStatus(telemetryFor(device.id)).key;
}

function visibleDevices(devices) {
  const term = viewState.query.trim().toLowerCase();
  const filtered = devices.filter((device) => {
    if (viewState.type && device.type !== viewState.type) return false;
    if (viewState.status && statusKey(device) !== viewState.status) return false;
    if (!term) return true;
    return [device.name, device.host, device.baseUrl, device.room, device.manufacturer, device.model, device.notes, (device.tags || []).join(' ')]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(term);
  });
  const rank = { online: 0, setup: 1, unknown: 2, disabled: 3, offline: 4 };
  return filtered.sort((a, b) => {
    if (viewState.sort === 'status') return rank[statusKey(a)] - rank[statusKey(b)] || a.name.localeCompare(b.name);
    if (viewState.sort === 'room') return (a.room || '~').localeCompare(b.room || '~') || a.name.localeCompare(b.name);
    return Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || a.name.localeCompare(b.name);
  });
}

function deviceRow(device, app, repaint, selectAll) {
  const entry = telemetryFor(device.id);
  const status = relativeStatus(entry);
  const plugin = App.plugins.find((item) => item.id === device.pluginId);
  const writable = can('device.configure');
  const selected = selection.has(device.id);
  const checkboxNode = h('input', {
    type: 'checkbox',
    checked: selected,
    disabled: !writable,
    'aria-label': `Select ${device.name}`,
    onchange: (event) => {
      if (event.target.checked) selection.add(device.id);
      else selection.delete(device.id);
      selectAll.checked = false;
      repaint();
    },
  });
  return h(
    'tr',
    { class: device.enabled === false ? 'muted' : '', dataset: { deviceId: device.id } },
    h('td', null, checkboxNode),
    h(
      'td',
      null,
      h(
        'div',
        { style: { display: 'flex', gap: '8px', 'align-items': 'center' } },
        h('button', {
          class: 'mini-btn',
          title: device.pinned ? 'Unpin' : 'Pin to the top',
          'aria-label': device.pinned ? `Unpin ${device.name}` : `Pin ${device.name}`,
          onclick: () => togglePin(device, app),
          disabled: !writable,
        }, device.pinned ? '★' : '☆'),
        h('span', { class: `dot ${status.cls}` }),
        h('strong', null, device.name)
      ),
      h(
        'div',
        { class: 'hint' },
        [device.room, device.manufacturer, device.model, (device.tags || []).join(', ')].filter(Boolean).join(' · ') ||
          truncate(device.notes, 60)
      )
    ),
    h('td', null,
      h('span', { class: 'badge' }, device.type),
      h('div', { class: 'hint' }, plugin ? plugin.name : device.pluginId || 'no plugin'),
      device.autoDetected
        ? h('div', { class: 'hint' }, `auto-detected${device.autoDetected.score ? ` · score ${device.autoDetected.score}` : ''}`)
        : null,
      device.capabilities && device.capabilities.alexaSkill
        ? h('div', { class: 'hint' }, `Alexa: ${device.capabilities.alexaSkill.skill}`)
        : null,
      device.credentialId ? h('div', { class: 'hint' }, 'paired · key stored') : null
    ),
    h('td', { class: 'mono' }, device.baseUrl || `${device.host}${device.port ? `:${device.port}` : ''}`),
    h('td', null,
      h('span', { class: `badge ${status.cls}` }, status.label),
      device.enabled === false ? h('div', { class: 'hint' }, 'polling off') : null,
      entry && entry.error ? h('div', { class: 'hint', title: String(entry.error) }, truncate(String(entry.error), 62)) : null,
      entry && entry.latencyMs !== null && entry.latencyMs !== undefined ? h('div', { class: 'hint' }, `${entry.latencyMs} ms`) : null
    ),
    h('td', { class: 'muted' }, entry && entry.checkedAt ? timeAgo(entry.checkedAt) : 'never'),
    h(
      'td',
      null,
      h(
        'div',
        { class: 'widget-actions' },
        h('button', { class: 'mini-btn', onclick: () => openConnectivity(device, app) }, 'Connectivity'),
        plugin && plugin.pairing ? h('button', { class: 'mini-btn', onclick: () => openPairing(device, app) }, 'Pair') : null,
        h('button', { class: 'mini-btn', onclick: () => probeDevice(device, app) }, 'Probe'),
        h('button', { class: 'mini-btn', onclick: () => openControl(device, app) }, 'Control'),
        h('button', { class: 'mini-btn', onclick: () => openAlexaGuide(device, app) }, 'Alexa'),
        device.pluginId === 'androidtv' || device.pluginId === 'sky'
          ? h(
              'button',
              { class: 'mini-btn', title: 'Show what was watched on this device', onclick: () => document.dispatchEvent(new CustomEvent('helios:open-watched')) },
              'Watched'
            )
          : null,
        h('button', { class: 'mini-btn', onclick: () => openCredentialEditor(device, app) }, device.credentialId ? 'Credentials ✓' : 'Credentials'),
        h('button', { class: 'mini-btn', onclick: () => openDeviceEditor(device, () => app.reload()) }, 'Edit'),
        h('button', { class: 'mini-btn', onclick: () => removeDevice(device, app) }, 'Remove')
      )
    )
  );
}

/* Highlight a device row, so a link from Watched lands on it. */
export function focusDevice(id) {
  if (!id) return;
  const row = document.querySelector(`#view tr[data-device-id="${CSS.escape(String(id))}"]`);
  if (!row) return;
  row.classList.add('device-focus');
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  setTimeout(() => row.classList.remove('device-focus'), 3200);
}

function paintBulk(container, app) {
  const ids = [...selection];
  if (!ids.length) {
    container.replaceChildren(h('span', { class: 'hint' }, 'Select devices to probe, pause or remove them together.'));
    return;
  }
  const writable = can('device.configure');
  container.replaceChildren(
    h('span', { class: 'hint' }, `${ids.length} selected`),
    h('button', { class: 'mini-btn', disabled: !writable, onclick: () => bulkProbe(app) }, 'Probe selected'),
    h('button', { class: 'mini-btn', disabled: !writable, onclick: () => bulkSetEnabled(app, true) }, 'Enable polling'),
    h('button', { class: 'mini-btn', disabled: !writable, onclick: () => bulkSetEnabled(app, false) }, 'Disable polling'),
    h('button', { class: 'mini-btn', disabled: !writable, onclick: () => bulkRemove(app) }, 'Remove selected'),
    h('button', { class: 'mini-btn', onclick: () => { selection.clear(); app.reload(); } }, 'Clear')
  );
}

async function probeAll(app) {
  for (const device of App.state.devices) {
    try {
      const result = await api.devices.probe(device.id);
      toast(`${device.name}: ${result && result.ok ? 'responded' : (result && (result.error || 'no answer'))}`, result && result.ok ? 'ok' : 'error');
    } catch (error) {
      toast(`${device.name}: ${error.message}`, 'error');
    }
  }
  app.reload();
}

async function bulkProbe(app) {
  const ids = [...selection];
  let ok = 0;
  for (const id of ids) {
    try {
      const result = await api.devices.probe(id);
      if (result && result.ok) ok += 1;
    } catch {
      ok += 0;
    }
  }
  toast(`${ok} of ${ids.length} devices responded`, ok === ids.length ? 'ok' : 'error');
  app.reload();
}

async function bulkSetEnabled(app, enabled) {
  const ids = [...selection];
  try {
    for (const id of ids) await api.devices.update(id, { enabled });
    selection.clear();
    toast(`${ids.length} device${ids.length === 1 ? '' : 's'} ${enabled ? 'enabled' : 'disabled'} for background polling`, 'ok');
    app.reload();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function bulkRemove(app) {
  const ids = [...selection];
  const confirmed = await confirmDialog(`Remove ${ids.length} devices? Widgets that point at them keep their settings but lose the binding. A rollback point is kept.`);
  if (!confirmed) return;
  try {
    for (const id of ids) await api.devices.remove(id);
    selection.clear();
    toast(`${ids.length} device${ids.length === 1 ? '' : 's'} removed`);
    app.reload();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function togglePin(device, app) {
  try {
    await api.devices.update(device.id, { pinned: !device.pinned });
    app.reload();
  } catch (error) {
    toast(error.message, 'error');
  }
}

/* One-time pairing: the television shows a code, the user types it here. */
async function openPairing(device, app) {
  const code = textInput('', { placeholder: 'Code shown on the TV', maxlength: '8' });
  const status = h('div', { class: 'hint' }, 'Press Start pairing, then read the code off the television.');
  let started = false;
  const dialog = openModal({
    title: 'Pair ' + device.name,
    body: h(
      'div',
      { class: 'stack' },
      h('div', { class: 'hint' }, 'LG NetCast televisions ask once for a code, then remember Helios. The code is stored encrypted on this PC.'),
      status,
      field('Pairing code', code)
    ),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Close'),
      h(
        'button',
        {
          onclick: async () => {
            try {
              const result = await api.devices.pair(device.id);
              started = Boolean(result && result.ok);
              status.textContent = result && result.ok ? 'The television is showing a code. Type it above, then press Pair.' : (result && result.error) || 'Could not start pairing';
            } catch (error) {
              status.textContent = error.message;
            }
          },
        },
        'Start pairing'
      ),
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            try {
              if (!started) {
                const startedResult = await api.devices.pair(device.id);
                if (!startedResult || !startedResult.ok) {
                  status.textContent = (startedResult && startedResult.error) || 'Could not start pairing';
                  return;
                }
                started = true;
                status.textContent = 'The television is showing a code. Type it above, then press Pair.';
                return;
              }
              const result = await api.devices.pair(device.id, code.value.trim());
              if (result && result.ok) {
                toast('Paired — controls are ready', 'ok');
                dialog.close();
                app.reload();
              } else {
                status.textContent = (result && result.error) || 'Pairing failed';
              }
            } catch (error) {
              status.textContent = error.message;
            }
          },
        },
        'Pair'
      )
    ),
  });
}

/* What can this host actually do? Ports, HTTP identity and UPnP. */
async function openConnectivity(device, app) {
  const body = h('div', { class: 'stack' }, h('div', { class: 'hint' }, 'Checking ports and identifying the device…'));
  const dialog = openModal({ title: device.name + ' connectivity', wide: true, body, footer: null });
  try {
    const report = await api.devices.connectivity(device.id);
    drawConnectivity(body, report, device, app, () => dialog.close());
  } catch (error) {
    body.replaceChildren(h('div', { class: 'widget-error' }, error.message));
  }
}

function drawConnectivity(container, report, device, app, closeFn) {
  const rows = (report.ports || []).filter((entry) => entry.open).map((entry) =>
    h(
      'tr',
      null,
      h('td', { class: 'mono' }, String(entry.port)),
      h('td', null, entry.http ? String(entry.http.status) : '—'),
      h('td', null, entry.http && entry.http.contentType ? entry.http.contentType : '—'),
      h('td', null, entry.lg && entry.lg.model ? entry.lg.model : entry.http && entry.http.title ? entry.http.title : entry.http && entry.http.server ? entry.http.server : '—'),
      h('td', { class: 'hint' }, entry.error || (entry.http && entry.http.note) || (entry.lg && entry.lg.friendlyName) || '')
    )
  );
  const table = h(
    'table',
    { class: 'table' },
    h('thead', null, h('tr', null, h('th', null, 'Port'), h('th', null, 'HTTP'), h('th', null, 'Type'), h('th', null, 'Identity'), h('th', null, 'Note'))),
    h('tbody', null, ...(rows.length ? rows : [h('tr', null, h('td', { colspan: 5, class: 'hint' }, 'No port answered.'))]))
  );
  const actions = [];
  const webPort = report.summary && report.summary.webPorts && report.summary.webPorts.length ? report.summary.webPorts[0] : 0;
  if (webPort) {
    actions.push(
      h(
        'button',
        {
          class: 'primary',
          onclick: () => {
            closeFn();
            openReverseEngineer(app, { name: device.name, host: report.host, port: webPort, manufacturer: device.manufacturer });
          },
        },
        'Reverse-engineer port ' + webPort
      )
    );
    actions.push(h('button', { class: 'ghost', onclick: () => api.openExternal('http://' + report.host + ':' + webPort + '/') }, 'Open web interface'));
  }
  if (report.control && report.control.pluginId) {
    actions.push(h('button', { class: 'primary', onclick: () => { closeFn(); openControl(device, app); } }, 'Open controls'));
  }
  actions.push(
    h(
      'button',
      {
        class: 'ghost',
        onclick: async () => {
          try {
            const result = await api.devices.detect(device.id);
            const kept = result.outcome === 'kept' || result.outcome === 'confirmed';
            toast(
              result.best ? `${result.best.pluginName} ${kept ? 'kept' : 'saved'}` : 'No adapter recognised this host — kept the assigned plugin',
              result.best ? 'ok' : 'error'
            );
          } catch (error) {
            toast(error.message, 'error');
          }
          closeFn();
          app.reload();
        },
      },
      'Detect plugin automatically'
    )
  );
  if (report.control && report.control.canPair && !report.control.paired) {
    actions.push(h('button', { class: 'primary', onclick: () => { closeFn(); openPairing(device, app); } }, 'Pair this device'));
  }
  const control = report.control || null;
  const controlLine = control
    ? h(
        'div',
        { class: 'kv' },
        h('span', null, 'Helios control'),
        h(
          'span',
          null,
          [control.pluginName || control.pluginId || 'no plugin', control.paired ? 'paired ✓' : 'not paired', control.reachable ? 'answering' : 'not answering']
            .filter(Boolean)
            .join(' · ')
        )
      )
    : null;
  const detectionLine =
    report.detection && report.detection.best
      ? h(
          'div',
          { class: 'kv' },
          h('span', null, 'Detection'),
          h('span', null, `${report.detection.best.pluginName} · ${report.detection.outcome === 'kept' ? 'kept the assigned plugin' : 'applied'}`)
        )
      : null;
  const pairingHint =
    control && control.canPair && !control.paired
      ? h('div', { class: 'widget-error' }, 'Paired is not set for this device yet. Close this dialog, press Pair on the device row, and enter the code shown on the television.')
      : null;
  container.replaceChildren(
    ...[
      h('div', { class: 'hint' }, report.summary && report.summary.reachable ? report.host + ' answered on ' + report.summary.openPorts.length + ' port(s).' : report.host + ' did not answer on any probed port.'),
      controlLine,
      detectionLine,
      pairingHint,
      report.upnp && report.upnp.friendlyName
        ? h('div', { class: 'kv' }, h('span', null, 'UPnP identity'), h('span', null, [report.upnp.friendlyName, report.upnp.manufacturer, report.upnp.modelName].filter(Boolean).join(' · ')))
        : null,
      h('div', { class: 'panel', style: { padding: '0' } }, table),
      report.endpoints && report.endpoints.length
        ? h(
            'div',
            null,
            h('div', { class: 'section-title' }, 'Read-only endpoints'),
            h(
              'div',
              { class: 'panel', style: { padding: '0' } },
              h(
                'table',
                { class: 'table' },
                h('thead', null, h('tr', null, h('th', null, 'Endpoint'), h('th', null, 'HTTP'), h('th', null, 'Readable'), h('th', null, 'Sample'))),
                h(
                  'tbody',
                  null,
                  ...report.endpoints.map((entry) =>
                    h(
                      'tr',
                      null,
                      h('td', { class: 'mono' }, entry.target),
                      h('td', null, String(entry.status)),
                      h('td', null, entry.readable ? 'yes' : 'no'),
                      h('td', { class: 'hint' }, entry.sample || '')
                    )
                  )
                )
              )
            )
          )
        : null,
      actions.length ? h('div', { style: { display: 'flex', gap: '8px', 'flex-wrap': 'wrap' } }, ...actions) : null,
      report.hints && report.hints.length ? h('ul', { class: 'limitations' }, ...report.hints.map((item) => h('li', null, item))) : null,
    ].filter(Boolean)
  );
}

async function probeDevice(device, app) {
  try {
    const result = await api.devices.probe(device.id);
    if (result.ok) {
      openModal({
        title: `${device.name} probe`,
        body: h(
          'div',
          { class: 'stack' },
          h('div', { class: 'kv' }, h('span', null, 'Reachable'), h('span', null, 'yes')),
          result.detection
            ? h(
                'div',
                { class: 'kv' },
                h('span', null, 'Detection'),
                h(
                  'span',
                  null,
                  result.detection.best
                    ? `${result.detection.best.pluginName} · ${result.detection.outcome === 'kept' ? 'kept the assigned plugin' : 'applied'}`
                    : result.detection.outcome === 'kept'
                      ? 'nothing better recognised; kept the assigned plugin'
                      : 'no adapter recognised this host'
                )
              )
            : null,
          result.detection && result.detection.best && result.detection.best.pairing && !result.paired
            ? h('div', { class: 'hint' }, 'This adapter needs a one-time pairing before controls work — press Pair on the device row.')
            : null,
          result.info
            ? h(
                'div',
                { class: 'stack', style: { gap: '4px' } },
                ...Object.entries(result.info)
                  .filter(([, value]) => value !== null && value !== '' && value !== undefined)
                  .map(([key, value]) => h('div', { class: 'kv' }, h('span', null, key), h('span', null, Array.isArray(value) ? value.join(', ') : String(value))))
              )
            : null,
          result.limitations && result.limitations.length
            ? h('div', null, h('div', { class: 'section-title' }, 'Limitations'), h('ul', { class: 'limitations' }, ...result.limitations.map((item) => h('li', null, item))))
            : null,
          result.error ? h('div', { class: 'widget-error' }, result.error) : null
        ),
      });
    } else if (result && result.toolMissing) {
      openModal({
        title: device.name + ' needs a tool',
        body: h(
          'div',
          { class: 'stack' },
          h('div', { class: 'widget-error' }, result.error || 'Probe failed'),
          h('div', { class: 'hint' }, result.hint || ''),
          result.reachability
            ? h(
                'div',
                { class: 'stack' },
                h('div', { class: 'kv' }, h('span', null, 'Target'), h('span', null, result.reachability.target.ok ? 'answers HTTP ' + result.reachability.target.status : 'no HTTP answer')),
                result.reachability.upnp
                  ? h('div', { class: 'kv' }, h('span', null, 'Port 8008'), h('span', null, result.reachability.upnp.ok ? 'answers ' + result.reachability.upnp.status : 'silent'))
                  : null
              )
            : null
        ),
      });
    } else {
      toast(result.error || 'Probe failed', 'error');
    }
  } catch (error) {
    toast(error.message, 'error');
  }
  app.reload();
}

function openEzvizImport(app) {
  const username = textInput('', { type: 'email', placeholder: 'EZVIZ account email' });
  const password = h('input', { type: 'password', autocomplete: 'off' });
  const region = textInput('apiieu.ezvizlife.com', { placeholder: 'apiieu.ezvizlife.com' });
  const mfa = textInput('', { placeholder: 'Only if EZVIZ sends a code' });
  const dialog = openModal({
    title: 'Import EZVIZ account cameras',
    wide: true,
    body: h(
      'div',
      { class: 'stack' },
      h('p', { class: 'hint' }, 'One EZVIZ app login imports every camera in the account. The password is encrypted at rest and never logged. Cloud mode gives status and PTZ; local RTSP still needs the camera verification code.'),
      h('div', { class: 'field-grid' }, field('EZVIZ account email', username), field('Password', password)),
      h('div', { class: 'field-grid' }, field('Region / API domain', region), field('Verification code (optional)', mfa)),
      h('p', { class: 'hint' }, 'UK accounts use apiieu.ezvizlife.com. If EZVIZ asks for a verification code, enter it and import again.')
    ),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            try {
              const result = await api.devices.importEzviz({
                username: username.value,
                password: password.value,
                region: region.value,
                mfaCode: mfa.value,
              });
              setState(result.state, 'ezviz-import');
              dialog.close();
              toast(`${result.created} EZVIZ camera${result.created === 1 ? '' : 's'} added, ${result.updated} updated`, 'ok');
              app.reload();
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        },
        'Import cameras'
      )
    ),
  });
}

function openCam720Setup(app) {
  const name = textInput('', { placeholder: 'Zac Window' });
  const host = textInput('', { placeholder: '192.168.0.50' });
  const username = textInput('admin');
  const password = h('input', { type: 'password', autocomplete: 'off', placeholder: 'Camera local password' });
  const port = numberInput(80, { min: 0, max: 65535, placeholder: '80' });
  const snapshotUrl = textInput('', { placeholder: 'Optional: http://192.168.0.50/snapshot.jpg?strm=0' });
  const dashboards = Array.isArray(App.state.dashboards) ? App.state.dashboards : [];
  const security = dashboards.find((entry) => /^security$/i.test(entry.name));
  const target = selectInput(
    security ? security.id : '',
    [{ value: '', label: 'Do not add a camera feed yet' }].concat(
      dashboards.map((entry) => ({ value: entry.id, label: `${entry.name} dashboard` }))
    )
  );
  const dialog = openModal({
    title: 'Connect a Cam720 camera',
    wide: true,
    body: h(
      'div',
      { class: 'stack' },
      h('p', { class: 'hint' }, 'Cam720 is a Jooan cloud app. The cameras usually also expose a local web/ONVIF/RTSP interface. Use the camera local username and password from Cam720 under the camera > Device information / Security, not your Cam720 account login unless you deliberately set them to be the same.'),
      h('div', { class: 'field-grid' }, field('Camera name', name, 'For example Zac Window.'), field('Camera IP / host', host, 'Find it in Cam720 under the camera > Device information.')),
      h('div', { class: 'field-grid' }, field('Local username', username, 'Usually admin.'), field('Local password', password, 'Encrypted with Windows DPAPI; never logged.'), field('HTTP port', port)),
      field('Snapshot URL override (optional)', snapshotUrl, 'Leave blank for the common Jooan routes. Use this if your model exposes a different snapshot path.'),
      field('Camera feed', target, 'Adds a new camera tile in the first free space. Existing widgets are not moved.'),
      h('p', { class: 'hint' }, 'Cam720 account login is cloud/P2P and is not sent by this form. If the camera is truly cloud-only, use the Cam720 app; Helios will not pretend to have local access.')
    ),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            const cameraName = name.value.trim() || 'Cam720 camera';
            if (!host.value.trim()) {
              toast('Enter the camera IP address from Cam720', 'error');
              return;
            }
            if (!username.value.trim() || !password.value) {
              toast('Enter the camera local username and password', 'error');
              return;
            }
            const capabilities = { cam720: true, rtspPort: 554 };
            if (snapshotUrl.value.trim()) capabilities.snapshotUrl = snapshotUrl.value.trim();
            try {
              const result = await api.devices.add(
                {
                  name: cameraName,
                  type: 'cam720',
                  pluginId: 'cam720',
                  host: host.value.trim(),
                  port: port.value ? Number(port.value) : 80,
                  manufacturer: 'Jooan',
                  model: 'Cam720',
                  notes: 'Added from the Cam720 setup. Uses the camera local API, not the Cam720 cloud account.',
                  enabled: true,
                  capabilities,
                },
                { username: username.value.trim(), password: password.value }
              );
              setState(result.state, 'cam720-add');
              let feedAdded = false;
              if (target.value) {
                try {
                  const next = await api.widgets.add(target.value, {
                    kind: 'camera',
                    title: cameraName,
                    deviceId: result.device.id,
                    w: 4,
                    h: 4,
                    config: { mode: 'snapshot', streamUrl: '', imageFit: 'fill', refreshSec: 0.5 },
                  });
                  setState(next, 'cam720-feed');
                  feedAdded = true;
                } catch (error) {
                  toast(`Camera added, but the feed could not be added: ${error.message}`, 'error');
                }
              }
              dialog.close();
              toast(`${cameraName} added${feedAdded ? ' with a camera feed' : ''} — probing now`, 'ok');
              api.devices.probe(result.device.id).then((probe) => {
                if (probe && probe.ok) toast(`${cameraName} connected over the local camera API`, 'ok');
                else toast(`${cameraName}: ${(probe && probe.error) || 'no local answer yet'}`, 'error');
                app.reload();
              });
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        },
        'Connect camera'
      )
    ),
  });
}

function openCredentialEditor(device, app) {
  const plugin = App.plugins.find((item) => item.id === device.pluginId);
  const username = textInput((plugin && plugin.defaultUsername) || '');
  const password = h('input', { type: 'password', autocomplete: 'off' });
  const token = textInput('');
  const dialog = openModal({
    title: `${device.name} credentials`,
    body: h(
      'div',
      { class: 'stack' },
      h('p', { class: 'hint' }, 'Stored encrypted with Windows DPAPI through Electron safeStorage. The value never leaves the main process and is never logged.'),
      plugin && plugin.credentialHint ? h('p', { class: 'hint' }, plugin.credentialHint) : null,
      field('Username', username),
      field('Password', password),
      field('…or token / access key', token, 'Home Assistant and API-based devices usually use a token instead of a password.'),
      device.credentialId ? h('div', { class: 'hint' }, 'A credential is already stored. Saving replaces it.') : null
    ),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      device.credentialId
        ? h('button', { class: 'danger', onclick: async () => { await api.devices.clearCredential(device.id); dialog.close(); toast('Credential removed'); app.reload(); } }, 'Remove stored credential')
        : null,
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            try {
              await api.devices.setCredential(device.id, {
                username: username.value,
                password: password.value,
                token: token.value,
              });
              dialog.close();
              toast('Credential encrypted and stored', 'ok');
              app.reload();
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        },
        'Save encrypted'
      )
    ),
  });
}

function openControl(device, app) {
  const plugin = App.plugins.find((item) => item.id === device.pluginId);
  const caps = (plugin && plugin.capabilities) || [];
  const statusLine = h('div', { class: 'hint' }, '');
  const resultLine = h('div', { class: 'hint' }, '');
  const list = h('div', { class: 'widget-actions' });
  const refreshStatus = () => {
    const entry = telemetryFor(device.id);
    statusLine.textContent = entry
      ? `${relativeStatus(entry).label} · ${entry.error || entry.setupHint || [entry.state && entry.state.power, entry.state && entry.state.currentApp, entry.state && entry.state.volume !== undefined ? `vol ${entry.state.volume}` : ''].filter(Boolean).join(' · ') || 'no state reported'}`
      : 'no telemetry yet';
  };
  refreshStatus();
  const timer = setInterval(refreshStatus, 2000);
  for (const cap of caps) {
    list.append(
      h(
        'button',
        {
          class: `mini-btn ${cap.destructive ? 'danger' : ''}`,
          title: cap.destructive ? `${cap.label} — asks for confirmation first` : cap.label,
          onclick: async () => {
            let args = {};
            if (cap.args && cap.args.length) {
              const values = await promptArgs(device, cap);
              if (!values) return;
              args = values;
            }
            const result = await app.widgetCtx.runCommand(device.id, cap.id, args);
            if (result && result.ok) resultLine.textContent = `✓ ${cap.label} sent${result.message ? ` · ${result.message}` : ''}`;
            else if (result && !result.cancelled) resultLine.textContent = `✗ ${result.error || 'command failed'}`;
            else resultLine.textContent = '';
            refreshStatus();
          },
        },
        cap.label
      )
    );
  }
  const storedCommands = device.capabilities && Array.isArray(device.capabilities.httpCommands) ? device.capabilities.httpCommands : [];
  for (const entry of storedCommands) {
    list.append(
      h(
        'button',
        {
          class: 'mini-btn',
          title: (entry.method || 'GET') + ' ' + entry.path,
          onclick: async () => {
            const result = await app.widgetCtx.runCommand(device.id, entry.id, {});
            if (result && result.ok) resultLine.textContent = '✓ ' + (entry.label || entry.id) + (result.message ? ' · ' + result.message : '');
            else if (result && !result.cancelled) resultLine.textContent = '✗ ' + ((result && result.error) || 'command failed');
            refreshStatus();
          },
        },
        entry.label || entry.id
      )
    );
  }
  if (!plugin || !caps.length) {
    list.append(
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            try {
              const result = await api.devices.detect(device.id);
              toast(result.best ? `Detected ${result.best.pluginName} — saved` : 'No plugin recognised this host', result.best ? 'ok' : 'error');
            } catch (error) {
              toast(error.message, 'error');
            }
            dialog.close();
            app.reload();
          },
        },
        'Detect plugin for me'
      )
    );
  }
  if (plugin && plugin.pairing && !device.credentialId) {
    list.append(h('button', { class: 'primary', onclick: () => openPairing(device, app) }, 'Pair this device'));
  }
  const limitations = (plugin && plugin.limitations) || [];
  const dialog = openModal({
    title: `${device.name} controls`,
    body: h(
      'div',
      { class: 'stack' },
      statusLine,
      device.enabled === false ? h('div', { class: 'hint' }, 'Background polling is off for this device; commands still run on demand.') : null,
      list,
      resultLine,
      limitations.length ? h('div', null, h('div', { class: 'section-title' }, 'Known limitations'), h('ul', { class: 'limitations' }, ...limitations.map((item) => h('li', null, item)))) : null
    ),
    onClose: () => clearInterval(timer),
  });
  void dialog;
}

/* Reverse engineering: read-only probing that becomes read-only control buttons. */
export async function openReverseEngineer(app, prefill) {
  const source = prefill || {};
  const host = textInput(source.host || '', { placeholder: '192.168.1.20' });
  const port = numberInput(source.port || '', { placeholder: '80', min: 0, max: 65535 });
  const secure = checkbox(Boolean(source.secure), 'Use HTTPS');
  const output = h('div', { class: 'stack' });
  const dialog = openModal({
    title: 'Reverse-engineer a host',
    wide: true,
    body: h(
      'div',
      { class: 'stack' },
      h('div', { class: 'hint' }, 'Helios sends read-only GET requests to a short list of common endpoints, records what answers, and offers a control button per answering endpoint. No credentials, no POSTs, no writes.'),
      h('div', { class: 'field-grid' }, field('Host / IP', host), field('Port', port)),
      secure.node,
      h(
        'div',
        { style: { display: 'flex', gap: '8px', 'align-items': 'center' } },
        h(
          'button',
          {
            class: 'primary',
            onclick: async () => {
              output.replaceChildren(h('div', { class: 'hint' }, 'Probing read-only…'));
              try {
                const analysis = await api.devices.reverseEngineer({
                  host: host.value.trim(),
                  port: port.value ? Number(port.value) : 0,
                  secure: secure.input.checked,
                });
                drawAnalysis(output, analysis, source, app, () => dialog.close());
              } catch (error) {
                output.replaceChildren(h('div', { class: 'widget-error' }, error.message));
              }
            },
          },
          'Analyse host'
        ),
        h('span', { class: 'hint' }, 'GET only · nothing is modified')
      ),
      output
    ),
    footer: null,
  });
}

function drawAnalysis(container, analysis, source, app, closeFn) {
  const commands = analysis.commands || [];
  const rows = (analysis.evidence || []).map((entry) =>
    h(
      'tr',
      null,
      h('td', { class: 'mono' }, entry.path),
      h('td', null, String(entry.status || '—')),
      h('td', null, entry.contentType || '—'),
      h('td', null, entry.title || (entry.jsonKeys && entry.jsonKeys.length ? entry.jsonKeys.slice(0, 4).join(', ') : '—')),
      h('td', { class: 'hint' }, entry.auth ? entry.auth + ' auth' : '')
    )
  );
  const table = h(
    'table',
    { class: 'table' },
    h('thead', null, h('tr', null, h('th', null, 'Path'), h('th', null, 'Status'), h('th', null, 'Type'), h('th', null, 'Signals'), h('th', null, 'Auth'))),
    h('tbody', null, ...(rows.length ? rows : [h('tr', null, h('td', { colspan: 5, class: 'hint' }, 'No endpoint answered.'))]))
  );
  const addButton = commands.length
    ? h(
        'button',
        {
          class: 'primary',
          onclick: () => {
            closeFn();
            openDeviceEditor(null, () => app.reload(), {
              name: source.name || analysis.base.replace(/^https?:\/\//, ''),
              type: source.type || 'web',
              pluginId: 'webapp',
              host: source.host || '',
              port: source.port || 0,
              secure: source.secure === true,
              baseUrl: analysis.base,
              room: source.room || '',
              manufacturer: source.manufacturer || '',
              model: '',
              capabilities: { httpCommands: commands, reverseEngineeredAt: new Date().toISOString() },
              notes: 'Reverse-engineered ' + new Date().toISOString() + '. Endpoints: ' + commands.map((item) => item.method + ' ' + item.path).join(', '),
            });
          },
        },
        'Add device with ' + commands.length + ' control' + (commands.length === 1 ? '' : 's')
      )
    : h('div', { class: 'hint' }, 'Nothing readable answered. Add the device manually and set the base URL and any credential.');

  container.replaceChildren(
    ...[
      h('div', { class: 'hint' }, analysis.reachable ? analysis.base + ' answered on ' + (analysis.answered || commands.length) + ' endpoint(s), ' + (commands.length ? commands.length + ' readable.' : 'none readable.') : analysis.base + ' did not answer.'),
      analysis.guidance ? h('div', { class: 'widget-error' }, analysis.guidance) : null,
      h('div', { class: 'panel', style: { padding: '0' } }, table),
      addButton,
      analysis.limitations && analysis.limitations.length
        ? h('ul', { class: 'limitations' }, ...analysis.limitations.map((item) => h('li', null, item)))
        : null,
    ].filter(Boolean)
  );
}

export async function openDeviceEditor(existing, onSaved, prefill) {
  const source = existing || prefill || {};
  const name = textInput(source.name || '');
  const type = selectInput(source.type || 'web', App.catalog.deviceTypes.map((entry) => ({ value: entry.id, label: `${entry.label} · ${entry.group}` })));
  const plugin = selectInput(source.pluginId || '', [{ value: '', label: 'Auto from device type' }].concat(App.plugins.map((entry) => ({ value: entry.id, label: entry.name }))));
  const host = textInput(source.host || '', { placeholder: '192.168.1.20' });
  const port = numberInput(source.port || '', { placeholder: '80', min: 0, max: 65535 });
  const baseUrl = textInput(source.baseUrl || '', { placeholder: 'http://192.168.1.20:8008' });
  const room = textInput(source.room || '', { placeholder: 'Living room' });
  const tags = textInput((source.tags || []).join(', '), { placeholder: 'living-room, media' });
  const model = textInput(source.model || '');
  const manufacturer = textInput(source.manufacturer || '');
  const notes = h('textarea', { placeholder: 'Notes, admin URL, quirks…' }, source.notes || '');
  const secure = checkbox(Boolean(source.secure), 'Use HTTPS');
  const enabled = checkbox(source.enabled !== false, 'Poll in the background');
  const pinned = checkbox(Boolean(source.pinned), 'Pin to the top');
  const username = textInput('');
  const password = h('input', { type: 'password', autocomplete: 'off' });
  const token = textInput('');
  const pluginHint = h('div', { class: 'hint' });
  const syncPluginHint = () => {
    const byType = App.catalog.deviceTypes.find((entry) => entry.id === type.value);
    const selected = App.plugins.find((entry) => entry.id === (plugin.value || (byType && byType.plugin)));
    pluginHint.textContent = (selected && selected.credentialHint) || '';
  };
  type.addEventListener('change', syncPluginHint);
  plugin.addEventListener('change', syncPluginHint);
  syncPluginHint();

  const dialog = openModal({
    title: existing ? `Edit ${existing.name}` : 'Add device',
    wide: true,
    body: h(
      'div',
      { class: 'stack' },
      h('div', { class: 'field-grid' }, field('Name', name), field('Device type', type), field('Plugin', plugin)),
      h('div', { class: 'field-grid' }, field('Host / IP', host), field('Port', port), field('Base URL (optional)', baseUrl)),
      h('div', { class: 'field-grid' }, field('Room', room), field('Tags', tags), field('Manufacturer', manufacturer), field('Model', model)),
      field('Notes', notes),
      h('div', { style: { display: 'flex', gap: '16px', 'flex-wrap': 'wrap' } }, secure.node, enabled.node, pinned.node),
      existing ? null : h('div', { class: 'section-title' }, 'Optional credential (encrypted at rest)'),
      existing ? null : h('div', { class: 'field-grid' }, field('Username', username), field('Password', password), field('Token', token)),
      pluginHint,
      h('div', { class: 'hint' }, 'Helios does not attempt authentication during discovery. Credentials are only used when you probe or control the device.')
    ),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            try {
              const device = {
                name: name.value.trim() || host.value.trim() || 'Unnamed device',
                type: type.value,
                pluginId: plugin.value || null,
                host: host.value.trim(),
                port: port.value ? Number(port.value) : 0,
                baseUrl: baseUrl.value.trim(),
                secure: secure.input.checked,
                room: room.value.trim(),
                tags: tags.value.split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 12),
                model: model.value.trim(),
                manufacturer: manufacturer.value.trim(),
                notes: notes.value,
                enabled: enabled.input.checked,
                pinned: pinned.input.checked,
              };
              if (source.capabilities && typeof source.capabilities === 'object') {
                device.capabilities = source.capabilities;
              }
              if (existing) {
                const state = await api.devices.update(existing.id, device);
                setState(state, 'device-update');
                toast('Device updated', 'ok');
              } else {
                const result = await api.devices.add(device, {
                  username: username.value,
                  password: password.value,
                  token: token.value,
                });
                setState(result.state, 'device-add');
                toast(`${device.name} added — probing now`, 'ok');
                api.devices.probe(result.device.id).then((probe) => {
                  if (probe && probe.ok) toast(`${device.name} responded`, 'ok');
                  else toast(`${device.name}: ${(probe && probe.error) || 'no answer yet'}`, 'error');
                });
              }
              dialog.close();
              if (onSaved) onSaved();
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        },
        existing ? 'Save changes' : 'Add device'
      )
    ),
  });
}

async function removeDevice(device, app) {
  const confirmed = await confirmDialog(`Remove ${device.name}? Widgets that point at it keep their settings but lose the binding. A rollback point is kept.`);
  if (!confirmed) return;
  try {
    const state = await api.devices.remove(device.id);
    setState(state, 'device-remove');
    toast('Device removed');
    app.reload();
  } catch (error) {
    toast(error.message, 'error');
  }
}

export function promptArgs(device, capability) {
  return new Promise((resolve) => {
    const inputs = new Map();
    const rows = (capability.args || []).map((arg) => {
      const input =
        arg.type === 'number'
          ? numberInput(arg.default || '', { step: 'any' })
          : arg.type === 'boolean'
            ? h('input', { type: 'checkbox', checked: Boolean(arg.default) })
            : textInput(arg.default || '');
      inputs.set(arg.key, { input, arg });
      return field(arg.label + (arg.required ? ' *' : ''), input);
    });
    const dialog = openModal({
      title: `${capability.label} · ${device.name}`,
      body: h('div', { class: 'stack' }, ...rows),
      footer: h(
        'div',
        { style: { display: 'flex', gap: '8px' } },
        h('button', { class: 'ghost', onclick: () => { dialog.close(); resolve(null); } }, 'Cancel'),
        h(
          'button',
          {
            class: 'primary',
            onclick: () => {
              const values = {};
              for (const [key, { input, arg }] of inputs) {
                if (arg.type === 'boolean') values[key] = input.checked;
                else if (arg.type === 'number') values[key] = Number(input.value);
                else values[key] = input.value;
                if (arg.required && (values[key] === '' || values[key] === null || Number.isNaN(values[key]))) {
                  toast(`${arg.label} is required`, 'error');
                  return;
                }
              }
              dialog.close();
              resolve(values);
            },
          },
          'Run'
        )
      ),
    });
  });
}
