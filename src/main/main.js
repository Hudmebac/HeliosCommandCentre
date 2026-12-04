'use strict';
/**
 * Helios Command Centre — main process.
 *
 * Boot order: paths → encrypted secret store → state → audit → plugins →
 * services → IPC → window. Every step is local; the app opens no listening
 * socket and contacts only the device endpoints the operator configures.
 */
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, session, protocol, net } = require('electron');

// The renderer is served from a privileged app:// origin. ES modules cannot be
// loaded from file:// (opaque origin), and a private scheme keeps the console
// off any listening socket.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

const paths = require('./paths');
const { createStore } = require('./store');
const { createAuditLog } = require('./audit');
const { createSecretStore } = require('./secrets');
const { createGivEnergyClient } = require('./givenergy');
const { createPortalReader } = require('./givenergy-portal');
const { createWifiLog } = require('./wifi');
const { createWatched } = require('./watched');
const { createSkyInput } = require('./skyinput');
const { createTvTimeline } = require('./tvtimeline');
const { createSkyTracker } = require('./skytracker');
const { createAuth } = require('./authz');
const { createPluginRegistry } = require('./plugins/registry');
const { createMqttManager } = require('./mqtt-manager');
const { createDataSourceService } = require('./datasource');
const { createTelemetry } = require('./telemetry');
const { createAiService } = require('./ai');
const { createRecoveryService } = require('./recovery');
const { createAlexaAccount } = require('./alexa-account');
const { createIpcLayer } = require('./ipc');
const windows = require('./window');
const schema = require('../shared/schema');

const isSmoke = process.argv.includes('--smoke');
const isDev = process.argv.includes('--dev');

let mainWindow = null;
const bootStartedAt = Date.now();
let services = null;

function log(message) {
  if (isDev || isSmoke) process.stdout.write(`[helios] ${message}\n`);
}

function installAppProtocol() {
  const rendererRoot = path.resolve(windows.RENDERER_DIR);
  protocol.handle('app', (request) => {
    let target;
    try {
      target = new URL(request.url);
    } catch {
      return new Response('bad request', { status: 400 });
    }
    if (target.host !== 'helios') return new Response('not found', { status: 404 });
    if (target.pathname === '/favicon.ico') return new Response(null, { status: 204 });
    const relative = decodeURIComponent(target.pathname).replace(/^\/+/, '') || 'index.html';
    const resolved = path.resolve(rendererRoot, relative);
    if (resolved !== rendererRoot && !resolved.startsWith(`${rendererRoot}${path.sep}`)) {
      return new Response('forbidden', { status: 403 });
    }
    if (!fs.existsSync(resolved)) {
      log(`app:// missing file: ${relative}`);
      return new Response(`not found: ${relative}`, { status: 404 });
    }
    log(`app:// ${relative}`);
    const MIME = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.woff2': 'font/woff2',
    };
    const body = fs.readFileSync(resolved);
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        'content-type': MIME[path.extname(resolved).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-store',
      },
    });
  });
}

function hardenSession(targetSession) {
  targetSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  targetSession.setPermissionCheckHandler(() => false);
  targetSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
}

function hardenWebContents(contents, appRoot) {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      // External links open in the user's browser, never in an uncontrolled window.
      require('electron').shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    const target = new URL(url);
    if (target.protocol === 'app:' && target.host === 'helios') return;
    event.preventDefault();
    if (/^https?:/i.test(url)) require('electron').shell.openExternal(url).catch(() => {});
  });
  void appRoot;
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    const url = String(params.src || '');
    if (!/^https?:\/\//i.test(url)) {
      event.preventDefault();
      return;
    }
    const host = (() => {
      try {
        return new URL(url).hostname;
      } catch {
        return '';
      }
    })();
    if (host === '169.254.169.254') event.preventDefault();
    if (!params.partition || !/^(persist:)?helios-embed-/.test(params.partition)) {
      params.partition = `persist:helios-embed-${host.replace(/[^a-z0-9.-]/gi, '_') || 'default'}`;
    }
    try {
      hardenSession(session.fromPartition(params.partition));
    } catch {
      /* the guest still runs sandboxed even if its session cannot be hardened */
    }
  });
}

