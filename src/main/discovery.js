'use strict';
/**
 * Device discovery.
 *
 * Four independent evidence sources are merged per host:
 *   1. SSDP/UPnP M-SEARCH responses
 *   2. mDNS service records
 *   3. The local ARP table (MAC + vendor hint)
 *   4. TCP port scan, plus an HTTP fingerprint on web ports
 *
 * Discovery is read-only: it never submits a login form, never guesses a
 * password and never changes device state. Everything is a *guess* and is
 * labelled as such until the user adds the device and Helios verifies it.
 */
const dgram = require('node:dgram');
const http = require('./http');
const netprobe = require('./netprobe');
const mdns = require('./mdns');
const oui = require('../shared/oui');

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;

const WEB_PORTS = new Set([80, 443, 3000, 5000, 5001, 8008, 8080, 8123, 8443, 9000, 9006]);
const STREAM_PORTS = new Set([554, 8554, 5000, 5001, 8899]);

// Used when the caller supplies no port list (CLI scans, first run).
const DEFAULT_PORTS = [
  22, 53, 80, 443, 554, 3000, 3001, 4070, 5000, 5001, 5555, 6668, 7000, 8008,
  8009, 8080, 8091, 8123, 8443, 8888, 8899, 9000, 9006, 9999, 1883, 32400, 4747, 49152, 49160,
];

/* Sky Stream pucks and Sky Glass answer only on their RICS port: no Sky Q REST
   (9006) and no remote socket, so without 8091 a whole room's equipment is
   invisible to a scan. Always tried, even when the owner set a smaller list. */
const ALWAYS_PORTS = [8091];

function isIpv4(value) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(value || '').trim());
  return Boolean(match) && match.slice(1).every((part) => Number(part) <= 255);
}

const KNOWN_WEB_PATHS = {
  80: 'http://',
  443: 'https://',
  3000: 'http://',
  5000: 'http://',
  5001: 'https://',
  8008: 'http://',
  8080: 'http://',
  8123: 'http://',
  8443: 'https://',
  9000: 'http://',
  9006: 'http://',
};

function ssdpSearch(options) {
  const opts = options || {};
  const durationMs = opts.durationMs || 4000;
  return new Promise((resolve) => {
    const findings = [];
    let socket;
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      resolve({ findings, error: 'SSDP socket unavailable' });
      return;
    }
    const message = Buffer.from(
      [
        'M-SEARCH * HTTP/1.1',
        `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`,
        'MAN: "ssdp:discover"',
        'MX: 3',
        'ST: ssdp:all',
        '',
        '',
      ].join('\r\n')
    );

    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      resolve({ findings });
    }, durationMs);

    socket.on('message', (buffer, rinfo) => {
      const text = buffer.toString('utf8');
      if (!/^HTTP\/1\.1\s+200/i.test(text)) return;
      const headers = {};
      for (const line of text.split(/\r?\n/).slice(1)) {
        const index = line.indexOf(':');
        if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
      }
      findings.push({
        address: rinfo.address,
        location: headers.location || '',
        server: headers.server || '',
        st: headers.st || '',
        usn: headers.usn || '',
      });
    });
    socket.on('error', () => {
      clearTimeout(timer);
      resolve({ findings, error: 'SSDP socket error' });
    });
    socket.bind(() => {
      const send = () => {
        try {
          socket.send(message, 0, message.length, SSDP_PORT, SSDP_ADDRESS, () => {});
        } catch {
          /* adapter refused multicast; keep listening */
        }
      };
      send();
      setTimeout(send, 800);
    });
  });
}

function hostnameFrom(details) {
  if (!details) return '';
  // A DNS-SD name looks like "SKY-ABC._airplay._tcp.local"; keep the instance.
  const instance = String(details).split('._')[0];
  return instance.replace(/\.local$/i, '').replace(/\.$/, '').trim();
}

function extractTitle(body) {
  const match = /<title[^>]*>([\s\S]{0,200}?)<\/title>/i.exec(String(body || ''));
  return match ? match[1].replace(/\s+/g, ' ').trim().slice(0, 120) : '';
}

