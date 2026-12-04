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
const zlib = require('node:zlib');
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
  menu: 82,
  search: 84,
  rewind: 89,
  'fast-forward': 90,
  previous: 88,
  next: 87,
};

/* Fire OS keeps its own players as system apps, so a label for the packages
   that matter on a TV is shipped here; anything else shows its package name. */
const APP_NAMES = {
  'com.netflix.ninja': 'Netflix',
  'com.amazon.avod': 'Prime Video',
  'com.amazon.avod.thirdpartyclient': 'Prime Video',
  'com.amazon.firetv.youtube': 'YouTube',
  'com.amazon.firetv.youtube.tv': 'YouTube',
  'com.google.android.youtube.tv': 'YouTube',
  'com.disney.disneyplus': 'Disney+',
  'com.amazon.firetv.apple.tv': 'Apple TV',
  'com.apple.atve.amazon.appletv': 'Apple TV',
  'com.plexapp.android': 'Plex',
  'org.xbmc.kodi': 'Kodi',
  'com.spotify.tv.android': 'Spotify',
  'com.bbc.iplayer': 'BBC iPlayer',
  'com.amazon.firetv.bbc.iplayer': 'BBC iPlayer',
  'air.ITVMobilePlayer': 'ITVX',
  'com.amazon.firetv.itv': 'ITVX',
  'com.nowtv': 'NOW',
  'com.bskyb.nowtv': 'NOW',
  'tv.twitch.android.app': 'Twitch',
  'com.liskovsoft.smarttubetv': 'SmartTube',
  'com.liskovsoft.smarttubetv.beta': 'SmartTube',
  'org.jellyfin.androidtv': 'Jellyfin',
  'com.emby': 'Emby',
  'com.amazon.freevee': 'Freevee',
  'com.amazon.storm.lightning.client.aosp': 'Silk browser',
  'com.amazon.cloud9': 'Silk browser',
  'com.amazon.tv.inputpreference.service': 'HDMI input',
  'com.amazon.tv.launcher': 'Fire TV home',
  'com.amazon.bueller.music': 'Amazon Music',
  'com.amazon.bueller.photos': 'Amazon Photos',
  'com.amazon.gamehub': 'Amazon Games',
  'com.amazon.minitv.android.app': 'Mini TV',
  'com.amazon.venezia': 'Amazon Appstore',
  'com.vewd.core.tvapp': 'Vewd browser',
  'com.vewd.core.fvpplayer': 'Vewd player',
  'com.apple.airplay.amazon.airplay': 'AirPlay',
  'org.videolan.vlc': 'VLC',
};

/* Fire OS answers the leanback query with its own settings surfaces too —
   screensavers, profile pickers, overlays. They are not apps to launch. */
const SYSTEM_SURFACES = [
  /^com\.amazon\.ssm$/,
  /^com\.amazon\.vizzini/,
  /^com\.amazon\.spiderpork$/,
  /^com\.amazon\.tv\.launcher$/,
  /overlay\./,
  /^com\.amazon\.tv\.(?:settings|localgallery|quicksettings|parentalcontrols)/,
  /^com\.amazon\.ftv\.(?:screensaver|profilepicker)/,
  /^com\.android\.(?:documentsui|providers\.)/,
];

const capabilities = [
  { id: 'wake', label: 'Wake', destructive: false },
  { id: 'sleep', label: 'Sleep', destructive: false },
  { id: 'home', label: 'Home', destructive: false },
  { id: 'back', label: 'Back', destructive: false },
  { id: 'up', label: 'D-pad up', destructive: false },
  { id: 'down', label: 'D-pad down', destructive: false },
  { id: 'left', label: 'D-pad left', destructive: false },
  { id: 'right', label: 'D-pad right', destructive: false },
  { id: 'enter', label: 'OK / select', destructive: false },
  { id: 'play-pause', label: 'Play / pause', destructive: false },
  { id: 'volume-up', label: 'Volume up', destructive: false },
  { id: 'volume-down', label: 'Volume down', destructive: false },
  { id: 'mute', label: 'Mute', destructive: false },
  { id: 'launch-app', label: 'Launch app', destructive: false, args: [{ key: 'package', label: 'Package', type: 'text', required: true }] },
  { id: 'reboot', label: 'Reboot device', destructive: true, confirm: 'Reboot this Android TV device now?' },
];

