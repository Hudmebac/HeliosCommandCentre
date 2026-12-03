'use strict';
/**
 * GivEnergy local Modbus TCP client (read-only).
 *
 * The inverter's Wi-Fi/Ethernet dongle speaks GivEnergy's Modbus variant on
 * port 8899: a normal MBAP header (tid 0x5959, pid 0x0001, uid 0x01, fid 0x02),
 * then a 10-byte dongle serial, an 8-byte padding word, the device address,
 * the real function code, the register block, and a CRC-16/Modbus over the six
 * function bytes. Responses carry the inverter serial after the address.
 *
 * This module only ever sends function 0x04 (read input registers) and 0x03
 * (read holding registers). It never writes a register, so it cannot change a
 * schedule, a mode or a battery limit.
 *
 * Register numbers are the published givenergy-modbus map:
 *   IR 17/19 PV energy today per string, IR 18/20 PV power per string,
 *   IR 25/26 grid export/import today, IR 30 grid CT power (+ve export),
 *   IR 35 AC charge today, IR 36/37 battery charge/discharge today (alt 1),
 *   IR 42 house load, IR 44 PV generation today, IR 50 battery voltage,
 *   IR 52 battery power (+ve discharge), IR 59 battery state of charge,
 *   IR 182/183 battery discharge/charge today (alt 2), HR 55 capacity in Ah.
 */
const net = require('node:net');
const netprobe = require('./netprobe');

const PORT = 8899;
const ADDRESS = 0x11;
const BLOCK = 60;
const TIMEOUT_MS = 6000;
/** Nominal LV pack voltage, used only to turn Ah into kWh. */
const NOMINAL_BATTERY_VOLTS = 51.2;
const HIGH_CONSUMPTION_KW = 2.5;
const GRID_IDLE_THRESHOLD_W = 50;
const BATTERY_IDLE_THRESHOLD_W = 20;

function crc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc & 0xffff;
}

function buildRequest(base, count, functionCode) {
  const body = Buffer.from([ADDRESS, functionCode, base >> 8, base & 0xff, count >> 8, count & 0xff]);
  const crc = crc16(body);
  const swapped = ((crc & 0xff) << 8) | (crc >> 8);
  const pdu = Buffer.concat([
    Buffer.from('**********', 'ascii'),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 8]),
    body,
    Buffer.from([swapped >> 8, swapped & 0xff]),
  ]);
  return Buffer.concat([
    Buffer.from([0x59, 0x59, 0x00, 0x01, (pdu.length + 2) >> 8, (pdu.length + 2) & 0xff, 0x01, 0x02]),
    pdu,
  ]);
}

/** One request/response exchange. Read-only by construction. */
function readBlock(host, options) {
  const opts = options || {};
  const port = Number(opts.port) || PORT;
  const base = Number(opts.base) || 0;
  const count = Number(opts.count) || BLOCK;
  const functionCode = opts.functionCode === 3 ? 3 : 4;
  const timeoutMs = Number(opts.timeoutMs) || TIMEOUT_MS;

  return new Promise((resolve) => {
    if (!host) {
      resolve({ ok: false, error: 'no inverter address set' });
      return;
    }
    const socket = net.connect({ host, port });
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => socket.write(buildRequest(base, count, functionCode)));
    socket.on('timeout', () => finish({ ok: false, error: `${host}:${port} did not answer in ${timeoutMs} ms` }));
    socket.on('error', (error) => finish({ ok: false, error: `${host}:${port} ${error.code || error.message}` }));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 8) return;
      if (buffer.readUInt16BE(0) !== 0x5959) {
        finish({ ok: false, error: `${host}:${port} is not a GivEnergy dongle (unexpected frame)` });
        return;
      }
      const total = 8 + buffer.readUInt16BE(4) - 2;
      if (total < 36) {
        finish({ ok: false, error: `${host}:${port} sent a short frame` });
        return;
      }
      if (buffer.length < total) return;
      const pdu = buffer.subarray(8, total);
      const got = pdu.readUInt16BE(32);
      if (14 + got * 2 > pdu.length) {
        finish({ ok: false, error: `${host}:${port} sent a truncated register block` });
        return;
      }
      const registers = [];
      for (let index = 0; index < got; index += 1) registers.push(pdu.readUInt16BE(34 + index * 2));
      finish({
        ok: true,
        registers,
        base,
        functionCode,
        dongle: pdu.subarray(0, 10).toString('ascii').trim(),
        inverter: pdu.subarray(20, 30).toString('ascii').trim(),
      });
    });
  });
}

function signed(value) {
  return value > 0x7fff ? value - 0x10000 : value;
}

function toKwh(deci) {
  const number = Number(deci);
  return Number.isFinite(number) ? Number((number / 10).toFixed(1)) : null;
}