async function httpFingerprint(ip, port) {
  const scheme = KNOWN_WEB_PATHS[port] || 'http://';
  const url = `${scheme}${ip}${port === 80 || port === 443 ? '' : `:${port}`}/`;
  const response = await http.request(url, { timeoutMs: 3500, allowSelfSigned: true, method: 'GET' });
  if (!response || response.status === 0) return { port, ok: false, error: response ? response.error : 'no response' };
  return {
    port,
    ok: true,
    status: response.status,
    server: String(response.headers.server || '').slice(0, 120),
    poweredBy: String(response.headers['x-powered-by'] || '').slice(0, 80),
    title: extractTitle(response.body),
    auth: http.parseAuthHeader(response.headers['www-authenticate']),
    location: response.headers.location || '',
  };
}

function addScore(scores, type, plugin, weight, evidence) {
  const existing = scores.get(type) || { type, plugin, weight: 0, best: 0, evidence: [] };
  existing.weight += weight;
  // When several fingerprints point at the same device type, the specific
  // protocol wins: UDAP (NetCast) must beat a generic "LG" match, not be
  // swallowed by it because it arrived later.
  if (weight > existing.best) {
    existing.best = weight;
    existing.plugin = plugin;
  }
  existing.evidence.push(evidence);
  scores.set(type, existing);
}

/**
 * Pure classification from observed evidence. Kept separate from the network
 * code so it can be tested deterministically.
 */
