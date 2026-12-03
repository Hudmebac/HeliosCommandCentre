'use strict';
/**
 * REA bridge.
 *
 * REA is a reverse-engineering toolchain: it inspects binaries, APKs,
 * JavaScript/Electron bundles, firmware images, saved packet captures and live
 * web sessions. It is not a device driver and it cannot switch anything on. What
 * it can do is recover the protocol of a vendor app, which is how a closed
 * ecosystem becomes controllable by a Helios adapter.
 *
 * The bridge is narrow and read-only:
 *   capture -> inspect-pcap-capture <file> --json
 *   package -> inspect-android-package <file> --json
 *   web     -> observe-web-execution <url> --json
 * It never acquires traffic, sends no credentials, executes nothing the analysis
 * returns and never bypasses authentication or access controls.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const CHECKOUT = process.env.REA_CHECKOUT || 'F:/TV/rea-main';
const MAX_OUTPUT = 60000;
const CACHE_MS = 60000;

const KINDS = {
  capture: 'inspect-pcap-capture',
  package: 'inspect-android-package',
  web: 'observe-web-execution',
};

let cached = null;

function firstLine(text) {
  return (
    String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)[0] || ''
  );
}

function run(command, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs || 60000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: error ? (error.killed ? 'timed out' : firstLine(stderr) || error.message.split('\n')[0]) : null,
        });
      }
    );
  });
}

function locate() {
  if (process.env.REA_PATH) return { command: process.env.REA_PATH, prefixArgs: [], source: 'REA_PATH' };
  if (fs.existsSync(path.join(CHECKOUT, 'dist'))) {
    return {
      command: process.execPath,
      prefixArgs: [path.join(CHECKOUT, 'scripts', 'rea.mjs')],
      source: 'checkout',
    };
  }
  return { command: 'rea', prefixArgs: [], source: 'PATH' };
}

function buildHint() {
  if (!fs.existsSync(path.join(CHECKOUT, 'package.json'))) {
    return 'REA was not found. Install it with `npx rea-agents setup`, or set REA_PATH to the rea executable.';
  }
  if (!fs.existsSync(path.join(CHECKOUT, 'dist'))) {
    return (
      'REA source is present at ' +
      CHECKOUT +
      ' but not built. Run `npm ci` then `npm run build` there, and set REA_PATH to the built executable.'
    );
  }
  return '';
}

async function status(options) {
  const opts = options || {};
  if (!opts.refresh && cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  const target = locate();
  const display = [target.command].concat(target.prefixArgs).join(' ');
  let probe = await run(target.command, target.prefixArgs.concat(['--version']), 8000);
  if (!probe.ok) {
    // Older builds answer `doctor` but not `--version`; one retry is enough.
    const doctor = await run(target.command, target.prefixArgs.concat(['doctor', '--json']), 12000);
    if (doctor.ok) probe = doctor;
    else if (!probe.error) probe.error = doctor.error;
  }
  const value = probe.ok
    ? {
        available: true,
        version: firstLine(probe.stdout) || firstLine(probe.stderr),
        source: target.source,
        command: display,
        checkout: CHECKOUT,
        kinds: Object.keys(KINDS),
        note: 'Read-only analysis. REA inspects artifacts you supply; it does not acquire traffic or bypass authentication.',
      }
    : {
        available: false,
        source: target.source,
        command: display,
        error: probe.error || 'REA did not answer',
        buildHint: buildHint(),
        checkout: CHECKOUT,
        checkoutPresent: fs.existsSync(path.join(CHECKOUT, 'package.json')),
        kinds: Object.keys(KINDS),
      };
  cached = { at: Date.now(), value };
  return value;
}

function parseOutput(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return { evidence: null, text: '' };
  try {
    return { evidence: JSON.parse(trimmed), text: '' };
  } catch {
    return { evidence: null, text: trimmed.slice(0, MAX_OUTPUT) };
  }
}

async function analyse(input) {
  const source = input || {};
  const kind = String(source.kind || '').toLowerCase();
  if (!KINDS[kind]) {
    return {
      ok: false,
      error: 'unknown analysis kind: ' + (kind || '(none)') + '. Use capture, package or web.',
      kinds: Object.keys(KINDS),
    };
  }
  const target = String((kind === 'web' ? source.url : source.path) || '').trim();
  if (!target) {
    return { ok: false, kind, error: kind === 'web' ? 'a URL is required' : 'a file path is required' };
  }
  if (kind === 'web') {
    if (!/^https?:\/\//i.test(target)) return { ok: false, kind, error: 'only http(s) URLs can be observed' };
  } else if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return { ok: false, kind, error: 'no such file: ' + target };
  }

  const availability = await status();
  if (!availability.available) {
    return {
      ok: false,
      kind,
      target,
      error: 'REA is not available',
      buildHint: availability.buildHint,
      hint: 'Nothing was executed. Build or install REA, then run the analysis again.',
    };
  }

  const targetInfo = locate();
  const commandArgs = targetInfo.prefixArgs.concat([KINDS[kind], target, '--json']);
  const result = await run(targetInfo.command, commandArgs, 120000);
  if (!result.ok) {
    return {
      ok: false,
      kind,
      target,
      command: [targetInfo.command].concat(commandArgs.slice(0, 2)).join(' '),
      error: result.error || 'REA analysis failed',
      stderr: result.stderr.slice(0, 2000),
      limitations: ['No partial result is claimed when the analysis process fails.'],
    };
  }
  const parsed = parseOutput(result.stdout);
  return {
    ok: true,
    kind,
    target,
    command: [targetInfo.command].concat(commandArgs.slice(0, 2)).join(' '),
    evidence: parsed.evidence,
    text: parsed.text,
    truncated: parsed.text.length >= MAX_OUTPUT,
    limitations: [
      'REA analyses an artifact you supplied; it does not capture live traffic.',
      'Findings are evidence, not a control: turning an endpoint into a button still requires a Helios adapter or the reverse-engineering dialog.',
    ],
  };
}

module.exports = { status, analyse, locate, KINDS, CHECKOUT };
