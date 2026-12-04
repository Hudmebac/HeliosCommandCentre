'use strict';
/**
 * Sky device inventory.
 *
 * Sky Stream pucks and Sky Glass drop off the network in deep standby, so one
 * scan only ever sees the units that happen to be awake. This keeps a list
 * instead: every unit that has answered stays in it with its address, MAC and
 * name, is marked online while it answers on Sky's RICS port (8091), and shows
 * as offline until it wakes. A unit that comes back later is matched by MAC, so
 * a new DHCP address does not create a second entry.
 *
 * New units are found two ways: a subnet sweep on demand and every ten minutes,
 * and the ARP table every poll — a unit that has just started talking appears
 * there even before the next sweep.
 */
const net = require('node:net');
const { execFile } = require('node:child_process');
const { vendorFor } = require('../shared/oui');

const RICS_PORT = 8091;
const CONNECT_TIMEOUT_MS = 450;
const SCAN_CONCURRENCY = 48;
const POLL_MS = 45000;
const RESCAN_MS = 10 * 60 * 1000;
const START_DELAY_MS = 6000;
const NAME_LIMIT = 40;

function subnetPrefix(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const match = /^(\d{1,3}\.\d{1,3}\.\d{1,3})(?:\.\d{1,3})?/.exec(text);
  return match ? `${match[1]}.` : '';
}

function tcpOpen(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect({ host, port });
    const finish = (open) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve({ open, ms: Date.now() - started });
    };
    socket.setTimeout(timeoutMs || CONNECT_TIMEOUT_MS);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function runArp() {
  return new Promise((resolve) => {
    execFile('arp', ['-a'], { timeout: 5000, windowsHide: true }, (error, stdout) => {
      resolve(error ? '' : String(stdout || ''));
    });
  });
}

/* Windows prints 192.168.0.36  d4-52-ee-7f-10-87  dynamic. */
function parseArp(text) {
  const table = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^\s*(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-f]{2}(?:[-:][0-9a-f]{2}){5})/i.exec(line);
    if (match) table.set(match[1], match[2].toLowerCase().replace(/:/g, '-'));
  }
  return table;
}

function reverseName(host) {
  return new Promise((resolve) => {
    execFile('nslookup', [host], { timeout: 2500, windowsHide: true }, (error, stdout) => {
      if (error) return resolve('');
      const match = /Name:\s+(\S+)/i.exec(String(stdout || ''));
      return resolve(match ? match[1].slice(0, NAME_LIMIT) : '');
    });
  });
}

function scanSubnet(prefix, options) {
  const opts = options || {};
  const concurrency = Number(opts.concurrency) || SCAN_CONCURRENCY;
  const probe = opts.probe || tcpOpen;
  const hosts = Array.from({ length: 254 }, (_, index) => `${prefix}${index + 1}`);
  const found = [];
  let cursor = 0;
  async function worker() {
    while (cursor < hosts.length) {
      const host = hosts[cursor++];
      const answer = await probe(host, RICS_PORT);
      if (answer && answer.open) found.push(host);
    }
  }
  return Promise.all(Array.from({ length: concurrency }, worker)).then(() => found.sort());
}