function classify(host) {
  const h = host || {};
  const openPorts = new Set((h.ports || []).filter((p) => p.open).map((p) => Number(p.port)));
  const scores = new Map();
  const ssdp = Array.isArray(h.ssdp) ? h.ssdp : [];
  const mdnsRecords = Array.isArray(h.mdns) ? h.mdns : [];
  const httpInfo = h.http || null;
  const upnp = h.upnp || null;
  const vendor = h.vendor || oui.vendorFor(h.mac);
  // AirPlay/Fire TV publish model and vendor in mDNS TXT records; those fields
  // are stronger evidence than a service name or an open port.
  const mdnsText = mdnsRecords
    .map((record) => {
      const data = record && record.data;
      if (!data || typeof data !== 'object' || data.target || data.port) return '';
      return Object.entries(data).map(([key, value]) => `${key} ${value}`).join(' ');
    })
    .filter(Boolean)
    .join(' ');
  const haystack = [
    h.hostname,
    upnp && upnp.friendlyName,
    upnp && upnp.manufacturer,
    upnp && upnp.modelName,
    upnp && upnp.modelNumber,
    upnp && upnp.category,
    httpInfo && httpInfo.title,
    httpInfo && httpInfo.server,
    mdnsText,
    ...ssdp.map((entry) => `${entry.server} ${entry.st} ${entry.usn} ${entry.location}`),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  const services = mdnsRecords.map((record) => String(record.service || '').toLowerCase()).join(' ');

  if (h.gateway) addScore(scores, 'network', 'router', 30, 'default gateway address');
  if (openPorts.has(8123)) addScore(scores, 'home_automation', 'homeassistant', 50, 'port 8123 (Home Assistant)');
  if (openPorts.has(11434)) addScore(scores, 'ai_service', 'ai', 45, 'port 11434 (Ollama API)');
  if (openPorts.has(1883)) addScore(scores, 'mqtt', 'mqtt', 42, 'port 1883 (MQTT)');
  if (openPorts.has(32400)) addScore(scores, 'media_server', 'webapp', 35, 'port 32400 (Plex)');
  // Smart-home LAN protocols each own a distinctive port, so they can be
  // recognised without a credential or a cloud lookup.
  if (openPorts.has(9999)) addScore(scores, 'plug', 'tplink', 62, 'port 9999 (TP-Link Kasa smart protocol)');
  if (openPorts.has(6668)) addScore(scores, 'light', 'tuya', 40, 'port 6668 (Tuya LAN control)');
  if (openPorts.has(9006)) addScore(scores, 'sky', 'sky', 60, 'port 9006 (Sky Q REST interface)');
  if (openPorts.has(49160)) addScore(scores, 'sky', 'sky', 55, 'port 49160 (Sky remote control)');
  if (openPorts.has(8091)) addScore(scores, 'sky', 'sky', 58, 'port 8091 (Sky Stream/Glass RICS)');
  if (openPorts.has(3000) || openPorts.has(3001)) addScore(scores, 'tv_lg', 'lgwebos', 40, 'webOS second-screen port');
  if (openPorts.has(5555)) addScore(scores, 'androidtv', 'androidtv', 30, 'port 5555 (ADB over TCP)');
  if (openPorts.has(5001)) addScore(scores, 'nas', 'nas', 22, 'port 5001 (NAS admin)');
  if ([...openPorts].some((port) => STREAM_PORTS.has(port))) addScore(scores, 'camera', 'camera', 26, 'RTSP/stream port open');

  if (/webos|\blg\b|lg electronics|netcast/.test(haystack)) addScore(scores, 'tv_lg', 'lgwebos', 55, 'webOS/LG fingerprint');
  // UDAP 2.0 on port 8080 with a Linux/UDAP Server header is LG NetCast
  // (2012-2014). LG publishes the UDAP spec itself; this is not webOS and not
  // Samsung, so it outranks the generic webOS fingerprint.
  if (/udap|roap/.test(haystack)) addScore(scores, 'tv_lg', 'lgtvnetcast', 68, 'LG NetCast UDAP 2.0 interface');
  if (/_androidtvremote2/.test(services) || /android ?tv|chromecast built-in/.test(haystack)) {
    addScore(scores, 'androidtv', 'androidtv', 55, 'Android TV mDNS/fingerprint');
  }
  if (/_googlecast/.test(services)) addScore(scores, 'streaming', 'androidtv', 25, 'Google Cast service');
  if (/_airplay|_raop/.test(services)) addScore(scores, 'streaming', 'webapp', 14, 'AirPlay service');

  // Echo devices are recognised by their own signatures only. Fire TV also
  // carries Amazon fingerprints, so it is excluded rather than mislabelled.
  const looksLikeFireTv = /fire ?tv|_amzn-wplay|\baft[a-z0-9]+\b/.test(`${haystack} ${services} ${mdnsText}`);
  if (looksLikeFireTv) {
    addScore(scores, 'streaming', 'androidtv', 72, 'Fire TV AirPlay/mDNS identity (AFT model)');
  }
  if (!looksLikeFireTv) {
    // Port 4070 is where Echo devices serve their local Alexa endpoint, but it
    // is not unique to Amazon and UPnP on 49152 does not always answer, so this
    // alone stays deliberately below coin-flip confidence.
    if (openPorts.has(4070)) addScore(scores, 'alexa', 'alexa', 35, 'port 4070 (Alexa local endpoint; not unique to Echo)');
    if (/\bamazon[-_.]/.test(String(h.hostname || '').toLowerCase())) {
      addScore(scores, 'alexa', 'alexa', 25, 'Amazon device hostname');
    }
    if (/echo dot|echo show|echo pop|echo studio|amazon echo|\becho\b|\balexa\b/.test(haystack)) {
      addScore(scores, 'alexa', 'alexa', 45, 'Echo/Alexa fingerprint');
    }
    if (openPorts.has(49152) && /amazon|alexa|echo/.test(haystack)) {
      addScore(scores, 'alexa', 'alexa', 40, 'port 49152 with an Amazon UPnP banner');
    }
    if (!scores.size && /_amzn|amazon/.test(services)) {
      addScore(scores, 'alexa', 'alexa', 16, 'Amazon mDNS service');
    }
  }
  // A MAC prefix is independent evidence that survives a silent UPnP stack, but
  // it is only ever a hint: phones and tablets share these vendors too, so the
  // weights stay low and nothing here can identify a device on its own.
  if (vendor) {
    const v = vendor.toLowerCase();
    if (/amazon/.test(v) && !looksLikeFireTv) addScore(scores, 'alexa', 'alexa', 25, 'Amazon network adapter (MAC OUI)');
    if (/lg electronics/.test(v)) addScore(scores, 'tv_lg', 'lgwebos', 25, 'LG network adapter (MAC OUI)');
    if (/synology/.test(v)) addScore(scores, 'nas', 'nas', 30, 'Synology network adapter (MAC OUI)');
    if (/hikvision|dahua/.test(v)) addScore(scores, 'camera', 'camera', 40, `${vendor} network adapter (MAC OUI)`);
    if (/tp-link|ubiquiti|netgear|zyxel|draytek/.test(v)) addScore(scores, 'network', 'router', 15, `${vendor} network adapter (MAC OUI)`);
  }
  if (/frigate/.test(haystack)) addScore(scores, 'frigate', 'frigate', 60, 'Frigate fingerprint');
  if (/synology|diskstation|\bdsm\b/.test(haystack)) addScore(scores, 'nas', 'nas', 58, 'Synology DSM fingerprint');
  if (/qnap|truenas|freenas|openmediavault|\bnas\b/.test(haystack)) addScore(scores, 'nas', 'nas', 45, 'NAS fingerprint');
  if (/dahua|hikvision|ipcam|ip camera|\bnvr\b|\bdvr\b|cctv|reolink|amcrest/.test(haystack)) {
    addScore(scores, 'camera', 'camera', 55, 'camera/NVR fingerprint');
  }
  if (/openwrt|unifi|fritz|tp-?link|netgear|asus router|router|gateway|switch/.test(haystack)) {
    addScore(scores, 'network', 'router', 45, 'network equipment fingerprint');
  }
  if (/\bsky\b|sky glass|sky q/.test(haystack)) addScore(scores, 'sky', 'sky', 45, 'Sky fingerprint');
  if (/ezviz/.test(haystack)) addScore(scores, 'camera', 'ezviz', 66, 'EZVIZ fingerprint');
  if (/jooan|cam720|qalink/i.test(haystack)) addScore(scores, 'camera', 'cam720', 70, 'Cam720/Jooan fingerprint');
  if (/ideal ?halo|halo (?:air|combi|heat)|ideal heating/.test(haystack)) {
    addScore(scores, 'heating', 'halo', 60, 'Ideal Halo fingerprint');
  }
  if (/\bl5[0-9]{2}\b|\bl9[0-9]{2}\b/.test(haystack)) {
    addScore(scores, 'tapo_light', 'tplink', 64, 'TP-Link Tapo bulb fingerprint');
  }
  if (/\bp1[0-9]{2}\b|\bp3[0-9]{2}\b/.test(haystack)) {
    addScore(scores, 'tapo_plug', 'tplink', 64, 'TP-Link Tapo plug fingerprint');
  }
  if (/kasa|hs1[01]0|kp1[15]|kl[14]30|tp-?link smart/.test(haystack)) {
    addScore(scores, 'plug', 'tplink', 55, 'TP-Link Kasa fingerprint');
  }
  if (/surplife/.test(haystack)) {
    addScore(scores, 'light', 'tuya', 30, 'Surplife app devices often expose a Tuya-compatible LAN stack');
  }
  if (/sky|now ?tv/.test(haystack)) addScore(scores, 'streaming', 'webapp', 10, 'streaming service fingerprint');
  if (openPorts.has(445) || openPorts.has(139)) addScore(scores, 'nas', 'nas', 12, 'SMB file sharing port');
  if (httpInfo && httpInfo.ok && !scores.size) {
    addScore(scores, 'web', 'webapp', 18, 'HTTP interface with no stronger fingerprint');
  }

  const ranked = [...scores.values()].sort((a, b) => b.weight - a.weight);
  if (!ranked.length) {
    return {
      type: 'generic',
      plugin: 'webapp',
      confidence: 0.15,
      verified: false,
      evidence: ['reachable host with no recognised fingerprint'],
      alternatives: [],
    };
  }
  const best = ranked[0];
  return {
    type: best.type,
    plugin: best.plugin,
    confidence: Math.min(0.95, Math.round((best.weight / 100) * 100) / 100),
    verified: false,
    evidence: best.evidence,
    alternatives: ranked.slice(1, 4).map((entry) => ({
      type: entry.type,
      plugin: entry.plugin,
      confidence: Math.min(0.9, Math.round((entry.weight / 100) * 100) / 100),
      evidence: entry.evidence,
    })),
  };
}

function parsePortList(text) {
  return String(text || '')
    .split(/[,\s]+/)
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0 && value < 65536);
}