let adbState = null;
let adbExecutablePath = '';
/* A Fire TV screencap takes several seconds, so a control press cancels the
   capture in flight: keys must not queue behind a frame nobody is waiting for. */
let screenChild = null;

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

/* A screenshot is binary: the text helper above would decode it as UTF-8 and
   destroy the PNG, so it is read as a buffer instead. */
function adbBuffer(serial, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      adbExecutable(),
      ['-s', serial, ...args],
      { timeout: timeoutMs || 15000, windowsHide: true, maxBuffer: 24 * 1024 * 1024, encoding: 'buffer' },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          buffer: Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0),
          stderr: String(stderr || ''),
          error: error ? String(error.message).split('\n')[0] : null,
        });
      }
    );
  });
}

/** `cmd package query-activities` prints one `package/activity` per launchable app. */
function parseComponents(text) {
  const packages = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)\//.exec(line.trim());
    if (match) packages.add(match[1]);
  }
  return packages;
}

function appName(pkg) {
  return APP_NAMES[pkg] || String(pkg || '');
}

function isPngBuffer(buffer) {
  return Boolean(
    buffer &&
      buffer.length > 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
  );
}

/** Old Fire OS builds write `shell screencap` through a text pipe, which turns
    every newline into CRLF. Dropping the extra CR restores the PNG. */
function repairShellPng(buffer) {
  if (!buffer || isPngBuffer(buffer)) return buffer || Buffer.alloc(0);
  const out = Buffer.alloc(buffer.length);
  let write = 0;
  for (let read = 0; read < buffer.length; read += 1) {
    if (buffer[read] === 0x0d && buffer[read + 1] === 0x0a) continue;
    out[write] = buffer[read];
    write += 1;
  }
  return out.subarray(0, write);
}

function adbCapture(serial, timeoutMs, png) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      screenChild = null;
      resolve(value);
    };
    screenChild = execFile(
      adbExecutable(),
      ['-s', serial, 'exec-out', 'screencap', ...(png ? ['-p'] : [])],
      { timeout: timeoutMs || 15000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer' },
      (error, stdout, stderr) =>
        finish({
          ok: !error,
          buffer: Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0),
          stderr: String(stderr || ''),
          error: error ? String(error.message).split('\n')[0] : null,
        })
    );
  });
}

/* Fire OS answers `screencap` with a text line before the frame ("Init wrapper
   sys mutex successful. Pid:1"), so the header is found rather than assumed. */
function parseRawFrame(buffer) {
  if (!buffer || buffer.length < 64) return null;
  const limit = Math.min(512, buffer.length - 16);
  for (let offset = 0; offset < limit; offset += 1) {
    const width = buffer.readInt32LE(offset);
    const height = buffer.readInt32LE(offset + 4);
    const format = buffer.readInt32LE(offset + 8);
    if (width < 64 || width > 7680 || height < 64 || height > 4320) continue;
    // 1 RGBA_8888, 2 RGBX_8888 and 4 BGRA_8888 are four bytes a pixel.
    if (![1, 2, 4].includes(format)) continue;
    const start = offset + 16;
    if (buffer.length - start < width * height * 4) continue;
    return { width, height, format, pixels: buffer.subarray(start, start + width * height * 4) };
  }
  return null;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let entry = 0; entry < 256; entry += 1) {
    let value = entry;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[entry] = value;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const name = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([length, name, data, crc]);
}

/** 8-bit RGB PNG, written here so the TV never spends seconds compressing one. */
function encodePng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Narrow the frame to the width a tile can show, and count how much of it is
    black: a screen that is off, or an HDMI input that is passing through. */
