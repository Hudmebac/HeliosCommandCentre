#!/usr/bin/env node
'use strict';
/**
 * Passive Tuya LAN capture.
 *
 * Usage: node scripts/tuya-capture.js [durationMs]
 *
 * Binds UDP 6666/6667 and records the unsolicited 55AA frames Tuya devices
 * broadcast. Nothing is sent, nothing is decrypted, no credential is used.
 * The JSON report lands in data/captures/.
 */
const fs = require('node:fs');
const path = require('node:path');
const observe = require('../src/main/tuya-observe');

const durationMs = Math.max(4000, Number(process.argv[2]) || 12000);

observe
  .capture({ durationMs })
  .then((report) => {
    const dir = path.join(process.cwd(), 'data', 'captures');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'tuya-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(
      JSON.stringify(
        {
          file,
          durationMs: report.durationMs,
          frames: report.frames.length,
          sources: report.sources,
          summary: report.summary,
          errors: report.errors,
        },
        null,
        1
      )
    );
  })
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
