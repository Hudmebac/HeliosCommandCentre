'use strict';
/**
 * IPC surface.
 *
 * Every channel is explicit — there is no generic "run this in main" bridge.
 * Each handler validates its payload, checks a permission, and records an audit
 * entry. Destructive device commands require a single-use confirmation token
 * created by a separate call, so a stray click cannot power something off.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ipcMain, shell, BrowserWindow, clipboard, dialog } = require('electron');
const windowManager = require('./window');
const { saveScreenshot } = require('./screenshots');
const watchHealth = require('./watchhealth');
const schema = require('../shared/schema');
const { findDuplicate } = require('../shared/device-address');
const { renderDiscoveryReport } = require('./report');
const alexaSkills = require('../shared/alexa-skills');
const alexa = require('./alexa');
const ezvizCloud = require('./plugins/ezviz-cloud');
const reverse = require('./reverse');
const connectivity = require('./connectivity');
const inventory = require('./inventory');
const rea = require('./rea');
const { DEVICE_TYPES } = schema;

const MAX_SCAN_TIMEOUT = 30;

function createIpcLayer(container) {
  const {
    store, audit, auth, secrets, mqtt, datasource, telemetry, ai, recovery, alexaAccount, givenergy,
    wifiLog, watchedLog, skyInput, tvTimeline, skyTracker, paths, getWindows, reloadPlugins, appMetrics,
  } = container;

  // Resolve the registry dynamically: enabling user plugins swaps the instance.
  const registry = new Proxy({}, {
    get(_target, property) {
      const current = container.registry;
      const value = current[property];
      return typeof value === 'function' ? value.bind(current) : value;
    },
  });

  const pendingConfirmations = new Map();
  const mqttSubscriptions = new Map();
  const streamStops = new Map();
  const discoveryState = { running: false, startedAt: null, lastReport: null };

  function send(channel, payload) {
    for (const window of getWindows()) {
      if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
    }
  }

  function assertTrusted(event) {
    const url = event.senderFrame ? event.senderFrame.url : '';
    if (!url.startsWith('app://helios/') && !url.startsWith('file://')) {
      const error = new Error('IPC rejected: untrusted sender');
      error.code = 'EUNTRUSTED';
      throw error;
    }
  }

  /* Registering through this wrapper hands each handler its channel name, so
     audit rows read "device:add" instead of the handler function source. */
  function expose(channel, listener) {
    ipcMain.handle(channel, (event, payload) => listener(event, payload, channel));
  }

  function guard(permission, action, label) {
    return async (event, payload, channel) => {
      assertTrusted(event);
      const role = auth.require(permission);
      const actionName = String(label || channel || 'ipc').replace(/^helios:/, '');
      try {
        const result = await action(payload || {}, event, role);
        audit.append({ role, action: actionName, target: (payload && (payload.id || payload.deviceId || payload.dashboardId)) || '', result: 'ok', detail: summarise(payload) });
        return result;
      } catch (error) {
        audit.append({ role: auth.role(), action: actionName, target: (payload && (payload.id || payload.deviceId)) || '', result: 'error', detail: { error: error.message } });
        throw error;
      }
    };
  }

  function summarise(payload) {
    if (!payload || typeof payload !== 'object') return '';
    const keys = Object.keys(payload).slice(0, 8);
    const out = {};
    for (const key of keys) {
      if (/password|secret|token|pin/i.test(key)) out[key] = '[redacted]';
      else if (typeof payload[key] === 'object') out[key] = '[object]';
      else out[key] = payload[key];
    }
    return out;
  }

  function updateState(mutator, reason) {
    return store.update(mutator, { reason });
  }

  function findDashboard(state, id) {
    const dashboard = state.dashboards.find((entry) => entry.id === id);
    if (!dashboard) throw new Error('dashboard not found');
    return dashboard;
  }

  function findDevice(state, id) {
    const device = state.devices.find((entry) => entry.id === id);
    if (!device) throw new Error('device not found');
    return device;
  }

  function validateHost(host) {
    const value = String(host || '').trim();
    if (!value) throw new Error('host is required');
    if (value.length > 255) throw new Error('host is too long');
    if (!/^[a-z0-9.\-:%[\]]+$/i.test(value)) throw new Error('host contains invalid characters');
    return value;
  }

  function assertSafeUrl(url, allowProtocols) {
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      throw new Error('invalid URL');
    }
    const allowed = allowProtocols || ['http:', 'https:'];
    if (!allowed.includes(parsed.protocol)) throw new Error(`protocol ${parsed.protocol} is not allowed here`);
    if (parsed.hostname === '169.254.169.254') throw new Error('cloud metadata endpoints are blocked');
    return parsed.href;
  }

  function makeContext(device) {
    return {
      http: require('./http'),
      secrets,
      settings: store.get().settings,
      mqtt,
      log: (message) => container.log(message),
      saveDeviceSecret(currentDevice, label, value) {
        const meta = secrets.set(label, value, { scope: `device:${currentDevice.id}` });
        updateState((state) => {
          const target = state.devices.find((entry) => entry.id === currentDevice.id);
          if (target) target.credentialId = meta.id;
        }, 'device-pairing-key');
        return meta.id;
      },
      patchDevice(deviceId, patch) {
        updateState((state) => {
          const target = state.devices.find((entry) => entry.id === deviceId);
          if (target) Object.assign(target, patch);
        }, 'device-patch');
      },
    };
  }

  /**
   * Trial and error: ask every specific plugin to probe the host, keep the best
   * answer and store it on the device. No manual plugin choice is ever needed.
   */
  async function autoDetect(device) {
    const detector = require('./detect');
    const detection = await detector.detect(device, registry, makeContext(device));
    const previousPluginId = device.pluginId || '';
    const current = previousPluginId ? registry.get(previousPluginId) : null;
    let currentOk = false;
    if (current) {
      try {
        const probe = await registry.probe(device, makeContext(device));
        currentOk = Boolean(probe && probe.ok);
      } catch {
        currentOk = false;
      }
    }

    /* Rules, in order: a working adapter is kept; a recognised adapter that
       reads real identity may replace it; a weak "something answered HTTP"
       guess never can. */
    const best = detection.best;
    let outcome;
    if (!best) outcome = currentOk ? 'kept' : 'unmatched';
    else if (best.pluginId === previousPluginId) outcome = 'confirmed';
    else if (!currentOk) outcome = 'applied';
    else outcome = best.score >= 75 ? 'switched' : 'kept';

    const apply = outcome === 'applied' || outcome === 'switched';
    const identity = (best && best.info) || {};
    let updated = device;
    if (best) {
      const result = updateState((state) => {
        const target = state.devices.find((entry) => entry.id === device.id);
        if (!target) return;
        if (apply) {
          target.pluginId = best.pluginId;
          target.autoDetected = {
            pluginId: best.pluginId,
            pluginName: best.pluginName,
            score: best.score,
            at: new Date().toISOString(),
            outcome,
            identity: {
              model: identity.model || '',
              friendlyName: identity.friendlyName || '',
              manufacturer: identity.manufacturer || '',
            },
          };
        }
        if (!target.model && identity.model) target.model = String(identity.model);
        if (!target.manufacturer && identity.manufacturer) target.manufacturer = String(identity.manufacturer);
        // A stale "auto-detected" badge that points at a different plugin than
        // the device uses is worse than none: drop it once detection disagrees.
        if (!apply && target.autoDetected && target.autoDetected.pluginId !== target.pluginId) delete target.autoDetected;
      }, 'device-detect');
      updated = result.state.devices.find((entry) => entry.id === device.id) || device;
    }
    if (apply) {
      audit.append({
        role: auth.role(), action: 'device.detect', target: device.id, result: 'ok',
        detail: { plugin: best.pluginId, previous: previousPluginId, score: best.score, outcome, type: device.type || '' },
      });
    }
    return {
      detection: Object.assign({}, detection, { outcome, previousPluginId, currentOk }),
      device: updated,
    };
  }

  /**
   * Persist the dashboard of identified items. Stable widget ids mean a rebuild
   * updates the cards in place; the dashboard only becomes active when it is
   * first created, so a later rebuild does not move the user's screen.
   */
  function buildInventoryDashboard() {
    const planned = inventory.plan(store.get().devices, (id) => registry.get(id));
    const result = updateState((state) => {
      const next = schema.sanitiseDashboard(planned);
      const existing = state.dashboards.find((entry) => entry.id === planned.id);
      if (existing) Object.assign(existing, next, { updatedAt: new Date().toISOString() });
      else {
        state.dashboards.push(next);
        state.ui.activeDashboardId = planned.id;
      }
    }, 'inventory-build');
    const dashboard = result.state.dashboards.find((entry) => entry.id === planned.id) || null;
    return {
      dashboardId: planned.id,
      widgets: dashboard ? dashboard.widgets.length : 0,
      devices: new Set(planned.widgets.map((widget) => widget.deviceId)).size,
    };
  }

  function emitTelemetry(entry, at) {
    send('helios:telemetry', { device: entry, at });
  }

  function issueConfirmation(kind, target, prompt) {
    const token = crypto.randomBytes(18).toString('hex');
    pendingConfirmations.set(token, { kind, target, prompt, expires: Date.now() + 120000 });
    // Drop expired tokens so the map cannot grow.
    for (const [key, value] of pendingConfirmations) if (value.expires < Date.now()) pendingConfirmations.delete(key);
    return { token, expiresInSec: 120, prompt };
  }

  function consumeConfirmation(token, kind, target) {
    const entry = pendingConfirmations.get(String(token || ''));
    if (!entry) return false;
    if (entry.expires < Date.now()) {
      pendingConfirmations.delete(token);
      return false;
    }
    if (entry.kind !== kind || String(entry.target) !== String(target)) return false;
    pendingConfirmations.delete(token);
    return true;
  }

  function devicePayload(device) {
    const plugin = device.pluginId ? registry.get(device.pluginId) : null;
    return Object.assign({}, device, {
      pluginName: plugin ? plugin.name : device.pluginId || 'unassigned',
      capabilities: plugin ? plugin.capabilities || [] : [],
      limitations: plugin ? plugin.limitations || [] : ['No plugin assigned'],
      status: telemetry.getDevice(device.id),
    });
  }

  // ---------------------------------------------------------------- app

  expose('helios:app:bootstrap', guard('app.read', async () => {
    const state = store.get();
    return {
      app: {
        name: schema.APP_NAME,
        version: container.appVersion,
        dataDir: paths.DATA_DIR,
        versions: {
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          node: process.versions.node,
        },
      },
      state,
      catalog: {
        deviceTypes: DEVICE_TYPES,
        widgetKinds: schema.WIDGET_KINDS,
        alexaSkills: alexaSkills.SKILLS,
        alexaCategories: alexaSkills.CATEGORIES,
        grid: { columns: schema.GRID_COLUMNS, minW: schema.MIN_WIDGET_W, minH: schema.MIN_WIDGET_H },
        tileSizes: schema.TILE_SIZE_PRESETS,
      },
      plugins: registry.list(),
      pluginDiagnostics: registry.diagnostics(),
      auth: auth.snapshot(),
      secrets: secrets.diagnose(),
      telemetry: telemetry.snapshot(),
      ai: await ai.status(),
      discovery: { running: discoveryState.running, last: discoveryState.lastReport },
      metrics: appMetrics(),
    };
  }));

  expose('helios:app:state:get', guard('app.read', async () => store.get()));

  expose('helios:app:settings:update', guard('config.write', async (payload) => {
    const patch = schema.isPlainObject(payload.patch) ? payload.patch : {};
    if (patch.netScan && schema.isPlainObject(patch.netScan.names)) {
      const names = {};
      for (const [key, value] of Object.entries(patch.netScan.names).slice(0, 512)) {
        const address = String(key).trim().slice(0, 64);
        const name = String(value || '').trim().slice(0, 80);
        if (address && name) names[address] = name;
      }
      patch.netScan.names = names;
    }
    const result = updateState((state) => {
      state.settings = Object.assign(state.settings, patch);
      if (patch.ai) state.settings.ai = Object.assign(state.settings.ai || {}, patch.ai);
      if (patch.netScan) state.settings.netScan = Object.assign(state.settings.netScan || {}, patch.netScan);
      if (patch.webEmbeds) state.settings.webEmbeds = Object.assign(state.settings.webEmbeds || {}, patch.webEmbeds);
    }, 'settings-update');
    if (patch.telemetryIntervalMs) telemetry.setIntervalMs(patch.telemetryIntervalMs);
    return result.state.settings;
  }));

  expose('helios:app:theme:update', guard('config.write', async (payload) => {
    const tokens = schema.isPlainObject(payload.tokens) ? payload.tokens : {};
    return updateState((state) => {
      state.themeTokens = Object.assign(state.themeTokens, tokens);
      if (payload.theme) state.settings.theme = payload.theme;
    }, 'theme-update').state.themeTokens;
  }));

  expose('helios:app:ui:update', guard('app.read', async (payload) => {
    return updateState((state) => {
      if (payload.activeDashboardId) state.ui.activeDashboardId = String(payload.activeDashboardId);
      if (typeof payload.sidebarCollapsed === 'boolean') state.ui.sidebarCollapsed = payload.sidebarCollapsed;
      if (payload.lastView) state.ui.lastView = String(payload.lastView).slice(0, 40);
      if (payload.givenergyPortalUrl) {
        /* Only the portal's own origin: this URL is loaded in a webview. */
        const portal = schema.portalUrl(payload.givenergyPortalUrl);
        if (portal) state.ui.givenergyPortalUrl = portal;
      }
      if (typeof payload.givenergyLocalHost === 'string') {
        state.ui.givenergyLocalHost = payload.givenergyLocalHost.trim().slice(0, 120);
      }
      if (schema.isPlainObject(payload.givenergyTariff)) state.ui.givenergyTariff = payload.givenergyTariff;
      if (typeof payload.givenergyTab === 'string') state.ui.givenergyTab = payload.givenergyTab.slice(0, 20);
      if (typeof payload.wifiDir === 'string') state.ui.wifiDir = payload.wifiDir.trim().slice(0, 260);
      if (typeof payload.watchedDir === 'string') state.ui.watchedDir = payload.watchedDir.trim().slice(0, 260);
      if (typeof payload.watchedPublishDir === 'string') state.ui.watchedPublishDir = payload.watchedPublishDir.trim().slice(0, 260);
      if (typeof payload.skyHost === 'string') state.ui.skyHost = payload.skyHost.trim().slice(0, 120);
    }, 'ui-update').state.ui;
  }));

  expose('helios:app:metrics', guard('app.read', async () => appMetrics()));

  expose('helios:app:confirm:create', guard('app.read', async (payload) => {
    const kind = String(payload.kind || 'action').slice(0, 40);
    const target = String(payload.target || '').slice(0, 120);
    return issueConfirmation(kind, target, String(payload.prompt || 'Are you sure?').slice(0, 240));
  }));

  expose('helios:app:open-external', guard('app.read', async (payload) => {
    const url = assertSafeUrl(payload.url, ['http:', 'https:']);
    await shell.openExternal(url);
    return { opened: url };
  }));

  expose('helios:clipboard:write', guard('app.read', async (payload) => {
    const text = String(payload.text || '').slice(0, 4096);
    if (!text) throw new Error('nothing to copy');
    clipboard.writeText(text);
    return { ok: true };
  }));

  // ---------------------------------------------------------- dashboards

  expose('helios:dashboard:create', guard('dashboard.write', async (payload) => {
    const created = updateState((state) => {
      const base = payload.cloneOf ? state.dashboards.find((entry) => entry.id === payload.cloneOf) : null;
      const dashboard = schema.sanitiseDashboard({
        id: schema.uid('dash'),
        name: payload.name || (base ? `${base.name} copy` : 'New dashboard'),
        icon: payload.icon || (base ? base.icon : '◇'),
        description: payload.description || (base ? base.description : ''),
        widgets: base ? base.widgets.map((widget) => Object.assign({}, widget, { id: schema.uid('w') })) : [],
      });
      state.dashboards.push(dashboard);
      state.ui.activeDashboardId = dashboard.id;
    }, 'dashboard-create');
    return created.state;
  }));

  expose('helios:dashboard:update', guard('dashboard.write', async (payload) => {
    const result = updateState((state) => {
      const dashboard = findDashboard(state, payload.id);
      if (payload.patch && typeof payload.patch.name === 'string') dashboard.name = payload.patch.name.slice(0, 80);
      if (payload.patch && typeof payload.patch.description === 'string') dashboard.description = payload.patch.description.slice(0, 280);
      if (payload.patch && typeof payload.patch.icon === 'string') dashboard.icon = payload.patch.icon.slice(0, 4);
      if (payload.patch && Array.isArray(payload.patch.widgets)) {
        dashboard.widgets = payload.patch.widgets.map(schema.sanitiseWidget);
      }
      dashboard.updatedAt = new Date().toISOString();
    }, 'dashboard-update');
    return result.state;
  }));

  expose('helios:dashboard:delete', guard('dashboard.write', async (payload) => {
    const result = updateState((state) => {
      if (state.dashboards.length <= 1) throw new Error('at least one dashboard must remain');
      state.dashboards = state.dashboards.filter((entry) => entry.id !== payload.id);
      if (state.ui.activeDashboardId === payload.id) state.ui.activeDashboardId = state.dashboards[0].id;
    }, 'dashboard-delete');
    return result.state;
  }));

  expose('helios:dashboard:export', guard('app.read', async (payload) => {
    const state = store.get();
    const dashboard = findDashboard(state, payload.id);
    const bundle = {
      kind: 'helios-dashboard',
      schemaVersion: schema.SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      dashboard: { ...dashboard, widgets: dashboard.widgets.map((widget) => ({ ...widget, deviceId: '' })) },
    };
    const file = path.join(paths.EXPORT_DIR, `dashboard-${dashboard.name.replace(/[^a-z0-9]+/gi, '-')}-${Date.now()}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(bundle, null, 1), 'utf8');
    return { file, bundle };
  }));

  expose('helios:dashboard:import', guard('dashboard.write', async (payload) => {
    let bundle = payload.bundle;
    if (!bundle && payload.file) {
      const file = String(payload.file);
      bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    if (!bundle || bundle.kind !== 'helios-dashboard' || !bundle.dashboard) throw new Error('not a Helios dashboard file');
    const created = updateState((state) => {
      const dashboard = schema.sanitiseDashboard(
        Object.assign({}, bundle.dashboard, {
          id: schema.uid('dash'),
          name: `${bundle.dashboard.name || 'Imported'} (imported)`,
        })
      );
      state.dashboards.push(dashboard);
      state.ui.activeDashboardId = dashboard.id;
    }, 'dashboard-import');
    return created.state;
  }));

  // ------------------------------------------------------------- widgets

  expose('helios:widget:add', guard('dashboard.write', async (payload) => {
    const result = updateState((state) => {
      const dashboard = findDashboard(state, payload.dashboardId);
      dashboard.widgets = schema.flowWidgets(dashboard.widgets);
      const widget = schema.sanitiseWidget(payload.widget || { kind: 'label' });
      const slot = schema.firstFreeSlot(dashboard.widgets, widget.w, widget.h);
      widget.x = slot.x;
      widget.y = slot.y;
      dashboard.widgets.push(widget);
      dashboard.updatedAt = new Date().toISOString();
    }, 'widget-add');
    return result.state;
  }));

  expose('helios:widget:update', guard('dashboard.write', async (payload) => {
    const result = updateState((state) => {
      const dashboard = findDashboard(state, payload.dashboardId);
      const index = dashboard.widgets.findIndex((widget) => widget.id === payload.widgetId);
      if (index < 0) throw new Error('widget not found');
      const merged = Object.assign({}, dashboard.widgets[index], payload.patch || {});
      if (payload.patch && payload.patch.config) {
        merged.config = Object.assign({}, dashboard.widgets[index].config, payload.patch.config);
      }
      dashboard.widgets[index] = schema.sanitiseWidget(merged);
      const patch = payload.patch || {};
      if (['x', 'y', 'w', 'h'].some((key) => Object.prototype.hasOwnProperty.call(patch, key))) {
        dashboard.widgets = schema.flowWidgets(dashboard.widgets);
      }
      dashboard.updatedAt = new Date().toISOString();
    }, 'widget-update');
    return result.state;
  }));

  expose('helios:widget:move', guard('dashboard.write', async (payload) => {
    const result = updateState((state) => {
      const source = findDashboard(state, payload.dashboardId);
      const target = findDashboard(state, payload.targetDashboardId);
      schema.moveWidgetBetweenDashboards(source, target, payload.widgetId);
      source.updatedAt = new Date().toISOString();
      target.updatedAt = source.updatedAt;
    }, 'widget-move');
    return result.state;
  }));

  expose('helios:widget:remove', guard('dashboard.write', async (payload) => {
    const result = updateState((state) => {
      const dashboard = findDashboard(state, payload.dashboardId);
      dashboard.widgets = dashboard.widgets.filter((widget) => widget.id !== payload.widgetId);
      dashboard.updatedAt = new Date().toISOString();
    }, 'widget-remove');
    datasource.clear(payload.widgetId);
    const stop = streamStops.get(payload.widgetId);
    if (stop) {
      stop();
      streamStops.delete(payload.widgetId);
    }
    return result.state;
  }));

  expose('helios:templates:save', guard('dashboard.write', async (payload) => {
    const result = updateState((state) => {
      const widget = schema.sanitiseWidget(payload.widget || {});
      state.widgetTemplates.push({
        id: schema.uid('tpl'),
        name: String(payload.name || widget.title || 'Widget template').slice(0, 80),
        widget,
        createdAt: new Date().toISOString(),
      });
    }, 'template-save');
    return result.state.widgetTemplates;
  }));

  expose('helios:templates:delete', guard('dashboard.write', async (payload) => {
    return updateState((state) => {
      state.widgetTemplates = state.widgetTemplates.filter((template) => template.id !== payload.id);
    }, 'template-delete').state.widgetTemplates;
  }));

  // ------------------------------------------------------------- devices

  expose('helios:device:add', guard('device.configure', async (payload) => {
    const input = payload.device || {};
    const type = DEVICE_TYPES.find((entry) => entry.id === input.type) || DEVICE_TYPES[DEVICE_TYPES.length - 1];
    const device = schema.sanitiseDevice(
      Object.assign({}, input, {
        host: input.host ? validateHost(input.host) : '',
        port: input.port ? Number(input.port) : type.defaultPort || 0,
        pluginId: input.pluginId || type.plugin,
      })
    );
    if (!device.host && !device.baseUrl) throw new Error('a host or base URL is required');
    if (device.baseUrl) assertSafeUrl(device.baseUrl, ['http:', 'https:', 'mqtt:', 'mqtts:']);

    let credentialId = device.credentialId;
    if (payload.credential && (payload.credential.username || payload.credential.password || payload.credential.token)) {
      const value =
        payload.credential.token && !payload.credential.username
          ? payload.credential.token
          : JSON.stringify({ username: payload.credential.username || '', password: payload.credential.password || '' });
      const meta = secrets.set(`${device.name} credential`, value, { scope: `device:${device.id}` });
      credentialId = meta.id;
    }

    const result = updateState((state) => {
      const duplicate = findDuplicate(state.devices, device);
      if (duplicate) {
        throw new Error(
          `${duplicate.name} already uses ${device.baseUrl || `${device.host}${device.port ? `:${device.port}` : ''}`}. Edit that device instead, or give this one a different port.`
        );
      }
      state.devices.push(Object.assign(device, { credentialId }));
    }, 'device-add');
    const saved = result.state.devices.find((entry) => entry.id === device.id);
    // Never return the secret; only the device record.
    return { device: devicePayload(saved), state: result.state };
  }));

  expose('helios:device:ezviz:import', guard('device.configure', async (payload) => {
    const username = String(payload.username || '').trim();
    const password = String(payload.password || '');
    const mfaCode = String(payload.mfaCode || '').trim();
    const region = String(payload.region || 'apiieu.ezvizlife.com').trim().slice(0, 120);
    if (!username || !password) throw new Error('EZVIZ account email and password are required');

    const accountContext = {
      http: require('./http'),
      secrets,
      settings: store.get().settings,
      mqtt,
      log: (message) => container.log(message),
    };
    const accountDevice = {
      id: 'ezviz-account-import',
      name: 'EZVIZ account',
      capabilities: { ezvizCloud: true, ezvizRegion: region },
    };
    const result = await ezvizCloud.list(accountDevice, accountContext, { username, password, mfaCode });
    if (!result.ok) {
      const error = new Error(result.error || 'EZVIZ login failed');
      error.code = result.mfa ? 'EZVIZ_MFA' : 'EZVIZ_LOGIN';
      throw error;
    }
    const cameras = result.devices.filter((camera) => camera.camera);
    if (!cameras.length) throw new Error('The EZVIZ account is signed in but has no cameras.');

    const meta = secrets.set('EZVIZ account', JSON.stringify({ username, password }), { scope: 'ezviz-account' });
    let created = 0;
    let updated = 0;
    const saved = updateState((state) => {
      for (const camera of cameras) {
        const bySerial = state.devices.find(
          (device) => device.pluginId === 'ezviz' && device.capabilities && device.capabilities.ezvizSerial === camera.serial
        );
        if (bySerial) {
          bySerial.credentialId = meta.id;
          bySerial.host = camera.localIp || bySerial.host || '';
          bySerial.port = camera.rtspPort || bySerial.port || 80;
          bySerial.model = camera.model || bySerial.model;
          bySerial.manufacturer = 'EZVIZ';
          bySerial.capabilities = Object.assign({}, bySerial.capabilities, {
            ezvizCloud: true,
            ezvizSerial: camera.serial,
            ezvizRegion: region,
          });
          updated += 1;
          continue;
        }
        const device = schema.sanitiseDevice({
          name: camera.name || `EZVIZ ${camera.serial}`,
          type: 'camera',
          pluginId: 'ezviz',
          host: camera.localIp || '',
          port: camera.rtspPort || 80,
          manufacturer: 'EZVIZ',
          model: camera.model || '',
          credentialId: meta.id,
          notes: 'Imported from the EZVIZ account. Cloud status and PTZ use the account; local RTSP still needs the camera verification code.',
          capabilities: { ezvizCloud: true, ezvizSerial: camera.serial, ezvizRegion: region },
        });
        const duplicate = findDuplicate(state.devices, device);
        if (duplicate) {
          duplicate.credentialId = meta.id;
          duplicate.capabilities = Object.assign({}, duplicate.capabilities, {
            ezvizCloud: true,
            ezvizSerial: camera.serial,
            ezvizRegion: region,
          });
          updated += 1;
        } else {
          state.devices.push(device);
          created += 1;
        }
      }
    }, 'ezviz-import');
    audit.append({
      role: auth.role(),
      action: 'device.ezviz.import',
      target: 'EZVIZ account',
      result: 'ok',
      detail: { cameras: cameras.length, created, updated },
    });
    return {
      created,
      updated,
      cameras: cameras.map((camera) => ({ serial: camera.serial, name: camera.name, online: camera.online })),
      state: saved.state,
    };
  }));

  expose('helios:device:update', guard('device.configure', async (payload) => {
    const patch = Object.assign({}, payload.patch || {});
    delete patch.credentialId;
    const result = updateState((state) => {
      const device = findDevice(state, payload.deviceId);
      const next = Object.assign({}, device, patch);
      if (patch.host) next.host = validateHost(patch.host);
      if (!next.pluginId) next.pluginId = (DEVICE_TYPES.find((entry) => entry.id === next.type) || {}).plugin || null;
      const duplicate = findDuplicate(state.devices, next, device.id);
      if (duplicate) {
        throw new Error(`${duplicate.name} already uses ${next.baseUrl || `${next.host}${next.port ? `:${next.port}` : ''}`}. Edit that device instead.`);
      }
      Object.assign(device, next);
    }, 'device-update');
    return result.state;
  }));

  expose('helios:device:remove', guard('device.configure', async (payload) => {
    const before = store.get().devices.find((entry) => entry.id === payload.deviceId);
    const result = updateState((state) => {
      state.devices = state.devices.filter((entry) => entry.id !== payload.deviceId);
      for (const dashboard of state.dashboards) {
        for (const widget of dashboard.widgets) if (widget.deviceId === payload.deviceId) widget.deviceId = '';
      }
    }, 'device-remove');
    if (before && before.credentialId) {
      const shared = store.get().devices.some(
        (device) => device.id !== payload.deviceId && device.credentialId === before.credentialId
      );
      if (!shared) secrets.remove(before.credentialId);
    }
    return result.state;
  }));

  expose('helios:device:reverse-engineer', guard('device.control', async (payload) => {
    const analysis = await reverse.analyse(payload, { http: require('./http') });
    audit.append({
      role: auth.role(), action: 'device.reverse-engineer', target: analysis.base,
      result: analysis.reachable ? 'ok' : 'error',
      detail: { probed: analysis.probed.length, controls: analysis.commands.length },
    });
    return analysis;
  }));

  expose('helios:device:pair', guard('device.control', async (payload) => {
    const device = findDevice(store.get(), payload.deviceId);
    const result = await registry.pair(device, makeContext(device), payload.code || '');
    audit.append({
      role: auth.role(),
      action: payload.code ? 'device.pair.complete' : 'device.pair.start',
      target: device.id,
      result: result && result.ok ? 'ok' : 'error',
      detail: { plugin: device.pluginId, error: result && result.error },
    });
    return result;
  }));

  expose('helios:device:connectivity', guard('device.control', async (payload) => {
    let device = findDevice(store.get(), payload.deviceId);
    const report = await connectivity.diagnose(device);
    // Say plainly whether Helios itself can drive this device, not just whether
    // a port is open. A reachable host that is not paired is a different fix.
    let plugin = registry.get(device.pluginId);
    let probeResult = null;
    if (plugin) {
      try {
        probeResult = await registry.probe(device, makeContext(device));
      } catch (error) {
        probeResult = { ok: false, error: error.message };
      }
    }
    let detection = null;
    // A silent host cannot be identified — do not spend five seconds per plugin
    // guessing at a television that is simply switched off.
    if (report.summary.reachable && (payload.detect === true || !probeResult || !probeResult.ok)) {
      const run = await autoDetect(device);
      if (run.detection.best) {
        device = run.device;
        detection = run.detection;
        plugin = registry.get(device.pluginId);
        try {
          probeResult = await registry.probe(device, makeContext(device));
        } catch (error) {
          probeResult = { ok: false, error: error.message };
        }
      }
    }
    report.control = {
      pluginId: device.pluginId || '',
      pluginName: plugin ? plugin.name : '',
      canPair: Boolean(plugin && (plugin.pairing === true || typeof plugin.pair === 'function')),
      paired: Boolean(device.credentialId),
      reachable: Boolean(probeResult && probeResult.ok),
      identity: (probeResult && probeResult.info) || null,
      error: (probeResult && probeResult.error) || '',
    };
    audit.append({
      role: auth.role(), action: 'device.connectivity', target: device.id,
      result: report.summary.reachable ? 'ok' : 'error',
      detail: { open: report.summary.openPorts.length, web: report.summary.webPorts.length, upnp: Boolean(report.upnp), paired: report.control.paired, plugin: device.pluginId },
    });
    report.detection = detection
      ? {
          applied: device.pluginId,
          outcome: detection.outcome,
          previousPluginId: detection.previousPluginId,
          best: detection.best ? { pluginId: detection.best.pluginId, pluginName: detection.best.pluginName, score: detection.best.score, pairing: detection.best.pairing } : null,
          tried: detection.candidates.map((entry) => entry.pluginId),
        }
      : null;
    return report;
  }));

  expose('helios:device:detect', guard('device.configure', async (payload) => {
    const device = findDevice(store.get(), payload.deviceId);
    const run = await autoDetect(device);
    return {
      best: run.detection.best,
      candidates: run.detection.candidates.map((entry) => ({ pluginId: entry.pluginId, pluginName: entry.pluginName, score: entry.score, pairing: entry.pairing, confident: entry.confident })),
      outcome: run.detection.outcome,
      previousPluginId: run.detection.previousPluginId,
      applied: run.device.pluginId || '',
      paired: Boolean(run.device.credentialId),
      deviceId: run.device.id,
    };
  }));

  expose('helios:device:detect:all', guard('device.configure', async () => {
    const devices = store.get().devices.slice();
    const results = [];
    for (const device of devices) {
      try {
        const run = await autoDetect(device);
        results.push({
          deviceId: device.id,
          name: device.name,
          ok: Boolean(run.detection.best),
          pluginId: run.device.pluginId || '',
          outcome: run.detection.outcome,
          pluginName: run.detection.best ? run.detection.best.pluginName : '',
          error: run.detection.best ? '' : 'no plugin recognised this host',
        });
      } catch (error) {
        results.push({ deviceId: device.id, name: device.name, ok: false, pluginId: device.pluginId || '', pluginName: '', error: error.message });
      }
    }
    const builtInventory = buildInventoryDashboard();
    return {
      checked: results.length,
      matched: results.filter((entry) => entry.ok).length,
      results,
      inventory: builtInventory,
    };
  }));

  expose('helios:inventory:build', guard('dashboard.write', async () => buildInventoryDashboard()));

  // --------------------------------------------------------- givenergy cloud
  /* The key is written here, never read back: the renderer sends a candidate
     and only gets metadata in return. */
  expose('helios:givenergy:status', guard('app.read', async () => givenergy.read()));
  expose('helios:givenergy:key:status', guard('app.read', async () => givenergy.keyStatus()));
  expose('helios:givenergy:key:save', guard('credentials.write', async (payload) =>
    givenergy.saveKey(payload && payload.apiKey)));
  expose('helios:givenergy:key:verify', guard('app.read', async () => givenergy.verifyKey()));
  expose('helios:givenergy:key:clear', guard('credentials.write', async () => givenergy.clearKey()));
  /* Control writes go to the cloud only: the local register block is read-only. */
  expose('helios:givenergy:control:state', guard('app.read', async (payload) =>
    givenergy.controlState(payload && payload.section)));
  expose('helios:givenergy:battery:save', guard('config.write', async (payload) =>
    givenergy.saveBatteryOptions(payload && payload.options)));
  expose('helios:givenergy:preset:save', guard('config.write', async (payload) =>
    givenergy.savePreset(payload && payload.presetId, payload && payload.settings)));
  expose('helios:givenergy:solar:set', guard('config.write', async (payload) =>
    givenergy.setSolarCharging(Boolean(payload && payload.enabled))));
  expose('helios:givenergy:ev:command', guard('config.write', async (payload) =>
    givenergy.evCommand(payload && payload.command, payload && payload.data)));
  // Local control writes straight to the dongle's holding registers, so it
  // costs none of the token's 48 calls a day.
  expose('helios:givenergy:local:state', guard('app.read', async () => givenergy.localControl()));
  expose('helios:givenergy:local:confirm', guard('config.write', async () => givenergy.confirmLocalControl()));
  expose('helios:givenergy:local:enable', guard('config.write', async (payload) =>
    givenergy.enableLocalControl(Boolean(payload && payload.enabled))));
  expose('helios:givenergy:local:charge', guard('config.write', async (payload) =>
    givenergy.localSaveCharge(payload && payload.values)));
  expose('helios:givenergy:local:battery', guard('config.write', async (payload) =>
    givenergy.localSaveBattery(payload && payload.values)));
  // The managed values can also be published to the portal itself, which is
  // the cloud path and does spend the token's daily calls.
  expose('helios:givenergy:publish', guard('config.write', async (payload) =>
    givenergy.publishSettings(payload && payload.values)));
  expose('helios:givenergy:publish:cost', guard('app.read', async () => givenergy.publishCost()));
  // A tariff is arithmetic on the numbers entered: no request, no token.
  expose('helios:givenergy:tariff', guard('app.read', async (payload) =>
    givenergy.tariffCost(payload && payload.values)));
  expose('helios:givenergy:flows', guard('app.read', async (payload) =>
    givenergy.flowUsage(payload && payload.values)));
  // The supplier's tariffs come from its own open API, so no key and no call
  // against the GivEnergy allowance; the rates stay the user's to edit.
  expose('helios:givenergy:supplier:list', guard('app.read', async () => givenergy.suppliers()));
  expose('helios:givenergy:supplier:tariffs', guard('app.read', async (payload) =>
    givenergy.supplierTariffs(payload && payload.values)));
  expose('helios:givenergy:supplier:rates', guard('app.read', async (payload) =>
    givenergy.supplierRates(payload && payload.values)));

  expose('helios:rea:status', guard('app.read', async () => rea.status()));

  expose('helios:rea:analyse', guard('config.write', async (payload) => {
    const result = await rea.analyse(payload || {});
    audit.append({
      role: auth.role(),
      action: 'rea.analyse',
      target: String((payload && (payload.path || payload.url)) || '').slice(0, 240),
      result: result.ok ? 'ok' : 'error',
      detail: { kind: payload && payload.kind, error: result.ok ? undefined : result.error },
    });
    return result;
  }));

  expose('helios:device:probe', guard('device.control', async (payload) => {
    let device = findDevice(store.get(), payload.deviceId);
    // Probe the assigned plugin first. Only when that fails (or the user asked
    // for a fresh detection) does the trial-and-error sweep run.
    let result = device.pluginId ? await registry.probe(device, makeContext(device)) : null;
    let detection = null;
    if (!result || !result.ok || payload.detect === true) {
      const run = await autoDetect(device);
      device = run.device;
      detection = run.detection;
      if (run.detection.outcome === 'applied' || run.detection.outcome === 'switched') {
        const retry = await registry.probe(device, makeContext(device));
        if (retry) result = retry;
      }
    }
    if (!result) {
      result = {
        ok: false,
        error: device.pluginId ? 'the plugin did not return a probe result' : 'no plugin is assigned and no adapter recognised this host',
      };
    }
    const toolMissing = result && !result.ok && /not found on PATH|not installed|command not found|ENOENT/i.test(String(result.error || ''));
    if (toolMissing) {
      const http = require('./http');
      const scheme = device.secure ? 'https' : 'http';
      const target = device.baseUrl || scheme + '://' + device.host + (device.port ? ':' + device.port : '');
      const primary = await http.request(target, { timeoutMs: 4000 });
      const upnpUrl = device.host ? scheme + '://' + device.host + ':8008/' : '';
      const upnp = upnpUrl ? await http.request(upnpUrl, { timeoutMs: 4000 }) : null;
      result = Object.assign({}, result, {
        toolMissing: true,
        reachability: {
          target: { url: target, ok: Boolean(primary && primary.ok), status: (primary && primary.status) || 0 },
          upnp: upnp ? { url: upnpUrl, ok: Boolean(upnp.ok), status: (upnp && upnp.status) || 0 } : null,
        },
        hint: 'A tool this plugin needs is not installed: ' + (result.error || 'unknown tool') + '. The HTTP checks show whether the device itself answers.',
      });
    }
    audit.append({ role: auth.role(), action: 'device.probe', target: device.id, result: result && result.ok ? 'ok' : 'error', detail: { plugin: device.pluginId, error: result && result.error, toolMissing } });
    if (detection) {
      result = Object.assign({}, result, {
        detection: {
          applied: device.pluginId,
          best: detection.best ? { pluginId: detection.best.pluginId, pluginName: detection.best.pluginName, score: detection.best.score, pairing: detection.best.pairing } : null,
          tried: detection.candidates.map((entry) => entry.pluginId),
        },
      });
    }
    return result;
  }));

  expose('helios:device:status', guard('device.control', async (payload) => {
    const device = findDevice(store.get(), payload.deviceId);
    const result = await registry.status(device, makeContext(device));
    return result;
  }));

  expose('helios:device:command', guard('device.control', async (payload) => {
    const state = store.get();
    const device = findDevice(state, payload.deviceId);
    let capability = registry.capability(device.pluginId, payload.commandId);
    if (!capability) {
      // Reverse-engineered GET controls live on the device, not in the plugin.
      const storedCommands = device.capabilities && Array.isArray(device.capabilities.httpCommands) ? device.capabilities.httpCommands : [];
      const stored = storedCommands.find((entry) => entry && entry.id === payload.commandId);
      if (stored) capability = { id: stored.id, label: stored.label || stored.id, destructive: false };
    }
    if (!capability) throw new Error('this device has no "' + payload.commandId + '" capability');
    if (capability.destructive) {
      auth.require('device.destructive');
      const confirmed = consumeConfirmation(payload.confirmationToken, 'device-command', `${device.id}:${payload.commandId}`);
      if (!confirmed) {
        return {
          ok: false,
          needsConfirmation: true,
          prompt: capability.confirm || `Run "${capability.label}" on ${device.name}?`,
          confirmationKind: 'device-command',
          confirmationTarget: `${device.id}:${payload.commandId}`,
        };
      }
    }
    const result = await registry.command(device, makeContext(device), payload.commandId, payload.args || {});
    audit.append({
      role: auth.role(),
      action: `device.command.${payload.commandId}`,
      target: device.id,
      result: result && result.ok ? 'ok' : 'error',
      detail: { destructive: Boolean(capability.destructive), error: result && result.error },
    });
    if (result && result.ok) telemetry.runOnce({ deviceId: device.id });
    return result;
  }));

  expose('helios:device:apps', guard('device.control', async (payload) => {
    const device = findDevice(store.get(), payload.deviceId);
    return registry.apps(device, makeContext(device));
  }));

  expose('helios:device:screen', guard('device.control', async (payload) => {
    const device = findDevice(store.get(), payload.deviceId);
    return registry.screen(device, makeContext(device));
  }));

  /* Keep a shot on disk so it can be opened and shared. A black frame is
     refused: an HDMI input or DRM video never reaches the framebuffer, so the
     file would only ever be a black rectangle. */
  expose('helios:device:snapshot', guard('device.control', async (payload) => {
    const device = findDevice(store.get(), payload.deviceId);
    const shot = await registry.screen(device, makeContext(device));
    const saved = saveScreenshot(shot, {
      folder: path.join(paths.DATA_DIR, 'screenshots'),
      name: device.name,
    });
    if (saved.ok) {
      audit.append({
        role: auth.role(),
        action: 'device.snapshot',
        target: device.id,
        result: 'ok',
        detail: { file: saved.file, bytes: saved.bytes },
      });
    }
    return saved;
  }));

  expose('helios:device:credential:set', guard('credentials.write', async (payload) => {
    const state = store.get();
    const device = findDevice(state, payload.deviceId);
    const credential = payload.credential || {};
    const value =
      credential.token && !credential.username
        ? String(credential.token)
        : JSON.stringify({ username: String(credential.username || ''), password: String(credential.password || '') });
    if (!value || value === '{"username":"","password":""}') throw new Error('credential is empty');
    const meta = secrets.set(`${device.name} credential`, value, { scope: `device:${device.id}`, id: device.credentialId || undefined });
    updateState((next) => {
      const target = next.devices.find((entry) => entry.id === device.id);
      if (target) target.credentialId = meta.id;
    }, 'credential-set');
    audit.append({ role: auth.role(), action: 'credential.set', target: device.id, result: 'ok', detail: { scheme: meta.scheme } });
    return { credential: { id: meta.id, label: meta.label, scheme: meta.scheme } };
  }));

  expose('helios:device:credential:clear', guard('credentials.write', async (payload) => {
    const device = findDevice(store.get(), payload.deviceId);
    if (device.credentialId) secrets.remove(device.credentialId);
    updateState((state) => {
      const target = state.devices.find((entry) => entry.id === device.id);
      if (target) target.credentialId = '';
    }, 'credential-clear');
    return { cleared: true };
  }));

  // ----------------------------------------------------------- discovery

  expose('helios:alexa:guide', guard('app.read', async (payload) =>
    alexa.guideFor(findDevice(store.get(), payload.deviceId))
  ));

  expose('helios:alexa:account:status', guard('app.read', async () => alexaAccount.status()));

  expose('helios:alexa:account:connect', guard('credentials.write', async (payload) => {
    const result = alexaAccount.connect({
      email: payload.email,
      password: payload.password,
      amazonPage: payload.amazonPage,
    });
    audit.append({
      role: auth.role(),
      action: 'alexa.account.connect',
      target: 'Amazon Alexa account',
      result: result.state === 'error' ? 'error' : 'ok',
      detail: { amazonPage: result.amazonPage, state: result.state },
    });
    return result;
  }));

  expose('helios:alexa:account:disconnect', guard('credentials.write', async () => alexaAccount.disconnect()));
  expose('helios:alexa:account:sync', guard('device.control', async () => alexaAccount.syncDevices()));
  expose('helios:alexa:account:refresh', guard('device.control', async (payload) => {
    await alexaAccount.refreshStates(payload && payload.deviceIds);
    return alexaAccount.status();
  }));
  expose('helios:alexa:account:command', guard('device.control', async (payload) => {
    const result = await alexaAccount.command(payload.deviceId, payload.action, payload.value);
    return result;
  }));

  expose('helios:alexa:groups:save', guard('device.configure', async (payload) => alexaAccount.saveGroup(payload || {})));
  expose('helios:alexa:groups:remove', guard('device.configure', async (payload) =>
    alexaAccount.removeGroup(payload && payload.groupId)
  ));
  expose('helios:alexa:groups:command', guard('device.control', async (payload) =>
    alexaAccount.groupCommand(payload && payload.groupId, payload && payload.action, payload && payload.value)
  ));
  expose('helios:alexa:voice', guard('device.control', async (payload) =>
    alexaAccount.voice(payload && payload.text)
  ));
  expose('helios:alexa:listen', guard('device.control', async () => alexaAccount.listen()));

  expose('helios:alexa:assign', guard('device.configure', async (payload) => {
    if (!payload.deviceId) throw new Error('deviceId is required');
    const skill = payload.skillId ? alexaSkills.skillById(String(payload.skillId)) : null;
    if (payload.skillId && !skill) throw new Error('unknown Alexa skill');
    const result = updateState((state) => {
      alexa.applySkill(findDevice(state, payload.deviceId), skill);
    }, skill ? 'alexa-skill-assign' : 'alexa-skill-clear');
    return result.state;
  }));

  expose('helios:discovery:scan', guard('device.configure', async (payload) => {
    if (discoveryState.running) throw new Error('a discovery scan is already running');
    discoveryState.running = true;
    discoveryState.startedAt = new Date().toISOString();
    send('helios:discovery:progress', { phase: 'start', message: 'Discovery started' });
    try {
      const settings = store.get().settings;
      const discovery = require('./discovery');
      const report = await discovery.discover({
        subnet: payload.subnet || settings.netScan.subnet || undefined,
        timeoutSec: Math.min(MAX_SCAN_TIMEOUT, Number(payload.timeoutSec) || settings.discoveryTimeoutSec),
        deep: payload.deep === true,
        ports: discovery.parsePortList(payload.ports || settings.netScan.ports),
        onProgress: (progress) => send('helios:discovery:progress', progress),
      });
      report.startedAt = discoveryState.startedAt;
      discoveryState.lastReport = report;
      discoveryState.running = false;
      send('helios:discovery:progress', { phase: 'done', message: `${report.summary.responsive} responsive hosts` });
      audit.append({
        role: auth.role(), action: 'discovery.scan', target: report.subnet, result: 'ok',
        detail: { hosts: report.summary.responsive, deep: report.deep },
      });
      return report;
    } catch (error) {
      discoveryState.running = false;
      send('helios:discovery:progress', { phase: 'error', message: error.message });
      throw error;
    }
  }));

  expose('helios:discovery:report', guard('app.read', async (payload) => {
    const report = payload.report || discoveryState.lastReport;
    if (!report) throw new Error('no discovery report available');
    const file = path.join(paths.EXPORT_DIR, `discovery-report-${Date.now()}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, renderDiscoveryReport(report), 'utf8');
    return { file, bytes: fs.statSync(file).size };
  }));

  // ------------------------------------------------------------- data

  expose('helios:data:read', guard('app.read', async (payload) => {
    const widget = schema.sanitiseWidget(payload.widget || {});
    return datasource.read(widget, { force: payload.force === true });
  }));

  expose('helios:data:snapshot', guard('app.read', async (payload) => {
    const url = assertSafeUrl(payload.url, ['http:', 'https:']);
    return datasource.snapshotUrl(url, { allowSelfSigned: payload.allowSelfSigned !== false });
  }));

  expose('helios:mqtt:subscribe', guard('app.read', async (payload) => {
    const brokerUrl = String(payload.brokerUrl || '');
    const topic = String(payload.topic || '');
    if (!/^mqtts?:\/\//.test(brokerUrl)) throw new Error('only mqtt:// and mqtts:// brokers are supported');
    if (!topic || topic.length > 300) throw new Error('topic is required');
    const key = `${brokerUrl}|${topic}`;
    if (mqttSubscriptions.has(key)) return { ok: true, reused: true };
    const result = await mqtt.subscribe(brokerUrl, topic, null, (receivedTopic, message) => {
      send('helios:mqtt:message', { brokerUrl, topic: receivedTopic, payload: message, at: Date.now() });
    });
    if (!result.ok) return result;
    mqttSubscriptions.set(key, result.unsubscribe);
    return { ok: true };
  }));

  expose('helios:mqtt:unsubscribe', guard('app.read', async (payload) => {
    const key = `${payload.brokerUrl}|${payload.topic}`;
    const unsubscribe = mqttSubscriptions.get(key);
    if (unsubscribe) unsubscribe();
    mqttSubscriptions.delete(key);
    return { ok: true };
  }));

  expose('helios:stream:start', guard('app.read', async (payload) => {
    const widget = schema.sanitiseWidget(payload.widget || {});
    if (streamStops.has(widget.id)) return { ok: true, reused: true };
    const stop = datasource.startWebSocket(
      widget,
      (data) => send('helios:stream:data', { widgetId: widget.id, data }),
      (error) => send('helios:stream:data', { widgetId: widget.id, error })
    );
    streamStops.set(widget.id, stop);
    return { ok: true };
  }));

  expose('helios:stream:stop', guard('app.read', async (payload) => {
    const stop = streamStops.get(payload.widgetId);
    if (stop) stop();
    streamStops.delete(payload.widgetId);
    return { ok: true };
  }));

  expose('helios:data:network', guard('app.read', async (payload) => {
    const handshake = require('./discovery');
    const netprobe = require('./netprobe');
    const host = validateHost(payload.host);
    const ports = handshake.parsePortList(payload.ports);
    const started = Date.now();
    const results = await netprobe.scanPorts(host, ports.length ? ports : [80], { concurrency: 8, timeoutMs: 900 });
    const open = results.filter((result) => result.open);
    return {
      host,
      reachable: open.length > 0,
      latencyMs: open.length ? Math.min(...open.map((result) => result.ms)) : null,
      ports: results,
      ms: Date.now() - started,
    };
  }));

  expose('helios:wifi:history', guard('app.read', async (payload) => {
    const state = store.get();
    return wifiLog.read({ dir: payload.dir || state.ui.wifiDir });
  }));

  expose('helios:youtube:history', guard('app.read', async (payload) => {
    const state = store.get();
    return watchedLog.read({ dir: payload.dir || state.ui.watchedDir });
  }));

  /* Folder search: find the export instead of typing a path. Without a root
     the search covers the export folder, its drive and the home folder. */
  expose('helios:youtube:folders', guard('app.read', async (payload) => {
    const state = store.get();
    return watchedLog.searchFolders(Object.assign({}, payload || {}, { around: (payload && payload.around) || state.ui.watchedDir }));
  }));

  /* The two watched folders for the dialogs: a remembered publish folder that
     has gone away (a temp folder from an earlier run) is cleared here. */
  expose('helios:watched:dirs', guard('app.read', async () => {
    const state = store.get();
    const publishDir = String(state.ui.watchedPublishDir || '').trim();
    let publishExists = false;
    if (publishDir) {
      try {
        publishExists = fs.statSync(publishDir).isDirectory();
      } catch {
        publishExists = false;
      }
    }
    if (publishDir && !publishExists) {
      updateState((next) => { next.ui.watchedPublishDir = ''; }, 'watched-dirs');
      return { watchedDir: state.ui.watchedDir, publishDir: '', publishExists: false, cleared: publishDir };
    }
    return { watchedDir: state.ui.watchedDir, publishDir, publishExists };
  }));

  /* Publish the whole list and a readable history page into a folder the owner
     defines, then read both files back to confirm the write. */
  expose('helios:youtube:publish', guard('app.read', async (payload) => {
    const state = store.get();
    const dir = String((payload && payload.dir) || state.ui.watchedPublishDir || '').trim();
    const result = watchedLog.publish({ dir, source: (payload && payload.source) || state.ui.watchedDir });
    const remember = !(payload && payload.remember === false);
    if (remember && result.ok && dir && dir !== state.ui.watchedPublishDir) {
      updateState((next) => { next.ui.watchedPublishDir = dir.slice(0, 260); }, 'watched-publish');
    }
    audit.append({
      role: auth.role(),
      action: 'watched.publish',
      target: dir || 'none',
      result: result.ok ? 'ok' : 'failed',
      detail: { count: result.count, days: result.days, verified: result.verified, error: result.error || undefined },
    });
    return result;
  }));

  /* Native folder picker for the publish folder. */
  expose('helios:watched:choose', guard('app.read', async () => {
    const parent = (getWindows() || [])[0] || BrowserWindow.getFocusedWindow();
    const picked = parent
      ? await dialog.showOpenDialog(parent, { title: 'Choose a folder', properties: ['openDirectory', 'createDirectory'] })
      : await dialog.showOpenDialog({ title: 'Choose a folder', properties: ['openDirectory', 'createDirectory'] });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    return { ok: true, dir: picked.filePaths[0] };
  }));

  /* "On the Sky input" is the Fire TV's front window plus the puck's
     reachability; the HDMI picture itself is never capturable. */
  expose('helios:sky:now', guard('app.read', async (payload) => {
    const state = store.get();
    const tv = state.devices.find((device) => device.pluginId === 'androidtv' && device.host);
    const puck = state.devices.find((device) => device.pluginId === 'sky' && device.host);
    return skyInput.read({
      serial: tv ? `${tv.host}:${tv.port || 5555}` : '',
      skyHost: (payload && payload.skyHost) || (puck && puck.host) || state.ui.skyHost || '',
    });
  }));

  expose('helios:tv:timeline', guard('app.read', async (payload) =>
    tvTimeline.read({ since: payload && payload.since })));

  expose('helios:sky:devices', guard('app.read', async () => skyTracker.read()));

  expose('helios:sky:scan', guard('device.configure', async () => {
    const result = await skyTracker.scanNow();
    audit.append({
      role: auth.role(),
      action: 'sky.scan',
      target: 'LAN',
      result: 'ok',
      detail: { units: result.total, online: result.online },
    });
    return result;
  }));

  /* Sky input time against export entries: has the history stopped recording? */
  expose('helios:youtube:health', guard('app.read', async () => {
    const state = store.get();
    return watchHealth.evaluate({
      report: watchedLog.read({ dir: state.ui.watchedDir }),
      timeline: tvTimeline.read({}),
    });
  }));

  expose('helios:data:action', guard('device.control', async (payload) => {
    const httpClient = require('./http');
    if (payload.transport === 'mqtt') {
      const brokerUrl = String(payload.brokerUrl || '');
      if (!/^mqtts?:\/\//.test(brokerUrl)) throw new Error('an mqtt:// or mqtts:// broker URL is required');
      if (!payload.topic) throw new Error('topic is required');
      const connection = await mqtt.connect(brokerUrl, null);
      if (!connection.ok) return { ok: false, error: connection.error };
      const sent = mqtt.publish(brokerUrl, String(payload.topic), String(payload.payload === undefined ? '' : payload.payload), {
        retain: Boolean(payload.retain),
      });
      return sent ? { ok: true, message: `published to ${payload.topic}` } : { ok: false, error: 'publish failed' };
    }
    const url = assertSafeUrl(payload.url, ['http:', 'https:']);
    const response = await httpClient.request(url, {
      method: payload.method || 'GET',
      body: payload.body,
      timeoutMs: 8000,
      allowSelfSigned: true,
      headers: payload.body ? { 'content-type': 'application/json' } : {},
    });
    return {
      ok: response.ok,
      status: response.status,
      ms: response.ms,
      error: response.error || (response.ok ? null : `HTTP ${response.status}`),
    };
  }));

  // --------------------------------------------------------------- AI

  expose('helios:ai:status', guard('ai.use', async () => ai.status()));

  expose('helios:ai:chat', guard('ai.use', async (payload) => {
    const started = Date.now();
    const result = await ai.chat(payload.messages, { context: payload.context, temperature: payload.temperature });
    audit.append({
      role: auth.role(), action: 'ai.chat', target: payload.purpose || 'assistant',
      result: result.ok ? 'ok' : 'error', detail: { ms: Date.now() - started, model: result.model, error: result.error },
    });
    return result;
  }));

  expose('helios:ai:propose-widget', guard('ai.use', async (payload) => ai.proposeWidget(payload.description)));

  expose('helios:ai:briefing', guard('ai.use', async () => {
    const state = store.get();
    const snapshot = telemetry.snapshot();
    return {
      text: ai.briefing({
        devices: state.devices.map((device) => ({
          name: device.name,
          ok: snapshot.devices[device.id] ? snapshot.devices[device.id].ok : false,
          checkedAt: snapshot.devices[device.id] ? snapshot.devices[device.id].checkedAt : null,
        })),
        alerts: snapshot.alerts,
        ai: await ai.status(),
      }),
      telemetry: snapshot.summary,
    };
  }));

  expose('helios:ai:diagnose', guard('ai.use', async () => {
    const state = store.get();
    const snapshot = telemetry.snapshot();
    return ai.diagnose({
      devices: state.devices.map((device) => ({
        name: device.name,
        type: device.type,
        ok: snapshot.devices[device.id] ? snapshot.devices[device.id].ok : false,
        error: snapshot.devices[device.id] ? snapshot.devices[device.id].error : null,
      })),
      alerts: snapshot.alerts,
      ai: await ai.status(),
    });
  }));

  // ---------------------------------------------------------- recovery

  expose('helios:recovery:list', guard('app.read', async () => recovery.listBackups()));

  expose('helios:recovery:restore', guard('backup.restore', async (payload) => {
    const state = recovery.restore(payload.backupId);
    telemetry.runOnce();
    return state;
  }));

  expose('helios:recovery:reset-layout', guard('config.write', async (payload) => {
    const result = recovery.resetLayout(payload || {});
    send('helios:app:state-changed', { reason: 'reset-layout' });
    return result;
  }));

  expose('helios:recovery:reset-config', guard('config.reset', async (payload) => {
    const confirmed = consumeConfirmation(payload.confirmationToken, 'reset-config', 'config');
    if (!confirmed) {
      return {
        ok: false,
        needsConfirmation: true,
        prompt: 'Reset Helios configuration to defaults? Devices are kept, but dashboards, theme and preferences are replaced. A rollback point is created first.',
        confirmationKind: 'reset-config',
        confirmationTarget: 'config',
      };
    }
    const result = recovery.resetConfig();
    send('helios:app:state-changed', { reason: 'reset-config' });
    return Object.assign({ ok: true }, result);
  }));

  expose('helios:recovery:export', guard('app.read', async () => recovery.exportBundle()));

  expose('helios:recovery:import', guard('backup.restore', async (payload) => {
    const state = payload.file ? recovery.importFile(payload.file, payload.mode) : recovery.importBundle(payload.bundle, payload.mode);
    send('helios:app:state-changed', { reason: 'import' });
    return state;
  }));

  expose('helios:recovery:diagnostics', guard('app.read', async () => {
    const pluginDiagnostics = registry.diagnostics();
    const aiStatus = await ai.status();
    return recovery.diagnostics({
      secrets: secrets.diagnose(),
      pluginErrors: pluginDiagnostics.errors,
      pluginCount: pluginDiagnostics.loaded,
      ai: { reachable: aiStatus.reachable, detail: aiStatus.detail },
      auditFile: paths.AUDIT_PATH,
    });
  }));

  expose('helios:audit:tail', guard('audit.read', async (payload) => audit.tail(payload && payload.limit)));
  expose('helios:audit:search', guard('audit.read', async (payload) => audit.search(payload && payload.term, payload && payload.limit)));

  // --------------------------------------------------------------- auth

  expose('helios:auth:snapshot', guard('app.read', async () => auth.snapshot()));

  expose('helios:auth:unlock', async (event, payload) => {
    assertTrusted(event);
    const result = auth.unlock(payload && payload.pin);
    audit.append({ role: auth.role(), action: 'auth.unlock', target: 'session', result: result.ok ? 'ok' : 'denied' });
    send('helios:app:auth', auth.snapshot());
    return { ok: result.ok, auth: auth.snapshot(), error: result.error };
  });

  expose('helios:auth:lock', async (event) => {
    assertTrusted(event);
    auth.lock();
    audit.append({ role: auth.role(), action: 'auth.lock', target: 'session', result: 'ok' });
    send('helios:app:auth', auth.snapshot());
    return auth.snapshot();
  });

  expose('helios:auth:set-pin', guard('credentials.write', async (payload) => {
    const result = auth.setPin(payload && payload.pin);
    audit.append({ role: auth.role(), action: 'auth.set-pin', target: 'session', result: 'ok', detail: { pinSet: result.pinSet } });
    send('helios:app:auth', auth.snapshot());
    return { ok: true, auth: auth.snapshot() };
  }));

  // ------------------------------------------------------------ plugins

  expose('helios:plugins:list', guard('app.read', async () => ({
    plugins: registry.list(),
    diagnostics: registry.diagnostics(),
  })));

  expose('helios:plugins:set-user-enabled', guard('plugin.install', async (payload) => {
    const enabled = Boolean(payload.enabled);
    updateState((state) => {
      state.settings.allowUserPlugins = enabled;
    }, 'plugin-user-enabled');
    const reloaded = reloadPlugins(enabled);
    audit.append({
      role: auth.role(), action: 'plugins.user-enabled', target: 'registry',
      result: 'ok', detail: { enabled, loaded: reloaded.loaded || [] },
    });
    send('helios:app:plugins', registry.list());
    return { enabled, diagnostics: registry.diagnostics(), reloaded };
  }));

  // ------------------------------------------------------------ windows

  expose('helios:window:popout', guard('app.read', async (payload) => {
    const created = container.openPopout({
      dashboardId: String(payload.dashboardId || ''),
      widgetId: payload.widgetId ? String(payload.widgetId) : '',
    });
    return { ok: Boolean(created) };
  }));

  // guard() calls action(payload, event, role), so the IPC event is the
  // second argument. Reading payload.sender produced "cannot read properties
  // of undefined (reading 'getOwnerBrowserWindow')".
  expose('helios:window:toggle-fullscreen', guard('app.read', async (_payload, event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) throw new Error('no window');
    return windowManager.toggleFullScreen(window);
  }));

  expose('helios:window:fit', guard('app.read', async (_payload, event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) throw new Error('no window');
    const result = windowManager.fitWindowToDisplay(window);
    return Object.assign({ ok: true }, result);
  }));

  expose('helios:window:new', guard('app.read', async () => {
    container.openMainWindow();
    return { ok: true };
  }));

  // Wire telemetry to the renderer once.
  container.onTelemetry((entry) => emitTelemetry(entry, Date.now()));

  return {
    send,
    makeContext,
    discoveryState,
    dispose() {
      for (const stop of streamStops.values()) stop();
      streamStops.clear();
      mqttSubscriptions.clear();
    },
  };
}

module.exports = { createIpcLayer };
