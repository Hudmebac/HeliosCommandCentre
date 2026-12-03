'use strict';
/**
 * Connectivity diagnosis for one device.
 *
 * Answers the question probing used to leave open: what does this host actually
 * expose? It scans a small, ordered port list, fingerprints every open port over
 * HTTP, reads a UPnP description when one is advertised, and states plainly what
 * can be read or controlled. Read-only: GET requests only, no credentials, no
 * writes, no fallback guessing.
 */

const netprobe = require('./netprobe');
const http = require('./http');
const { fetchDescription } = require('./discovery');

const CANDIDATE_PORTS = [80, 443, 554, 8008, 8080, 3000, 3001, 5000, 8123, 9000, 9006, 6668, 9999, 32400, 4070, 5555];
const MAX_PORTS = 10;
const HTTP_TIMEOUT_MS = 2500;

function hostOf(device) {
  if (device && device.host) return String(device.host).trim();
  if (device && device.baseUrl) {
    try {
      return new URL(device.baseUrl).hostname;
    } catch {
      return '';
    }
  }
  return '';
}

function portCandidates(device, requested) {
  const declared = Number(device && device.port) || 0;
  const source = Array.isArray(requested) && requested.length ? requested : CANDIDATE_PORTS;
  const ordered = [declared].concat(source).filter((port, index, list) => Number(port) > 0 && list.indexOf(port) === index);
  return ordered.slice(0, MAX_PORTS);
}

async function fingerprint(host, port, scheme) {
  const url = scheme + '://' + host + ':' + port + '/';
  const response = await http.request(url, { timeoutMs: HTTP_TIMEOUT_MS, method: 'GET', allowSelfSigned: true });
  const title = /<title[^>]*>([\s\S]{0,120}?)<\/title>/i.exec(String((response && response.body) || ''));
  const status = Number(response && response.status) || 0;
  const httpInfo = {
    url,
    status,
    contentType: String((response && response.contentType) || '').split(';')[0],
    server: String((response && response.headers && response.headers.server) || ''),
    title: title ? title[1].replace(/\s+/g, ' ').trim() : '',
    // An API host answering 404 on / is healthy, not broken. Say so.
    note: status === 404 ? 'answers 404 on / — normal for an API-only host' : '',
  };
  const ok = Boolean(response && (response.ok || httpInfo.status));
  return { ok, http: ok ? httpInfo : null, error: ok ? '' : String((response && response.error) || 'no HTTP answer') };
}

/* LG NetCast sets publish their identity under /udap/api/data, and require the
   UDAP/2.0 user agent there (they reject it on pairing). */
async function readNetCast(host, port) {
  const url = 'http://' + host + ':' + port + '/udap/api/data?target=rootservice.xml';
  const response = await http.request(url, {
    timeoutMs: HTTP_TIMEOUT_MS,
    method: 'GET',
    headers: { 'User-Agent': 'UDAP/2.0' },
  });
  if (!response || !response.ok) return null;
  const tag = (name) => {
    const match = new RegExp('<' + name + '>([^<]*)</' + name + '>').exec(String(response.body || ''));
    return match ? match[1].trim() : '';
  };
  return { url, model: tag('modelName'), friendlyName: tag('friendlyName'), tvEvent: tag('tvEvent') };
}

/* Read-only endpoint map for LG NetCast: GET queries only, no keys, no writes.
   Key control needs pairing; this just reports what the set will tell us. */
const NETCAST_TARGETS = ['volume_info', 'cur_channel', 'channel_list', 'applist', 'software_version', 'externalinput'];

async function readNetCastTargets(host, port) {
  const results = [];
  for (const target of NETCAST_TARGETS) {
    const url = 'http://' + host + ':' + port + '/udap/api/data?target=' + encodeURIComponent(target);
    const response = await http.request(url, {
      timeoutMs: HTTP_TIMEOUT_MS,
      method: 'GET',
      headers: { 'User-Agent': 'UDAP/2.0' },
    });
    const body = String((response && response.body) || '');
    results.push({
      target,
      url,
      status: Number(response && response.status) || 0,
      readable: Boolean(response && response.ok),
      bytes: body.length,
      sample: body.replace(/\s+/g, ' ').slice(0, 120),
    });
  }
  return results;
}