function toKw(watts) {
  const number = Number(watts);
  return Number.isFinite(number) ? Number((number / 1000).toFixed(2)) : null;
}

function flowOf(watts, threshold, positive, negative) {
  if (watts > threshold) return positive;
  if (watts < -threshold) return negative;
  return 'idle';
}

/**
 * Turn raw register blocks into the same shape the cloud client returns, so the
 * view does not care which transport answered.
 */
function decodeSnapshot(input) {
  const ir = input.ir0 || [];
  const hr = input.hr0 || [];
  const alt = input.ir180 || [];
  const host = input.host || '';
  const fetchedAt = input.fetchedAt || new Date().toISOString();

  if (ir.length < BLOCK) {
    return {
      ok: false,
      configured: true,
      fetchedAt,
      error: `${host} answered but returned ${ir.length} of ${BLOCK} input registers.`,
    };
  }

  const soc = Number(ir[59]);
  const volts = Number(ir[50]) / 100;
  if (!(soc >= 0 && soc <= 100) || !(volts >= 20 && volts <= 600)) {
    return {
      ok: false,
      configured: true,
      fetchedAt,
      error: `${host} answered on port ${input.port || PORT}, but the registers do not look like a GivEnergy inverter (SOC ${soc}, battery ${volts} V).`,
    };
  }

  const pvWatts = (Number(ir[18]) || 0) + (Number(ir[20]) || 0);
  const gridWatts = signed(Number(ir[30]) || 0);
  const loadWatts = Number(ir[42]) || 0;
  const batteryWatts = signed(Number(ir[52]) || 0);

  const capacityAh = hr.length >= BLOCK && Number(hr[55]) >= 20 && Number(hr[55]) <= 1200 ? Number(hr[55]) : null;
  const capacityKWh = capacityAh === null ? null : Number(((capacityAh * NOMINAL_BATTERY_VOLTS) / 1000).toFixed(2));
  const energyKWh = capacityKWh === null ? null : Number(((soc / 100) * capacityKWh).toFixed(2));

  const stringsToday = (Number(ir[17]) || 0) + (Number(ir[19]) || 0);
  const solarToday = toKwh(Number(ir[44]) > 0 ? ir[44] : stringsToday);
  const importToday = toKwh(ir[26]);
  const exportToday = toKwh(ir[25]);
  const acChargeToday = toKwh(ir[35]);
  const chargeToday = toKwh(Math.max(Number(ir[36]) || 0, Number(alt[3]) || 0));
  const dischargeToday = toKwh(Math.max(Number(ir[37]) || 0, Number(alt[2]) || 0));

  /* The portal derives consumption rather than reading a register: the GE app uses
     PV + grid import − grid export − AC charge. */
  const consumptionToday =
    solarToday === null || importToday === null || exportToday === null || acChargeToday === null
      ? null
      : Number(Math.max(0, solarToday + importToday - exportToday - acChargeToday).toFixed(1));

  const grid = {
    kw: toKw(Math.abs(gridWatts)),
    flow: flowOf(gridWatts, GRID_IDLE_THRESHOLD_W, 'exporting', 'importing'),
  };
  const battery = {
    percent: soc,
    kw: toKw(batteryWatts),
    flow: flowOf(batteryWatts, BATTERY_IDLE_THRESHOLD_W, 'discharging', 'charging'),
    energyKWh,
    capacityKWh,
  };

  const alerts = [];
  if (grid.flow === 'importing' && grid.kw !== null && grid.kw > HIGH_CONSUMPTION_KW) {
    alerts.push({
      severity: 'warning',
      message: `Importing ${grid.kw} kW from the grid — above the ${HIGH_CONSUMPTION_KW} kW threshold.`,
    });
  }

  return {
    ok: true,
    configured: true,
    readOnly: true,
    source: 'local modbus',
    host,
    port: Number(input.port) || PORT,
    fetchedAt,
    apiTime: null,
    inverter: {
      serial: input.inverter || '',
      dongle: input.dongle || '',
      model: null,
    },
    solar: { kw: toKw(pvWatts) },
    home: { kw: toKw(loadWatts) },
    battery,
    grid,
    ev: null,
    today: {
      solar: solarToday,
      gridImport: importToday,
      gridExport: exportToday,
      batteryCharge: chargeToday,
      batteryDischarge: dischargeToday,
      consumption: consumptionToday,
      evCharge: null,
      acCharge: acChargeToday,
    },
    alerts,
  };
}

/**
 * Read one inverter over Modbus TCP. Two exchanges normally: the input block
 * with every live value, and the holding block with battery capacity.
 */
