'use strict';
/**
 * Home Wi-Fi log reader.
 *
 * The dashboard does not sweep the adapter or run a speed test itself.
 * `log-wifi.sh` in the Home Wifi folder does that, appends one row per run to
 * `wifi-history.csv`, and this module reads those rows back for the Wi-Fi page
 * and the Network tiles. It is read-only: the log the scripts own is never
 * rewritten here, and a missing file is reported instead of created.
 */
const fs = require('node:fs');
const path = require('node:path');

const FILE_NAME = 'wifi-history.csv';
const DEFAULT_DIR = 'F:\\Home Wifi';
const MAX_ROWS = 500;
const SERIES_LIMIT = 40;

const COLUMNS = {
  date: 'date',
  time: 'time',
  run: 'run',
  snapshot: 'snapshot',
  phase: 'phase',
  ssid: 'ssid',
  band: 'band',
  channel: 'channel',
  phy_mbps: 'phyMbps',
  rssi_dbm: 'rssiDbm',
  signal: 'signal',
  t1: 't1',
  t4: 't4',
  t8: 't8',
  ping_hub_ms: 'pingHubMs',
  ping_net_ms: 'pingNetMs',
};

/* log-wifi.sh quotes the phase and the SSID, so a quoted comma must not split
   a field. CRLF from Windows and a UTF-8 BOM are both tolerated. */
function parseCsv(text) {
  const body = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (quoted) {
      if (char === '"') {
        if (body[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => String(cell).trim() !== ''));
}

function toNumber(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  if (!text) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function toRow(header, cells) {
  const values = {};
  header.forEach((name, index) => {
    const key = COLUMNS[String(name).trim().toLowerCase()];
    if (key) values[key] = String(cells[index] === undefined ? '' : cells[index]).trim();
  });
  if (!values.date || !values.time) return null;
  return {
    at: `${values.date}T${values.time}`,
    date: values.date,
    time: values.time,
    run: values.run || '',
    snapshot: values.snapshot || '',
    phase: values.phase || '',
    ssid: values.ssid || '',
    band: values.band || '',
    channel: toNumber(values.channel),
    phyMbps: toNumber(values.phyMbps),
    rssiDbm: toNumber(values.rssiDbm),
    signal: toNumber(values.signal),
    t1: toNumber(values.t1),
    t4: toNumber(values.t4),
    t8: toNumber(values.t8),
    pingHubMs: toNumber(values.pingHubMs),
    pingNetMs: toNumber(values.pingNetMs),
  };
}

/* A blank column is an unknown figure, not a zero: a failed test must not look
   like a slow one when the averages are worked out. */
function average(rows, key) {
  const values = rows.map((row) => row[key]).filter((value) => value !== null);
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function best(rows, key) {
  const candidates = rows.filter((row) => row[key] !== null);
  if (!candidates.length) return null;
  const top = candidates.reduce((winner, row) => (row[key] > winner[key] ? row : winner));
  return { value: top[key], at: top.at, phase: top.phase };
}

function delta(latest, previous, key) {
  if (!latest || !previous) return null;
  if (latest[key] === null || previous[key] === null) return null;
  return latest[key] - previous[key];
}

function normaliseDir(value) {
  const text = String(value || '').trim();
  if (!text) return DEFAULT_DIR;
  return path.resolve(text).slice(0, 260);
}

function createWifiLog(options) {
  const opts = options || {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  function read(request) {
    const folder = normaliseDir(request && request.dir);
    const file = path.join(folder, FILE_NAME);
    const base = {
      ok: false, folder, file, missing: false, updatedAt: null, error: '', hint: '',
      rows: [], series: [], latest: null, previous: null, averages: null, best: null, deltas: null,
    };

    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      const missing = error.code === 'ENOENT';
      log(`wifi: ${missing ? 'no log yet' : 'unreadable log'} (${file})`);
      return Object.assign(base, {
        missing,
        error: missing
          ? `No ${FILE_NAME} in ${folder} yet.`
          : `Could not read ${FILE_NAME}: ${error.message}`,
        hint: missing
          ? 'Run log-wifi.sh "Phase label" in that folder to record the first snapshot.'
          : 'Check the folder name in the field above, then read again.',
      });
    }

    const table = parseCsv(text);
    const header = (table.shift() || []).map((cell) => String(cell).trim().toLowerCase());
    if (!header.length) {
      return Object.assign(base, {
        ok: true,
        error: 'The Wi-Fi log is empty.',
        hint: `Run log-wifi.sh "Phase label" in ${folder} to record the first snapshot.`,
      });
    }

    const rows = table
      .map((cells) => toRow(header, cells))
      .filter(Boolean)
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-MAX_ROWS);

    if (!rows.length) {
      return Object.assign(base, {
        ok: true,
        error: 'The Wi-Fi log has a header but no runs yet.',
        hint: `Run log-wifi.sh "Phase label" in ${folder} to record the first snapshot.`,
      });
    }

    let updatedAt = null;
    try {
      updatedAt = fs.statSync(file).mtime.toISOString();
    } catch {
      /* the rows still read without a timestamp */
    }

    const latest = rows[rows.length - 1];
    const previous = rows.length > 1 ? rows[rows.length - 2] : null;
    return {
      ok: true,
      folder,
      file,
      missing: false,
      updatedAt,
      error: '',
      hint: '',
      rows,
      series: rows.slice(-SERIES_LIMIT).map((row) => ({
        at: row.at,
        phase: row.phase,
        t1: row.t1,
        t4: row.t4,
        t8: row.t8,
        phyMbps: row.phyMbps,
        signal: row.signal,
        rssiDbm: row.rssiDbm,
        pingHubMs: row.pingHubMs,
        pingNetMs: row.pingNetMs,
      })),
      latest,
      previous,
      averages: {
        t1: average(rows, 't1'),
        t4: average(rows, 't4'),
        t8: average(rows, 't8'),
        phyMbps: average(rows, 'phyMbps'),
        signal: average(rows, 'signal'),
        pingHubMs: average(rows, 'pingHubMs'),
        pingNetMs: average(rows, 'pingNetMs'),
      },
      best: {
        t4: best(rows, 't4'),
        t8: best(rows, 't8'),
        phyMbps: best(rows, 'phyMbps'),
      },
      deltas: {
        t1: delta(latest, previous, 't1'),
        t4: delta(latest, previous, 't4'),
        t8: delta(latest, previous, 't8'),
        phyMbps: delta(latest, previous, 'phyMbps'),
        signal: delta(latest, previous, 'signal'),
        pingHubMs: delta(latest, previous, 'pingHubMs'),
        pingNetMs: delta(latest, previous, 'pingNetMs'),
      },
    };
  }

  return { read, defaultDir: DEFAULT_DIR, fileName: FILE_NAME };
}

module.exports = { createWifiLog, parseCsv, DEFAULT_DIR, FILE_NAME };
