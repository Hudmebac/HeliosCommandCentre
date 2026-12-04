'use strict';
/**
 * Helios shared schema: the single source of truth for device types, widget
 * kinds, dashboard shape, state migration and validation.
 *
 * This module is CommonJS and is consumed by the main process and the tests.
 * The renderer receives the same catalogue over IPC (see ipc.js) instead of
 * importing it, so there is exactly one definition in the codebase.
 */

const SCHEMA_VERSION = 1;
const APP_NAME = 'Helios Command Centre';
const GRID_COLUMNS = 12;
const MIN_WIDGET_W = 2;
const MIN_WIDGET_H = 2;
const TILE_SIZE_PRESETS = [
  { id: 'small', label: 'Small', w: 2, h: 2, hint: 'Compact' },
  { id: 'medium', label: 'Medium', w: 4, h: 3, hint: 'Standard' },
  { id: 'large', label: 'Large', w: 6, h: 6, hint: 'Feature tile' },
  { id: '2x2', label: '2 × 2', w: 2, h: 2 },
  { id: '3x3', label: '3 × 3', w: 3, h: 3 },
  { id: '4x4', label: '4 × 4', w: 4, h: 4 },
  { id: '5x5', label: '5 × 5', w: 5, h: 5 },
  { id: '6x6', label: '6 × 6', w: 6, h: 6 },
  { id: '7x7', label: '7 × 7', w: 7, h: 7 },
  { id: 'landscape', label: 'Landscape', w: 8, h: 5, hint: 'Wide' },
  { id: 'portrait', label: 'Portrait', w: 5, h: 8, hint: 'Tall' },
];

const DEVICE_TYPES = [
  { id: 'androidtv', label: 'Android TV', plugin: 'androidtv', group: 'Media' },
  { id: 'streaming', label: 'Streaming device', plugin: 'androidtv', group: 'Media' },
  { id: 'tv_lg', label: 'LG television', plugin: 'lgwebos', group: 'Media' },
  { id: 'sky', label: 'Sky box / Sky Stream / Glass', plugin: 'sky', group: 'Media' },
  { id: 'alexa', label: 'Amazon Echo / Alexa', plugin: 'alexa', group: 'Voice' },
  { id: 'media_server', label: 'Media server', plugin: 'webapp', group: 'Media' },
  { id: 'light', label: 'Smart light', plugin: 'homeassistant', group: 'Smart home' },
  { id: 'tapo_light', label: 'TP-Link Tapo bulb', plugin: 'tplink', group: 'Smart home', defaultPort: 80 },
  { id: 'tuya_light', label: 'Tuya / Smart Life bulb', plugin: 'tuya', group: 'Smart home', defaultPort: 6668 },
  { id: 'thermostat', label: 'Thermostat', plugin: 'homeassistant', group: 'Smart home' },
  { id: 'heating', label: 'Heating system', plugin: 'halo', group: 'Smart home' },
  { id: 'plug', label: 'Smart plug', plugin: 'homeassistant', group: 'Smart home' },
  { id: 'tapo_plug', label: 'TP-Link Tapo plug', plugin: 'tplink', group: 'Smart home', defaultPort: 80 },
  { id: 'tuya_plug', label: 'Tuya / Smart Life plug', plugin: 'tuya', group: 'Smart home', defaultPort: 6668 },
  { id: 'home_automation', label: 'Home automation hub', plugin: 'homeassistant', group: 'Smart home' },
  { id: 'camera', label: 'Camera', plugin: 'camera', group: 'Security' },
  { id: 'cctv', label: 'CCTV / NVR', plugin: 'camera', group: 'Security' },
  { id: 'cam720', label: 'Cam720 / Jooan camera', plugin: 'cam720', group: 'Security', defaultPort: 80 },
  { id: 'network', label: 'Network equipment', plugin: 'router', group: 'Infrastructure' },
  { id: 'nas', label: 'NAS / storage', plugin: 'nas', group: 'Infrastructure' },
  { id: 'ai_service', label: 'Local AI service', plugin: 'ai', group: 'Services' },
  { id: 'web', label: 'Web interface', plugin: 'webapp', group: 'Services' },
  { id: 'energy', label: 'Energy monitor', plugin: 'energy', group: 'Energy' },
  { id: 'mqtt', label: 'MQTT broker', plugin: 'mqtt', group: 'Services' },
  { id: 'frigate', label: 'Frigate NVR', plugin: 'frigate', group: 'Security' },
  { id: 'generic', label: 'Generic / other', plugin: 'webapp', group: 'Services' },
];

const DEVICE_TYPE_IDS = DEVICE_TYPES.map((t) => t.id);

/** Field helper keeps widget metadata compact and consistent. */
const f = (key, label, type, extra) => Object.assign({ key, label, type }, extra || {});

const DATA_SOURCE_FIELD = f('source', 'Data source', 'select', {
  default: 'device',
  options: [
    { value: 'device', label: 'Device / plugin' },
    { value: 'http', label: 'HTTP JSON endpoint' },
    { value: 'mqtt', label: 'MQTT topic' },
    { value: 'websocket', label: 'WebSocket feed' },
    { value: 'static', label: 'Static value' },
    { value: 'ai', label: 'Helios AI' },
  ],
});

const URL_FIELD = f('url', 'URL', 'url', {
  placeholder: 'http://192.168.1.10/api/status',
  help: 'Fetched by the main process. Renderer never talks to the network directly.',
});

const PATH_FIELD = f('jsonPath', 'Value path', 'text', {
  placeholder: 'data.temperature',
  help: 'Dot path into the JSON response. Leave blank for the whole document.',
});

const INTERVAL_FIELD = f('intervalSec', 'Refresh (seconds)', 'number', {
  default: 15, min: 5, max: 3600, step: 5,
});

/**
 * Widget catalogue. `needsDevice` widgets bind to a configured device and are
 * served by its plugin; `source` widgets bind to an arbitrary data source so a
 * user can build something for a device Helios has no plugin for yet.
 */
