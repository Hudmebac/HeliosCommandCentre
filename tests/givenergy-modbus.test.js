'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const modbus = require('../src/main/givenergy-modbus');

/* Captured from the real inverter (FA2411G150, dongle WH2411G150) on this LAN:
   evening, battery near reserve, importing from the grid. */
const IR0 = [
  1, 293, 317, 4280, 0, 2401, 2, 44284, 0, 0, 6, 1, 44889, 4985, 2, 2824, 195, 15, 0, 15,
  0, 0, 45462, 0, 65509, 21, 803, 1, 2125, 0, 61389, 0, 2, 10930, 0, 4, 0, 28, 0, 0,
  0, 422, 4120, 4173, 50, 2, 20301, 0, 16585, 1, 5128, 0, 0, 2403, 4990, 415, 260, 0, 1738, 10,
];
const HR0 = [
  8195, 3, 2084, 0, 0, 36000, 3600, 1, 16712, 12852, 12853, 18226, 14133, 17985, 12852, 12593,
  18225, 13616, 4009, 318, 0, 318, 2, 0, 49152, 66, 6000, 0, 0, 0, 17, 1, 4, 7, 140, 26,
  12, 3, 21, 2, 46, 0, 0, 0, 0, 0, 101, 1, 0, 0, 100, 0, 0, 1, 1, 372, 1930, 2030, 1, 1,
];
const IR180 = new Array(60).fill(0);

test('the request frame matches the GivEnergy dongle layout', () => {
  const frame = modbus.buildRequest(0, 60, 4);
  assert.equal(frame.length, 34);
  assert.equal(frame.readUInt16BE(0), 0x5959);
  assert.equal(frame.readUInt16BE(2), 0x0001);
  assert.equal(frame.readUInt16BE(4), 28); // pdu length + 2
  assert.equal(frame[6], 0x01);
  assert.equal(frame[7], 0x02);
  assert.equal(frame.subarray(8, 18).toString('ascii'), '**********');
  assert.deepEqual([...frame.subarray(18, 26)], [0, 0, 0, 0, 0, 0, 0, 8]);
  assert.equal(frame[26], 0x11);
  assert.equal(frame[27], 0x04);
  assert.equal(frame.readUInt16BE(28), 0);
  assert.equal(frame.readUInt16BE(30), 60);
  // The CRC covers the address, function, base and count, then swaps bytes.
  const crc = modbus.crc16(Buffer.from([0x11, 0x04, 0, 0, 0, 60]));
  assert.equal(frame[32], crc & 0xff);
  assert.equal(frame[33], crc >> 8);
});

test('local registers decode to the same numbers the portal shows', () => {
  const reading = modbus.decodeSnapshot({
    host: '192.168.0.253',
    port: 8899,
    ir0: IR0,
    hr0: HR0,
    ir180: IR180,
    inverter: 'FA2411G150',
    dongle: 'WH2411G150',
  });

  assert.equal(reading.ok, true);
  assert.equal(reading.source, 'local modbus');
  assert.equal(reading.inverter.serial, 'FA2411G150');
  assert.equal(reading.solar.kw, 0);
  assert.equal(reading.home.kw, 4.12);
  // Grid CT is negative while importing: the display is unsigned.
  assert.equal(reading.grid.flow, 'importing');
  assert.equal(reading.grid.kw, 4.15);
  assert.equal(reading.battery.percent, 10);
  assert.equal(reading.battery.flow, 'idle');
  assert.equal(reading.battery.kw, 0);
  assert.equal(reading.battery.capacityKWh, 19.05);
  assert.ok(Math.abs(reading.battery.energyKWh - 1.91) < 0.01);
  assert.equal(reading.today.solar, 5);
  assert.equal(reading.today.gridImport, 80.3);
  assert.equal(reading.today.gridExport, 2.1);
  assert.equal(reading.today.acCharge, 0.4);
  assert.equal(reading.today.batteryDischarge, 2.8);
  assert.equal(reading.today.consumption, 82.8);
  assert.equal(reading.alerts.length, 1);
  assert.match(reading.alerts[0].message, /4\.15 kW/);
  assert.equal(reading.ev, null);
});

test('a host that answers with nonsense is rejected, not shown', () => {
  const wrong = IR0.slice();
  wrong[59] = 4321; // "state of charge" that cannot be a percentage
  const reading = modbus.decodeSnapshot({ host: '192.168.0.9', ir0: wrong, hr0: HR0, ir180: IR180 });
  assert.equal(reading.ok, false);
  assert.match(reading.error, /do not look like a GivEnergy inverter/);

  const short = modbus.decodeSnapshot({ host: '192.168.0.9', ir0: IR0.slice(0, 12) });
  assert.equal(short.ok, false);
  assert.match(short.error, /12 of 60 input registers/);
});

test('an unset address and an unreachable one both report plainly', async () => {
  const unset = await modbus.readLocal({ host: '192.0.2.1', timeoutMs: 400, log: () => {} });
  assert.equal(unset.ok, false);
  assert.match(unset.error, /unreachable|did not answer/);
});

test('a sweep reports what it is doing while it runs', async () => {
  const events = [];
  const fakeNetwork = {
    localNetworks: () => [{ cidr: '192.168.0.0/24' }],
    expandCidr: () => ['192.168.0.1', '192.168.0.2', '192.168.0.3'],
    tcpProbe: async () => ({ open: false }),
    mapLimit: async (items, limit, worker) => Promise.all(items.map(worker)),
  };
  const result = await modbus.discoverLocal({
    netprobe: fakeNetwork,
    onProgress: (event) => events.push(event),
  });
  assert.equal(result.ok, false);
  assert.equal(events[0].phase, 'scan');
  assert.equal(events[0].total, 3);
  assert.ok(events.some((event) => event.phase === 'scan' && event.done === 3));
  assert.ok(events.some((event) => event.phase === 'empty'));
});

test('a write frame carries the register and its value with the same crc', () => {
  const frame = modbus.buildPdu(0x06, 94, 2300);
  assert.equal(frame.length, 34);
  assert.equal(frame.readUInt16BE(0), 0x5959);
  assert.equal(frame.readUInt16BE(4), (frame.length - 8) + 2);
  assert.equal(frame[26], 0x11);
  assert.equal(frame[27], 0x06);
  assert.equal(frame.readUInt16BE(28), 94);
  assert.equal(frame.readUInt16BE(30), 2300);
  const crc = modbus.crc16(Buffer.from([0x11, 0x06, 0, 94, (2300 >> 8) & 0xff, 2300 & 0xff]));
  assert.equal(frame[32], crc & 0xff);
  assert.equal(frame[33], crc >> 8);
});

test('slot times travel as hhmm, as the inverter reports them', () => {
  // Read off the real inverter: HR 94/95 = 2300 / 600, the known Timed Charge.
  assert.equal(modbus.timeToRegister('23:00'), 2300);
  assert.equal(modbus.timeToRegister('06:00'), 600);
  assert.equal(modbus.registerToTime(2300), '23:00');
  assert.equal(modbus.registerToTime(600), '06:00');
  assert.equal(modbus.registerToTime(30600), null);
  assert.equal(modbus.timeToRegister('24:00'), null);
  assert.equal(modbus.timeToRegister('00:60'), null);
});

test('the reboot register is refused without touching the network', async () => {
  const result = await modbus.writeRegister('192.0.2.1', { register: 163, value: 1, timeoutMs: 1 });
  assert.equal(result.ok, false);
  assert.match(result.error, /reboots the inverter/);
});
