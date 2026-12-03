'use strict';
/**
 * Optional Amazon Alexa account bridge.
 *
 * Amazon publishes a Smart Home API for device makers and for skills, not for
 * controlling another account's Alexa devices. This module therefore uses the
 * maintained community client `alexa-remote2`, which signs in like the Alexa app
 * and speaks Amazon's private endpoints. It is deliberately isolated here:
 *
 *   - the password is used only for the sign-in attempt and is never persisted;
 *   - the session/cookie bundle is encrypted by the existing secret store;
 *   - browser sign-in is offered when Amazon demands a captcha or 2FA;
 *   - failures are reported plainly instead of pretending a command worked.
 */
const AlexaRemote = require('alexa-remote2');
const {
  buildGroup,
  findGroup,
  groupMembers,
  groupState,
  removeGroup: removeGroupRecord,
  sanitiseGroups,
} = require('./alexa-groups');
const { interpretCommand, speechPhrases } = require('./alexa-command');
const { recognise } = require('./speech');

const ACCOUNT_SCOPE = 'alexa-account';
const SECRET_LABEL = 'Alexa account session';

const REGIONS = {
  'amazon.co.uk': { label: 'United Kingdom', acceptLanguage: 'en-GB', proxyLanguage: 'en_GB' },
  'amazon.com': { label: 'United States', acceptLanguage: 'en-US', proxyLanguage: 'en_US' },
  'amazon.ca': { label: 'Canada', acceptLanguage: 'en-CA', proxyLanguage: 'en_CA' },
  'amazon.com.au': { label: 'Australia', acceptLanguage: 'en-AU', proxyLanguage: 'en_AU' },
  'amazon.de': { label: 'Germany', acceptLanguage: 'de-DE', proxyLanguage: 'de_DE' },
  'amazon.fr': { label: 'France', acceptLanguage: 'fr-FR', proxyLanguage: 'fr_FR' },
  'amazon.it': { label: 'Italy', acceptLanguage: 'it-IT', proxyLanguage: 'it_IT' },
  'amazon.es': { label: 'Spain', acceptLanguage: 'es-ES', proxyLanguage: 'es_ES' },
};

const DEFAULT_META = {
  state: 'disconnected',
  email: '',
  amazonPage: 'amazon.co.uk',
  proxyUrl: '',
  lastError: '',
  connectedAt: '',
  syncedAt: '',
  deviceCount: 0,
};

function fieldText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value.text === 'string') return value.text;
  if (value.value && typeof value.value.text === 'string') return value.value.text;
  return '';
}

function listValues(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (typeof entry === 'string' ? entry : fieldText(entry) || (entry && entry.value) || ''))
    .filter((entry) => typeof entry === 'string' && entry.trim())
    .map((entry) => entry.trim());
}

function categoryValues(item) {
  const primary = item && item.displayCategories && item.displayCategories.primary;
  if (Array.isArray(primary)) return primary.map((entry) => fieldText(entry) || (entry && entry.value) || '').filter(Boolean);
  if (primary && typeof primary === 'object') {
    const value = fieldText(primary) || primary.value || '';
    return value ? [String(value)] : [];
  }
  return [];
}

function endpointText(item) {
  return JSON.stringify(item || {}).toLowerCase();
}