const WIDGET_KINDS = [
  {
    id: 'status',
    label: 'Device status',
    group: 'Status',
    description: 'Health, reachability and latency for one device.',
    needsDevice: true,
    defaultSize: [3, 3],
    fields: [
      f('showLatency', 'Show latency', 'boolean', { default: true }),
      f('showPlugin', 'Show plugin and protocol', 'boolean', { default: true }),
    ],
  },
  {
    id: 'device-control',
    label: 'Device controls',
    group: 'Device',
    description: 'Power, volume and plugin commands as a compact control cluster.',
    needsDevice: true,
    defaultSize: [3, 4],
    fields: [
      f('layout', 'Layout', 'select', {
        default: 'full',
        options: [
          { value: 'compact', label: 'Compact' },
          { value: 'full', label: 'Full' },
        ],
      }),
      f('confirmDestructive', 'Confirm power-off', 'boolean', { default: true }),
    ],
  },
  {
    id: 'alexa-list',
    label: 'Alexa device list',
    group: 'Smart home',
    description: 'Responsive cards for Alexa switches, dimmers and colour lights.',
    needsDevice: false,
    defaultSize: [6, 5],
    fields: [
      f('deviceIds', 'Alexa device IDs', 'text', {
        default: '',
        placeholder: 'Added from the Alexa page',
        help: 'Use “Add to dashboard” next to a device on the Alexa page. IDs are stored as a comma-separated list.',
      }),
      f('groupIds', 'Alexa group IDs', 'text', {
        default: '',
        placeholder: 'Added from the Alexa page',
        help: 'Use “Add to dashboard” on a linked group on the Alexa page. Groups get one control for every member.',
      }),
      f('columns', 'Columns', 'select', {
        default: 'auto',
        options: [
          { value: 'auto', label: 'Auto (fit tile)' },
          { value: '1', label: '1 column' },
          { value: '2', label: '2 columns' },
          { value: '3', label: '3 columns' },
        ],
        help: 'Or use the Columns picker directly on the tile.',
      }),
      f('showBrightness', 'Show brightness', 'boolean', { default: true }),
      f('showColor', 'Show colour', 'boolean', { default: true }),
      f('refreshSec', 'Refresh (seconds)', 'number', { default: 15, min: 5, max: 300, step: 5 }),
    ],
  },
  {
    id: 'camera',
    label: 'Camera feed',
    group: 'Security',
    description: 'Snapshot or MJPEG stream, proxied through the main process.',
    needsDevice: true,
    defaultSize: [4, 4],
    fields: [
      f('mode', 'Mode', 'select', {
        default: 'snapshot',
        options: [
          { value: 'snapshot', label: 'Snapshot (polled)' },
          { value: 'mjpeg', label: 'MJPEG stream' },
          f ? { value: 'embed', label: 'Embedded web view' } : null,
        ].filter(Boolean),
      }),
      f('streamUrl', 'Stream / snapshot URL override', 'url', {
        placeholder: 'http://192.168.1.20/snapshot.jpg',
      }),
      f('imageFit', 'Image fit', 'select', {
        default: 'fill',
        options: [
          { value: 'fill', label: 'Stretch to fill tile' },
          { value: 'contain', label: 'Show whole image' },
          { value: 'cover', label: 'Fill tile and crop' },
        ],
      }),
      f('refreshSec', 'Snapshot refresh (seconds)', 'number', { default: 0.5, min: 0.5, max: 120, step: 0.5 }),
    ],
  },
  {
    id: 'thermostat',
    label: 'Thermostat',
    group: 'Smart home',
    description: 'Current temperature, target and setpoint control.',
    needsDevice: true,
    defaultSize: [3, 3],
    fields: [
      f('entity', 'Entity id', 'text', { placeholder: 'climate.living_room' }),
      f('unit', 'Unit', 'text', { default: '°C' }),
      f('min', 'Minimum', 'number', { default: 5 }),
      f('max', 'Maximum', 'number', { default: 30 }),
    ],
  },
  {
    id: 'media',
    label: 'Now playing',
    group: 'Media',
    description: 'Media title, app and playback controls.',
    needsDevice: true,
    defaultSize: [4, 3],
    fields: [
      f('showArtwork', 'Show artwork', 'boolean', { default: true }),
      f('showTransport', 'Show transport controls', 'boolean', { default: true }),
    ],
  },
  {
    id: 'network',
    label: 'Network',
    group: 'Network',
    description: 'Reachability, latency and open ports for a host.',
    needsDevice: false,
    defaultSize: [4, 3],
    fields: [
      f('host', 'Host', 'text', { placeholder: '192.168.1.1' }),
      f('ports', 'Ports to watch', 'text', { default: '80,443', placeholder: '80,443,22' }),
      f('showPorts', 'Show port grid', 'boolean', { default: true }),
    ],
  },
  {
    id: 'firetv',
    label: 'Fire TV remote',
    group: 'Media',
    description: 'Live screen capture with a d-pad, media keys and the installed app list.',
    needsDevice: true,
    defaultSize: [7, 9],
    fields: [
      f('refreshSec', 'Screen refresh (seconds)', 'number', { default: 2, min: 2, max: 30, step: 1 }),
      f('showApps', 'Show the app list', 'boolean', { default: true }),
    ],
  },
  {
    id: 'skyinput',
    label: 'Sky input',
    group: 'Media',
    description: 'Whether the TV is showing the Sky puck and whether the puck answers on the network.',
    needsDevice: false,
    defaultSize: [4, 3],
    fields: [
      f('skyHost', 'Sky puck host', 'text', { placeholder: '192.168.0.36' }),
      f('refreshSec', 'Refresh (seconds)', 'number', { default: 5, min: 3, max: 60, step: 1 }),
    ],
  },
  {
    id: 'skylist',
    label: 'Sky units',
    group: 'Media',
    description: 'Every Sky Stream or Sky Glass unit Helios has seen, online or off.',
    needsDevice: false,
    defaultSize: [5, 4],
    fields: [
      f('refreshSec', 'Refresh (seconds)', 'number', { default: 30, min: 10, max: 120, step: 5 }),
    ],
  },
  {
    id: 'wifi-link',
    label: 'Wi-Fi link',
    group: 'Network',
    description: 'Band, channel, PHY rate and signal from the Home WiFi log.',
    needsDevice: false,
    defaultSize: [4, 3],
    fields: [
      f('showChannel', 'Show channel', 'boolean', { default: true }),
      f('showSignal', 'Show signal', 'boolean', { default: true }),
    ],
  },
  {
    id: 'wifi-speed',
    label: 'Wi-Fi throughput',
    group: 'Network',
    description: 'Download rate per stream and latency from the Home WiFi log.',
    needsDevice: false,
    defaultSize: [5, 3],
    fields: [
      f('showLatency', 'Show latency', 'boolean', { default: true }),
      f('runs', 'Runs in the trend', 'number', { default: 12, min: 4, max: 30 }),
    ],
  },
  {
    id: 'graph',
    label: 'Graph',
    group: 'Data',
    description: 'Historical series rendered from telemetry or a JSON number.',
    needsDevice: false,
    defaultSize: [5, 3],
    fields: [
      DATA_SOURCE_FIELD,
      URL_FIELD,
      PATH_FIELD,
      f('unit', 'Unit', 'text', { placeholder: 'W' }),
      f('samples', 'Samples kept', 'number', { default: 60, min: 10, max: 240 }),
      INTERVAL_FIELD,
    ],
  },
  {
    id: 'alerts',
    label: 'Alerts',
    group: 'Status',
    description: 'Warnings and events raised by the device or the platform.',
    needsDevice: false,
    defaultSize: [4, 3],
    fields: [
      f('severity', 'Minimum severity', 'select', {
        default: 'info',
        options: [
          { value: 'info', label: 'Info and above' },
          { value: 'warning', label: 'Warning and above' },
          { value: 'critical', label: 'Critical only' },
        ],
      }),
      f('limit', 'Rows', 'number', { default: 6, min: 1, max: 30 }),
    ],
  },
  {
    id: 'ai',
    label: 'Helios AI',
    group: 'AI',
    description: 'Local model status, latency and one-click briefing.',
    needsDevice: false,
    defaultSize: [4, 3],
    fields: [
      f('prompt', 'Quick prompt', 'text', { placeholder: 'Summarise the state of the network' }),
      f('showModel', 'Show model details', 'boolean', { default: true }),
    ],
  },
  {
    id: 'gauge',
    label: 'Gauge',
    group: 'Data',
    description: 'Arc gauge for one numeric value with optional thresholds.',
    needsDevice: false,
    defaultSize: [3, 3],
    fields: [
      DATA_SOURCE_FIELD,
      URL_FIELD,
      PATH_FIELD,
      f('unit', 'Unit', 'text', { placeholder: '%' }),
      f('min', 'Scale minimum', 'number', { default: 0 }),
      f('max', 'Scale maximum', 'number', { default: 100 }),
      f('warnAt', 'Warn threshold', 'number', { default: 75 }),
      f('critAt', 'Critical threshold', 'number', { default: 90 }),
      INTERVAL_FIELD,
    ],
  },
  {
    id: 'switch',
    label: 'Switch',
    group: 'Control',
    description: 'Toggle a boolean over MQTT or HTTP, with explicit confirmation rules.',
    needsDevice: false,
    defaultSize: [3, 2],
    fields: [
      f('transport', 'Transport', 'select', {
        default: 'http',
        options: [
          { value: 'http', label: 'HTTP request' },
          { value: 'mqtt', label: 'MQTT publish' },
        ],
      }),
      f('url', 'State URL', 'url', { placeholder: 'http://192.168.1.30/state' }),
      PATH_FIELD,
      f('onUrl', 'Turn-on URL', 'url', { placeholder: 'http://192.168.1.30/on' }),
      f('offUrl', 'Turn-off URL', 'url', { placeholder: 'http://192.168.1.30/off' }),
      f('topic', 'MQTT topic (state)', 'text', { placeholder: 'home/lamp/state' }),
      f('onPayload', 'On payload', 'text', { default: 'ON' }),
      f('offPayload', 'Off payload', 'text', { default: 'OFF' }),
      f('label', 'Label', 'text', { placeholder: 'Desk lamp' }),
      INTERVAL_FIELD,
    ],
  },
  {
    id: 'button',
    label: 'Button',
    group: 'Control',
    description: 'Fire one HTTP request or MQTT message.',
    needsDevice: false,
    defaultSize: [2, 2],
    fields: [
      f('label', 'Label', 'text', { default: 'Run' }),
      f('transport', 'Transport', 'select', {
        default: 'http',
        options: [
          { value: 'http', label: 'HTTP request' },
          { value: 'mqtt', label: 'MQTT publish' },
        ],
      }),
      f('url', 'URL', 'url', { placeholder: 'http://192.168.1.40/action' }),
      f('method', 'Method', 'select', {
        default: 'POST',
        options: [
          { value: 'GET', label: 'GET' },
          { value: 'POST', label: 'POST' },
          { value: 'PUT', label: 'PUT' },
        ],
      }),
      f('body', 'Request body (JSON)', 'textarea', { placeholder: '{"scene":"evening"}' }),
      f('topic', 'MQTT topic', 'text', { placeholder: 'home/scene/evening' }),
      f('payload', 'MQTT payload', 'text', { default: 'ON' }),
      f('destructive', 'Destructive action', 'boolean', { default: false }),
    ],
  },
  {
    id: 'indicator',
    label: 'Indicator',
    group: 'Status',
    description: 'Single lamp-style boolean with an inline label.',
    needsDevice: false,
    defaultSize: [2, 2],
    fields: [
      DATA_SOURCE_FIELD,
      URL_FIELD,
      PATH_FIELD,
      f('label', 'Label', 'text', { placeholder: 'Front door' }),
      f('trueLabel', 'True label', 'text', { default: 'On' }),
      f('falseLabel', 'False label', 'text', { default: 'Off' }),
      INTERVAL_FIELD,
    ],
  },
  {
    id: 'label',
    label: 'Label',
    group: 'Data',
    description: 'Text from a data source, or plain static text.',
    needsDevice: false,
    defaultSize: [3, 2],
    fields: [
      DATA_SOURCE_FIELD,
      URL_FIELD,
      PATH_FIELD,
      f('text', 'Static text', 'text', { placeholder: 'Cinema room' }),
      f('template', 'Format', 'text', { placeholder: 'CPU {value}%' }),
      f('size', 'Text size', 'select', {
        default: 'md',
        options: [
          { value: 'sm', label: 'Small' },
          { value: 'md', label: 'Medium' },
          { value: 'lg', label: 'Large' },
        ],
      }),
      INTERVAL_FIELD,
    ],
  },
  {
    id: 'chart',
    label: 'Chart',
    group: 'Data',
    description: 'Bar or line chart of a numeric series.',
    needsDevice: false,
    defaultSize: [5, 3],
    fields: [
      DATA_SOURCE_FIELD,
      URL_FIELD,
      PATH_FIELD,
      f('style', 'Style', 'select', {
        default: 'line',
        options: [
          { value: 'line', label: 'Line' },
          { value: 'bar', label: 'Bar' },
        ],
      }),
      f('samples', 'Samples kept', 'number', { default: 40, min: 5, max: 240 }),
      f('unit', 'Unit', 'text', { placeholder: 'Mbps' }),
      INTERVAL_FIELD,
    ],
  },
  {
    id: 'embed',
    label: 'Embedded web view',
    group: 'Web',
    description: 'Embed a router, NAS, CCTV or automation web UI inside the dashboard.',
    needsDevice: false,
    defaultSize: [6, 5],
    fields: [
      f('url', 'URL', 'url', { placeholder: 'http://192.168.1.1/' }),
      f('label', 'Label', 'text', { placeholder: 'Router admin' }),
      f('reloadMinutes', 'Auto reload (0 = never)', 'number', { default: 0, min: 0, max: 720 }),
    ],
  },
  {
    id: 'json-feed',
    label: 'JSON feed',
    group: 'Data',
    description: 'Render a JSON array as a compact list.',
    needsDevice: false,
    defaultSize: [4, 4],
    fields: [
      f('url', 'URL', 'url', { placeholder: 'http://192.168.1.50/api/items' }),
      f('itemsPath', 'Items path', 'text', { placeholder: 'data.items' }),
      f('titlePath', 'Title path', 'text', { default: 'name' }),
      f('valuePath', 'Value path', 'text', { default: 'value' }),
      f('limit', 'Rows', 'number', { default: 8, min: 1, max: 40 }),
      INTERVAL_FIELD,
    ],
  },
  {
    id: 'mqtt-feed',
    label: 'MQTT feed',
    group: 'MQTT',
    description: 'Live value from an MQTT topic.',
    needsDevice: false,
    defaultSize: [3, 2],
    fields: [
      f('brokerUrl', 'Broker', 'text', { default: 'mqtt://127.0.0.1:1883', placeholder: 'mqtt://host:1883' }),
      f('topic', 'Topic', 'text', { placeholder: 'home/sensor/temperature' }),
      f('valuePath', 'Payload path', 'text', { placeholder: 'value' }),
      f('unit', 'Unit', 'text', { placeholder: '°C' }),
      f('label', 'Label', 'text', { placeholder: 'Hall temperature' }),
    ],
  },
  {
    id: 'websocket-feed',
    label: 'WebSocket feed',
    group: 'Data',
    description: 'Live value from a WebSocket stream.',
    needsDevice: false,
    defaultSize: [3, 3],
    fields: [
      f('url', 'WebSocket URL', 'url', { placeholder: 'ws://192.168.1.60/feed' }),
      f('valuePath', 'Payload path', 'text', { placeholder: 'data.value' }),
      f('label', 'Label', 'text', { placeholder: 'Inverter output' }),
      f('unit', 'Unit', 'text', { placeholder: 'W' }),
    ],
  },
  {
    id: 'clock',
    label: 'Clock',
    group: 'Status',
    description: 'Local time and date for the operations wall.',
    needsDevice: false,
    defaultSize: [3, 2],
    fields: [
      f('showSeconds', 'Show seconds', 'boolean', { default: true }),
      f('label', 'Label', 'text', { placeholder: 'Home' }),
    ],
  },
];