function scaleFrame(frame, maxWidth) {
  const read =
    frame.format === 4
      ? (at) => [frame.pixels[at + 2], frame.pixels[at + 1], frame.pixels[at]]
      : (at) => [frame.pixels[at], frame.pixels[at + 1], frame.pixels[at + 2]];
  const scale = Math.min(1, maxWidth / frame.width);
  const width = Math.max(1, Math.round(frame.width * scale));
  const height = Math.max(1, Math.round(frame.height * scale));
  const rgb = Buffer.alloc(width * height * 3);
  let dark = 0;
  for (let y = 0; y < height; y += 1) {
    const sourceY = Math.min(frame.height - 1, Math.floor(y / scale));
    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(frame.width - 1, Math.floor(x / scale));
      const [red, green, blue] = read((sourceY * frame.width + sourceX) * 4);
      const at = (y * width + x) * 3;
      rgb[at] = red;
      rgb[at + 1] = green;
      rgb[at + 2] = blue;
      if (red * 0.2126 + green * 0.7152 + blue * 0.0722 < 10) dark += 1;
    }
  }
  return { width, height, rgb, darkShare: width * height ? dark / (width * height) : 0 };
}

function cancelScreenCapture() {
  if (!screenChild) return false;
  try {
    screenChild.kill();
  } catch {
    /* the capture already finished */
  }
  screenChild = null;
  return true;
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
  const component = activityMatch ? activityMatch[1] : '';
  const packageName = component.split('/')[0];
  return {
    ok: true,
    reachable: true,
    state: {
      power: awakeMatch ? awakeMatch[1] : screenOn ? screenOn[1] : 'unknown',
      playing: Boolean(activityMatch),
      currentApp: APP_NAMES[packageName] || component,
      currentAppPackage: packageName,
    },
    metrics: { awake: awakeMatch && awakeMatch[1] === 'Awake' ? 1 : 0 },
    alerts: [],
  };
}

/** What the TV can actually launch: leanback launchers first, the ordinary
    launcher apps next, then every installed third-party package. */
