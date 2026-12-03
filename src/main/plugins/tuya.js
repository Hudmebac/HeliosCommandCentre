'use strict';
/**
 * Tuya / Smart Life / Surplife LAN plugin.
 *
 * Tuya devices accept an encrypted JSON protocol on TCP 6668. The AES key is the
 * per-device "local key" printed in the Tuya IoT platform and held by the phone
 * app; Helios never extracts it from the app or the cloud. Store it as the
 * device credential (username = device id, password = local key).
 *
 * Implemented:
 *   3.1-3.3  AES-128-ECB payloads, CRC32 framing.
 *   3.4      3-message session-key handshake, AES-128-ECB with the session key,
 *            HMAC-SHA256 framing instead of CRC32.
 * Not implemented: 3.5 (6699/GCM framing) and 3.1 plaintext status reads.
 */
const net = require('node:net');
const crypto = require('node:crypto');
const util = require('./util');

const PORT = 6668;
const PREFIX = 0x000055aa;
const SUFFIX = 0x0000aa55;
const CMD = { CONTROL: 7, STATUS: 8, DP_QUERY: 10, CONTROL_NEW: 13 };
const CMD34 = { SESS_START: 3, SESS_RESP: 4, SESS_FINISH: 5 };
const NO_VERSION_HEADER = new Set([3, 4, 5, 9, 10, 16, 64]);

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'power-on', label: 'Switch on', destructive: false },
  { id: 'power-off', label: 'Switch off', destructive: false },
  {
    id: 'set-brightness',
    label: 'Set brightness',
    destructive: false,
    args: [{ key: 'level', label: 'Brightness (1-100)', type: 'number', required: true }],
  },
  {
    id: 'set-dp',
    label: 'Set datapoint',
    destructive: false,
    args: [
      { key: 'dp', label: 'Datapoint (1 = power, 3 = brightness)', type: 'number', required: true },
      { key: 'value', label: 'Value (true/false or a number)', type: 'text', required: true },
    ],
  },
];

const LIMITATIONS = [
  'Requires the device id and local key from the Tuya/Smart Life app or IoT platform; Helios never extracts them from the cloud.',
  'Local control is protocol 3.1-3.4. Protocol 3.5 (6699/GCM framing) is identified but control is refused.',
  'A 3.4 device whose first byte of session key is zero refuses the handshake; reconnect once before giving up.',
  'Datapoint numbers differ per product: DP1 is power on almost everything, brightness is DP3 on most bulbs but DP2 on some.',
  'One TCP connection at a time; close the phone app if a command times out.',
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Credential + optional capability fields, so both entry points work. */
function identityOf(device, ctx) {
  const cap = device.capabilities || {};
  const cred = util.authFor(device, ctx, 'basic') || {};
  return {
    deviceId: String(cap.tuyaDeviceId || cred.username || ''),
    localKey: String(cap.tuyaLocalKey || cred.password || ''),
  };
}

/* ------------------------------------------------------------- 3.1 - 3.3 -- */

function buildFrame(seq, command, payload, localKey) {
  const cipher = crypto.createCipheriv('aes-128-ecb', Buffer.from(localKey, 'utf8'), null);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()]);
  const header = Buffer.alloc(16);
  header.writeUInt32BE(PREFIX, 0);
  header.writeUInt32BE(seq >>> 0, 4);
  header.writeUInt32BE(command, 8);
  header.writeUInt32BE(encrypted.length + 8, 12);
  const body = Buffer.concat([header, encrypted]);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32BE(crc32(body), 0);
  trailer.writeUInt32BE(SUFFIX, 4);
  return Buffer.concat([body, trailer]);
}

function decryptPayload(buffer, localKey) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', Buffer.from(localKey, 'utf8'), null);
  return Buffer.concat([decipher.update(buffer), decipher.final()]).toString('utf8').replace(/\0+$/, '').trim();
}

function parseFrame(buffer, localKey) {
  if (!buffer || buffer.length < 20) return null;
  const command = buffer.readUInt32BE(8);
  const length = buffer.readUInt32BE(12);
  if (buffer.length < 16 + length) return null;
  const payload = buffer.slice(16, 16 + length - 8);
  let json = null;
  if (localKey) {
    // Device frames may carry a 4-byte return code before the encrypted body.
    for (const slice of [payload, payload.length > 4 ? payload.slice(4) : null]) {
      if (!slice) continue;
      try {
        json = JSON.parse(decryptPayload(slice, localKey));
        break;
      } catch {
        json = null;
      }
    }
  }
  return { command, json, bytes: payload.length };
}