const WIDGET_KIND_IDS = WIDGET_KINDS.map((k) => k.id);

const DASHBOARD_PRESETS = [
  { id: 'main', name: 'Main', icon: '◎', description: 'Whole-home status.' },
  { id: 'media', name: 'Media', icon: '▶', description: 'TVs, streaming and media servers.' },
  { id: 'smart-home', name: 'Smart Home', icon: '✷', description: 'Lights, climate and sensors.' },
  { id: 'security', name: 'Security', icon: '⊘', description: 'Cameras, alarms and monitoring.' },
  { id: 'network', name: 'Network', icon: '≋', description: 'Routers, switches and links.' },
  { id: 'energy', name: 'Energy', icon: '⚡', description: 'Solar, battery and consumption.' },
  { id: 'ai', name: 'AI', icon: '✧', description: 'Agent activity and automation.' },
];

const DEFAULT_SETTINGS = {
  theme: 'dark',
  themePresetVersion: 2,
  accent: '#e8b35b',
  density: 'comfortable',
  scale: 1,
  fontFamily: 'Segoe UI',
  monoFamily: 'Cascadia Mono',
  reduceMotion: false,
  highContrast: false,
  confirmDestructive: true,
  telemetryIntervalMs: 15000,
  discoveryTimeoutSec: 6,
  allowUserPlugins: false,
  hideCredentialsInLogs: true,
  cameraRefreshMigratedHalf: false,
  wifiTilesAdded: false,
  fireTvTileAdded: false,
  fireTvRefreshRaised: false,
  fireTvFastRefresh: false,
  skyInputTileAdded: false,
  skyListTileAdded: false,
  ai: {
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    model: 'qwen3.5:4b',
    timeoutMs: 45000,
  },
  security: {
    requirePinForDestructive: false,
    pinSalt: '',
    pinHash: '',
  },
  netScan: {
    subnet: '',
    ports: '22,53,80,443,3000,3001,4070,5000,5001,5555,7000,8008,8009,8080,8123,8443,8888,8899,9000,1883,32400,4747,49152',
    names: {},
  },
  webEmbeds: {
    allowHttp: true,
    allowSelfSigned: false,
  },
  alexaAccount: {
    state: 'disconnected',
    email: '',
    amazonPage: 'amazon.co.uk',
    proxyUrl: '',
    lastError: '',
    connectedAt: '',
    syncedAt: '',
    deviceCount: 0,
  },
  alexaGroups: [],
};

