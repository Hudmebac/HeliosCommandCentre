'use strict';
/**
 * Energy plugin. Home energy systems expose wildly different JSON, so the
 * device record declares the endpoint and dot-paths; Helios does not guess
 * register names.
 */
const util = require('./util');
const schema = require('../../shared/schema');

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'open-web', label: 'Open energy dashboard', destructive: false, gui: true },
];

function config(device) {
  const caps = device.capabilities || {};
  return {
    statusUrl: caps.statusUrl || '',
    powerPath: caps.powerPath || 'power',
    consumptionPath: caps.consumptionPath || 'consumption',
    batteryPath: caps.batteryPath || 'battery',
    solarPath: caps.solarPath || 'solar',
  };
}

async function read(device, ctx) {
  const cfg = config(device);
  const url = cfg.statusUrl || util.deviceUrl(device, '/api/status');
  return ctx.http.getJson(url, {
    timeoutMs: 6000,
    allowSelfSigned: true,
    auth: util.authFor(device, ctx, 'basic') || undefined,
  });
}

async function probe(device, ctx) {
  const response = await read(device, ctx);
  return {
    ok: response.ok,
    reachable: response.status > 0,
    supported: response.status > 0,
    error: response.ok ? null : response.error || `HTTP ${response.status}`,
    info: { configuredUrl: config(device).statusUrl || 'device base URL' },
    capabilities,
    limitations: ['Mapping is user-defined; no inverter-specific register decoding'],
  };
}

async function status(device, ctx) {
  const response = await read(device, ctx);
  if (!response.ok || !response.json) {
    return {
      ok: false,
      reachable: response.status > 0,
      error: response.error || 'energy endpoint did not return JSON',
      alerts: [{ severity: 'warning', message: response.error || 'Energy source unreachable' }],
    };
  }
  const cfg = config(device);
  const metrics = {
    power: schema.asNumber(schema.readPath(response.json, cfg.powerPath)),
    consumption: schema.asNumber(schema.readPath(response.json, cfg.consumptionPath)),
    battery: schema.asNumber(schema.readPath(response.json, cfg.batteryPath)),
    solar: schema.asNumber(schema.readPath(response.json, cfg.solarPath)),
  };
  return {
    ok: true,
    reachable: true,
    state: metrics,
    metrics,
    alerts: [],
    detail: { paths: cfg },
  };
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') return { ok: true, action: 'open-web', url: util.deviceUrl(device, '/') };
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'energy',
  name: 'Energy monitor',
  version: '1.0.0',
  description: 'Solar, battery and consumption readings from a JSON endpoint with user-defined paths.',
  deviceTypes: ['energy'],
  capabilities,
  permissions: ['network.local'],
  probe,
  status,
  command,
};
