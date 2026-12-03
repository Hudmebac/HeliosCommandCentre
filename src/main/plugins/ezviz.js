'use strict';
/**
 * EZVIZ camera plugin.
 *
 * EZVIZ cameras are Hikvision-derived, so many of them answer the ISAPI device
 * service with the camera's verification code as the password (user "admin").
 * That gives real identity (model, serial, firmware) and a real snapshot without
 * touching the EZVIZ cloud account.
 *
 * Some firmware exposes no ISAPI at all (cloud/RTSP only). In that case this
 * plugin reports what it can see (RTSP port, HTTP banner) instead of pretending
 * the camera is offline or controllable.
 */
const net = require('node:net');
const util = require('./util');
const cloud = require('./ezviz-cloud');

const DEVICE_INFO_PATH = '/ISAPI/System/deviceInfo';
const SNAPSHOT_PATHS = ['/ISAPI/Streaming/channels/101/picture', '/ISAPI/Streaming/channels/1/picture'];

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'snapshot', label: 'Fetch snapshot', destructive: false },
  { id: 'open-web', label: 'Open EZVIZ web portal', destructive: false, gui: true },
  { id: 'rtsp-url', label: 'Show RTSP URL', destructive: false },
  { id: 'ptz-up', label: 'PTZ up', destructive: false },
  { id: 'ptz-down', label: 'PTZ down', destructive: false },
  { id: 'ptz-left', label: 'PTZ left', destructive: false },
  { id: 'ptz-right', label: 'PTZ right', destructive: false },
  { id: 'ptz-stop', label: 'PTZ stop', destructive: false },
  { id: 'cloud-devices', label: 'List EZVIZ account cameras', destructive: false },
];

const LIMITATIONS = [
  'ISAPI must be enabled on the camera; cloud-only firmware exposes no local device service.',
  'Local RTSP is often off by default; enable it in the EZVIZ app under Settings > LAN Live View > camera > Local Server Settings.',
  'The camera verification code is the local password; the EZVIZ account password only works in EZVIZ\'s cloud.',
  'Alexa and Google Assistant links are cloud-to-cloud; they do not expose a local control API to Helios.',
  'Cloud mode uses the EZVIZ app account API, which EZVIZ does not document and can change; local mode never needs the account.',
  'No recording or playback: those are ISAPI/cloud features this adapter does not claim.',
];

function tagText(body, tag) {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(String(body || ''));
  return match ? match[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 160) : '';
}

function authOf(device, ctx) {
  return util.authFor(device, ctx, 'digest') || util.authFor(device, ctx, 'basic') || undefined;
}

function usesCloud(device, ctx) {
  const caps = device.capabilities || {};
  if (caps.ezvizCloud === true) return true;
  if (caps.ezvizCloud === false) return false;
  const cred = util.authFor(device, ctx, 'basic');
  return Boolean(cred && /@/.test(String(cred.username || '')));
}

