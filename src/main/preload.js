'use strict';
/**
 * Preload bridge. Exposes a narrow, named API — never ipcRenderer itself — so
 * the renderer cannot invoke arbitrary channels.
 */
const { contextBridge, ipcRenderer } = require('electron');

function on(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const call = (channel, payload) => ipcRenderer.invoke(channel, payload);

contextBridge.exposeInMainWorld('helios', {
  bootstrap: () => call('helios:app:bootstrap'),
  state: () => call('helios:app:state:get'),
  settings: {
    update: (patch) => call('helios:app:settings:update', { patch }),
  },
  theme: {
    update: (tokens, theme) => call('helios:app:theme:update', { tokens, theme }),
  },
  ui: {
    update: (patch) => call('helios:app:ui:update', patch),
  },
  metrics: () => call('helios:app:metrics'),
  confirm: {
    create: (kind, target, prompt) => call('helios:app:confirm:create', { kind, target, prompt }),
  },
  openExternal: (url) => call('helios:app:open-external', { url }),
  clipboard: {
    write: (text) => call('helios:clipboard:write', { text }),
  },

  dashboards: {
    create: (options) => call('helios:dashboard:create', options || {}),
    update: (id, patch) => call('helios:dashboard:update', { id, patch }),
    remove: (id) => call('helios:dashboard:delete', { id }),
    export: (id) => call('helios:dashboard:export', { id }),
    import: (bundle, file) => call('helios:dashboard:import', { bundle, file }),
  },

  widgets: {
    add: (dashboardId, widget) => call('helios:widget:add', { dashboardId, widget }),
    update: (dashboardId, widgetId, patch) => call('helios:widget:update', { dashboardId, widgetId, patch }),
    move: (dashboardId, widgetId, targetDashboardId) => call('helios:widget:move', { dashboardId, widgetId, targetDashboardId }),
    remove: (dashboardId, widgetId) => call('helios:widget:remove', { dashboardId, widgetId }),
  },

  templates: {
    save: (name, widget) => call('helios:templates:save', { name, widget }),
    remove: (id) => call('helios:templates:delete', { id }),
  },

  devices: {
    add: (device, credential) => call('helios:device:add', { device, credential }),
    importEzviz: (account) => call('helios:device:ezviz:import', account || {}),
    update: (deviceId, patch) => call('helios:device:update', { deviceId, patch }),
    remove: (deviceId) => call('helios:device:remove', { deviceId }),
    probe: (deviceId) => call('helios:device:probe', { deviceId }),
    reverseEngineer: (options) => call('helios:device:reverse-engineer', options || {}),
    connectivity: (deviceId) => call('helios:device:connectivity', { deviceId }),
    detect: (deviceId) => call('helios:device:detect', { deviceId }),
    detectAll: () => call('helios:device:detect:all', {}),
    pair: (deviceId, code) => call('helios:device:pair', { deviceId, code: code || '' }),
    status: (deviceId) => call('helios:device:status', { deviceId }),
    command: (deviceId, commandId, args, confirmationToken) =>
      call('helios:device:command', { deviceId, commandId, args, confirmationToken }),
    setCredential: (deviceId, credential) => call('helios:device:credential:set', { deviceId, credential }),
    clearCredential: (deviceId) => call('helios:device:credential:clear', { deviceId }),
    apps: (deviceId) => call('helios:device:apps', { deviceId }),
    screen: (deviceId) => call('helios:device:screen', { deviceId }),
    snapshot: (deviceId) => call('helios:device:snapshot', { deviceId }),
  },

  inventory: {
    build: () => call('helios:inventory:build', {}),
  },

  rea: {
    status: () => call('helios:rea:status'),
    analyse: (options) => call('helios:rea:analyse', options || {}),
  },

  alexa: {
    guide: (deviceId) => call('helios:alexa:guide', { deviceId }),
    assign: (deviceId, skillId) => call('helios:alexa:assign', { deviceId, skillId: skillId || null }),
    account: {
      status: () => call('helios:alexa:account:status'),
      connect: (credentials) => call('helios:alexa:account:connect', credentials || {}),
      disconnect: () => call('helios:alexa:account:disconnect'),
      sync: () => call('helios:alexa:account:sync'),
      refresh: (deviceIds) => call('helios:alexa:account:refresh', { deviceIds }),
      command: (deviceId, action, value) => call('helios:alexa:account:command', { deviceId, action, value }),
    },
    groups: {
      save: (group) => call('helios:alexa:groups:save', group || {}),
      remove: (groupId) => call('helios:alexa:groups:remove', { groupId }),
      command: (groupId, action, value) => call('helios:alexa:groups:command', { groupId, action, value }),
    },
    voice: (text) => call('helios:alexa:voice', { text }),
    listen: () => call('helios:alexa:listen'),
  },

  discovery: {
    scan: (options) => call('helios:discovery:scan', options || {}),
    report: (report) => call('helios:discovery:report', { report }),
  },

  data: {
    read: (widget, force) => call('helios:data:read', { widget, force }),
    snapshot: (url, allowSelfSigned) => call('helios:data:snapshot', { url, allowSelfSigned }),
    network: (host, ports) => call('helios:data:network', { host, ports }),
    action: (payload) => call('helios:data:action', payload || {}),
  },

  wifi: {
    history: (dir) => call('helios:wifi:history', { dir }),
  },

  watched: {
    history: (dir) => call('helios:youtube:history', { dir }),
    folders: (options) => call('helios:youtube:folders', options || {}),
    dirs: () => call('helios:watched:dirs', {}),
    publish: (payload) => call('helios:youtube:publish', payload || {}),
    choose: () => call('helios:watched:choose', {}),
    health: () => call('helios:youtube:health', {}),
  },

  sky: {
    now: (skyHost) => call('helios:sky:now', { skyHost }),
    devices: () => call('helios:sky:devices', {}),
    scan: () => call('helios:sky:scan', {}),
  },

  tv: {
    timeline: (since) => call('helios:tv:timeline', { since }),
  },

  mqtt: {
    subscribe: (brokerUrl, topic) => call('helios:mqtt:subscribe', { brokerUrl, topic }),
    unsubscribe: (brokerUrl, topic) => call('helios:mqtt:unsubscribe', { brokerUrl, topic }),
  },

  stream: {
    start: (widget) => call('helios:stream:start', { widget }),
    stop: (widgetId) => call('helios:stream:stop', { widgetId }),
  },

  ai: {
    status: () => call('helios:ai:status'),
    chat: (messages, context) => call('helios:ai:chat', { messages, context }),
    proposeWidget: (description) => call('helios:ai:propose-widget', { description }),
    briefing: () => call('helios:ai:briefing'),
    diagnose: () => call('helios:ai:diagnose'),
  },

  givenergy: {
    status: () => call('helios:givenergy:status'),
    keyStatus: () => call('helios:givenergy:key:status'),
    saveKey: (apiKey) => call('helios:givenergy:key:save', { apiKey }),
    verifyKey: () => call('helios:givenergy:key:verify'),
    clearKey: () => call('helios:givenergy:key:clear'),
    controlState: (section) => call('helios:givenergy:control:state', { section }),
    saveBatteryOptions: (options) => call('helios:givenergy:battery:save', { options }),
    savePreset: (presetId, settings) => call('helios:givenergy:preset:save', { presetId, settings }),
    setSolarCharging: (enabled) => call('helios:givenergy:solar:set', { enabled }),
    evCommand: (command, data) => call('helios:givenergy:ev:command', { command, data }),
    localState: () => call('helios:givenergy:local:state'),
    localConfirm: () => call('helios:givenergy:local:confirm'),
    localEnable: (enabled) => call('helios:givenergy:local:enable', { enabled }),
    localSaveCharge: (values) => call('helios:givenergy:local:charge', { values }),
    localSaveBattery: (values) => call('helios:givenergy:local:battery', { values }),
    publishSettings: (values) => call('helios:givenergy:publish', { values }),
    publishCost: () => call('helios:givenergy:publish:cost'),
    tariff: (values) => call('helios:givenergy:tariff', { values }),
    flows: (values) => call('helios:givenergy:flows', { values }),
    suppliers: () => call('helios:givenergy:supplier:list'),
    supplierTariffs: (values) => call('helios:givenergy:supplier:tariffs', { values }),
    supplierRates: (values) => call('helios:givenergy:supplier:rates', { values }),
  },

  recovery: {
    list: () => call('helios:recovery:list'),
    restore: (backupId) => call('helios:recovery:restore', { backupId }),
    resetLayout: (options) => call('helios:recovery:reset-layout', options || {}),
    resetConfig: (token) => call('helios:recovery:reset-config', { token }),
    export: () => call('helios:recovery:export'),
    import: (bundle, file, mode) => call('helios:recovery:import', { bundle, file, mode }),
    diagnostics: () => call('helios:recovery:diagnostics'),
  },

  audit: {
    tail: (limit) => call('helios:audit:tail', { limit }),
    search: (term, limit) => call('helios:audit:search', { term, limit }),
  },

  auth: {
    snapshot: () => call('helios:auth:snapshot'),
    unlock: (pin) => call('helios:auth:unlock', { pin }),
    lock: () => call('helios:auth:lock'),
    setPin: (pin) => call('helios:auth:set-pin', { pin }),
  },

  plugins: {
    list: () => call('helios:plugins:list'),
    setUserEnabled: (enabled) => call('helios:plugins:set-user-enabled', { enabled }),
  },

  windows: {
    popout: (dashboardId, widgetId) => call('helios:window:popout', { dashboardId, widgetId }),
    toggleFullscreen: () => call('helios:window:toggle-fullscreen'),
    fitToScreen: () => call('helios:window:fit'),
    newWindow: () => call('helios:window:new'),
  },

  events: {
    telemetry: (callback) => on('helios:telemetry', callback),
    telemetrySummary: (callback) => on('helios:telemetry:summary', callback),
    alert: (callback) => on('helios:alert', callback),
    discovery: (callback) => on('helios:discovery:progress', callback),
    stream: (callback) => on('helios:stream:data', callback),
    mqtt: (callback) => on('helios:mqtt:message', callback),
    givenergyProgress: (callback) => on('helios:givenergy:progress', callback),
    auth: (callback) => on('helios:app:auth', callback),
    plugins: (callback) => on('helios:app:plugins', callback),
    fullscreen: (callback) => on('helios:window:fullscreen', callback),
    stateChanged: (callback) => on('helios:app:state-changed', callback),
  },
});
