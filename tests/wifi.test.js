'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWifiLog, parseCsv, DEFAULT_DIR, FILE_NAME } = require('../src/main/wifi');

const HEADER =
  'date,time,run,snapshot,phase,ssid,band,channel,phy_mbps,rssi_dbm,signal,t1,t4,t8,ping_hub_ms,ping_net_ms';

function folderWith(rows) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-wifi-'));
  fs.writeFileSync(path.join(folder, FILE_NAME), `${HEADER}\r\n${rows.join('\r\n')}\r\n`, 'utf8');
  return folder;
}

test('csv: a quoted phase keeps its comma and a BOM is ignored', () => {
  const table = parseCsv(
    `\uFEFF${HEADER}\n2026-12-04,08:10,r1,r1,"Day 2, evening","Home 5G",5GHz,44,433,-52,0.79,210.5,388.2,455.1,3,12\n`
  );
  assert.equal(table.length, 2);
  assert.equal(table[1][4], 'Day 2, evening');
  assert.equal(table[1][5], 'Home 5G');
  assert.equal(table[1].length, 16);
});

test('read: rows are ordered, numbers parsed and a blank column stays unknown', () => {
  const folder = folderWith([
    '2026-12-04,08:10,r2,r2,"Day 2",net,5GHz,44,433,-52,0.79,210,388,455,3,12',
    '2026-12-04,06:10,r1,r1,"Day 1",net,2.4GHz,6,144,-61,0.6,,120,,4,',
  ]);
  const wifi = createWifiLog({});
  const history = wifi.read({ dir: folder });

  assert.equal(history.ok, true);
  assert.equal(history.rows.length, 2);
  assert.equal(history.latest.at, '2026-12-04T08:10');
  assert.equal(history.latest.channel, 44);
  assert.equal(history.latest.phyMbps, 433);
  assert.equal(history.previous.t1, null, 'a blank column is unknown, not zero');
  assert.equal(history.previous.t4, 120);
  assert.equal(history.deltas.t4, 268);
  assert.equal(history.deltas.t1, null, 'a delta needs both runs');
  assert.equal(history.best.t4.value, 388);
  assert.equal(history.best.t4.phase, 'Day 2');
  assert.equal(history.averages.t4, 254, 'the average skips the missing figure rather than counting it as zero');
  assert.equal(history.series.length, 2);
  assert.equal(history.folder, folder);
});

test('read: each series point carries its time, latency and signal for the charts', () => {
  const folder = folderWith([
    '2026-12-04,08:10,r2,r2,"Day 2",net,5GHz,44,433,-52,0.79,210,388,455,3,12',
    '2026-12-04,06:10,r1,r1,"Day 1",net,2.4GHz,6,144,-61,0.6,,120,,4,',
  ]);
  const history = createWifiLog({}).read({ dir: folder });
  const point = history.series[history.series.length - 1];
  assert.equal(point.at, '2026-12-04T08:10');
  assert.equal(point.phase, 'Day 2');
  assert.equal(point.pingHubMs, 3);
  assert.equal(point.pingNetMs, 12);
  assert.equal(point.phyMbps, 433);
  assert.equal(point.signal, 0.79);
  assert.equal(point.t4, 388);
});

test('read: a missing log is reported with its folder and never created', () => {
  const folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'helios-wifi-')), 'not-there');
  const history = createWifiLog({}).read({ dir: folder });

  assert.equal(history.ok, false);
  assert.equal(history.missing, true);
  assert.match(history.error, /wifi-history\.csv/);
  assert.match(history.hint, /log-wifi\.sh/);
  assert.equal(fs.existsSync(path.join(folder, FILE_NAME)), false);
});

test('read: a header with no runs is not an error', () => {
  const history = createWifiLog({}).read({ dir: folderWith([]) });

  assert.equal(history.ok, true);
  assert.equal(history.latest, null);
  assert.equal(history.rows.length, 0);
  assert.match(history.hint, /log-wifi\.sh/);
});

test('read: the default folder is the Home Wifi folder and the folder survives a bad value', () => {
  const wifi = createWifiLog({});
  assert.equal(wifi.defaultDir, DEFAULT_DIR);
  assert.equal(DEFAULT_DIR, 'F:\\Home Wifi');
  assert.equal(wifi.read({ dir: '   ' }).folder, DEFAULT_DIR);
});