async function describe(device, host) {
  const candidates = [];
  if (device && device.capabilities && device.capabilities.descriptionUrl) candidates.push(device.capabilities.descriptionUrl);
  if (host) {
    candidates.push('http://' + host + ':8008/ssdp/device-desc.xml');
    candidates.push('http://' + host + ':8008/description.xml');
  }
  for (const url of candidates) {
    const description = await fetchDescription(url);
    if (description) return { url, ...description };
  }
  return null;
}

async function diagnose(device, options) {
  const opts = options || {};
  const host = hostOf(device);
  if (!host) throw new Error('this device has no host or base URL to diagnose');
  const ports = portCandidates(device, opts.ports);

  const scanned = await netprobe.scanPorts(host, ports, {
    concurrency: 8,
    timeoutMs: Math.min(3000, Math.max(400, Number(opts.timeoutMs) || 900)),
  });

  const entries = await Promise.all(
    scanned.map(async (entry) => {
      if (!entry.open) return { port: entry.port, open: false, scheme: '', http: null, error: '' };
      const scheme = entry.port === 443 ? 'https' : 'http';
      const result = await fingerprint(host, entry.port, scheme);
      const lg = result.http && /udap|roap/i.test(String(result.http.server || '')) ? await readNetCast(host, entry.port) : null;
      return { port: entry.port, open: true, scheme, http: result.http, error: result.error, lg };
    })
  );

  const upnp = await describe(device, host);
  const openEntries = entries.filter((entry) => entry.open);
  const webPorts = entries.filter((entry) => entry.http).map((entry) => entry.port);
  const adbOpen = openEntries.some((entry) => entry.port === 5555);

  const hints = [];
  if (!openEntries.length && /lgtvnetcast/.test(String(device.pluginId || ''))) {
    hints.push('LG NetCast sets stop answering on port 8080 when they are switched off or in deep standby. Turn the television on and run this again — the stored address and pairing are probably fine.');
  } else if (!openEntries.length) {
    hints.push('No probed port answered. Confirm the device is on this network and the address is right.');
  }
  if (webPorts.length) {
    hints.push('Port ' + webPorts[0] + ' speaks HTTP. Reverse-engineer that port to turn its endpoints into read-only controls.');
  }
  if (adbOpen) hints.push('Port 5555 (ADB) is open. Android TV control needs Android platform-tools installed, with ADB_PATH set in Settings.');
  if (openEntries.some((entry) => entry.port === 6668)) {
    hints.push('Port 6668 is Tuya LAN. Run npm run tuya:capture while the device is idle to record its broadcast frames, then store the device id and local key as the credential to control it.');
  }
  if (upnp && upnp.friendlyName) hints.push('UPnP identifies this host as ' + upnp.friendlyName + '.');
  const netcast = entries.find((entry) => entry.lg);
  if (netcast) {
    hints.push(
      'LG NetCast identity: ' + (netcast.lg.model || netcast.lg.friendlyName || 'unknown model') + ' on port ' + netcast.port +
        '. Helios pairs once with the on-screen code, then controls it by key codes.'
    );
  } else if (entries.some((entry) => entry.http && /udap|roap/i.test(String(entry.http.server || '')))) {
    hints.push('This host speaks LG UDAP (NetCast). Pair once with the code shown on screen to unlock key control.');
  }
  if (!webPorts.length && openEntries.length) hints.push('Ports are open but none speaks HTTP, so there is nothing to read without a vendor plugin.');
  const endpoints = netcast ? await readNetCastTargets(host, netcast.port) : [];
  if (netcast && !endpoints.some((entry) => entry.readable)) {
    hints.push('The UDAP root document answered but the data queries did not. Some firmware exposes identity only until pairing completes.');
  }

  return {
    host,
    checkedAt: new Date().toISOString(),
    ports: entries,
    endpoints,
    upnp,
    summary: {
      reachable: openEntries.length > 0,
      openPorts: openEntries.map((entry) => entry.port),
      webPorts,
      adbOpen,
      netcast: Boolean(netcast),
      model: netcast ? netcast.lg.model || netcast.lg.friendlyName || '' : '',
    },
    hints,
  };
}

module.exports = { diagnose, hostOf, portCandidates, CANDIDATE_PORTS };