const THEME_PRESETS = {
  dark: {
    bg: '#0f1115',
    bgElevated: '#15181e',
    panel: '#191d24',
    panelAlt: '#20252e',
    border: '#313844',
    text: '#f0f2f6',
    textMuted: '#a2acba',
    accent: '#e8b35b',
    success: '#74d39b',
    warning: '#f2a65a',
    danger: '#f08080',
    radius: 10,
  },
  light: {
    bg: '#f3f1eb',
    bgElevated: '#faf9f5',
    panel: '#fefdfb',
    panelAlt: '#f6f3ec',
    border: '#dcd5c8',
    text: '#24221d',
    textMuted: '#6d685e',
    accent: '#8a5a12',
    success: '#237a4b',
    warning: '#9a5b00',
    danger: '#b42318',
    radius: 10,
  },
};

const THEME_PRESET_VERSION = 2;

// The previous release wrote its preset into every state file, so a preset-only
// change would be invisible on existing installs. Recognise those exact values
// and upgrade only untouched themes; custom colours are always preserved.
const LEGACY_THEME_PRESETS = {
  dark: {
    bg: '#070b12',
    bgElevated: '#0d1420',
    panel: '#111a28',
    panelAlt: '#16202f',
    border: '#22314a',
    text: '#e7eefb',
    textMuted: '#93a4bf',
    accent: '#5ad1ff',
    success: '#4ade80',
    warning: '#fbbf24',
    danger: '#f87171',
    radius: 12,
  },
  light: {
    bg: '#eef2f8',
    bgElevated: '#f7f9fc',
    panel: '#ffffff',
    panelAlt: '#f1f5fb',
    border: '#cdd8e8',
    text: '#152033',
    textMuted: '#5a6b85',
    accent: '#0b7fbf',
    success: '#15803d',
    warning: '#b45309',
    danger: '#b91c1c',
    radius: 12,
  },
};

