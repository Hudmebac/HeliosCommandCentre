'use strict';
/**
 * EZVIZ account-cloud client.
 *
 * This is the API the EZVIZ mobile app uses, not the local camera API. It is
 * opt-in: the plugin only reaches it when the stored username looks like the
 * EZVIZ account email, or when the device is explicitly marked as cloud.
 *
 * EZVIZ has no public documentation for this endpoint family and can change it.
 * Sessions are kept in memory only; the account password stays in the encrypted
 * credential vault and is never logged or returned.
 */
const crypto = require('node:crypto');
const util = require('./util');

const USER_AGENT = 'EZVIZ/4.9.2 (iPhone; iOS 14.3; Scale/3.00)';
const LOGIN_PATH = '/v3/users/login/v5';
const PAGELIST_PATH =
  '/v3/userdevices/v1/resources/pagelist?filter=CONNECTION%2CSWITCH%2CSTATUS%2CNODISTURB%2CP2P%2CFEATURE%2CDETECTOR&groupId=-1&limit=30&offset=0';
const FALLBACK_DOMAINS = ['apiieu.ezvizlife.com', 'api.ezvizlife.com', 'apiius.ezvizlife.com'];
const SESSION_TTL_MS = 30 * 60 * 1000;
const sessions = new Map();

function md5(value) {
  return crypto.createHash('md5').update(String(value), 'utf8').digest('hex');
}

function normaliseBase(value) {
  const text = String(value || '').trim();
  if (!text) return 'https://apiieu.ezvizlife.com';
  if (/^https?:\/\//i.test(text)) return text.replace(/\/+$/, '');
  return `https://${text.replace(/\/+$/, '')}`;
}

function baseFor(device) {
  const caps = (device && device.capabilities) || {};
  return normaliseBase(caps.ezvizApiBase || caps.ezvizRegion || 'apiieu.ezvizlife.com');
}

function credentialFor(device, ctx, options) {
  if (options && options.username) {
    return { username: String(options.username), password: String(options.password || '') };
  }
  return util.authFor(device, ctx, 'basic');
}

function entries(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value).filter((entry) => entry && typeof entry === 'object');
  return [];
}

function bySerial(value) {
  const map = {};
  for (const entry of entries(value)) {
    const serial = String(entry.deviceSerial || entry.serial || '');
    if (serial) map[serial] = entry;
  }
  return map;
}

function asNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isOnline(raw) {
  return raw === true || raw === 1 || raw === '1' || String(raw).toLowerCase() === 'online';
}

function normaliseDevices(payload) {
  const json = payload || {};
  const infos = entries(json.deviceInfos || json.devices || json.deviceInfo);
  const connections = bySerial(json.CONNECTION || json.connectionInfos || json.connectionInfo);
  const statuses = bySerial(json.STATUS || json.statusInfos || json.statusInfo);
  const switches = bySerial(json.SWITCH || json.switchInfos || json.switchInfo);
  return infos.map((info) => {
    const serial = String(info.deviceSerial || info.serial || '');
    const connection = connections[serial] || {};
    const state = statuses[serial] || {};
    const switchState = switches[serial] || {};
    const category = String(info.deviceCategory || info.category || '');
    const type = String(info.deviceType || info.type || '');
    const name = String(info.deviceName || info.name || serial || 'EZVIZ camera');
    const rawStatus = connection.status !== undefined ? connection.status : info.status !== undefined ? info.status : state.status;
    return {
      serial,
      name,
      category,
      type,
      model: String(info.model || info.productModel || type || ''),
      firmware: String(info.version || info.firmwareVersion || ''),
      online: isOnline(rawStatus),
      status: rawStatus === undefined ? null : rawStatus,
      localIp: String(connection.localIp || info.localIp || info.localIP || ''),
      wanIp: String(connection.wanIp || info.wanIp || ''),
      rtspPort: asNumber(connection.localRtspPort || info.localRtspPort || info.rtspPort, 0),
      channel: asNumber(info.channelNumber || info.channelNo || connection.channelNumber, 1),
      camera: /camera|ipc|doorbell|videogo/i.test(`${category} ${type} ${name}`) || /^C[0-9A-Z]/i.test(serial),
      switches: switchState,
      raw: info,
    };
  });
}

