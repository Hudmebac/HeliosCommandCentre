'use strict';
/**
 * NAS plugin.
 *
 * Synology DSM has a documented web API, which Helios uses for system and
 * storage information when credentials are supplied. Every other NAS is
 * monitored through its web interface and reported as such — no invented API.
 */
const util = require('./util');

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'open-web', label: 'Open NAS interface', destructive: false, gui: true },
];

function looksSynology(device) {
  const haystack = `${device.manufacturer} ${device.model} ${device.name}`.toLowerCase();
  return haystack.includes('synology') || (device.capabilities && device.capabilities.api === 'synology');
}

async function login(device, ctx) {
  const cred = util.authFor(device, ctx, 'basic');
  if (!cred) return { ok: false, error: 'No DSM credentials stored for this device' };
  const params = new URLSearchParams({
    api: 'SYNO.API.Auth',
    version: '3',
    method: 'login',
    account: cred.username,
    passwd: cred.password,
    session: 'Helios',
    format: 'sid',
  });
  const response = await ctx.http.request(util.deviceUrl(device, `/webapi/auth.cgi?${params.toString()}`), {
    timeoutMs: 7000,
    allowSelfSigned: true,
  });
  if (!response.ok || !response.json || !response.json.success) {
    const code = response.json && response.json.error && response.json.error.code;
    return { ok: false, error: `DSM login failed${code ? ` (code ${code})` : ''}. Two-factor accounts need an app password.` };
  }
  return { ok: true, sid: response.json.data.sid };
}

async function status(device, ctx) {
  if (!looksSynology(device)) {
    const base = await ctx.http.request(util.deviceUrl(device, '/'), { timeoutMs: 4500, allowSelfSigned: true });
    return {
      ok: base.status > 0,
      reachable: base.status > 0,
      latencyMs: base.ms,
      state: { api: 'web-only' },
      metrics: { httpStatus: base.status },
      alerts: base.status > 0 ? [] : [{ severity: 'warning', message: base.error || 'NAS interface unreachable' }],
      detail: { note: 'Generic NAS: web monitoring only' },
    };
  }
  const session = await login(device, ctx);
  if (!session.ok) {
    const probeOnly = await ctx.http.request(util.deviceUrl(device, '/'), { timeoutMs: 4500, allowSelfSigned: true });
    return {
      ok: probeOnly.status > 0,
      reachable: probeOnly.status > 0,
      state: { authenticated: false },
      metrics: {},
      alerts: [
        { severity: session.error.includes('credentials') ? 'info' : 'warning', message: session.error },
      ],
    };
  }
  const params = new URLSearchParams({ api: 'SYNO.Core.System', version: '1', method: 'info', _sid: session.sid });
  const info = await ctx.http.request(util.deviceUrl(device, `/webapi/entry.cgi?${params.toString()}`), {
    timeoutMs: 7000,
    allowSelfSigned: true,
  });
  const data = (info.json && info.json.data) || {};
  return {
    ok: Boolean(info.json && info.json.success),
    reachable: true,
    state: {
      authenticated: true,
      model: data.model || device.model || '',
      firmware: data.firmware_ver || '',
      uptime: data.up_time || '',
      temperature: data.temperature || null,
    },
    metrics: {
      temperature: typeof data.temperature === 'number' ? data.temperature : null,
      uptimeSeconds: typeof data.up_time === 'number' ? data.up_time : null,
    },
    alerts: [],
    detail: { api: 'synology' },
  };
}

async function probe(device, ctx) {
  const base = await ctx.http.request(util.deviceUrl(device, '/'), { timeoutMs: 5000, allowSelfSigned: true });
  const reachable = base.status > 0;
  let info = null;
  if (reachable && looksSynology(device)) {
    const session = await login(device, ctx);
    info = { synology: true, authenticated: session.ok, error: session.ok ? null : session.error };
  }
  return {
    ok: reachable,
    reachable,
    supported: reachable,
    error: reachable ? null : base.error || 'NAS did not answer',
    info,
    capabilities,
    limitations: ['Storage pool management unsupported', 'Package management unsupported'],
  };
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') return { ok: true, action: 'open-web', url: util.deviceUrl(device, '/') };
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'nas',
  name: 'NAS / storage',
  version: '1.0.0',
  description: 'Synology DSM system information, plus web monitoring for other NAS vendors.',
  deviceTypes: ['nas'],
  capabilities,
  permissions: ['network.local'],
  probe,
  status,
  command,
};