/** Accept a #rrggbb string or an Alexa HSB colour object. */
function normaliseColor(value) {
  if (value && typeof value === 'object') {
    const hue = Number(value.hue);
    const saturation = Number(value.saturation);
    const brightness = Number(value.brightness);
    if (![hue, saturation, brightness].every(Number.isFinite)) return null;
    return {
      hue: Math.max(0, Math.min(360, hue)),
      saturation: Math.max(0, Math.min(1, saturation > 1 ? saturation / 100 : saturation)),
      brightness: Math.max(0, Math.min(1, brightness > 1 ? brightness / 100 : brightness)),
    };
  }
  const match = /^#?([0-9a-f]{6})$/i.exec(String(value || '').trim());
  if (!match) return null;
  const number = parseInt(match[1], 16);
  const red = ((number >> 16) & 255) / 255;
  const green = ((number >> 8) & 255) / 255;
  const blue = (number & 255) / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const delta = max - min;
  let hue = 0;
  if (delta) {
    if (max === red) hue = ((green - blue) / delta) % 6;
    else if (max === green) hue = (blue - red) / delta + 2;
    else hue = (red - green) / delta + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  return {
    hue: Math.round(hue),
    saturation: max === 0 ? 0 : Number((delta / max).toFixed(4)),
    brightness: Number(max.toFixed(4)),
  };
}

/** Clamp a white temperature and optional brightness into a safe command. */
function normaliseWhite(value, fallbackBrightness) {
  const source = value && typeof value === 'object' ? value : { kelvin: value };
  const kelvin = Math.max(1000, Math.min(10000, Math.round(Number(source.kelvin) || 4000)));
  const fallback = Number(fallbackBrightness);
  const requested = Number(source.brightness);
  const level = Number.isFinite(requested) ? requested : Number.isFinite(fallback) ? fallback : 100;
  return {
    kelvin,
    brightness: Math.max(1, Math.min(100, Math.round(level))),
    label: String(source.label || '').trim(),
  };
}

/** RGB fallback for bulbs that expose colour but no native white temperature. */
function whiteHexForKelvin(kelvin) {
  if (kelvin <= 3000) return '#ffd9b3';
  if (kelvin <= 4000) return '#fff1e0';
  return '#ffffff';
}

/**
 * Convert Amazon's GraphQL endpoint shape into a small, stable record. Kept
 * separate and exported so the mapping can be tested without an account.
 */
function normaliseEndpoint(item) {
  const source = item || {};
  const legacy = source.legacyAppliance || {};
  const evidence = endpointText(source);
  const categories = categoryValues(source);
  const types = listValues(legacy.applianceTypes);
  const actions = listValues(legacy.actions);
  const capabilities = listValues(legacy.capabilities);
  const featureNames = (Array.isArray(source.features) ? source.features : [])
    .map((feature) => String((feature && feature.name) || '').toLowerCase())
    .filter(Boolean);
  const entityId = String(legacy.entityId || source.endpointId || source.id || legacy.applianceId || '');
  const endpointId = String(source.endpointId || source.id || entityId);
  const id = String(source.id || endpointId || entityId || legacy.applianceId || '');
  const name = String(source.friendlyName || legacy.friendlyName || 'Alexa device');
  const manufacturer = fieldText(source.manufacturer) || String(legacy.manufacturerName || '');
  const model = fieldText(source.model) || String(legacy.modelName || '');
  const hasFeature = (name) => featureNames.some((entry) => entry === name || entry === `alexa.${name}controller`);
  const supportsPower =
    hasFeature('power') ||
    /turnon|turnoff|powercontroller|switch/.test(evidence) ||
    actions.some((action) => /turnOn|turnOff/i.test(action));
  const supportsBrightness =
    hasFeature('brightness') ||
    /setbrightness|brightnesscontroller|brightness/.test(evidence) ||
    actions.some((action) => /brightness/i.test(action));
  const supportsColor =
    hasFeature('color') ||
    /alexa\.colorcontroller|"colorcontroller"|setcolor/.test(evidence) ||
    actions.some((action) => /^setcolor$/i.test(action)) ||
    capabilities.some((capability) => /colorcontroller/i.test(capability));
  const supportsColorTemperature =
    hasFeature('colortemperature') ||
    /colortemperature/.test(evidence) ||
    actions.some((action) => /setcolortemperature/i.test(action));
  const kind = categories[0] || types[0] || 'Device';
  return {
    id,
    endpointId,
    entityId,
    entityType: /group/i.test(String(source.endpointTypeId || legacy.endpointTypeId || '')) ? 'GROUP' : 'APPLIANCE',
    name,
    manufacturer,
    model,
    kind: String(kind).replace(/^Alexa\./, ''),
    categories,
    types,
    capabilities,
    actions,
    supportsPower,
    supportsBrightness,
    supportsColor,
    supportsColorTemperature,
    reachable: /online|reachable|connected/.test(String(JSON.stringify(legacy.applianceNetworkState || ''))),
    power: '',
    brightness: null,
    color: null,
    colorTemperature: null,
  };
}

function normaliseEndpoints(items) {
  const seen = new Set();
  return (Array.isArray(items) ? items : [])
    .map(normaliseEndpoint)
    .filter((device) => {
      if (!device.id || seen.has(device.id)) return false;
      seen.add(device.id);
      return true;
    });
}

function stateValue(states, names) {
  for (const state of Array.isArray(states) ? states : []) {
    const name = String(state && (state.name || state.propertyName) || '');
    if (names.includes(name)) return state.value;
  }
  return undefined;
}

function deviceActionIds(device) {
  const source = device || {};
  const ids = [source.actionId, source.endpointId, source.id, source.entityId]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  return Array.from(new Set(ids));
}

function actionResponseError(response) {
  if (!response || typeof response !== 'object') return '';
  const errors = Array.isArray(response.errors) ? response.errors : [];
  if (errors.length) {
    const first = errors[0] || {};
    return String(first.message || first.code || 'Alexa refused the command');
  }
  const responses = Array.isArray(response.controlResponses) ? response.controlResponses : [];
  for (const entry of responses) {
    const status = String((entry && (entry.status || entry.response)) || '').toUpperCase();
    if (status && !['SUCCESS', 'OK', 'ACCEPTED', 'PENDING'].includes(status)) {
      return String((entry && entry.message) || `Alexa returned ${status}`);
    }
  }
  return '';
}

function applyStates(devices, response) {
  const deviceStates = (response && (response.deviceStates || response.states)) || [];
  const byId = new Map();
  for (const entry of Array.isArray(deviceStates) ? deviceStates : []) {
    if (!entry) continue;
    const entity = entry.entity || entry;
    for (const key of [entity.entityId, entity.id, entry.entityId]) {
      if (key) byId.set(String(key), entry);
    }
  }
  const matched = new Set();
  for (const device of devices) {
    const entry =
      byId.get(device.actionId) ||
      byId.get(device.endpointId) ||
      byId.get(device.id) ||
      byId.get(device.entityId);
    if (!entry) continue;
    const states = entry.capabilityStates || entry.states || [];
    const power = stateValue(states, ['powerState', 'power', 'PowerController.powerState']);
    const brightness = stateValue(states, ['brightness', 'BrightnessController.brightness']);
    const color = stateValue(states, ['color', 'ColorController.color']);
    const colorTemperature = stateValue(states, [
      'colorTemperatureInKelvin',
      'ColorTemperatureController.colorTemperatureInKelvin',
    ]);
    if (power !== undefined) device.power = String(power).toUpperCase();
    if (brightness !== undefined && Number.isFinite(Number(brightness))) device.brightness = Number(brightness);
    if (color !== undefined) {
      const nextColor = normaliseColor(color);
      if (nextColor) device.color = nextColor;
    }
    if (colorTemperature !== undefined && Number.isFinite(Number(colorTemperature))) {
      device.colorTemperature = Number(colorTemperature);
    }
    matched.add(device.id);
  }
  return matched;
}

function graphqlFeatureValue(features, featureName, propertyName) {
  for (const feature of Array.isArray(features) ? features : []) {
    if (!feature || feature.name !== featureName) continue;
    for (const property of Array.isArray(feature.properties) ? feature.properties : []) {
      if (!property) continue;
      if (Object.prototype.hasOwnProperty.call(property, propertyName)) return property[propertyName];
      if (property.name === propertyName && property.value !== undefined) return property.value;
    }
  }
  return undefined;
}

/** Apply the current `/nexus/v1/graphql` endpoint-features response. */
function applyGraphqlStates(devices, data) {
  const endpoints = [];
  if (Array.isArray(data)) {
    for (const entry of data) {
      const endpoint = entry && entry.data && (entry.data.endpoint || entry.data);
      if (endpoint && endpoint.id) endpoints.push(endpoint);
    }
  } else {
    for (const entry of Object.values(data || {})) {
      const endpoint = entry && (entry.endpoint || entry);
      if (endpoint && endpoint.id) endpoints.push(endpoint);
    }
  }
  const byId = new Map();
  for (const endpoint of endpoints) {
    if (!endpoint.id) continue;
    byId.set(String(endpoint.id), {
      power: graphqlFeatureValue(endpoint.features, 'power', 'powerStateValue'),
      brightness: graphqlFeatureValue(endpoint.features, 'brightness', 'brightnessStateValue'),
      color: graphqlFeatureValue(endpoint.features, 'color', 'colorStateValue'),
      colorTemperature: graphqlFeatureValue(
        endpoint.features,
        'colorTemperature',
        'colorTemperatureInKelvinStateValue'
      ),
      reachability: graphqlFeatureValue(endpoint.features, 'connectivity', 'reachabilityStatusValue'),
    });
  }
  const matched = new Set();
  for (const device of devices) {
    const state = byId.get(String(device.endpointId || device.id));
    if (!state) continue;
    if (state.power !== undefined) device.power = String(state.power).toUpperCase();
    if (state.brightness !== undefined && Number.isFinite(Number(state.brightness))) {
      device.brightness = Number(state.brightness);
    }
    if (state.color !== undefined) {
      const nextColor = normaliseColor(state.color);
      if (nextColor) device.color = nextColor;
    }
    if (state.colorTemperature !== undefined && Number.isFinite(Number(state.colorTemperature))) {
      device.colorTemperature = Number(state.colorTemperature);
    }
    if (state.reachability !== undefined) {
      device.reachable = /^(OK|REACHABLE|ONLINE)$/i.test(String(state.reachability));
    }
    matched.add(device.id);
  }
  return matched;
}

function remoteCall(remote, method, ...args) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const callback = (error, data) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(data);
    };
    try {
      remote[method](...args, callback);
    } catch (error) {
      settled = true;
      reject(error);
    }
  });
}

