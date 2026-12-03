'use strict';
/**
 * Android TV / streaming device plugin.
 *
 * Control is through the official Android Debug Bridge client, which must be
 * installed on this PC and authorised on the device (the "Allow debugging"
 * dialog). Helios never assumes root, never unlocks a bootloader and never
 * flashes firmware; those are explicitly reported as unavailable.
 */
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const util = require('./util');

const DEFAULT_ADB_PORT = 5555;

const KEYCODES = {
  wake: 224,
  sleep: 223,
  home: 3,
  back: 4,
  power: 26,
  'play-pause': 85,
  'volume-up': 24,
  'volume-down': 25,
  mute: 164,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  enter: 23,
};

const capabilities = [
  { id: 'wake', label: 'Wake', destructive: false },
  { id: 'sleep', label: 'Sleep', destructive: false },
  { id: 'home', label: 'Home', destructive: false },
  { id: 'back', label: 'Back', destructive: false },
  { id: 'play-pause', label: 'Play / pause', destructive: false },
  { id: 'volume-up', label: 'Volume up', destructive: false },
  { id: 'volume-down', label: 'Volume down', destructive: false },
  { id: 'launch-app', label: 'Launch app', destructive: false, args: [{ key: 'package', label: 'Package', type: 'text', required: true }] },
  { id: 'reboot', label: 'Reboot device', destructive: true, confirm: 'Reboot this Android TV device now?' },
];

let adbState = null;
let adbExecutablePath = '';

/** Prefer ADB_PATH, then the platform-tools copy shipped in this project. */
function adbExecutable() {
  if (adbExecutablePath) return adbExecutablePath;
  if (process.env.ADB_PATH) {
    adbExecutablePath = process.env.ADB_PATH;
    return adbExecutablePath;
  }
  const local = path.join(__dirname, '..', '..', '..', 'tools', 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
  try {
    if (fs.existsSync(local)) adbExecutablePath = local;
  } catch {
    /* fall back to PATH */
  }
  return adbExecutablePath || 'adb';
}

function findAdb() {
  if (adbState) return Promise.resolve(adbState);
  const candidate = adbExecutable();
  return new Promise((resolve) => {
    execFile(candidate, ['version'], { timeout: 5000, windowsHide: true }, (error, stdout) => {
      if (error) {
        adbState = {
          available: false,
          path: candidate,
          error: 'adb client not found (place platform-tools in tools/platform-tools or set ADB_PATH)',
        };
      } else {
        adbState = { available: true, path: candidate, version: String(stdout).split('\n')[0].trim() };
      }
      resolve(adbState);
    });
  });
}

function adb(serial, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      adbExecutable(),
      ['-s', serial, ...args],
      { timeout: timeoutMs || 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: error ? error.message.split('\n')[0] : null,
        });
      }
    );
  });
}

function adbPort(device) {
  const explicit = Number(device.capabilities && device.capabilities.adbPort);
  if (explicit) return explicit;
  const configured = Number(device.port);
  return configured && configured !== 7000 ? configured : DEFAULT_ADB_PORT;
}

function serial(device) {
  return `${device.host}:${adbPort(device)}`;
}

function tcpCheck(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve({ port, open, ms: Date.now() - started });
    };
    socket.setTimeout(timeoutMs || 1200);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/** Presence is separate from ADB readiness: a live TV may expose AirPlay 7000 while ADB is off. */
async function presence(device) {
  if (!device.host) return { open: false, ports: [], latencyMs: null };
  const ports = [...new Set([
    adbPort(device),
    Number(device.port) || 0,
    Number(device.capabilities && device.capabilities.airplayPort) || 0,
  ].filter((port) => port > 0 && port < 65536))];
  const checks = await Promise.all(ports.map((port) => tcpCheck(device.host, port)));
  const open = checks.filter((check) => check.open);
  return {
    open: open.length > 0,
    ports: open.map((check) => check.port),
    latencyMs: open.length ? Math.min(...open.map((check) => check.ms)) : null,
  };
}

async function connect(device) {
  const adbInfo = await findAdb();
  if (!adbInfo.available) return { ok: false, error: adbInfo.error };
  const target = serial(device);
  const result = await adb(target, ['get-state'], 6000);
  if (result.ok && result.stdout.trim() === 'device') return { ok: true, target, note: 'already connected' };
  const connectResult = await new Promise((resolve) => {
    execFile(
      adbExecutable(),
      ['connect', target],
      { timeout: 8000, windowsHide: true },
      (error, stdout, stderr) =>
        resolve({ ok: !error, out: String(stdout || stderr || '').trim(), error: error ? error.message : null })
    );
  });
  if (!connectResult.ok) return { ok: false, target, error: connectResult.error || 'adb connect failed' };
  if (/unable|failed|cannot/i.test(connectResult.out)) {
    return {
      ok: false,
      target,
      error: `${connectResult.out}. Enable ADB debugging on the device and accept the authorisation prompt.`,
    };
  }
  // "connected" alone is not enough: the device can still be unauthorised.
  const after = await adb(target, ['get-state'], 6000);
  if (after.ok && after.stdout.trim() === 'device') return { ok: true, target, note: connectResult.out };
  if (/unauthor/i.test(`${after.stdout} ${after.stderr} ${connectResult.out}`)) {
    return {
      ok: false,
      target,
      error: 'Device is reachable, but this PC is not authorised. Accept the USB debugging prompt on the TV, then retry.',
    };
  }
  return {
    ok: false,
    target,
    error: `${connectResult.out || after.stderr || 'ADB did not report a device'}. Enable ADB debugging on the device and accept the authorisation prompt.`,
  };
}

