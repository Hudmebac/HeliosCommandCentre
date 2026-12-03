'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeName, encodeQuery, decodePacket } = require('../src/main/mdns');

test('names encode with length-prefixed labels and a root terminator', () => {
  const encoded = encodeName('_http._tcp.local');
  assert.equal(encoded[0], 5);
  assert.equal(encoded.toString('utf8', 1, 6), '_http');
  assert.equal(encoded[encoded.length - 1], 0);
});

test('a query decodes into a question record', () => {
  const packet = decodePacket(encodeQuery('_googlecast._tcp.local', 12));
  assert.equal(packet.records.length, 1);
  assert.equal(packet.records[0].name, '_googlecast._tcp.local');
  assert.equal(packet.records[0].section, 'question');
});

function record(nameBuffer, type, rdata) {
  const header = Buffer.alloc(10);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(1, 2);
  header.writeUInt32BE(120, 4);
  header.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([nameBuffer, header, rdata]);
}

test('name compression pointers resolve for PTR and A records', () => {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(2, 6);
  const serviceName = encodeName('_http._tcp.local');
  const instance = encodeName('printer._http._tcp.local');
  const ptr = record(serviceName, 12, instance);
  const pointer = Buffer.from([0xc0, 0x0c]);
  const answer = record(pointer, 1, Buffer.from([192, 168, 1, 42]));
  const decoded = decodePacket(Buffer.concat([header, ptr, answer]));
  assert.equal(decoded.records.length, 2);
  assert.equal(decoded.records[0].data, 'printer._http._tcp.local');
  assert.equal(decoded.records[1].name, '_http._tcp.local');
  assert.equal(decoded.records[1].data, '192.168.1.42');
});

test('TXT records decode into key/value pairs', () => {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 6);
  const first = Buffer.from('path=/');
  const second = Buffer.from('a=b');
  const txt = Buffer.concat([Buffer.from([first.length]), first, Buffer.from([second.length]), second]);
  const decoded = decodePacket(Buffer.concat([header, record(encodeName('x.local'), 16, txt)]));
  assert.equal(decoded.records[0].data.path, '/');
  assert.equal(decoded.records[0].data.a, 'b');
});

test('garbage input does not throw', () => {
  assert.doesNotThrow(() => decodePacket(Buffer.from([1, 2, 3])));
  assert.doesNotThrow(() => decodePacket(Buffer.alloc(0)));
});