function deviceSummary(devices) {
  return devices.map((device) => `${device.name} (${device.serial || 'no serial'})`).join(', ');
}

function firstImageUrl(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    for (const part of value.split(';')) {
      const text = part.trim();
      if (/^https?:\/\//i.test(text)) return text;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstImageUrl(item);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const key of ['picUrl', 'picURL', 'imageUrl', 'imageURL', 'captureUrl', 'captureURL', 'pic', 'pics', 'image', 'url']) {
      const found = firstImageUrl(value[key]);
      if (found) return found;
    }
    for (const item of Object.values(value)) {
      const found = firstImageUrl(item);
      if (found) return found;
    }
  }
  return null;
}

async function login(device, ctx, options) {
  const opt = options || {};
  const cred = credentialFor(device, ctx, opt);
  if (!cred || !cred.username || !cred.password) {
    return { ok: false, error: 'EZVIZ account email and password are required for cloud mode.' };
  }
  const firstBase = baseFor(device);
  const customBase = Boolean(device && device.capabilities && device.capabilities.ezvizApiBase);
  const key = `${cred.username}|${firstBase}`;
  const cached = sessions.get(key);
  if (!opt.mfaCode && cached && cached.expires > Date.now()) return { ok: true, session: cached };

  const bases = customBase
    ? [firstBase]
    : [firstBase].concat(FALLBACK_DOMAINS.map(normaliseBase).filter((base) => base !== firstBase));
  let lastError = 'EZVIZ cloud did not answer.';

  for (const base of bases) {
    const form = new URLSearchParams({
      account: cred.username,
      password: md5(cred.password),
      featureCode: md5(cred.username),
      cuName: 'SGFzc2lv',
      msgType: '0',
      bizType: '',
    });
    if (opt.mfaCode) {
      form.set('msgType', '3');
      form.set('bizType', 'TERMINAL_BIND');
      form.set('smsCode', String(opt.mfaCode));
    }
    const response = await ctx.http.request(`${base}${LOGIN_PATH}`, {
      method: 'POST',
      timeoutMs: 9000,
      headers: {
        clienttype: '1',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT,
      },
      body: form.toString(),
    });
    const json = response.json || {};
    const code = asNumber(json.meta && json.meta.code, 0);
    if (code === 200 && json.loginSession && json.loginSession.sessionId) {
      const advertised = json.loginArea && json.loginArea.apiDomain;
      const finalBase = customBase ? base : normaliseBase(advertised || base);
      const session = {
        key,
        base: finalBase,
        sessionId: String(json.loginSession.sessionId),
        refreshSessionId: String(json.loginSession.rfSessionId || ''),
        username: String((json.loginUser && json.loginUser.username) || cred.username),
        expires: Date.now() + SESSION_TTL_MS,
      };
      sessions.set(key, session);
      return { ok: true, session };
    }
    if (code === 6002 || code === 1011 || code === 1012) {
      return {
        ok: false,
        mfa: true,
        error:
          code === 6002
            ? 'EZVIZ sent a verification code for this account. Enter the code once to finish the account login.'
            : 'The EZVIZ verification code was rejected or has expired.',
      };
    }
    if ([1013, 1014, 1226].includes(code)) {
      return { ok: false, error: 'EZVIZ rejected the account email or password. Use the EZVIZ app account password, not a camera verification code.' };
    }
    if (code) {
      const message = String((json.meta && json.meta.msg) || `EZVIZ login failed (${code})`);
      return { ok: false, error: message };
    }
    lastError = response.error || `HTTP ${response.status} from ${base}`;
  }
  return { ok: false, error: `EZVIZ cloud login failed: ${lastError}` };
}