function exchange(device, localKey, command, payload, timeoutMs) {
  const host = device.host;
  const port = Number(device.port) || PORT;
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
      () => finish({ ok: false, error: `Tuya device did not answer on ${host}:${port}` }),
      timeoutMs || 4500
    );
    socket.on('connect', () => socket.write(buildFrame(1, command, payload, localKey)));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const frame = parseFrame(buffer, localKey);
      if (!frame) return;
      finish({ ok: true, frame });
    });
    socket.on('error', (error) => {
      const hint =
        error.code === 'ECONNREFUSED'
          ? 'nothing is listening on port 6668 (Tuya LAN); some firmware only enables it while the phone app is closed'
          : error.message;
      finish({ ok: false, error: hint, refused: error.code === 'ECONNREFUSED' });
    });
  });
}

/* -------------------------------------------------------------- 3.4 -- */

function aesEcbEncrypt(key, data, pad) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  if (pad === false) cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function aesEcbDecrypt(key, data, pad) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  if (pad === false) decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/** 3.4 frame: 55AA header + payload + HMAC-SHA256(header + payload) + footer. */
function packFrame34(seq, command, payload, key) {
  const header = Buffer.alloc(16);
  header.writeUInt32BE(PREFIX, 0);
  header.writeUInt32BE(seq >>> 0, 4);
  header.writeUInt32BE(command, 8);
  header.writeUInt32BE(payload.length + 32 + 4, 12);
  const body = Buffer.concat([header, payload]);
  const footer = Buffer.alloc(4);
  footer.writeUInt32BE(SUFFIX, 0);
  return Buffer.concat([body, hmac(key, body), footer]);
}

/**
 * Decode one 3.4 frame. Device replies carry a 4-byte return code before the
 * ciphertext; client frames do not. HMAC covers the header plus that field.
 */
function parseFrame34(buffer, key, pad) {
  if (!buffer || buffer.length < 16) return null;
  if (buffer.readUInt32BE(0) !== PREFIX) return null;
  const total = 16 + buffer.readUInt32BE(12);
  if (buffer.length < total) return null;
  const signed = buffer.subarray(0, total - 36);
  const tag = buffer.subarray(total - 36, total - 4);
  if (buffer.readUInt32BE(total - 4) !== SUFFIX) return { error: 'bad footer', total };
  if (!crypto.timingSafeEqual(hmac(key, signed), tag)) return { error: 'bad hmac', total };
  const field = buffer.subarray(16, total - 36);
  const retcode = field.readUInt32BE(0);
  const ciphertext = field.subarray(4);
  let plain;
  try {
    plain = aesEcbDecrypt(key, ciphertext, pad !== false);
  } catch {
    return { error: 'bad ciphertext', total };
  }
  let text = plain.toString('utf8').replace(/\0+$/, '');
  if (text.startsWith('3.4')) text = text.slice(15).replace(/^\0+/, '');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  // `plain` matters for the handshake, whose payload is two binary values.
  return { command: buffer.readUInt32BE(8), retcode, json, text, plain, total };
}

function xorBuffers(a, b) {
  const out = Buffer.alloc(Math.min(a.length, b.length));
  for (let index = 0; index < out.length; index += 1) out[index] = a[index] ^ b[index];
  return out;
}

/**
 * Negotiate a 3.4 session and run one command. The static local key only
 * protects the handshake; afterwards every payload and HMAC uses the session key.
 */
function exchange34(device, localKey, command, payload, timeoutMs) {
  const realKey = Buffer.from(localKey, 'utf8');
  if (realKey.length !== 16) {
    return Promise.resolve({ ok: false, error: 'the Tuya local key must be exactly 16 characters' });
  }
  return new Promise((resolve) => {
    let settled = false;
    let buffer = Buffer.alloc(0);
    let stage = 'start';
    let sessionKey = null;
    let localNonce = null;
    let seq = 0;
    const socket = net.connect({ host: device.host, port: Number(device.port) || PORT });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: 'no valid 3.4 handshake: the local key may be wrong, or the device may use protocol 3.5' }),
      timeoutMs || 5000
    );
    const write = (cmd, data, key) => socket.write(packFrame34(++seq, cmd, data, key));
    const commandBytes = () => {
      const json = Buffer.from(JSON.stringify(payload), 'utf8');
      if (NO_VERSION_HEADER.has(command)) return json;
      return Buffer.concat([Buffer.from('3.4'), Buffer.alloc(12), json]);
    };

    socket.on('connect', () => {
      localNonce = crypto.randomBytes(16);
      write(CMD34.SESS_START, aesEcbEncrypt(realKey, localNonce, false), realKey);
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const key = stage === 'ready' && sessionKey ? sessionKey : realKey;
        const frame = parseFrame34(buffer, key, stage === 'ready');
        if (!frame) break;
        if (frame.error) {
          // During the handshake a bad HMAC means the static key is wrong.
          const message = stage === 'start' ? 'the local key was rejected by the device' : `Tuya 3.4 frame failed: ${frame.error}`;
          finish({ ok: false, error: message });
          return;
        }
        buffer = buffer.subarray(frame.total);
        if (stage === 'start') {
          if (frame.command !== CMD34.SESS_RESP || !frame.text) {
            finish({ ok: false, error: 'Tuya 3.4 handshake returned an unexpected frame' });
            return;
          }
          const remoteNonce = frame.plain.subarray(0, 16);
          const proof = frame.plain.subarray(16, 48);
          if (proof.length !== 32 || !crypto.timingSafeEqual(hmac(realKey, localNonce), proof)) {
            finish({ ok: false, error: 'the local key was rejected by the device' });
            return;
          }
          sessionKey = aesEcbEncrypt(realKey, xorBuffers(localNonce, remoteNonce), false);
          write(CMD34.SESS_FINISH, aesEcbEncrypt(realKey, hmac(realKey, remoteNonce), false), realKey);
          stage = 'ready';
          write(command, aesEcbEncrypt(sessionKey, commandBytes()), sessionKey);
          continue;
        }
        finish({ ok: true, json: frame.json, protocol: '3.4', retcode: frame.retcode });
        return;
      }
    });
    socket.on('error', (error) => finish({ ok: false, error: error.message }));
  });
}