function parseHostList(value) {
  const items = Array.isArray(value) ? value : String(value || '').split(/[,\s]+/);
  const out = [];
  for (const raw of items) {
    const item = String(raw || '').trim();
    if (!item) continue;
    const range = /^(\d{1,3}(?:\.\d{1,3}){3})-(\d{1,3})$/.exec(item);
    if (range && isIpv4(range[1])) {
      const octets = range[1].split('.');
      const start = Number(octets[3]);
      const end = Number(range[2]);
      if (end >= start && end <= 254) {
        for (let i = start; i <= end; i += 1) out.push(`${octets.slice(0, 3).join('.')}.${i}`);
        continue;
      }
    }
    if (isIpv4(item)) out.push(item);
  }
  return [...new Set(out)];
}

function xmlText(xml, tag) {
  const pattern = new RegExp(`<(?:[\\w-]+:)?${tag}[^>]*>([\\s\\S]{0,400}?)</(?:[\\w-]+:)?${tag}>`, 'i');
  const match = pattern.exec(String(xml || ''));
  if (!match) return '';
  return match[1]
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * Extract the identity a UPnP device publishes about itself. This is still
 * self-reported data (it can lie), but it is far stronger than a port guess.
 */
function parseDescription(xml) {
  const device = {
    friendlyName: xmlText(xml, 'friendlyName'),
    manufacturer: xmlText(xml, 'manufacturer'),
    modelName: xmlText(xml, 'modelName'),
    modelNumber: xmlText(xml, 'modelNumber'),
    serialNumber: xmlText(xml, 'serialNumber'),
    deviceType: xmlText(xml, 'deviceType'),
    category: xmlText(xml, 'deviceCategory'),
    udn: xmlText(xml, 'UDN'),
  };
  return Object.values(device).some(Boolean) ? device : null;
}

/** Read-only fetch of the SSDP LOCATION document. Never authenticates. */
async function fetchDescription(location) {
  let url;
  try {
    url = new URL(String(location || ''));
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const response = await http.request(url.toString(), { timeoutMs: 2500, allowSelfSigned: true, method: 'GET' });
  if (!response || response.status !== 200 || !response.body) return null;
  return parseDescription(response.body);
}

async function discover(options) {
  const opts = options || {};
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const startedAt = new Date().toISOString();
  const warnings = [];
  const networks = netprobe.localNetworks();
  const subnet = String(opts.subnet || (networks[0] && networks[0].cidr) || '').trim();
  if (!subnet) warnings.push('No local IPv4 network detected; discovery is limited to multicast replies.');
  const timeoutSec = Math.min(30, Math.max(2, Number(opts.timeoutSec) || 6));
  const parsedPorts = parsePortList(opts.ports);
  const ports = [...new Set([...(parsedPorts.length ? parsedPorts : DEFAULT_PORTS), ...ALWAYS_PORTS])];
  const hostLimit = Math.min(512, Math.max(16, Number(opts.hostLimit) || 254));
  const targets = subnet ? netprobe.expandCidr(subnet, hostLimit) : [];
  // A fixed host list skips the subnet sweep entirely: useful for re-checking
  // one known device without probing 254 addresses.
  const requestedHosts = parseHostList(opts.hosts);
  if (opts.hosts && !requestedHosts.length) {
    warnings.push('The host list contained no valid IPv4 address; falling back to the subnet sweep.');
  }
  const gateway = networks.length ? guessGateway(networks[0].address, networks[0].netmask) : null;

  onProgress({ phase: 'multicast', message: 'Sending SSDP and mDNS discovery packets' });
  const [ssdpResult, mdnsResult, arpRows] = await Promise.all([
    ssdpSearch({ durationMs: Math.min(5000, timeoutSec * 800) }),
    mdns.queryMdns({ durationMs: Math.min(4000, timeoutSec * 700) }),
    opts.skipArp ? Promise.resolve([]) : netprobe.arpTable(),
  ]);
  if (ssdpResult.error) warnings.push(ssdpResult.error);
  if (mdnsResult.error) warnings.push(mdnsResult.error);

  // Seed hosts from every evidence source the network already gave us.
  const seed = new Set();
  for (const finding of ssdpResult.findings) if (isIpv4(finding.address)) seed.add(finding.address);
  // IPv6 hosts are deliberately excluded: the prober, ARP table and HTTP
  // fingerprint are IPv4-only, so listing an IPv6 address would be noise.
  for (const finding of mdnsResult.findings) if (isIpv4(finding.address)) seed.add(finding.address);
  for (const row of arpRows) if (row.type !== 'static' && isIpv4(row.ip)) seed.add(row.ip);
  if (gateway) seed.add(gateway);
  const ownAddresses = new Set(networks.map((network) => network.address));
  for (const address of ownAddresses) seed.delete(address);

  const deep = opts.deep === true;
  const scanTargets = requestedHosts.length
    ? requestedHosts
    : deep
      ? Array.from(new Set([...targets, ...seed]))
      : Array.from(seed);
  if (!scanTargets.length) warnings.push('No candidate hosts found. Try a deeper scan from the Discovery view.');

  onProgress({
    phase: 'ports',
    message: `Probing ${scanTargets.length} host${scanTargets.length === 1 ? '' : 's'} on ${ports.length} ports`,
  });

  const hosts = await netprobe.mapLimit(scanTargets, Math.max(2, Number(opts.hostConcurrency) || 6), async (ip) => {
    const portResults = await netprobe.scanPorts(ip, ports, { concurrency: 12, timeoutMs: 600 });
    const openPorts = portResults.filter((result) => result.open);
    const webPort = openPorts.find((result) => WEB_PORTS.has(result.port));
    let httpInfo = null;
    if (webPort) httpInfo = await httpFingerprint(ip, webPort.port);
    const hostname =
      hostnameFrom((mdnsResult.findings.find((item) => item.address === ip) || {}).service) ||
      (await netprobe.reverseLookup(ip, 600));
    const mac = (arpRows.find((row) => row.ip === ip) || {}).mac || '';
    const ssdpForHost = ssdpResult.findings.filter((finding) => finding.address === ip);
    // One read-only description fetch per host. A silent 49152 is normal, so a
    // null identity is not treated as an error.
    let upnp = null;
    const location = ssdpForHost.map((finding) => finding.location).find(Boolean);
    if (location) upnp = await fetchDescription(location);
    const host = {
      ip,
      hostname,
      mac,
      vendor: oui.vendorFor(mac),
      gateway: ip === gateway,
      openPorts: openPorts.map((result) => result.port),
      ports: portResults,
      latencyMs: portResults.find((result) => result.open)
        ? Math.min(...portResults.filter((result) => result.open).map((result) => result.ms))
        : null,
      ssdp: ssdpForHost,
      mdns: mdnsResult.findings.filter((finding) => item2Address(finding, ip)),
      http: httpInfo,
      upnp,
      reachable: openPorts.length > 0 || ip === gateway,
    };
    host.suggestion = classify(host);
    return host;
  });

  const found = hosts
    .filter((host) => isIpv4(host.ip))
    .filter((host) => host.reachable || host.ssdp.length || host.mdns.length)
    .sort((a, b) => netprobe.ipToInt(a.ip) - netprobe.ipToInt(b.ip));

  const byType = {};
  for (const host of found) byType[host.suggestion.type] = (byType[host.suggestion.type] || 0) + 1;

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    subnet: subnet || 'multicast only',
    networks,
    gateway,
    portsScanned: ports,
    deep,
    targeted: requestedHosts.length > 0,
    hosts: found,
    summary: {
      candidates: scanTargets.length,
      responsive: found.length,
      targeted: requestedHosts.length > 0,
      ssdpDevices: ssdpResult.findings.length,
      mdnsRecords: mdnsResult.findings.length,
      arpEntries: arpRows.length,
      byType,
    },
    warnings,
    disclaimer:
      'Every classification is an unverified inference from open ports and banners. Helios does not attempt authentication during discovery.',
  };
}

function item2Address(finding, ip) {
  if (finding.address === ip) return true;
  if (finding.data && typeof finding.data === 'object' && finding.data.target) {
    return String(finding.data.target).toLowerCase().startsWith(ip.replace(/\./g, '-'));
  }
  return false;
}

function guessGateway(address, netmask) {
  const prefix = netprobe.netmaskToPrefix(netmask);
  if (prefix >= 31) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (netprobe.ipToInt(address) & mask) >>> 0;
  return netprobe.intToIp((network + 1) >>> 0);
}

module.exports = {
  discover, classify, ssdpSearch, httpFingerprint, extractTitle, parsePortList,
  parseHostList, parseDescription, fetchDescription,
  guessGateway, isIpv4, WEB_PORTS, DEFAULT_PORTS, ALWAYS_PORTS,
};
