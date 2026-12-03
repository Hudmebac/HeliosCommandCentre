'use strict';
/**
 * Minimal MQTT 3.1.1 client (no dependency).
 *
 * Enough of the protocol for Helios: CONNECT, SUBSCRIBE, PUBLISH (both ways),
 * PING and clean DISCONNECT. QoS 0 only — anything higher would need
 * retransmission state the command centre does not rely on.
 */
const net = require('node:net');
const tls = require('node:tls');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { URL } = require('node:url');

function encodeLength(value) {
  const bytes = [];
  let remaining = Number(value);
  do {
    let byte = remaining % 128;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

function encodeString(text) {
  const body = Buffer.from(String(text), 'utf8');
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length, 0);
  return Buffer.concat([length, body]);
}

function packet(type, flags, body) {
  const header = Buffer.from([((type & 0x0f) << 4) | (flags & 0x0f)]);
  return Buffer.concat([header, encodeLength(body.length), body]);
}

function connectPacket(options) {
  const opts = options || {};
  const clientId = opts.clientId || `helios_${crypto.randomBytes(4).toString('hex')}`;
  const keepAlive = Buffer.alloc(2);
  keepAlive.writeUInt16BE(opts.keepAlive || 30, 0);
  let flags = 0x02; // clean session
  const payload = [encodeString(clientId)];
  if (opts.username) {
    flags |= 0x80;
    payload.push(encodeString(opts.username));
  }
  if (opts.password !== undefined && opts.password !== null) {
    flags |= 0x40;
    payload.push(encodeString(opts.password));
  }
  const variable = Buffer.concat([encodeString('MQTT'), Buffer.from([4, flags]), keepAlive]);
  return packet(1, 0, Buffer.concat([variable, ...payload]));
}

function subscribePacket(topic, qos, packetId) {
  const id = Buffer.alloc(2);
  id.writeUInt16BE(packetId, 0);
  return packet(8, 0x02, Buffer.concat([id, encodeString(topic), Buffer.from([qos || 0])]));
}

function publishPacket(topic, payload, options) {
  const opts = options || {};
  const body = Buffer.concat([encodeString(topic), Buffer.from(String(payload === undefined ? '' : payload), 'utf8')]);
  return packet(3, opts.retain ? 0x01 : 0x00, body);
}

function pingPacket() {
  return packet(12, 0, Buffer.alloc(0));
}

/** Incremental parser: feed bytes, get complete packets out. */
function createParser() {
  let buffer = Buffer.alloc(0);

  function parseOne() {
    if (buffer.length < 2) return null;
    let multiplier = 1;
    let length = 0;
    let index = 1;
    let encoded;
    do {
      if (index >= buffer.length) return null;
      encoded = buffer[index];
      length += (encoded & 0x7f) * multiplier;
      multiplier *= 128;
      index += 1;
      if (index > 4) throw new Error('malformed remaining length');
    } while (encoded & 0x80);
    const total = index + length;
    if (buffer.length < total) return null;
    const fixed = buffer[0];
    const body = buffer.slice(index, total);
    buffer = buffer.slice(total);
    return { type: (fixed >> 4) & 0x0f, flags: fixed & 0x0f, body };
  }

  return {
    push(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      const packets = [];
      for (;;) {
        const next = parseOne();
        if (!next) break;
        packets.push(next);
      }
      return packets;
    },
    get pending() {
      return buffer.length;
    },
  };
}

function decodePublish(body) {
  if (body.length < 2) return null;
  const topicLength = body.readUInt16BE(0);
  const topic = body.slice(2, 2 + topicLength).toString('utf8');
  const payload = body.slice(2 + topicLength).toString('utf8');
  return { topic, payload };
}

class MqttClient extends EventEmitter {
  constructor(options) {
    super();
    const opts = options || {};
    this.url = opts.url || 'mqtt://127.0.0.1:1883';
    this.options = opts;
    this.socket = null;
    this.parser = createParser();
    this.connected = false;
    this.nextPacketId = 1;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.closedByUser = false;
    this.subscriptions = new Map();
  }

  connect() {
    const target = new URL(this.url);
    const port = Number(target.port || (target.protocol === 'mqtts:' ? 8883 : 1883));
    const host = target.hostname;
    const secure = target.protocol === 'mqtts:';
    const socketOptions = { host, port, timeout: this.options.timeoutMs || 8000 };
    if (secure && this.options.allowSelfSigned) socketOptions.rejectUnauthorized = false;
    return new Promise((resolve, reject) => {
      const secureSocket = secure ? tls : net;
      this.socket = secureSocket.connect(socketOptions, () => {
        this.socket.write(
          connectPacket({
            clientId: this.options.clientId,
            username: this.options.username,
            password: this.options.password,
            keepAlive: this.options.keepAlive || 30,
          })
        );
      });
      if (this.socket.setNoDelay) this.socket.setNoDelay(true);
      const timeout = setTimeout(() => {
        if (!this.connected) {
          try {
            this.socket.destroy();
          } catch {
            /* ignore */
          }
          reject(new Error('MQTT connection timed out'));
        }
      }, socketOptions.timeout);
      this.socket.on('data', (chunk) => this._onData(chunk));
      this.socket.on('close', () => this._onClose());
      this.socket.on('error', (error) => {
        if (!this.connected) {
          clearTimeout(timeout);
          reject(error);
        }
        this.emit('error', error);
      });
      this.once('connect', () => {
        clearTimeout(timeout);
        resolve(true);
      });
    });
  }

  _onData(chunk) {
    let packets;
    try {
      packets = this.parser.push(chunk);
    } catch (error) {
      this.emit('error', error);
      return;
    }
    for (const item of packets) {
      if (item.type === 2) {
        const accepted = item.body.length > 1 && item.body[1] === 0;
        if (!accepted) {
          this.emit('error', new Error('MQTT connection refused by broker'));
          this.close();
          return;
        }
        this.connected = true;
        this._startPing();
        for (const [topic, qos] of this.subscriptions) this._sendSubscribe(topic, qos);
        this.emit('connect');
      } else if (item.type === 3) {
        const publish = decodePublish(item.body);
        if (publish) this.emit('message', publish.topic, publish.payload);
      } else if (item.type === 9) {
        this.emit('suback', item.body);
      } else if (item.type === 13) {
        this.emit('pong');
      }
    }
  }

  _startPing() {
    this.stopPing();
    const interval = Math.max(5000, (this.options.keepAlive || 30) * 500);
    this.pingTimer = setInterval(() => {
      try {
        this.socket.write(pingPacket());
      } catch {
        /* socket is going away; close handler will fire */
      }
    }, interval);
    if (this.pingTimer.unref) this.pingTimer.unref();
  }

  stopPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  _onClose() {
    this.connected = false;
    this.stopPing();
    this.emit('close');
    if (!this.closedByUser && this.options.reconnect !== false) {
      this.reconnectTimer = setTimeout(() => {
        this.connect().catch(() => {});
      }, this.options.reconnectMs || 5000);
      if (this.reconnectTimer.unref) this.reconnectTimer.unref();
    }
  }

  subscribe(topic, qos) {
    this.subscriptions.set(topic, qos || 0);
    if (this.connected) this._sendSubscribe(topic, qos || 0);
    return this;
  }

  _sendSubscribe(topic, qos) {
    const id = this.nextPacketId;
    this.nextPacketId = this.nextPacketId >= 65535 ? 1 : this.nextPacketId + 1;
    this.socket.write(subscribePacket(topic, qos, id));
  }

  publish(topic, payload, options) {
    if (!this.connected) return false;
    this.socket.write(publishPacket(topic, payload, options || {}));
    return true;
  }

  close() {
    this.closedByUser = true;
    this.stopPing();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.socket) {
      try {
        this.socket.end(Buffer.from([0xe0, 0x00]));
      } catch {
        /* ignore */
      }
      try {
        this.socket.destroy();
      } catch {
        /* ignore */
      }
    }
    this.connected = false;
  }
}

module.exports = {
  MqttClient,
  encodeLength,
  encodeString,
  connectPacket,
  subscribePacket,
  publishPacket,
  pingPacket,
  createParser,
  decodePublish,
};
