/* Client-side state cache with change notification. */
const listeners = new Set();

export const App = {
  ready: false,
  state: null,
  catalog: null,
  plugins: [],
  pluginDiagnostics: null,
  auth: { role: 'viewer', permissions: {} },
  telemetry: { devices: {}, alerts: [], summary: {}, history: {} },
  ai: { reachable: false, models: [], detail: '' },
  discovery: { running: false, last: null, progress: null },
  view: 'dashboard',
  editMode: false,
  metrics: null,
  appInfo: null,
  secrets: null,
  errors: [],
  chat: [],
};

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notify(reason) {
  for (const listener of listeners) {
    try {
      listener(reason || 'change');
    } catch (error) {
      App.errors.push(error.message);
      console.error('[helios] listener failed', error);
    }
  }
}

export function setState(next, reason) {
  if (!next) return App.state;
  App.state = next;
  notify(reason);
  return App.state;
}

export function activeDashboard() {
  if (!App.state) return null;
  return App.state.dashboards.find((dashboard) => dashboard.id === App.state.ui.activeDashboardId) || App.state.dashboards[0] || null;
}

export function deviceById(id) {
  if (!App.state) return null;
  return App.state.devices.find((device) => device.id === id) || null;
}

export function pluginById(id) {
  return App.plugins.find((plugin) => plugin.id === id) || null;
}

export function can(permission) {
  return Boolean(App.auth && App.auth.permissions && App.auth.permissions[permission]);
}

export function telemetryFor(deviceId) {
  return (App.telemetry.devices && App.telemetry.devices[deviceId]) || null;
}

export function setTelemetryFor(entry) {
  if (!entry || !entry.deviceId) return;
  App.telemetry.devices[entry.deviceId] = entry;
  notify('telemetry');
}

export function addAlert(alert) {
  if (!alert) return;
  App.telemetry.alerts.unshift(alert);
  if (App.telemetry.alerts.length > 80) App.telemetry.alerts.length = 80;
  notify('alerts');
}