async function call(device, ctx, method, path, form, options) {
  const opt = options || {};
  let auth = await login(device, ctx, opt);
  if (!auth.ok) return auth;

  const send = async (session) => {
    const headers = {
      clienttype: '1',
      'user-agent': USER_AGENT,
      sessionid: session.sessionId,
    };
    let body;
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form).toString();
    }
    return ctx.http.request(`${session.base}${path}`, { method, headers, body, timeoutMs: 9000 });
  };

  let response = await send(auth.session);
  let json = response.json || {};
  let code = asNumber(json.meta && json.meta.code, 0);
  if (response.status === 401 || code === 401) {
    sessions.delete(auth.session.key);
    auth = await login(device, ctx, opt);
    if (!auth.ok) return auth;
    response = await send(auth.session);
    json = response.json || {};
    code = asNumber(json.meta && json.meta.code, 0);
  }
  if (!response.ok) return { ok: false, error: response.error || `HTTP ${response.status}`, response };
  if (code && code !== 200) {
    return { ok: false, error: String((json.meta && json.meta.msg) || `EZVIZ error ${code}`), response, json };
  }
  return { ok: true, response, json };
}

async function list(device, ctx, options) {
  const result = await call(device, ctx, 'GET', PAGELIST_PATH, null, options);
  if (!result.ok) return result;
  const devices = normaliseDevices(result.json);
  return { ok: true, devices, raw: result.json };
}

function find(device, devices) {
  const serial = String((device.capabilities && device.capabilities.ezvizSerial) || '').trim();
  if (serial) {
    const exact = devices.find((entry) => entry.serial === serial);
    if (exact) return exact;
    return { error: `EZVIZ serial ${serial} is not in this account. Account cameras: ${deviceSummary(devices) || 'none'}.` };
  }
  const cameras = devices.filter((entry) => entry.camera);
  if (cameras.length === 1) return cameras[0];
  const named = cameras.find((entry) => entry.name.toLowerCase() === String(device.name || '').toLowerCase());
  if (named) return named;
  return {
    error: `No EZVIZ serial is set for ${device.name}. Account cameras: ${deviceSummary(cameras) || 'none'}. Set capabilities.ezvizSerial on the device.`,
  };
}

async function probe(device, ctx, manifest) {
  const result = await list(device, ctx);
  if (!result.ok) {
    return {
      ok: false,
      reachable: false,
      supported: true,
      error: result.error,
      mfa: Boolean(result.mfa),
      capabilities: manifest.capabilities,
      limitations: manifest.limitations,
    };
  }
  if (!result.devices.length) {
    return {
      ok: false,
      reachable: true,
      supported: true,
      error: 'The EZVIZ account is signed in but has no cameras.',
      capabilities: manifest.capabilities,
      limitations: manifest.limitations,
    };
  }
  const found = find(device, result.devices);
  if (found.error) {
    return {
      ok: false,
      reachable: true,
      supported: true,
      error: found.error,
      info: { cameras: result.devices.map((entry) => ({ serial: entry.serial, name: entry.name, online: entry.online })) },
      capabilities: manifest.capabilities,
      limitations: manifest.limitations,
    };
  }
  return {
    ok: true,
    reachable: true,
    supported: true,
    info: {
      serial: found.serial,
      name: found.name,
      model: found.model,
      firmware: found.firmware,
      online: found.online,
      localIp: found.localIp,
      rtspPort: found.rtspPort,
      transport: 'ezviz-cloud',
    },
    capabilities: manifest.capabilities,
    limitations: manifest.limitations,
  };
}

async function status(device, ctx) {
  const result = await list(device, ctx);
  if (!result.ok) {
    return {
      ok: false,
      reachable: false,
      error: result.error,
      alerts: [{ severity: 'warning', message: result.error }],
    };
  }
  const found = find(device, result.devices);
  if (found.error) {
    return {
      ok: false,
      reachable: true,
      error: found.error,
      alerts: [{ severity: 'warning', message: found.error }],
    };
  }
  return {
    ok: true,
    reachable: true,
    state: {
      online: found.online,
      model: found.model,
      serial: found.serial,
      localIp: found.localIp,
      cloud: true,
      privacy: found.switches && (found.switches.privacy === true || found.switches.privacy === 1),
      sleep: found.switches && (found.switches.sleep === true || found.switches.sleep === 1),
    },
    metrics: { online: found.online ? 1 : 0 },
    alerts: found.online ? [] : [{ severity: 'warning', message: 'The camera is offline in the EZVIZ account.' }],
    detail: { serial: found.serial, transport: 'ezviz-cloud' },
  };
}

