'use strict';
/**
 * GivEnergy cloud client (read-only).
 *
 * Ported from the HeliosControl dashboard so both apps tell the same story
 * about the same system: same endpoints, same derived metrics, same idle
 * thresholds. GivEnergy publishes no documented local control socket for
 * these systems, so everything here is a read against api.givenergy.cloud —
 * the account must be online and the key needs full permissions.
 *
 * The API key lives in the DPAPI vault (secrets.js). It is read in the main
 * process only and never crosses the IPC bridge.
 */
const defaultHttp = require('./http');
const modbus = require('./givenergy-modbus');

const API_BASE = 'https://api.givenergy.cloud/v1';
const SECRET_ID = 'givenergy-api-key';
const SECRET_LABEL = 'GivEnergy API key';

/** Below this the API's own battery figure is treated as idle noise. */
const API_IDLE_THRESHOLD_W = 20;
/** Only override the API's battery figure when the balance disagrees this much. */
const MIN_INFERRED_FLOW_W = 20;
/** Grid flows under this are idle, not import or export. */
const GRID_IDLE_THRESHOLD_W = 50;
/** Grid import above this (kW) raises an alert, as in HeliosControl. */
const HIGH_CONSUMPTION_KW = 2.5;
const REQUEST_TIMEOUT_MS = 9000;
const MAX_PAGES = 10;
/** The account's inverter serial changes almost never, and every lookup costs a
    cloud request against a tight rate limit. */
