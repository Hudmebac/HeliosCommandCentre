'use strict';
/** Generic web-managed system: any device with an HTTP interface. */
const util = require('./util');

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'open-web', label: 'Open web interface', destructive: false, gui: true },
];

async function probe(device, ctx) {
  const url = util.deviceUrl(device, '/');
  const response = await ctx.http.request(url, {
    timeoutMs: 5000,
    allowSelfSigned: Boolean(device.capabilities && device.capabilities.allowSelfSigned),
    auth: util.authFor(device, ctx, 'basic') || undefined,
  });
  const title = (() => {
    const match = /<title[^>]*>([\s\S]{0,160}?)<\/title>/i.exec(response.body || '');
    return match ? match[1].replace(/\s+/g, ' ').trim() : '';
  })();
  return Object.assign(util.summariseResponse(device, response, 'web'), {
    info: {
      title,
      server: String((response.headers && response.headers.server) || ''),
      contentType: response.contentType || '',
    },
    capabilities,
  });
}

async function status(device, ctx) {
  const result = await probe(device, ctx);
  return {
    ok: result.ok,
    reachable: result.reachable,
    latencyMs: result.latencyMs,
    state: { httpStatus: result.status },
    metrics: { httpStatus: result.status },
    alerts: result.ok ? [] : [{ severity: 'warning', message: result.error || 'Web interface did not answer' }],
    detail: result.info,
  };
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') return { ok: true, action: 'open-web', url: util.deviceUrl(device, '/') };
  const stored = device.capabilities && Array.isArray(device.capabilities.httpCommands) ? device.capabilities.httpCommands : [];
  const entry = stored.find((item) => item && item.id === commandId);
  if (entry) {
    const method = String(entry.method || 'GET').toUpperCase();
    if (method !== 'GET') return { ok: false, error: 'only read-only GET controls are supported' };
    const response = await ctx.http.request(util.deviceUrl(device, entry.path || '/'), {
      method: 'GET',
      timeoutMs: 6000,
      allowSelfSigned: Boolean(device.capabilities && device.capabilities.allowSelfSigned),
      auth: util.authFor(device, ctx, 'basic') || undefined,
    });
    return {
      ok: Boolean(response && response.ok),
      status: response && response.status,
      message: method + ' ' + (entry.path || '/') + ' → HTTP ' + ((response && response.status) || 'no answer'),
      error: response && response.ok ? undefined : (response && response.error) || 'HTTP ' + ((response && response.status) || 0),
    };
  }
  return { ok: false, error: 'unsupported command: ' + commandId };
}

module.exports = {
  id: 'webapp',
  name: 'Web interface',
  version: '1.0.0',
  description: 'Any device or service exposing an HTTP interface. Health check and embedded view only.',
  deviceTypes: ['web', 'generic', 'media_server'],
  capabilities,
  permissions: ['network.local'],
  probe,
  status,
  command,
};
