'use strict';
/**
 * What the television is showing.
 *
 * The HDMI picture itself cannot be captured (the input is a secure hardware
 * video plane, so screencap, MediaProjection and every app see black), but the
 * Fire TV does say which window is in front. When the resumed activity is
 * Amazon's input pass-through, the set is on an HDMI input — on this setup
 * that is the Sky puck. The puck itself answers only on Sky's RICS port, which
 * needs vendor certificates, so its presence is a plain TCP reachability check
 * and nothing more is claimed.
 */
const net = require('node:net');
const { execFile } = require('node:child_process');
const androidtv = require('./plugins/androidtv');

const PASSTHROUGH_PACKAGE = 'com.amazon.tv.inputpreference.service';
const DEFAULT_SKY_HOST = '192.168.0.36';
const SKY_RICS_PORT = 8091;
const CACHE_MS = 2500;

function parseResumed(text) {
  const body = String(text || '');
  const patterns = [
    /mResumedActivity:\s*ActivityRecord\{[^}]*?\su\d+\s+([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/,
    /topResumedActivity=ActivityRecord\{[^}]*?\su\d+\s+([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/,
    /ResumedActivity:\s*ActivityRecord\{[^}]*?\su\d+\s+([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(body);
    if (match) return { package: match[1], activity: match[2] };
  }
  return null;
}

function tcpCheck(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect({ host, port });
    const finish = (open) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve({ open, ms: Date.now() - started });
    };
    socket.setTimeout(timeoutMs || 900);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function defaultRunAdb(adbPath, serial) {
  return new Promise((resolve) => {
    execFile(
      adbPath,
      ['-s', serial, 'shell', 'dumpsys', 'activity', 'activities'],
      { timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: error ? String(error.message).split('\n')[0] : '',
        });
      }
    );
  });
}

function createSkyInput(options) {
  const opts = options || {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const runAdb = typeof opts.adb === 'function' ? opts.adb : (adbPath, serial) => defaultRunAdb(adbPath, serial);
  const reach = typeof opts.reach === 'function' ? opts.reach : (host, port) => tcpCheck(host, port);
  const diagnostics = typeof opts.diagnostics === 'function' ? opts.diagnostics : () => androidtv.diagnostics();
  let cached = null;
  let pending = null;

  async function readNow(request) {
    const serial = String((request && request.serial) || '').trim();
    const skyHost = String((request && request.skyHost) || '').trim() || DEFAULT_SKY_HOST;
    const base = {
      ok: false,
      at: new Date().toISOString(),
      serial,
      skyHost,
      onSkyInput: false,
      top: null,
      sky: { host: skyHost, online: false, ms: null },
      error: '',
      hint: '',
    };
    if (!serial) {
      return Object.assign(base, {
        error: 'No Android TV device with a host is configured, so the television cannot be asked what it is showing.',
        hint: 'Add the Fire TV as a device (ADB), then this tile can read its front window.',
      });
    }

    const [sky, client] = await Promise.all([reach(skyHost, SKY_RICS_PORT, 900), diagnostics()]);
    const skyState = { host: skyHost, online: Boolean(sky && sky.open), ms: (sky && sky.ms) || null };
    if (!client || !client.available) {
      return Object.assign(base, {
        sky: skyState,
        error: 'The adb client is not installed on this PC, so the television cannot be read.',
        hint: 'Place platform-tools in tools/platform-tools or set ADB_PATH.',
      });
    }

    const answer = await runAdb(client.path, serial);
    if (!answer || !answer.ok) {
      const detail = String((answer && (answer.error || answer.stderr)) || '').split('\n')[0];
      return Object.assign(base, {
        sky: skyState,
        error: `The Fire TV did not answer over ADB${detail ? `: ${detail}` : ''}.`,
        hint: 'Check the TV is on and adb is authorised (Developer Options › USB debugging).',
      });
    }
    const top = parseResumed(answer.stdout);
    if (!top) {
      return Object.assign(base, {
        sky: skyState,
        error: 'The television answered but named no window in front.',
      });
    }
    const onSkyInput = top.package === PASSTHROUGH_PACKAGE;
    log(`skyinput: ${top.package}/${top.activity}${onSkyInput ? ' (HDMI input)' : ''}`);
    return {
      ok: true,
      at: new Date().toISOString(),
      serial,
      skyHost,
      onSkyInput,
      top: {
        package: top.package,
        activity: top.activity,
        name: androidtv.appName(top.package),
      },
      sky: skyState,
      error: '',
      hint: onSkyInput
        ? 'The set is showing an HDMI input, which is the Sky puck on this setup.'
        : 'The set is on the Fire TV itself, not the Sky input.',
    };
  }

  async function read(request) {
    const serial = String((request && request.serial) || '').trim();
    const skyHost = String((request && request.skyHost) || '').trim() || DEFAULT_SKY_HOST;
    const key = `${serial}|${skyHost}`;
    if (cached && cached.key === key && Date.now() - cached.at < CACHE_MS) return cached.value;
    if (pending && pending.key === key) return pending.promise;
    const promise = readNow({ serial, skyHost })
      .catch((error) => ({
        ok: false,
        at: new Date().toISOString(),
        serial,
        skyHost,
        onSkyInput: false,
        top: null,
        sky: { host: skyHost, online: false, ms: null },
        error: error.message,
        hint: '',
      }))
      .then((value) => {
        cached = { key, at: Date.now(), value };
        pending = null;
        return value;
      });
    pending = { key, promise };
    return promise;
  }

  return { read, PASSTHROUGH_PACKAGE, SKY_RICS_PORT, DEFAULT_SKY_HOST };
}

module.exports = {
  createSkyInput,
  parseResumed,
  tcpCheck,
  PASSTHROUGH_PACKAGE,
  DEFAULT_SKY_HOST,
  SKY_RICS_PORT,
};