async function ptz(device, ctx, command, action) {
  const result = await list(device, ctx);
  if (!result.ok) return result;
  const found = find(device, result.devices);
  if (found.error) return { ok: false, error: found.error };
  const serial = found.serial;
  if (!serial) return { ok: false, error: 'The EZVIZ camera has no serial number.' };
  const sent = await call(device, ctx, 'PUT', `/v3/devices/${encodeURIComponent(serial)}/ptzControl`, {
    command,
    action,
    channelNo: 1,
    speed: 5,
    uuid: crypto.randomUUID(),
    serial,
  });
  if (!sent.ok) return sent;
  return {
    ok: true,
    message: `PTZ ${command.toLowerCase()} ${action.toLowerCase()} sent to ${found.name}`,
  };
}

async function snapshot(device, ctx) {
  const result = await list(device, ctx);
  if (!result.ok) return result;
  const found = find(device, result.devices);
  if (found.error) return { ok: false, error: found.error };
  const serial = found.serial;
  if (!serial) return { ok: false, error: 'The EZVIZ camera has no serial number.' };
  const channel = Math.max(1, Number(found.channel) || 1);
  const captured = await call(device, ctx, 'PUT', `/v3/devconfig/v1/${encodeURIComponent(serial)}/${channel}/capture`, null);
  if (!captured.ok) return { ok: false, error: captured.error || 'EZVIZ cloud capture failed' };
  const url = firstImageUrl(captured.json);
  if (!url) return { ok: false, error: 'EZVIZ cloud capture did not return an image URL.' };
  const auth = await login(device, ctx);
  const headers = auth.ok ? { clienttype: '1', 'user-agent': USER_AGENT, sessionid: auth.session.sessionId } : {};
  const image = await ctx.http.snapshot(url, { timeoutMs: 12000, allowSelfSigned: true, headers });
  if (image.ok) {
    return { ok: true, dataUrl: image.dataUrl, message: 'Snapshot captured via EZVIZ cloud', url };
  }
  const raw = await ctx.http.request(url, { timeoutMs: 12000, allowSelfSigned: true, headers, binary: true });
  if (raw.ok) {
    const buffer = Buffer.from(raw.body || '', 'latin1');
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
      return {
        ok: true,
        dataUrl: `data:image/jpeg;base64,${buffer.toString('base64')}`,
        message: 'Snapshot captured via EZVIZ cloud',
        url,
      };
    }
    if (/hikencodepicture/i.test(buffer.slice(0, 80).toString('latin1'))) {
      return { ok: false, error: 'EZVIZ returned an encrypted snapshot; cloud decryption needs the camera encryption key.' };
    }
  }
  return { ok: false, error: image.error || raw.error || 'EZVIZ snapshot download failed' };
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') return { ok: true, action: 'open-web', url: 'https://www.ezviz.com/' };
  if (commandId === 'cloud-devices') {
    const result = await list(device, ctx);
    if (!result.ok) return result;
    return {
      ok: true,
      message: result.devices.map((entry) => `${entry.name} (${entry.serial}) ${entry.online ? 'online' : 'offline'}`).join('\n') || 'No EZVIZ cameras in this account.',
      devices: result.devices,
    };
  }
  const directions = { 'ptz-up': 'UP', 'ptz-down': 'DOWN', 'ptz-left': 'LEFT', 'ptz-right': 'RIGHT' };
  if (directions[commandId]) return ptz(device, ctx, directions[commandId], 'START');
  if (commandId === 'ptz-stop') return ptz(device, ctx, 'STOP', 'STOP');
  if (commandId === 'rtsp-url') {
    return {
      ok: false,
      error: 'EZVIZ cloud login does not expose the local RTSP password. Use the camera verification code for local RTSP, or enable the local server in the EZVIZ app.',
    };
  }
  if (commandId === 'snapshot') return snapshot(device, ctx);
  return { ok: false, error: `unsupported EZVIZ cloud command: ${commandId}` };
}

module.exports = {
  login,
  list,
  find,
  probe,
  status,
  ptz,
  snapshot,
  command,
  normaliseDevices,
  baseFor,
  _resetSessions: () => sessions.clear(),
};
