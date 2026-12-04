/* Helios Command Centre — renderer entry point.
   Boots the shell, wires live events, and routes between views. */
import { api } from './api.js';
import {
  App, setState, activeDashboard, deviceById, pluginById, telemetryFor,
  setTelemetryFor, addAlert,
} from './state.js';
import { applyTheme } from './theme.js';
import { h, clear, timeAgo, formatNumber } from './util.js';
import { toast, openModal, closeModal, confirmDialog, field, textInput } from './ui.js';
import { renderBody } from './widgets.js';
import { promptArgs } from './views/devices.js';
import * as dashboardView from './views/dashboard.js';
import * as devicesView from './views/devices.js';
import * as alexaView from './views/alexa.js';
import * as discoveryView from './views/discovery.js';
import * as studioView from './views/studio.js';
import * as pluginsView from './views/plugins.js';
import * as aiView from './views/ai.js';
import * as givenergyView from './views/givenergy.js';
import * as givPortalView from './views/givportal.js';
import * as wifiView from './views/wifi.js';
import * as watchedView from './views/watched.js';
import * as recoveryView from './views/recovery.js';
import * as settingsView from './views/settings.js';

window.__heliosErrors = [];
window.addEventListener('error', (event) => window.__heliosErrors.push(String(event.message || event.error)));
window.addEventListener('unhandledrejection', (event) =>
  window.__heliosErrors.push(String((event.reason && event.reason.message) || event.reason))
);

const VIEWS = {
  dashboard: dashboardView,
  devices: devicesView,
  alexa: alexaView,
  discovery: discoveryView,
  studio: studioView,
  plugins: pluginsView,
  ai: aiView,
  givenergy: givenergyView,
  givportal: givPortalView,
  wifi: wifiView,
  watched: watchedView,
  recovery: recoveryView,
  settings: settingsView,
};

const TITLES = {
  dashboard: 'Dashboards',
  devices: 'Devices',
  alexa: 'Alexa',
  discovery: 'Discovery',
  studio: 'Widget Studio',
  plugins: 'Plugins',
  ai: 'Helios AI',
  givenergy: 'GivEnergy',
  givportal: 'GivEnergy portal',
  wifi: 'WiFi',
  watched: 'Watched',
  recovery: 'Recovery Centre',
  settings: 'Settings',
};

let currentCleanup = null;
const bus = { telemetry: new Set(), alerts: new Set(), mqtt: new Set(), stream: new Set(), ai: new Set() };

function emit(topic, payload) {
  for (const listener of bus[topic] || []) {
    try {
      listener(payload);
    } catch (error) {
      console.error('[helios] event listener failed', error);
    }
  }
}

function on(topic, callback) {
  const set = bus[topic] || (bus[topic] = new Set());
  set.add(callback);
  return () => set.delete(callback);
}

function params() {
  return new URLSearchParams(window.location.search);
}

/* ------------------------------------------------------------- widget context */

function notConfigured(message) {
  return h(
    'div',
    { class: 'stack' },
    h('div', { class: 'hint' }, message),
    h('button', { class: 'ghost small', onclick: () => openNav('devices') }, 'Open devices')
  );
}

function contextSummary() {
  const snapshot = App.telemetry || {};
  const devices = (App.state ? App.state.devices : []).map((device) => {
    const entry = (snapshot.devices || {})[device.id];
    return {
      name: device.name,
      type: device.type,
      plugin: device.pluginId,
      ok: entry ? entry.ok : null,
      error: entry ? entry.error : null,
      state: entry ? entry.state : null,
      checkedAt: entry ? entry.checkedAt : null,
    };
  });
  return JSON.stringify(
    {
      devices,
      alerts: (snapshot.alerts || []).slice(0, 8),
      summary: snapshot.summary || {},
      ai: { model: App.ai.model, reachable: App.ai.reachable },
      dashboards: (App.state ? App.state.dashboards : []).map((dashboard) => `${dashboard.name} (${dashboard.widgets.length} widgets)`),
    },
    null,
    1
  ).slice(0, 6000);
}

