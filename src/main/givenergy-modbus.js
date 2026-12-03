'use strict';
/**
 * GivEnergy local Modbus TCP client.
 *
 * The inverter's Wi-Fi/Ethernet dongle speaks GivEnergy's Modbus variant on
 * port 8899: a normal MBAP header (tid 0x5959, pid 0x0001, uid 0x01, fid 0x02),
 * then a 10-byte dongle serial, an 8-byte padding word, the device address,
 * the real function code, the register block, and a CRC-16/Modbus over the six
 * function bytes. Responses carry the inverter serial after the address.
 *
 * Reads use function 0x04 (input registers, live readings) and 0x03 (holding
 * registers, configuration). Writes use 0x06 (write single holding register),
 * which the firmware implements, and every write is followed by a read-back of
 * the same register: only a read-back that matches counts as written.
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
  return buildPdu(functionCode, base, count);
}

/** One dongle frame: address, inner function, and two 16-bit words. Reads
    carry a base and a count, writes a register and its value. */
function buildPdu(functionCode, first, second) {
  const body = Buffer.from([ADDRESS, functionCode, first >> 8, first & 0xff, second >> 8, second & 0xff]);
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

/** Holding registers this app shows or writes, from the published
    givenergy-modbus single-phase map. Slot 1 is the pair confirmed on this
    inverter (HR 94/95 read 23:00 → 06:00); slot 2's pair read 00:01 → 00:04,
    so slot 2 stays read-only until something confirms it. */
const CONTROL_REGISTERS = {
  chargeSlot1: { start: 94, end: 95 },
  chargeSlot2: { start: 31, end: 32 },
  dischargeSlot1: { start: 56, end: 57 },
  dischargeSlot2: { start: 44, end: 45 },
  enableCharge: 96,
  enableDischarge: 59,
  batteryReserve: 110,
  batteryCutoff: 114,
  chargeTargetSoc: 116,
  batteryCapacityAh: 55,
  chargeRate: 111,
  dischargeRate: 112,
};

const TIME_TEXT = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The dongle stores a slot time as hhmm: 23:00 is 2300, 06:00 is 600. */
function timeToRegister(text) {
  const value = String(text || '').trim();
  if (!TIME_TEXT.test(value)) return null;
  const parts = value.split(':');
  return Number(parts[0]) * 100 + Number(parts[1]);
}

function registerToTime(raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 2359) return null;
  const hours = Math.floor(value / 100);
  const minutes = value % 100;
  if (hours > 23 || minutes > 59) return null;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function slotOf(values, pair) {
  const at = (register) => (register < values.length ? values[register] : null);
  const start = at(pair.start);
  const end = at(pair.end);
  return { startRaw: start, endRaw: end, start: registerToTime(start), end: registerToTime(end) };
}

/** Read the holding-register control block: two 60-register reads, and the
    dongle requires a 60-aligned base. */
async function readControlRegisters(host, options) {
  const opts = options || {};
  if (!host) return { ok: false, error: 'no inverter address set' };
  const low = await readBlock(host, { base: 0, count: BLOCK, functionCode: 3, timeoutMs: opts.timeoutMs });
  if (!low.ok) return { ok: false, error: low.error };
  const high = await readBlock(host, { base: BLOCK, count: BLOCK, functionCode: 3, timeoutMs: opts.timeoutMs });
  if (!high.ok) return { ok: false, error: high.error };
  const values = low.registers.concat(high.registers);
  const at = (register) => (register < values.length ? values[register] : null);
  return {
    ok: true,
    inverter: low.inverter,
    dongle: low.dongle,
    registers: values,
    control: {
      chargeSlot1: slotOf(values, CONTROL_REGISTERS.chargeSlot1),
      chargeSlot2: slotOf(values, CONTROL_REGISTERS.chargeSlot2),
      dischargeSlot1: slotOf(values, CONTROL_REGISTERS.dischargeSlot1),
      dischargeSlot2: slotOf(values, CONTROL_REGISTERS.dischargeSlot2),
      enableCharge: at(CONTROL_REGISTERS.enableCharge) === 1,
      enableDischarge: at(CONTROL_REGISTERS.enableDischarge) === 1,
      batteryReserve: at(CONTROL_REGISTERS.batteryReserve),
      batteryCutoff: at(CONTROL_REGISTERS.batteryCutoff),
      chargeTargetSoc: at(CONTROL_REGISTERS.chargeTargetSoc),
      batteryCapacityAh: at(CONTROL_REGISTERS.batteryCapacityAh),
      chargeRate: at(CONTROL_REGISTERS.chargeRate),
      dischargeRate: at(CONTROL_REGISTERS.dischargeRate),
    },
  };
}

/** Send one write frame (function 0x06) and wait briefly for any reply. */
function writeRegister(host, options) {
  const opts = options || {};
  const port = Number(opts.port) || PORT;
  const timeoutMs = Number(opts.timeoutMs) || TIMEOUT_MS;
  const register = Number(opts.register);
  const value = Number(opts.value);
  return new Promise((resolve) => {
    if (!host) {
      resolve({ ok: false, error: 'no inverter address set' });
      return;
    }
    if (!Number.isInteger(register) || register < 1 || register > 0xffff) {
      resolve({ ok: false, error: `HR ${register} is not a register to write` });
      return;
    }
    if (register === 163) {
      resolve({ ok: false, error: 'HR 163 reboots the inverter, so this app will not write it' });
      return;
    }
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      resolve({ ok: false, error: `${value} is not a value a register can hold` });
      return;
    }
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        /* closed anyway */
      }
      resolve(result);
    };
    /* A dongle may answer a write or stay quiet: the read-back is the
       evidence either way, so a quiet socket is not a failure here. */
    socket.setTimeout(timeoutMs, () => finish({ ok: true, acknowledged: false }));
    socket.on('connect', () => socket.write(buildPdu(0x06, register, value)));
    socket.on('error', (error) => finish({ ok: false, error: `${host}:${port} ${error.code || error.message}` }));
    socket.on('data', () => finish({ ok: true, acknowledged: true }));
  });
}

/** Write a holding register, then read it back: a write only counts when the
    inverter itself reports the same value afterwards. */
async function setRegister(host, options) {
  const opts = options || {};
  const register = Number(opts.register);
  const value = Number(opts.value);
  const sent = await writeRegister(host, Object.assign({}, opts, { register, value }));
  if (!sent.ok) return sent;
  const check = await readControlRegisters(host, { timeoutMs: opts.timeoutMs });
  if (!check.ok) {
    return { ok: false, register, value, error: `wrote HR ${register}, but the read-back failed: ${check.error}` };
  }
  const actual = register < check.registers.length ? check.registers[register] : null;
  if (actual !== value) {
    return {
      ok: false,
      register,
      value,
      actual,
      error: `the inverter still reports ${actual} for HR ${register}, so it did not take ${value}`,
    };
  }
  return { ok: true, register, value, actual };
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
  readControlRegisters,
  writeRegister,
  setRegister,
  timeToRegister,
  registerToTime,
  CONTROL_REGISTERS,
  buildRequest,
  buildPdu,
  crc16,
  decodeSnapshot,
  PORT,
};
