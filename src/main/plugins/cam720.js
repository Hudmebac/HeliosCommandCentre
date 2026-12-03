'use strict';
/**
 * Cam720 / Jooan camera plugin.
 *
 * Cam720 is a Jooan cloud app. The cameras usually also expose a local web,
 * ONVIF and RTSP interface, but the Cam720 account login is not the camera's
 * local password. This adapter uses only the local camera credential; it does
 * not claim or scrape the Cam720 cloud.
 *
 * The snapshot route and RTSP path vary by Jooan model, so the plugin tries the
 * documented common routes and lets the user override the snapshot URL.
 */
const crypto = require('node:crypto');
const net = require('node:net');
const util = require('./util');

const ONVIF_PATH = '/onvif/device_service';
const ONVIF_MEDIA_PATH = '/onvif/media_service';
const ONVIF_PORT = 8899;
const ONVIF_CACHE = new Map();
const ONVIF_CACHE_MS = 10 * 60 * 1000;

const SNAPSHOT_PATHS = [
  '/snapshot.jpg?strm=0',
  '/snapshot.jpg',
  '/cgi-bin/snapshot.cgi',
  '/img/snapshot.cgi?size=2',
  '/tmpfs/auto.jpg',
  '/cgi-bin/snapshot.jpg',
  '/cgi-bin/net_jpeg.cgi?ch=1',
  '/cgi-bin/net_jpeg.cgi?ch=0',
];

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'snapshot', label: 'Fetch snapshot', destructive: false },
  { id: 'open-web', label: 'Open camera web UI', destructive: false, gui: true },
  { id: 'rtsp-url', label: 'Show RTSP URL', destructive: false },
];

const LIMITATIONS = [
  'The Cam720 app account is cloud/P2P only; this adapter needs the camera local username and password.',
  'Local RTSP and snapshot paths vary by Jooan model and may be disabled in firmware.',
  'PTZ, recording and playback are not implemented.',
  'Some app-locked cameras expose no local RTSP or HTTP interface at all.',
];

function deviceEndpoint(device, port, path) {
  const scheme = device.secure ? 'https' : 'http';
  return `${scheme}://${device.host}:${port}${path}`;
}

function authOf(device, ctx) {
  return util.authFor(device, ctx, 'digest') || util.authFor(device, ctx, 'basic') || undefined;
}

function onvifPorts(device) {
  const caps = device.capabilities || {};
  const preferred = Number(caps.onvifPort);
  if (preferred > 0) {
    return [...new Set([preferred, Number(device.port) > 0 ? Number(device.port) : 0].filter(Boolean))].slice(0, 2);
  }
  return [...new Set([ONVIF_PORT, Number(device.port) > 0 ? Number(device.port) : 0].filter(Boolean))];
}

function profilesEnvelope() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  <s:Body>
    <GetProfiles xmlns="http://www.onvif.org/ver10/media/wsdl"/>
  </s:Body>
</s:Envelope>`;
}

function snapshotUriEnvelope(token) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  <s:Body>
    <GetSnapshotUri xmlns="http://www.onvif.org/ver10/media/wsdl">
      <ProfileToken>${String(token || '').replace(/[<>&"']/g, '')}</ProfileToken>
    </GetSnapshotUri>
  </s:Body>
</s:Envelope>`;
}