function tcpCheck(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (open) => {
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

async function deviceInfo(device, ctx) {
  const response = await ctx.http.request(util.deviceUrl(device, DEVICE_INFO_PATH), {
    timeoutMs: 4500,
    allowSelfSigned: true,
    auth: authOf(device, ctx),
  });
  if (!response || !response.ok) {
    return { ok: false, status: response ? response.status : 0, error: response ? response.error || `HTTP ${response.status}` : 'no answer' };
  }
  const parsed = {
    manufacturer: tagText(response.body, 'manufacturer') || 'EZVIZ',
    model: tagText(response.body, 'model'),
    firmware: tagText(response.body, 'firmwareVersion'),
    serialNumber: tagText(response.body, 'serialNumber'),
    deviceName: tagText(response.body, 'deviceName'),
    deviceType: tagText(response.body, 'deviceType'),
  };
  if (!/ResponseStatus/i.test(response.body) && !parsed.model && !parsed.serialNumber) {
    return { ok: false, status: response.status, error: 'the host answered but did not return ISAPI device information' };
  }
  return { ok: true, info: parsed, status: response.status };
}

async function probe(device, ctx) {
  if (usesCloud(device, ctx)) {
    return cloud.probe(device, ctx, { capabilities, limitations: LIMITATIONS });
  }
  const base = util.deviceUrl(device, '/');
  const [root, info, rtsp] = await Promise.all([
    ctx.http.request(base, { timeoutMs: 3000, allowSelfSigned: true }),
    deviceInfo(device, ctx).catch((error) => ({ ok: false, error: error.message })),
    tcpCheck(device.host, 554, 1200),
  ]);
  const banner = `${(root.headers && root.headers.server) || ''} ${root.body || ''}`;
  const ezvizBanner = /ezviz|hikvision|isapi/i.test(banner);
  const identified = Boolean(info.ok) || ezvizBanner;
  const reachable = identified || Boolean(root.status) || rtsp;
  if (!identified) {
    const cred = authOf(device, ctx);
    const rejected = [401, 403].includes(root.status) || [401, 403].includes(info.status);
    let error = root.error || 'no EZVIZ device service answered';
    if (rejected && cred && /@/.test(String(cred.username || ''))) {
      error = 'That username looks like your EZVIZ account email. The camera\'s local API needs username "admin" and the camera verification code from the EZVIZ app (camera > Settings > Device Verification Code), not your EZVIZ account password. If live view is off, enable Settings > LAN Live View > Local Server Settings > RTSP in the app.';
    } else if (rejected && cred) {
      error = `The camera rejected the stored credential (HTTP ${root.status || info.status}). For EZVIZ, the password is the camera verification code, not the EZVIZ account password. If live view is off, enable Settings > LAN Live View > Local Server Settings > RTSP.`;
    } else if (rejected) {
      error = 'This EZVIZ camera requires its verification code. Store username "admin" and the code from the EZVIZ app (camera > Settings > Device Verification Code); the EZVIZ account username/password will not work here. If live view is off, enable Settings > LAN Live View > Local Server Settings > RTSP.';
    } else if (rtsp) {
      error = 'RTSP is open but no EZVIZ/ISAPI banner answered. Store the camera verification code as the password to read identity; Alexa and Google Assistant links are cloud-only and do not expose a local API.';
    } else {
      error = `${error}. No local RTSP was detected. In the EZVIZ app enable Settings > LAN Live View > camera > Local Server Settings > RTSP, then store the verification code. Alexa and Google Assistant links are cloud-only.`;
    }
    return {
      ok: false,
      reachable,
      supported: true,
      error,
      info: { rtspPort: rtsp, isapiStatus: info.status || 0 },
      capabilities,
      limitations: LIMITATIONS,
    };
  }
  return {
    ok: true,
    reachable: true,
    supported: true,
    info: Object.assign({ rtspPort: rtsp, isapi: Boolean(info.ok), transport: info.ok ? 'isapi' : 'http-banner' }, info.info || {}),
    capabilities,
    limitations: LIMITATIONS,
  };
}

async function status(device, ctx) {
  if (usesCloud(device, ctx)) return cloud.status(device, ctx);
  const result = await probe(device, ctx);
  return {
    ok: result.ok,
    reachable: result.reachable,
    state: {
      online: Boolean(result.reachable),
      model: (result.info && result.info.model) || device.model || '',
      isapi: Boolean(result.info && result.info.isapi),
    },
    metrics: { online: result.reachable ? 1 : 0 },
    alerts: result.ok ? [] : [{ severity: 'warning', message: result.error || 'EZVIZ camera did not answer' }],
    detail: result.info || {},
  };
}

function rtspUrl(device, ctx) {
  const cred = util.authFor(device, ctx, 'basic');
  const user = encodeURIComponent((cred && cred.username) || 'admin');
  const pass = encodeURIComponent((cred && cred.password) || 'VERIFICATION_CODE');
  return `rtsp://${user}:${pass}@${device.host}:554/H264?channel=1&subtype=0`;
}

async function command(device, ctx, commandId) {
  if (usesCloud(device, ctx)) return cloud.command(device, ctx, commandId);
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') return { ok: true, action: 'open-web', url: 'https://www.ezviz.com/' };
  if (commandId === 'rtsp-url') {
    return {
      ok: true,
      message: rtspUrl(device, ctx),
      note: 'Paste this into VLC, Frigate or Home Assistant. If it fails, enable Settings > LAN Live View > Local Server Settings > RTSP in the EZVIZ app and use the verification code, not the account password.',
    };
  }
  if (commandId === 'snapshot') {
    const auth = authOf(device, ctx);
    let lastError = 'snapshot failed';
    for (const path of SNAPSHOT_PATHS) {
      const result = await ctx.http.snapshot(util.deviceUrl(device, path), {
        timeoutMs: 8000,
        allowSelfSigned: true,
        auth,
      });
      if (result.ok) return { ok: true, dataUrl: result.dataUrl, message: 'Snapshot captured via ISAPI' };
      lastError = result.error || lastError;
    }
    const hint = /401|403/i.test(String(lastError))
      ? ' The camera rejected the credential: use the verification code, not the account password, and enable Local Server Settings > RTSP/ISAPI in the EZVIZ app if it is off.'
      : ' ISAPI snapshots need the verification code stored as the camera password and the local server enabled in the EZVIZ app.';
    return { ok: false, error: `${lastError}.${hint}` };
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'ezviz',
  name: 'EZVIZ camera',
  version: '1.2.0',
  description: 'EZVIZ cameras over local ISAPI/RTSP or the EZVIZ account cloud: identity, health, snapshots, PTZ and camera listing.',
  deviceTypes: ['camera', 'cctv'],
  capabilities,
  defaultUsername: 'admin',
  credentialHint: 'EZVIZ local credentials are username "admin" and the camera verification code, not your EZVIZ account email and password. In the EZVIZ app open the camera, then Settings > Device Verification Code (it is also on the label near the QR code). For live view, enable Settings > LAN Live View > Start Scanning > camera > gear > Local Server Settings > RTSP. To control cameras through the account cloud instead, use Import EZVIZ account on the Devices page. Alexa and Google Assistant links are cloud-only and do not give Helios a local API.',
  permissions: ['network.local', 'network.internet'],
  probe,
  status,
  command,
  limitations: LIMITATIONS,
};