function createSkyTracker(options) {
  const opts = options || {};
  const store = opts.store;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const scan = typeof opts.scan === 'function' ? opts.scan : (prefix) => scanSubnet(prefix || '');
  const probe = typeof opts.probe === 'function' ? opts.probe : (host) => tcpOpen(host, RICS_PORT);
  const arp = typeof opts.arp === 'function' ? opts.arp : runArp;
  const nameFor = typeof opts.nameFor === 'function' ? opts.nameFor : reverseName;
  const subnetOf = typeof opts.subnet === 'function' ? opts.subnet : () => '192.168.0.';
  let timers = [];
  let running = false;
  let scanning = false;
  let lastScanAt = null;

  function known() {
    const state = store.get();
    const list = state && state.ui && Array.isArray(state.ui.skyKnown) ? state.ui.skyKnown : [];
    return list.map((unit) => Object.assign({}, unit));
  }

  function sortUnits(units) {
    return units.slice().sort((a, b) => String(a.name || a.ip).localeCompare(String(b.name || b.ip), 'en', { numeric: true }));
  }

  function read() {
    const units = sortUnits(known());
    return {
      ok: true,
      units,
      total: units.length,
      online: units.filter((unit) => unit.online).length,
      scanning,
      lastScanAt,
      ricsPort: RICS_PORT,
    };
  }

  function persist(units) {
    const next = sortUnits(units);
    const before = JSON.stringify(known());
    if (JSON.stringify(next) === before) return next;
    store.update((state) => {
      if (!state.ui) state.ui = {};
      state.ui.skyKnown = next;
    }, { reason: 'sky-inventory', snapshot: false });
    return next;
  }

  /* Match on MAC when there is one, so a unit that took a new address updates
     its row instead of appearing twice. */
  function upsert(units, found) {
    const at = found.at || new Date().toISOString();
    const next = units.slice();
    const hit = next.find(
      (unit) =>
        (found.mac && unit.mac && unit.mac.toLowerCase() === found.mac.toLowerCase()) ||
        (!found.mac && unit.ip === found.ip) ||
        (unit.ip === found.ip && !unit.mac)
    );
    if (hit) {
      hit.ip = found.ip || hit.ip;
      if (found.mac) hit.mac = found.mac;
      if (found.name) hit.name = found.name;
      hit.online = found.online !== false;
      if (hit.online) hit.lastSeen = at;
      hit.checkedAt = at;
      return next;
    }
    next.push({
      ip: found.ip,
      mac: found.mac || '',
      name: found.name || '',
      firstSeen: at,
      lastSeen: found.online === false ? '' : at,
      checkedAt: at,
      online: found.online !== false,
    });
    return next;
  }

  async function scanNow() {
    if (scanning) return read();
    scanning = true;
    const prefix = subnetOf();
    try {
      const hosts = prefix ? await scan(prefix) : [];
      const table = parseArp(await arp());
      let units = known();
      const seenIps = new Set();
      const seenMacs = new Set();
      for (const host of hosts) {
        /* Anything answering on RICS is a Sky unit; the OUI only names it. */
        const mac = table.get(host) || '';
        seenIps.add(host);
        if (mac) seenMacs.add(mac.toLowerCase());
        const existing = units.find((unit) => (mac && unit.mac === mac) || unit.ip === host);
        const name = existing && existing.name ? existing.name : await nameFor(host);
        units = upsert(units, { ip: host, mac, name, online: true });
      }
      /* A sweep that did not find a unit means it is asleep: keep the row and
         say it is offline, matched by MAC too in case it moved address. */
      units = units.map((unit) =>
        seenIps.has(unit.ip) || (unit.mac && seenMacs.has(unit.mac.toLowerCase()))
          ? unit
          : Object.assign({}, unit, { online: false })
      );
      lastScanAt = new Date().toISOString();
      persist(units);
      if (hosts.length) log(`sky: ${hosts.length} unit(s) answering on ${RICS_PORT}`);
    } catch (error) {
      log(`sky: scan failed: ${error.message}`);
    } finally {
      scanning = false;
    }
    return read();
  }

  async function poll() {
    /* The ARP pass runs even with an empty list, so a unit that comes on
       before the first sweep is still identified. */
    const units = known();
    const next = [];
    for (const unit of units) {
      const answer = await probe(unit.ip).catch(() => ({ open: false }));
      const online = Boolean(answer && answer.open);
      next.push(
        Object.assign({}, unit, {
          online,
          checkedAt: new Date().toISOString(),
          lastSeen: online ? new Date().toISOString() : unit.lastSeen,
        })
      );
    }
    /* A Sky unit that has just started talking shows up in ARP before the next
       sweep, so it can be identified the moment it comes on. */
    const table = parseArp(await arp());
    const knownIps = new Set(next.map((unit) => unit.ip));
    const knownMacs = new Set(next.map((unit) => unit.mac).filter(Boolean));
    for (const [ip, mac] of table) {
      if (knownIps.has(ip) || knownMacs.has(mac)) continue;
      if (vendorFor(mac) !== 'Sky UK') continue;
      const answer = await probe(ip).catch(() => ({ open: false }));
      if (!answer || !answer.open) continue;
      const name = await nameFor(ip);
      next.push({ ip, mac, name, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), checkedAt: new Date().toISOString(), online: true });
      log(`sky: found ${ip} on RICS`);
    }
    persist(next);
    return read();
  }

  function start() {
    if (running) return;
    running = true;
    const kick = () => {
      scanNow().catch(() => {});
      timers.push(setInterval(() => scanNow().catch(() => {}), RESCAN_MS));
      timers.push(setInterval(() => poll().catch(() => {}), POLL_MS));
    };
    const first = setTimeout(kick, START_DELAY_MS);
    if (first.unref) first.unref();
    for (const timer of timers) if (timer.unref) timer.unref();
  }

  function stop() {
    running = false;
    for (const timer of timers) clearInterval(timer);
    timers = [];
  }

  return { read, scanNow, poll, start, stop, RICS_PORT };
}

module.exports = {
  createSkyTracker,
  scanSubnet,
  parseArp,
  subnetPrefix,
  tcpOpen,
  RICS_PORT,
  POLL_MS,
  RESCAN_MS,
};