function graphqlPost(remote, query, variables) {
  return new Promise((resolve, reject) => {
    remote.httpsGet(
      '/nexus/v1/graphql',
      (error, value) => (error ? reject(error) : resolve(value)),
      { method: 'POST', data: JSON.stringify({ query, variables }), timeout: 12000 }
    );
  });
}

/** Build the same GraphQL control request the Alexa app sends. */
function graphqlControlRequest(device, action, value) {
  const endpointId = String((device && (device.endpointId || device.id)) || '').trim();
  if (!endpointId) throw new Error('This Alexa device has no endpoint ID; sync the account again.');
  const resultFields = 'featureControlResponses { code endpointId featureOperationName } errors { code message featureOperationName }';

  if (action === 'turnOn' || action === 'turnOff') {
    return {
      query: `mutation SetPower($endpointId: String!, $operation: FeatureOperationName!) {
  setEndpointFeatures(setEndpointFeaturesInput: {
    featureControlRequests: [{ endpointId: $endpointId, featureName: power, featureOperationName: $operation }]
  }) { ${resultFields} }
}`,
      variables: { endpointId, operation: action },
    };
  }

  if (action === 'setBrightness') {
    const brightness = Math.max(1, Math.min(100, Math.round(Number(value) || 50)));
    return {
      query: `mutation SetBrightness($endpointId: String!, $value: Int!) {
  setEndpointFeatures(setEndpointFeaturesInput: {
    featureControlRequests: [{ endpointId: $endpointId, featureName: brightness, featureOperationName: setBrightness, payload: { brightness: $value } }]
  }) { ${resultFields} }
}`,
      variables: { endpointId, value: brightness },
      value: brightness,
    };
  }

  if (action === 'setColor') {
    const color = normaliseColor(value);
    if (!color) throw new Error('Colour must be a #rrggbb value or hue/saturation/brightness');
    const level = Math.max(1, Math.min(100, Math.round(color.brightness * 100)));
    const withBrightness = Boolean(device && device.supportsBrightness);
    const requests = [
      `{ endpointId: $endpointId, featureName: color, featureOperationName: setColor, payload: { color: { hue: $hue, saturation: $saturation, brightness: $brightness } } }`,
    ];
    if (withBrightness) {
      requests.push(
        `{ endpointId: $endpointId, featureName: brightness, featureOperationName: setBrightness, payload: { brightness: $level } }`
      );
    }
    return {
      query: `mutation SetColor($endpointId: String!, $hue: Int!, $saturation: Float!, $brightness: Float!${
        withBrightness ? ', $level: Int!' : ''
      }) {
  setEndpointFeatures(setEndpointFeaturesInput: {
    featureControlRequests: [${requests.join(', ')}]
  }) { ${resultFields} }
}`,
      variables: Object.assign(
        { endpointId, hue: color.hue, saturation: color.saturation, brightness: color.brightness },
        withBrightness ? { level } : {}
      ),
      value: color,
      level: withBrightness ? level : null,
    };
  }

  if (action === 'setColorTemperature') {
    const white = normaliseWhite(value, device && device.brightness);
    const withBrightness = Boolean(device && device.supportsBrightness);
    const requests = [
      `{ endpointId: $endpointId, featureName: colorTemperature, featureOperationName: setColorTemperature, payload: { colorTemperatureInKelvin: $kelvin } }`,
    ];
    if (withBrightness) {
      requests.push(
        `{ endpointId: $endpointId, featureName: brightness, featureOperationName: setBrightness, payload: { brightness: $level } }`
      );
    }
    return {
      query: `mutation SetWhite($endpointId: String!, $kelvin: Int!${withBrightness ? ', $level: Int!' : ''}) {
  setEndpointFeatures(setEndpointFeaturesInput: {
    featureControlRequests: [${requests.join(', ')}]
  }) { ${resultFields} }
}`,
      variables: Object.assign(
        { endpointId, kelvin: white.kelvin },
        withBrightness ? { level: white.brightness } : {}
      ),
      value: white,
      level: withBrightness ? white.brightness : null,
    };
  }

  throw new Error(`Unsupported Alexa action: ${action}`);
}

