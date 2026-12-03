'use strict';
/**
 * TCP/ARP helpers. ICMP ping is intentionally not used: it needs raw sockets
 * (administrator rights) and is often blocked. TCP connect time is the
 * reachability and latency signal instead, which works unprivileged.
 */
const net = require('node:net');
const os = require('node:os');
const { execFile } = require('node:child_process');

function tcpProbe(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const done = (open, error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ port, open, ms: Date.now() - started, error: error || null });
    };
    socket.setTimeout(timeoutMs || 800);
    socket.once('connect', () => done(true, null));
    socket.once('timeout', () => done(false, 'timeout'));
    socket.once('error', (error) => done(false, error.code || error.message));
    try {
      socket.connect(port, host);
    } catch (error) {
      done(false, error.message);
    }
  });
}

async function scanPorts(host, ports, options) {
  const opts = options || {};
  const concurrency = opts.concurrency || 24;
  const timeoutMs = opts.timeoutMs || 700;
  const queue = ports.slice();
  const results = [];
  const workers = new Array(Math.min(concurrency, queue.length)).fill(0).map(async () => {
    while (queue.length) {
      const port = queue.shift();
      const result = await tcpProbe(host, port, timeoutMs);
      results.push(result);
    }
  });
  await Promise.all(workers);
  results.sort((a, b) => a.port - b.port);
  return results;
}

function parseArpTable(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-f]{2}(?:[-:][0-9a-f]{2}){5})\s+(\w+)/i.exec(line);
    if (match) rows.push({ ip: match[1], mac: match[2].toLowerCase().replace(/:/g, '-'), type: match[3].toLowerCase() });
  }
  return rows;
}

function arpTable() {
  return new Promise((resolve) => {
    const command = process.platform === 'win32' ? 'arp' : 'arp';
    const args = process.platform === 'win32' ? ['-a'] : ['-an'];
    execFile(command, args, { timeout: 5000, windowsHide: true }, (error, stdout) => {
      if (error) return resolve([]);
      resolve(parseArpTable(stdout));
    });
  });
}

function localNetworks() {
  const interfaces = os.networkInterfaces();
  const out = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses || []) {
      if (address.family === 'IPv4' && !address.internal) {
        out.push({ name, address: address.address, netmask: address.netmask, cidr: toCidr(address.address, address.netmask) });
      }
    }
  }
  return out;
}

function ipToInt(ip) {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function intToIp(value) {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
}

function netmaskToPrefix(mask) {
  const parts = String(mask || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) return 24;
  let bits = 0;
  for (const part of parts) bits += (part.toString(2).match(/1/g) || []).length;
  return bits;
}

function toCidr(ip, mask) {
  const prefix = netmaskToPrefix(mask);
  const base = (ipToInt(ip) & (prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0)) >>> 0;
  return `${intToIp(base)}/${prefix}`;
}

/** Expand a CIDR into host IPs, capped so a /8 cannot stall discovery. */
function expandCidr(cidr, max) {
  const limit = max || 512;
  const [base, prefixText] = String(cidr || '').split('/');
  const prefix = Number(prefixText);
  if (!base || !Number.isFinite(prefix)) return [];
  const network = ipToInt(base);
  const hostBits = 32 - prefix;
  const size = 2 ** hostBits;
  const usable = Math.min(size, limit + 2);
  const first = prefix >= 31 ? network : network + 1;
  const out = [];
  for (let i = 0; i < usable - (prefix >= 31 ? 0 : 2) && out.length < limit; i += 1) {
    out.push(intToIp((first + i) >>> 0));
  }
  return out;
}

function reverseLookup(ip, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve('');
      }
    }, timeoutMs || 700);
    try {
      os.dns ? null : null;
      require('node:dns').reverse(ip, (error, hostnames) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(error || !hostnames || !hostnames.length ? '' : String(hostnames[0]).slice(0, 120));
      });
    } catch {
      clearTimeout(timer);
      resolve('');
    }
  });
}

async function mapLimit(items, limit, worker) {
  const queue = items.slice();
  const results = [];
  const runners = new Array(Math.min(limit, queue.length || 1)).fill(0).map(async () => {
    while (queue.length) {
      const item = queue.shift();
      results.push(await worker(item));
    }
  });
  await Promise.all(runners);
  return results;
}

module.exports = {
  tcpProbe,
  scanPorts,
  parseArpTable,
  arpTable,
  localNetworks,
  expandCidr,
  toCidr,
  reverseLookup,
  mapLimit,
  ipToInt,
  intToIp,
  netmaskToPrefix,
};
