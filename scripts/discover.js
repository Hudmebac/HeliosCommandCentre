#!/usr/bin/env node
'use strict';
/**
 * Read-only discovery from the command line.
 *   node scripts/discover.js [--deep] [--subnet 192.168.1.0/24] [--timeout 6]
 *                            [--hosts 192.168.1.20,192.168.1.40-60]
 *                            [--out docs/discovery-report.md]
 *
 * Same engine the Discovery view uses: SSDP, mDNS, ARP, TCP and HTTP banners.
 * No authentication is attempted and no device is modified.
 */
const fs = require('node:fs');
const path = require('node:path');
const discovery = require('../src/main/discovery');
const { renderDiscoveryReport } = require('../src/main/report');

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : true;
}

async function main() {
  const started = Date.now();
  const out = arg('out', path.join('docs', 'discovery-report.generated.md'));
  const report = await discovery.discover({
    deep: Boolean(arg('deep', false)),
    subnet: typeof arg('subnet', null) === 'string' ? arg('subnet', null) : undefined,
    hosts: typeof arg('hosts', null) === 'string' ? arg('hosts', null) : undefined,
    timeoutSec: Number(arg('timeout', 6)),
    hostLimit: Number(arg('limit', 254)),
    onProgress: (progress) => process.stdout.write(`· ${progress.message}\n`),
  });

  process.stdout.write(`\nResponsive hosts: ${report.summary.responsive} of ${report.summary.candidates} probed\n`);
  for (const host of report.hosts) {
    const ports = host.openPorts.length ? host.openPorts.join(',') : '—';
    process.stdout.write(
      `  ${host.ip.padEnd(15)} ${String(host.suggestion.type).padEnd(16)} ${String(Math.round(host.suggestion.confidence * 100)).padStart(3)}%  ${ports}  ${
        (host.upnp && (host.upnp.friendlyName || host.upnp.modelName)) || (host.http && host.http.title) || host.vendor || ''
      }\n`
    );
  }
  if (report.warnings.length) {
    process.stdout.write('\nWarnings:\n');
    for (const warning of report.warnings) process.stdout.write(`  ! ${warning}\n`);
  }

  const target = path.resolve(process.cwd(), String(out));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, renderDiscoveryReport(report), 'utf8');
  process.stdout.write(`\nReport written to ${target} (${Date.now() - started} ms)\n`);
  process.stdout.write('Classifications are inferences, not verification. Helios did not authenticate.\n');
}

main().catch((error) => {
  process.stderr.write(`discovery failed: ${error.stack || error.message}\n`);
  process.exit(1);
});
