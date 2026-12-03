'use strict';
/**
 * TP-Link Kasa / Tapo smart plug and bulb plugin.
 *
 * Kasa devices speak a small JSON protocol on TCP 9999. The payload is
 * AES-128-CBC encrypted with the well-known Kasa key and then obfuscated with a
 * rolling XOR, so no account, cloud token or credential is needed.
 *
 * Tapo devices (and newer Kasa firmware) answer HTTP instead. Their local API is
 * protected by KLAP: a two-step handshake derives a session key from the TP-Link
 * account email/password, then every request is AES-128-CBC encrypted with a
 * sequence-number IV and prefixed with a SHA-256 signature. That is implemented
 * here, so a Tapo plug can genuinely be switched once the account credential is
 * stored (username = account email, password = account password).
 *
 * The credential is never sent anywhere: KLAP proves knowledge of it with a
 * SHA-256 challenge derived from the handshake seeds.
 */
const net = require('node:net');
const crypto = require('node:crypto');
const util = require('./util');

const KASA_PORT = 9999;
const AES_KEY = Buffer.from([
  0xc4, 0xe7, 0x59, 0x2e, 0x3a, 0x6f, 0xa4, 0x30,
  0x22, 0x9c, 0x4e, 0x2a, 0xb2, 0x47, 0x6f, 0x6c,
]);
const IV = Buffer.alloc(16, 0);
const XOR_KEY = 171;
const KLAP_SESSION_MS = 10 * 60 * 1000;

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'power-on', label: 'Switch on', destructive: false },
  { id: 'power-off', label: 'Switch off', destructive: false },
  {
    id: 'set-brightness',
    label: 'Set brightness',
    destructive: false,
    args: [{ key: 'level', label: 'Brightness 1-100', type: 'number', required: true }],
  },
];

const LIMITATIONS = [
  'Kasa plugs and bulbs use the local TCP protocol and need no credential.',
  'Tapo plugs and bulbs need the TP-Link account email and password for the KLAP handshake; Helios never sends them to the cloud.',
  'Tapo cameras use a different local API and are not controlled by this adapter.',
  'One local session at a time; the phone app can hold the device connection open.',
  'No cloud, no scheduling and no firmware operations.',
];

function encode(payload) {
  const cipher = crypto.createCipheriv('aes-128-cbc', AES_KEY, IV);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()]);
  const frame = Buffer.alloc(encrypted.length + 4);
  frame.writeUInt32BE(encrypted.length, 0);
  let key = XOR_KEY;
  for (let index = 0; index < encrypted.length; index += 1) {
    frame[index + 4] = encrypted[index] ^ key;
    key = frame[index + 4];
  }
  return frame;
}

function decode(frame) {
  // Very old firmware answers with plain JSON and no encryption.
  if (frame[0] === 0x7b) return JSON.parse(frame.toString('utf8').replace(/\0+$/, ''));
  const plain = Buffer.alloc(frame.length);
  let key = XOR_KEY;
  for (let index = 0; index < frame.length; index += 1) {
    plain[index] = frame[index] ^ key;
    key = frame[index];
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', AES_KEY, IV);
  const text = Buffer.concat([decipher.update(plain), decipher.final()]).toString('utf8').replace(/\0+$/, '');
  try {
    return JSON.parse(text);
  } catch {
    // Protocol v1 is XOR-only: no AES layer and no padding.
    return JSON.parse(plain.toString('utf8'));
  }
}

function exchange(device, payload, timeoutMs) {
  const host = device.host;
  const port = Number(device.port) || KASA_PORT;
  return new Promise((resolve) => {
    let settled = false;
    let buffer = Buffer.alloc(0);
    const socket = net.connect({ host, port });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: `TP-Link device did not answer on ${host}:${port}` }),
      timeoutMs || 4000
    );
    socket.on('connect', () => socket.write(encode(payload)));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0);
      if (buffer.length < length + 4) return;
      try {
        finish({ ok: true, json: decode(buffer.slice(4, 4 + length)) });
      } catch {
        finish({ ok: false, error: 'the TP-Link reply could not be decoded (wrong protocol or a Tapo device)' });
      }
    });
    socket.on('error', (error) => {
      const hint =
        error.code === 'ECONNREFUSED'
          ? 'nothing is listening on port 9999 (Kasa protocol); this may be a Tapo device on HTTP'
          : error.message;
      finish({ ok: false, error: hint, refused: error.code === 'ECONNREFUSED' });
    });
    // A web server closes the socket when it sees the binary Kasa greeting; do
    // not wait for the full timeout before trying the HTTP path.
    socket.on('close', () => finish({ ok: false, error: 'the TP-Link socket closed before a Kasa reply' }));
  });
}