/* ------------------------------------------------------------ helpers -- */

function dpsOf(json) {
  if (!json || typeof json !== 'object') return null;
  if (json.dps && typeof json.dps === 'object') return json.dps;
  if (json.data && json.data.dps && typeof json.data.dps === 'object') return json.data.dps;
  return null;
}

const protocolHints = new Map();
function hintKey(device) {
  return `${device.host}:${device.port || PORT}`;
}

async function query(device, deviceId, localKey) {
  const payload = { gwId: deviceId, devId: deviceId };
  const first = await exchange(device, localKey, CMD.DP_QUERY, payload, 4000);
  if (first.ok) {
    protocolHints.set(hintKey(device), '3.3');
    return { ok: true, json: first.frame.json, protocol: '3.3' };
  }
  const second = await exchange34(device, localKey, CMD.DP_QUERY, payload, 4500);
  if (second.ok) {
    protocolHints.set(hintKey(device), '3.4');
    return second;
  }
  return { ok: false, error: second.error || first.error, protocol: 'unknown' };
}

async function sendDatapoint(device, deviceId, localKey, dp, value) {
  const hint = protocolHints.get(hintKey(device));
  const payload34 = { devId: deviceId, uid: deviceId, t: String(Math.floor(Date.now() / 1000)), dps: { [dp]: value } };
  if (hint === '3.4') {
    const result = await exchange34(device, localKey, CMD.CONTROL, payload34, 5000);
    return { ok: result.ok, json: result.json, error: result.error, protocol: '3.4' };
  }
  const payload33 = {
    devId: deviceId,
    uid: deviceId,
    t: String(Math.floor(Date.now() / 1000)),
    dpId: [Number(dp)],
    value,
  };
  const first = await exchange(device, localKey, CMD.CONTROL, payload33, 5000);
  if (first.ok) return { ok: true, json: first.frame.json, protocol: '3.3' };
  const second = await exchange34(device, localKey, CMD.CONTROL, payload34, 5000);
  if (second.ok) {
    protocolHints.set(hintKey(device), '3.4');
    return { ok: true, json: second.json, protocol: '3.4' };
  }
  return { ok: false, error: second.error || first.error };
}

/* -------------------------------------------------------------- plugin -- */

async function probe(device, ctx) {
  const { deviceId, localKey } = identityOf(device, ctx);
  if (!localKey) {
    // Identification still works without the key: the LAN port is the evidence.
    return new Promise((resolve) => {
      const socket = net.connect({ host: device.host, port: Number(device.port) || PORT });
      const finish = (result) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(2000);
      socket.once('connect', () =>
        finish({
          ok: true,
          reachable: true,
          supported: true,
          needsSetup: true,
          info: { manufacturer: 'Tuya', transport: 'tuya-lan', protocol: '3.1-3.4' },
          capabilities,
          limitations: LIMITATIONS,
          error: null,
        })
      );
      socket.once('timeout', () => finish({ ok: false, reachable: false, error: 'port 6668 did not accept a connection' }));
      socket.once('error', () => finish({ ok: false, reachable: false, error: 'port 6668 is closed' }));
    });
  }
  const result = await query(device, deviceId, localKey);
  if (!result.ok) {
    return { ok: false, reachable: true, error: result.error, capabilities, limitations: LIMITATIONS };
  }
  const dps = dpsOf(result.json);
  return {
    ok: true,
    reachable: true,
    supported: true,
    info: {
      manufacturer: 'Tuya',
      model: (result.json && (result.json.productKey || result.json.devId)) || 'Tuya device',
      serialNumber: deviceId,
      transport: 'tuya-lan',
      protocol: result.protocol,
      datapoints: dps ? Object.keys(dps).length : 0,
    },
    capabilities,
    limitations: LIMITATIONS,
  };
}