async function runCommand(deviceId, commandId, args) {
  try {
    let result = await api.devices.command(deviceId, commandId, args || {});
    if (result && result.needsConfirmation) {
      const proceed = await confirmDialog(result.prompt, { okLabel: 'Proceed', danger: true });
      if (!proceed) return { ok: false, cancelled: true };
      const token = await api.confirm(result.confirmationKind, result.confirmationTarget, result.prompt);
      result = await api.devices.command(deviceId, commandId, args || {}, token.token);
    }
    if (result && result.ok && result.action === 'open-web' && result.url) {
      try {
        await api.openExternal(result.url);
        toast(`Opened ${result.url}`, 'ok');
      } catch (error) {
        toast(error.message, 'error');
      }
      return result;
    }
    if (result && result.ok) toast(result.message || 'Command sent', 'ok');
    else if (result && !result.cancelled) toast(result.error || 'Command failed', 'error');
    return result;
  } catch (error) {
    toast(error.message, 'error');
    return { ok: false, error: error.message };
  }
}

function widgetCtxBase() {
  return {
    api,
    editMode: false,
    device: deviceById,
    plugin: pluginById,
    status: telemetryFor,
    history: () => (App.telemetry && App.telemetry.history) || {},
    alerts: () => (App.telemetry && App.telemetry.alerts) || [],
    aiStatus: () => App.ai,
    onTelemetry: (fn) => on('telemetry', fn),
    onAlerts: (fn) => on('alerts', fn),
    onMqtt: (fn) => on('mqtt', fn),
    onStream: (fn) => on('stream', fn),
    onAi: (fn) => on('ai', fn),
    runCommand,
    promptArgs,
    notConfigured,
    toast,
    confirmDialog,
    contextSummary,
    editWidget: (widget, refresh) => editWidget(widget, refresh),
    removeWidget: (widget, refresh) => removeWidget(widget, refresh),
    popoutWidget: (widget) => api.windows.popout((activeDashboard() || {}).id, widget.id),
    addWidget: () => {},
  };
}

function editWidget(widget, refresh) {
  studioView.openWidgetEditor(widget, refresh || (() => renderView('dashboard')), (activeDashboard() || {}).id);
}

async function removeWidget(widget, refresh) {
  const dashboard = activeDashboard();
  if (!dashboard) return;
  const confirmed = await confirmDialog(`Remove “${widget.title}” from this dashboard?`);
  if (!confirmed) return;
  try {
    const state = await api.widgets.remove(dashboard.id, widget.id);
    setState(state, 'widget-remove');
    if (refresh) refresh();
  } catch (error) {
    toast(error.message, 'error');
  }
}

/* ------------------------------------------------------------------- views */

function openNav(name) {
  if (VIEWS[name]) renderView(name);
}

/* A watched entry says "Sky" or "Fire TV": open the tile for that device on
   whichever dashboard holds it (the Media dashboard, usually), highlighting it
   for a moment. With no such tile the device row in Devices is highlighted. */
async function showWatchedDevice(kind) {
  const pluginId = kind === 'tv' ? 'androidtv' : 'sky';
  const devices = (App.state ? App.state.devices : []).filter((device) => device.pluginId === pluginId);
  const device = devices.find((entry) => entry.enabled !== false) || devices[0] || null;
  const wants = kind === 'tv' ? ['media', 'skyinput'] : ['skyinput', 'media'];
  let found = null;
  for (const wanted of wants) {
    for (const dashboard of (App.state ? App.state.dashboards : []) || []) {
      const widget = (dashboard.widgets || []).find(
        (entry) => entry.kind === wanted && (wanted === 'skyinput' || !device || entry.deviceId === device.id)
      );
      if (widget) {
        found = { dashboard, widget };
        break;
      }
    }
    if (found) break;
  }
  if (found) {
    if (!App.state.ui || App.state.ui.activeDashboardId !== found.dashboard.id) {
      try {
        App.state.ui = await api.ui.update({ activeDashboardId: found.dashboard.id });
      } catch (error) {
        toast(error.message, 'error');
      }
    }
    renderView('dashboard');
    setTimeout(() => {
      const card = document.querySelector(`[data-widget-id="${found.widget.id}"]`);
      if (!card) return;
      card.classList.add('linked-flash');
      card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setTimeout(() => card.classList.remove('linked-flash'), 3200);
    }, 150);
    return;
  }
  renderView('devices');
  if (device) setTimeout(() => devicesView.focusDevice(device.id), 120);
}

