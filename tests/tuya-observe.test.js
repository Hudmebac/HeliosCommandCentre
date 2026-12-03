'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const observe = require('../src/main/tuya-observe');

const KEY = '0123456789abcdef';

/** A device-shaped frame: 4-byte return code, AES block, CRC32, suffix. */
function deviceFrame(command, payload, key) {
  const cipher = crypto.createCipheriv('aes-128-ecb', Buffer.from(key || KEY, 'utf8'), null);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(payload, 'utf8')), cipher.final()]);
  const body = Buffer.concat([Buffer.alloc(4), encrypted]);
  const header = Buffer.alloc(16);
  header.writeUInt32BE(observe.PREFIX, 0);
  header.writeUInt32BE(7, 4);
  header.writeUInt32BE(command, 8);
  header.writeUInt32BE(body.length + 8, 12);
  const signed = Buffer.concat([header, body]);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32BE(observe.crc32(signed), 0);
  trailer.writeUInt32BE(observe.SUFFIX, 4);
  return Buffer.concat([signed, trailer]);
}

test('inspectFrame validates the transport of a device-shaped frame', () => {
  const frame = deviceFrame(0x13, '{"dps":{"1":true}}');
  const result = observe.inspectFrame(frame);
  assert.equal(result.ok, true);
  assert.equal(result.prefix, true);
  assert.equal(result.cmdHex, '0x13');
  assert.equal(result.returnCode, 0);
  assert.equal(result.crcOk, true);
  assert.equal(result.suffixOk, true);
  assert.equal(result.aesAligned, true);
  assert.equal(result.total, frame.length);
});

test('inspectFrame reports a corrupted frame instead of claiming success', () => {
  const frame = deviceFrame(0x23, '{"dps":{"1":false,"3":40}}');
  frame[20] ^= 0xff;
  const result = observe.inspectFrame(frame);
  assert.equal(result.ok, false);
  assert.equal(result.crcOk, false);
});

test('inspectFrame rejects a non-Tuya prefix and a short buffer', () => {
  assert.equal(observe.inspectFrame(Buffer.from('GET / HTTP/1.1')).ok, false);
  assert.match(observe.inspectFrame(Buffer.alloc(8)).reason, /16-byte header/);
  const frame = deviceFrame(0x08, '{}');
  assert.match(observe.inspectFrame(frame.subarray(0, 20)).reason, /incomplete/);
});

test('capture returns a bounded, serialisable report', async () => {
  const report = await observe.capture({ durationMs: 1200, ports: [6666] });
  assert.equal(report.durationMs, 1200);
  assert.ok(Array.isArray(report.frames));
  assert.ok(Array.isArray(report.sources));
  assert.ok(report.summary && typeof report.summary.frames === 'number');
  assert.equal(typeof JSON.stringify(report), 'string');
});
