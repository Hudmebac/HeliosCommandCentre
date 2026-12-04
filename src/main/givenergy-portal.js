'use strict';
/**
 * The GivEnergy portal's own internal API, read with the sign-in the portal panel
 * already holds: no token, no 48-call allowance. The portal is a page whose own
 * script signs its reads with the session cookie and an XSRF token, so the reads
 * are made from a hidden page in the same session rather than from this process.
 *
 * If the panel is signed out, the page answers with the sign-in screen and the
 * read says so instead of returning a wrong number.
 */
const CACHE_MS = 60 * 1000;
const OPEN_TIMEOUT_MS = 20000;

function createPortalReader(options) {
  const opts = options || {};
  const partition = opts.partition || 'persist:givenergy-portal';
  const log = opts.log || (() => {});
  const electron = opts.electron || require('electron');
  let opening = null;
  let page = null;
  const cache = new Map();

  function apiUrl(route) {
    return `https://givenergy.cloud/internal-api${route}`;
  }

  async function open() {
    if (page && !page.isDestroyed()) return page;
    if (!opening) {
      opening = (async () => {
        const window = new electron.BrowserWindow({
          show: false,
          width: 900,
          height: 700,
          webPreferences: {
            partition,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
        });
        await window.loadURL('https://givenergy.cloud/dashboard').catch(() => {});
        page = window.webContents;
        log(`givenergy portal: opened ${page.getURL()}`);
        return page;
      })();
      opening.catch(() => {
        opening = null;
      });
    }
    return opening;
  }

  /** One route as the portal's own page reads it: status and parsed JSON. */
  async function fetchJson(route) {
    const guest = await open();
    if (!guest || guest.isDestroyed()) throw new Error('The portal page could not be opened.');
    const script = `(async () => {
      try {
        const match = document.cookie.match(/XSRF-TOKEN=([^;]+)/);
        const token = match ? decodeURIComponent(match[1]) : '';
        const reply = await fetch(${JSON.stringify(apiUrl(route))}, {
          credentials: 'include',
          headers: {
            Accept: 'application/json, text/plain, */*',
            'X-Requested-With': 'XMLHttpRequest',
            'X-XSRF-TOKEN': token,
          },
        });
        if (reply.status !== 200) {
          const text = await reply.text();
          return { status: reply.status, html: /<!doctype html|<html/i.test(text) };
        }
        return { status: reply.status, data: await reply.json() };
      } catch (error) {
        return { status: 0, error: String((error && error.message) || error) };
      }
    })()`;
    const reply = await Promise.race([
      guest.executeJavaScript(script, true),
      new Promise((resolve) => setTimeout(() => resolve({ status: 0, error: 'the portal page timed out' }), OPEN_TIMEOUT_MS)),
    ]);
    if (!reply || typeof reply !== 'object') throw new Error('The portal page sent no answer.');
    if (reply.status === 0) throw new Error(`The portal page failed: ${reply.error || 'no answer'}`);
    if (reply.status !== 200) {
      if (reply.html) {
        throw new Error('The portal is signed out: sign in once in the GivEnergy portal panel, then try again.');
      }
      throw new Error(`The portal answered ${reply.status} for ${route}.`);
    }
    return reply.data;
  }

  /** The day's minute-by-minute rows, as the portal's own page reads them. */
  async function data(input) {
    const serial = String((input && input.serial) || '').trim();
    const date = String((input && input.date) || '').trim();
    if (!serial) throw new Error('The portal read needs the inverter serial.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('The portal read needs a date, as YYYY-MM-DD.');
    const key = `${serial}:${date}`;
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.rows;
    const route = `/inverter/data/${encodeURIComponent(serial)}/${date}?daily=true`;
    const body = await fetchJson(route);
    const rows = (body && Array.isArray(body.data) ? body.data : []).map((row) => ({
      time: String((row && row.time) || ''),
      imported: Number(row && row.grid_import_energy_today),
      exported: Number(row && row.grid_export_energy_today),
    }));
    cache.set(key, { at: Date.now(), rows });
    if (cache.size > 60) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) cache.delete(oldest[0]);
    }
    log(`givenergy portal: ${rows.length} rows for ${date}`);
    return rows;
  }

  async function state() {
    const guest = await open();
    let cookies = [];
    try {
      cookies = await electron.session.fromPartition(partition).cookies.get({ url: 'https://givenergy.cloud' });
    } catch { /* a missing jar is reported as no cookies */ }
    return { url: guest && !guest.isDestroyed() ? guest.getURL() : '', cookies: cookies.map((cookie) => cookie.name) };
  }

  function close() {
    if (page && !page.isDestroyed() && page.getOwnerBrowserWindow && page.getOwnerBrowserWindow()) {
      const window = page.getOwnerBrowserWindow();
      if (window && !window.isDestroyed()) window.destroy();
    }
    page = null;
    opening = null;
  }

  return { data, fetchJson, state, close };
}

module.exports = { createPortalReader };
