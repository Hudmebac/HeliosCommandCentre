'use strict';
/** Shared helpers for device plugins. */
const schema = require('../../shared/schema');

function deviceUrl(device, fallbackPath) {
  const path = fallbackPath || '';
  if (device.baseUrl) return `${device.baseUrl.replace(/\/$/, '')}${path}`;
  const scheme = device.secure ? 'https' : 'http';
  const port = device.port ? `:${device.port}` : '';
  return `${scheme}://${device.host}${port}${path}`;
}

function parseCredential(raw) {
  if (!raw) return {};
  const text = String(raw);
  if (text.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      return {
        username: parsed.username || parsed.user || '',
        password: parsed.password || parsed.pass || '',
        token: parsed.token || parsed.access_token || '',
      };
    } catch {
      return {};
    }
  }
  return { token: text };
}

function authFor(device, ctx, mode) {
  if (!device.credentialId || !ctx.secrets) return null;
  const raw = ctx.secrets.get(device.credentialId);
  const cred = parseCredential(raw);
  if (mode === 'token') return cred.token ? { bearer: cred.token } : null;
  if (!cred.username && !cred.password) return null;
  return { type: mode || 'basic', username: cred.username, password: cred.password };
}

function headersFor(device, ctx) {
  const auth = authFor(device, ctx, 'token');
  return auth && auth.bearer ? { authorization: `Bearer ${auth.bearer}` } : {};
}

function pickNumber(value) {
  return schema.asNumber(value);
}

function summariseResponse(device, response, pluginId) {
  return {
    ok: Boolean(response && response.ok),
    reachable: Boolean(response && response.status > 0),
    status: response ? response.status : 0,
    latencyMs: response ? response.ms : null,
    error: response && response.error ? response.error : response && response.status >= 400 ? `HTTP ${response.status}` : null,
    detail: response && response.ok ? `${device.name} answered ${pluginId} probe` : null,
  };
}

/** Deliberate capability statement so the UI never over-promises. */
const UNSUPPORTED = (reason) => ({ supported: false, reason });

module.exports = { deviceUrl, parseCredential, authFor, headersFor, pickNumber, summariseResponse, UNSUPPORTED };