const DEFAULT_THEME_TOKENS = THEME_PRESETS.dark;

function uid(prefix) {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix || 'id'}_${stamp}${rand}`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function num(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function widgetKind(kind) {
  return WIDGET_KINDS.find((entry) => entry.id === kind) || null;
}

function makeWidget(kind, overrides) {
  const meta = widgetKind(kind) || WIDGET_KINDS[0];
  const size = meta.defaultSize || [3, 3];
  const config = {};
  for (const field of meta.fields) {
    if (field.default !== undefined) config[field.key] = field.default;
  }
  return Object.assign(
    {
      id: uid('w'),
      kind: meta.id,
      title: meta.label,
      deviceId: '',
      x: 0,
      y: 0,
      w: size[0],
      h: size[1],
      config,
    },
    isPlainObject(overrides) ? overrides : {}
  );
}

/** The portal is the account's own sign-in: this app only ever loads its
    origin, so a pasted URL cannot point the embedded panel anywhere else. */
function portalUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:') return '';
    if (url.hostname !== 'givenergy.cloud' && !url.hostname.endsWith('.givenergy.cloud')) return '';
    return url.href.slice(0, 300);
  } catch {
    return '';
  }
}

function sanitiseWidget(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const meta = widgetKind(source.kind) || widgetKind('label');
  const size = meta.defaultSize || [3, 3];
  const config = isPlainObject(source.config) ? Object.assign({}, source.config) : {};
  for (const field of meta.fields) {
    if (config[field.key] === undefined && field.default !== undefined) {
      config[field.key] = field.default;
    }
  }
  if (meta.id === 'camera') {
    const refresh = Number(config.refreshSec);
    if (!Number.isFinite(refresh) || refresh < 0.5) config.refreshSec = 0.5;
  }
  return {
    id: typeof source.id === 'string' && source.id ? source.id : uid('w'),
    kind: meta.id,
    title: typeof source.title === 'string' ? source.title.slice(0, 120) : meta.label,
    deviceId: typeof source.deviceId === 'string' ? source.deviceId : '',
    x: clamp(Math.round(num(source.x, 0)), 0, GRID_COLUMNS - 1),
    y: clamp(Math.round(num(source.y, 0)), 0, 500),
    w: clamp(Math.round(num(source.w, size[0])), MIN_WIDGET_W, GRID_COLUMNS),
    h: clamp(Math.round(num(source.h, size[1])), MIN_WIDGET_H, 40),
    config,
  };
}

function widgetsOverlap(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function firstFreeSlot(placed, w, h) {
  for (let y = 0; y < 500; y += 1) {
    for (let x = 0; x <= GRID_COLUMNS - w; x += 1) {
      const candidate = { x, y, w, h };
      if (!placed.some((other) => widgetsOverlap(candidate, other))) return candidate;
    }
  }
  const bottom = placed.reduce((max, other) => Math.max(max, other.y + other.h), 0);
  return { x: 0, y: bottom };
}

/** Move a widget to another dashboard without changing its id, device or config. */
function moveWidgetBetweenDashboards(source, target, widgetId) {
  if (!source || !target) throw new Error('dashboard not found');
  if (source.id === target.id) throw new Error('choose a different dashboard');
  const index = source.widgets.findIndex((widget) => widget.id === widgetId);
  if (index < 0) throw new Error('widget not found');
  if (target.widgets.some((widget) => widget.id === widgetId)) throw new Error('widget already exists on that dashboard');
  const widget = source.widgets.splice(index, 1)[0];
  target.widgets = flowWidgets(target.widgets);
  const slot = firstFreeSlot(target.widgets, widget.w, widget.h);
  const moved = sanitiseWidget(Object.assign({}, widget, { x: slot.x, y: slot.y }));
  target.widgets.push(moved);
  return moved;
}

/** Pack imported or reset layouts downwards so widgets never overlap. */
function flowWidgets(widgets) {
  const occupied = [];
  const sorted = widgets.slice().sort((a, b) => a.y - b.y || a.x - b.x);
  for (const widget of sorted) {
    widget.w = clamp(widget.w, MIN_WIDGET_W, GRID_COLUMNS);
    widget.x = clamp(widget.x, 0, GRID_COLUMNS - widget.w);
    let y = widget.y;
    let guard = 0;
    while (occupied.some((other) => widgetsOverlap({ ...widget, y }, other)) && guard < 500) {
      y += 1;
      guard += 1;
    }
    widget.y = y;
    occupied.push({ x: widget.x, y: widget.y, w: widget.w, h: widget.h });
  }
  return sorted;
}

function sanitiseDashboard(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const widgets = (Array.isArray(source.widgets) ? source.widgets : []).map(sanitiseWidget);
  return {
    id: typeof source.id === 'string' && source.id ? source.id : uid('dash'),
    name: typeof source.name === 'string' && source.name.trim() ? source.name.trim().slice(0, 80) : 'Untitled dashboard',
    icon: typeof source.icon === 'string' ? source.icon.slice(0, 4) : '◇',
    description: typeof source.description === 'string' ? source.description.slice(0, 280) : '',
    columns: GRID_COLUMNS,
    widgets: flowWidgets(widgets),
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : new Date().toISOString(),
    template: source.template === true,
  };
}

function sanitiseDevice(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const type = DEVICE_TYPE_IDS.includes(source.type) ? source.type : 'generic';
  const port = clamp(Math.round(num(source.port, 0)), 0, 65535);
  return {
    id: typeof source.id === 'string' && source.id ? source.id : uid('dev'),
    name: typeof source.name === 'string' && source.name.trim() ? source.name.trim().slice(0, 80) : 'Unnamed device',
    type,
    pluginId: typeof source.pluginId === 'string' && source.pluginId ? source.pluginId : null,
    host: typeof source.host === 'string' ? source.host.trim().slice(0, 255) : '',
    port,
    secure: source.secure === true,
    baseUrl: typeof source.baseUrl === 'string' ? source.baseUrl.trim().slice(0, 500) : '',
    credentialId: typeof source.credentialId === 'string' ? source.credentialId : '',
    room: typeof source.room === 'string' ? source.room.slice(0, 60) : '',
    tags: Array.isArray(source.tags) ? source.tags.slice(0, 12).map((tag) => String(tag).slice(0, 32)) : [],
    notes: typeof source.notes === 'string' ? source.notes.slice(0, 2000) : '',
    pinned: source.pinned === true,
    enabled: source.enabled !== false,
    capabilities: isPlainObject(source.capabilities) ? source.capabilities : {},
    discoveredFrom: typeof source.discoveredFrom === 'string' ? source.discoveredFrom : '',
    model: typeof source.model === 'string' ? source.model.slice(0, 160) : '',
    manufacturer: typeof source.manufacturer === 'string' ? source.manufacturer.slice(0, 160) : '',
    firmware: typeof source.firmware === 'string' ? source.firmware.slice(0, 160) : '',
    createdAt: typeof source.createdAt === 'string' ? source.createdAt : new Date().toISOString(),
  };
}

function defaultState() {
  const now = new Date().toISOString();
  const dashboards = DASHBOARD_PRESETS.map((preset, index) =>
    sanitiseDashboard({
      id: preset.id,
      name: preset.name,
      icon: preset.icon,
      description: preset.description,
      widgets: [],
      updatedAt: now,
    })
  );
  return {
    version: SCHEMA_VERSION,
    createdAt: now,
    updatedAt: now,
    settings: structuredCloneSafe(DEFAULT_SETTINGS),
    themeTokens: structuredCloneSafe(DEFAULT_THEME_TOKENS),
    dashboards,
    devices: [],
    widgetTemplates: [],
    plugins: { disabled: [], userPluginHashes: {} },
    ui: { activeDashboardId: dashboards[0].id, sidebarCollapsed: false, lastView: 'dashboard', givenergyPortalUrl: 'https://givenergy.cloud/dashboard', givenergyLocalHost: '', givenergyKeyVerification: null, givenergyLocalControl: null, givenergyAllowance: null, givenergyTariff: null, givenergyTab: null, wifiDir: '', watchedDir: '', skyHost: '' },
  };
}

function structuredCloneSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

const APPEND_ONLY_KEYS = new Set([
  'version', 'createdAt', 'updatedAt', 'dashboards', 'devices', 'widgetTemplates',
  'settings', 'themeTokens', 'plugins', 'ui',
]);

function validateState(state) {
  const errors = [];
  if (!isPlainObject(state)) return ['state must be an object'];
  if (state.version !== SCHEMA_VERSION) errors.push(`unsupported schema version: ${state.version}`);
  if (!isPlainObject(state.settings)) errors.push('settings must be an object');
  if (!isPlainObject(state.ui)) errors.push('ui must be an object');
  if (!Array.isArray(state.dashboards)) errors.push('dashboards must be an array');
  if (!Array.isArray(state.devices)) errors.push('devices must be an array');
  if (!Array.isArray(state.widgetTemplates)) errors.push('widgetTemplates must be an array');

  if (Array.isArray(state.dashboards)) {
    const ids = new Set();
    for (const dashboard of state.dashboards) {
      if (!dashboard || !dashboard.id) errors.push('dashboard missing id');
      else if (ids.has(dashboard.id)) errors.push(`duplicate dashboard id: ${dashboard.id}`);
      else ids.add(dashboard.id);
      if (!Array.isArray(dashboard.widgets)) errors.push(`dashboard ${dashboard.id} widgets must be an array`);
      else if (dashboard.widgets.some((widget) => !widgetKind(widget.kind))) {
        errors.push(`dashboard ${dashboard.id} contains an unknown widget kind`);
      }
    }
  }

  if (Array.isArray(state.devices)) {
    const ids = new Set();
    for (const device of state.devices) {
      if (!device || !device.id) errors.push('device missing id');
      else if (ids.has(device.id)) errors.push(`duplicate device id: ${device.id}`);
      else ids.add(device.id);
      if (device && !DEVICE_TYPE_IDS.includes(device.type)) errors.push(`device ${device.id} has unknown type ${device.type}`);
    }
  }

  const interval = state.settings && state.settings.telemetryIntervalMs;
  if (interval !== undefined && (!Number.isFinite(interval) || interval < 2000)) {
    errors.push('telemetryIntervalMs must be at least 2000');
  }
  return errors;
}

/** Fill in anything a newer version added without discarding user data. */
function migrateState(raw) {
  if (!isPlainObject(raw)) return defaultState();
  const state = Object.assign(defaultState(), raw);
  state.version = SCHEMA_VERSION;
  state.settings = Object.assign(structuredCloneSafe(DEFAULT_SETTINGS), isPlainObject(raw.settings) ? raw.settings : {});
  state.settings.ai = Object.assign(
    structuredCloneSafe(DEFAULT_SETTINGS.ai),
    isPlainObject(raw.settings && raw.settings.ai) ? raw.settings.ai : {}
  );
  state.settings.security = Object.assign(
    structuredCloneSafe(DEFAULT_SETTINGS.security),
    isPlainObject(raw.settings && raw.settings.security) ? raw.settings.security : {}
  );
  state.settings.netScan = Object.assign(
    structuredCloneSafe(DEFAULT_SETTINGS.netScan),
    isPlainObject(raw.settings && raw.settings.netScan) ? raw.settings.netScan : {}
  );
  state.settings.webEmbeds = Object.assign(
    structuredCloneSafe(DEFAULT_SETTINGS.webEmbeds),
    isPlainObject(raw.settings && raw.settings.webEmbeds) ? raw.settings.webEmbeds : {}
  );
  state.settings.alexaAccount = Object.assign(
    structuredCloneSafe(DEFAULT_SETTINGS.alexaAccount),
    isPlainObject(raw.settings && raw.settings.alexaAccount) ? raw.settings.alexaAccount : {}
  );
  const rawThemeTokens = isPlainObject(raw.themeTokens) ? raw.themeTokens : null;
  const activeThemePreset = state.settings.theme === 'light' ? THEME_PRESETS.light : THEME_PRESETS.dark;
  const previousThemeVersion = Number(raw.settings && raw.settings.themePresetVersion) || 0;
  state.themeTokens = Object.assign(structuredCloneSafe(activeThemePreset), rawThemeTokens || {});
  if (previousThemeVersion < THEME_PRESET_VERSION) {
    if (!rawThemeTokens) {
      state.themeTokens = structuredCloneSafe(activeThemePreset);
    } else {
      // Upgrade every token still carrying an old preset value. A token the
      // owner deliberately changed is left exactly as it is.
      state.themeTokens = Object.fromEntries(
        Object.entries(activeThemePreset).map(([key, value]) => {
          const current = rawThemeTokens[key];
          const wasPreset = [LEGACY_THEME_PRESETS.dark[key], LEGACY_THEME_PRESETS.light[key]].some(
            (legacy) => String(current) === String(legacy)
          );
          return [key, current === undefined || wasPreset ? value : current];
        })
      );
    }
    state.settings.themePresetVersion = THEME_PRESET_VERSION;
  }
  state.ui = Object.assign({ activeDashboardId: '', sidebarCollapsed: false, lastView: 'dashboard', givenergyPortalUrl: 'https://givenergy.cloud/dashboard', givenergyLocalHost: '', givenergyKeyVerification: null, givenergyLocalControl: null, givenergyAllowance: null, givenergyTariff: null, wifiDir: '', watchedDir: '', skyHost: '' }, isPlainObject(raw.ui) ? raw.ui : {});
  state.plugins = Object.assign({ disabled: [], userPluginHashes: {} }, isPlainObject(raw.plugins) ? raw.plugins : {});
  state.dashboards = (Array.isArray(raw.dashboards) ? raw.dashboards : []).map(sanitiseDashboard);
  state.devices = (Array.isArray(raw.devices) ? raw.devices : []).map(sanitiseDevice);
  // Older discovery scans saved a Tapo bulb as a generic web page. Move that
  // entry onto the real local KLAP path; the account credential is still
  // supplied by the owner and is never invented here.
  for (const device of state.devices) {
    if (device.type !== 'web' || device.pluginId !== 'webapp') continue;
    const identity = `${device.name} ${device.model} ${device.manufacturer}`;
    if (/camera|\bcam\b/i.test(identity)) continue;
    if (!/\btapo\b|\bl5[0-9]{2}\b|\bl9[0-9]{2}\b/i.test(identity)) continue;
    device.type = 'tapo_light';
    device.pluginId = 'tplink';
    device.port = device.port || 80;
    if (!device.baseUrl && device.host) device.baseUrl = `http://${device.host}`;
    device.notes = `${device.notes}${device.notes ? ' ' : ''}Reclassified as a TP-Link Tapo bulb; control needs the TP-Link account email and password.`.trim();
  }
  // A Fire TV can expose AirPlay on 7000 while ADB lives on 5555. Keep both
  // facts so a live set is not polled on the AirPlay port as if it were ADB.
  for (const device of state.devices) {
    if (device.pluginId !== 'androidtv') continue;
    if (device.type === 'generic') device.type = 'streaming';
    if (Number(device.port) === 7000) {
      device.capabilities = device.capabilities && typeof device.capabilities === 'object' ? device.capabilities : {};
      device.capabilities.airplayPort = 7000;
      device.capabilities.adbPort = 5555;
      device.port = 5555;
      device.notes = `${device.notes}${device.notes ? ' ' : ''}AirPlay port 7000 was detected; ADB control uses port 5555.`.trim();
    }
  }
  state.widgetTemplates = (Array.isArray(raw.widgetTemplates) ? raw.widgetTemplates : [])
    .filter(isPlainObject)
    .map((template) =>
      Object.assign({}, template, {
        id: typeof template.id === 'string' && template.id ? template.id : uid('tpl'),
        name: typeof template.name === 'string' ? template.name.slice(0, 80) : 'Widget template',
        widget: sanitiseWidget(template.widget),
        createdAt: template.createdAt || new Date().toISOString(),
      })
    );
  // Camera tiles refresh twice a second so the snapshots look closer to video.
  // Move the old 2s/0.2s defaults onto 0.5s once; later manual changes stay put.
  if (!state.settings.cameraRefreshMigratedHalf) {
    for (const dashboard of state.dashboards) {
      for (const widget of dashboard.widgets) {
        if (widget.kind === 'camera' && Number(widget.config.refreshSec) !== 0.5) {
          widget.config.refreshSec = 0.5;
        }
      }
    }
    state.settings.cameraRefreshMigratedHalf = true;
  }
  /* The Wi-Fi dashboard lives in the Network tab: once, and only into an empty
     Network dashboard, so a layout the owner built is never replaced. */
  if (!state.settings.wifiTilesAdded) {
    const networkDashboard = state.dashboards.find(
      (dashboard) => dashboard.id === 'network' || /^network$/i.test(dashboard.name)
    );
    if (networkDashboard && !networkDashboard.widgets.length) {
      networkDashboard.widgets = flowWidgets([
        sanitiseWidget({ kind: 'wifi-link', title: 'Wi-Fi link', x: 0, y: 0, w: 4, h: 3 }),
        sanitiseWidget({ kind: 'wifi-speed', title: 'Wi-Fi throughput', x: 4, y: 0, w: 6, h: 3 }),
      ]);
    }
    state.settings.wifiTilesAdded = true;
  }
  /* One Fire TV tile, once, next to the Media controls it belongs with. It is
     never duplicated, so a tile the owner removed stays removed. */
  if (!state.settings.fireTvTileAdded) {
    const mediaDashboard = state.dashboards.find(
      (dashboard) => dashboard.id === 'media' || /^media$/i.test(dashboard.name)
    );
    const fireTv = state.devices.find((device) => device.pluginId === 'androidtv');
    const hasTile = state.dashboards.some((dashboard) =>
      dashboard.widgets.some((widget) => widget.kind === 'firetv')
    );
    if (mediaDashboard && fireTv && !hasTile) {
      const slot = firstFreeSlot(mediaDashboard.widgets, 7, 9);
      mediaDashboard.widgets = flowWidgets([
        ...mediaDashboard.widgets,
        sanitiseWidget({
          kind: 'firetv',
          title: `${fireTv.name} screen`,
          deviceId: fireTv.id,
          x: slot.x,
          y: slot.y,
          w: 7,
          h: 9,
        }),
      ]);
    }
    state.settings.fireTvTileAdded = true;
  }
  /* A Fire TV screencap takes several seconds, so a two second refresh would
     capture almost continuously. Raise that old default once. */
  if (!state.settings.fireTvRefreshRaised) {
    for (const dashboard of state.dashboards) {
      for (const widget of dashboard.widgets) {
        if (widget.kind === 'firetv' && [2, 3, 5].includes(Number(widget.config.refreshSec))) {
          widget.config.refreshSec = 3;
        }
      }
    }
    state.settings.fireTvRefreshRaised = true;
  }
  /* The raw framebuffer cut a frame from eight seconds to under two, so the
     tile can refresh as fast as its own setting allows. */
  if (!state.settings.fireTvFastRefresh) {
    for (const dashboard of state.dashboards) {
      for (const widget of dashboard.widgets) {
        if (widget.kind === 'firetv' && Number(widget.config.refreshSec) > 2) {
          widget.config.refreshSec = 2;
        }
      }
    }
    state.settings.fireTvFastRefresh = true;
  }
  /* One tile that says whether the set is on the Sky input, next to the Fire TV
     it belongs with. Added once, and never when a Sky input tile exists. */
  if (!state.settings.skyInputTileAdded) {
    const mediaDashboard = state.dashboards.find(
      (dashboard) => dashboard.id === 'media' || /^media$/i.test(dashboard.name)
    );
    const hasTile = state.dashboards.some((dashboard) =>
      dashboard.widgets.some((widget) => widget.kind === 'skyinput')
    );
    if (mediaDashboard && !hasTile) {
      const slot = firstFreeSlot(mediaDashboard.widgets, 4, 3);
      mediaDashboard.widgets = flowWidgets([
        ...mediaDashboard.widgets,
        sanitiseWidget({
          kind: 'skyinput',
          title: 'Sky input',
          x: slot.x,
          y: slot.y,
          w: 4,
          h: 3,
          config: { refreshSec: 5 },
        }),
      ]);
    }
    state.settings.skyInputTileAdded = true;
  }
  /* One tile that lists every Sky unit Helios has seen, awake or asleep,
     beside the Sky input tile. Added once, never when one already exists. */
  if (!state.settings.skyListTileAdded) {
    const mediaDashboard = state.dashboards.find(
      (dashboard) => dashboard.id === 'media' || /^media$/i.test(dashboard.name)
    );
    const hasTile = state.dashboards.some((dashboard) =>
      dashboard.widgets.some((widget) => widget.kind === 'skylist')
    );
    if (mediaDashboard && !hasTile) {
      const slot = firstFreeSlot(mediaDashboard.widgets, 5, 4);
      mediaDashboard.widgets = flowWidgets([
        ...mediaDashboard.widgets,
        sanitiseWidget({
          kind: 'skylist',
          title: 'Sky units',
          x: slot.x,
          y: slot.y,
          w: 5,
          h: 4,
          config: { refreshSec: 30 },
        }),
      ]);
    }
    state.settings.skyListTileAdded = true;
  }
  const dashboardIds = new Set(state.dashboards.map((dashboard) => dashboard.id));
  if (!dashboardIds.has(state.ui.activeDashboardId)) {
    state.ui.activeDashboardId = state.dashboards.length ? state.dashboards[0].id : '';
  }
  if (!state.dashboards.length) {
    state.dashboards.push(sanitiseDashboard({ id: 'main', name: 'Main', icon: '◎' }));
    state.ui.activeDashboardId = state.dashboards[0].id;
  }
  for (const key of Object.keys(state)) {
    if (!APPEND_ONLY_KEYS.has(key) && isPlainObject(state[key])) delete state[key];
  }
  state.updatedAt = new Date().toISOString();
  return state;
}