function sysinfoOf(json) {
  return (json && json.system && json.system.get_sysinfo) || null;
}

/* ------------------------------------------------------------------ KLAP -- */

function sha256(...parts) {
  const hash = crypto.createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function sha1(value) {
  return crypto.createHash('sha1').update(value).digest();
}

function md5(value) {
  return crypto.createHash('md5').update(value).digest();
}

/**
 * Auth hashes accepted by TP-Link firmware. Tapo accounts use
 * sha256(sha1(email) + sha1(password)); older Kasa accounts use the md5 pair.
 * Both are tried against the handshake challenge, so either account works.
 */
function authHashes(username, password) {
  const user = Buffer.from(String(username || ''), 'utf8');
  const pass = Buffer.from(String(password || ''), 'utf8');
  return [sha256(sha1(user), sha1(pass)), md5(Buffer.concat([md5(user), md5(pass)]))];
}

/** KLAP cipher: AES-128-CBC, IV = derived prefix + big-endian sequence. */
function klapCipher(localSeed, remoteSeed, authHash) {
  const combined = Buffer.concat([localSeed, remoteSeed, authHash]);
  const key = sha256(Buffer.from('lsk', 'utf8'), combined).subarray(0, 16);
  const ivHash = sha256(Buffer.from('iv', 'utf8'), combined);
  const ivBase = ivHash.subarray(0, 12);
  const sig = sha256(Buffer.from('ldk', 'utf8'), combined).subarray(0, 28);
  let seq = ivHash.readInt32BE(12);

  function ivFor(value) {
    const iv = Buffer.alloc(16);
    ivBase.copy(iv, 0);
    iv.writeUInt32BE(value >>> 0, 12);
    return iv;
  }

  function seqBytes(value) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value >>> 0, 0);
    return bytes;
  }

  function encrypt(text) {
    seq = (seq + 1) | 0;
    const cipher = crypto.createCipheriv('aes-128-cbc', key, ivFor(seq));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(text, 'utf8')), cipher.final()]);
    const signature = sha256(sig, seqBytes(seq), ciphertext);
    return { seq, payload: Buffer.concat([signature, ciphertext]) };
  }

  function decrypt(value, buffer) {
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, ivFor(value));
    return Buffer.concat([decipher.update(buffer.subarray(32)), decipher.final()]).toString('utf8');
  }

  return { encrypt, decrypt, key, ivBase, sig, seq: () => seq };
}

/** Where the KLAP app endpoints live for this device. */
function klapBase(device) {
  let base = String(device.baseUrl || '').replace(/\/+$/, '');
  if (!base) {
    const port = Number(device.port);
    const scheme = port === 443 || port === 8443 ? 'https' : 'http';
    const suffix = port && port !== KASA_PORT && port !== 443 && port !== 80 ? `:${port}` : '';
    base = `${scheme}://${device.host}${suffix}`;
  }
  return /\/app$/i.test(base) ? base : `${base}/app`;
}

const klapSessions = new Map();

function sessionKey(device) {
  return `${device.host}|${device.baseUrl || ''}|${device.credentialId || ''}`;
}

function binaryBody(response) {
  return Buffer.from(String((response && response.body) || ''), 'latin1');
}

async function klapLogin(device, ctx) {
  const auth = util.authFor(device, ctx, 'basic');
  if (!auth || (!auth.username && !auth.password)) {
    return { ok: false, error: 'Tapo control needs the TP-Link account email and password' };
  }
  const base = klapBase(device);
  const localSeed = crypto.randomBytes(16);
  const headers = { 'content-type': 'application/octet-stream' };
  const first = await ctx.http.request(`${base}/handshake1`, {
    method: 'POST',
    body: localSeed,
    headers,
    binary: true,
    timeoutMs: 5000,
    allowSelfSigned: true,
  });
  if (!first.ok) {
    return { ok: false, error: `Tapo handshake failed (HTTP ${first.status || 0})` };
  }
  const reply = binaryBody(first);
  if (reply.length < 48) return { ok: false, error: 'Tapo handshake reply was too short' };
  const remoteSeed = reply.subarray(0, 16);
  const serverHash = reply.subarray(16, 48);
  const authHash = authHashes(auth.username, auth.password).find((candidate) => {
    const expected = sha256(localSeed, remoteSeed, candidate);
    return expected.length === serverHash.length && crypto.timingSafeEqual(expected, serverHash);
  });
  if (!authHash) {
    return { ok: false, error: 'the TP-Link account email or password was rejected by the device' };
  }
  const setCookie = first.headers && first.headers['set-cookie'];
  const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie || '').split(';')[0];
  if (!cookie) return { ok: false, error: 'Tapo handshake did not return a session cookie' };

  const second = await ctx.http.request(`${base}/handshake2`, {
    method: 'POST',
    body: sha256(remoteSeed, localSeed, authHash),
    headers: Object.assign({}, headers, { cookie }),
    binary: true,
    timeoutMs: 5000,
    allowSelfSigned: true,
  });
  if (!second.ok) return { ok: false, error: `Tapo handshake2 failed (HTTP ${second.status || 0})` };

  return {
    ok: true,
    base,
    cookie,
    cipher: klapCipher(localSeed, remoteSeed, authHash),
    expires: Date.now() + KLAP_SESSION_MS,
  };
}