async function status(device, ctx) {
  const { deviceId, localKey } = identityOf(device, ctx);
  if (!localKey) {
    const reachable = await probe(device, ctx);
    return {
      ok: Boolean(reachable.ok),
      reachable: Boolean(reachable.reachable),
      state: { power: 'unknown', configured: false },
      metrics: { configured: 0 },
      alerts: [
        {
          severity: 'warning',
          message: 'Tuya device found on port 6668. Add its device id and local key to read datapoints or send commands.',
        },
      ],
      detail: reachable.info || {},
    };
  }
  const result = await query(device, deviceId, localKey);
  if (!result.ok) {
    return { ok: false, reachable: true, error: result.error, alerts: [{ severity: 'warning', message: result.error }] };
  }
  const dps = dpsOf(result.json) || {};
  const power = dps['1'];
  return {
    ok: true,
    reachable: true,
    state: {
      power: power === true ? 'on' : power === false ? 'off' : 'unknown',
      brightness: typeof dps['3'] === 'number' ? dps['3'] : typeof dps['2'] === 'number' ? dps['2'] : null,
      datapoints: dps,
    },
    metrics: { power: power === true ? 1 : 0 },
    alerts: [],
    detail: { protocol: result.protocol },
  };
}

async function setDatapoint(device, ctx, dp, value) {
  const { deviceId, localKey } = identityOf(device, ctx);
  if (!localKey) return { ok: false, error: 'a local key is required: store device id as username and local key as password' };
  const result = await sendDatapoint(device, deviceId, localKey, dp, value);
  if (!result.ok) return { ok: false, error: result.error };
  if (result.json && result.json.errorMsg) {
    return { ok: false, error: `the device refused DP${dp}: ${result.json.errorMsg}` };
  }
  return { ok: true, message: `DP${dp} set to ${String(value)} (${result.protocol})`, protocol: result.protocol };
}

async function setBrightness(device, ctx, level) {
  const value = Math.round(Number(level));
  if (!Number.isFinite(value) || value < 1 || value > 100) {
    return { ok: false, error: 'brightness must be between 1 and 100' };
  }
  const { deviceId, localKey } = identityOf(device, ctx);
  if (!localKey) return { ok: false, error: 'a local key is required: store device id as username and local key as password' };
  const current = await query(device, deviceId, localKey);
  if (!current.ok) return { ok: false, error: current.error };
  const dps = dpsOf(current.json) || {};
  const dp = Object.prototype.hasOwnProperty.call(dps, '3') ? 3 : Object.prototype.hasOwnProperty.call(dps, '2') ? 2 : 3;
  return setDatapoint(device, ctx, dp, value);
}

async function command(device, ctx, commandId, args) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'power-on') return setDatapoint(device, ctx, 1, true);
  if (commandId === 'power-off') return setDatapoint(device, ctx, 1, false);
  if (commandId === 'set-brightness') return setBrightness(device, ctx, args && args.level);
  if (commandId === 'set-dp') {
    const dp = Number(args && args.dp);
    if (!dp) return { ok: false, error: 'a datapoint number is required' };
    const raw = String((args && args.value) === undefined ? '' : args.value).trim();
    if (!raw) return { ok: false, error: 'a value is required' };
    let value = raw;
    if (/^(true|on|1)$/i.test(raw)) value = true;
    else if (/^(false|off|0)$/i.test(raw)) value = false;
    else if (/^-?\d+(\.\d+)?$/.test(raw)) value = Number(raw);
    return setDatapoint(device, ctx, dp, value);
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'tuya',
  name: 'Tuya / Smart Life',
  version: '1.2.0',
  description:
    'Tuya, Smart Life and Surplife-compatible plugs and bulbs over the local LAN protocol, with real power and brightness control for 3.1-3.4 once the local key is stored.',
  deviceTypes: ['light', 'plug', 'tuya_light', 'tuya_plug'],
  capabilities,
  defaultPort: PORT,
  credentialHint: 'Tuya / Smart Life: username is the device ID (or virtual ID) and password is the 16-character local key. Find both in the Tuya IoT platform under Device > Device Information; the key changes when the device is re-paired. Close the phone app while Helios controls the single local connection.',
  permissions: ['network.local'],
  probe,
  status,
  command,
  limitations: LIMITATIONS,
  _codec: { crc32, buildFrame, parseFrame, CMD },
  _codec34: { packFrame34, parseFrame34, aesEcbEncrypt, aesEcbDecrypt, hmac, CMD: CMD34 },
};
