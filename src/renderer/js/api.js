/* Thin wrapper over the preload bridge. Keeps error handling in one place. */
const bridge = window.helios;

export class ApiError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'ApiError';
    this.cause = cause;
  }
}

/** Unwrap an IPC promise, converting Electron's "Error invoking..." into text. */
export async function call(promise) {
  try {
    return await promise;
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
      .replace(/^Error invoking remote method '[^']+':\s*/, '')
      .replace(/^Error:\s*/, '');
    throw new ApiError(message, error);
  }
}

export const api = {
  bootstrap: () => call(bridge.bootstrap()),
  state: () => call(bridge.state()),
  settings: {
    update: (patch) => call(bridge.settings.update(patch)),
  },
  theme: {
    update: (tokens, theme) => call(bridge.theme.update(tokens, theme)),
  },
  ui: {
    update: (patch) => call(bridge.ui.update(patch)),
  },
  metrics: () => call(bridge.metrics()),
  confirm: (kind, target, prompt) => call(bridge.confirm.create(kind, target, prompt)),
  openExternal: (url) => call(bridge.openExternal(url)),
  clipboard: {
    write: (text) => call(bridge.clipboard.write(text)),
  },

  dashboards: {
    create: (options) => call(bridge.dashboards.create(options)),
    update: (id, patch) => call(bridge.dashboards.update(id, patch)),
    remove: (id) => call(bridge.dashboards.remove(id)),
    export: (id) => call(bridge.dashboards.export(id)),
    import: (bundle, file) => call(bridge.dashboards.import(bundle, file)),
  },
  widgets: {
    add: (dashboardId, widget) => call(bridge.widgets.add(dashboardId, widget)),
    update: (dashboardId, widgetId, patch) => call(bridge.widgets.update(dashboardId, widgetId, patch)),
    move: (dashboardId, widgetId, targetDashboardId) => call(bridge.widgets.move(dashboardId, widgetId, targetDashboardId)),
    remove: (dashboardId, widgetId) => call(bridge.widgets.remove(dashboardId, widgetId)),
  },
  templates: {
    save: (name, widget) => call(bridge.templates.save(name, widget)),
    remove: (id) => call(bridge.templates.remove(id)),
  },
  devices: {
    add: (device, credential) => call(bridge.devices.add(device, credential)),
    importEzviz: (account) => call(bridge.devices.importEzviz(account)),
    update: (deviceId, patch) => call(bridge.devices.update(deviceId, patch)),
    remove: (deviceId) => call(bridge.devices.remove(deviceId)),
    probe: (deviceId) => call(bridge.devices.probe(deviceId)),
    reverseEngineer: (options) => call(bridge.devices.reverseEngineer(options)),
    connectivity: (deviceId) => call(bridge.devices.connectivity(deviceId)),
    detect: (deviceId) => call(bridge.devices.detect(deviceId)),
    detectAll: () => call(bridge.devices.detectAll()),
    pair: (deviceId, code) => call(bridge.devices.pair(deviceId, code)),
    status: (deviceId) => call(bridge.devices.status(deviceId)),
    command: (deviceId, commandId, args, token) => call(bridge.devices.command(deviceId, commandId, args, token)),
    setCredential: (deviceId, credential) => call(bridge.devices.setCredential(deviceId, credential)),
    clearCredential: (deviceId) => call(bridge.devices.clearCredential(deviceId)),
    apps: (deviceId) => call(bridge.devices.apps(deviceId)),
    screen: (deviceId) => call(bridge.devices.screen(deviceId)),
    snapshot: (deviceId) => call(bridge.devices.snapshot(deviceId)),
  },
  inventory: {
    build: () => call(bridge.inventory.build()),
  },
  alexa: {
    guide: (deviceId) => call(bridge.alexa.guide(deviceId)),
    assign: (deviceId, skillId) => call(bridge.alexa.assign(deviceId, skillId)),
    account: {
      status: () => call(bridge.alexa.account.status()),
      connect: (credentials) => call(bridge.alexa.account.connect(credentials)),
      disconnect: () => call(bridge.alexa.account.disconnect()),
      sync: () => call(bridge.alexa.account.sync()),
      refresh: (deviceIds) => call(bridge.alexa.account.refresh(deviceIds)),
      command: (deviceId, action, value) => call(bridge.alexa.account.command(deviceId, action, value)),
    },
    groups: {
      save: (group) => call(bridge.alexa.groups.save(group)),
      remove: (groupId) => call(bridge.alexa.groups.remove(groupId)),
      command: (groupId, action, value) => call(bridge.alexa.groups.command(groupId, action, value)),
    },
    voice: (text) => call(bridge.alexa.voice(text)),
    listen: () => call(bridge.alexa.listen()),
  },
  rea: {
    status: () => call(bridge.rea.status()),
    analyse: (options) => call(bridge.rea.analyse(options)),
  },
  discovery: {
    scan: (options) => call(bridge.discovery.scan(options)),
    report: (report) => call(bridge.discovery.report(report)),
  },
  data: {
    read: (widget, force) => call(bridge.data.read(widget, force)),
    snapshot: (url, allowSelfSigned) => call(bridge.data.snapshot(url, allowSelfSigned)),
    network: (host, ports) => call(bridge.data.network(host, ports)),
    action: (payload) => call(bridge.data.action(payload)),
  },
  wifi: {
    history: (dir) => call(bridge.wifi.history(dir)),
  },
  watched: {
    history: (dir) => call(bridge.watched.history(dir)),
    folders: (options) => call(bridge.watched.folders(options)),
    dirs: () => call(bridge.watched.dirs()),
    publish: (payload) => call(bridge.watched.publish(payload)),
    choose: () => call(bridge.watched.choose()),
    health: () => call(bridge.watched.health()),
  },
  sky: {
    now: (skyHost) => call(bridge.sky.now(skyHost)),
    devices: () => call(bridge.sky.devices()),
    scan: () => call(bridge.sky.scan()),
  },
  tv: {
    timeline: (since) => call(bridge.tv.timeline(since)),
  },
  mqtt: {
    subscribe: (brokerUrl, topic) => call(bridge.mqtt.subscribe(brokerUrl, topic)),
    unsubscribe: (brokerUrl, topic) => call(bridge.mqtt.unsubscribe(brokerUrl, topic)),
  },
  stream: {
    start: (widget) => call(bridge.stream.start(widget)),
    stop: (widgetId) => call(bridge.stream.stop(widgetId)),
  },
  ai: {
    status: () => call(bridge.ai.status()),
    chat: (messages, context) => call(bridge.ai.chat(messages, context)),
    proposeWidget: (description) => call(bridge.ai.proposeWidget(description)),
    briefing: () => call(bridge.ai.briefing()),
    diagnose: () => call(bridge.ai.diagnose()),
  },
  givenergy: {
    status: () => call(bridge.givenergy.status()),
    keyStatus: () => call(bridge.givenergy.keyStatus()),
    saveKey: (apiKey) => call(bridge.givenergy.saveKey(apiKey)),
    verifyKey: () => call(bridge.givenergy.verifyKey()),
    clearKey: () => call(bridge.givenergy.clearKey()),
    controlState: (section) => call(bridge.givenergy.controlState(section)),
    saveBatteryOptions: (options) => call(bridge.givenergy.saveBatteryOptions(options)),
    savePreset: (presetId, settings) => call(bridge.givenergy.savePreset(presetId, settings)),
    setSolarCharging: (enabled) => call(bridge.givenergy.setSolarCharging(enabled)),
    evCommand: (command, data) => call(bridge.givenergy.evCommand(command, data)),
    localState: () => call(bridge.givenergy.localState()),
    localConfirm: () => call(bridge.givenergy.localConfirm()),
    localEnable: (enabled) => call(bridge.givenergy.localEnable(enabled)),
    localSaveCharge: (values) => call(bridge.givenergy.localSaveCharge(values)),
    localSaveBattery: (values) => call(bridge.givenergy.localSaveBattery(values)),
    publishSettings: (values) => call(bridge.givenergy.publishSettings(values)),
    publishCost: () => call(bridge.givenergy.publishCost()),
    tariff: (values) => call(bridge.givenergy.tariff(values)),
    flows: (values) => call(bridge.givenergy.flows(values)),
    suppliers: () => call(bridge.givenergy.suppliers()),
    supplierTariffs: (values) => call(bridge.givenergy.supplierTariffs(values)),
    supplierRates: (values) => call(bridge.givenergy.supplierRates(values)),
  },
  recovery: {
    list: () => call(bridge.recovery.list()),
    restore: (backupId) => call(bridge.recovery.restore(backupId)),
    resetLayout: (options) => call(bridge.recovery.resetLayout(options)),
    resetConfig: (token) => call(bridge.recovery.resetConfig(token)),
    export: () => call(bridge.recovery.export()),
    import: (bundle, file, mode) => call(bridge.recovery.import(bundle, file, mode)),
    diagnostics: () => call(bridge.recovery.diagnostics()),
  },
  audit: {
    tail: (limit) => call(bridge.audit.tail(limit)),
    search: (term, limit) => call(bridge.audit.search(term, limit)),
  },
  auth: {
    snapshot: () => call(bridge.auth.snapshot()),
    unlock: (pin) => call(bridge.auth.unlock(pin)),
    lock: () => call(bridge.auth.lock()),
    setPin: (pin) => call(bridge.auth.setPin(pin)),
  },
  plugins: {
    list: () => call(bridge.plugins.list()),
    setUserEnabled: (enabled) => call(bridge.plugins.setUserEnabled(enabled)),
  },
  windows: {
    popout: (dashboardId, widgetId) => call(bridge.windows.popout(dashboardId, widgetId)),
    toggleFullscreen: () => call(bridge.windows.toggleFullscreen()),
    fitToScreen: () => call(bridge.windows.fitToScreen()),
    newWindow: () => call(bridge.windows.newWindow()),
  },
  events: bridge.events,
};

export const capabilities = {
  read: (permissions, key) => Boolean(permissions && permissions[key]),
};