function renderView(name) {
  if (currentCleanup) {
    try {
      currentCleanup();
    } catch (error) {
      console.error('[helios] view cleanup failed', error);
    }
  }
  currentCleanup = null;
  App.view = name;
  const host = document.getElementById('view');
  clear(host);
  document.querySelectorAll('[data-nav]').forEach((button) => {
    button.classList.toggle('active', button.dataset.nav === name);
  });
  const title = document.getElementById('view-title');
  if (title) title.textContent = TITLES[name] || name;
  App.widgetCtx.editMode = Boolean(App.editMode);
  try {
    const cleanup = VIEWS[name].render(host, appApi);
    if (typeof cleanup === 'function') currentCleanup = cleanup;
  } catch (error) {
    console.error('[helios] view failed', error);
    window.__heliosErrors.push(`${name}: ${error.message}`);
    host.append(
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-body stack' }, h('strong', null, `${TITLES[name] || name} could not render`), h('div', { class: 'widget-error' }, error.message), h('button', { class: 'ghost', onclick: () => renderView('dashboard') }, 'Back to dashboards'))
      )
    );
  }
  api.ui.update({ lastView: name }).catch(() => {});
  updateChrome();
  host.scrollTop = 0;
}

function hydrate(data) {
  App.state = data.state;
  App.catalog = data.catalog;
  App.plugins = data.plugins;
  App.pluginDiagnostics = data.pluginDiagnostics;
  App.auth = data.auth;
  App.telemetry = data.telemetry;
  App.ai = data.ai;
  App.discovery = data.discovery;
  App.metrics = data.metrics;
  App.appInfo = data.app;
  App.secrets = data.secrets;
  App.widgetCtx = widgetCtxBase();
  applyTheme(App.state.settings, App.state.themeTokens);
  updateChrome();
}

const appApi = {
  reload: async (full) => {
    try {
      if (full) {
        hydrate(await api.bootstrap());
      } else {
        setState(await api.state(), 'reload');
      }
      renderView(App.view || 'dashboard');
    } catch (error) {
      toast(error.message, 'error');
    }
  },
  get widgetCtx() {
    return App.widgetCtx;
  },
  toggleFullscreen: () => toggleFullscreen(),
  fitToScreen: () => fitToScreen(),
  editWidget,
  removeWidget,
  openNav,
  contextSummary,
  renderLock: () => maybeLock(),
};

function updateChrome() {
  if (!App.state) return;
  const authPill = document.getElementById('status-auth');
  if (authPill) {
    authPill.textContent = App.auth.locked ? 'locked' : App.auth.role;
    authPill.className = `pill ${App.auth.locked ? 'bad' : App.auth.role === 'owner' ? 'ok' : 'warn'}`;
  }
  const aiPill = document.getElementById('status-ai');
  if (aiPill) {
    aiPill.textContent = App.ai && App.ai.reachable ? 'AI online' : 'AI offline';
    aiPill.className = `pill ${App.ai && App.ai.reachable ? 'ok' : 'warn'}`;
  }
  const metrics = document.getElementById('status-metrics');
  if (metrics) {
    const m = App.metrics || {};
    metrics.textContent = [
      `${App.state.devices.length} devices · ${App.state.dashboards.length} dashboards`,
      `${App.state.widgetTemplates.length} templates · ${m.memoryMb || '—'} MB`,
    ].join('\n');
    metrics.style.whiteSpace = 'pre-line';
  }
}