async function klapSession(device, ctx, force) {
  const key = sessionKey(device);
  const cached = klapSessions.get(key);
  if (!force && cached && cached.expires > Date.now()) return cached;
  const login = await klapLogin(device, ctx);
  if (!login.ok) {
    klapSessions.delete(key);
    return login;
  }
  if (klapSessions.size >= 16) klapSessions.delete(klapSessions.keys().next().value);
  klapSessions.set(key, login);
  return login;
}

/**
 * Call one Tapo local API method. `method` is the Tapo name (for example
 * get_device_info or set_device_info) and `params` its parameters object.
 */
async function klapCall(device, ctx, method, params) {
  let session = await klapSession(device, ctx, false);
  if (!session.ok) return session;
  const text = JSON.stringify({ method, params: params || {} });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { seq, payload } = session.cipher.encrypt(text);
    const response = await ctx.http.request(`${session.base}/request?seq=${seq}`, {
      method: 'POST',
      body: payload,
      headers: { 'content-type': 'application/octet-stream', cookie: session.cookie },
      binary: true,
      timeoutMs: 6000,
      allowSelfSigned: true,
    });
    if (response.status === 403 && attempt === 0) {
      // The device dropped the session; log in once more and replay.
      session = await klapSession(device, ctx, true);
      if (!session.ok) return session;
      continue;
    }
    if (!response.ok) return { ok: false, error: `Tapo refused ${method} (HTTP ${response.status || 0})` };
    let json;
    try {
      json = JSON.parse(session.cipher.decrypt(seq, binaryBody(response)));
    } catch {
      return { ok: false, error: 'the Tapo reply could not be decrypted' };
    }
    if (json && json.error_code) {
      return { ok: false, error: `the Tapo device returned error ${json.error_code}` };
    }
    return { ok: true, result: (json && json.result) || {}, json };
  }
  return { ok: false, error: 'the Tapo session could not be re-established' };
}

/* -------------------------------------------------------------- detection -- */

/* Tapo hardware answers HTTP with a TP-Link banner but no Kasa socket. */
async function tapoFingerprint(device, ctx) {
  const port = Number(device.port);
  const suffix = port && port !== 80 && port !== 443 && port !== KASA_PORT ? `:${port}` : '';
  const base = device.baseUrl || `http://${device.host}${suffix}`;
  const response = await ctx.http.request(base, { timeoutMs: 2500, allowSelfSigned: true });
  const text = `${(response.headers && response.headers.server) || ''} ${response.body || ''}`;
  if (!response.status || !/tp-?link|tapo|kasa|ship\s*2\.0/i.test(text)) return null;
  return { manufacturer: 'TP-Link', model: /tapo|l5[0-9]{2}|l9[0-9]{2}|ship\s*2\.0/i.test(text) ? 'Tapo' : 'Kasa', transport: 'http-klap' };
}

function tapoInfoOf(result) {
  const info = result || {};
  return {
    manufacturer: 'TP-Link',
    model: info.model || 'Tapo device',
    friendlyName: info.nickname || info.alias || '',
    firmware: info.fw_ver || '',
    hardware: info.hw_ver || '',
    serialNumber: info.device_id || info.mac || '',
    transport: 'tapo-klap',
    deviceOn: info.device_on === true,
    brightness: typeof info.brightness === 'number' ? info.brightness : null,
  };
}

function isTapoDevice(device) {
  return Boolean(device) && (device.type === 'tapo_light' || device.type === 'tapo_plug');
}

