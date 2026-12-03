'use strict';
/**
 * Home Assistant plugin: lights, thermostats, plugs, sensors and automations
 * through the local REST API with a long-lived access token.
 */
const util = require('./util');

const capabilities = [
  { id: 'turn-on', label: 'Turn on', destructive: false, args: [{ key: 'entity', label: 'Entity', type: 'text', required: true }] },
  { id: 'turn-off', label: 'Turn off', destructive: false, args: [{ key: 'entity', label: 'Entity', type: 'text', required: true }] },
  {
    id: 'set-temperature',
    label: 'Set temperature',
    destructive: false,
    args: [
      { key: 'entity', label: 'Climate entity', type: 'text', required: true },
      { key: 'temperature', label: 'Temperature', type: 'number', required: true },
    ],
  },
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'open-web', label: 'Open Home Assistant', destructive: false, gui: true },
];

function api(device, path) {
  return util.deviceUrl(device, `/api${path}`);
}

async function call(device, ctx, path, options) {
  return ctx.http.request(api(device, path), Object.assign({ timeoutMs: 6000, headers: util.headersFor(device, ctx) }, options || {}));
}

async function probe(device, ctx) {
  const response = await call(device, ctx, '/');
  if (response.status === 401) {
    return {
      ok: false, reachable: true, supported: true,
      error: 'Home Assistant rejected the token. Add a long-lived access token in the device credentials.',
      capabilities,
    };
  }
  return {
    ok: response.ok,
    reachable: response.status > 0,
    supported: response.status > 0,
    error: response.ok ? null : response.error || `HTTP ${response.status}`,
    info: { message: response.json && response.json.message ? String(response.json.message) : '' },
    capabilities,
    limitations: ['Only entities exposed by the Home Assistant API are controllable'],
  };
}

async function status(device, ctx) {
  const states = await call(device, ctx, '/states');
  if (!states.ok || !Array.isArray(states.json)) {
    return {
      ok: false,
      reachable: states.status > 0,
      error: states.error || 'Home Assistant did not return states',
      alerts: [{ severity: 'warning', message: states.error || 'Home Assistant unreachable' }],
    };
  }
  const entities = states.json;
  const lights = entities.filter((entity) => entity.entity_id.startsWith('light.'));
  const lightsOn = lights.filter((entity) => entity.state === 'on').length;
  const climates = entities.filter((entity) => entity.entity_id.startsWith('climate.'));
  const unavailable = entities.filter((entity) => entity.state === 'unavailable').length;
  const room = device.room || '';
  const roomLights = room ? lights.filter((entity) => String(entity.attributes.friendly_name || '').toLowerCase().includes(room.toLowerCase())) : lights;
  return {
    ok: true,
    reachable: true,
    state: {
      entities: entities.length,
      lights: lights.length,
      lightsOn,
      roomLightsOn: room ? roomLights.filter((entity) => entity.state === 'on').length : null,
      climate: climates.length,
      temperature: climates.length && climates[0].attributes.current_temperature !== undefined
        ? climates[0].attributes.current_temperature
        : null,
      targetTemperature: climates.length && climates[0].attributes.temperature !== undefined
        ? climates[0].attributes.temperature
        : null,
      currentApp: '',
    },
    metrics: { lightsOn, entities: entities.length, unavailable },
    alerts: unavailable ? [{ severity: 'info', message: `${unavailable} Home Assistant entities unavailable` }] : [],
    detail: { domainCounts: countDomains(entities) },
  };
}

function countDomains(entities) {
  const counts = {};
  for (const entity of entities) {
    const domain = String(entity.entity_id).split('.')[0];
    counts[domain] = (counts[domain] || 0) + 1;
  }
  return counts;
}

async function service(device, ctx, domain, serviceName, body) {
  return call(device, ctx, `/services/${domain}/${serviceName}`, {
    method: 'POST',
    headers: Object.assign({ 'content-type': 'application/json' }, util.headersFor(device, ctx)),
    body: JSON.stringify(body || {}),
  });
}

async function command(device, ctx, commandId, args) {
  const entity = args && args.entity;
  if (commandId === 'turn-on') {
    if (!entity) return { ok: false, error: 'entity required' };
    if (!/^[a-z_]+\.[a-z0-9_]+$/i.test(entity)) return { ok: false, error: 'invalid entity id' };
    const domain = entity.split('.')[0];
    const response = await service(device, ctx, domain, 'turn_on', { entity_id: entity });
    return { ok: response.ok, message: response.ok ? `${entity} on` : response.error, error: response.ok ? null : response.error };
  }
  if (commandId === 'turn-off') {
    if (!entity) return { ok: false, error: 'entity required' };
    if (!/^[a-z_]+\.[a-z0-9_]+$/i.test(entity)) return { ok: false, error: 'invalid entity id' };
    const domain = entity.split('.')[0];
    const response = await service(device, ctx, domain, 'turn_off', { entity_id: entity });
    return { ok: response.ok, message: response.ok ? `${entity} off` : response.error, error: response.ok ? null : response.error };
  }
  if (commandId === 'set-temperature') {
    const temperature = Number(args && args.temperature);
    if (!Number.isFinite(temperature)) return { ok: false, error: 'temperature required' };
    const response = await service(device, ctx, 'climate', 'set_temperature', { entity_id: entity, temperature });
    return { ok: response.ok, message: response.ok ? `set ${temperature}` : response.error, error: response.ok ? null : response.error };
  }
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') return { ok: true, action: 'open-web', url: util.deviceUrl(device, '/') };
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'homeassistant',
  name: 'Home Assistant',
  version: '1.0.0',
  description: 'Lights, thermostats, plugs and sensors through the local Home Assistant REST API.',
  deviceTypes: ['home_automation', 'light', 'thermostat', 'plug'],
  capabilities,
  permissions: ['network.local'],
  probe,
  status,
  command,
};
