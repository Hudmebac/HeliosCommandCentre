'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUsageLog } = require('../src/main/givenergy-usage');
const { createGivEnergyClient } = require('../src/main/givenergy');

const secrets = {
  available: () => true,
  diagnose: () => ({ encryptionAvailable: true, backend: 'Windows DPAPI (safeStorage)', entries: 0 }),
  get: () => null,
  set: () => ({ id: 'givenergy-api-key', label: 'GivEnergy API key', updatedAt: '2026-12-04T08:00:00.000Z' }),
  remove: () => false,
};

/* No LAN inverter and no token: only the log can answer. */
const offline = { readLocal: async () => ({ ok: false, error: 'no local inverter in this test' }) };

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-usage-'));
  return path.join(dir, 'givenergy-usage.json');
}

const at = (day, hour, minute) => new Date(2026, 11, day, hour, minute, 0);

test('usage log: the change between readings lands in the half hour it was seen in', () => {
  const file = tempFile();
  const log = createUsageLog({ file });
  assert.equal(log.record({ at: at(4, 0, 0), gridImport: 0, gridExport: 0 }), false, 'the first reading of a day has nothing to diff');
  assert.equal(log.record({ at: at(4, 23, 29), gridImport: 1.2, gridExport: 0 }), true);
  assert.equal(log.record({ at: at(4, 23, 45), gridImport: 2, gridExport: 0.5 }), true);

  const halves = log.halfHours('2026-12-04');
  assert.equal(halves.length, 48);
  assert.equal(halves[46].from, '23:00');
  assert.equal(halves[46].importKwh, 1.2);
  assert.equal(halves[47].importKwh, 0.8);
  assert.equal(halves[47].exportKwh, 0.5);
  assert.equal(halves[45].known, false);

  const coverage = log.coverage('2026-12-04');
  assert.equal(coverage.importedKwh, 2);
  assert.equal(coverage.totalKwh, 2);
  assert.equal(coverage.share, 1);

  /* The log is written as it goes, so a restart keeps the day. */
  const reread = createUsageLog({ file });
  assert.equal(reread.halfHours('2026-12-04')[46].importKwh, 1.2);
});

test('usage log: midnight restarts the counters, so no delta crosses the day', () => {
  const log = createUsageLog({ file: tempFile() });
  log.record({ at: at(4, 23, 59), gridImport: 10, gridExport: 1 });
  assert.equal(log.record({ at: at(5, 0, 1), gridImport: 0.4, gridExport: 0 }), false, 'a counter that went back is a new day, not a negative shift');
  assert.equal(log.coverage('2026-12-05').importedKwh, 0);
  assert.equal(log.record({ at: at(5, 0, 30), gridImport: 0.9, gridExport: 0 }), true);
  assert.equal(log.halfHours('2026-12-05')[1].importKwh, 0.5);
});

test('local split: the log prices each slot from the LAN counters, with no key and no call', async () => {
  const usage = createUsageLog({ file: tempFile() });
  usage.record({ at: at(4, 0, 0), gridImport: 0, gridExport: 0 });
  usage.record({ at: at(4, 0, 30), gridImport: 0.5, gridExport: 0 });
  usage.record({ at: at(4, 2, 30), gridImport: 3.5, gridExport: 0 });
  usage.record({ at: at(4, 8, 0), gridImport: 4.5, gridExport: 0.2 });
  const client = createGivEnergyClient({ secrets, local: offline, usage });

  const split = await client.localUsage({
    from: '2026-12-04',
    to: '2026-12-04',
    import: [
      { name: 'Cheap', from: '23:00', to: '06:00', pencePerKwh: 7 },
      { name: 'Day', from: '06:00', to: '23:00', pencePerKwh: 29 },
    ],
    export: [{ name: 'SEG', from: '', to: '', pencePerKwh: 15 }],
  });

  assert.equal(split.source, 'local');
  assert.deepEqual(split.importKwh, [3.5, 1]);
  assert.deepEqual(split.exportKwh, [0.2]);
  assert.equal(split.importedKwh, 4.5);
  assert.equal(split.complete, true);
  assert.match(split.note, /no cloud call/);

  const flows = await client.flowUsage({
    from: '2026-12-04',
    to: '2026-12-04',
    import: [{ name: 'Cheap', from: '23:00', to: '06:00', pencePerKwh: 7 }],
    export: [],
  });
  assert.equal(flows.source, 'local', 'a complete day needs no cloud read, even with no token');
  assert.deepEqual(flows.importKwh, [3.5]);
});

test('portal split: minute rows of the counters split the day by slot without a token', async () => {
  const rows = [
    { time: '2026-12-04 00:00:31', imported: 0, exported: 0 },
    { time: '2026-12-04 00:01:04', imported: 0.4, exported: 0 },
    { time: '2026-12-04 02:30:20', imported: 3.4, exported: 0.1 },
    { time: '2026-12-04 08:20:19', imported: 4.6, exported: 0.2 },
  ];
  const portal = { data: async ({ serial, date }) => (serial === 'FA2411G150' && date === '2026-12-04' ? rows : []) };
  const local = {
    readLocal: async () => ({ ok: true, inverter: 'FA2411G150', today: { gridImport: 4.6, gridExport: 0.2 } }),
  };
  const client = createGivEnergyClient({ secrets, local, portal });
  await client.read();

  const values = {
    from: '2026-12-04',
    to: '2026-12-04',
    import: [
      { name: 'Cheap', from: '23:00', to: '06:00', pencePerKwh: 7 },
      { name: 'Day', from: '06:00', to: '23:00', pencePerKwh: 29 },
    ],
    export: [{ name: 'SEG', from: '', to: '', pencePerKwh: 15 }],
  };

  const split = await client.portalUsage(values);
  assert.equal(split.source, 'portal');
  assert.deepEqual(split.importKwh, [3.4, 1.2], 'the cheap window holds what the counters gained there');
  assert.deepEqual(split.exportKwh, [0.2]);
  assert.equal(split.importedKwh, 4.6);
  assert.match(split.note, /no token/);

  /* The portal costs nothing, so it answers before the cloud is asked. */
  const flows = await client.flowUsage(values);
  assert.equal(flows.source, 'portal');
});

test('local split: a day the log only partly saw says how much it missed', async () => {
  const usage = createUsageLog({ file: tempFile() });
  usage.record({ at: at(4, 8, 0), gridImport: 6, gridExport: 0 });
  usage.record({ at: at(4, 8, 30), gridImport: 8, gridExport: 0 });
  const client = createGivEnergyClient({ secrets, local: offline, usage });

  const split = await client.localUsage({
    from: '2026-12-04',
    to: '2026-12-04',
    import: [{ name: 'Day', from: '', to: '', pencePerKwh: 29 }],
    export: [],
  });

  assert.equal(split.complete, false);
  assert.equal(split.points, 1);
  assert.equal(split.importedKwh, 2);
  assert.match(split.note, /2026-12-04 only — 6 kWh of the inverter's day was not seen/);
});