async function tapoStatus(device, ctx) {
  const auth = util.authFor(device, ctx, 'basic');
  if (!auth || (!auth.username && !auth.password)) {
    const error = 'Tapo control needs the TP-Link account email and password (username = email, password = account password)';
    return {
      ok: false,
      reachable: true,
      needsSetup: true,
      error,
      alerts: [{ severity: 'warning', message: error }],
    };
  }
  const call = await klapCall(device, ctx, 'get_device_info', {});
  if (!call.ok) {
    return {
      ok: false,
      reachable: true,
      error: call.error,
      alerts: [{ severity: 'warning', message: call.error }],
    };
  }
  const tapo = tapoInfoOf(call.result);
  return {
    ok: true,
    reachable: true,
    state: {
      power: tapo.deviceOn ? 'on' : 'off',
      brightness: tapo.brightness,
    },
    metrics: { power: tapo.deviceOn ? 1 : 0, brightness: tapo.brightness || 0 },
    alerts: [],
    detail: { model: tapo.model, firmware: tapo.firmware, alias: tapo.friendlyName, transport: 'tapo-klap' },
  };
}

/* --------------------------------------------------------------- plugin --- */

async function probe(device, ctx) {
  if (isTapoDevice(device)) {
    const auth = util.authFor(device, ctx, 'basic');
    if (auth && (auth.username || auth.password)) {
      const call = await klapCall(device, ctx, 'get_device_info', {});
      if (call.ok) {
        return {
          ok: true,
          reachable: true,
          supported: true,
          info: tapoInfoOf(call.result),
          capabilities,
          limitations: LIMITATIONS,
        };
      }
      if (/email or password was rejected|needs the TP-Link account/i.test(String(call.error))) {
        return {
          ok: true,
          reachable: true,
          supported: true,
          needsSetup: true,
          error: call.error,
          info: { manufacturer: 'TP-Link', transport: 'tapo-klap' },
          capabilities,
          limitations: LIMITATIONS,
        };
      }
    }
    const tapo = await tapoFingerprint(device, ctx);
    if (tapo) {
      return {
        ok: true,
        reachable: true,
        supported: true,
        needsSetup: true,
        error: 'Tapo is reachable; add the TP-Link account email and password to control it.',
        info: tapo,
        capabilities,
        limitations: LIMITATIONS,
      };
    }
    return {
      ok: false,
      reachable: false,
      supported: true,
      error: 'Tapo device did not answer at its HTTP endpoint',
      capabilities,
      limitations: LIMITATIONS,
    };
  }

  const result = await exchange(device, { system: { get_sysinfo: {} } }, 3500);
  const info = result.ok ? sysinfoOf(result.json) : null;
  if (info) {
    return {
      ok: true,
      reachable: true,
      supported: true,
      info: {
        manufacturer: 'TP-Link',
        model: info.model || info.dev_name || 'Kasa device',
        friendlyName: info.alias || info.dev_name || '',
        firmware: info.sw_ver || '',
        hardware: info.hw_ver || '',
        serialNumber: info.mac || info.deviceId || '',
        transport: 'kasa-tcp',
        relayState: info.relay_state === 1 ? 'on' : 'off',
        dimmable: Boolean(info.is_dimmable),
      },
      capabilities,
      limitations: LIMITATIONS,
    };
  }

  const auth = util.authFor(device, ctx, 'basic');
  if (auth && (auth.username || auth.password)) {
    const call = await klapCall(device, ctx, 'get_device_info', {});
    if (call.ok) {
      return {
        ok: true,
        reachable: true,
        supported: true,
        info: tapoInfoOf(call.result),
        capabilities,
        limitations: LIMITATIONS,
      };
    }
    if (/email or password was rejected|needs the TP-Link account/i.test(String(call.error))) {
      return {
        ok: true,
        reachable: true,
        supported: true,
        needsSetup: true,
        error: call.error,
        info: { manufacturer: 'TP-Link', transport: 'tapo-klap' },
        capabilities,
        limitations: LIMITATIONS,
      };
    }
  }

  const tapo = await tapoFingerprint(device, ctx);
  if (tapo) {
    return {
      ok: true,
      reachable: true,
      supported: false,
      info: tapo,
      capabilities: [{ id: 'check', label: 'Health check', destructive: false }],
      limitations: [
        'Tapo was identified but control needs the TP-Link account email and password (username = email, password = account password).',
        'Tapo cameras use a different local API and are not controlled by this adapter.',
      ],
    };
  }
  return {
    ok: false,
    reachable: false,
    supported: true,
    error: result.error || 'no Kasa answer on port 9999 and no TP-Link HTTP banner',
    capabilities,
    limitations: LIMITATIONS,
  };
}

