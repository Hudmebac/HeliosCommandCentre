'use strict';
/**
 * Router / switch / access point plugin.
 *
 * Web-managed network gear exposes no common API, so Helios provides
 * reachability, latency, banner information and an embedded admin view. It
 * never POSTs to an admin form it does not understand.
 */
const util = require('./util');

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'open-web', label: 'Open admin interface', destructive: false, gui: true },
];

async function probe(device, ctx) {
  const target = util.deviceUrl(device, '/');
  const response = await ctx.http.request(target, { timeoutMs: 4500, allowSelfSigned: true });
  const match = /<title[^>]*>([\s\S]{0,160}?)<\/title>/i.exec(response.body || '');
  return Object.assign(util.summariseResponse(device, response, 'router'), {
    info: {
      title: match ? match[1].replace(/\s+/g, ' ').trim() : '',
      server: String((response.headers && response.headers.server) || ''),
      httpStatus: response.status,
      auth: ctx.http.parseAuthHeader(response.headers && response.headers['www-authenticate']),
    },
    capabilities,
    limitations: ['SNMP polling not configured', 'No automated configuration changes'],
  });
}

async function status(device, ctx) {
  const result = await probe(device, ctx);
  return {
    ok: result.ok,
    reachable: result.reachable,
    latencyMs: result.latencyMs,
    state: { adminReachable: result.reachable },
    metrics: { latencyMs: result.latencyMs || 0, httpStatus: result.status },
    alerts: result.reachable ? [] : [{ severity: 'critical', message: result.error || 'Network equipment unreachable' }],
    detail: result.info,
  };
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') return { ok: true, action: 'open-web', url: util.deviceUrl(device, '/') };
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'router',
  name: 'Network equipment',
  version: '1.0.0',
  description: 'Routers, switches and access points: reachability, latency and embedded admin.',
  deviceTypes: ['network'],
  capabilities,
  permissions: ['network.local'],
  probe,
  status,
  command,
};
