'use strict';
/**
 * Small mDNS (DNS-SD) encoder/decoder.
 *
 * Only what discovery needs: PTR/SRV/TXT/A/AAAA records, name compression and
 * the multicast query/receive loop. No external dependency, so the wire format
 * is visible and testable.
 */
const dgram = require('node:dgram');

const TYPE = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33, ANY: 255, NSEC: 47 };
const CLASS_IN = 1;

function encodeName(name) {
  const parts = String(name || '')
    .replace(/\.$/, '')
    .split('.')
    .filter(Boolean);
  const chunks = [];
  for (const part of parts) {
    const bytes = Buffer.from(part, 'utf8');
    if (bytes.length > 63) throw new Error('label too long');
    chunks.push(Buffer.from([bytes.length]), bytes);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function encodeQuery(name, type) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // id
  header.writeUInt16BE(0, 2); // flags: standard query
  header.writeUInt16BE(1, 4); // qdcount
  header.writeUInt16BE(0, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  const qname = encodeName(name);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type || TYPE.PTR, 0);
  tail.writeUInt16BE(CLASS_IN, 2); // unicast-response bit intentionally clear
  return Buffer.concat([header, qname, tail]);
}

function readName(buffer, offset) {
  const labels = [];
  let cursor = offset;
  let jumped = false;
  let hops = 0;
  let nextOffset = offset;
  while (cursor < buffer.length) {
    const length = buffer[cursor];
    if (length === 0) {
      cursor += 1;
      if (!jumped) nextOffset = cursor;
      break;
    }
    if ((length & 0xc0) === 0xc0) {
      if (cursor + 1 >= buffer.length) break;
      const pointer = ((length & 0x3f) << 8) | buffer[cursor + 1];
      if (!jumped) nextOffset = cursor + 2;
      jumped = true;
      hops += 1;
      if (hops > 20) break;
      cursor = pointer;
      continue;
    }
    labels.push(buffer.slice(cursor + 1, cursor + 1 + length).toString('utf8'));
    cursor += 1 + length;
    if (!jumped) nextOffset = cursor;
  }
  return { name: labels.join('.'), offset: nextOffset };
}

function decodePacket(buffer) {
  const records = [];
  if (!buffer || buffer.length < 12) return { id: 0, flags: 0, records };
  const id = buffer.readUInt16BE(0);
  const flags = buffer.readUInt16BE(2);
  const qdcount = buffer.readUInt16BE(4);
  const ancount = buffer.readUInt16BE(6);
  const nscount = buffer.readUInt16BE(8);
  const arcount = buffer.readUInt16BE(10);
  let offset = 12;

  for (let i = 0; i < qdcount; i += 1) {
    const { name, offset: next } = readName(buffer, offset);
    offset = next + 4;
    records.push({ section: 'question', name, type: 0, ttl: 0, data: null });
  }

  const total = ancount + nscount + arcount;
  for (let i = 0; i < total && offset + 10 <= buffer.length; i += 1) {
    const section = i < ancount ? 'answer' : i < ancount + nscount ? 'authority' : 'additional';
    const { name, offset: afterName } = readName(buffer, offset);
    offset = afterName;
    if (offset + 10 > buffer.length) break;
    const type = buffer.readUInt16BE(offset);
    const klass = buffer.readUInt16BE(offset + 2) & 0x7fff;
    const ttl = buffer.readUInt32BE(offset + 4);
    const rdlength = buffer.readUInt16BE(offset + 8);
    offset += 10;
    const rdStart = offset;
    const rdEnd = Math.min(buffer.length, rdStart + rdlength);
    let data = null;

    if (type === TYPE.PTR) {
      data = readName(buffer, rdStart).name;
    } else if (type === TYPE.SRV) {
      if (rdlength >= 7) {
        data = {
          priority: buffer.readUInt16BE(rdStart),
          weight: buffer.readUInt16BE(rdStart + 2),
          port: buffer.readUInt16BE(rdStart + 4),
          target: readName(buffer, rdStart + 6).name,
        };
      }
    } else if (type === TYPE.TXT) {
      const items = {};
      let cursor = rdStart;
      while (cursor < rdEnd) {
        const length = buffer[cursor];
        const text = buffer.slice(cursor + 1, cursor + 1 + length).toString('utf8');
        const eq = text.indexOf('=');
        if (eq > 0) items[text.slice(0, eq)] = text.slice(eq + 1);
        else if (text) items[text] = '';
        cursor += 1 + length;
      }
      data = items;
    } else if (type === TYPE.A && rdlength === 4) {
      data = Array.from(buffer.slice(rdStart, rdStart + 4)).join('.');
    } else if (type === TYPE.AAAA && rdlength === 16) {
      const groups = [];
      for (let g = 0; g < 16; g += 2) groups.push(buffer.readUInt16BE(rdStart + g).toString(16));
      data = groups.join(':');
    } else {
      data = buffer.slice(rdStart, rdEnd).toString('hex');
    }

    records.push({ section, name, type, class: klass, ttl, data });
    offset = rdEnd;
  }
  return { id, flags, records };
}

const DEFAULT_SERVICES = [
  '_googlecast._tcp.local',
  '_airplay._tcp.local',
  '_raop._tcp.local',
  '_http._tcp.local',
  '_androidtvremote2._tcp.local',
  '_hap._tcp.local',
  '_home-assistant._tcp.local',
  '_printer._tcp.local',
];

/**
 * Send mDNS questions and collect answers for `durationMs`.
 * Resolves with a flat list of {service, record} entries.
 */
function queryMdns(options) {
  const opts = options || {};
  const services = opts.services || DEFAULT_SERVICES;
  const durationMs = opts.durationMs || 3000;
  return new Promise((resolve) => {
    const findings = [];
    let socket;
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      resolve({ findings: [], error: 'mDNS socket unavailable' });
      return;
    }
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve({ findings });
    }, durationMs);

    socket.on('message', (message, rinfo) => {
      let packet;
      try {
        packet = decodePacket(message);
      } catch {
        return;
      }
      for (const record of packet.records) {
        if (record.section === 'question') continue;
        if (record.type !== TYPE.A && record.type !== TYPE.AAAA) continue;
        findings.push({ service: record.name, address: record.data, ttl: record.ttl, source: rinfo.address });
      }
      // SRV/TXT carry the hostname and service instance; keep them too.
      for (const record of packet.records) {
        if (record.section === 'question') continue;
        if (record.type !== TYPE.SRV && record.type !== TYPE.PTR && record.type !== TYPE.TXT) continue;
        findings.push({ service: record.name, type: record.type, data: record.data, source: rinfo.address });
      }
    });

    socket.on('error', () => {
      clearTimeout(timer);
      resolve({ findings, error: 'mDNS socket error' });
    });

    socket.bind(() => {
      try {
        socket.addMembership('224.0.0.251');
      } catch {
        /* membership may fail on some adapters; the query still works */
      }
      for (const service of services) {
        try {
          const packet = encodeQuery(service, TYPE.PTR);
          socket.send(packet, 0, packet.length, 5353, '224.0.0.251', () => {});
        } catch {
          /* skip an unencodable service name */
        }
      }
    });
  });
}

module.exports = { TYPE, encodeName, encodeQuery, decodePacket, queryMdns, DEFAULT_SERVICES };