async function boot() {
  paths.ensureDirs();
  const store = createStore({ statePath: paths.STATE_PATH, backupDir: paths.BACKUP_DIR, keep: 60 });
  const audit = createAuditLog({ file: paths.AUDIT_PATH });
  const secrets = createSecretStore({ file: paths.SECRETS_PATH, safeStorage: require('electron').safeStorage });
  const auth = createAuth({
    readSecurity: () => store.get().settings.security,
    writeSecurity: (security) => {
      store.update((state) => {
        state.settings.security = Object.assign(state.settings.security || {}, security);
      }, { reason: 'security-settings', snapshot: false });
    },
  });

  const state0 = store.get();
  const registryHolder = { current: null };
  const buildRegistry = (allowUserPlugins) =>
    createPluginRegistry({ pluginDir: paths.PLUGIN_DIR, allowUserPlugins });

  const mqtt = createMqttManager({ secrets, log });
  const http = require('./http');
  const datasource = createDataSourceService({ http, mqtt, log });
  const emitToWindows = (channel, payload) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
    }
  };
  const portal = createPortalReader({
    partition: 'persist:givenergy-portal',
    log,
    electron: require('electron'),
  });
  const wifiLog = createWifiLog({ log });
  const watchedLog = createWatched({ log });
  const skyInput = createSkyInput({ log });
  const tvTimeline = createTvTimeline({ file: path.join(paths.DATA_DIR, 'tv-timeline.jsonl'), log });
  const skyTracker = createSkyTracker({
    store,
    log,
    subnet: () => {
      const settings = store.get().settings.netScan || {};
      return String(settings.subnet || '').trim() || '192.168.0.';
    },
  });
  const givenergy = createGivEnergyClient({
    secrets,
    http,
    log,
    store,
    emit: emitToWindows,
    usagePath: path.join(paths.DATA_DIR, 'givenergy-usage.json'),
    portal,
  });
  const telemetryListeners = [];
  const telemetry = createTelemetry({
    store,
    registry: {
      status: (device, ctx) => registryHolder.current.status(device, ctx),
    },
    makeContext: (device) => makeContext(device),
    emit: (channel, payload) => {
      if (channel === 'helios:telemetry') for (const listener of telemetryListeners) listener(payload.device);
    },
  });
  const ai = createAiService({ store, log });
  const recovery = createRecoveryService({ store, dataDir: paths.DATA_DIR, exportDir: paths.EXPORT_DIR });
  const alexaAccount = createAlexaAccount({ store, secrets, audit, log });

  function makeContext(device) {
    return {
      http,
      secrets,
      settings: store.get().settings,
      mqtt,
      log,
      saveDeviceSecret(currentDevice, label, value) {
        const meta = secrets.set(label, value, { scope: `device:${currentDevice.id}` });
        store.update((state) => {
          const target = state.devices.find((entry) => entry.id === currentDevice.id);
          if (target) target.credentialId = meta.id;
        }, { reason: 'device-pairing-key', snapshot: false });
        return meta.id;
      },
      patchDevice(deviceId, patch) {
        store.update((state) => {
          const target = state.devices.find((entry) => entry.id === deviceId);
          if (target) Object.assign(target, patch);
        }, { reason: 'device-patch', snapshot: false });
      },
    };
  }

  registryHolder.current = buildRegistry(state0.settings.allowUserPlugins);

  function reloadPlugins(allow) {
    registryHolder.current = buildRegistry(allow);
    return { loaded: registryHolder.current.ids() };
  }

  const getWindows = () => BrowserWindow.getAllWindows();

  const container = {
    appVersion: app.getVersion(),
    store, audit, auth, secrets, registry: registryHolder.current, mqtt, datasource,
    telemetry, ai, recovery, alexaAccount, givenergy, wifiLog, watchedLog, skyInput, tvTimeline, skyTracker, paths, log,
    getWindows,
    reloadPlugins,
    openPopout: (options) => windows.createPopoutWindow(options),
    openMainWindow: () => createWindow(),
    onTelemetry: (listener) => telemetryListeners.push(listener),
    appMetrics: () => ({
      startupMs: bootStartedAt ? Date.now() - bootStartedAt : null,
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      uptimeSec: Math.round(process.uptime()),
      windows: getWindows().length,
      dataDir: paths.DATA_DIR,
    }),
  };

  // Keep the registry reference current for the IPC layer.
  Object.defineProperty(container, 'registry', {
    get: () => registryHolder.current,
    enumerable: true,
  });

  createIpcLayer(container);
  alexaAccount.restore();

  telemetry.setIntervalMs(state0.settings.telemetryIntervalMs);
  telemetry.start(state0.settings.telemetryIntervalMs);

  /* The half-hourly log behind the tariff's split by slot: one LAN sample every
     five minutes, which costs no cloud call. Only a configured inverter address
     is sampled, so an unpaired console does not sweep the network on a timer. */
  const usageTimer = setInterval(() => {
    givenergy.sampleLocal().catch(() => {});
  }, 5 * 60 * 1000);
  if (typeof usageTimer.unref === 'function') usageTimer.unref();
  setTimeout(() => givenergy.sampleLocal().catch(() => {}), 8000);
  if (state0.settings.allowUserPlugins) {
    log(`user plugins enabled: ${registryHolder.current.diagnostics().loaded}`);
  }
  services = { store, telemetry, mqtt, registryHolder, alexaAccount, usageTimer, portal, tvTimeline, skyTracker };
  return container;
}

function createWindow(options) {
  mainWindow = windows.createMainWindow(options || {});
  const appRoot = path.join(__dirname, '..', '..', 'src', 'renderer');
  hardenWebContents(mainWindow.webContents, appRoot);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  return mainWindow;
}

function installGlobalSecurity() {
  hardenSession(session.defaultSession);
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.url.startsWith('app://') || details.url.startsWith('file://')) {
      callback({
        responseHeaders: Object.assign({}, details.responseHeaders, {
          'Content-Security-Policy': [
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src http: https:;",
          ],
        }),
      });
      return;
    }
    callback({ responseHeaders: details.responseHeaders });
  });
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event, url) => {
      const allowed = ['app://', 'file://', 'https://', 'http://'];
      if (!allowed.some((prefix) => url.startsWith(prefix))) event.preventDefault();
    });
  });
}

