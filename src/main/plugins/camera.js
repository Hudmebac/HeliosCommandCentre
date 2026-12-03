'use strict';
/**
 * Camera / CCTV plugin.
 *
 * Reachability, optional ONVIF device information, and snapshot retrieval.
 * Streams are proxied by the main process so credentials never reach the
 * renderer. No PTZ, no recording and no cloud account access is claimed.
 *
 * Some Jooan/Cam720 firmware does not expose a fixed snapshot.jpg. Its ONVIF
 * media service can return the exact snapshot URI, and its web login uses
 * `userid` + `userkey=md5(password)` cookies. Both are handled here.
 */
const crypto = require('node:crypto');
const util = require('./util');
const { captureRtspFrame } = require('../rtsp');

const capabilities = [
  { id: 'snapshot', label: 'Fetch snapshot', destructive: false },
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'open-web', label: 'Open camera web UI', destructive: false, gui: true },
];

const ONVIF_PATH = '/onvif/device_service';
const ONVIF_MEDIA_PATH = '/onvif/media_service';
const ONVIF_PORT = 8899;
const ONVIF_CACHE = new Map();
const ONVIF_CACHE_MS = 10 * 60 * 1000;

const SNAPSHOT_PATHS = [
  '/snapshot.jpg',
  '/cgi-bin/snapshot.cgi',
  '/tmpfs/auto.jpg',
  '/snapshot.cgi',
  '/cgi-bin/snapshot.jpg',
  '/cgi-bin/net_jpeg.cgi?ch=1',
  '/cgi-bin/net_jpeg.cgi?ch=0',
];

function endpoint(device, port, path) {
  const scheme = device.secure ? 'https' : 'http';
  return `${scheme}://${device.host}:${port}${path}`;
}

function onvifPorts(device) {
  const caps = device.capabilities || {};
  const preferred = Number(caps.onvifPort);
  if (preferred > 0) {
    return [...new Set([preferred, Number(device.port) > 0 ? Number(device.port) : 0].filter(Boolean))].slice(0, 2);
  }
  return [...new Set([ONVIF_PORT, Number(device.port) > 0 ? Number(device.port) : 0].filter(Boolean))];
}

function authOf(device, ctx) {
  return util.authFor(device, ctx, 'digest') || util.authFor(device, ctx, 'basic') || undefined;
}

function onvifEnvelope() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  <s:Body>
    <GetDeviceInformation xmlns="http://www.onvif.org/ver10/device/wsdl"/>
  </s:Body>
</s:Envelope>`;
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

function streamUriEnvelope(token) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  <s:Body>
    <GetStreamUri xmlns="http://www.onvif.org/ver10/media/wsdl">
      <StreamSetup>
        <Stream xmlns="http://www.onvif.org/ver10/schema">RTP-Unicast</Stream>
        <Transport xmlns="http://www.onvif.org/ver10/schema"><Protocol>RTSP</Protocol></Transport>
      </StreamSetup>
      <ProfileToken>${String(token || '').replace(/[<>&"']/g, '')}</ProfileToken>
    </GetStreamUri>
  </s:Body>
</s:Envelope>`;
}

function xmlValue(body, tag) {
  const match = new RegExp(`<[^>]*${tag}[^>]*>([\\s\\S]*?)</[^>]*${tag}>`, 'i').exec(String(body || ''));
  return match ? match[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 160) : '';
}

async function onvifRequest(device, ctx, port, path, body, action) {
  return ctx.http.request(endpoint(device, port, path), {
    method: 'POST',
    headers: {
      'content-type': 'application/soap+xml; charset=utf-8',
      soapaction: `"${action}"`,
    },
    body,
    timeoutMs: 3500,
    allowSelfSigned: true,
    auth: authOf(device, ctx),
  });
}