async function apps(device) {
  const connection = await connect(device);
  if (!connection.ok) return { ok: false, error: connection.error, apps: [] };
  const packages = new Set();
  let source = '';
  for (const [category, label] of [
    ['android.intent.category.LEANBACK_LAUNCHER', 'leanback'],
    ['android.intent.category.LAUNCHER', 'launcher'],
  ]) {
    const result = await adb(
      connection.target,
      ['shell', 'cmd', 'package', 'query-activities', '--brief', '-a', 'android.intent.action.MAIN', '-c', category],
      8000
    );
    if (!result.ok) continue;
    const found = parseComponents(result.stdout);
    if (!found.size) continue;
    for (const pkg of found) packages.add(pkg);
    if (!source) source = label;
  }
  const installed = await adb(connection.target, ['shell', 'pm', 'list', 'packages', '-3'], 8000);
  if (installed.ok) {
    for (const line of installed.stdout.split(/\r?\n/)) {
      const match = /^package:([A-Za-z0-9_.]+)/.exec(line.trim());
      if (match) packages.add(match[1]);
    }
    if (!source) source = 'third-party';
  }
  if (!packages.size) {
    return {
      ok: false,
      error: 'The device listed no launchable apps. Check ADB authorisation on the TV, then read the list again.',
      apps: [],
    };
  }
  const launchable = [...packages].filter(
    (pkg) => !SYSTEM_SURFACES.some((pattern) => pattern.test(pkg))
  );
  if (!launchable.length) {
    return { ok: false, source, error: 'The TV listed only system surfaces, no launchable apps.', apps: [] };
  }
  const list = launchable
    .map((pkg) => ({ id: pkg, label: appName(pkg), known: Boolean(APP_NAMES[pkg]) }))
    .sort((a, b) => Number(b.known) - Number(a.known) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  return { ok: true, source, apps: list, count: list.length };
}

/** One frame of the screen, as a data URL for the tile.
    The raw framebuffer is about six times quicker than a PNG on Fire OS, so it
    is asked for first; the PNG route stays as the fallback for old builds. */
async function screen(device) {
  const connection = await connect(device);
  if (!connection.ok) return { ok: false, error: connection.error };
  const started = Date.now();
  const raw = await adbCapture(connection.target, 25000, false);
  const frame = parseRawFrame(raw.buffer);
  if (frame) {
    const scaled = scaleFrame(frame, 960);
    const png = encodePng(scaled.width, scaled.height, scaled.rgb);
    return {
      ok: true,
      image: `data:image/png;base64,${png.toString('base64')}`,
      bytes: png.length,
      width: frame.width,
      height: frame.height,
      ms: Date.now() - started,
      blank: scaled.darkShare > 0.98,
      blankShare: Math.round(scaled.darkShare * 100),
    };
  }
  const direct = await adbCapture(connection.target, 20000, true);
  let buffer = direct.buffer;
  if (!isPngBuffer(buffer)) {
    const shell = await adbBuffer(connection.target, ['shell', 'screencap', '-p'], 20000);
    buffer = repairShellPng(shell.buffer);
  }
  if (!isPngBuffer(buffer)) {
    return {
      ok: false,
      error:
        direct.error ||
        'The screencap did not return a frame. Check ADB authorisation, or update the ADB client on this PC.',
    };
  }
  return {
    ok: true,
    image: `data:image/png;base64,${buffer.toString('base64')}`,
    bytes: buffer.length,
    ms: Date.now() - started,
    blank: buffer.length < 120 * 1024,
  };
}

async function command(device, ctx, commandId, args) {
  void ctx;
  // Free the ADB server before a key press: a frame in flight can wait.
  if (cancelScreenCapture()) await new Promise((resolve) => setTimeout(resolve, 120));
  const connection = await connect(device);
  if (!connection.ok) return { ok: false, error: connection.error };
  const key = KEYCODES[commandId];
  if (key !== undefined) {
    const result = await adb(connection.target, ['shell', 'input', 'keyevent', String(key)]);
    return { ok: result.ok, message: result.ok ? `${commandId} sent` : result.error, error: result.ok ? null : result.error };
  }
  if (commandId === 'launch-app') {
    const pkg = String(args && args.package ? args.package : '').trim();
    if (!/^[A-Za-z0-9_.]+$/.test(pkg)) return { ok: false, error: 'valid package name required' };
    for (const category of ['android.intent.category.LEANBACK_LAUNCHER', 'android.intent.category.LAUNCHER']) {
      const result = await adb(connection.target, ['shell', 'monkey', '-p', pkg, '-c', category, '1'], 10000);
      if (result.ok && !/aborted|no activities found/i.test(`${result.stdout}${result.stderr}`)) {
        return { ok: true, message: `Launch requested for ${appName(pkg)}` };
      }
    }
    // Fire OS refuses monkey for some of its own players; a component start works.
    const resolved = await adb(
      connection.target,
      ['shell', 'cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LEANBACK_LAUNCHER', pkg],
      8000
    );
    const component = String(resolved.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^[A-Za-z0-9_.]+\//.test(line));
    if (!component) return { ok: false, error: `The TV has no launcher activity for ${pkg}. Pick another app from the list.` };
    const started = await adb(connection.target, ['shell', 'am', 'start', '-n', component], 8000);
    const failed = !started.ok || /^error/im.test(`${started.stdout}${started.stderr}`);
    return {
      ok: !failed,
      message: failed ? null : `Launch requested for ${appName(pkg)}`,
      error: failed ? `${started.error || started.stdout || started.stderr}`.trim().slice(0, 200) : null,
    };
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
  apps,
  screen,
  command,
  diagnostics: () => findAdb(),
  parseComponents,
  appName,
  isPngBuffer,
  repairShellPng,
  parseRawFrame,
  encodePng,
  scaleFrame,
};
