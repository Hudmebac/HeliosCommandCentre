'use strict';
/**
 * Read-only reverse engineering of an HTTP host.
 *
 * Sends unaided GET requests to a short list of common endpoints and records
 * exactly what answered. A host that returns 404 has still answered: reachability
 * and readability are reported separately so a television that speaks its own
 * protocol is not described as silent.
 *
 * Only 2xx answers become control buttons. No credentials are sent, no POST is
 * issued and nothing is written to the target.
 */

const CANDIDATE_PATHS = ['/', '/api', '/api/v1', '/api/status', '/status', '/state', '/info', '/health', '/api/json', '/devices'];
const MAX_PATHS = 10;
const MAX_TIMEOUT_MS = 5000;

function baseFor(input) {
  const source = input || {};
  const baseUrl = String(source.baseUrl || '').trim();
  if (baseUrl) return baseUrl.replace(/\/+$/, '');
  const host = String(source.host || '').trim();
  if (!host) throw new Error('a host or base URL is required');
  if (!/^[a-z0-9.\-:_\[\]]+$/i.test(host)) throw new Error('host must be an address, not a URL path');
  const port = Number(source.port) || 0;
  const scheme = source.secure === true ? 'https' : 'http';
  return scheme + '://' + host + (port ? ':' + port : '');
}

function titleOf(body) {
  const match = /<title[^>]*>([\s\S]{0,160}?)<\/title>/i.exec(String(body || ''));
  return match ? match[1].replace(/\s+/g, ' ').trim() : '';
}

function jsonKeysOf(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return [];
  return Object.keys(json).slice(0, 12);
}

function authOf(headers) {
  const value = String((headers && headers['www-authenticate']) || '');
  if (!value) return '';
  if (/^basic/i.test(value)) return 'basic';
  if (/^digest/i.test(value)) return 'digest';
  return 'unknown';
}

function familyOf(evidence) {
  const text = evidence.map((entry) => entry.server + ' ' + entry.bodySample).join(' ').toLowerCase();
  if (/udap|roap/.test(text)) return 'lg-netcast';
  return '';
}

async function analyse(input, deps) {
  const source = input || {};
  const http = (deps && deps.http) || require('./http');
  const base = baseFor(source);
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(800, Number(source.timeoutMs) || 3000));
  const requested = Array.isArray(source.paths) && source.paths.length ? source.paths : CANDIDATE_PATHS;
  const paths = requested.filter((entry) => typeof entry === 'string' && entry.startsWith('/')).slice(0, MAX_PATHS);

  const responses = await Promise.all(
    paths.map(async (entry) => {
      const response = await http.request(base + entry, {
        method: 'GET',
        timeoutMs,
        allowSelfSigned: source.allowSelfSigned === true,
      });
      return {
        path: entry,
        status: Number(response && response.status) || 0,
        ok: Boolean(response && response.ok),
        contentType: String((response && response.contentType) || '').split(';')[0],
        server: String((response && response.headers && response.headers.server) || ''),
        title: titleOf(response && response.body),
        jsonKeys: jsonKeysOf(response && response.json),
        bodySample: String((response && response.body) || '').slice(0, 180),
        auth: authOf(response && response.headers),
        error: String((response && response.error) || ''),
      };
    })
  );

  const evidence = responses.filter((entry) => entry.status !== 0 || entry.error);
  const answered = responses.filter((entry) => entry.status > 0).length;
  const commands = [];
  for (const entry of responses) {
    if (!entry.ok || entry.status >= 400) continue;
    const signal = entry.title || (entry.jsonKeys.length ? entry.jsonKeys.slice(0, 3).join(', ') : '');
    commands.push({
      id: 'http:' + commands.length,
      label: 'GET ' + entry.path + (signal ? ' · ' + signal : ''),
      method: 'GET',
      path: entry.path,
      status: entry.status,
      contentType: entry.contentType,
    });
  }

  const family = familyOf(responses);
  const reachable = answered > 0;
  const readable = commands.length > 0;
  const limitations = [];
  if (!reachable) limitations.push('No probed path answered at all. Check the port and that the host accepts requests from this PC.');
  if (reachable && !readable) limitations.push('The host answered (' + answered + ' path(s)) but none with a readable 2xx payload, so there is nothing to turn into a control.');
  if (responses.some((entry) => entry.auth)) limitations.push('Some endpoints demand authentication. No credentials were sent during analysis.');
  limitations.push('Only read-only GET requests become controls. Anything that changes state needs a vendor-specific plugin.');

  let guidance = '';
  if (family === 'lg-netcast') {
    guidance = 'This is an LG NetCast television (UDAP 2.0). Its API is POST-based with a one-time pairing code, so a read-only GET pass cannot drive it. Use the LG NetCast plugin: open Control, press Pair, then enter the code shown on the television.';
  }

  return {
    base,
    reachable,
    readable,
    answered,
    probed: paths,
    evidence,
    commands,
    family,
    guidance,
    limitations,
    analysedAt: new Date().toISOString(),
  };
}

module.exports = { analyse, baseFor, titleOf, jsonKeysOf, authOf, familyOf, CANDIDATE_PATHS };