/** Dot-path read used by widget data mapping and tests. */
function readPath(value, path) {
  if (!path || typeof path !== 'string') return value;
  const parts = path.split('.').filter(Boolean);
  let cursor = value;
  for (const part of parts) {
    if (cursor === null || cursor === undefined) return undefined;
    const index = /^\d+$/.test(part) ? Number(part) : part;
    cursor = cursor[index];
  }
  return cursor;
}

function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function asBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  if (['true', 'on', '1', 'yes', 'open', 'detected'].includes(text)) return true;
  if (['false', 'off', '0', 'no', 'closed', 'clear'].includes(text)) return false;
  return null;
}

module.exports = {
  APP_NAME,
  SCHEMA_VERSION,
  GRID_COLUMNS,
  MIN_WIDGET_W,
  MIN_WIDGET_H,
  TILE_SIZE_PRESETS,
  DEVICE_TYPES,
  DEVICE_TYPE_IDS,
  WIDGET_KINDS,
  WIDGET_KIND_IDS,
  DASHBOARD_PRESETS,
  DEFAULT_SETTINGS,
  DEFAULT_THEME_TOKENS,
  uid,
  isPlainObject,
  clamp,
  widgetKind,
  makeWidget,
  sanitiseWidget,
  portalUrl,
  widgetsOverlap,
  firstFreeSlot,
  moveWidgetBetweenDashboards,
  sanitiseDashboard,
  sanitiseDevice,
  flowWidgets,
  defaultState,
  migrateState,
  validateState,
  readPath,
  asNumber,
  asBoolean,
};