async function status(device, ctx) {
  if (isTapoDevice(device)) return tapoStatus(device, ctx);
  const result = await exchange(device, { system: { get_sysinfo: {} } }, 4000);
  const info = result.ok ? sysinfoOf(result.json) : null;
  if (info) {
    const on = info.relay_state === 1;
    return {
      ok: true,
      reachable: true,
      state: {
        power: on ? 'on' : 'off',
        brightness: info.is_dimmable ? Number(info.brightness) || 0 : null,
      },
      metrics: { power: on ? 1 : 0, brightness: info.is_dimmable ? Number(info.brightness) || 0 : 0 },
      alerts: [],
      detail: { model: info.model, firmware: info.sw_ver, alias: info.alias, transport: 'kasa-tcp' },
    };
  }

  const auth = util.authFor(device, ctx, 'basic');
  if (auth && (auth.username || auth.password)) return tapoStatus(device, ctx);

  return {
    ok: false,
    reachable: false,
    error: result.error || 'no Kasa answer and no stored TP-Link account credential',
    alerts: [{ severity: 'warning', message: result.error || 'TP-Link device unreachable' }],
  };
}

async function setRelay(device, ctx, on) {
  if (isTapoDevice(device)) {
    const call = await klapCall(device, ctx, 'set_device_info', { device_on: Boolean(on) });
    if (!call.ok) return { ok: false, error: call.error };
    return { ok: true, message: on ? 'Switched on' : 'Switched off', transport: 'tapo-klap' };
  }
  const result = await exchange(device, { system: { set_relay_state: { state: on ? 1 : 0 } } }, 5000);
  if (result.ok) {
    const section = result.json && result.json.system && result.json.system.set_relay_state;
    const code = section && section.err_code;
    if (code) return { ok: false, error: `the device refused the switch (err_code ${code})` };
    return { ok: true, message: on ? 'Switched on' : 'Switched off', transport: 'kasa-tcp' };
  }

  const call = await klapCall(device, ctx, 'set_device_info', { device_on: Boolean(on) });
  if (!call.ok) return { ok: false, error: call.error };
  return { ok: true, message: on ? 'Switched on' : 'Switched off', transport: 'tapo-klap' };
}

async function setBrightness(device, ctx, level) {
  if (isTapoDevice(device)) {
    const call = await klapCall(device, ctx, 'set_brightness', { brightness: level });
    if (!call.ok) return { ok: false, error: call.error };
    return { ok: true, message: `Brightness set to ${level}%`, transport: 'tapo-klap' };
  }
  const result = await exchange(device, { 'smartlife.iot.dimmer': { set_brightness: { brightness: level } } }, 5000);
  if (result.ok) {
    const section = result.json && result.json['smartlife.iot.dimmer'];
    const code = section && section.set_brightness && section.set_brightness.err_code;
    if (code) return { ok: false, error: `the device refused brightness (err_code ${code}); it may not be dimmable` };
    return { ok: true, message: `Brightness set to ${level}%`, transport: 'kasa-tcp' };
  }

  const call = await klapCall(device, ctx, 'set_brightness', { brightness: level });
  if (!call.ok) return { ok: false, error: call.error };
  return { ok: true, message: `Brightness set to ${level}%`, transport: 'tapo-klap' };
}

async function command(device, ctx, commandId, args) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'power-on') return setRelay(device, ctx, true);
  if (commandId === 'power-off') return setRelay(device, ctx, false);
  if (commandId === 'set-brightness') {
    const level = Math.max(1, Math.min(100, Number(args && args.level) || 0));
    if (!level) return { ok: false, error: 'brightness level 1-100 is required' };
    return setBrightness(device, ctx, level);
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'tplink',
  name: 'TP-Link Kasa / Tapo',
  version: '1.1.0',
  description:
    'TP-Link Kasa and Tapo plugs and bulbs over the local network: Kasa TCP with no credential, Tapo through the KLAP account handshake, both with real relay, brightness and health control.',
  deviceTypes: ['plug', 'light', 'tapo_light', 'tapo_plug'],
  capabilities,
  credentialHint: 'Tapo bulbs and plugs: username is the TP-Link account email and password is the TP-Link account password. The KLAP handshake proves the credential locally and Helios never sends it to the cloud. Kasa devices need no credential. Close the Tapo app if the single local session is held open.',
  permissions: ['network.local'],
  probe,
  status,
  command,
  limitations: LIMITATIONS,
  // Exported for tests: protocol helpers must stay verifiable without a plug.
  _codec: { encode, decode, AES_KEY, XOR_KEY },
  _klap: { authHashes, klapCipher, klapBase, sha256 },
};
