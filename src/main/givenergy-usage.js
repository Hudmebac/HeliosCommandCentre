'use strict';
/**
 * Half-hourly usage, kept from the inverter's own daily counters over the LAN.
 *
 * The inverter only ever reports "today" totals, so each read is diffed against
 * the previous one and the change lands in the half hour it was seen in. That
 * gives a per-slot split without reading the cloud, and it survives a restart
 * because the log is written to the data folder. The cloud's half-hourly flows
 * are only needed for days this log never saw.
 */
const fs = require('node:fs');
const path = require('node:path');

const KEEP_DAYS = 14;
const HALF_HOURS = 48;

function round(value) {
  return Math.round(value * 1000) / 1000;
}

/** The local calendar day, which is the day the inverter's counters belong to. */
function dayOf(at) {
  const when = at instanceof Date ? at : new Date(at);
  const pad = (value) => String(value).padStart(2, '0');
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
}

/** The half hour a moment falls in, as the slot times are written (HH:MM). */
function bucketOf(at) {
  const when = at instanceof Date ? at : new Date(at);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(when.getHours())}:${when.getMinutes() < 30 ? '00' : '30'}`;
}

/** The start of each half hour of the day, in order. */
function bucketKeys() {
  const keys = [];
  for (let index = 0; index < HALF_HOURS; index += 1) {
    const hour = String(Math.floor(index / 2)).padStart(2, '0');
    keys.push(`${hour}:${index % 2 ? '30' : '00'}`);
  }
  return keys;
}

function createUsageLog(options) {
  const file = (options && options.file) || null;
  let days = {};

  function load() {
    if (!file) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const found = parsed && parsed.days && typeof parsed.days === 'object' ? parsed.days : {};
      const clean = {};
      for (const [date, entry] of Object.entries(found)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        if (!entry || typeof entry !== 'object') continue;
        clean[date] = {
          buckets: entry.buckets && typeof entry.buckets === 'object' ? entry.buckets : {},
          last: entry.last && typeof entry.last === 'object' ? entry.last : null,
        };
      }
      return clean;
    } catch {
      return {};
    }
  }

  function persist() {
    if (!file) return;
    const keep = Object.keys(days).sort().slice(-KEEP_DAYS);
    const trimmed = {};
    for (const date of keep) trimmed[date] = days[date];
    days = trimmed;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ version: 1, days }, null, 0));
      fs.renameSync(temp, file);
    } catch {
      /* The log is a convenience: a full disk must not fail a reading. */
    }
  }

  days = load();

  /**
   * One reading of the inverter's today totals. The change since the last
   * reading is added to the half hour this reading landed in; the first
   * reading of a day and a counter that went backwards (midnight) add nothing.
   */
  function record(sample) {
    const at = sample && sample.at instanceof Date ? sample.at : new Date(sample && sample.at);
    if (!Number.isFinite(at.getTime())) return false;
    const imported = Number(sample && sample.gridImport);
    const exported = Number(sample && sample.gridExport);
    if (!Number.isFinite(imported) || !Number.isFinite(exported)) return false;
    const date = dayOf(at);
    const day = days[date] || (days[date] = { buckets: {}, last: null });
    const previous = day.last;
    day.last = { at: at.toISOString(), importKwh: round(imported), exportKwh: round(exported) };
    if (!previous || dayOf(previous.at) !== date) {
      /* The first reading of the day, or one after midnight: nowhere to put a
         change yet, because the counters restarted with the day. */
      persist();
      return false;
    }
    const gainedImport = imported - Number(previous.importKwh);
    const gainedExport = exported - Number(previous.exportKwh);
    if (!Number.isFinite(gainedImport) || !Number.isFinite(gainedExport)) return false;
    if (gainedImport < 0 || gainedExport < 0) {
      persist();
      return false;
    }
    if (gainedImport === 0 && gainedExport === 0) {
      persist();
      return false;
    }
    const key = bucketOf(at);
    const bucket = day.buckets[key] || (day.buckets[key] = { importKwh: 0, exportKwh: 0 });
    bucket.importKwh = round(Number(bucket.importKwh) + gainedImport);
    bucket.exportKwh = round(Number(bucket.exportKwh) + gainedExport);
    persist();
    return true;
  }

  /** The day's half hours in order, each with what the log saw in it. */
  function halfHours(date) {
    const day = days[date];
    return bucketKeys().map((key) => {
      const bucket = day && day.buckets ? day.buckets[key] : null;
      return {
        from: key,
        importKwh: bucket ? round(Number(bucket.importKwh) || 0) : 0,
        exportKwh: bucket ? round(Number(bucket.exportKwh) || 0) : 0,
        known: Boolean(bucket),
      };
    });
  }

  /**
   * How much of a day the log accounts for: the half hours it holds against the
   * inverter's own today totals. A day read from midnight is complete; a day the
   * console only saw from nine in the morning is partial.
   */
  function coverage(date) {
    const day = days[date];
    if (!day || !day.buckets) return { known: false, importedKwh: 0, exportedKwh: 0, totalKwh: null, share: 0 };
    let importedKwh = 0;
    let exportedKwh = 0;
    let halfHoursSeen = 0;
    for (const bucket of Object.values(day.buckets)) {
      importedKwh += Number(bucket.importKwh) || 0;
      exportedKwh += Number(bucket.exportKwh) || 0;
      halfHoursSeen += 1;
    }
    const totalKwh = day.last && Number.isFinite(Number(day.last.importKwh)) ? Number(day.last.importKwh) : null;
    const share = totalKwh && totalKwh > 0 ? Math.min(1, importedKwh / totalKwh) : 0;
    return {
      known: halfHoursSeen > 0,
      importedKwh: round(importedKwh),
      exportedKwh: round(exportedKwh),
      totalKwh: totalKwh === null ? null : round(totalKwh),
      share: Math.round(share * 1000) / 1000,
      halfHours: halfHoursSeen,
    };
  }

  function dates() {
    return Object.keys(days).sort();
  }

  return { record, halfHours, coverage, dates };
}

module.exports = { createUsageLog, dayOf, bucketOf, bucketKeys };
