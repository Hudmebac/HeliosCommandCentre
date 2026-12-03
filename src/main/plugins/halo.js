'use strict';
/**
 * Ideal Heating Halo plugin.
 *
 * Halo Wi-Fi thermostats talk Zigbee to the boiler's Smart Interface, and the
 * interface talks to Ideal's cloud for the Halo app. Ideal publishes no local
 * API, so there is nothing on the LAN to authenticate against and nothing this
 * adapter can honestly switch.
 *
 * What it does do: recognise a Halo/Ideal web fingerprint or mDNS name, prove the
 * interface is on the network, and record what was actually observed. Control is
 * reported as unsupported with the working alternative, instead of a button that
 * fails after the fact.
 */
const util = require('./util');

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'open-web', label: 'Open the local interface', destructive: false, gui: true },
];

const LIMITATIONS = [
  'Ideal publishes no local API for Halo; heating and hot water are controlled by the Halo app or its Alexa skill.',
  'Helios identifies and monitors the Halo interface only. It does not store Ideal cloud credentials.',
  'Halo Air RF is a non-connected control and is never visible on the network.',
];

const FINGERPRINT = /ideal ?halo|halo (?:air|combi|heat|smart interface)|ideal heating|ideal boilers/i;

async function fetchPage(device, ctx, url) {
  const response = await ctx.http.request(url, { timeoutMs: 3000, allowSelfSigned: true });
  const text = `${(response.headers && response.headers.server) || ''} ${response.body || ''}`;
  return { response, match: FINGERPRINT.exec(text) };
}

async function probe(device, ctx) {
  const candidates = [util.deviceUrl(device, '/')];
  if (!device.baseUrl) candidates.push(`https://${device.host}/`);
  let lastError = 'no Halo interface answered';
  for (const url of candidates) {
    const { response, match } = await fetchPage(device, ctx, url);
    if (match) {
      const title = /<title[^>]*>([\s\S]{0,120}?)<\/title>/i.exec(String(response.body || ''));
      return {
        ok: true,
        reachable: true,
        supported: false,
        info: {
          manufacturer: 'Ideal Heating',
          model: 'Halo',
          friendlyName: title ? title[1].replace(/\s+/g, ' ').trim() : 'Halo Smart Interface',
          transport: 'http-identify-only',
          fingerprint: match[0],
        },
        capabilities,
        limitations: LIMITATIONS,
      };
    }
    lastError = response && response.error ? response.error : `HTTP ${response && response.status} with no Halo fingerprint`;
  }
  return { ok: false, reachable: false, supported: false, error: lastError, capabilities, limitations: LIMITATIONS };
}

async function status(device, ctx) {
  const result = await probe(device, ctx);
  return {
    ok: result.ok,
    reachable: result.reachable,
    state: {
      model: (result.info && result.info.model) || 'Halo',
      control: 'unsupported',
    },
    metrics: { reachable: result.reachable ? 1 : 0 },
    alerts: result.ok
      ? [{ severity: 'info', message: 'Halo interface reachable. Heating control stays with the Halo app (no local API).' }]
      : [{ severity: 'warning', message: result.error || 'Halo interface did not answer' }],
    detail: result.info || {},
  };
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') return { ok: true, action: 'open-web', url: util.deviceUrl(device, '/') };
  if (['set-temperature', 'boost', 'heating-on', 'heating-off', 'hot-water'].includes(commandId)) {
    return {
      ok: false,
      error:
        'Ideal Halo has no published local control API. Use the Halo app or its Alexa skill; Helios will not fake a cloud session.',
    };
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'halo',
  name: 'Ideal Halo heating',
  version: '1.0.0',
  description: 'Ideal Halo Wi-Fi heating: local identification and reachability. Control stays in the Halo app because no local API exists.',
  deviceTypes: ['heating', 'thermostat'],
  capabilities,
  permissions: ['network.local'],
  probe,
  status,
  command,
  limitations: LIMITATIONS,
};