function tcpCheck(host, port, timeoutMs) {
  return new Promise((resolve) => {
    if (!host) {
      resolve(false);
      return;
    }
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs || 1200);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function onvifEnvelope() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  <s:Body>
    <GetDeviceInformation xmlns="http://www.onvif.org/ver10/device/wsdl"/>
  </s:Body>
</s:Envelope>`;
}

function xmlValue(body, tag) {
  const match = new RegExp(`<[^>]*${tag}[^>]*>([\\s\\S]*?)</[^>]*${tag}>`, 'i').exec(String(body || ''));
  return match ? match[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 160) : '';
}

function titleOf(body) {
  const match = /<title[^>]*>([\s\S]{0,160}?)<\/title>/i.exec(String(body || ''));
  return match ? match[1].replace(/\s+/g, ' ').trim().slice(0, 120) : '';
}

async function onvifRequest(device, ctx, port, path, body, action) {
  return ctx.http.request(deviceEndpoint(device, port, path), {
    method: 'POST',
    headers: {
      'content-type': 'application/soap+xml; charset=utf-8',
      soapaction: `"${action}"`,
    },
    body,
    timeoutMs: 3000,
    allowSelfSigned: true,
    auth: authOf(device, ctx),
  });
}

async function onvifInfo(device, ctx, port) {
  if (device.capabilities && device.capabilities.onvif === false) return null;
  const response = await onvifRequest(
    device,
    ctx,
    port,
    ONVIF_PATH,
    onvifEnvelope(),
    'http://www.onvif.org/ver10/device/wsdl/GetDeviceInformation'
  );
  const body = String(response.body || '');
  if (!response.ok || /ActionNotSupported|NotAuthorized|ter:InvalidArgVal/i.test(body)) {
    return {
      port,
      status: response.status,
      error: response.error || (/ActionNotSupported/i.test(body) ? 'ONVIF does not support GetDeviceInformation' : `ONVIF HTTP ${response.status}`),
    };
  }
  const info = {
    port,
    manufacturer: xmlValue(body, 'Manufacturer'),
    model: xmlValue(body, 'Model'),
    firmware: xmlValue(body, 'FirmwareVersion'),
    serialNumber: xmlValue(body, 'SerialNumber'),
    hardware: xmlValue(body, 'HardwareId'),
  };
  if (!info.manufacturer && !info.model && !info.serialNumber) {
    return { port, status: response.status, error: 'ONVIF answered without device identity' };
  }
  return info;
}

function firstProfileToken(body) {
  const match = /<(?:[A-Za-z0-9]+:)?Profiles\b[^>]*\btoken="([^"]+)"/i.exec(String(body || ''));
  return match ? match[1] : '';
}

function snapshotUriFromXml(body) {
  const match = /<(?:[A-Za-z0-9]+:)?Uri[^>]*>([^<]+)<\/(?:[A-Za-z0-9]+:)?Uri>/i.exec(String(body || ''));
  return match ? match[1].trim() : '';
}

function normaliseSnapshotUri(raw, device) {
  const value = String(raw || '').trim();
  try {
    const parsed = new URL(value);
    if (!parsed.hostname || parsed.hostname === '0.0.0.0' || parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
      parsed.hostname = device.host;
    }
    return parsed.toString();
  } catch {
    return value;
  }
}

async function onvifSnapshotUri(device, ctx) {
  const caps = device.capabilities || {};
  if (caps.onvif === false) return null;
  if (caps.onvifSnapshotUrl) {
    return { url: normaliseSnapshotUri(caps.onvifSnapshotUrl, device), profile: caps.onvifProfile || '', port: caps.onvifPort || 0 };
  }
  const cacheKey = `${device.id || device.host}|${device.host}|${caps.onvifPort || ''}|${device.credentialId || ''}`;
  const cached = ONVIF_CACHE.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.value;

  let token = String(caps.onvifProfile || '').trim();
  for (const port of onvifPorts(device)) {
    if (!token) {
      const profiles = await onvifRequest(
        device,
        ctx,
        port,
        ONVIF_MEDIA_PATH,
        profilesEnvelope(),
        'http://www.onvif.org/ver10/media/wsdl/GetProfiles'
      ).catch(() => null);
      if (!profiles || !profiles.ok) continue;
      token = firstProfileToken(profiles.body);
      if (!token) continue;
    }
    const snapshot = await onvifRequest(
      device,
      ctx,
      port,
      ONVIF_MEDIA_PATH,
      snapshotUriEnvelope(token),
      'http://www.onvif.org/ver10/media/wsdl/GetSnapshotUri'
    ).catch(() => null);
    if (!snapshot || !snapshot.ok) {
      token = '';
      continue;
    }
    const uri = snapshotUriFromXml(snapshot.body);
    if (!uri) {
      token = '';
      continue;
    }
    const value = { url: normaliseSnapshotUri(uri, device), profile: token, port };
    ONVIF_CACHE.set(cacheKey, { value, expires: Date.now() + ONVIF_CACHE_MS });
    return value;
  }
  ONVIF_CACHE.set(cacheKey, { value: null, expires: Date.now() + 2 * 60 * 1000 });
  return null;
}

function looksLikeCam720(text) {
  return /jooan|cam720|qalink|cam720app/i.test(String(text || '')) || /\bJA-[A-Z0-9]/i.test(String(text || ''));
}

async function probe(device, ctx) {
  if (!device.host) {
    return {
      ok: false,
      reachable: false,
      supported: true,
      error: 'Set the camera IP address from Cam720 (camera > Device information).',
      info: {},
      capabilities,
      limitations: LIMITATIONS,
    };
  }
  const base = util.deviceUrl(device, '/');
  const [root, rtsp, ...onvifResults] = await Promise.all([
    ctx.http.request(base, { timeoutMs: 3500, allowSelfSigned: true, auth: authOf(device, ctx) }),
    tcpCheck(device.host, 554, 1200),
    ...onvifPorts(device).map((port) => onvifInfo(device, ctx, port).catch((error) => ({ port, error: error.message }))),
  ]);
  const onvif = onvifResults.find((entry) => entry && !entry.error) || null;
  const onvifErrors = onvifResults.filter((entry) => entry && entry.error);
  const title = titleOf(root.body);
  const server = String((root.headers && root.headers.server) || '');
  const evidence = [title, server, root.body, onvif && onvif.manufacturer, onvif && onvif.model].filter(Boolean).join(' ');
  const identified = Boolean(onvif) || looksLikeCam720(evidence);
  const reachable = Boolean(root.status) || rtsp || Boolean(onvif);
  const rejected = [401, 403].includes(root.status);

  let error = '';
  if (!identified) {
    if (rejected) {
      error = 'The camera rejected the local username/password. Use the camera local or ONVIF account (often admin), not the Cam720 app login. The Cam720 device information/security screen shows the local password on many models.';
    } else if (rtsp) {
      error = 'RTSP is open, but the local web/ONVIF service did not identify this as Jooan. Store the camera local username/password and try again; the snapshot path may need an override.';
    } else if (onvifErrors.some((entry) => /ActionNotSupported/i.test(String(entry.error)))) {
      error = 'The camera answered ONVIF but not GetDeviceInformation. Save the local camera credential and try a snapshot; some Jooan firmware exposes only RTSP.';
    } else {
      error = 'No local Cam720/Jooan service answered. Check the camera IP, keep the PC on the same LAN, and note that some app-locked models expose only cloud P2P, not local RTSP or snapshots.';
    }
  }

  return {
    ok: identified,
    reachable,
    supported: true,
    error: identified ? null : error || root.error || 'Camera did not identify',
    info: {
      manufacturer: (onvif && onvif.manufacturer) || 'Jooan',
      model: (onvif && onvif.model) || '',
      firmware: (onvif && onvif.firmware) || '',
      serialNumber: (onvif && onvif.serialNumber) || '',
      server,
      title,
      rtspPort: rtsp ? 554 : 0,
      onvifPort: onvif ? onvif.port : 0,
      onvifError: onvifErrors.length ? onvifErrors[0].error : '',
      transport: onvif ? 'onvif' : rtsp ? 'rtsp' : root.status ? 'http' : 'none',
    },
    capabilities,
    limitations: LIMITATIONS,
  };
}

async function status(device, ctx) {
  const result = await probe(device, ctx);
  return {
    ok: result.ok,
    reachable: result.reachable,
    latencyMs: result.latencyMs,
    state: {
      online: Boolean(result.reachable),
      model: (result.info && result.info.model) || device.model || '',
      rtsp: Boolean(result.info && result.info.rtspPort),
      onvif: Boolean(result.info && result.info.onvifPort),
    },
    metrics: { online: result.reachable ? 1 : 0 },
    alerts: result.ok ? [] : [{ severity: 'warning', message: result.error || 'Cam720 camera did not answer' }],
    detail: result.info || {},
  };
}

function expandOverride(url, credential) {
  return String(url)
    .replace(/\{username\}/g, encodeURIComponent((credential && credential.username) || ''))
    .replace(/\{password\}/g, encodeURIComponent((credential && credential.password) || ''));
}

function cookieHeader(device, ctx) {
  if (!device.credentialId || !ctx.secrets) return '';
  const credential = util.parseCredential(ctx.secrets.get(device.credentialId));
  if (!credential.username && !credential.password) return '';
  const user = String(credential.username || '').replace(/[;\r\n]/g, '');
  const host = String(device.host || '').replace(/[;\r\n]/g, '');
  const loginHost = device.port && Number(device.port) !== 80 ? `${host}:${device.port}` : host;
  const key = crypto.createHash('md5').update(String(credential.password || '')).digest('hex');
  /* Match the browser login: Jooan sets all of these, not only userid/userkey. */
  return `policy=1; url=${host}; userid=${user}; userkey=${key}; loginflag_${loginHost}=1`;
}

function failureHint(device, ctx) {
  if (!device.credentialId) return ' Store the camera local username and password, not the Cam720 app login.';
  const credential = ctx.secrets ? util.parseCredential(ctx.secrets.get(device.credentialId)) : {};
  if (credential.username && /@/.test(credential.username)) {
    return ' The saved username is an email address. That is the Cam720 account login, not the camera local login; use the local username (usually admin) and the camera local/ONVIF password.';
  }
  return ' The camera rejected the stored local credential. Check the local username and password; if they are correct, the camera may need a snapshot URL override.';
}

function snapshotOptions(device, ctx) {
  const auth = authOf(device, ctx);
  const options = { timeoutMs: 2500, allowSelfSigned: true };
  if (auth) options.auth = auth;
  const cookie = cookieHeader(device, ctx);
  if (cookie) options.headers = { cookie };
  return options;
}

async function snapshotCandidates(device, ctx) {
  const credential = util.authFor(device, ctx, 'basic') || null;
  const explicit = device.capabilities && device.capabilities.snapshotUrl;
  if (explicit) {
    return [{ url: expandOverride(explicit, credential), label: 'configured snapshot URL' }];
  }
  const out = [];
  const onvif = await onvifSnapshotUri(device, ctx).catch(() => null);
  if (onvif) out.push({ url: onvif.url, label: 'ONVIF snapshot URI' });
  if (credential && (credential.username || credential.password)) {
    const user = encodeURIComponent(credential.username || '');
    const pass = encodeURIComponent(credential.password || '');
    out.push(
      { url: util.deviceUrl(device, `/snapshot.jpg?user=${user}&pwd=${pass}&strm=0`), label: '/snapshot.jpg (query login)' },
      { url: util.deviceUrl(device, `/snapshot.jpg?user=${user}&pwd=${pass}`), label: '/snapshot.jpg (query login)' }
    );
  }
  for (const path of SNAPSHOT_PATHS) out.push({ url: util.deviceUrl(device, path), label: path.split('?')[0] });
  return out;
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') {
    if (!device.host) return { ok: false, error: 'Set the camera IP first.' };
    return { ok: true, action: 'open-web', url: util.deviceUrl(device, '/') };
  }
  if (commandId === 'rtsp-url') {
    if (!device.host) return { ok: false, error: 'Set the camera IP first.' };
    const credential = util.authFor(device, ctx, 'basic');
    const user = encodeURIComponent((credential && credential.username) || 'admin');
    const password = credential && credential.password ? encodeURIComponent(credential.password) : 'LOCAL_PASSWORD';
    const port = (device.capabilities && device.capabilities.rtspPort) || 554;
    const path = (device.capabilities && device.capabilities.rtspPath) || '/live/ch00_0';
    const base = `rtsp://${user}:${password}@${device.host}:${port}`;
    return {
      ok: true,
      message: base + path,
      alternatives: [
        base + '/live/ch00_1',
        base + '/user=' + user + '_password=' + password + '_channel=1_stream=0.sdp',
      ],
      note: 'Open this in VLC, Frigate or Home Assistant. The main lens is usually ch00_0 and the second lens ch01_0. Save the local camera password before copying it; Cam720 app login details are not used here.',
    };
  }
  if (commandId === 'snapshot') {
    if (!device.host) return { ok: false, error: 'Set the camera IP first.' };
    const options = snapshotOptions(device, ctx);
    const failures = [];
    for (const candidate of await snapshotCandidates(device, ctx)) {
      const result = await ctx.http.snapshot(candidate.url, options);
      if (result.ok) {
        return {
          ok: true,
          dataUrl: result.dataUrl,
          message: 'Snapshot captured from the Cam720/Jooan camera',
          path: candidate.label,
        };
      }
      failures.push(`${candidate.label}: ${result.error || 'failed'}`);
    }
    return { ok: false, error: `Snapshot failed (${failures.slice(0, 4).join('; ')})${failureHint(device, ctx)}` };
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'cam720',
  name: 'Cam720 / Jooan camera',
  version: '1.0.0',
  description: 'Cam720/Jooan cameras over the local HTTP, ONVIF and RTSP interfaces: health, snapshots and RTSP URLs.',
  deviceTypes: ['cam720', 'camera', 'cctv'],
  capabilities,
  defaultUsername: 'admin',
  credentialHint: 'Cam720 app login is cloud/P2P, not the camera local login. Use the camera username (often admin) and the local/ONVIF password shown in Cam720 under the camera > Device information / Security. The default on many Jooan models is admin / admin123. For a live view, copy the RTSP URL from Control; Helios itself shows a fast snapshot feed and cannot decode RTSP in the camera tile.',
  permissions: ['network.local'],
  probe,
  status,
  command,
  limitations: LIMITATIONS,
};