/** A command is only successful when Alexa says SUCCESS for every request. */
function graphqlControlError(response) {
  if (!response || typeof response !== 'object') return 'Alexa returned no control response';
  const rootErrors = Array.isArray(response.errors) ? response.errors : [];
  if (rootErrors.length) {
    const first = rootErrors[0] || {};
    return String(first.message || first.code || 'Alexa rejected the command');
  }
  const result = response.data && response.data.setEndpointFeatures;
  if (!result) return 'Alexa returned no control response';
  const errors = Array.isArray(result.errors) ? result.errors : [];
  if (errors.length) {
    const first = errors[0] || {};
    return String(first.message || first.code || 'Alexa rejected the command');
  }
  const responses = Array.isArray(result.featureControlResponses) ? result.featureControlResponses : [];
  if (!responses.length) return 'Alexa returned no control response';
  for (const entry of responses) {
    const code = String((entry && entry.code) || '').toUpperCase();
    if (code !== 'SUCCESS') return `Alexa returned ${code || 'no status'}`;
  }
  return '';
}

const CAPABILITY = {
  turnOn: 'supportsPower',
  turnOff: 'supportsPower',
  setBrightness: 'supportsBrightness',
  setColor: 'supportsColor',
  setColorTemperature: 'supportsColorTemperature',
};

const CAPABILITY_LABEL = {
  turnOn: 'power',
  turnOff: 'power',
  setBrightness: 'brightness',
  setColor: 'colour',
  setColorTemperature: 'white',
};

function supportsAction(device, action) {
  if (!device) return false;
  if (action === 'setColorTemperature') {
    return Boolean(device.supportsColorTemperature || device.supportsColor);
  }
  const key = CAPABILITY[action];
  return Boolean(key && device[key]);
}

function actionSummary(action, value, valueLabel) {
  if (action === 'turnOn') return 'on';
  if (action === 'turnOff') return 'off';
  if (action === 'setBrightness') return `brightness ${value}%`;
  if (action === 'setColorTemperature') {
    const white = normaliseWhite(value);
    return `${white.label || 'white'} ${white.kelvin}K at ${white.brightness}%`;
  }
  return `colour ${valueLabel || value}`;
}

/** Only the loopback sign-in proxy is valid; never load a LAN or external URL here. */
function localProxyUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') return '';
    return url.toString();
  } catch {
    return '';
  }
}

