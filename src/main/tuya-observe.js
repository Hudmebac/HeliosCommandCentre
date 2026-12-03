'use strict';
/**
 * Passive Tuya LAN observation.
 *
 * Tuya devices broadcast status frames on UDP 6666/6667 without being asked.
 * Those frames are already encrypted with the device local key, so this module
 * deliberately does not claim to decrypt them: it validates the transport that
 * sits around the ciphertext (prefix, sequence, command, length, CRC32, suffix
 * and the 4-byte return code the firmware puts before the AES block).
 *
 * That is the part of the protocol a capture can actually prove without a key,
 * and it is enough to tell a Tuya 55AA device apart from an unrelated service
 * that happens to listen on port 6668.
 */
const dgram = require('node:dgram');

const PREFIX = 0x000055aa;
const SUFFIX = 0x0000aa55;
const DISCOVERY_PORTS = [6666, 6667];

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

/**
 * Validate one 55AA frame. Never decrypts and never guesses a key.
 * @returns {{ok:boolean, reason?:string, prefix:boolean, seq:number, cmd:number,
 *   length:number, total:number, payloadBytes:number, aesAligned:boolean,
 *   returnCode:number|null, crcOk:boolean, suffixOk:boolean}}
 */
function inspectFrame(buffer) {
  const frame = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (frame.length < 16) return { ok: false, reason: 'shorter than the 16-byte header' };
  const prefix = frame.readUInt32BE(0);
  if (prefix !== PREFIX) return { ok: false, reason: 'prefix is not 00 00 55 AA', prefix: false };
  const seq = frame.readUInt32BE(4);
  const cmd = frame.readUInt32BE(8);
  const length = frame.readUInt32BE(12);
  const total = 16 + length;
  if (frame.length < total) {
    return { ok: false, reason: 'incomplete frame', prefix: true, seq, cmd, length, total };
  }
  const payload = frame.subarray(16, total - 8);
  const crcField = frame.readUInt32BE(total - 8);
  const computed = crc32(frame.subarray(0, total - 8));
  const suffix = frame.readUInt32BE(total - 4);
  // Device frames carry a 4-byte return code before the AES block.
  const returnCode = payload.length >= 4 ? payload.readUInt32BE(0) : null;
  const withoutReturnCode = payload.length - 4;
  const aesAligned = payload.length % 16 === 0 || withoutReturnCode % 16 === 0;
  const crcOk = crcField === computed;
  const suffixOk = suffix === SUFFIX;
  return {
    ok: crcOk && suffixOk,
    prefix: true,
    seq,
    cmd,
    cmdHex: '0x' + cmd.toString(16).padStart(2, '0'),
    length,
    total,
    payloadBytes: payload.length,
    aesAligned,
    returnCode,
    crcOk,
    suffixOk,
    trailingBytes: frame.length - total,
  };
}

/** Collect unsolicited device frames for a bounded window. */
function capture(options) {
  const opts = options || {};
  const durationMs = Math.max(1000, Number(opts.durationMs) || 12000);
  const ports = Array.isArray(opts.ports) && opts.ports.length ? opts.ports.map(Number) : DISCOVERY_PORTS;
  const startedAt = new Date().toISOString();
  const frames = [];
  const seen = new Set();
  const sources = new Map();
  const errors = [];

  return new Promise((resolve) => {
    const sockets = [];
    let pending = ports.length;

    const finish = () => {
      for (const socket of sockets) {
        try {
          socket.close();
        } catch {
          /* already closed */
        }
      }
      resolve({
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs,
        ports,
        frames,
        sources: [...sources.values()],
        errors,
        summary: {
          frames: frames.length,
          sources: sources.size,
          validTransport: frames.filter((entry) => entry.transport.ok).length,
          invalidTransport: frames.filter((entry) => !entry.transport.ok).length,
          commands: [...new Set(frames.map((entry) => entry.transport.cmdHex))].sort(),
        },
      });
    };

    const timer = setTimeout(finish, durationMs);

    for (const port of ports) {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sockets.push(socket);
      socket.on('error', (error) => {
        errors.push(port + ': ' + error.message);
        pending -= 1;
        if (pending <= 0) {
          clearTimeout(timer);
          finish();
        }
      });
      socket.on('message', (message, rinfo) => {
        if (message.length < 16 || message.readUInt32BE(0) !== PREFIX) return;
        const key = rinfo.address + ':' + message.subarray(0, 16).toString('hex') + ':' + message.length;
        if (seen.has(key)) return;
        seen.add(key);
        const transport = inspectFrame(message);
        frames.push({
          at: new Date().toISOString(),
          from: rinfo.address,
          port: rinfo.port,
          bytes: message.length,
          hex: message.subarray(0, 64).toString('hex'),
          transport,
        });
        const source = sources.get(rinfo.address) || {
          ip: rinfo.address,
          frames: 0,
          commands: new Set(),
          transportValid: 0,
          aesAligned: 0,
        };
        source.frames += 1;
        source.commands.add(transport.cmdHex);
        if (transport.ok) source.transportValid += 1;
        if (transport.aesAligned) source.aesAligned += 1;
        sources.set(rinfo.address, source);
      });
      socket.bind(port, '0.0.0.0', () => {
        try {
          socket.setBroadcast(true);
        } catch {
          /* broadcast is best-effort */
        }
        pending -= 1;
      });
    }

    if (!ports.length) finish();
  }).then((report) =>
    Object.assign(report, {
      sources: report.sources.map((source) =>
        Object.assign({}, source, { commands: [...source.commands].sort() })
      ),
    })
  );
}

module.exports = { capture, inspectFrame, crc32, DISCOVERY_PORTS, PREFIX, SUFFIX };
