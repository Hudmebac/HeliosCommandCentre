'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAuditLog, redact } = require('../src/main/audit');

function tempLog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-audit-'));
  return createAuditLog({ file: path.join(dir, 'audit.log.jsonl') });
}

test('audit entries are appended and returned newest first', () => {
  const log = tempLog();
  log.append({ action: 'device.add', target: 'dev_1', role: 'owner', result: 'ok' });
  log.append({ action: 'device.remove', target: 'dev_1', role: 'owner', result: 'ok' });
  const rows = log.tail(10);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].action, 'device.remove');
});

test('secrets are redacted before they reach disk', () => {
  const log = tempLog();
  log.append({ action: 'credential.set', detail: { password: 'hunter2', token: 'abc', nested: { secret: 'x' }, url: 'http://a' } });
  const text = fs.readFileSync(log.file, 'utf8');
  assert.ok(!text.includes('hunter2'));
  assert.ok(!text.includes('abc'));
  assert.ok(text.includes('[redacted]'));
  assert.ok(text.includes('http://a'));
});

test('redact handles arrays and deep objects', () => {
  const result = redact({ list: [{ apiKey: 'k' }, 'ok'], keep: 1 });
  assert.equal(result.list[0].apiKey, '[redacted]');
  assert.equal(result.list[1], 'ok');
  assert.equal(result.keep, 1);
});

test('search filters across fields', () => {
  const log = tempLog();
  log.append({ action: 'device.command.power-off', target: 'living room tv' });
  log.append({ action: 'dashboard.create', target: 'security' });
  assert.equal(log.search('power-off').length, 1);
  assert.equal(log.search('SECURITY').length, 1);
  assert.equal(log.search('nothing').length, 0);
});