async function onvifInfo(device, ctx) {
  if (device.capabilities && device.capabilities.onvif === false) return null;
  const results = await Promise.all(
    onvifPorts(device).map(async (port) => {
      try {
        const response = await onvifRequest(
          device,
          ctx,
          port,
          ONVIF_PATH,
          onvifEnvelope(),
          'http://www.onvif.org/ver10/device/wsdl/GetDeviceInformation'
        );
        const body = String(response.body || '');
        if (!response.ok || !/GetDeviceInformationResponse/i.test(body)) {
          return { port, error: response.error || `ONVIF HTTP ${response.status}` };
        }
        return {
          port,
          manufacturer: xmlValue(body, 'Manufacturer'),
          model: xmlValue(body, 'Model'),
          firmware: xmlValue(body, 'FirmwareVersion'),
          serial: xmlValue(body, 'SerialNumber'),
          hardware: xmlValue(body, 'HardwareId'),
        };
      } catch (error) {
        return { port, error: error.message };
      }
    })
  );
  return results.find((entry) => entry && !entry.error) || results.find((entry) => entry && entry.error) || null;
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

async function onvifStreamUri(device, ctx) {
  const caps = device.capabilities || {};
  if (caps.onvif === false) return null;
  if (caps.rtspUrl) {
    return { url: normaliseSnapshotUri(caps.rtspUrl, device), profile: caps.onvifProfile || '', port: caps.rtspPort || 0 };
  }
  const cacheKey = `stream|${device.id || device.host}|${device.host}|${caps.onvifPort || ''}|${device.credentialId || ''}`;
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
    const stream = await onvifRequest(
      device,
      ctx,
      port,
      ONVIF_MEDIA_PATH,
      streamUriEnvelope(token),
      'http://www.onvif.org/ver10/media/wsdl/GetStreamUri'
    ).catch(() => null);
    if (!stream || !stream.ok) {
      token = '';
      continue;
    }
    const uri = snapshotUriFromXml(stream.body);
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

async function probe(device, ctx) {
  const base = util.deviceUrl(device, '/');
  const [response, onvif] = await Promise.all([
    ctx.http.request(base, { timeoutMs: 4500, allowSelfSigned: true }),
    onvifInfo(device, ctx).catch(() => null),
  ]);
  const onvifOk = Boolean(onvif && !onvif.error);
  const reachable = Boolean(response.status) || onvifOk;
  return {
    ok: reachable,
    reachable,
    supported: reachable,
    error: reachable ? null : (onvif && onvif.error) || response.error || 'Camera did not answer',
    info: {
      onvif: onvifOk ? onvif : null,
      onvifError: onvif && onvif.error ? onvif.error : '',
      manufacturer: onvifOk ? onvif.manufacturer : '',
      model: onvifOk ? onvif.model : '',
      server: String((response.headers && response.headers.server) || ''),
    },
    capabilities,
    limitations: ['PTZ unsupported', 'Recording and playback unsupported'],
  };
}

function scrubUrl(value) {
  return String(value)
    .replace(/([?&](?:user|username|usr|pwd|pass|password|loginpas|userkey)=)[^&]*/gi, '$1***')
    .replace(/\/\/[^/@\s]+@/, '//***@');
}

function cookieHeader(device, ctx) {
  if (!device.credentialId || !ctx.secrets) return '';
  const cred = util.parseCredential(ctx.secrets.get(device.credentialId));
  if (!cred.username && !cred.password) return '';
  const user = String(cred.username || '').replace(/[;\r\n]/g, '');
  const host = String(device.host || '').replace(/[;\r\n]/g, '');
  const loginHost = device.port && Number(device.port) !== 80 ? `${host}:${device.port}` : host;
  const key = crypto.createHash('md5').update(String(cred.password || '')).digest('hex');
  /* Match the browser login: Jooan sets all of these, not only userid/userkey. */
  return `policy=1; url=${host}; userid=${user}; userkey=${key}; loginflag_${loginHost}=1`;
}

function failureHint(device, ctx) {
  if (!device.credentialId) {
    return ' Open this device’s Credentials dialog and store the camera local username and password. This camera exposes an ONVIF snapshot URI, so no URL override is needed once the credential is stored.';
  }
  const cred = ctx.secrets ? util.parseCredential(ctx.secrets.get(device.credentialId)) : {};
  if (cred.username && /@/.test(cred.username)) {
    return ' The saved username is an email address. That is the Cam720 account login, not the camera local login; use the local username (usually admin) and the camera local/ONVIF password.';
  }
  return ' The camera rejected the stored local credential or every snapshot route. Check the local username and password; if they are correct, install ffmpeg for the ONVIF RTSP fallback or set a snapshot URL override.';
}

function snapshotOptions(device, ctx) {
  const auth = authOf(device, ctx);
  const options = { timeoutMs: 4000, allowSelfSigned: true };
  if (auth) options.auth = auth;
  const cookie = cookieHeader(device, ctx);
  if (cookie) options.headers = { cookie };
  return options;
}

async function rtspSnapshot(device, ctx) {
  const stream = await onvifStreamUri(device, ctx).catch(() => null);
  if (!stream) return { ok: false, error: 'ONVIF did not return an RTSP stream URI' };
  const auth = util.authFor(device, ctx, 'basic');
  if (!auth) return { ok: false, error: 'No local credential is available for RTSP' };
  const capture = typeof ctx.captureRtspFrame === 'function' ? ctx.captureRtspFrame : captureRtspFrame;
  const frame = await capture(stream.url, {
    username: auth.username,
    password: auth.password,
    timeoutMs: 12000,
  }).catch((error) => ({ ok: false, error: error.message }));
  if (!frame || !frame.ok || !frame.dataUrl) {
    return { ok: false, error: (frame && frame.error) || 'RTSP frame failed' };
  }
  return {
    ok: true,
    dataUrl: frame.dataUrl,
    url: scrubUrl(stream.url),
    message: 'Snapshot captured from the ONVIF RTSP stream',
    profile: stream.profile,
  };
}

async function snapshotUrls(device, ctx) {
  if (device.capabilities && device.capabilities.snapshotUrl) {
    return [{ url: String(device.capabilities.snapshotUrl), label: 'configured snapshot URL' }];
  }
  const out = [];
  const onvif = await onvifSnapshotUri(device, ctx).catch(() => null);
  if (onvif) out.push({ url: onvif.url, label: 'ONVIF snapshot URI' });
  for (const path of SNAPSHOT_PATHS) out.push({ url: util.deviceUrl(device, path), label: path });
  return out;
}

async function status(device, ctx) {
  const result = await probe(device, ctx);
  return {
    ok: result.ok,
    reachable: result.reachable,
    state: {
      online: result.reachable,
      model: (result.info && result.info.model) || device.model || '',
      manufacturer: (result.info && result.info.manufacturer) || device.manufacturer || '',
      onvif: Boolean(result.info && result.info.onvif),
    },
    metrics: { online: result.reachable ? 1 : 0 },
    alerts: result.reachable ? [] : [{ severity: 'warning', message: result.error || 'Camera unreachable' }],
    detail: result.info,
  };
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') return { ok: true, action: 'open-web', url: util.deviceUrl(device, '/') };
  if (commandId === 'snapshot') {
    const options = snapshotOptions(device, ctx);
    const failures = [];
    const candidates = await snapshotUrls(device, ctx);
    let triedRtsp = false;
    for (const candidate of candidates) {
      const result = await ctx.http.snapshot(candidate.url, options);
      if (result.ok) {
        return {
          ok: true,
          dataUrl: result.dataUrl,
          url: scrubUrl(candidate.url),
          message: candidate.label === 'ONVIF snapshot URI' ? 'Snapshot captured through ONVIF' : 'Snapshot captured',
        };
      }
      failures.push(`${candidate.label}: ${result.error || 'failed'}`);
      if (device.capabilities && device.capabilities.snapshotUrl) break;
      if (!triedRtsp && candidate.label === 'ONVIF snapshot URI') {
        triedRtsp = true;
        const rtsp = await rtspSnapshot(device, ctx);
        if (rtsp.ok) {
          return {
            ok: true,
            dataUrl: rtsp.dataUrl,
            url: rtsp.url,
            message: rtsp.message,
          };
        }
        failures.push(`RTSP frame: ${rtsp.error}`);
      }
    }
    return { ok: false, error: `Snapshot failed (${failures.join('; ')})${failureHint(device, ctx)}` };
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'camera',
  name: 'Camera / ONVIF',
  version: '1.3.0',
  description: 'Cameras and NVRs: reachability, ONVIF device information, JPEG snapshots and RTSP frame fallback.',
  deviceTypes: ['camera', 'cctv'],
  capabilities,
  defaultUsername: 'admin',
  credentialHint: 'Use the camera local web/ONVIF username and password, often admin. For Cam720/Jooan cameras this is not the Cam720 cloud account login. The camera can use ONVIF port 8899 and a Jooan userid/MD5-password cookie; Helios discovers the snapshot URI automatically. If the HTTP snapshot CGI is broken, Helios captures a frame from the ONVIF RTSP stream when ffmpeg is installed.',
  permissions: ['network.local'],
  probe,
  status,
  command,
};