/* ------------------------------------------------------------------- shell */

function syncFullscreenButton(fullscreen) {
  const button = document.getElementById('btn-fullscreen');
  if (!button) return;
  button.textContent = fullscreen ? 'Exit full screen' : 'Fullscreen';
  button.title = fullscreen ? 'Leave full screen (F11)' : 'Toggle full screen (F11)';
  button.setAttribute('aria-pressed', fullscreen ? 'true' : 'false');
}

async function toggleFullscreen() {
  try {
    const result = await api.windows.toggleFullscreen();
    syncFullscreenButton(Boolean(result && result.fullscreen));
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function fitToScreen() {
  try {
    const result = await api.windows.fitToScreen();
    if (result && result.fullscreen) toast('Full screen already fills this monitor', 'ok');
    else toast('Helios fitted to this monitor', 'ok');
  } catch (error) {
    toast(error.message, 'error');
  }
}

function bindShell() {
  for (const button of document.querySelectorAll('[data-nav]')) {
    button.addEventListener('click', () => renderView(button.dataset.nav));
  }
  document.getElementById('btn-command')?.addEventListener('click', openPalette);
  document.getElementById('btn-fullscreen')?.addEventListener('click', toggleFullscreen);
  document.getElementById('btn-fit')?.addEventListener('click', fitToScreen);
  document.getElementById('btn-new-window')?.addEventListener('click', () => api.windows.newWindow());
  document.getElementById('btn-watched-file')?.addEventListener('click', () => watchedView.chooseHistoryFile());
  document.addEventListener('helios:open-device', (event) => {
    const kind = event && event.detail && event.detail.kind;
    if (kind === 'sky' || kind === 'tv') showWatchedDevice(kind).catch((error) => toast(error.message, 'error'));
  });
  document.addEventListener('helios:open-watched', () => openNav('watched'));
  api.events.fullscreen?.((state) => syncFullscreenButton(Boolean(state && state.fullscreen)));
  document.getElementById('btn-theme-toggle')?.addEventListener('click', async () => {
    const { THEME_PRESETS, themeMeta } = await import('./theme.js');
    const next = themeMeta(App.state.settings.theme).mode === 'light' ? 'dark' : 'light';
    const preset = THEME_PRESETS[next];
    App.state.settings.theme = next;
    App.state.themeTokens = { ...preset };
    applyTheme(App.state.settings, preset);
    try {
      await api.theme.update(preset, next);
      toast(`${themeMeta(next).name} theme applied`, 'ok');
    } catch (error) {
      toast(error.message, 'error');
    }
    renderView(App.view);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'F11') {
      event.preventDefault();
      toggleFullscreen();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      fitToScreen();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      openPalette();
    }
  });
  document.addEventListener('helios:rerender', () => renderView(App.view));
}

function buildCommands() {
  const commands = [
    ...Object.keys(VIEWS).map((name) => ({ label: `Go to ${TITLES[name]}`, kind: 'navigate', run: () => renderView(name) })),
    { label: 'Add a widget to this dashboard', kind: 'action', run: () => studioView.openWidgetPicker((activeDashboard() || {}).id, () => renderView('dashboard')) },
    { label: 'Add a device manually', kind: 'action', run: () => devicesView.openDeviceEditor(null, () => appApi.reload()) },
    { label: 'Fit Helios to this monitor', kind: 'action', run: fitToScreen },
    { label: 'Scan the network', kind: 'action', run: () => renderView('discovery') },
    { label: 'Choose the watch history file', kind: 'action', run: () => watchedView.chooseHistoryFile() },
    { label: 'Export a backup', kind: 'action', run: async () => { const result = await api.recovery.export(); toast(`Backup written to ${result.file}`, 'ok'); } },
    { label: 'Toggle light / dark theme', kind: 'action', run: () => document.getElementById('btn-theme-toggle').click() },
    { label: 'Toggle full screen (F11)', kind: 'action', run: toggleFullscreen },
    { label: 'Build today’s AI briefing', kind: 'action', run: async () => { renderView('ai'); const result = await api.ai.briefing(); App.chat.push({ role: 'assistant', content: result.text }); renderView('ai'); } },
    { label: 'Lock Helios', kind: 'action', run: async () => { App.auth = await api.auth.lock(); updateChrome(); maybeLock(); } },
    { label: 'Run diagnostics', kind: 'action', run: () => renderView('recovery') },
  ];
  return commands;
}

function openPalette() {
  const root = document.getElementById('modal-root');
  const input = h('input', { type: 'search', placeholder: 'Type a view or an action…', 'aria-label': 'Command palette' });
  const list = h('div', { class: 'palette-list', role: 'listbox' });
  const commands = buildCommands();
  let filtered = commands;
  let index = 0;

  const draw = () => {
    clear(list);
    filtered.slice(0, 40).forEach((command, position) => {
      list.append(
        h(
          'button',
          {
            class: `palette-item ${position === index ? 'active' : ''}`,
            role: 'option',
            onclick: () => {
              close();
              command.run();
            },
          },
          h('span', null, command.label),
          h('span', { class: 'kind' }, command.kind)
        )
      );
    });
    if (!filtered.length) list.append(h('div', { class: 'hint', style: { padding: '12px' } }, 'No matching command.'));
  };

  const close = () => {
    root.hidden = true;
    clear(root);
    document.removeEventListener('keydown', onKey, true);
  };

  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      index = Math.min(filtered.length - 1, index + 1);
      draw();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      index = Math.max(0, index - 1);
      draw();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const command = filtered[index];
      if (command) {
        close();
        command.run();
      }
    }
  };

  input.addEventListener('input', () => {
    const term = input.value.toLowerCase().trim();
    filtered = term ? commands.filter((command) => command.label.toLowerCase().includes(term)) : commands;
    index = 0;
    draw();
  });

  root.hidden = false;
  clear(root);
  root.append(h('div', { class: 'palette' }, input, list));
  root.onclick = (event) => {
    if (event.target === root) close();
  };
  document.addEventListener('keydown', onKey, true);
  draw();
  setTimeout(() => input.focus(), 20);
}