async function readLocal(options) {
  const opts = options || {};
  const log = opts.log || (() => {});
  const progress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const fetchedAt = new Date().toISOString();
  let host = String(opts.host || '').trim();
  let discovered = false;

  if (!host) {
    const found = await discoverLocal({ log, onProgress: progress, netprobe: opts.netprobe });
    if (!found.ok) return { ok: false, configured: true, fetchedAt, error: found.error };
    host = found.host;
    discovered = true;
    log(`givenergy: found the inverter at ${host}`);
    progress({ phase: 'found', host, message: `Found the inverter at ${host}` });
  } else {
    progress({ phase: 'read', host, message: `Reading ${host}` });
  }

  const port = Number(opts.port) || PORT;
  const timeoutMs = Number(opts.timeoutMs) || TIMEOUT_MS;
  const ir0 = await readBlock(host, { port, base: 0, count: BLOCK, functionCode: 4, timeoutMs });
  if (!ir0.ok) {
    return {
      ok: false,
      configured: true,
      fetchedAt,
      error: `Local inverter ${host} is unreachable: ${ir0.error}. Check the dongle is powered and on the same network.`,
    };
  }

  const hr0 = await readBlock(host, { port, base: 0, count: BLOCK, functionCode: 3, timeoutMs });

  /* Some models keep today's battery totals in the alt-2 block instead. */
  let ir180 = { ok: false, registers: [] };
  if (!(Number(ir0.registers[36]) > 0 || Number(ir0.registers[37]) > 0)) {
    ir180 = await readBlock(host, { port, base: 180, count: BLOCK, functionCode: 4, timeoutMs });
  }

  const snapshot = decodeSnapshot({
    host,
    port,
    fetchedAt,
    ir0: ir0.registers,
    hr0: hr0.ok ? hr0.registers : [],
    ir180: ir180.ok ? ir180.registers : [],
    inverter: ir0.inverter,
    dongle: ir0.dongle,
  });
  if (snapshot.ok && discovered) snapshot.discovered = true;
  return snapshot;
}

/** Scan this PC's local /24 for a dongle answering on 8899. */
async function discoverLocal(options) {
  const opts = options || {};
  const log = opts.log || (() => {});
  const probeApi = opts.netprobe || netprobe;
  const progress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const networks = probeApi.localNetworks() || [];
  const network = networks[0];
  if (!network || !network.cidr) {
    const error = 'No local IPv4 network to scan; set the inverter address by hand.';
    progress({ phase: 'failed', message: error });
    return { ok: false, error };
  }
  const hosts = probeApi.expandCidr(network.cidr, 254) || [];
  if (!hosts.length) {
    const error = `Could not expand ${network.cidr} into host addresses.`;
    progress({ phase: 'failed', message: error });
    return { ok: false, error };
  }
  log(`givenergy: scanning ${hosts.length} addresses in ${network.cidr} for port ${PORT}`);

  /* Report the sweep as it runs, so a 254-address scan does not look hung. */
  const total = hosts.length;
  let done = 0;
  progress({ phase: 'scan', done: 0, total, cidr: network.cidr, message: `Scanning ${total} addresses in ${network.cidr} for port ${PORT}` });
  const results = await probeApi.mapLimit(hosts, 48, async (host) => {
    const probe = await probeApi.tcpProbe(host, PORT, Number(opts.timeoutMs) || 400);
    done += 1;
    if (done % 16 === 0 || done === total) {
      progress({ phase: 'scan', done, total, cidr: network.cidr, message: `Scanned ${done} of ${total} addresses in ${network.cidr}` });
    }
    return probe.open ? host : null;
  });
  const open = results.filter(Boolean);
  if (!open.length) {
    const error = `No GivEnergy dongle answered on port ${PORT} in ${network.cidr}. Set the inverter address by hand, or store a cloud token again.`;
    progress({ phase: 'empty', total, cidr: network.cidr, message: error });
    return { ok: false, error };
  }
  progress({ phase: 'probe', open, message: `Port ${PORT} answered on ${open.length} address${open.length === 1 ? '' : 'es'}; checking which is the inverter` });
  /* Prefer a host that answers like an inverter, not just any open port. */
  for (const host of open) {
    const probe = await readBlock(host, { base: 0, count: BLOCK, functionCode: 4, timeoutMs: Number(opts.timeoutMs) || 1500 });
    if (probe.ok && probe.registers.length >= BLOCK) {
      const soc = Number(probe.registers[59]);
      if (soc >= 0 && soc <= 100) return { ok: true, host };
    }
  }
  const error = `Port ${PORT} answered on ${open.join(', ')}, but none replied as a GivEnergy inverter.`;
  progress({ phase: 'empty', open, message: error });
  return { ok: false, error };
}

module.exports = {
  readLocal,
  discoverLocal,
  readBlock,
  buildRequest,
  crc16,
  decodeSnapshot,
  PORT,
};