async function probe(device, ctx) {
  void ctx;
  const present = await presence(device);
  const adbInfo = await findAdb();
  if (!adbInfo.available) {
    return {
      ok: false,
      reachable: present.open,
      needsSetup: present.open,
      supported: false,
      error: adbInfo.error,
      setupHint: present.open
        ? `Device answers on port${present.ports.length === 1 ? '' : 's'} ${present.ports.join(', ')}. Install Android platform-tools, or set ADB_PATH, then enable ADB debugging on the device.`
        : 'ADB client missing. Install Android platform-tools or set ADB_PATH.',
      capabilities,
      limitations: ['ADB client missing', 'Root not assumed', 'No firmware or bootloader operations'],
      presence: present,
    };
  }
  const connection = await connect(device);
  if (!connection.ok) {
    return {
      ok: false,
      reachable: present.open,
      needsSetup: present.open,
      supported: false,
      error: connection.error,
      setupHint: present.open
        ? 'The device is reachable, but ADB is not authorised. Enable Wireless debugging/ADB and accept the authorisation prompt.'
        : '',
      capabilities,
      limitations: ['Device not authorised for ADB'],
      presence: present,
    };
  }
  const [model, version, build] = await Promise.all([
    adb(connection.target, ['shell', 'getprop', 'ro.product.model']),
    adb(connection.target, ['shell', 'getprop', 'ro.build.version.release']),
    adb(connection.target, ['shell', 'getprop', 'ro.build.version.incremental']),
  ]);
  return {
    ok: true,
    reachable: true,
    supported: true,
    info: {
      manufacturer: (await adb(connection.target, ['shell', 'getprop', 'ro.product.manufacturer'])).stdout.trim(),
      model: model.stdout.trim(),
      firmware: version.stdout.trim(),
      build: build.stdout.trim(),
      architecture: (await adb(connection.target, ['shell', 'getprop', 'ro.product.cpu.abi'])).stdout.trim(),
      adb: adbInfo.version,
    },
    capabilities,
    limitations: ['Root-required features unavailable', 'Firmware replacement unsupported', 'Bootloader unlock unsupported'],
  };
}

async function status(device, ctx) {
  void ctx;
  const present = await presence(device);
  const connection = await connect(device);
  if (!connection.ok) {
    return {
      ok: false,
      reachable: present.open,
      needsSetup: present.open,
      latencyMs: present.latencyMs,
      error: connection.error,
      setupHint: present.open
        ? `Device is online on port${present.ports.length === 1 ? '' : 's'} ${present.ports.join(', ')}. Enable ADB debugging and accept the prompt to control it.`
        : '',
      alerts: present.open
        ? [{ severity: 'warning', message: 'Reachable, but ADB control is not ready.' }]
        : [{ severity: 'warning', message: connection.error }],
    };
  }
  const [power, activity] = await Promise.all([
    adb(connection.target, ['shell', 'dumpsys', 'power'], 8000),
    adb(connection.target, ['shell', 'dumpsys', 'activity', 'activities'], 8000),
  ]);
  const powerText = power.stdout || '';
  const awakeMatch = /mWakefulness=(\w+)/.exec(powerText);
  const screenOn = /Display Power: state=(\w+)/.exec(powerText);
  const activityMatch = /(?:mResumedActivity|topResumedActivity)[^\n]*?([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)/.exec(activity.stdout || '');
  return {
    ok: true,
    reachable: true,
    state: {
      power: awakeMatch ? awakeMatch[1] : screenOn ? screenOn[1] : 'unknown',
      playing: Boolean(activityMatch),
      currentApp: activityMatch ? activityMatch[1] : '',
    },
    metrics: { awake: awakeMatch && awakeMatch[1] === 'Awake' ? 1 : 0 },
    alerts: [],
  };
}

async function command(device, ctx, commandId, args) {
  void ctx;
  const connection = await connect(device);
  if (!connection.ok) return { ok: false, error: connection.error };
  const key = KEYCODES[commandId];
  if (key !== undefined) {
    const result = await adb(connection.target, ['shell', 'input', 'keyevent', String(key)]);
    return { ok: result.ok, message: result.ok ? `${commandId} sent` : result.error, error: result.ok ? null : result.error };
  }
  if (commandId === 'launch-app') {
    const pkg = args && args.package;
    if (!pkg || !/^[A-Za-z0-9_.]+$/.test(String(pkg))) return { ok: false, error: 'valid package name required' };
    const result = await adb(connection.target, ['shell', 'monkey', '-p', String(pkg), '-c', 'android.intent.category.LAUNCHER', '1']);
    return { ok: result.ok, message: result.ok ? `Launch requested for ${pkg}` : result.error };
  }
  if (commandId === 'reboot') {
    const result = await adb(connection.target, ['reboot']);
    return { ok: result.ok, message: result.ok ? 'Reboot requested' : result.error, error: result.ok ? null : result.error };
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'androidtv',
  name: 'Android TV / ADB',
  version: '1.0.0',
  description:
    'Android TV and streaming boxes via the official ADB client. Requires adb on this PC and debugging authorised on the device.',
  deviceTypes: ['androidtv', 'streaming'],
  capabilities,
  permissions: ['network.local', 'process.adb'],
  probe,
  status,
  command,
  diagnostics: () => findAdb(),
};