/* --------------------------------------------------------------- lock screen */

function maybeLock() {
  if (!App.auth || !App.auth.locked) return;
  const pin = h('input', { type: 'password', placeholder: 'Local PIN', autocomplete: 'off' });
  const message = h('div', { class: 'hint' }, 'Helios is locked. Enter your local PIN to continue as owner.');
  const attempt = async () => {
    try {
      const result = await api.auth.unlock(pin.value);
      if (result.ok) {
        App.auth = result.auth;
        closeModal();
        updateChrome();
        toast('Unlocked', 'ok');
        renderView(App.view);
      } else {
        message.textContent = result.error || 'Incorrect PIN';
        pin.value = '';
        pin.focus();
      }
    } catch (error) {
      message.textContent = error.message;
    }
  };
  pin.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') attempt();
  });
  openModal({
    title: 'Helios is locked',
    body: h('div', { class: 'stack' }, message, pin),
    footer: h('div', { style: { display: 'flex', gap: '8px' } }, h('button', { class: 'primary', onclick: attempt }, 'Unlock')),
    onClose: () => {
      if (App.auth.locked) setTimeout(maybeLock, 200);
    },
  });
}

/* -------------------------------------------------------------------- wire */

function wireEvents() {
  api.events.telemetry((payload) => {
    if (!payload || !payload.device) return;
    setTelemetryFor(payload.device);
    emit('telemetry', payload.device);
  });
  api.events.telemetrySummary((summary) => {
    App.telemetry.summary = summary;
    updateChrome();
  });
  api.events.alert((alert) => {
    addAlert(alert);
    emit('alerts', alert);
    if (alert && alert.severity && alert.severity !== 'info') toast(alert.message, alert.severity === 'critical' ? 'error' : undefined);
  });
  api.events.discovery((progress) => {
    App.discovery.running = progress.phase !== 'done' && progress.phase !== 'error';
    App.discovery.progress = progress;
  });
  api.events.mqtt((message) => emit('mqtt', message));
  api.events.stream((message) => emit('stream', message));
  api.events.auth((auth) => {
    App.auth = auth;
    updateChrome();
    if (auth.locked) maybeLock();
  });
  api.events.plugins((plugins) => {
    App.plugins = plugins;
    if (App.view === 'plugins') renderView('plugins');
  });
  api.events.stateChanged(() => appApi.reload(true));
}