function createAlexaAccount(deps) {
  const { secrets, store, audit, log } = deps;
  let remote = null;
  let devices = [];
  let runtimeState = 'disconnected';
  let proxyUrl = '';
  let lastError = '';
  let connecting = false;
  let currentEmail = '';
  let currentPage = 'amazon.co.uk';

  function readMeta() {
    const settings = store.get().settings || {};
    return Object.assign({}, DEFAULT_META, settings.alexaAccount || {});
  }

  function writeMeta(patch) {
    try {
      store.update(
        (state) => {
          if (!state.settings) state.settings = {};
          state.settings.alexaAccount = Object.assign({}, DEFAULT_META, state.settings.alexaAccount || {}, patch);
        },
        { reason: 'alexa-account', snapshot: false }
      );
    } catch (error) {
      log(`[alexa] could not persist account metadata: ${error.message}`);
    }
  }

  function storedSecretId() {
    try {
      const match = secrets.list().find((entry) => entry.scope === ACCOUNT_SCOPE);
      return match ? match.id : '';
    } catch {
      return '';
    }
  }

  function readGroups() {
    const settings = store.get().settings || {};
    return sanitiseGroups(settings.alexaGroups);
  }

  function writeGroups(groups) {
    store.update(
      (state) => {
        if (!state.settings) state.settings = {};
        state.settings.alexaGroups = groups;
      },
      { reason: 'alexa-groups', snapshot: true }
    );
  }

  /** Groups enriched for the UI: member names plus an aggregate state. */
  function groupsForStatus() {
    return readGroups().map((group) => {
      const info = groupState(group, devices);
      return {
        id: group.id,
        name: group.name,
        deviceIds: group.deviceIds,
        members: info.members.map((device) => ({ id: device.id, name: device.name })),
        missing: info.missing,
        power: info.power,
        brightness: info.brightness,
        color: info.color,
        colorTemperature: info.colorTemperature,
        supportsPower: info.supportsPower,
        supportsBrightness: info.supportsBrightness,
        supportsColor: info.supportsColor,
        supportsColorTemperature: info.supportsColorTemperature,
        createdAt: group.createdAt,
        updatedAt: group.updatedAt,
      };
    });
  }

  function readStored() {
    const id = storedSecretId();
    if (!id) return null;
    try {
      const raw = secrets.get(id);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function persistSession(extra) {
    if (!remote) return;
    const cookieData = remote.cookieData && typeof remote.cookieData === 'object' ? remote.cookieData : null;
    const cookie = remote.cookie || (cookieData && cookieData.localCookie) || '';
    if (!cookie && !cookieData) return;
    const record = Object.assign(
      {
        version: 1,
        email: currentEmail,
        amazonPage: currentPage,
        cookieData,
        cookie,
        csrf: remote.csrf || '',
        macDms: remote.macDms || (cookieData && cookieData.macDms) || null,
        savedAt: new Date().toISOString(),
      },
      extra || {}
    );
    try {
      const existing = storedSecretId();
      if (existing) secrets.set(SECRET_LABEL, JSON.stringify(record), { scope: ACCOUNT_SCOPE, id: existing });
      else secrets.set(SECRET_LABEL, JSON.stringify(record), { scope: ACCOUNT_SCOPE });
    } catch (error) {
      lastError = `Session could not be encrypted: ${error.message}`;
      log(`[alexa] ${lastError}`);
    }
  }

  function status() {
    const meta = readMeta();
    return {
      transport: 'unofficial-alexa-client',
      official: false,
      state: runtimeState,
      email: currentEmail || meta.email || '',
      amazonPage: currentPage || meta.amazonPage || 'amazon.co.uk',
      regions: Object.entries(REGIONS).map(([value, region]) => ({ value, label: region.label })),
      proxyUrl: localProxyUrl(proxyUrl) || localProxyUrl(meta.proxyUrl) || '',
      lastError: lastError || meta.lastError || '',
      connectedAt: meta.connectedAt || '',
      syncedAt: meta.syncedAt || '',
      deviceCount: devices.length || meta.deviceCount || 0,
      devices: runtimeState === 'connected' ? devices : [],
      groups: groupsForStatus(),
    };
  }

  async function refreshStates(deviceIds) {
    if (!remote || runtimeState !== 'connected' || !devices.length) return new Set();
    const wanted = new Set((Array.isArray(deviceIds) ? deviceIds : []).map((id) => String(id)));
    const selected = wanted.size
      ? devices.filter((device) => [device.id, device.endpointId, device.entityId].some((id) => id && wanted.has(String(id))))
      : devices;
    if (!selected.length) return new Set();
    const matched = new Set();
    try {
      for (let start = 0; start < selected.length; start += 20) {
        const batch = selected.slice(start, start + 20);
        const definitions = [];
        const fields = [];
        const variables = {};
        batch.forEach((device, index) => {
          const id = String(device.endpointId || device.id);
          definitions.push(`$id${index}: String!`);
          variables[`id${index}`] = id;
          fields.push(
            `d${index}: endpoint(id: $id${index}) { id features { name              properties { __typename ... on Power { powerStateValue } ... on Brightness { brightnessStateValue } ... on Color { colorStateValue { hue saturation brightness } } ... on ColorTemperature { colorTemperatureInKelvinStateValue } ... on Reachability { reachabilityStatusValue } } } }`
          );
        });
        const query = `query EndpointStates(${definitions.join(', ')}) { ${fields.join(' ')} }`;
        const response = await graphqlPost(remote, query, variables);
        if (response && Array.isArray(response.errors) && response.errors.length) {
          log(`[alexa] state query warning: ${response.errors[0].message || response.errors[0].code || 'Alexa returned an error'}`);
        }
        if (response && response.data) {
          for (const id of applyGraphqlStates(batch, response.data)) matched.add(id);
        }
      }
    } catch (error) {
      log(`[alexa] GraphQL state query failed: ${error.message}`);
    }
    return matched;
  }

  async function syncDevices() {
    if (!remote || runtimeState !== 'connected') throw new Error('Connect an Amazon Alexa account first');
    const items = await remoteCall(remote, 'getSmarthomeDevicesV2');
    devices = normaliseEndpoints(items);
    writeMeta({
      state: 'connected',
      deviceCount: devices.length,
      syncedAt: new Date().toISOString(),
      lastError: '',
    });
    audit.append({
      role: 'system',
      action: 'alexa.account.sync',
      target: 'Amazon Alexa account',
      result: 'ok',
      detail: { devices: devices.length },
    });
    refreshStates().catch(() => {});
    return status();
  }

  function begin(record, options) {
    const opts = options || {};
    const email = String(record.email || '').trim();
    const page = REGIONS[record.amazonPage] ? record.amazonPage : 'amazon.co.uk';
    const region = REGIONS[page];
    const cookieData = record.cookieData && typeof record.cookieData === 'object' ? record.cookieData : null;
    const cookie = typeof record.cookie === 'string' ? record.cookie : cookieData ? cookieData : '';
    currentEmail = email;
    currentPage = page;
    runtimeState = 'connecting';
    proxyUrl = '';
    lastError = '';
    connecting = true;
    writeMeta({ state: 'connecting', email, amazonPage: page, proxyUrl: '', lastError: '' });

    const initOptions = {
      amazonPage: page,
      acceptLanguage: region.acceptLanguage,
      amazonPageProxyLanguage: region.proxyLanguage,
      setupProxy: opts.interactive !== false,
      proxyOwnIp: '127.0.0.1',
      proxyListenBind: '127.0.0.1',
      proxyPort: 0,
      proxyLogLevel: 'warn',
      bluetooth: false,
      notifications: false,
      useWsMqtt: false,
      usePushConnection: false,
      cookieRefreshInterval: 0,
      deviceAppName: 'Helios Command Centre',
    };
    if (cookieData) {
      initOptions.cookie = cookieData;
      initOptions.formerRegistrationData = cookieData;
      initOptions.macDms = cookieData.macDms || record.macDms || undefined;
    } else if (cookie) {
      initOptions.cookie = cookie;
    } else if (record.email && record.password) {
      initOptions.email = record.email;
      initOptions.password = record.password;
    } else {
      runtimeState = 'error';
      connecting = false;
      lastError = 'An Amazon email and password, or an existing session, is required.';
      writeMeta({ state: 'error', lastError });
      return status();
    }

    try {
      remote = new AlexaRemote();
      remote.on('cookie', (cookieValue, csrf, macDms) => {
        if (!remote) return;
        if (cookieValue) remote.cookie = cookieValue;
        if (csrf) remote.csrf = csrf;
        if (macDms) remote.macDms = macDms;
        persistSession();
      });
      remote.init(initOptions, (error) => {
        if (error) {
          const message = String(error.message || error);
          const match = /https?:\/\/[^\s]+/.exec(message);
          if (match) {
            // Amazon wants a browser sign-in (captcha or 2FA). The community
            // client keeps its local proxy running until that login completes.
            runtimeState = 'signin';
            proxyUrl = localProxyUrl(match[0].replace(/[.,;)]$/, ''));
            connecting = false;
            lastError = 'Amazon requires its sign-in page. Enter your Amazon details and the OTP inside Helios.';
            writeMeta({ state: 'signin', proxyUrl, lastError });
          } else {
            runtimeState = 'error';
            connecting = false;
            lastError = message;
            writeMeta({ state: 'error', lastError });
          }
          return;
        }
        runtimeState = 'connected';
        connecting = false;
        proxyUrl = '';
        lastError = '';
        currentEmail = email;
        persistSession();
        writeMeta({
          state: 'connected',
          email,
          amazonPage: page,
          proxyUrl: '',
          lastError: '',
          connectedAt: new Date().toISOString(),
        });
        log('[alexa] account connected');
        syncDevices().catch((syncError) => {
          lastError = `Connected, but device sync failed: ${syncError.message}`;
          writeMeta({ state: 'connected', lastError });
          log(`[alexa] ${lastError}`);
        });
      });
    } catch (error) {
      runtimeState = 'error';
      connecting = false;
      lastError = error.message;
      writeMeta({ state: 'error', lastError });
    }
    return status();
  }

  function restore() {
    const stored = readStored();
    if (!stored) return status();
    const meta = readMeta();
    currentEmail = stored.email || meta.email || '';
    currentPage = stored.amazonPage || meta.amazonPage || 'amazon.co.uk';
    return begin(stored, { interactive: false });
  }

  function connect(credentials) {
    if (connecting || runtimeState === 'signin') return status();
    const input = credentials || {};
    const email = String(input.email || '').trim().slice(0, 254);
    const password = String(input.password || '');
    const amazonPage = REGIONS[input.amazonPage] ? input.amazonPage : 'amazon.co.uk';
    if (!email || !password) throw new Error('Amazon email and password are required');
    return begin({ email, password, amazonPage }, { interactive: true });
  }

  async function command(deviceId, action, value) {
    if (!remote || runtimeState !== 'connected') throw new Error('Connect an Amazon Alexa account first');
    const device = devices.find((entry) => entry.id === deviceId || entry.entityId === deviceId || entry.endpointId === deviceId);
    if (!device) throw new Error('Unknown Alexa smart-home device');
    const allowed = new Set(['turnOn', 'turnOff', 'setBrightness', 'setColor', 'setColorTemperature']);
    if (!allowed.has(action)) throw new Error(`Unsupported Alexa action: ${action}`);
    if (action === 'turnOn' && !device.supportsPower) throw new Error('This Alexa device does not advertise power control');
    if (action === 'turnOff' && !device.supportsPower) throw new Error('This Alexa device does not advertise power control');
    const parameters = { action };
    let nextColor = null;
    if (action === 'setBrightness') {
      if (!device.supportsBrightness) throw new Error('This Alexa device does not advertise brightness control');
      parameters.value = Math.max(1, Math.min(100, Math.round(Number(value) || 50)));
    }
    if (action === 'setColor') {
      if (!device.supportsColor) throw new Error('This Alexa device does not advertise colour control');
      const input = value && typeof value === 'object' && typeof value.hex === 'string' ? value : { hex: value };
      nextColor = normaliseColor(input.hex);
      if (!nextColor) throw new Error('Colour must be a #rrggbb value or hue/saturation/brightness');
      // A colour picker sets RGB; keep the lamp's current dim level instead
      // of forcing it to full brightness, and set the brightness feature in
      // the same request so the visible level matches the picker.
      const requestedLevel = Number(input.brightness);
      if (Number.isFinite(requestedLevel)) {
        nextColor.brightness = Math.max(0.01, Math.min(1, requestedLevel / 100));
      } else if (Number.isFinite(device.brightness)) {
        nextColor.brightness = Math.max(0.01, Math.min(1, device.brightness / 100));
      } else {
        nextColor.brightness = 1;
      }
      parameters.value = nextColor;
    }
    if (action === 'setColorTemperature') {
      if (!supportsAction(device, action)) throw new Error('This Alexa device does not advertise white control');
      parameters.value = normaliseWhite(value, device.brightness);
    }
    let requestAction = action;
    let requestValue = action === 'setColor' ? nextColor : parameters.value;
    if (action === 'setColorTemperature' && !device.supportsColorTemperature) {
      const white = parameters.value;
      const hex = whiteHexForKelvin(white.kelvin);
      nextColor = normaliseColor(hex);
      nextColor.brightness = white.brightness / 100;
      requestAction = 'setColor';
      requestValue = nextColor;
    }
    const request = graphqlControlRequest(device, requestAction, requestValue);
    const response = await graphqlPost(remote, request.query, request.variables);
    const failure = graphqlControlError(response);
    if (failure) throw new Error(failure);
    if (action === 'setBrightness') device.brightness = request.value;
    if (action === 'setColor') {
      device.color = request.value;
      if (request.level !== null && request.level !== undefined) device.brightness = request.level;
    }
    if (action === 'setColorTemperature') {
      if (device.supportsColorTemperature) {
        device.colorTemperature = request.value.kelvin;
        if (request.level !== null && request.level !== undefined) device.brightness = request.level;
      } else {
        device.color = request.value;
        device.colorTemperature = null;
        if (request.level !== null && request.level !== undefined) device.brightness = request.level;
      }
    }
    if (action === 'turnOn') device.power = 'ON';
    if (action === 'turnOff') device.power = 'OFF';
    audit.append({
      role: 'system',
      action: 'alexa.account.command',
      target: device.name,
      result: 'ok',
      detail: { action, value: parameters.value, endpointId: request.variables.endpointId },
    });
    setTimeout(() => {
      refreshStates().catch(() => {});
    }, 900);
    return status();
  }

  /** Send one action to several endpoints, collecting per-device failures. */
  async function commandTargets(targets, action, value) {
    const results = [];
    for (const device of targets) {
      try {
        await command(device.id, action, value);
        results.push({ id: device.id, name: device.name, ok: true });
      } catch (error) {
        results.push({ id: device.id, name: device.name, ok: false, error: error.message });
      }
    }
    return results;
  }

  function saveGroup(input) {
    if (!remote || runtimeState !== 'connected') throw new Error('Connect an Amazon Alexa account first');
    const built = buildGroup(readGroups(), input, devices);
    writeGroups(built.groups);
    audit.append({
      role: 'system',
      action: 'alexa.group.save',
      target: built.group.name,
      result: 'ok',
      detail: { devices: built.group.deviceIds.length },
    });
    return status();
  }

  function deleteGroup(groupId) {
    const groups = readGroups();
    const found = findGroup(groups, groupId);
    if (!found) throw new Error('Unknown Alexa group');
    writeGroups(removeGroupRecord(groups, found.id));
    audit.append({
      role: 'system',
      action: 'alexa.group.remove',
      target: found.name,
      result: 'ok',
    });
    return status();
  }

  async function groupCommand(groupId, action, value) {
    if (!remote || runtimeState !== 'connected') throw new Error('Connect an Amazon Alexa account first');
    const group = findGroup(readGroups(), groupId);
    if (!group) throw new Error('Unknown Alexa group');
    const allowed = new Set(['turnOn', 'turnOff', 'setBrightness', 'setColor', 'setColorTemperature']);
    if (!allowed.has(action)) throw new Error(`Unsupported Alexa action: ${action}`);
    const eligible = groupMembers(group, devices).filter((device) => supportsAction(device, action));
    if (!eligible.length) {
      throw new Error(`None of “${group.name}” advertises ${CAPABILITY_LABEL[action]} control`);
    }
    const results = await commandTargets(eligible, action, value);
    const failures = results.filter((result) => !result.ok);
    const summary = failures.length
      ? `${group.name}: ${results.length - failures.length} of ${results.length} succeeded · ${failures[0].name}: ${failures[0].error}`
      : `${group.name}: ${actionSummary(action, value)} on ${results.length} device${results.length === 1 ? '' : 's'}`;
    audit.append({
      role: 'system',
      action: 'alexa.group.command',
      target: group.name,
      result: failures.length ? 'error' : 'ok',
      detail: { action, value, devices: results.length, failed: failures.length },
    });
    return Object.assign(status(), {
      groupCommand: {
        groupId: group.id,
        name: group.name,
        action,
        value,
        results,
        ok: failures.length === 0,
        summary,
      },
    });
  }

  /** One-shot local microphone capture for the command bar's Speak button. */
  async function listen() {
    if (!remote || runtimeState !== 'connected') throw new Error('Connect an Amazon Alexa account first');
    const result = await recognise({ phrases: speechPhrases(readGroups(), devices) });
    audit.append({
      role: 'system',
      action: 'alexa.voice.listen',
      target: 'Microphone',
      result: 'ok',
      detail: { engine: result.engine },
    });
    return result;
  }

  async function voice(text) {
    if (!remote || runtimeState !== 'connected') throw new Error('Connect an Amazon Alexa account first');
    const heard = String(text || '').trim();
    if (!heard) throw new Error('Say or type a command first');
    const interpreted = interpretCommand(heard, readGroups(), devices);
    if (!interpreted.ok) throw new Error(interpreted.error);
    const results = await commandTargets(interpreted.devices, interpreted.action, interpreted.value);
    const failures = results.filter((result) => !result.ok);
    const summary = failures.length
      ? `${interpreted.targetName}: ${results.length - failures.length} of ${results.length} succeeded · ${failures[0].name}: ${failures[0].error}`
      : `${interpreted.targetName}: ${actionSummary(interpreted.action, interpreted.value, interpreted.valueLabel)} on ${results.length} device${results.length === 1 ? '' : 's'}`;
    audit.append({
      role: 'system',
      action: 'alexa.voice.command',
      target: interpreted.targetName,
      result: failures.length ? 'error' : 'ok',
      detail: {
        heard,
        action: interpreted.action,
        value: interpreted.value,
        devices: results.length,
        failed: failures.length,
      },
    });
    return Object.assign(status(), {
      voice: {
        heard,
        ok: failures.length === 0,
        summary,
        action: interpreted.action,
        value: interpreted.value,
        targetName: interpreted.targetName,
        targetType: interpreted.targetType,
        results,
        skipped: interpreted.skipped,
      },
    });
  }

  function disconnect() {
    if (remote) {
      try {
        remote.stop();
        if (typeof remote.stopProxyServer === 'function') remote.stopProxyServer(() => {});
      } catch {
        /* best effort */
      }
    }
    remote = null;
    devices = [];
    runtimeState = 'disconnected';
    proxyUrl = '';
    lastError = '';
    connecting = false;
    const id = storedSecretId();
    if (id) secrets.remove(id);
    writeMeta({
      state: 'disconnected',
      email: '',
      proxyUrl: '',
      lastError: '',
      connectedAt: '',
      syncedAt: '',
      deviceCount: 0,
    });
    audit.append({
      role: 'system',
      action: 'alexa.account.disconnect',
      target: 'Amazon Alexa account',
      result: 'ok',
    });
    return status();
  }

  function stop() {
    if (remote) {
      try {
        remote.stop();
        if (typeof remote.stopProxyServer === 'function') remote.stopProxyServer(() => {});
      } catch {
        /* best effort */
      }
    }
  }

  return {
    status,
    connect,
    disconnect,
    syncDevices,
    refreshStates,
    command,
    saveGroup,
    removeGroup: deleteGroup,
    groupCommand,
    voice,
    listen,
    restore,
    stop,
    get connected() {
      return runtimeState === 'connected' && Boolean(remote);
    },
  };
}

module.exports = {
  createAlexaAccount,
  normaliseEndpoint,
  normaliseEndpoints,
  deviceActionIds,
  actionResponseError,
  graphqlControlRequest,
  graphqlControlError,
  applyStates,
  applyGraphqlStates,
  normaliseColor,
  normaliseWhite,
  localProxyUrl,
  REGIONS,
};