const DEVICE_CACHE_MS = 10 * 60 * 1000;

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function watts(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function toKw(rawWatts) {
  const number = finite(rawWatts);
  return number === null ? null : Number((number / 1000).toFixed(2));
}

function toKwh(value) {
  const number = finite(value);
  return number === null ? null : Number(number.toFixed(2));
}

function flowOf(rawWatts, threshold, positive, negative) {
  if (rawWatts > threshold) return positive;
  if (rawWatts < -threshold) return negative;
  return 'idle';
}

/** Map a GivEnergy charge-point status onto the portal's wording. */
function mapEVChargerStatus(apiStatus) {
  if (!apiStatus) return 'Status unknown';
  const status = String(apiStatus).toLowerCase().trim();
  const known = {
    available: 'Disconnected',
    preparing: 'Preparing',
    charging: 'Charging',
    suspendedevse: 'Paused (charger)',
    suspendedev: 'Paused (vehicle)',
    finishing: 'Finishing',
    reserved: 'Reserved',
    unavailable: 'Unavailable',
    faulted: 'Faulted',
  };
  if (known[status]) return known[status];
  const idleLike = [
    'eco', 'eco+', 'boost', 'modbusslave', 'vehicle connected', 'standby', 'paused',
    'plugged in', 'idle', 'connected', 'stopped', 'ready', 'plugged_in_not_charging',
  ];
  if (idleLike.some((state) => status.includes(state))) return 'Idle / connected';
  return String(apiStatus);
}

function createGivEnergyClient(options) {
  const opts = options || {};
  const secrets = opts.secrets || null;
  const http = opts.http || defaultHttp;
  const store = opts.store || null;
  const localReader = opts.local || modbus;
  const log = opts.log || (() => {});
  /* Progress reaches the renderer through the window's own webContents. */
  const emit = (payload) => {
    if (typeof opts.emit !== 'function') return;
    try {
      opts.emit('helios:givenergy:progress', payload);
    } catch {
      /* progress is cosmetic; never fail a read over it */
    }
  };
  let deviceCache = { key: '', at: 0, serial: '', capacityKWh: null, dongle: null, model: null };
  /* A blank address means "scan the network". Do not sweep the whole /24 on
     every refresh when nothing answered. */
  let discoveryPauseUntil = 0;

  /** Blank means "scan this network", a value means "use that address". */
  function localHostSetting() {
    if (!store) return '';
    try {
      const ui = store.get().ui || {};
      return typeof ui.givenergyLocalHost === 'string' ? ui.givenergyLocalHost.trim() : '';
    } catch {
      return '';
    }
  }

  /** The verdict is kept in the app state, not the vault: it is not a secret,
      and it must survive a restart so a rejected token is not shown as good. */
  function readVerification() {
    if (!store) return null;
    try {
      const record = (store.get().ui || {}).givenergyKeyVerification;
      if (!record || typeof record !== 'object') return null;
      return {
        verified: Boolean(record.verified),
        detail: typeof record.detail === 'string' ? record.detail : '',
        at: typeof record.at === 'string' ? record.at : '',
      };
    } catch {
      return null;
    }
  }

  function recordVerification(verified, detail) {
    const record = {
      verified: Boolean(verified),
      detail: String(detail || '').slice(0, 300),
      at: new Date().toISOString(),
    };
    if (!store) return record;
    try {
      store.update((state) => {
        state.ui.givenergyKeyVerification = record;
      }, { reason: 'givenergy-key-verification', snapshot: false });
    } catch (error) {
      log(`givenergy: could not record the verification (${error.message})`);
    }
    return record;
  }

  function rememberLocalHost(host) {
    if (!store) return;
    try {
      store.update((state) => {
        state.ui.givenergyLocalHost = host;
      }, { reason: 'givenergy-local-host', snapshot: false });
    } catch (error) {
      log(`givenergy: could not remember ${host} (${error.message})`);
    }
  }

  /** Cached inverter lookup, so a 60 s refresh costs one cloud call, not three. */
  async function resolveAccount(key) {
    if (deviceCache.key === key && Date.now() - deviceCache.at < DEVICE_CACHE_MS) {
      return {
        ok: true,
        serial: deviceCache.serial,
        capacityKWh: deviceCache.capacityKWh,
        dongle: deviceCache.dongle,
        model: deviceCache.model,
        cached: true,
      };
    }
    const devices = await listCommunicationDevices(key);
    if (!devices.ok) return { ok: false, error: devices.error, status: devices.status };
    const primary = devices.data.find((entry) => entry && entry.inverter && entry.inverter.serial);
    if (!primary) {
      const count = devices.data.length;
      return {
        ok: false,
        error: `No inverter on this account: checked ${count} communication device${count === 1 ? '' : 's'}. Make sure the inverter is registered and online, then refresh.`,
      };
    }
    const resolved = {
      ok: true,
      serial: primary.inverter.serial,
      capacityKWh: batteryCapacityKWh(primary),
      dongle: primary.serial_number || null,
      model: (primary.inverter.info && primary.inverter.info.model) || null,
    };
    deviceCache = Object.assign({ key, at: Date.now() }, resolved);
    return resolved;
  }

  /** Read the key from the vault. The renderer never sees the return value. */
  function apiKey() {
    if (!secrets) return null;
    try {
      return secrets.get(SECRET_ID);
    } catch {
      return null;
    }
  }

  function encryptionAvailable() {
    try {
      return Boolean(secrets && secrets.diagnose().encryptionAvailable);
    } catch {
      return false;
    }
  }

  async function get(key, pathname) {
    const url = `${API_BASE}${pathname}`;
    const response = await http.getJson(url, {
      headers: {
        authorization: `Bearer ${key}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    return { url, ok: Boolean(response.ok), status: response.status, json: response.json, error: response.error };
  }

  /** A message that says what to do, not just what went wrong. */
  function describeFailure(response) {
    if (response.status === 401 || response.status === 403) {
      return `GivEnergy rejected the token (HTTP ${response.status}). Tokens expire and carry scopes, so generate a new one at givenergy.cloud → Account Settings → API Tokens with full scopes, and make sure the inverter is online.`;
    }
    if (response.status === 429) {
      return 'GivEnergy rate-limited this key (HTTP 429). Wait a minute, then refresh.';
    }
    if (!response.status) {
      return `Could not reach api.givenergy.cloud: ${response.error || 'network error'}`;
    }
    return `GivEnergy returned HTTP ${response.status} for ${response.url}.`;
  }

  async function listCommunicationDevices(key) {
    const collected = [];
    let pathname = '/communication-device';
    for (let page = 0; page < MAX_PAGES && pathname; page += 1) {
      const response = await get(key, pathname);
      if (!response.ok || !response.json) {
        return { ok: false, error: describeFailure(response), data: collected };
      }
      if (Array.isArray(response.json.data)) collected.push(...response.json.data);
      const next = response.json.links && response.json.links.next;
      pathname = next && String(next).startsWith(API_BASE) ? String(next).slice(API_BASE.length) : null;
    }
    return { ok: true, data: collected };
  }

  function batteryCapacityKWh(device) {
    const info = device && device.inverter && device.inverter.info && device.inverter.info.battery;
    const capacity = finite(info && info.nominal_capacity);
    const voltage = finite(info && info.nominal_voltage);
    if (capacity === null || voltage === null || capacity <= 0 || voltage <= 0) return null;
    return toKwh((capacity * voltage) / 1000);
  }

  async function readEvCharger(key, evChargeTodayKwh) {
    const list = await get(key, '/ev-charger');
    if (!list.ok || !list.json || !Array.isArray(list.json.data) || !list.json.data.length) return null;
    const charger = list.json.data[0];
    if (!charger || !charger.uuid) return null;

    let rawStatus = charger.status || null;
    let powerWatts = null;
    let sessionKwh = null;
    const detailed = await get(key, `/ev-charger/${encodeURIComponent(charger.uuid)}/status`);
    if (detailed.ok && detailed.json && detailed.json.data) {
      const data = detailed.json.data;
      rawStatus = data.status || rawStatus;
      powerWatts = finite(data.charge_session && data.charge_session.power);
      sessionKwh = finite(data.charge_session && data.charge_session.kwh_delivered);
    }
    return {
      status: mapEVChargerStatus(rawStatus),
      rawStatus,
      kw: powerWatts === null ? null : Number((powerWatts / 1000).toFixed(1)),
      sessionKwh: sessionKwh === null ? null : Number(sessionKwh.toFixed(1)),
      todayKwh: evChargeTodayKwh,
    };
  }

  async function read() {
    const fetchedAt = new Date().toISOString();

    /* Local first: the inverter answers over the LAN in milliseconds and never
       rate-limits, which is what the cloud token keeps running into. */
    const host = localHostSetting();
    let local;
    if (!host && Date.now() < discoveryPauseUntil) {
      local = { ok: false, error: 'Local sweep skipped after an empty scan — set the inverter address to try it directly.' };
    } else {
      local = await localReader.readLocal({ host, log, onProgress: emit });
      if (!local.ok && !host) discoveryPauseUntil = Date.now() + 2 * 60 * 1000;
    }
    if (local.ok) {
      if (local.discovered && local.host) rememberLocalHost(local.host);
      return local;
    }
    const localError = local.error;

    const key = apiKey();
    if (!key) {
      return {
        ok: false,
        configured: false,
        encryptionAvailable: encryptionAvailable(),
        fetchedAt,
        localError,
        error: 'No GivEnergy API key stored, and no inverter answered locally. Paste a token, or set the inverter address in this view.',
      };
    }

    try {
      const account = await resolveAccount(key);
      if (!account.ok) return { ok: false, configured: true, fetchedAt, localError, error: account.error };

      const serial = account.serial;
      const system = await get(key, `/inverter/${encodeURIComponent(serial)}/system-data/latest`);
      if (!system.ok || !system.json || !system.json.data) {
        if (system.status === 401 || system.status === 403) recordVerification(false, describeFailure(system));
        return { ok: false, configured: true, fetchedAt, localError, error: describeFailure(system) };
      }
      const raw = system.json.data;

      let today = {};
      const meter = await get(key, `/inverter/${encodeURIComponent(serial)}/meter-data/latest`);
      if (meter.ok && meter.json && meter.json.data && meter.json.data.today) {
        const source = meter.json.data.today;
        today = {
          solar: toKwh(source.solar),
          gridImport: toKwh(source.grid && source.grid.import),
          gridExport: toKwh(source.grid && source.grid.export),
          batteryCharge: toKwh(source.battery && source.battery.charge),
          batteryDischarge: toKwh(source.battery && source.battery.discharge),
          consumption: toKwh(source.consumption),
          evCharge: toKwh(source.ac_charge),
        };
      } else {
        log(`givenergy: meter data unavailable (${describeFailure(meter)})`);
      }

      const consumptionWatts = watts(raw.consumption);
      const solarWatts = watts(raw.solar && raw.solar.power);
      const gridWatts = watts(raw.grid && raw.grid.power);
      const reportedBatteryWatts = watts(raw.battery && raw.battery.power);
      const batteryPercent = finite(raw.battery && raw.battery.percent);

      /* The API reports roughly 0 W whenever the battery is idle. Reconstruct
         the flow from the energy balance when it clearly disagrees. Positive
         means discharging, negative charging: consumption - solar + grid. */
      const inferredBatteryWatts = consumptionWatts - solarWatts + gridWatts;
      const batteryWatts =
        Math.abs(reportedBatteryWatts) < API_IDLE_THRESHOLD_W &&
        Math.abs(inferredBatteryWatts) >= MIN_INFERRED_FLOW_W
          ? inferredBatteryWatts
          : reportedBatteryWatts;

      const capacityKWh = account.capacityKWh;
      const batteryEnergyKWh =
        capacityKWh !== null && batteryPercent !== null ? toKwh((batteryPercent / 100) * capacityKWh) : null;

      const grid = {
        kw: toKw(Math.abs(gridWatts)),
        flow: flowOf(gridWatts, GRID_IDLE_THRESHOLD_W, 'exporting', 'importing'),
      };

      const alerts = [];
      if (grid.flow === 'importing' && grid.kw !== null && grid.kw > HIGH_CONSUMPTION_KW) {
        alerts.push({
          severity: 'warning',
          message: `Importing ${grid.kw} kW from the grid — above the ${HIGH_CONSUMPTION_KW} kW threshold.`,
        });
      }

      const ev = await readEvCharger(key, today.evCharge === undefined ? null : today.evCharge);
      recordVerification(true, '');

      return {
        ok: true,
        configured: true,
        readOnly: true,
        source: 'api.givenergy.cloud',
        fetchedAt,
        apiTime: raw.time || null,
        inverter: {
          serial,
          dongle: account.dongle,
          model: account.model,
        },
        solar: { kw: toKw(solarWatts) },
        home: { kw: toKw(consumptionWatts) },
        battery: {
          percent: batteryPercent,
          kw: toKw(batteryWatts),
          flow: flowOf(batteryWatts, API_IDLE_THRESHOLD_W, 'discharging', 'charging'),
          energyKWh: batteryEnergyKWh,
          capacityKWh,
        },
        grid,
        ev,
        today,
        alerts,
      };
    } catch (error) {
      log(`givenergy: read failed (${error.message})`);
      return { ok: false, configured: true, fetchedAt, localError, error: error.message };
    }
  }

  function keyStatus() {
    let diagnose = { encryptionAvailable: false, backend: 'unavailable' };
    try {
      if (secrets) diagnose = secrets.diagnose();
    } catch {
      /* reported below as unavailable */
    }
    const configured = Boolean(apiKey());
    return {
      configured,
      verification: configured ? readVerification() : null,
      encryptionAvailable: Boolean(diagnose.encryptionAvailable),
      backend: diagnose.backend || 'unavailable',
      hint: 'The key is encrypted with Windows DPAPI, decrypted only in the main process, and never sent to the renderer.',
    };
  }

  async function saveKey(rawKey) {
    /* GivEnergy tokens are long, and the portal's copy button can hand back a
       "Bearer " prefix or a wrapped line. Normalise those instead of guessing a
       format: only the cloud decides whether a key is real. */
    const key = String(rawKey || '')
      .replace(/^\s*bearer\s+/i, '')
      .replace(/\s+/g, '');
    if (!key) throw new Error('Paste the GivEnergy API key first.');
    if (key.length > 8192) {
      throw new Error(`That value is ${key.length} characters — far longer than a GivEnergy token. Paste only the token itself.`);
    }
    if (!secrets || !secrets.available()) {
      throw new Error('Credential encryption is unavailable on this system, so Helios will not store the key in plaintext.');
    }

    /* Store first, verify second. The cloud rate-limits per token, and a 429
       during verification must not cost the user their paste. */
    const meta = secrets.set(SECRET_LABEL, key, { id: SECRET_ID, scope: 'cloud:givenergy' });
    deviceCache = { key: '', at: 0, serial: '', capacityKWh: null, dongle: null, model: null };
    log(`givenergy: token stored (${key.length} characters), verifying with the cloud`);

    const check = await get(key, '/communication-device');
    if (!check.ok) {
      const verification = describeFailure(check);
      /* Only a rejection is a verdict; a rate limit or an offline cloud is not. */
      if (check.status === 401 || check.status === 403) recordVerification(false, verification);
      log(`givenergy: token stored but not verified (${check.status || 'no reply'})`);
      return {
        ok: true,
        configured: true,
        verified: false,
        verification,
        id: meta.id,
        updatedAt: meta.updatedAt,
      };
    }
    recordVerification(true, '');
    return { ok: true, configured: true, verified: true, id: meta.id, updatedAt: meta.updatedAt };
  }

  /** Re-check the stored token on demand, e.g. after a rate limit has passed. */
  async function verifyKey() {
    const key = apiKey();
    if (!key) return { ok: false, verified: false, error: 'No token is stored yet.' };
    const check = await get(key, '/communication-device');
    if (check.ok) {
      deviceCache = { key: '', at: 0, serial: '', capacityKWh: null, dongle: null, model: null };
      recordVerification(true, '');
      return { ok: true, verified: true };
    }
    /* A rate limit says nothing about the token, so it must not downgrade it. */
    const error = describeFailure(check);
    if (check.status === 401 || check.status === 403) recordVerification(false, error);
    return { ok: false, verified: false, error };
  }

  function clearKey() {
    const removed = secrets ? secrets.remove(SECRET_ID) : false;
    deviceCache = { key: '', at: 0, serial: '', capacityKWh: null, dongle: null, model: null };
    if (store) {
      try {
        store.update((state) => {
          state.ui.givenergyKeyVerification = null;
        }, { reason: 'givenergy-key-forgotten', snapshot: false });
      } catch {
        /* the vault entry is gone either way */
      }
    }
    log(`givenergy: api key cleared (${removed})`);
    return { ok: true, removed, configured: Boolean(apiKey()) };
  }

  return { id: 'givenergy', keyStatus, saveKey, verifyKey, clearKey, read };
}

module.exports = { createGivEnergyClient, mapEVChargerStatus, API_BASE, SECRET_ID };