if (!app.requestSingleInstanceLock() && !isSmoke) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      installGlobalSecurity();
      installAppProtocol();
      const container = await boot();
      container.tvTimeline.start(() => {
        const state = container.store.get();
        const tv = state.devices.find((device) => device.pluginId === 'androidtv' && device.host);
        return tv ? `${tv.host}:${tv.port || 5555}` : '';
      });
      container.skyTracker.start();
      const window = createWindow({ hidden: isSmoke });
      if (isSmoke) {
        const result = await runSmokeTest(window, container);
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        app.exit(result.ok ? 0 : 1);
        return;
      }
      if (isDev) window.webContents.openDevTools({ mode: 'detach' });
    } catch (error) {
      process.stderr.write(`[helios] boot failed: ${error.stack || error.message}\n`);
      app.exit(1);
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('before-quit', () => {
    if (services) {
      clearInterval(services.usageTimer);
      services.portal.close();
      services.telemetry.stop();
      services.mqtt.closeAll();
      services.alexaAccount.stop();
      services.tvTimeline.stop();
      services.skyTracker.stop();
    }
  });
}

/** Headless verification used by `npm run smoke`. */
async function runSmokeTest(window, container) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: detail === undefined ? '' : String(detail) });
  const consoleMessages = [];
  window.webContents.on('console-message', (...args) => {
    const event = args[0] || {};
    const message = typeof event === 'object' && event.message !== undefined ? event.message : args[1];
    const source = typeof event === 'object' && event.sourceId !== undefined ? event.sourceId : args[4];
    if (message) consoleMessages.push(`${message}${source ? ` (${source})` : ''}`);
  });
  window.webContents.on('preload-error', (_event, preloadPath, error) => {
    consoleMessages.push(`preload-error ${preloadPath}: ${error.message}`);
  });
  window.webContents.on('did-fail-load', (_event, code, description, url) => {
    consoleMessages.push(`did-fail-load ${code} ${description} ${url}`);
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('renderer did not finish loading in 20s')), 20000);
      window.webContents.once('did-finish-load', () => {
        clearTimeout(timer);
        resolve();
      });
      window.webContents.once('did-fail-load', (_event, code, description) => {
        clearTimeout(timer);
        reject(new Error(`load failed: ${code} ${description}`));
      });
    });
    add('renderer loaded', true);

    // Wait for the async bootstrap to finish so the checks inspect real UI.
    const hydrated = await new Promise((resolve) => {
      let tries = 0;
      const timer = setInterval(async () => {
        tries += 1;
        try {
          const ready = await window.webContents.executeJavaScript('window.__heliosReady === true');
          if (ready) {
            clearInterval(timer);
            resolve(true);
            return;
          }
        } catch {
          /* keep polling until the timeout */
        }
        if (tries > 80) {
          clearInterval(timer);
          resolve(false);
        }
      }, 250);
    });
    add('renderer hydrated', hydrated);

    const dom = await window.webContents.executeJavaScript(`(() => ({
      bridge: typeof window.helios === 'object',
      title: document.title,
      navItems: document.querySelectorAll('[data-nav]').length,
      hasSidebar: Boolean(document.querySelector('.sidebar')),
      hasCanvas: Boolean(document.querySelector('#view')),
      bodyText: document.body.innerText.slice(0, 120)
    }))()`);
    add('preload bridge exposed', dom.bridge, dom.title);
    add('navigation rendered', dom.navItems >= 12, `${dom.navItems} nav items`);
    const wifiBridge = await window.webContents.executeJavaScript(`(async () => {
      if (!window.helios || !window.helios.wifi) return { error: 'wifi bridge missing' };
      const history = await window.helios.wifi.history();
      return {
        reported: Boolean(history && (history.ok || history.missing)),
        folder: history && history.folder,
        file: history && history.file,
        runs: history && history.rows ? history.rows.length : 0,
        error: history && history.ok ? '' : history && history.error,
      };
    })()`);
    add(
      'wifi log answers over the bridge',
      Boolean(wifiBridge && !wifiBridge.error && wifiBridge.reported && wifiBridge.folder),
      JSON.stringify(wifiBridge).slice(0, 240)
    );
    /* A throwaway log with two days of runs: the Wi-Fi page must draw labelled
       charts (dates and times on the axis), not just a bare sparkline. */
    const wifiCharts = await (async () => {
      const fsx = require('node:fs');
      const osx = require('node:os');
      const dir = fsx.mkdtempSync(path.join(osx.tmpdir(), 'helios-wifi-'));
      fsx.writeFileSync(
        path.join(dir, 'wifi-history.csv'),
        [
          'date,time,run,snapshot,phase,ssid,band,channel,phy_mbps,rssi_dbm,signal,t1,t4,t8,ping_hub_ms,ping_net_ms',
          '2026-12-03,19:31:00,1,,Day 1,SKY123,5 GHz,44,866,-52,0.86,120,388,610,4,11',
          '2026-12-04,08:10:00,2,,Day 2,SKY123,5 GHz,44,780,-58,0.72,90,240,455,6,15',
          '2026-12-04,21:05:00,3,,Day 2 eve,SKY123,5 GHz,44,810,-50,0.81,110,310,530,5,13',
        ].join('\n'),
        'utf8'
      );
      const probe = await window.webContents.executeJavaScript(`(async () => {
        await window.helios.ui.update({ wifiDir: ${JSON.stringify(dir)} });
        document.querySelector('[data-nav="wifi"]').click();
        await new Promise((resolve) => setTimeout(resolve, 1100));
        const view = document.getElementById('view');
        const dates = [...view.querySelectorAll('.chart-time .chart-axis-label')].map((node) => node.textContent.trim());
        const times = [...view.querySelectorAll('.chart-time .chart-axis-strong')].map((node) => node.textContent.trim());
        const result = {
          charts: view.querySelectorAll('svg.chart-time').length,
          dated: dates.some((text) => /\\d{2}\\s+[A-Za-z]{3}/.test(text)),
          timed: times.some((text) => /^\\d{2}:\\d{2}$/.test(text)),
          legend: view.querySelectorAll('.chart-legend-item').length,
          bars: view.querySelectorAll('.wifi-bar').length,
          datedHint: [...view.querySelectorAll('.panel-head .hint')].some((node) => /dated on the axis/.test(node.textContent)),
          errors: (window.__heliosErrors || []).slice(-2),
        };
        await window.helios.ui.update({ wifiDir: '' });
        document.querySelector('[data-nav="dashboard"]').click();
        return result;
      })()`);
      fsx.rmSync(dir, { recursive: true, force: true });
      return probe;
    })();
    add(
      'Wi-Fi charts carry dates and times on the axis',
      Boolean(
        wifiCharts &&
          !wifiCharts.error &&
          wifiCharts.charts >= 4 &&
          wifiCharts.dated &&
          wifiCharts.timed &&
          wifiCharts.legend >= 4 &&
          wifiCharts.bars > 0 &&
          wifiCharts.datedHint &&
          !wifiCharts.errors.length
      ),
      JSON.stringify(wifiCharts).slice(0, 320)
    );
    const snapshotBridge = await window.webContents.executeJavaScript(
      "typeof (window.helios && window.helios.devices && window.helios.devices.snapshot) === 'function'"
    );
    add('snapshot bridge exposed', snapshotBridge === true, String(snapshotBridge));
    const watchedBridge = await window.webContents.executeJavaScript(`(async () => {
      if (!window.helios || !window.helios.watched) return { error: 'watched bridge missing' };
      const report = await window.helios.watched.history();
      return {
        answered: Boolean(report && typeof report === 'object'),
        ok: Boolean(report && report.ok),
        missing: Boolean(report && report.missing),
        hasError: Boolean(report && report.error),
        hasHint: Boolean(report && report.hint),
      };
    })()`);
    add(
      'watched export answers over the bridge',
      Boolean(watchedBridge && !watchedBridge.error && watchedBridge.answered && (watchedBridge.ok || (watchedBridge.hasError && watchedBridge.hasHint))),
      JSON.stringify(watchedBridge).slice(0, 240)
    );
    const skyBridge = await window.webContents.executeJavaScript(`(async () => {
      if (!window.helios || !window.helios.sky) return { error: 'sky bridge missing' };
      const now = await window.helios.sky.now();
      return {
        answered: Boolean(now && typeof now === 'object' && 'onSkyInput' in now),
        onSkyInput: Boolean(now && now.onSkyInput),
        top: now && now.top ? now.top.name : '',
        skyOnline: now && now.sky ? now.sky.online : false,
        error: (now && now.error) || '',
      };
    })()`);
    add(
      'Sky input answers over the bridge',
      Boolean(skyBridge && !skyBridge.error && skyBridge.answered),
      JSON.stringify(skyBridge).slice(0, 240)
    );
    const timelineBridge = await window.webContents.executeJavaScript(`(async () => {
      if (!window.helios || !window.helios.tv) return { error: 'tv bridge missing' };
      const timeline = await window.helios.tv.timeline();
      return {
        answered: Boolean(timeline && typeof timeline === 'object' && Array.isArray(timeline.spans)),
        spans: timeline && Array.isArray(timeline.spans) ? timeline.spans.length : 0,
        current: timeline && timeline.current ? timeline.current.kind : '',
        note: (timeline && (timeline.error || timeline.hint)) || '',
      };
    })()`);
    add(
      'TV timeline answers over the bridge',
      Boolean(timelineBridge && !timelineBridge.error && timelineBridge.answered),
      JSON.stringify(timelineBridge).slice(0, 240)
    );
    const skyInventory = await window.webContents.executeJavaScript(`(async () => {
      if (!window.helios || !window.helios.sky || typeof window.helios.sky.devices !== 'function') return { error: 'sky devices bridge missing' };
      const inventory = await window.helios.sky.devices();
      return {
        answered: Boolean(inventory && Array.isArray(inventory.units)),
        total: (inventory && inventory.total) || 0,
        online: (inventory && inventory.online) || 0,
        names: (inventory && inventory.units ? inventory.units : []).map((unit) => unit.name || unit.ip).slice(0, 8),
      };
    })()`);
    add(
      'Sky inventory answers over the bridge',
      Boolean(skyInventory && !skyInventory.error && skyInventory.answered),
      JSON.stringify(skyInventory).slice(0, 300)
    );
    const healthBridge = await window.webContents.executeJavaScript(`(async () => {
      if (!window.helios || !window.helios.watched || typeof window.helios.watched.health !== 'function') return { error: 'health bridge missing' };
      const health = await window.helios.watched.health();
      return {
        answered: Boolean(health && typeof health === 'object' && typeof health.level === 'string'),
        level: (health && health.level) || '',
        headline: (health && health.headline) || '',
        detail: (health && health.detail) || '',
      };
    })()`);
    add(
      'watched health answers over the bridge',
      Boolean(healthBridge && !healthBridge.error && healthBridge.answered),
      JSON.stringify(healthBridge).slice(0, 300)
    );
    const watchedPage = await window.webContents.executeJavaScript(`(async () => {
      const button = document.querySelector('[data-nav="watched"]');
      if (!button) return { error: 'watched nav missing' };
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      const title = document.querySelector('#view .page-title');
      const view = document.getElementById('view');
      const result = {
        title: title ? title.textContent.trim() : '',
        hasBrowseButton: [...view.querySelectorAll('button')].some((node) => /Choose file/.test(node.textContent)),
        navFileButton: Boolean(document.getElementById('btn-watched-file')),
        navSubButtons: document.querySelectorAll('.nav-item.nav-sub').length,
        text: view.innerText.replace(/\\s+/g, ' ').slice(0, 150),
        errors: (window.__heliosErrors || []).slice(-2),
      };
      const back = document.querySelector('[data-nav="dashboard"]');
      if (back) back.click();
      return result;
    })()`);
    add(
      'Watched page renders',
      Boolean(
        watchedPage &&
          !watchedPage.error &&
          watchedPage.title === 'Watched' &&
          watchedPage.hasBrowseButton &&
          watchedPage.navFileButton &&
          !watchedPage.errors.length
      ),
      JSON.stringify(watchedPage).slice(0, 280)
    );
    /* A throwaway export and output folder: choosing the file itself, then a
       publish, are exercised end to end, including the read-back of both files. */
    const watchedCopy = await (async () => {
      const fsx = require('node:fs');
      const osx = require('node:os');
      const source = fsx.mkdtempSync(path.join(osx.tmpdir(), 'helios-watch-src-'));
      const out = fsx.mkdtempSync(path.join(osx.tmpdir(), 'helios-watch-out-'));
      const history = path.join(source, 'Takeout', 'YouTube and YouTube Music', 'history');
      fsx.mkdirSync(history, { recursive: true });
      fsx.writeFileSync(
        path.join(history, 'watch-history.html'),
        '<html><body><div class="content-cell"><a href="https://www.youtube.com/watch?v=smoke12345">Watched Smoke Test Video</a><br>Smoke Channel<br>4 Dec 2026, 19:31:59 GMT<br></div></body></html>',
        'utf8'
      );
      const file = path.join(history, 'watch-history.html');
      const direct = await window.webContents.executeJavaScript(
        `window.helios.watched.history(${JSON.stringify(file)})`
      );
      const published = await window.webContents.executeJavaScript(
        `window.helios.watched.publish(${JSON.stringify({ source: file, dir: out })})`
      );
      const listFile = path.join(out, 'watched-list.json');
      const pageFile = path.join(out, 'watched-list.html');
      let list = null;
      let page = '';
      try {
        list = JSON.parse(fsx.readFileSync(listFile, 'utf8'));
        page = fsx.readFileSync(pageFile, 'utf8');
      } catch {
        /* a missing file shows up as a failed check below */
      }
      fsx.rmSync(source, { recursive: true, force: true });
      fsx.rmSync(out, { recursive: true, force: true });
      return {
        direct: Boolean(direct && direct.ok && direct.count === 1),
        ok: Boolean(published && published.ok),
        verified: Boolean(published && published.verified),
        count: (published && published.count) || 0,
        written: list && list.count,
        pageOk: /Smoke Test Video/.test(page),
        error: (published && published.error) || '',
      };
    })();
    add(
      'Watched reads the chosen file and publish reads back',
      Boolean(
        watchedCopy.direct &&
          watchedCopy.ok &&
          watchedCopy.verified &&
          watchedCopy.count === 1 &&
          watchedCopy.written === 1 &&
          watchedCopy.pageOk
      ),
      JSON.stringify(watchedCopy).slice(0, 320)
    );
    /* An empty folder and an unextracted Takeout zip are explained in place,
       so a wrong choice says what to do next rather than just failing. */
    const watchedManage = await (async () => {
      const fsx = require('node:fs');
      const osx = require('node:os');
      const empty = fsx.mkdtempSync(path.join(osx.tmpdir(), 'helios-watch-empty-'));
      const emptyReport = await window.webContents.executeJavaScript(
        `window.helios.watched.history(${JSON.stringify(empty)})`
      );
      fsx.writeFileSync(path.join(empty, 'takeout-20261204.zip'), 'not a real zip');
      const zipReport = await window.webContents.executeJavaScript(
        `window.helios.watched.history(${JSON.stringify(empty)})`
      );
      fsx.rmSync(empty, { recursive: true, force: true });
      return {
        empty: Boolean(emptyReport && emptyReport.empty),
        emptyHint: /empty/i.test((emptyReport && emptyReport.hint) || ''),
        archive: Boolean(zipReport && zipReport.archives && zipReport.archives.includes('takeout-20261204.zip')),
        archiveHint: /Extract All/.test((zipReport && zipReport.hint) || ''),
      };
    })();
    add(
      'Watched explains an empty folder and a Takeout zip',
      Boolean(watchedManage.empty && watchedManage.emptyHint && watchedManage.archive && watchedManage.archiveHint),
      JSON.stringify(watchedManage).slice(0, 320)
    );
    /* A Watched row's Sky/Fire TV badge opens the tile for that device, or the
       device row, without an unhandled error. */
    const watchedLink = await window.webContents.executeJavaScript(`(async () => {
      const nav = document.querySelector('[data-nav="watched"]');
      if (!nav) return { error: 'watched nav missing' };
      nav.click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      const before = (window.__heliosErrors || []).length;
      document.dispatchEvent(new CustomEvent('helios:open-device', { detail: { kind: 'tv' } }));
      await new Promise((resolve) => setTimeout(resolve, 800));
      const title = document.querySelector('#view .page-title');
      const after = (window.__heliosErrors || []).length;
      const result = {
        title: title ? title.textContent.trim() : '',
        errors: after - before,
      };
      const back = document.querySelector('[data-nav="dashboard"]');
      if (back) back.click();
      return result;
    })()`);
    add(
      'Watched opens the device it names',
      Boolean(
        watchedLink &&
          !watchedLink.error &&
          watchedLink.errors === 0 &&
          (/dashboard$/.test(watchedLink.title) || watchedLink.title === 'Devices')
      ),
      JSON.stringify(watchedLink).slice(0, 240)
    );
    add('shell mounted', dom.hasSidebar && dom.hasCanvas, dom.bodyText.replace(/\s+/g, ' '));
    const stub = require('node:http').createServer((req, res) => {
      if (req.url === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ power: 'on', volume: 4 }));
        return;
      }
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><title>Smoke Bridge</title></html>');
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('no');
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    const stubPort = stub.address().port;
    const viewProbe = [];
    for (const name of ['dashboard', 'devices', 'alexa', 'discovery', 'wifi', 'studio', 'plugins', 'ai', 'givenergy', 'givportal', 'recovery', 'settings']) {
      const probe = await window.webContents.executeJavaScript(
        "(async () => { const button = document.querySelector('[data-nav=\"" + name + "\"]'); if (!button) return { name: '" + name + "', error: 'nav button missing' }; button.click(); await new Promise((resolve) => setTimeout(resolve, 350)); const host = document.getElementById('view'); const text = host ? host.innerText : ''; const placeholders = []; if (/(^|\\n)\\s*null\\s*($|\\n)/.test(text)) placeholders.push('null'); if (/\\bundefined\\b/.test(text)) placeholders.push('undefined'); if (/\\bNaN\\b/.test(text)) placeholders.push('NaN'); return { name: '" + name + "', length: text.length, placeholders }; })()"
      );
      viewProbe.push(probe);
    }
    await window.webContents.executeJavaScript("document.querySelector('[data-nav=\"dashboard\"]')?.click()");
    const brokenViews = viewProbe.filter((view) => view.error || !view.length || view.placeholders.length);
    add(
      'every view renders clean text',
      !brokenViews.length,
      brokenViews.length ? JSON.stringify(brokenViews) : viewProbe.map((view) => view.name + ':' + view.length).join(' ')
    );
    const fireTvTile = await window.webContents.executeJavaScript(`(async () => {
      const nav = document.querySelector('[data-nav="dashboard"]');
      if (!nav) return { error: 'dashboard nav missing' };
      nav.click();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const before = document.querySelector('.dash-tab.active');
      const beforeLabel = before ? before.textContent : '';
      const tab = [...document.querySelectorAll('.dash-tab')].find((button) => /media/i.test(button.textContent || ''));
      if (!tab) return { error: 'media dashboard tab missing' };
      tab.click();
      const started = Date.now();
      let tile = null;
      let image = null;
      while (Date.now() - started < 30000) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        tile = document.querySelector('#view .firetv');
        image = tile ? tile.querySelector('img.firetv-frame') : null;
        const options = tile ? tile.querySelectorAll('.firetv-apps option').length : 0;
        if (image && image.naturalWidth > 0 && options > 1) break;
      }
      const result = {
        pad: tile ? tile.querySelectorAll('.firetv-pad button').length : 0,
        hasApps: Boolean(tile && tile.querySelector('.firetv-apps')),
        apps: tile ? tile.querySelectorAll('.firetv-apps option').length : 0,
        width: image ? image.naturalWidth : 0,
        frameMs: Date.now() - started,
        note: tile ? ((tile.querySelector('.firetv-screen .hint') || {}).textContent || '').slice(0, 80) : '',
        showing: tile ? ((tile.querySelector('.firetv-showing') || {}).textContent || '').slice(0, 60) : '',
        blank: tile ? ((tile.querySelector('.firetv-blank') || {}).hidden === false ? ((tile.querySelector('.firetv-blank').textContent || '').slice(0, 90)) : '') : '',
      };
      const back = [...document.querySelectorAll('.dash-tab')].find((button) => button.textContent === beforeLabel);
      if (back) back.click();
      return result;
    })()`);
    add(
      'Fire TV tile shows the screen and its controls',
      Boolean(fireTvTile && !fireTvTile.error && fireTvTile.pad === 5 && fireTvTile.hasApps && fireTvTile.width > 0),
      JSON.stringify(fireTvTile).slice(0, 260)
    );
    const editor = await window.webContents.executeJavaScript("(async () => { document.querySelector('[data-nav=\"devices\"]').click(); await new Promise((r) => setTimeout(r, 300)); const buttons = [...document.querySelectorAll('#view button')]; const add = buttons.find((b) => b.textContent.trim() === 'Add a device manually' || b.textContent.trim() === 'Add device'); if (!add) return { error: 'add button missing' }; add.click(); await new Promise((r) => setTimeout(r, 300)); const root = document.getElementById('modal-root'); const modal = root.querySelector('.modal'); if (!modal) return { error: 'modal missing', rootDisplay: getComputedStyle(root).display }; const style = getComputedStyle(modal); const box = modal.getBoundingClientRect(); const input = modal.querySelector('input'); const result = { title: (modal.querySelector('h2') || {}).textContent || '', text: modal.innerText.slice(0, 260), inputs: modal.querySelectorAll('input').length, selects: modal.querySelectorAll('select').length, width: box.width, height: box.height, background: style.backgroundImage.slice(0, 60), color: style.color, inputBackground: input ? getComputedStyle(input).backgroundColor : 'none' }; document.querySelector('[data-nav=\"dashboard\"]').click(); const closer = modal.querySelector('.modal-head .icon-btn'); if (closer) closer.click(); return result; })()");
    add('device editor opens with fields', Boolean(editor && !editor.error && editor.inputs >= 8 && editor.height > 200), JSON.stringify(editor).slice(0, 450));
    const cam720Editor = await window.webContents.executeJavaScript("(async () => { document.querySelector('[data-nav=\"devices\"]').click(); await new Promise((r) => setTimeout(r, 300)); const opener = [...document.querySelectorAll('#view button')].find((b) => b.textContent.trim() === 'Connect Cam720 camera'); if (!opener) return { error: 'Cam720 button missing' }; opener.click(); await new Promise((r) => setTimeout(r, 300)); const modal = document.querySelector('#modal-root .modal'); if (!modal) return { error: 'Cam720 modal missing' }; const labels = [...modal.querySelectorAll('.field label')].map((node) => node.textContent.trim()); const result = { title: (modal.querySelector('h2') || {}).textContent || '', labels, inputs: modal.querySelectorAll('input').length, selects: modal.querySelectorAll('select').length, text: modal.innerText.slice(0, 360) }; const closer = modal.querySelector('.modal-head .icon-btn'); if (closer) closer.click(); document.querySelector('[data-nav=\"dashboard\"]')?.click(); return result; })()");
    const cam720Fields = ['Camera name', 'Camera IP / host', 'Local username', 'Local password'];
    add(
      'Cam720 setup opens with credential fields',
      Boolean(cam720Editor && !cam720Editor.error && cam720Fields.every((label) => cam720Editor.labels.includes(label)) && cam720Editor.inputs >= 5 && cam720Editor.selects >= 1),
      JSON.stringify(cam720Editor).slice(0, 500)
    );
    let overlay = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      overlay = await window.webContents.executeJavaScript(`(() => {
        const modal = document.getElementById('modal-root');
        const width = window.innerWidth;
        const height = window.innerHeight;
        const blockers = [];
        const probes = [[0.5, 0.5], [0.08, 0.5], [0.5, 0.92], [0.92, 0.1], [0.5, 0.04]];
        for (const probe of probes) {
          const hit = document.elementFromPoint(width * probe[0], height * probe[1]);
          const id = hit ? hit.id : '';
          if (id === 'modal-root' || id === 'toast-root' || id === 'boot-splash') blockers.push(id);
        }
        return {
          modalHidden: modal ? modal.hidden : null,
          modalDisplay: modal ? getComputedStyle(modal).display : 'missing',
          splashPresent: Boolean(document.getElementById('boot-splash')),
          blockers
        };
      })()`);
      if (!overlay.splashPresent) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    add(
      'UI not covered by overlay',
      overlay.modalDisplay === 'none' && !overlay.blockers.length && !overlay.splashPresent,
      JSON.stringify(overlay)
    );
    const reverseUi = await window.webContents.executeJavaScript("(async () => { document.querySelector('[data-nav=\"devices\"]').click(); await new Promise((r) => setTimeout(r, 300)); const opener = [...document.querySelectorAll('#view button')].find((b) => b.textContent.trim() === 'Reverse-engineer a host'); if (!opener) return { error: 'reverse button missing' }; opener.click(); await new Promise((r) => setTimeout(r, 250)); const modal = document.querySelector('#modal-root .modal'); if (!modal) return { error: 'reverse modal missing' }; const inputs = modal.querySelectorAll('input'); inputs[0].value = '127.0.0.1'; inputs[1].value = '" + stubPort + "'; const analyseButton = [...modal.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Analyse host'); analyseButton.click(); let text = ''; for (let i = 0; i < 40; i += 1) { await new Promise((r) => setTimeout(r, 200)); text = modal.innerText; if (text.includes('answered on') || text.includes('did not answer')) break; } const controls = [...modal.querySelectorAll('button')].filter((b) => b.textContent.trim().startsWith('Add device with')).map((b) => b.textContent.trim()); const closer = modal.querySelector('.modal-head .icon-btn'); if (closer) closer.click(); document.querySelector('[data-nav=\"dashboard\"]').click(); return { text: text.slice(0, 400), controls }; })()");
    add(
      'reverse engineering finds controls from the UI',
      Boolean(reverseUi && !reverseUi.error && reverseUi.controls.length && reverseUi.controls[0].includes('2 control')),
      JSON.stringify(reverseUi).slice(0, 900)
    );
    const confirmFlow = await window.webContents.executeJavaScript("(async () => { try { const ui = await import('/js/ui.js'); const pending = ui.confirmDialog('smoke confirm'); await new Promise((r) => setTimeout(r, 150)); const modal = document.querySelector('#modal-root .modal'); if (!modal) return { error: 'confirm modal missing' }; const button = [...modal.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Confirm'); if (!button) return { error: 'confirm button missing' }; button.click(); const value = await pending; return { value }; } catch (error) { return { error: String(error && error.message ? error.message : error) }; } })()");
    add(
      'confirmation dialog resolves true on Confirm',
      Boolean(confirmFlow && confirmFlow.value === true),
      JSON.stringify(confirmFlow)
    );
    stub.close();

    // Exercise the real preload -> IPC -> window path. guard() passes payload
    // first and the IPC event second, which is easy to get wrong here.
    const windowApi = await window.webContents.executeJavaScript("(async () => { try { return await window.helios.windows.fitToScreen(); } catch (error) { return { error: String(error && error.message ? error.message : error) }; } })()");
    add(
      'fit-to-screen bridge works',
      Boolean(windowApi && windowApi.ok && windowApi.fitted && windowApi.bounds && windowApi.bounds.width > 0),
      JSON.stringify(windowApi).slice(0, 300)
    );

    const state = container.store.get();
    add('state schema valid', schema.validateState(state).length === 0, `${state.dashboards.length} dashboards`);
    add('plugins loaded', container.registry.list().length >= 10, `${container.registry.list().length} plugins`);
    add('audit writable', Boolean(container.audit.append({ action: 'smoke-test', role: 'owner', result: 'ok' })));
    add('secrets backend', true, container.secrets.diagnose().backend + (container.secrets.available() ? ' (available)' : ' (unavailable)'));

    const aiStatus = await container.ai.status();
    add('AI probe completed', true, `${aiStatus.reachable ? 'online' : 'offline'}: ${aiStatus.detail || ''}`);
    const proposal = container.ai.proposeWidget('show the camera by the front door');
    add('widget proposal', proposal.ok && proposal.widget.kind === 'camera', proposal.widget.kind);

    const diagnostics = await window.webContents.executeJavaScript(`(() => ({
      moduleRan: Array.isArray(window.__heliosErrors),
      readyFlag: window.__heliosReady === true,
      bootMs: window.__heliosBootMs || null,
      splashPresent: Boolean(document.getElementById('boot-splash')),
      viewChildren: document.getElementById('view') ? document.getElementById('view').children.length : -1,
      dashTabs: document.querySelectorAll('.dash-tab').length,
      bridgeKeys: window.helios ? Object.keys(window.helios).length : 0,
      resources: performance.getEntriesByType('resource').map((entry) => entry.name.replace('app://helios', '')).slice(0, 12),
      errors: window.__heliosErrors || []
    }))()`);
    checks.push({ name: 'renderer diagnostics', ok: true, diagnostic: true, detail: JSON.stringify(diagnostics) });
    const process_metrics = container.appMetrics();
    checks.push({
      name: 'process metrics (diagnostic)',
      ok: true,
      diagnostic: true,
      detail: `main rss ${process_metrics.memoryMb} MB · heap ${process_metrics.heapUsedMb} MB · main uptime ${process_metrics.uptimeSec}s · windows ${process_metrics.windows}`,
    });
    if (consoleMessages.length) {
      checks.push({ name: 'renderer console (diagnostic)', ok: true, diagnostic: true, detail: consoleMessages.slice(0, 8).join(' | ') });
    }
    const errors = diagnostics.errors;
    add('no renderer errors', !errors.length && hydrated, errors.slice(0, 3).join(' | '));
    return { ok: checks.every((check) => check.ok), checks };
  } catch (error) {
    add('smoke test', false, error.message);
    return { ok: false, checks };
  }
}