/* -------------------------------------------------------------------- boot */

function showShell() {
  const splash = document.getElementById('boot-splash');
  const shell = document.getElementById('app-shell');
  if (shell) shell.hidden = false;
  if (splash) {
    splash.classList.add('fade');
    setTimeout(() => splash.remove(), 260);
  }
}

function renderPopout() {
  document.body.style.overflow = 'auto';
  const shell = document.getElementById('app-shell');
  if (shell) {
    shell.hidden = false;
    shell.style.gridTemplateColumns = 'minmax(0, 1fr)';
    const sidebar = document.getElementById('sidebar');
    if (sidebar) sidebar.style.display = 'none';
    const topbar = document.querySelector('.topbar');
    if (topbar) topbar.style.display = 'none';
  }
  const query = params();
  const widgetId = query.get('widgetId');
  const dashboardId = query.get('dashboardId');
  const host = document.getElementById('view');
  host.style.height = '100vh';
  host.style.padding = '10px';
  clear(host);
  if (widgetId) {
    const dashboard = App.state.dashboards.find((entry) => entry.id === dashboardId) || activeDashboard();
    const widget = dashboard && dashboard.widgets.find((entry) => entry.id === widgetId);
    if (!widget) {
      host.append(h('div', { class: 'empty' }, 'That widget no longer exists.'));
      return;
    }
    const card = h(
      'article',
      { class: 'widget', style: { height: '100%' } },
      h('div', { class: 'widget-head' }, h('span', { class: 'widget-title' }, widget.title || widget.kind)),
      h('div', { class: 'widget-body' })
    );
    const instance = renderBody(widget.kind, card.querySelector('.widget-body'), widget, Object.assign({}, App.widgetCtx, { dashboardId: dashboard.id }));
    card.querySelector('.widget-body').append(instance.el);
    host.append(card);
    return;
  }
  renderView('dashboard');
}

async function boot() {
  if (!window.helios) {
    document.body.innerHTML = '<div style="padding:32px;font-family:Segoe UI;color:var(--text)">Helios could not reach its secure bridge. Reinstall or run from the project folder.</div>';
    return;
  }
  try {
    const data = await api.bootstrap();
    hydrate(data);
    wireEvents();
    bindShell();
    showShell();
    if (params().get('popout') === '1') {
      renderPopout();
    } else {
      App.view = App.state.ui.lastView && VIEWS[App.state.ui.lastView] ? App.state.ui.lastView : 'dashboard';
      renderView(App.view);
    }
    if (App.auth && App.auth.locked) maybeLock();
    window.__heliosReady = true;
    const bootMs = Math.round(performance.now());
    window.__heliosBootMs = bootMs;
    if (window.__heliosErrors.length) console.warn('[helios] boot warnings', window.__heliosErrors);
  } catch (error) {
    window.__heliosErrors.push(`boot: ${error.message}`);
    document.getElementById('boot-splash')?.remove();
    document.body.append(
      h(
        'div',
        { style: { padding: '32px', 'font-family': 'Segoe UI, sans-serif', color: 'var(--text)' } },
        h('h1', { style: { 'font-weight': '300' } }, 'Helios could not start'),
        h('p', { style: { color: 'var(--muted)' } }, error.message),
        h('p', { style: { color: 'var(--muted)', 'font-size': '12px' } }, 'Check data/logs and the Recovery Centre documentation. The state file is never overwritten without a snapshot.')
      )
    );
  }
}

boot();
